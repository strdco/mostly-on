// Alerts: every alerts.interval_seconds, derive the set of current problems
// from the catalog and the health snapshots, run it through the dedupe state
// machine (alert-state.js) and push one batched notification.
//
// Conditions (stable keys):
//   server:<srv>          an enabled server is unreachable
//   setup:<srv>           its setup script is missing or out of date (resolves as soon as a check finds it ready)
//   dbstate:<db>:<srv>    not ONLINE on the primary / not RESTORING (or STANDBY) on a secondary
//   recovery:<db>         a log-shipped database left FULL recovery, so it gets no log backups
//                         (SIMPLE: error, its log chain is broken; BULK_LOGGED: warning)
//   chain:<db>:<srv>      shipping stopped: chain broken or reseed needed
//   cert:<srv>            its TLS certificate expires in less than 7 days, or has expired (error;
//                         public/views/certificate.js); reminders once a day
//   lag:<db>:<srv>        a secondary is further behind than its LOG interval plus alerts.lag_threshold_minutes
//                         (plus its restore delay; none while its restores are paused or catching up)
//   restore:<db>:<srv>    the last restore attempt on a secondary failed
//   backup:<db>:<TYPE>    the last backup of a type failed and none succeeded since
//   foreign:<uuid>        a backup Mostly-On did not take
//   diverged:<db>:<srv>   an old primary holds a diverged copy (reseed it)
//   split:<db>:<srv>      ... and it is ONLINE and writable (split-brain risk)
//   op:<id>               a seed, reseed or failover failed or was interrupted
//   disk:<srv>:<volume>   little free space where a server keeps database files (public/views/space.js:
//                         warning when amber, error when red)
//                         also a warning when it is full within 7 days at the rate it grows (engine/growth.js)
//   size:<srv>:<db>       its data files reach the size limit of SQL Server Express within 14 days, or are
//                         close to it already (engine/growth.js); reminders once a day, as for a volume that
//                         still has room
//   share:<path>          little free space on the backup share, as the controller sees it (same limits;
//                         SHARE_ACCESS=filesystem only: with sql the free space is not read)
//   sharefull:<srv>       backups on a server failed because their destination is full (any platform,
//                         also with SHARE_ACCESS=sql, where the free space is not read); clears when those
//                         backups succeed again
//   test_restore:<db>     the newest test restore of a database (with test restores on) failed, or CHECKDB
//                         found errors in it (error); CHECKDB could not finish, or the test server was
//                         unreachable (warning). Resolves when a later test restore succeeds.
// Database conditions are suppressed while a failover or reseed holds the
// database (their own failure raises op:<id>), per-database checks on an
// unreachable server are left to server:<srv>, and restore and lag checks on a
// server whose setup script is missing or out of date are left to setup:<srv>.
import * as alertsRepo from '../store/repos/alerts.js';
import * as databases from '../store/repos/databases.js';
import * as serversRepo from '../store/repos/servers.js';
import * as restores from '../store/repos/restores.js';
import * as ops from '../store/repos/operations.js';
import * as foreign from '../store/repos/foreign.js';
import * as settings from '../store/repos/settings.js';
import * as events from '../store/repos/events.js';
import * as health from '../engine/health.js';
import * as notifier from './notifier.js';
import { getDb } from '../store/db.js';
import { holders } from '../engine/locks.js';
import { pendingDrop } from '../engine/auto-manage.js';
import { lagOf } from '../engine/restore-loop.js';
import { isBackupOnly, dbLabel, skippedTypes } from '../engine/backup-rules.js';
import * as schedules from '../store/repos/schedules.js';
import * as testRestores from '../store/repos/test-restores.js';
import { backupsText } from '../engine/ops/test-restore.js';
import { lagLimits, delayedGap } from '../../public/views/lag.js';
import { spaceLevel, spaceText, aboutDays, sizeLimitText } from '../../public/views/space.js';
import { certificateLevel, certificateProblem } from '../../public/views/certificate.js';
import { certificateOf } from '../sql/certificate.js';
import * as diskSpace from '../engine/disk-space.js';
import { isOutOfSpace } from '../share/space-errors.js';
import { engineConfig } from '../engine/context.js';
import { publish } from '../bus.js';
import { log } from '../log.js';
import { createMemo, decide, formatBatch, formatDuration } from './alert-state.js';

const OP_TITLES = { seed: 'Adding a secondary', reseed: 'Reinitialize', planned_failover: 'Failover', forced_failover: 'Forced failover', switchover_all: 'Fail over all databases', move_database: 'Moving' };
const RESOLVED_KEEP_DAYS = 90;
// Something that is days away: a reminder a day.
const DAILY_REMINDER_MS = 86_400_000;
// Conditions a person clears (Mark resolved, Acknowledge): no flapping, so no resolve debounce.
const INSTANT_KINDS = new Set(['operation', 'foreign_backup']);

let memo = createMemo();
let timer = null;
let running = false;
const delivery = { lastSentAt: null, lastError: null, failures: 0, nextAttemptAt: 0 };

function links() {
    const base = engineConfig().publicUrl;
    return {
        base,
        db: (id) => `${base}/#/databases/${id}`,
        server: (id) => `${base}/#/servers/${id}`,
        activity: `${base}/#/activity`,
    };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Sales, Inventory and HR", or "Sales, Inventory, HR and 4 more". */
function someNames(names, max = 3) {
    if (names.length <= max + 1) return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? 'no database');
    return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/**
 * A log-shipped database that left FULL recovery: Mostly-On takes no log
 * backups of it (backup-rules.js). SIMPLE also breaks its log chain, so its
 * secondaries need reinitializing once it is back in FULL recovery; after
 * BULK_LOGGED, shipping just catches up.
 */
export function recoveryCondition(db, serverName, recoveryModel, hasSecondaries) {
    const where = `${db.name} is in ${recoveryModel} recovery on its primary ${serverName}`;
    const simple = recoveryModel === 'SIMPLE';
    const message = simple
        ? `${where}, so its log cannot be backed up and its log chain is broken. ` +
          (hasSecondaries
              ? 'Switch it back to FULL recovery, then reinitialize its secondaries.'
              : 'Switch it back to FULL recovery; Mostly-On then starts a new log chain with a full backup.')
        : `${where}, so Mostly-On takes no log backups of it${hasSecondaries ? ' and its secondaries fall behind' : ''}. ` +
          `Switch it back to FULL recovery; ${hasSecondaries ? 'shipping then catches up' : 'log backups then continue'} by itself.`;
    return { key: `recovery:${db.id}`, kind: 'recovery_model', severity: simple ? 'error' : 'warn', message };
}

/** The current problems, keyed by condition key. */
export function collectConditions() {
    const out = new Map();
    const add = (c) => out.set(c.key, c);
    const link = links();

    const reachable = new Set();
    const setupMissing = new Set(); // reachable, but restores there cannot run until the setup script is run
    for (const s of serversRepo.list()) {
        if (!s.enabled) continue;
        const h = health.getHealth(s.id);
        if (h?.ok) reachable.add(s.id);
        else if (h) add({ key: `server:${s.id}`, kind: 'server_unreachable', severity: 'error', message: `Server ${s.name} is unreachable: ${h.error}`, serverId: s.id, link: link.server(s.id) });
        if (h?.ok && h.setup && !h.setup.ready) {
            setupMissing.add(s.id);
            add({
                key: `setup:${s.id}`,
                kind: 'setup',
                severity: 'error',
                message: `Mostly-On cannot back up or restore on ${s.name}: ${h.setup.problems.join(' ')} Run the setup script for ${s.name} (Servers page).`,
                serverId: s.id,
                link: link.server(s.id),
            });
        }
        // Also while it is unreachable: an expired certificate may be why.
        const cert = certificateProblem(s, certificateOf(s));
        if (cert) add({ ...cert, key: `cert:${s.id}`, kind: 'certificate', serverId: s.id, link: link.server(s.id), reminderMs: DAILY_REMINDER_MS });
        // SHARE_ACCESS=sql: a server that does not reach the shared backup folder (share is null otherwise).
        if (h?.ok && h.share?.reachable === false) {
            add({
                key: `shareaccess:${s.id}`,
                kind: 'share_access',
                severity: 'error',
                message: h.share.missing
                    ? `${s.name} sees ${h.share.root}, but not ${h.share.missing} in it, where Mostly-On has written backups: its share is probably not mounted. Backups on ${s.name} wait, so they don't land on its own disk, and Mostly-On asks the other servers for its files. Check that the share is mounted for SQL Server on ${s.name}.`
                    : `${s.name} does not reach the shared backup folder ${h.share.root}: backups and restores there fail, and Mostly-On asks the other servers for its files. Check that the folder is mounted (or the share is reachable) for SQL Server on ${s.name}.`,
                serverId: s.id,
                link: link.server(s.id),
            });
        }
    }

    // Room to grow: free disk space where each reachable server keeps database files, and on the
    // backup share, and the size limit of SQL Server Express.
    const low = (v) => ({ warn: 'warn', err: 'error' })[spaceLevel(v)] ?? null;
    for (const s of serversRepo.list()) {
        if (!reachable.has(s.id)) continue;
        for (const v of health.getHealth(s.id).volumes ?? []) {
            const severity = low(v);
            if (!severity) continue;
            add({
                key: `disk:${s.id}:${v.mount}`,
                kind: 'disk_space',
                severity,
                message: `On ${s.name}, ${v.mount} has ${spaceText(v)}.${v.daysLeft == null ? '' : ` At the rate it grows, it is full in ${aboutDays(v.daysLeft)}.`} It holds files of ${someNames(v.databases)}: when it is full, they cannot grow, and restores there fail.`,
                serverId: s.id,
                link: link.server(s.id),
                ...(spaceLevel({ ...v, daysLeft: null }) === 'ok' ? { reminderMs: DAILY_REMINDER_MS } : {}),
            });
        }
        for (const d of health.getHealth(s.id).databases ?? []) {
            if (!d.sizeLimit) continue;
            const id = databases.replicasOnServer(s.id).find((r) => r.database_name.toLowerCase() === d.name.toLowerCase())?.database_id ?? null;
            if (id != null && pendingDrop(id)) continue;
            add({
                key: `size:${s.id}:${d.name}`,
                kind: 'size_limit',
                severity: 'warn',
                message: sizeLimitText(d.sizeLimit, `${d.name} on ${s.name}`),
                databaseId: id,
                serverId: s.id,
                link: link.server(s.id),
                reminderMs: DAILY_REMINDER_MS,
            });
        }
    }
    for (const sh of diskSpace.allShares()) {
        const severity = low(sh);
        if (!severity) continue;
        add({
            key: `share:${sh.path}`,
            kind: 'disk_space',
            severity,
            message: `The backup share (${sh.path}) has ${spaceText(sh)}. When it is full, backups fail and log shipping stops: free up space, shorten retention (Settings), or make the share bigger.`,
            link: `${link.base}/#/settings/backups`,
        });
    }

    const thresholdMinutes = settings.get('alerts.lag_threshold_minutes');
    const skippedNow = new Map(); // backups-only database id -> types that do not apply right now
    for (const db of databases.list()) {
        // Gone from a server that manages its databases automatically: dropped on purpose, most likely (an event says so).
        if (pendingDrop(db.id)) continue;
        const logSchedule = schedules.get(db.id, 'LOG');
        const reps = databases.replicas(db.id);
        const busy = holders(db.id).includes('exclusive');
        const primary = reps.find((r) => r.role === 'primary');
        const lags = lagOf(db.id, reps);
        const ref = (r, extra) => ({ databaseId: db.id, serverId: r.server_id, link: link.db(db.id), ...extra });

        for (const r of reps) {
            const up = reachable.has(r.server_id);
            const live = up ? health.dbState(r.server_id, db.name) : null;
            const stateText = live ? (live.isInStandby ? 'STANDBY' : live.state) : 'missing';

            if (r.role === 'primary') {
                if (up && !busy && (!live || live.state !== 'ONLINE' || live.isInStandby)) {
                    const message = isBackupOnly(db) ? `${dbLabel(db)} is ${stateText}, so it cannot be backed up` : `${db.name} is ${stateText} on its primary ${r.server_name}`;
                    add(ref(r, { key: `dbstate:${db.id}:${r.server_id}`, kind: 'db_state', severity: 'error', message }));
                }
                if (isBackupOnly(db) && live) skippedNow.set(db.id, skippedTypes(db, live, r.server_name));
                if (!isBackupOnly(db) && up && !busy && live?.recoveryModel && live.recoveryModel !== 'FULL') {
                    add(ref(r, recoveryCondition(db, r.server_name, live.recoveryModel, reps.some((x) => x.role === 'secondary'))));
                }
                continue;
            }

            if (r.role === 'diverged') {
                add(ref(r, { key: `diverged:${db.id}:${r.server_id}`, kind: 'diverged', severity: 'warn', message: `${r.server_name} holds an old, out-of-sync copy of ${db.name} after a failover; reinitialize it (Reinitialize) to make it a secondary again` }));
                if (live?.state === 'ONLINE' && !live.isInStandby) {
                    add(ref(r, { key: `split:${db.id}:${r.server_id}`, kind: 'split_brain', severity: 'error', message: `The old copy of ${db.name} on ${r.server_name} is online and accepts changes, so two servers may be taking changes at once (split brain); take it offline or reinitialize it` }));
                }
                continue;
            }

            // secondary
            if (r.chain_state === 'seeding') continue;
            if (r.chain_state === 'broken' || r.chain_state === 'needs_reseed') {
                const what = r.chain_state === 'broken' ? 'has stopped' : 'has stopped, and the copy needs reinitializing';
                add(ref(r, { key: `chain:${db.id}:${r.server_id}`, kind: 'chain', severity: 'error', message: `Shipping of ${db.name} to ${r.server_name} ${what}${r.chain_reason ? `: ${r.chain_reason}` : ''}` }));
            }
            if (busy || !up || r.chain_state !== 'ok') continue;
            if (!live || !(live.state === 'RESTORING' || (live.state === 'ONLINE' && live.isInStandby))) {
                add(ref(r, { key: `dbstate:${db.id}:${r.server_id}`, kind: 'db_state', severity: 'error', message: `${db.name} on the secondary ${r.server_name} is ${stateText} instead of receiving (RESTORING)` }));
            }
            // Its failed restores and growing lag have one cause and one fix: setup:<srv> says what to do.
            if (setupMissing.has(r.server_id)) continue;
            const l = lags.get(r.server_id);
            const limits = lagLimits(logSchedule, thresholdMinutes, r.restore_delay_minutes);
            // Paused, or catching up after a pause or a lowered delay (restores_paused_until set): behind on purpose.
            if (primary && reachable.has(primary.server_id) && !r.restores_paused_until && l?.seconds != null && l.seconds > limits.alert) {
                const gap = delayedGap(l, limits, r);
                const secondsUntil = (iso) => Math.max(0, (Date.parse(iso) - Date.now()) / 1000);
                add(ref(r, {
                    key: `lag:${db.id}:${r.server_id}`,
                    kind: 'lag',
                    severity: 'warn',
                    message:
                        `${db.name} on ${r.server_name} is ${formatDuration(l.seconds)} behind (${plural(l.files ?? 0, 'log')} not restored yet). ` +
                        `Expected: at most ${limits.delayMinutes ? `${formatDuration(limits.delayMinutes * 60)}, plus ` : ''}${formatDuration(limits.logMinutes * 60)}.` +
                        (gap
                            ? ` No log backup of ${db.name} was taken for ${formatDuration((Date.parse(gap.takenAt) - Date.parse(gap.since)) / 1000)}. ` +
                              `${r.server_name} will be restored once the most recent backup is ${formatDuration(limits.delayMinutes * 60)} old.`
                            : ''),
                }));
            }
            const [last] = restores.list({ databaseId: db.id, serverId: r.server_id, limit: 1 });
            if (last?.outcome === 'failed') {
                add(ref(r, { key: `restore:${db.id}:${r.server_id}`, kind: 'restore_failed', severity: 'error', message: `Restoring ${db.name} on ${r.server_name} failed: ${last.error || 'unknown error'}` }));
            }
        }
    }

    const dbNames = new Map(databases.list().map((d) => [d.id, dbLabel(d)]));
    const fullShare = new Map(); // server id -> labels of the backups that failed there because the destination is full
    for (const f of ops.failedBackups()) {
        // A DIFF or LOG that does not apply now (the database left FULL recovery): its old failure no longer matters.
        if (skippedNow.get(f.database_id)?.[f.backup_type]) continue;
        if (pendingDrop(f.database_id)) continue;
        if (f.server_id != null && isOutOfSpace(f.error)) {
            fullShare.set(f.server_id, [...(fullShare.get(f.server_id) ?? []), `${f.backup_type} of ${dbNames.get(f.database_id) ?? `database #${f.database_id}`}`]);
        }
        add({
            key: `backup:${f.database_id}:${f.backup_type}`,
            kind: 'backup_failed',
            severity: 'error',
            message: `${f.backup_type} backup of ${dbNames.get(f.database_id) ?? `database #${f.database_id}`} ${f.status === 'interrupted' ? 'was interrupted' : 'failed'}${f.error ? `: ${f.error}` : ''}`,
            databaseId: f.database_id,
            link: link.db(f.database_id),
        });
    }
    // Reactive: works on every server, also with SHARE_ACCESS=sql, where the share's free space is not read.
    for (const [serverId, failed] of fullShare) {
        const name = serversRepo.get(serverId)?.name ?? `server #${serverId}`;
        add({
            key: `sharefull:${serverId}`,
            kind: 'share_full',
            severity: 'error',
            message: `Backups on ${name} fail because their destination is full (${someNames(failed)}). Until there is room, log shipping stops: free up space on the backup share, shorten retention (Settings), or make the share bigger.`,
            serverId,
            link: link.server(serverId),
        });
    }

    for (const db of databases.list()) {
        if (!testRestores.getSchedule(db.id)?.scheduled || pendingDrop(db.id)) continue; // off, or following a disabled default
        const run = testRestores.latestFinished(db.id);
        const c = run && testRestoreCondition(db, run, databases.primaryOf(db.id)?.server_name);
        if (c) add({ ...c, key: `test_restore:${db.id}`, databaseId: db.id, serverId: run.server_id, link: link.db(db.id) });
    }

    for (const f of foreign.allUnacknowledged()) {
        const local = f.backup_only_server_id != null; // no secondaries: only restoring by hand needs the file
        add({
            key: `foreign:${f.backup_set_uuid}`,
            kind: 'foreign_backup',
            severity: f.type === 'LOG' && !local ? 'error' : 'warn',
            message: local
                ? `A ${f.type} backup of ${f.database_name} on ${f.server_name} was taken outside Mostly-On (${f.device})${f.type === 'LOG' ? '. Restoring it past that point also needs that file' : ''}`
                : `A ${f.type} backup of ${f.database_name} was taken outside Mostly-On, on ${f.server_name} (${f.device})${f.type === 'LOG' ? '. The secondaries never get the changes in it, so shipping stops' : ''}`,
            databaseId: f.database_id,
            serverId: f.server_id,
            link: link.db(f.database_id),
        });
    }

    for (const o of ops.needingAttention()) {
        const name = o.database_id ? dbNames.get(o.database_id) : null;
        // The advice once: an interrupted operation's error already says it.
        const advice = /resume|resolve/i.test(o.error ?? '') ? '' : ' Resume it or mark it resolved.';
        add({
            key: `op:${o.id}`,
            kind: 'operation',
            severity: 'error',
            message: `${OP_TITLES[o.type] || o.type} #${o.id}${name ? ` of ${name}` : ''} ${o.status === 'interrupted' ? 'was interrupted' : 'failed'}${o.error ? `: ${o.error.replace(/[.\s]+$/, '')}` : ''}.${advice}`,
            databaseId: o.database_id,
            serverId: o.server_id,
            link: link.activity,
        });
    }
    return out;
}

/**
 * The alert for a database's newest finished test restore, or null if it went well.
 * Returns { kind, severity, message }.
 */
export function testRestoreCondition(db, run, primaryName = null) {
    const label = dbLabel(db);
    if (run.checkdb === 'errors') {
        const where = primaryName ? `${label} on ${primaryName}` : label;
        return {
            kind: 'test_restore',
            severity: 'error',
            message:
                `CHECKDB found ${plural(run.checkdb_errors ?? 0, 'consistency error')} in a test restore of ${label} (${backupsText(run)}). ` +
                `The backup, and probably ${where}, is damaged: run DBCC CHECKDB on ${where} as soon as you can.`,
        };
    }
    if (run.status === 'failed') {
        const unreachable = /is unreachable/.test(run.error ?? '');
        return { kind: 'test_restore', severity: unreachable ? 'warn' : 'error', message: `The test restore of ${label} on ${run.server_name} failed: ${run.error || 'unknown error'}` };
    }
    if (run.checkdb === 'failed') {
        return { kind: 'test_restore', severity: 'warn', message: `The backups of ${label} restored fine on ${run.server_name}, but CHECKDB could not finish: ${run.checkdb_summary || 'unknown error'}` };
    }
    return null;
}

/**
 * Keys of conditions a successful check has just shown to be fixed, so their
 * alerts resolve without the debounce: a server whose setup script is in
 * place, or that presents a new certificate. (A setup alert that is only absent because the server cannot be
 * reached keeps the debounce.)
 */
export function confirmedFixed() {
    const out = new Set();
    for (const s of serversRepo.list()) {
        const h = health.getHealth(s.id);
        if (s.enabled && h?.ok && h.setup?.ready) out.add(`setup:${s.id}`);
        if (certificateLevel(certificateOf(s)) === 'ok') out.add(`cert:${s.id}`);
    }
    return out;
}

/**
 * The Activity entry for an alert that was raised or resolved (w: the row as
 * written, before: the row before it). Raised: at the alert's own level.
 * Resolved: with how long it lasted. None for a failed operation: its own
 * entry in Activity says it failed, and who resumed it or marked it resolved.
 */
export function alertEvent(w, before) {
    if (w.kind === 'operation') return null;
    const refs = { databaseId: w.database_id, serverId: w.server_id };
    const data = { key: w.key, kind: w.kind, severity: w.severity };
    if (w.status === 'active' && before?.status !== 'active') {
        return events.add(w.severity === 'error' ? 'error' : 'warn', 'alert', `Alert raised: ${w.message}`, { ...refs, data });
    }
    if (w.status === 'resolved' && before?.status === 'active') {
        const lasted = Math.max(0, Math.round((Date.parse(w.resolved_at) - Date.parse(w.first_seen_at)) / 1000));
        return events.add('info', 'alert', `Alert resolved after ${formatDuration(lasted)}: ${w.message}`, {
            ...refs,
            data: { ...data, first_seen_at: w.first_seen_at, lasted_seconds: lasted },
        });
    }
    return null;
}

function noticeLink(n, link) {
    if (n.link) return n;
    if (n.kind === 'operation') return { ...n, link: link.activity };
    if (n.databaseId) return { ...n, link: link.db(n.databaseId) };
    if (n.serverId) return { ...n, link: link.server(n.serverId) };
    return n;
}

/** One evaluation. Exported for tests and the API. */
export async function tick(now = Date.now()) {
    const s = settings.all();
    const debounceMs = s['alerts.debounce_seconds'] * 1000;
    const rows = new Map(alertsRepo.all().map((r) => [r.key, r]));
    const { writes, notices } = decide({
        conditions: collectConditions(),
        rows,
        memo,
        now,
        reminderMs: s['alerts.reminder_hours'] * 3_600_000,
        confirmMs: debounceMs,
        resolveMs: debounceMs,
        instantKinds: INSTANT_KINDS,
        clearedKeys: confirmedFixed(),
    });

    if (writes.length) {
        getDb().transaction(() => writes.forEach((w) => alertsRepo.upsert(w)))();
        for (const w of writes) alertEvent(w, rows.get(w.key));
        publish('alert.changed', {});
    }
    alertsRepo.purgeResolved(new Date(now - RESOLVED_KEEP_DAYS * 86_400_000).toISOString());

    if (!notices.length || !notifier.anyConfigured() || now < delivery.nextAttemptAt) return { writes, notices, sent: false };
    const link = links();
    const msg = formatBatch(notices.map((n) => noticeLink(n, link)), { publicUrl: link.base, now });
    try {
        await notifier.sendAll(msg);
        alertsRepo.markNotified([...new Set(notices.map((n) => n.key))], new Date(now).toISOString());
        if (delivery.failures) events.add('info', 'notify', 'Notifications are being delivered again');
        Object.assign(delivery, { lastSentAt: new Date().toISOString(), lastError: null, failures: 0, nextAttemptAt: 0 });
        publish('alert.changed', {});
        return { writes, notices, sent: true };
    } catch (err) {
        delivery.failures++;
        delivery.lastError = err.message;
        delivery.nextAttemptAt = now + Math.min(60_000 * 2 ** (delivery.failures - 1), 30 * 60_000);
        // Once per failure streak; the retry keeps going with backoff.
        if (delivery.failures === 1) events.add('warn', 'notify', `Could not send a notification (${err.message}); retrying with backoff`);
        publish('alert.changed', {}); // Activity shows that notifications are failing, and when the next attempt is
        return { writes, notices, sent: false, error: err.message };
    }
}

/** Re-evaluates shortly, after a user action that clears a condition. */
export function evaluateSoon() {
    if (!loopFn) return; // not started (tests)
    if (running) {
        soon = true; // the running evaluation schedules the next one quickly
        return;
    }
    clearTimeout(timer); // there is exactly one pending timer; replace it
    timer = setTimeout(loopFn, 300);
    timer.unref?.();
}

export function deliveryStatus() {
    return {
        channels: notifier.status(),
        lastSentAt: delivery.lastSentAt,
        lastError: delivery.lastError,
        nextAttemptAt: delivery.nextAttemptAt ? new Date(delivery.nextAttemptAt).toISOString() : null,
    };
}

export async function sendTest({ actor = null } = {}) {
    const { base } = links();
    const r = await notifier.sendAll({
        title: 'Mostly-On: test notification',
        message: `This is a test from Mostly-On at ${base}. Alerts will arrive like this.`,
        priority: 0,
        url: base,
        urlTitle: 'Open Mostly-On',
    });
    delivery.lastSentAt = new Date().toISOString();
    events.add('info', 'notify', `Test notification sent (${r.sent.join(', ')})`, { actor });
    return r;
}

let loopFn = null;
let soon = false;

export function start() {
    if (timer) return;
    // One chain of timers: only this function schedules the next run (evaluateSoon
    // replaces the pending timer, or asks this run to come back quickly).
    const loop = async () => {
        running = true;
        try {
            await tick();
        } catch (err) {
            log.error('Alert evaluation failed', { err });
        } finally {
            running = false;
        }
        timer = setTimeout(loop, soon ? 300 : settings.get('alerts.interval_seconds') * 1000);
        soon = false;
        timer.unref?.();
    };
    loopFn = loop;
    // Let the restore loops and the first health checks settle first.
    timer = setTimeout(loop, 5000);
    timer.unref?.();
}

export function stop() {
    clearTimeout(timer);
    timer = null;
    loopFn = null;
}

/** Test helper. */
export function _resetMemo() {
    memo = createMemo();
}
