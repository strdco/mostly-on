import { HttpError, idParam, actorOf } from '../router.js';
import * as databases from '../../store/repos/databases.js';
import * as backups from '../../store/repos/backups.js';
import * as schedules from '../../store/repos/schedules.js';
import * as testRestoresRepo from '../../store/repos/test-restores.js';
import * as testRestores from '../../engine/test-restores.js';
import { checkdbOffered } from '../../engine/ops/test-restore.js';
import * as foreign from '../../store/repos/foreign.js';
import * as ops from '../../store/repos/operations.js';
import * as events from '../../store/repos/events.js';
import * as health from '../../engine/health.js';
import * as retention from '../../engine/retention.js';
import * as settings from '../../store/repos/settings.js';
import { checkRetention, effectiveRetention, globalRetention } from '../../engine/retention-rules.js';
import { startBackup, BACKUP_TYPES } from '../../engine/backup.js';
import { validateSchedule } from '../../engine/schedule-math.js';
import { holders, exclusivePurpose } from '../../engine/locks.js';
import { lagOf } from '../../engine/restore-loop.js';
import { restoringNow } from '../../engine/restore.js';
import { withNames } from './operations.js';
import { evaluateSoon } from '../../notify/alerts.js';
import { syncFromHealth, unmanagedBackups } from '../../engine/discovery.js';
import { manageDatabase } from '../../engine/manage.js';
import { pendingDropAt } from '../../engine/auto-manage.js';
import { moveStatus } from '../../engine/ops/move.js';
import { pinnedProblem, startPinnedRestore, startBackupCopy } from '../../engine/ops/pitr.js';
import { publish } from '../../bus.js';
import { dbFolder } from '../../paths.js';
import { isBackupOnly, isSystemName, skippedTypes, dbLabel, SYSTEM_DATABASE_IDS, ONLY_FULL_MASTER } from '../../engine/backup-rules.js';

/**
 * Test restores of a database: schedule (null: never set up), last (the newest
 * finished run, or null), checkdb_offered (not for master), and what it does
 * right now: running { serverId, serverName, since, runId } or waiting { since, behind }.
 */
function testRestoreSummary(db) {
    return {
        schedule: testRestoresRepo.getSchedule(db.id) ?? null,
        last: testRestoresRepo.latestFinished(db.id) ?? null,
        checkdb_offered: checkdbOffered(db),
        ...testRestores.statusOf(db.id),
    };
}

const MAX_DESCRIPTION = 200; // public/views/database.js has the same limit
const MAX_PIN_NAME = 100; // so does this one

/** The name of a pinned backup, from a request: one line, or null for none. */
function pinName(v) {
    if (v == null) return null;
    if (typeof v !== 'string') throw new HttpError(400, 'name must be text');
    const name = v.replace(/\s+/g, ' ').trim() || null;
    if (name?.length > MAX_PIN_NAME) throw new HttpError(400, `name must be at most ${MAX_PIN_NAME} characters`);
    return name;
}

function mustGet(id) {
    const db = databases.get(id);
    if (!db || db.status !== 'managed') throw new HttpError(404, 'Database not found or not managed');
    return db;
}

/** Whether it is a system database: by its id on its primary, or by name while that is unknown. */
function isSystem(db, primaryLive) {
    return primaryLive?.databaseId != null ? SYSTEM_DATABASE_IDS.includes(primaryLive.databaseId) : isBackupOnly(db) && isSystemName(db.name);
}

/** Only what the Overview needs to list a database while it waits for the full summary. */
function brief(db) {
    const rows = databases.replicas(db.id);
    const primary = rows.find((r) => r.role === 'primary');
    return {
        id: db.id,
        name: db.name,
        label: dbLabel(db),
        description: db.description,
        system: isSystem(db, primary ? health.dbState(primary.server_id, db.name) : null),
        primary: primary ? { server_id: primary.server_id, server_name: primary.server_name } : null,
        has_secondaries: rows.some((r) => r.role !== 'primary'),
    };
}

/** Catalog intent joined with the live state from the latest health checks. */
function summary(db) {
    const rows = databases.replicas(db.id);
    const lags = lagOf(db.id, rows);
    const replicas = rows.map((r) => {
        const h = health.getHealth(r.server_id);
        const live = health.dbState(r.server_id, db.name);
        return {
            ...r,
            reachable: h ? h.ok : null,
            live: live ? { state: live.state, recoveryModel: live.recoveryModel, userAccess: live.userAccess, isInStandby: live.isInStandby } : null,
            lag: lags.get(r.server_id) || null,
            // A RESTORE runs there right now (not just its restore lock, which a quick "anything new?" check also takes).
            restoring: restoringNow(db.id, r.server_id),
        };
    });
    const primary = replicas.find((r) => r.role === 'primary') || null;
    const primaryLive = primary ? health.dbState(primary.server_id, db.name) : null;
    const backupOnly = isBackupOnly(db);
    const system = isSystem(db, primaryLive);
    const recoveryModel = primaryLive?.recoveryModel ?? null;
    const dropAt = pendingDropAt(db.id);
    return {
        id: db.id,
        name: db.name,
        label: dbLabel(db),
        description: db.description,
        family_guid: db.family_guid,
        created_at: db.created_at,
        // Backups only: on this one server, never shipped, failed over or restored (engine/backup-rules.js).
        backup_only: backupOnly,
        server_name: backupOnly ? db.backup_only_server_name : null,
        folder: backupOnly ? dbFolder(db.name, db.backup_only_server_name) : null, // under the backup share
        system,
        recovery_model: recoveryModel,
        // Types that do not apply right now ({ DIFF: why, LOG: why }); their schedules are skipped.
        skipped: backupOnly ? skippedTypes(db, { recoveryModel, databaseId: primaryLive?.databaseId ?? null }, primary?.server_name) : {},
        // A backups-only user database now in FULL recovery could be log shipped (stop managing it, then manage it again).
        can_ship: backupOnly && !system && recoveryModel === 'FULL',
        latest_foreign: backupOnly ? (foreign.list(db.id)[0] ?? null) : null,
        primary,
        replicas,
        // Gone from its server, which manages its databases automatically: when Mostly-On stops managing it unless it comes back.
        pending_drop_at: dropAt ? new Date(dropAt).toISOString() : null,
        latest: backups.latestByType(db.id),
        schedules: schedules.list(db.id),
        foreignLogBackups: foreign.unacknowledged(db.id),
        busy: holders(db.id),
        busy_with: exclusivePurpose(db.id), // what 'exclusive' in busy stands for: 'failover', 'rollback', 'restore' or null
        test_restore: testRestoreSummary(db),
        // own: this database's values (null = the global default); effective: what retention uses.
        retention: {
            own: { full: db.retention_full_days ?? null, diff: db.retention_diff_days ?? null, log: db.retention_log_days ?? null },
            effective: effectiveRetention(db, globalRetention(settings.all())),
        },
    };
}

export function databaseRoutes(router) {
    // ?brief=1: names and servers only (see brief()).
    router.get('/api/databases', async (ctx) => databases.list().map(ctx.query.brief === '1' ? brief : summary));

    router.get('/api/databases/:id', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        return {
            ...summary(db),
            move: moveStatus(db.id), // while it is being moved to another server
            // problem: why it cannot be restored from here, or null.
            pinned_backups: backups.pinned(db.id).map((f) => ({ ...f, problem: pinnedProblem(db, f) })),
            foreignBackups: foreign.list(db.id),
            operations: ops.list({ databaseId: db.id, limit: 20 }).map((op) => withNames(op)),
            // Operations that wait for a person (Resume or Mark resolved), however many newer ones there are.
            stuck_operations: ops
                .stuck(db.id)
                .map((op) => withNames(op))
                .filter((op) => op.resumable || op.resolvable)
                .filter((op, i, all) => !all.some((p) => p.id === op.parent_id)), // resuming the parent resumes it
        };
    });

    router.get('/api/databases/:id/backups', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const type = ctx.query.type;
        if (type && !['FULL', 'DIFF', 'LOG', 'DIVERGED'].includes(type)) throw new HttpError(400, 'Invalid type');
        return backups.list({ databaseId: db.id, type, limit: Number(ctx.query.limit) || 200 });
    });

    // The FULL backups a backups-only database can be put back to, newest first (its Restore… dialog).
    // problem: why one cannot be restored from here, or null.
    router.get('/api/databases/:id/restorable-fulls', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        return backups.list({ databaseId: db.id, type: 'FULL', includeDeleted: false, limit: 1000 }).map((f) => ({ ...f, problem: pinnedProblem(db, f) }));
    });

    // Start managing a database discovered on a server; it becomes the primary.
    // A system database, or one not in FULL recovery, is managed as backups
    // only, on this server (engine/backup-rules.js); any other is log shipped.
    router.post('/api/databases', async (ctx) => {
        const serverId = idParam(ctx.body?.server_id, 'server_id');
        const name = ctx.body?.name;
        if (typeof name !== 'string' || !name || name.length > 128) throw new HttpError(400, 'name is required');
        const { db, operation, warning } = await manageDatabase({ serverId, name, actor: actorOf(ctx) });
        ctx.status = 201;
        return { database: summary(db), operation, warning };
    });

    router.post('/api/databases/:id/unmanage', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const blocker = databases.unmanageBlocker(db.id);
        if (blocker) throw new HttpError(409, `${db.name} cannot stop being managed yet. ${blocker}`);
        if (ctx.body?.confirm !== db.name) throw new HttpError(400, 'Type the database name to confirm');
        if (holders(db.id).length) throw new HttpError(409, `${db.name} is busy (${holders(db.id).join(', ')})`);
        const primary = databases.primaryOf(db.id);
        databases.unmanage(db.id);
        events.add('warn', 'database', `Stopped managing ${dbLabel(db)}. Backups and schedules for it have stopped; files on disk are kept.`, {
            databaseId: db.id,
            actor: actorOf(ctx),
            errorLog: [primary?.server_id],
        });
        // List it as unmanaged right away rather than at the next health check.
        if (primary) syncFromHealth(primary.server_id);
        publish('database.changed', { databaseId: db.id });
        return { ok: true };
    });

    router.post('/api/databases/:id/backups', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const type = ctx.body?.type;
        if (!BACKUP_TYPES.includes(type)) throw new HttpError(400, 'type must be FULL, DIFF or LOG');
        // { pinned: true, name }: pin it too (FULL only).
        const pin = ctx.body?.pinned === true ? { name: pinName(ctx.body.name) } : null;
        const started = await startBackup(db.id, type, { trigger: 'manual', actor: actorOf(ctx), pin });
        ctx.status = 202;
        return { operation: started.operation, type: started.type };
    });

    // Pin a FULL backup ({ pinned: true, name }; again: rename it), or unpin it ({ pinned: false }).
    router.put('/api/databases/:id/backups/:fileId/pin', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const file = backups.get(idParam(ctx.params.fileId, 'fileId'));
        if (!file || file.database_id !== db.id) throw new HttpError(404, 'Backup not found');
        if (typeof ctx.body?.pinned !== 'boolean') throw new HttpError(400, 'pinned must be true or false');
        const note = (message) => events.add('info', 'backup', message, { databaseId: db.id, data: { file: file.rel_path }, actor: actorOf(ctx) });
        let saved;
        if (ctx.body.pinned) {
            const name = pinName(ctx.body.name);
            if (file.type !== 'FULL') throw new HttpError(409, 'Only FULL backups can be pinned');
            if (!file.pinned_at && file.file_status !== 'present') throw new HttpError(409, 'That backup file is no longer on the backup share');
            saved = backups.pin(file.id, { name, by: actorOf(ctx) });
            const called = name ? ` as “${name}”` : '';
            if (!file.pinned_at) note(`Pinned the FULL backup of ${dbLabel(db)} from ${file.backup_finish}${called}: retention keeps it`);
            else if (name !== file.pin_name) note(name ? `Renamed the pinned backup of ${dbLabel(db)} from ${file.backup_finish} to “${name}”` : `Removed the name of the pinned backup of ${dbLabel(db)} from ${file.backup_finish}`);
        } else {
            saved = backups.unpin(file.id);
            if (file.pinned_at) note(`Unpinned the FULL backup of ${dbLabel(db)} from ${file.backup_finish}${file.pin_name ? ` (“${file.pin_name}”)` : ''}: retention applies to it again`);
        }
        publish('database.changed', { databaseId: db.id });
        return saved;
    });

    // Restore this FULL backup: a pinned one, or any one of a backups-only database.
    // { confirm } puts the database itself back to it; { mode: 'copy', target_server_id, new_name } restores it as a new database.
    router.post('/api/databases/:id/backups/:fileId/restore', async (ctx) => {
        const b = ctx.body || {};
        if (b.mode != null && !['copy', 'rollback'].includes(b.mode)) throw new HttpError(400, 'mode must be copy or rollback');
        const [id, fileId] = [idParam(ctx.params.id), idParam(ctx.params.fileId, 'fileId')];
        const started =
            b.mode === 'copy'
                ? await startBackupCopy(id, fileId, { targetServerId: idParam(b.target_server_id, 'target_server_id'), newName: b.new_name, actor: actorOf(ctx) })
                : await startPinnedRestore(id, fileId, { confirm: b.confirm, actor: actorOf(ctx) });
        ctx.status = 202;
        return { operation: started.operation };
    });

    router.put('/api/databases/:id/schedules/:type', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const type = ctx.params.type;
        if (!BACKUP_TYPES.includes(type)) throw new HttpError(400, 'Invalid backup type');
        if (!schedules.list(db.id).some((x) => x.backup_type === type)) {
            throw new HttpError(409, db.name === 'master' && isBackupOnly(db) ? ONLY_FULL_MASTER : `${dbLabel(db)} has no ${type} schedule`);
        }
        // { use_default: true }: follow the default schedule (Settings) again.
        if (ctx.body?.use_default === true) {
            const s = schedules.useDefault(db.id, type);
            events.add('info', 'schedule', `${type} schedule of ${dbLabel(db)} follows the default again`, { databaseId: db.id, actor: actorOf(ctx) });
            publish('database.changed', { databaseId: db.id });
            return s;
        }
        const v = validateSchedule(ctx.body || {});
        const s = schedules.update(db.id, type, v);
        events.add('info', 'schedule', `${type} schedule of ${dbLabel(db)} changed`, { databaseId: db.id, data: v, actor: actorOf(ctx) });
        publish('database.changed', { databaseId: db.id });
        return s;
    });

    // Test restores: { enabled, kind, at_time, weekday, every_days, start_date, server_id, checkdb }.
    router.put('/api/databases/:id/test-restore', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const saved = testRestores.saveSchedule(db.id, ctx.body || {}, { actor: actorOf(ctx) });
        evaluateSoon(); // switched off: its alert no longer applies
        return saved;
    });

    // "Test now": starts as soon as its server is free.
    router.post('/api/databases/:id/test-restore/run', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const status = testRestores.runNow(db.id, { actor: actorOf(ctx) });
        ctx.status = 202;
        return status;
    });

    router.get('/api/databases/:id/test-restores', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const limit = Math.min(Math.max(1, Number(ctx.query.limit) || 50), 500);
        return testRestoresRepo.list(db.id, { limit });
    });

    // With each database's newest backups from msdb (any tool took them); backups_checked_at null: not read yet.
    // backups_not_needed: the person's "Does not need backup" mark, or null.
    router.get('/api/discovered', async (ctx) =>
        databases.discovered({ includeDismissed: ctx.query.include_dismissed === '1' }).map((d) => {
            const b = unmanagedBackups(d.server_id, d.name, d.first_seen_at);
            return { ...d, latest: b?.latest ?? {}, backups_checked_at: b?.checkedAt ?? null, read_only: !!health.dbState(d.server_id, d.name)?.isReadOnly };
        }),
    );

    router.post('/api/discovered/dismiss', async (ctx) => {
        const serverId = idParam(ctx.body?.server_id, 'server_id');
        if (typeof ctx.body?.name !== 'string') throw new HttpError(400, 'name is required');
        if (!databases.dismissDiscovered(serverId, ctx.body.name, ctx.body.dismissed !== false)) throw new HttpError(404, 'Not found');
        publish('discovery.changed', { serverId });
        return { ok: true };
    });

    // "Does not need backup": the Overview stops warning about the backups of a database
    // Mostly-On does not manage. Why comes from its state now: read-only (backed up before
    // it was made read-only; lapses once writable) or not (it can be recreated). Managing it
    // removes the mark, so there is no way to clear it here.
    router.post('/api/discovered/backups-not-needed', async (ctx) => {
        const b = ctx.body || {};
        const serverId = idParam(b.server_id, 'server_id');
        if (typeof b.name !== 'string') throw new HttpError(400, 'name is required');
        if (b.note != null && (typeof b.note !== 'string' || b.note.length > 500)) throw new HttpError(400, 'note must be text of at most 500 characters');
        const d = databases.discovered({ includeDismissed: true }).find((x) => x.server_id === serverId && x.name === b.name);
        if (!d) throw new HttpError(404, 'Not found among the databases Mostly-On does not manage');
        const live = health.dbState(serverId, d.name);
        if (!live) throw new HttpError(409, `${d.server_name} has not answered its latest health check, so Mostly-On cannot tell whether ${d.name} is read-only. Try again once it has.`);
        const reason = live.isReadOnly ? 'read_only' : 'recreatable';
        const note = b.note?.trim() || null;
        databases.setBackupsNotNeeded(serverId, d.name, { reason, note, by: actorOf(ctx) });
        const why = reason === 'read_only' ? 'read-only, backed up before it was made read-only' : 'it can be recreated';
        events.add('info', 'discovery', `Database ${d.name} on ${d.server_name} marked as not needing backups (${why})`, { serverId, data: note ? { note } : null, actor: actorOf(ctx) });
        publish('discovery.changed', { serverId });
        return { ok: true, reason };
    });

    router.post('/api/foreign-backups/:uuid/acknowledge', async (ctx) => {
        if (!foreign.acknowledge(String(ctx.params.uuid).toLowerCase())) throw new HttpError(404, 'Unknown or already acknowledged');
        evaluateSoon();
        events.add('info', 'foreign-backup', `Backup taken outside Mostly-On acknowledged (backup set ${ctx.params.uuid})`, { actor: actorOf(ctx) });
        return { ok: true };
    });

    // What the database is, in a person's own words: one line, or empty for none.
    router.put('/api/databases/:id/description', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const text = ctx.body?.description ?? '';
        if (typeof text !== 'string') throw new HttpError(400, 'description must be text');
        const description = text.replace(/\s+/g, ' ').trim() || null;
        if (description?.length > MAX_DESCRIPTION) throw new HttpError(400, `description must be at most ${MAX_DESCRIPTION} characters`);
        if (description === db.description) return summary(db);
        const updated = databases.setDescription(db.id, description);
        events.add('info', 'database', description ? `Description of ${dbLabel(db)} set to "${description}"` : `Description of ${dbLabel(db)} removed`, { databaseId: db.id, actor: actorOf(ctx) });
        publish('database.changed', { databaseId: db.id });
        return summary(updated);
    });

    // A database's own retention days; null (or empty) = use the global value.
    router.put('/api/databases/:id/retention', async (ctx) => {
        const db = mustGet(idParam(ctx.params.id));
        const b = ctx.body || {};
        const days = (k) => {
            const v = b[k];
            if (v === null || v === undefined || v === '') return null;
            const n = Number(v);
            if (!Number.isInteger(n) || n < 1 || n > 3650) throw new HttpError(400, `${k} must be a whole number of days (1-3650), or empty for the default`);
            return n;
        };
        const own = { full: days('full_days'), diff: days('diff_days'), log: days('log_days') };
        const effective = effectiveRetention({ retention_full_days: own.full, retention_diff_days: own.diff, retention_log_days: own.log }, globalRetention(settings.all()));
        const problem = checkRetention(effective);
        if (problem) throw new HttpError(400, problem);
        const updated = databases.setRetention(db.id, own);
        events.add('info', 'retention', `Backup retention of ${dbLabel(db)}: FULL ${effective.full}, DIFF ${effective.diff}, LOG ${effective.log} days`, { databaseId: db.id, data: own, actor: actorOf(ctx) });
        publish('database.changed', { databaseId: db.id });
        return summary(updated);
    });

    router.post('/api/retention/run', async (ctx) => retention.runAll({ dryRun: ctx.body?.dryRun !== false, actor: actorOf(ctx) }));
}
