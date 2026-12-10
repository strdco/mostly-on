// Free space of the backup share with SHARE_ACCESS=sql: it is not read, so
// there is no share entry and no share: alert; the reactive sharefull: alert
// covers backups that fail because the destination is full, on any platform
// (share/space-errors.js, notify/alerts.js).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as backups from '../../src/store/repos/backups.js';
import * as ops from '../../src/store/repos/operations.js';
import * as health from '../../src/engine/health.js';
import * as diskSpace from '../../src/engine/disk-space.js';
import { isOutOfSpace } from '../../src/share/space-errors.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { collectConditions } from '../../src/notify/alerts.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

const KEY = crypto.randomBytes(32);
let created = [];

function server(name, sqlBackupRoot = '\\\\nas\\backup') {
    const s = servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: sqlBackupRoot }), KEY);
    created.push(s.id);
    return s;
}

beforeEach(() => {
    openDb(':memory:');
    setEngineConfig({ publicUrl: 'http://mo.test', shareAccess: 'sql', backupRoot: '/backup' });
    created = [];
});

afterEach(() => {
    for (const id of created) health.forget(id);
    closeDb();
});

test('isOutOfSpace: the disk-full texts of Windows and Linux, and nothing else', () => {
    //SETUP
    const windows = 'Msg 3013: BACKUP DATABASE is terminating abnormally.: (Write on "\\\\nas\\backup\\Sales\\FULL\\Sales_FULL.bak" failed: 112(There is not enough space on the disk.))';
    const linux = 'Msg 3013: BACKUP LOG is terminating abnormally.: (Write on "/var/opt/mssql/backup/Sales/LOG/x.trn" failed: 112(There is not enough space on the disk.))';
    const handleFull = 'Write on "D:\\b\\x.bak" failed: 39(The disk is full.)';
    const errno = 'Write on "/b/x.bak" failed: 28(No space left on device)';
    const denied = 'Msg 3201: Cannot open backup device "\\\\nas\\backup\\x.bak". Operating system error 5(Access is denied.).';
    const network = 'Write on "\\\\nas\\backup\\x.bak" failed: 64(The specified network name is no longer available.)';
    const other = 'Msg 3202: Write on "x.bak" failed: 1117(The request could not be performed because of an I/O device error.)';

    //SUT
    const results = [windows, linux, handleFull, errno, denied, network, other, '', null].map(isOutOfSpace);

    assert.deepEqual(results, [true, true, true, true, false, false, false, false, false]);
});

test('disk space (sql): not read, so no share and no share: alert, even with a server on Windows', () => {
    //SETUP
    const win = server('win');
    const lin = server('lin', '/var/opt/mssql/backup');
    health._setForTests(win.id, { ok: true, databases: [], volumes: [], share: { reachable: true, root: '\\\\nas\\backup', error: null } });
    health._setForTests(lin.id, { ok: true, databases: [], volumes: [], share: { reachable: true, root: '/var/opt/mssql/backup', error: null } });

    //SUT
    const shares = diskSpace.allShares();
    const ofWin = diskSpace.shareOf(win);
    const conditions = [...collectConditions().keys()];

    assert.deepEqual(shares, []);
    assert.equal(ofWin, null);
    assert.deepEqual(conditions.filter((k) => k.startsWith('share:')), []);
});

test('API (sql): a server carries its share check for the server page, and no free space', async () => {
    //SETUP
    const { withHealth } = await import('../../src/http/routes/servers.js');
    const win = server('win');
    health._setForTests(win.id, { ok: true, databases: [], volumes: [], share: { reachable: true, root: '\\\\nas\\backup', error: null } });

    //SUT
    const api = withHealth(servers.get(win.id));

    assert.equal(api.health.share.reachable, true, 'the "Shared backup folder" badge needs it');
    assert.equal(api.share, null);
});

test('alerts: sharefull: once per server for backups that failed on a full destination, gone once they succeed', async () => {
    //SETUP
    const lin = server('lin', '/var/opt/mssql/backup');
    const win = server('win');
    health._setForTests(lin.id, { ok: true, databases: [], volumes: [] });
    health._setForTests(win.id, { ok: true, databases: [], volumes: [] });
    const sales = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: lin.id });
    const hr = databases.manage({ name: 'HR', familyGuid: null, primaryServerId: lin.id });
    const crm = databases.manage({ name: 'Crm', familyGuid: null, primaryServerId: win.id });
    const full = 'Msg 3013: BACKUP LOG is terminating abnormally.: (Write on "/var/opt/mssql/backup/x.trn" failed: 112(There is not enough space on the disk.))';
    const denied = 'Msg 3201: Cannot open backup device "x.bak". Operating system error 5(Access is denied.).';
    const failed = (db, serverId, type, error) => ops.save(ops.create({ type: 'backup', databaseId: db.id, serverId, params: { type }, status: 'failed' }).id, { error });
    failed(sales, lin.id, 'LOG', full);
    failed(hr, lin.id, 'FULL', full);
    failed(crm, win.id, 'FULL', denied);

    //SUT
    const before = collectConditions();
    await new Promise((r) => setTimeout(r, 5));
    backups.insert({
        database_id: sales.id, server_id: lin.id, type: 'LOG', rel_path: 'Sales/LOG/Sales_LOG_1_lin.trn', first_lsn: '1', last_lsn: '2', checkpoint_lsn: '1',
        database_backup_lsn: '1', family_guid: 'fam', recovery_fork_guid: 'fork', first_recovery_fork_guid: 'fork', backup_set_uuid: 'u-1',
        backup_start: new Date().toISOString(), backup_finish: new Date().toISOString(), size_bytes: 1, has_checksum: 1, is_copy_only: 0,
    });
    const afterOneSucceeded = collectConditions();

    assert.equal(before.get(`sharefull:${lin.id}`).severity, 'error');
    assert.equal(before.get(`sharefull:${lin.id}`).message, 'Backups on lin fail because their destination is full (LOG of Sales and FULL of HR). Until there is room, log shipping stops: free up space on the backup share, shorten retention (Settings), or make the share bigger.');
    assert.equal(before.get(`sharefull:${lin.id}`).serverId, lin.id);
    assert.ok(before.has(`backup:${sales.id}:LOG`), 'each failed backup keeps its own alert');
    assert.equal(before.has(`sharefull:${win.id}`), false, 'a backup that failed for another reason');
    assert.match(afterOneSucceeded.get(`sharefull:${lin.id}`).message, /\(FULL of HR\)/, 'the LOG succeeded since');
});
