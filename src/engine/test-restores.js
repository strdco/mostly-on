// Test restores: when each one runs (engine/ops/test-restore.js does the work).
//
// - Opt-in per database: the server the copy goes to, which is never the
//   database's primary, and a schedule (daily, weekly or every N days from a
//   start date): the TEST default in Settings, or one of its own. A failover
//   onto that server moves the test restores to the former primary.
// - The TEST default can be switched off: then the databases that follow it
//   are not tested on a schedule (those with their own schedule are), and
//   "Test now" still works.
// - Never two test restores at a time on one server, so the times they report
//   are comparable. A test that comes due while another runs on its server
//   waits its turn, however long that takes.
// - Like jobs, missed runs are not made up: a run that could not start within
//   LATE_MS of its time (Mostly-On was not running) is skipped. Waiting for
//   another test on the same server does not count as late.
// - Copies a failed or interrupted run left behind are dropped later, when
//   their server can be reached (cleanup).
import * as testRestores from '../store/repos/test-restores.js';
import * as databases from '../store/repos/databases.js';
import * as serversRepo from '../store/repos/servers.js';
import * as events from '../store/repos/events.js';
import * as settings from '../store/repos/settings.js';
import * as health from './health.js';
import { nextRun, validateSchedule } from './schedule-math.js';
import { LATE_MS } from './jobs.js';
import { pendingDrop } from './auto-manage.js';
import { dbLabel } from './backup-rules.js';
import { startTestRestore, dropCopy, checkdbOffered } from './ops/test-restore.js';
import { restoreCompatibility, majorOf } from '../sqlversion.js';
import { errorNumbers } from './restore-plan.js';
import { publish } from '../bus.js';
import { log } from '../log.js';

const TICK_MS = 5000;
const CLEANUP_EVERY_MS = 60_000;
export const KINDS = Object.freeze(['daily', 'weekly', 'days']);
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const busy = new Map(); // serverId -> { databaseId, runId, since: Date }
const queue = new Map(); // databaseId -> { dueAt: ms, trigger, actor }
let startedAt = Date.now();
let timer = null;
let cleaning = false;
let lastCleanup = 0;
let starter = startTestRestore; // tests replace it (_setStarterForTests)

const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });
const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const majorOfServer = (id) => health.getHealth(id)?.info?.majorVersion ?? majorOf(serversRepo.get(id)?.product_version);

/** "every 3 days at 02:00, from 2026-12-02" */
export function describe(s) {
    if (s.kind === 'daily') return `daily at ${s.at_time}`;
    if (s.kind === 'weekly') return `${WEEKDAYS[s.weekday]}s at ${s.at_time}`;
    return `every ${s.every_days} days at ${s.at_time}, from ${s.start_date}`;
}

function managedDb(databaseId) {
    const db = databases.get(databaseId);
    if (!db || db.status !== 'managed') throw fail(404, 'Database is not managed');
    return db;
}

/** Why test restores of `db` cannot run on `server` (null if they can). */
export function serverProblem(db, server) {
    if (!server || server.removed_at) return 'Choose a registered server';
    if (!server.enabled) return `${server.name} is disabled`;
    const primary = databases.primaryOf(db.id);
    if (primary?.server_id === server.id) return `${server.name} is the primary of ${dbLabel(db)}, and test restores never run on the primary`;
    if (primary) {
        const compat = restoreCompatibility(majorOfServer(primary.server_id), majorOfServer(server.id));
        if (!compat.ok && compat.reason !== 'Unknown version') return `${compat.reason}`;
    }
    return null;
}

/** The TEST default in Settings: { kind, at_time, weekday?, every_days?, start_date?, enabled? }. */
export function defaultSchedule() {
    return settings.get('schedule.default_test');
}

/**
 * Validates the test restore settings of a database from the API.
 * input: { enabled, follows_default, kind, at_time, weekday, every_days, start_date, server_id, checkdb }.
 * follows_default: true takes the schedule from the TEST default (kind ... start_date are then left out).
 */
export function validateTestSchedule(input, db) {
    const followsDefault = input.follows_default === true;
    const v = validateSchedule({ ...(followsDefault ? defaultSchedule() : input), enabled: !!input.enabled }, { kinds: KINDS });
    const out = {
        enabled: v.enabled === 1,
        follows_default: followsDefault,
        kind: v.kind,
        at_time: v.at_time,
        weekday: v.weekday,
        every_days: v.every_days ?? null,
        start_date: v.start_date ?? null,
        checkdb: !!input.checkdb,
        server_id: input.server_id == null || input.server_id === '' ? null : Number(input.server_id),
    };
    if (out.checkdb && !checkdbOffered(db)) {
        throw fail(400, 'CHECKDB is not offered for master: on a copy of master, it reports errors that only make sense in the real master.');
    }
    if (out.server_id != null) {
        const problem = serverProblem(db, serversRepo.get(out.server_id));
        if (problem) throw fail(400, problem);
    } else if (out.enabled) throw fail(400, 'Choose the server to restore the test copies on');
    return out;
}

/** Saves the test restore settings of a database; returns the saved schedule. */
export function saveSchedule(databaseId, input, { actor = null, now = new Date() } = {}) {
    const db = managedDb(databaseId);
    const v = validateTestSchedule(input ?? {}, db);
    const defaultOff = v.follows_default && !testRestores.defaultOn();
    const saved = testRestores.setSchedule(db.id, { ...v, next_run_at: v.enabled && !defaultOff ? nextRun(v, now).toISOString() : null });
    const text = v.enabled
        ? `Test restores of ${dbLabel(db)}: ${describe(v)}${v.follows_default ? ' (the default)' : ''} on ${saved.server_name}${v.checkdb ? ', with CHECKDB' : ''}` +
          (defaultOff ? ', not run while the default TEST schedule is disabled' : '')
        : `Test restores of ${dbLabel(db)} are off`;
    events.add('info', 'test_restore', text, { databaseId: db.id, data: v, actor });
    publish('database.changed', { databaseId: db.id });
    return saved;
}

/**
 * Brings the test restores that follow the TEST default in line with it (after
 * it is saved in Settings, and at start), and says so in the event log.
 */
export function applyDefault({ actor = null, now = new Date() } = {}) {
    const d = defaultSchedule();
    const ids = testRestores.applyDefault(d, (v) => nextRun(v, now).toISOString());
    if (ids.length) {
        const count = ids.length === 1 ? '1 database' : `${ids.length} databases`;
        const text = d.enabled === false ? `The default TEST schedule is disabled: no scheduled test restores of the ${count} that follow it` : `Changed the test restore schedule of ${count} to the default`;
        events.add('info', 'test_restore', text, {
            data: { databaseIds: ids },
            actor,
        });
    }
    for (const id of ids) publish('database.changed', { databaseId: id });
    return ids;
}

/** "Test now": runs as soon as its server is free (after a test already running there). */
export function runNow(databaseId, { actor = null } = {}) {
    const db = managedDb(databaseId);
    const cfg = testRestores.getSchedule(db.id);
    if (!cfg?.server_id) throw fail(409, `Choose the server to restore ${dbLabel(db)} on first (Edit)`);
    const problem = serverProblem(db, serversRepo.get(cfg.server_id));
    if (problem) throw fail(409, problem);
    if (statusOf(db.id).running) throw fail(409, `A test restore of ${dbLabel(db)} is running already`);
    if (!queue.has(db.id)) queue.set(db.id, { dueAt: Date.now(), trigger: 'manual', actor });
    events.add('info', 'test_restore', `Asked for a test restore of ${dbLabel(db)} on ${cfg.server_name} now`, { databaseId: db.id, actor });
    tick();
    return statusOf(db.id);
}

/**
 * What a database's test restore is doing right now (kept in memory):
 * { running: { serverId, serverName, since, runId } } or
 * { waiting: { since, behind: the database whose test holds the server } } or {}.
 */
export function statusOf(databaseId) {
    for (const [serverId, b] of busy) {
        if (b.databaseId === databaseId) return { running: { serverId, serverName: serversRepo.get(serverId)?.name, since: b.since.toISOString(), runId: b.runId } };
    }
    const q = queue.get(databaseId);
    if (!q) return {};
    const cfg = testRestores.getSchedule(databaseId);
    const holder = busy.get(cfg?.server_id);
    return { waiting: { since: new Date(q.dueAt).toISOString(), behind: holder ? dbLabel(databases.get(holder.databaseId)) : null } };
}

function skip(cfg, now, why) {
    testRestores.setNextRun(cfg.database_id, nextRun(cfg, now).toISOString());
    const db = databases.get(cfg.database_id);
    events.add('info', 'test_restore', `Skipped the ${hhmm(new Date(cfg.next_run_at))} test restore of ${dbLabel(db)}: ${why}`, { databaseId: cfg.database_id });
    publish('database.changed', { databaseId: cfg.database_id });
}

/** Queues the tests that are due, then starts those whose server is free (every TICK_MS). */
export function tick(now = new Date()) {
    for (const cfg of testRestores.due(now)) {
        if (!cfg.next_run_at) {
            testRestores.setNextRun(cfg.database_id, nextRun(cfg, now).toISOString());
            continue;
        }
        if (queue.has(cfg.database_id)) continue; // waiting for its turn: never late
        const dueAt = Date.parse(cfg.next_run_at);
        if (now.getTime() - dueAt > LATE_MS) {
            skip(cfg, now, dueAt < startedAt ? "Mostly-On wasn't running then" : `it could not start within ${LATE_MS / 60_000} minutes of its time`);
            continue;
        }
        if (pendingDrop(cfg.database_id)) {
            testRestores.setNextRun(cfg.database_id, nextRun(cfg, now).toISOString()); // gone from its server: quietly not run
            continue;
        }
        queue.set(cfg.database_id, { dueAt, trigger: 'schedule', actor: null });
        publish('database.changed', { databaseId: cfg.database_id });
    }

    for (const [databaseId, entry] of [...queue].sort((a, b) => a[1].dueAt - b[1].dueAt)) {
        const cfg = testRestores.getSchedule(databaseId);
        const db = databases.get(databaseId);
        if (!cfg?.server_id || db?.status !== 'managed' || (entry.trigger === 'schedule' && !cfg.scheduled)) {
            queue.delete(databaseId);
            continue;
        }
        if (busy.has(cfg.server_id) || [...busy.values()].some((b) => b.databaseId === databaseId)) continue;
        queue.delete(databaseId);
        if (cfg.scheduled && cfg.next_run_at && Date.parse(cfg.next_run_at) <= now.getTime()) {
            testRestores.setNextRun(databaseId, nextRun(cfg, now).toISOString());
        }
        begin(databaseId, cfg.server_id, entry);
    }

    if (now.getTime() - lastCleanup >= CLEANUP_EVERY_MS) {
        lastCleanup = now.getTime();
        cleanup().catch((err) => log.warn('Test restore cleanup failed', { err }));
    }
}

function begin(databaseId, serverId, entry) {
    let started;
    try {
        started = starter({ databaseId, serverId, trigger: entry.trigger, actor: entry.actor });
    } catch (err) {
        log.error('Could not start a test restore', { databaseId, serverId, err });
        events.add('error', 'test_restore', `Could not start the test restore of ${dbLabel(databases.get(databaseId))}: ${err.message}`, { databaseId, serverId });
        return;
    }
    busy.set(serverId, { databaseId, runId: started.run.id, since: new Date() });
    started.done
        .catch((err) => log.error('Test restore failed unexpectedly', { databaseId, serverId, err }))
        .finally(() => {
            busy.delete(serverId);
            publish('database.changed', { databaseId });
        });
}

/** Drops copies that failed or interrupted runs left on their servers. */
export async function cleanup() {
    if (cleaning) return;
    cleaning = true;
    try {
        for (const run of testRestores.pendingCleanup()) {
            if (busy.has(run.server_id) || !health.getHealth(run.server_id)?.ok) continue;
            const meta = { databaseId: run.database_id, serverId: run.server_id };
            try {
                const done = await dropCopy({ serverId: run.server_id, copyName: run.copy_name });
                testRestores.markCopiesDropped(run.server_id, run.copy_name);
                if (done === 'dropped') events.add('info', 'test_restore', `Dropped the test copy ${run.copy_name} that an earlier test restore left on ${run.server_name}`, meta);
            } catch (err) {
                if (errorNumbers(err).includes(50061)) {
                    // Someone created a database of that name since: not ours to drop.
                    testRestores.markCopiesDropped(run.server_id, run.copy_name);
                    events.add('warn', 'test_restore', `${run.copy_name} on ${run.server_name} is not a test copy Mostly-On restored, so it leaves it alone`, meta);
                } else log.warn('Could not drop a test copy; trying again later', { copy: run.copy_name, serverId: run.server_id, err });
            }
        }
    } finally {
        cleaning = false;
    }
}

/**
 * After a failover: test restores that ran on the new primary move to the
 * former primary (failover.js, swap_roles).
 */
export function followFailover(db, { newPrimary, oldPrimary, operationId = null }) {
    if (!testRestores.followFailover(db.id, { newPrimaryId: newPrimary.id, oldPrimaryId: oldPrimary.id })) return;
    events.add('info', 'test_restore', `Test restores of ${db.name} now run on ${oldPrimary.name}: ${newPrimary.name} is its primary now, and test restores never run on the primary`, {
        databaseId: db.id,
        serverId: oldPrimary.id,
        operationId,
    });
}

/** A removed server: test restores that ran on it are switched off. */
export function serverRemoved(server, { actor = null } = {}) {
    for (const databaseId of testRestores.disableForServer(server.id)) {
        const db = databases.get(databaseId);
        events.add('warn', 'test_restore', `Test restores of ${dbLabel(db)} are off: ${server.name}, where they ran, was removed. Choose another server to turn them on again.`, {
            databaseId,
            actor,
        });
        queue.delete(databaseId);
        publish('database.changed', { databaseId });
    }
}

/** At startup (after reconcile): runs a restart cut off end 'interrupted'; cleanup drops their copies. */
export function start() {
    startedAt = Date.now();
    testRestores.markInterrupted('Mostly-On restarted during the test restore. Its copy is dropped, and the next run starts over.');
    applyDefault();
    if (timer) return;
    timer = setInterval(() => {
        try {
            tick();
        } catch (err) {
            log.error('Test restore tick failed', { err });
        }
    }, TICK_MS);
    timer.unref?.();
}

export function stop() {
    clearInterval(timer);
    timer = null;
}

/** Tests only. */
export function _reset({ started = Date.now() } = {}) {
    busy.clear();
    queue.clear();
    startedAt = started;
    lastCleanup = Number.MAX_SAFE_INTEGER;
    cleaning = false;
}

/** Tests only: start runs with `fn` ({ databaseId, serverId, trigger } -> { run, done }) instead; null: the real one. */
export function _setStarterForTests(fn) {
    starter = fn ?? startTestRestore;
}

/** Tests only: the servers busy with a test restore, as serverId -> databaseId. */
export function _busy() {
    return new Map([...busy].map(([serverId, b]) => [serverId, b.databaseId]));
}
