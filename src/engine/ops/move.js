// "Move": takes a managed database to another server and leaves nothing behind
// (or keeps the old copy as a secondary). It is what a person would do by hand
// with log shipping, as one operation:
//
//   copy      add the target as a secondary (a seed, ops/seed.js); the database stays in use
//   catch_up  until the log backups taken so far are restored there too
//   wait      until the person says so, or a set time; log shipping keeps the copy up to date
//   last_log  a log backup, restored on the target, so little is left to copy while users are disconnected
//   switch    a planned failover (ops/failover.js): nothing is lost
//   old_copy  drop the copy on the old server, or keep it as a secondary
//
// The copy and the switch are operations of their own, children of this one:
// resuming a move resumes the child that stopped. No lock is held while it waits.
//
// Waiting is no work under way (log shipping restores the log backups), so unlike
// any other step, catch_up and wait survive a restart of Mostly-On (rearm()). A move never switches much later than the time it was
// given (LATE_MS), when nobody expects it any more: it stops, and a person resumes it.
import * as databases from '../../store/repos/databases.js';
import * as serversRepo from '../../store/repos/servers.js';
import * as opsRepo from '../../store/repos/operations.js';
import * as events from '../../store/repos/events.js';
import * as inspect from '../../sql/inspect.js';
import * as P from '../../sql/privileged.js';
import * as health from '../health.js';
import { createOperation, runOperation } from '../operations.js';
import { acquire } from '../locks.js';
import { startBackup } from '../backup.js';
import { seedPreflight, startSeed, resumeSeed, SOURCES } from './seed.js';
import { startPlannedFailover, resumeFailover } from './failover.js';
import { fail, restoreDelayProblem } from './shared.js';
import { restoreCompatibility, expressSizeLimit, majorOf, versionName } from '../../sqlversion.js';
import { spaceLevel, dbSize } from '../../../public/views/space.js';
import { formatBytes } from '../../../public/dom.js';
import { publish } from '../../bus.js';
import { log } from '../../log.js';
import { lagOf, loopStatus, nudge } from '../restore-loop.js';
import { restoringNow } from '../restore.js';

export const MOVE = 'move_database';
/** When to switch: as soon as the copy is there, at a set time, or when a person says so. */
export const SWITCH_WHEN = ['ready', 'at', 'ask'];
export const OLD_COPY = ['drop', 'keep'];
const MAX_WAIT_DAYS = 14;
const LATE_MS = 10 * 60_000;
const LOCK_WAIT_MS = 10 * 60_000;
const CATCH_UP_POLL_MS = 2000;
const CATCH_UP_STUCK_MS = 30 * 60_000; // nothing restored for this long
const LAST_LOG_WAIT_MS = 10 * 60_000;

/** Operation id -> function that ends its waiting: ({ action: 'switch' | 'cancel', actor }). */
const waiting = new Map();

// --- what a move would involve ------------------------------------------------------

const major = (server) => health.getHealth(server.id)?.info?.majorVersion ?? majorOf(server.product_version);

/** The volume (of a health check) a folder is on: the longest mount point it starts with; null if unknown. */
export function volumeOf(volumes, folder) {
    const key = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const at = key(folder);
    if (!at) return null;
    return (volumes ?? []).filter((v) => at === key(v.mount) || at.startsWith(`${key(v.mount)}/`)).sort((a, b) => key(b.mount).length - key(a.mount).length)[0] ?? null;
}

/**
 * Whether the files of a database fit where a server puts new ones: { problem, warnings }.
 * Unknown volumes are left out: the restore itself then says so, before anything has changed.
 */
export function roomFor({ dataBytes, logBytes, dataPath, logPath, volumes, serverName }) {
    const needs = new Map(); // volume -> bytes
    for (const [bytes, path] of [[dataBytes, dataPath], [logBytes, logPath]]) {
        const v = volumeOf(volumes, path);
        if (v && bytes) needs.set(v, (needs.get(v) ?? 0) + bytes);
    }
    const warnings = [];
    for (const [v, bytes] of needs) {
        if (bytes > v.free) return { problem: `There is not enough room on ${serverName}: the files need ${formatBytes(bytes)}, and ${v.mount} has ${formatBytes(v.free)} free.`, warnings: [] };
        const after = { total: v.total, free: v.free - bytes };
        if (['warn', 'err'].includes(spaceLevel(after))) warnings.push(`Afterwards, ${v.mount} on ${serverName} has only ${formatBytes(after.free)} free.`);
    }
    return { problem: null, warnings };
}

/** The move of a database that has not finished (running, waiting, or stopped and not resolved), or null. */
export function openMove(databaseId) {
    return opsRepo.list({ databaseId, type: MOVE, status: ['queued', 'running', 'failed', 'interrupted'], limit: 1 })[0] ?? null;
}

/** The open move as the dashboard shows it. */
export function moveStatus(databaseId) {
    const op = openMove(databaseId);
    if (!op) return null;
    const p = op.params;
    return {
        operation_id: op.id,
        status: op.status,
        from: p.fromServerName,
        to: p.toServerName,
        waiting: waiting.has(op.id),
        made_copy: !!op.ctx.madeCopy, // else the target was a secondary already: cancelling leaves it one
        switch_at: p.switchWhen === 'at' ? p.switchAt : null,
        step: op.steps.find((s) => s.name === op.current_step)?.label ?? null,
        detail: op.steps.find((s) => s.name === op.current_step)?.detail ?? null,
    };
}

/**
 * What moving a database to a server involves. Throws (with an HTTP status and the reason in plain
 * words) when it is not possible. canKeep: the old copy can go on as a secondary afterwards.
 */
export async function movePreflight(databaseId, toServerId) {
    const db = databases.get(databaseId);
    if (!db || db.status !== 'managed') throw fail(404, 'Database is not managed');
    const open = openMove(db.id);
    if (open) throw fail(409, `${db.name} is already being moved to ${open.params.toServerName} (operation #${open.id}). ${open.status === 'running' ? 'Wait until that has finished, or cancel it.' : 'Resume that move or mark it resolved first.'}`);

    const pf = await seedPreflight(db.id, toServerId); // reachable, not backups only, not the primary itself ...
    const { primaryServer: from, target: to, replica } = pf;
    for (const s of [from, to]) {
        const setup = health.getHealth(s.id)?.setup;
        if (setup && !setup.ready) throw fail(409, `The setup script has to be run on ${s.name} first (the Setup button on its page).`);
    }
    if (!pf.compat.ok) throw fail(409, `${pf.compat.reason}, so ${db.name} cannot move there.`);
    if (replica) {
        const delayed = restoreDelayProblem(replica);
        if (delayed) throw fail(409, delayed);
        if (replica.chain_state !== 'ok') throw fail(409, `${to.name} already has a copy of ${db.name}, but it is not kept up to date. Reinitialize or remove it first (Replicas table).`);
    } else if (pf.existsOnTarget) {
        throw fail(409, `${to.name} already has a database called ${db.name}${pf.existsOnTarget.sameDatabase ? ' (an older copy of this one)' : ''}. A move never overwrites a database: drop or rename that one first.`);
    }

    let live = health.dbState(from.id, db.name);
    if (live?.state === 'RECOVERING') {
        // Opening after AUTO_CLOSE (Express) at the moment of the health check, most likely.
        const now = await inspect.dbRestoreStateStarted(from.id, db.name).catch(() => null);
        if (now) live = { ...live, state: now.state };
    }
    if (!live || live.state !== 'ONLINE') throw fail(409, `${db.name} is ${live?.state ?? 'missing'} on ${from.name}; it has to be online to be moved.`);
    if (live.recoveryModel && live.recoveryModel !== 'FULL') throw fail(409, `${db.name} is in ${live.recoveryModel} recovery. Switch it to FULL recovery first: a move copies the last changes with log backups.`);

    const warnings = [];
    const limit = expressSizeLimit(to.engine_edition, major(to));
    if (limit && live.dataBytes > limit) throw fail(409, `${db.name} has ${dbSize(live.dataBytes)} of data files, and SQL Server Express on ${to.name} allows ${formatBytes(limit)}.`);
    if (!replica) {
        const room = roomFor({ dataBytes: live.dataBytes, logBytes: live.logBytes, dataPath: pf.dataPath, logPath: pf.logPath, volumes: health.getHealth(to.id)?.volumes, serverName: to.name });
        if (room.problem) throw fail(409, room.problem);
        warnings.push(...room.warnings);
    }
    const newer = Number.isInteger(major(to)) && Number.isInteger(major(from)) && major(to) > major(from);
    if (newer) warnings.push(`${to.name} runs a newer version (${versionName(major(to))}), so this upgrades ${db.name}. It cannot be moved back to ${versionName(major(from))} afterwards.`);
    const others = databases.replicas(db.id).filter((r) => r.role === 'secondary' && r.server_id !== to.id);
    for (const r of others) {
        const c = restoreCompatibility(major(to), major(serversRepo.get(r.server_id)));
        if (!c.ok) warnings.push(`The secondary on ${r.server_name} stops receiving backups after the move: ${c.reason}.`);
    }
    return {
        db,
        from,
        to,
        hasCopy: !!replica,
        size: (live.dataBytes ?? 0) + (live.logBytes ?? 0),
        dataPath: pf.dataPath,
        logPath: pf.logPath,
        canKeep: !newer,
        otherSecondaries: others.map((r) => r.server_name),
        warnings,
    };
}

// --- steps ----------------------------------------------------------------------------

/** Runs a child operation, or resumes the one an earlier attempt left behind. */
async function runChild(ctx, key, start, resume) {
    const children = ctx.state.children ?? {};
    const prev = children[key] ? opsRepo.get(children[key]) : null;
    let started;
    if (prev && ['failed', 'interrupted'].includes(prev.status)) started = await resume(prev);
    else {
        started = await start();
        ctx.save({ children: { ...children, [key]: started.operation.id } });
    }
    ctx.progress(`Running operation #${started.operation.id}`);
    const op = await started.done;
    if (op.status !== 'succeeded') throw new Error(op.error || `Operation #${op.id} ${op.status}`);
    return op;
}

/** The number of log backups a server has not restored yet (null if unknown). */
const logsLeft = (db, server) => lagOf(db.id, databases.replicas(db.id)).get(server.id)?.files ?? null;

/** Waits until log shipping has restored every log backup on a server. Throws when it stops, or gets nowhere. */
async function catchUp(ctx, db, server, { maxMs = Infinity } = {}) {
    const started = Date.now();
    let movedAt = started;
    let position = null;
    nudge(db.id, server.id, { force: true });
    for (;;) {
        const rep = databases.replica(db.id, server.id);
        if (rep?.role !== 'secondary') throw new Error(`${server.name} is no longer a secondary of ${db.name}`);
        if (rep.chain_state !== 'ok') throw new Error(`Log shipping to ${server.name} stopped: ${rep.chain_reason ?? rep.chain_state}`);
        const left = logsLeft(db, server);
        if (left === 0) return;
        if (rep.position_lsn !== position || restoringNow(db.id, server.id)) movedAt = Date.now();
        position = rep.position_lsn;
        if (Date.now() - movedAt > CATCH_UP_STUCK_MS) {
            const why = loopStatus(db.id, server.id)?.lastError;
            throw new Error(`${server.name} has restored nothing for ${CATCH_UP_STUCK_MS / 60_000} minutes, with ${left ?? 'an unknown number of'} log backups to go${why ? `: ${why}` : ''}`);
        }
        if (Date.now() - started > maxMs) throw new Error(`${server.name} still has ${left} log backups to restore`);
        ctx.progress(`${left} log backup${left === 1 ? '' : 's'} left to restore`);
        await new Promise((r) => setTimeout(r, CATCH_UP_POLL_MS));
    }
}

/** Takes the copy of db off a server that is a secondary, and drops it there. */
async function dropCopy(db, server) {
    const release = await acquire(db.id, `restore:${server.id}`, { timeoutMs: LOCK_WAIT_MS });
    try {
        const rep = databases.replica(db.id, server.id);
        if (!rep) return `${server.name} has no copy any more`;
        // Never a copy that may hold changes of its own, and never the primary. (The helper procedure refuses a database in use, too.)
        if (rep.role !== 'secondary') throw new Error(`${server.name} is ${rep.role === 'primary' ? 'the primary' : 'out of sync'}, so its copy is not dropped`);
        if (await inspect.dbRestoreState(server.id, db.name)) await P.run(server.id, P.dropDatabase({ db: db.name }), { timeoutMs: 300_000 });
        databases.removeReplica(db.id, server.id);
    } finally {
        release();
    }
    publish('replica.changed', { databaseId: db.id, serverId: server.id });
    return `Dropped the copy on ${server.name}`;
}

function moveSteps({ db, from, to, params }) {
    const primaryId = () => databases.primaryOf(db.id)?.server_id;
    const cancelled = (ctx) => (ctx.state.cancelled ? 'The move was cancelled' : false);
    const switched = () => (primaryId() === to.id ? `${db.name} is already on ${to.name}` : false);
    return [
        {
            name: 'copy',
            label: `Copy ${db.name} to ${to.name}`,
            guidance: `Nothing has changed for users: ${db.name} is still on ${from.name}. Fix the problem named in the error and resume. To give up instead, mark this operation resolved, and remove ${to.name} in the Replicas table if it is there.`,
            check: (ctx) => {
                if (cancelled(ctx) || switched()) return cancelled(ctx) || switched();
                const rep = databases.replica(db.id, to.id);
                return rep?.role === 'secondary' && rep.chain_state === 'ok' ? `${to.name} already has an up-to-date copy` : false;
            },
            run: async (ctx) => {
                ctx.save({ madeCopy: true });
                await runChild(ctx, 'copy', () => startSeed(db.id, { serverId: to.id, source: params.source, parentId: ctx.op.id }), resumeSeed);
                return `${to.name} has a full copy, and receives the log backups`;
            },
        },
        {
            name: 'catch_up',
            label: `Restore the log backups taken since on ${to.name}`,
            guidance: `Nothing has changed for users: ${db.name} is still on ${from.name}. The Replicas table says why ${to.name} does not get further. Resume when that is fixed, or mark this operation resolved to leave ${db.name} where it is.`,
            check: (ctx) => cancelled(ctx) || switched() || (logsLeft(db, to) === 0 && `${to.name} has every log backup`),
            run: async (ctx) => {
                await catchUp(ctx, db, to);
                return `${to.name} has every log backup`;
            },
        },
        {
            name: 'wait',
            label: params.switchWhen === 'at' ? 'Wait for the time to switch over' : 'Wait for someone to switch over',
            guidance: `Nothing has changed for users: ${db.name} is still on ${from.name}. Resume to switch over now, or mark this operation resolved to leave ${db.name} where it is.`,
            check: (ctx) => {
                if (switched()) return switched();
                if (ctx.state.cancelled) return false;
                if (params.switchWhen === 'ready') return 'Switching over right away';
                return ctx.state.go ? 'Switching over now' : false;
            },
            run: (ctx) => waitStep(ctx, { db, from, to, params }),
        },
        {
            name: 'last_log',
            label: `Take a log backup on ${from.name} and restore it on ${to.name}, to keep the interruption short`,
            check: (ctx) => cancelled(ctx) || switched(),
            run: async (ctx) => {
                // Best effort: without it, the tail-log backup is only larger.
                try {
                    const started = await startBackup(db.id, 'LOG', { trigger: 'move', parentId: ctx.op.id });
                    const { operation } = await started.done;
                    if (operation.status !== 'succeeded') return `It failed (${operation.error}); going on without it`;
                } catch (err) {
                    return `Not taken (${err.message}); going on without it`;
                }
                try {
                    await catchUp(ctx, db, to, { maxMs: LAST_LOG_WAIT_MS });
                    return `Taken, and restored on ${to.name}`;
                } catch (err) {
                    return `Taken. ${err.message}; the switch restores what is left`;
                }
            },
        },
        {
            name: 'switch',
            label: `Switch over to ${to.name}: users are disconnected, and the last changes copied`,
            guidance: `The failover to ${to.name} stopped; its own operation says at which step, and what to do. Resume this move to resume that failover and go on.`,
            check: (ctx) => cancelled(ctx) || switched(),
            run: async (ctx) => {
                const now = databases.primaryOf(db.id);
                if (now?.server_id !== from.id) throw new Error(`${db.name} is no longer on ${from.name}${now ? `: its primary is ${now.server_name}` : ''}. Mark this move resolved, and start a new one if it is still needed.`);
                await runChild(ctx, 'switch', () => startPlannedFailover(db.id, { serverId: to.id, parentId: ctx.op.id }), resumeFailover);
                return `${db.name} is online on ${to.name}`;
            },
        },
        {
            name: 'old_copy',
            label: params.oldCopy === 'drop' ? `Drop the old copy on ${from.name}` : `Keep the old copy on ${from.name} as a secondary`,
            guidance: `${db.name} has moved and is in use on ${to.name}; only the old copy on ${from.name} is left. Resume to try again, or remove it in the Replicas table and mark this operation resolved.`,
            check: cancelled,
            run: async () => {
                if (primaryId() !== to.id) throw new Error(`${to.name} is not the primary of ${db.name} any more, so the copy on ${from.name} is left alone`);
                if (params.oldCopy !== 'drop') return `${from.name} is a secondary now, and receives the log backups from ${to.name}`;
                // The last look before the old files go.
                const live = await inspect.dbRestoreStateStarted(to.id, db.name);
                if (live?.state !== 'ONLINE' || live.standby) throw new Error(`${db.name} is ${live?.state ?? 'missing'} on ${to.name}, so the old copy on ${from.name} is not dropped`);
                return dropCopy(db, from);
            },
        },
    ];
}

async function waitStep(ctx, { db, from, to, params }) {
    if (!ctx.state.cancelled) {
        const at = params.switchWhen === 'at' ? Date.parse(params.switchAt) : null;
        if (at !== null && Date.now() - at > LATE_MS) {
            ctx.save({ go: true }); // resuming is the person's go-ahead
            throw new Error(`The switch was set for ${params.switchAt}, but the copy was not ready or Mostly-On was not running then. It does not switch over later by itself`);
        }
        ctx.progress(`The copy on ${to.name} is ready, and kept up to date. ${db.name} is still in use on ${from.name}`);
        const answer = await new Promise((resolve) => {
            const timer = at === null ? null : setTimeout(() => resolve({ action: 'switch', actor: null }), Math.max(0, at - Date.now()));
            waiting.set(ctx.op.id, (a) => {
                clearTimeout(timer);
                resolve(a);
            });
            publish('database.changed', { databaseId: db.id });
        }).finally(() => waiting.delete(ctx.op.id));
        ctx.save(answer.action === 'cancel' ? { cancelled: true, cancelledBy: answer.actor } : { go: true });
        if (answer.action !== 'cancel') return answer.actor ? `${answer.actor} switched over` : 'It is time';
    }
    if (!ctx.state.madeCopy) return `Cancelled. ${to.name} stays a secondary, as it was before`;
    return `Cancelled. ${await dropCopy(db, to)}`;
}

// --- starting, resuming, and the answer to the wait -------------------------------------

export async function startMove(databaseId, { serverId, source = 'auto', switchWhen = 'ready', switchAt = null, oldCopy = 'drop', actor = null }) {
    if (!SOURCES.includes(source)) throw fail(400, `source must be one of ${SOURCES.join(', ')}`);
    if (!SWITCH_WHEN.includes(switchWhen)) throw fail(400, `switch_when must be one of ${SWITCH_WHEN.join(', ')}`);
    if (!OLD_COPY.includes(oldCopy)) throw fail(400, `old_copy must be one of ${OLD_COPY.join(', ')}`);
    let at = null;
    if (switchWhen === 'at') {
        at = Date.parse(switchAt);
        if (!Number.isFinite(at)) throw fail(400, 'Choose when to switch over');
        if (at <= Date.now()) throw fail(400, 'The time to switch over has passed. Choose a later one.');
        if (at > Date.now() + MAX_WAIT_DAYS * 86_400_000) throw fail(400, `Choose a time within ${MAX_WAIT_DAYS} days`);
    }
    const { db, from, to, canKeep } = await movePreflight(databaseId, serverId);
    if (oldCopy === 'keep' && !canKeep) throw fail(409, `${from.name} runs an older version than ${to.name}, so its copy cannot be kept as a secondary`);
    if (openMove(db.id)) throw fail(409, `${db.name} is already being moved`); // two requests at once: the check above awaited

    const params = { fromServerId: from.id, fromServerName: from.name, toServerId: to.id, toServerName: to.name, source, switchWhen, switchAt: at === null ? null : new Date(at).toISOString(), oldCopy };
    const stepDefs = moveSteps({ db, from, to, params });
    const operation = createOperation({ type: MOVE, databaseId: db.id, serverId: to.id, params, stepDefs, createdBy: actor });
    events.add('warn', 'move', `Moving ${db.name} from ${from.name} to ${to.name}`, { databaseId: db.id, serverId: to.id, operationId: operation.id, errorLog: [from.id, to.id] });
    publish('database.changed', { databaseId: db.id });
    return { operation, done: execute(operation.id, stepDefs, { db, from, to }) };
}

function rebuild(op) {
    const db = databases.get(op.database_id);
    const from = serversRepo.get(op.params.fromServerId);
    const to = serversRepo.get(op.params.toServerId);
    if (!db || db.status !== 'managed' || !from || !to) throw fail(409, 'The database or one of the servers no longer exists');
    return { db, from, to, params: op.params };
}

export async function resumeMove(op, { actor = null } = {}) {
    const m = rebuild(op);
    events.add('warn', 'move', `Resuming the move of ${m.db.name} to ${m.to.name} (operation #${op.id})`, { databaseId: m.db.id, serverId: m.to.id, operationId: op.id, actor });
    return { operation: op, done: execute(op.id, moveSteps(m), m) };
}

function execute(opId, stepDefs, { db, from, to }) {
    return runOperation(opId, stepDefs).then((done) => {
        let op = done;
        const refs = { databaseId: db.id, operationId: op.id };
        if (op.status === 'succeeded' && op.ctx.cancelled) {
            op = opsRepo.save(op.id, { status: 'resolved' });
            events.add('info', 'move', `The move of ${db.name} to ${to.name} was cancelled; it stays on ${from.name}`, { ...refs, serverId: from.id, actor: op.ctx.cancelledBy ?? null });
            publish('operation.updated', { id: op.id, type: op.type, status: op.status, databaseId: db.id, steps: op.steps });
        } else if (op.status === 'succeeded') {
            events.add('info', 'move', `${db.name} has moved from ${from.name} to ${to.name}. Point its applications to ${to.name}.`, { ...refs, serverId: to.id, errorLog: [from.id, to.id] });
        }
        publish('database.changed', { databaseId: db.id });
        return op;
    });
}

/** Ends the waiting of a move. action: 'switch' (over now) or 'cancel'. */
export function answerMove(databaseId, action, { actor = null } = {}) {
    const op = openMove(databaseId);
    const answer = op && waiting.get(op.id);
    if (!answer) throw fail(409, op ? 'The move is not waiting right now' : 'The database is not being moved');
    answer({ action, actor });
    return op;
}

/** True for a move that was only waiting when Mostly-On stopped: nothing was cut off (engine/reconcile.js). */
export const wasWaiting = (op) => op.type === MOVE && ['catch_up', 'wait'].includes(op.current_step) && !op.ctx.cancelled;

/** At startup: moves that were waiting go on waiting. */
export function rearm() {
    for (const op of opsRepo.unfinished().filter(wasWaiting)) {
        try {
            const m = rebuild(op);
            execute(op.id, moveSteps(m), m).catch((err) => log.error('A move failed', { operationId: op.id, err }));
        } catch (err) {
            opsRepo.save(op.id, { status: 'failed', error: err.message });
        }
    }
}
