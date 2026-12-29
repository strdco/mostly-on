// Pinned backups: retention keeps them, and a database restored to one, again
// and again, keeps a usable history (src/store/repos/forks.js, chain.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as forks from '../../src/store/repos/forks.js';
import * as backups from '../../src/store/repos/backups.js';
import { onLineage, retentionPlan } from '../../src/engine/chain.js';
import { startBackup } from '../../src/engine/backup.js';
import * as health from '../../src/engine/health.js';
import * as ops from '../../src/store/repos/operations.js';
import { pinnedProblem, startPinnedRestore, startBackupCopy, startPointInTime } from '../../src/engine/ops/pitr.js';
import { databaseRoutes } from '../../src/http/routes/databases.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

function setup() {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const s1 = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const db = databases.manage({ name: 'Sales', familyGuid: 'fam', primaryServerId: s1.id });
    forks.ensureRoot(db.id, 'ROOT');
    return { s1, db };
}

const log = (first, last, from, to) => ({ type: 'LOG', first_lsn: String(first), last_lsn: String(last), first_recovery_fork_guid: from, recovery_fork_guid: to });

test('restoring the same backup twice: the next log backup is on the lineage both times', () => {
    const { db } = setup();
    // The pinned FULL ends at LSN 110 on ROOT; SQL Server branches off ROOT there, every time.
    forks.recordRecovered(db.id, { forkGuid: 'A', forkPointLsn: '110', parentForkGuid: 'ROOT' });
    assert.ok(onLineage(log(100, 200, 'ROOT', 'A'), forks.lineage(db.id)));
    forks.recordRecovered(db.id, { forkGuid: 'B', forkPointLsn: '110', parentForkGuid: 'ROOT' });
    assert.ok(onLineage(log(100, 220, 'ROOT', 'B'), forks.lineage(db.id)), 'the first log after the second restore');
    assert.ok(!onLineage(log(100, 200, 'ROOT', 'A'), forks.lineage(db.id)), 'the first restore is an abandoned branch now');
});

test('a backup on an abandoned branch can be restored, and restored again', () => {
    const { db } = setup();
    const full = (last, fork) => ({ type: 'FULL', first_lsn: '1', last_lsn: String(last), first_recovery_fork_guid: fork, recovery_fork_guid: fork });
    const newer = full(300, 'ROOT');
    forks.recordRecovered(db.id, { forkGuid: 'A', forkPointLsn: '110', parentForkGuid: 'ROOT' }); // back to a backup ending at 110
    assert.ok(!onLineage(newer, forks.lineage(db.id)), 'the newer backup is on the abandoned branch');
    forks.recordRecovered(db.id, { forkGuid: 'B', forkPointLsn: '300', parentForkGuid: 'ROOT' }); // and forward to the newer one
    assert.ok(onLineage(newer, forks.lineage(db.id)));
    assert.ok(onLineage(log(290, 400, 'ROOT', 'B'), forks.lineage(db.id)));
});

test('a parent fork from before the database was managed again becomes a root', () => {
    const { db } = setup();
    forks.reset(db.id, 'NEWROOT');
    assert.equal(forks.recordRecovered(db.id, { forkGuid: 'A', forkPointLsn: '110', parentForkGuid: 'OLD' }), true);
    assert.deepEqual(forks.lineage(db.id).map((f) => f.fork_guid), ['OLD', 'A']);
    assert.ok(onLineage(log(100, 200, 'OLD', 'A'), forks.lineage(db.id)));
    assert.equal(forks.recordRecovered(db.id, { forkGuid: 'A', forkPointLsn: '110', parentForkGuid: 'OLD' }), false, 'once');
    forks.recordRecovered(db.id, { forkGuid: 'C', forkPointLsn: '200' });
    assert.deepEqual(forks.lineage(db.id).map((f) => f.fork_guid), ['OLD', 'A', 'C'], 'without a parent (a failover): the newest fork');
});

test('retention never deletes a pinned backup, also of a dropped database, until it is unpinned', () => {
    const f = (id, day, extra = {}) => ({ id, type: 'FULL', first_lsn: String(id), last_lsn: String(id * 10), backup_set_uuid: `u${id}`, file_status: 'present', backup_finish: new Date(Date.UTC(2026, 0, day)).toISOString(), ...extra });
    const plan = (files, dropped = false) => retentionPlan({ files, secondaries: [], retentionDays: { FULL: 7, DIFF: 7, LOG: 3 }, now: new Date(Date.UTC(2026, 5, 1)), dropped });
    const pinned = f(1, 1, { pinned_at: '2026-01-01T00:00:00.000Z' });
    const files = [pinned, f(2, 2), f(3, 3)];
    assert.deepEqual(plan(files).deletable.map((x) => x.id), [2], '3 is the newest FULL');
    assert.equal(plan(files).protectedIds.get(1), 'pinned');
    assert.deepEqual(plan(files, true).deletable.map((x) => x.id), [2, 3]);
    assert.deepEqual(plan([{ ...pinned, pinned_at: null }, ...files.slice(1)]).deletable.map((x) => x.id), [1, 2]);
});

let nextFile = 1;
const addFile = (db, server, extra = {}) =>
    backups.insert({
        database_id: db.id, server_id: server.id, type: 'FULL', rel_path: `x/FULL/f${nextFile++}.bak`, first_lsn: '1', last_lsn: '2', checkpoint_lsn: '1', database_backup_lsn: '1',
        family_guid: 'fam', recovery_fork_guid: 'ROOT', first_recovery_fork_guid: 'ROOT', backup_set_uuid: `u${nextFile}`, backup_start: '2026-01-01T00:00:00.000Z',
        backup_finish: '2026-01-01T00:00:05.000Z', size_bytes: 1, has_checksum: 1, is_copy_only: 0, ...extra,
    });

/** Calls PUT .../pin the way the router does. */
function pinApi() {
    const handlers = new Map();
    const add = (method) => (path, fn) => handlers.set(`${method} ${path}`, fn);
    databaseRoutes({ get: add('GET'), post: add('POST'), put: add('PUT'), delete: add('DELETE') });
    const handler = handlers.get('PUT /api/databases/:id/backups/:fileId/pin');
    return (db, file, body) => handler({ params: { id: String(db.id), fileId: String(file.id) }, body, user: { username: 'alice' }, query: {} });
}

test('pinning: only a FULL that is still on disk, and only through its own database', async () => {
    const { s1, db } = setup();
    const other = databases.manage({ name: 'Other', familyGuid: 'fam2', primaryServerId: s1.id });
    const pin = pinApi();
    const full = addFile(db, s1);
    const status = (code, re) => (err) => err.status === code && re.test(err.message);

    await pin(db, full, { pinned: true, name: '  Before   release 4.2 ' });
    assert.equal(backups.get(full.id).pin_name, 'Before release 4.2');
    const since = backups.get(full.id).pinned_at;
    await pin(db, full, { pinned: true, name: 'Renamed' });
    assert.deepEqual([backups.get(full.id).pin_name, backups.get(full.id).pinned_at], ['Renamed', since]);
    assert.deepEqual(backups.pinned(db.id).map((f) => f.id), [full.id]);
    await pin(db, full, { pinned: false });
    assert.deepEqual([backups.get(full.id).pin_name, backups.get(full.id).pinned_at], [null, null]);

    await assert.rejects(pin(db, addFile(db, s1, { type: 'LOG' }), { pinned: true }), status(409, /Only FULL/));
    const gone = addFile(db, s1);
    backups.markStatus(gone.id, 'deleted');
    await assert.rejects(pin(db, gone, { pinned: true }), status(409, /no longer on the backup share/));
    await assert.rejects(pin(other, full, { pinned: true }), status(404, /not found/));
    await assert.rejects(pin(db, full, {}), status(400, /true or false/));
    await assert.rejects(pin(db, full, { pinned: true, name: 'x'.repeat(101) }), status(400, /at most 100/));
    await assert.rejects(startBackup(db.id, 'LOG', { pin: { name: null } }), status(400, /Only FULL/));
});

test('restoring a pinned backup is refused without the name, unpinned, from another family, and for system databases', async () => {
    const { s1, db } = setup();
    const status = (code, re) => (err) => err.status === code && re.test(err.message);
    const file = addFile(db, s1);
    await assert.rejects(startPinnedRestore(db.id, file.id, { confirm: 'Sales' }), status(409, /not pinned/));
    backups.pin(file.id);
    await assert.rejects(startPinnedRestore(db.id, file.id, { confirm: 'sales' }), status(400, /Type the database name/));
    await assert.rejects(startPinnedRestore(db.id, file.id, { confirm: 'Sales' }), status(503, /must be online/), 'everything but the server is fine');

    const old = backups.pin(addFile(db, s1, { family_guid: 'earlier' }).id);
    await assert.rejects(startPinnedRestore(db.id, old.id, { confirm: 'Sales' }), status(409, /earlier database called Sales/));
    assert.match(pinnedProblem(db, old), /earlier database/);
    assert.equal(pinnedProblem(db, file), null);

    const master = databases.manage({ name: 'master', familyGuid: null, primaryServerId: s1.id, backupOnly: true, fullOnly: true });
    const sys = backups.pin(addFile(master, s1, { family_guid: null }).id);
    await assert.rejects(startPinnedRestore(master.id, sys.id, { confirm: 'master' }), status(409, /never restores system databases/));

    // A user database managed as backups only: a pinned restore gets past the rules, a point in time still does not.
    const util = databases.manage({ name: 'Util', familyGuid: null, primaryServerId: s1.id, backupOnly: true });
    const pinned = backups.pin(addFile(util, s1, { family_guid: null }).id);
    await assert.rejects(startPinnedRestore(util.id, pinned.id, { confirm: 'Util' }), status(503, /must be online/));
    // It has no point in time to go back to, so its other full backups can be restored too, but only full ones.
    const unpinned = addFile(util, s1, { family_guid: null });
    await assert.rejects(startPinnedRestore(util.id, unpinned.id, { confirm: 'util' }), status(400, /Type the database name/));
    await assert.rejects(startPinnedRestore(util.id, unpinned.id, { confirm: 'Util' }), status(503, /must be online/));
    await assert.rejects(startPinnedRestore(util.id, addFile(util, s1, { type: 'LOG', family_guid: null }).id, { confirm: 'Util' }), status(409, /Only a FULL backup/));
    await assert.rejects(startPinnedRestore(master.id, addFile(master, s1, { family_guid: null }).id, { confirm: 'master' }), status(409, /never restores system databases/));
    await assert.rejects(startPointInTime(util.id, { mode: 'rollback', at: '2026-01-02T00:00:00.000Z', confirm: 'Util' }), status(409, /does not perform managed restores/));
});

test('a FULL backup of a backups-only database can be restored as a copy, never over something else', async () => {
    const { s1, db } = setup();
    const status = (code, re) => (err) => err.status === code && re.test(err.message);
    const add = (name) => servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/b' }), crypto.randomBytes(32));
    const [old, down] = [add('old'), add('down')];
    const up = (s, major, dbs = []) => health._setForTests(s.id, { ok: true, info: { majorVersion: major }, databases: dbs.map((name) => ({ name, state: 'ONLINE' })) });
    up(s1, 16, ['Util', 'Taken']);
    up(old, 15);
    health._setForTests(down.id, { ok: false, databases: [] });
    const util = databases.manage({ name: 'Util', familyGuid: null, primaryServerId: s1.id, backupOnly: true });
    const full = addFile(util, s1, { family_guid: null });
    const copy = (d, file, targetServerId, newName) => startBackupCopy(d.id, file.id, { targetServerId, newName });

    await assert.rejects(copy(util, full, s1.id, 'util'), status(400, /a name other than Util/));
    await assert.rejects(copy(util, full, s1.id, 'no spaces'), status(400, /letters, digits/));
    await assert.rejects(copy(util, full, s1.id, 'Taken'), status(409, /already exists on sql1/));
    await assert.rejects(copy(util, full, down.id, 'Util_copy'), status(503, /unreachable/));
    await assert.rejects(copy(util, full, old.id, 'Util_copy'), status(409, /cannot restore backups from/));
    await assert.rejects(copy(util, addFile(util, s1, { type: 'LOG', family_guid: null }), s1.id, 'Util_copy'), status(409, /Only a FULL backup/));
    await assert.rejects(copy(db, addFile(db, s1), s1.id, 'Sales_copy'), status(409, /not pinned/), 'a log-shipped database: pinned ones only');
    const master = databases.manage({ name: 'master', familyGuid: null, primaryServerId: s1.id, backupOnly: true, fullOnly: true });
    await assert.rejects(copy(master, addFile(master, s1, { family_guid: null }), s1.id, 'master_copy'), status(409, /never restores system databases/));

    const { operation, done } = await copy(util, full, s1.id, 'Util_copy');
    assert.equal(operation.type, 'pitr_copy');
    assert.equal(ops.get(operation.id).ctx.fileId, full.id, 'retention keeps the file meanwhile');
    assert.deepEqual(operation.steps.map((s) => s.name), ['validate', 'plan', 'prepare', 'restore', 'recover'], 'no log backup');
    await done; // no SQL Server here: it stops at the first step
});
