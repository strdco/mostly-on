// Discovery of databases that could be managed, and detection of backups the
// controller did not take ("foreign" backups).
import * as share from '../share/index.js';
import * as databases from '../store/repos/databases.js';
import * as serversRepo from '../store/repos/servers.js';
import * as backups from '../store/repos/backups.js';
import * as foreign from '../store/repos/foreign.js';
import * as ops from '../store/repos/operations.js';
import * as testRestores from '../store/repos/test-restores.js';
import * as events from '../store/repos/events.js';
import * as inspect from '../sql/inspect.js';
import * as health from './health.js';
import { recordBackupFile } from './backup.js';
import { translatePath } from '../paths.js';
import { pathOpts } from './context.js';
import { subscribe, publish } from '../bus.js';
import { log } from '../log.js';
import { isBackupOnly, dbLabel, SYSTEM_DATABASE_IDS } from './backup-rules.js';

const FOREIGN_SCAN_MS = 60_000;
const LOOKBACK_MS = 3 * 86400_000;
const UNMANAGED_SCAN_MS = 5 * 60_000;
let unsubscribe = null;
let timer = null;
let scanning = false;

// The newest backups of the databases Mostly-On does not manage, from msdb
// (whichever tool took them), for the Overview's "Not managed" list.
const unmanagedLatest = new Map(); // serverId -> { checkedAt, byName: Map<name, { FULL?, DIFF?, LOG? }> }
const unmanagedTried = new Map(); // serverId -> last attempt (ms), failed ones too, so a failing server is not asked every minute

/** Updates the list of manageable databases on a server from its latest health check. */
export function syncFromHealth(serverId) {
    const h = health.getHealth(serverId);
    if (!h?.ok) return;
    const managed = databases.namesManagedOn(serverId);
    // A test restore's copy comes and goes: never "not managed", never managed automatically.
    const testCopies = testRestores.activeCopies(serverId);
    const candidates = h.databases.filter((d) => d.state === 'ONLINE' && !managed.has(d.name) && !testCopies.has(d.name));
    const added = databases.syncDiscovered(serverId, candidates);
    const server = serversRepo.get(serverId);
    for (const d of added) {
        if (SYSTEM_DATABASE_IDS.includes(d.databaseId)) continue; // every server has them: no news
        if (d.recoveryModel === 'FULL') {
            events.add('info', 'discovery', `Database ${d.name} on ${server.name} is in FULL recovery and can be managed`, { serverId });
        } else {
            events.add('info', 'discovery', `Database ${d.name} on ${server.name} is in ${d.recoveryModel} recovery: it can be managed for backups only (no secondaries)`, { serverId });
        }
    }
    if (added.length) {
        publish('discovery.changed', { serverId });
        // Their backup history at once, not at the next scan.
        scanUnmanagedBackups(serverId).catch((err) => log.warn('Reading the backup history failed', { server: server?.name, err }));
    }
}

/**
 * Reads the newest backups of the databases not managed on a server from its msdb:
 * only those of each database as it is now (its family_guid in the latest health check).
 */
export async function scanUnmanagedBackups(serverId) {
    unmanagedTried.set(serverId, Date.now());
    const sets = await inspect.latestBackups(serverId);
    const h = health.getHealth(serverId);
    if (!h?.ok) return;
    const familyOf = new Map(h.databases.map((d) => [d.name, d.familyGuid]));
    const managed = databases.namesManagedOn(serverId);
    const byName = new Map();
    for (const b of sets) {
        if (managed.has(b.name) || !b.familyGuid || familyOf.get(b.name) !== b.familyGuid) continue;
        if (!byName.has(b.name)) byName.set(b.name, {});
        byName.get(b.name)[b.type] = { backup_finish: b.backup_finish, device: b.device };
    }
    const prev = unmanagedLatest.get(serverId);
    unmanagedLatest.set(serverId, { checkedAt: new Date().toISOString(), byName });
    if (!prev || JSON.stringify([...prev.byName]) !== JSON.stringify([...byName])) publish('discovery.changed', { serverId });
}

/**
 * The newest backups of an unmanaged database: { checkedAt, latest: { FULL?, DIFF?, LOG? } },
 * or null while unknown (msdb not read since the database was first seen at `seenAt`).
 */
export function unmanagedBackups(serverId, name, seenAt = null) {
    const e = unmanagedLatest.get(serverId);
    if (!e || (seenAt && e.checkedAt < seenAt)) return null;
    return { checkedAt: e.checkedAt, latest: e.byName.get(name) ?? {} };
}

export async function scanAllUnmanaged() {
    for (const s of serversRepo.list()) {
        if (!s.enabled || !health.getHealth(s.id)?.ok) continue;
        if (Date.now() - (unmanagedTried.get(s.id) ?? 0) < UNMANAGED_SCAN_MS) continue;
        try {
            await scanUnmanagedBackups(s.id);
        } catch (err) {
            log.warn('Reading the backup history failed', { server: s.name, err });
        }
    }
}

/**
 * Compares msdb backup history on a database's primary with the catalog.
 *  - Our own backups missing from the catalog (crash after BACKUP) are imported.
 *  - Non-copy-only backups we did not take are recorded and reported. A
 *    foreign LOG backup breaks the controller's log chain.
 */
export async function scanForeign(db) {
    const primary = databases.primaryOf(db.id);
    if (!primary || !db.family_guid) return;
    const server = serversRepo.get(primary.server_id);
    const since = new Date(Math.max(new Date(db.created_at).getTime(), Date.now() - LOOKBACK_MS));
    const sets = await inspect.backupsetsSince(server.id, db.name, db.family_guid, since);
    let changed = false;

    for (const bs of sets) {
        if (backups.byUuid(bs.backup_set_uuid) || foreign.isKnown(bs.backup_set_uuid)) continue;

        const own = ownBackupClaim(db, server, bs);
        if (own) {
            // Still being recorded by its own operation: leave it alone.
            if (['running', 'queued'].includes(own.op.status)) continue;
            if (await tryImportOwn(db, server, bs, own.relPath, own.op.params.pin)) {
                changed = true;
                continue;
            }
        }
        if (bs.is_copy_only) continue; // copy-only backups do not affect the chain

        // Other tools often back up system databases too. For a backups-only
        // database (no secondaries) only a LOG backup matters: restoring past
        // it needs that file. A FULL or DIFF is noted, without an alert.
        const local = isBackupOnly(db);
        const isNew = foreign.record({
            acknowledged: local && bs.type !== 'LOG',
            uuid: bs.backup_set_uuid,
            databaseId: db.id,
            serverId: server.id,
            type: bs.type,
            finishAt: bs.backup_finish,
            device: bs.devices.join(', '),
        });
        if (!isNew) continue;
        changed = true;
        const where = `${bs.devices.join(', ')} at ${bs.backup_finish}`;
        const refs = { databaseId: db.id, serverId: server.id, data: { uuid: bs.backup_set_uuid, devices: bs.devices, firstLsn: bs.first_lsn, lastLsn: bs.last_lsn } };
        if (local) {
            if (bs.type === 'LOG') {
                events.add('warn', 'foreign-backup', `A LOG backup of ${dbLabel(db)} was taken outside Mostly-On (${where}). Restoring it past that point also needs that file. Stop the other tool, or make it use COPY_ONLY.`, refs);
                publish('foreign.detected', { databaseId: db.id, type: 'LOG' });
            } else {
                events.add('info', 'foreign-backup', `A ${bs.type} backup of ${dbLabel(db)} was taken outside Mostly-On (${where}). Another tool still backs it up; turn that job off if Mostly-On should be the only one.`, refs);
            }
        } else if (bs.type === 'LOG') {
            events.add('error', 'foreign-backup', `A LOG backup of ${db.name} was taken outside Mostly-On, on ${server.name} (${where}). The secondaries never get the changes in it, so shipping stops. Stop the other tool (or make it use COPY_ONLY), then reinitialize the secondaries.`, refs);
            publish('foreign.detected', { databaseId: db.id, type: 'LOG' });
        } else if (bs.type === 'FULL') {
            events.add('warn', 'foreign-backup', `A FULL backup of ${db.name} was taken outside Mostly-On, on ${server.name} (${where}). DIFF backups build on the last FULL, so Mostly-On takes a FULL of its own instead of its next DIFF.`, refs);
        } else {
            events.add('info', 'foreign-backup', `A ${bs.type} backup of ${db.name} was taken outside Mostly-On, on ${server.name} (${where}).`, refs);
        }
    }
    if (changed) publish('database.changed', { databaseId: db.id });
}

/**
 * The operation that took a backup set described as Mostly-On's ("mostly-on
 * op:N"), and the file's path in the catalog; null if the backup is not
 * really Mostly-On's. Anyone who may take a backup can write that
 * description, so it only counts if operation N is about this database and
 * recorded this very file before taking it. Otherwise the backup is foreign.
 */
export function ownBackupClaim(db, server, bs) {
    const opId = Number(/^mostly-on op:(\d+)(?: |$)/.exec(bs.description ?? '')?.[1]);
    if (!opId || bs.devices.length !== 1 || !['FULL', 'DIFF', 'LOG'].includes(bs.type)) return null;
    const op = ops.get(opId);
    if (!op || op.database_id !== db.id) return null;
    let relPath;
    try {
        relPath = translatePath(bs.devices[0], server, pathOpts('sql', 'rel'));
    } catch {
        return null;
    }
    // Every operation saves the path of its backup before taking it (backup: relPath, tail-log: tailRelPath).
    const recorded = [op.ctx?.relPath, op.ctx?.tailRelPath, op.ctx?.safetyRelPath];
    return recorded.includes(relPath) ? { op, relPath } : null;
}

async function tryImportOwn(db, server, bs, relPath, pin) {
    if (backups.byRelPath(relPath)) return false;
    // Only a file still on the shared folder; 'unknown' (nobody could look) waits for the next scan.
    if ((await share.exists({ database_id: db.id, server_id: server.id, rel_path: relPath }, { prefer: server.id })) !== true) return false;
    const file = recordBackupFile({ db, server, bs, relPath, pin });
    events.add('warn', 'backup', `Found a ${bs.type} backup Mostly-On took but had not recorded (${relPath}); it is recorded now`, {
        databaseId: db.id,
        serverId: server.id,
        data: { fileId: file.id },
    });
    publish('backup.finished', { databaseId: db.id, serverId: server.id, type: bs.type, fileId: file.id });
    return true;
}

export async function scanAllForeign() {
    if (scanning) return;
    scanning = true;
    try {
        for (const db of databases.list()) {
            const primary = databases.primaryOf(db.id);
            if (!primary || !health.getHealth(primary.server_id)?.ok) continue;
            try {
                await scanForeign(db);
            } catch (err) {
                log.warn('Foreign backup scan failed', { database: db.name, err });
            }
        }
    } finally {
        scanning = false;
    }
}

export function start() {
    unsubscribe = subscribe((evt) => {
        if (evt.type === 'server.health' && evt.payload.ok) {
            try {
                syncFromHealth(evt.payload.serverId);
            } catch (err) {
                log.error('Discovery failed', { err });
            }
        }
    });
    for (const s of serversRepo.list()) syncFromHealth(s.id);
    const loop = async () => {
        await scanAllForeign();
        await scanAllUnmanaged();
        timer = setTimeout(loop, FOREIGN_SCAN_MS);
        timer.unref?.();
    };
    timer = setTimeout(loop, 5000);
}

export function stop() {
    unsubscribe?.();
    clearTimeout(timer);
}
