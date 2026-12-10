// SHARE_ACCESS=sql: the shared backup folder through the SQL Servers
// (src/share/sql.js), with SQL Server replaced by a fake, and what the engine
// does when no server can answer: a file is never marked missing on "unknown"
// (restore.js), and retention keeps a file it could not delete (retention.js).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as backups from '../../src/store/repos/backups.js';
import * as sqlShare from '../../src/share/sql.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { confirmOnDisk, fileOnDisk } from '../../src/engine/restore.js';
import { applyToDatabase } from '../../src/engine/retention.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');
setEngineConfig({ shareAccess: 'sql', backupRoot: '/backup' });

const sql1 = { id: 1, name: 'sql1' };
const sql2 = { id: 2, name: 'sql2' };
const file = { id: 0, database_id: 7, server_id: 1, rel_path: 'Sales/LOG/Sales_LOG_20261201_101500_sql1.trn', file_status: 'present' };

/** A fake SQL Server: answers[serverId] is a recordset, or an Error to throw. Records every call. */
function fakeServers(answers, candidates = [sql1, sql2]) {
    const calls = [];
    sqlShare._setForTests({
        candidates: (q) => {
            calls.push({ candidates: q });
            return candidates;
        },
        run: async (serverId, c) => {
            calls.push({ serverId, text: c.text, rel: c.params.rel?.value });
            const a = answers[serverId];
            if (a instanceof Error) throw a;
            return { recordset: a };
        },
    });
    return calls;
}

const unreachable = () => Object.assign(new Error('Failed to connect to sql1:1433'), { code: 'ESOCKET' });
const refused = () => Object.assign(new Error('Mostly-On refused the backup file path'), { number: 50060 });

beforeEach(() => sqlShare._setForTests());

test('exists: the preferred server and the writer are asked first, and only the relative path is sent', async () => {
    //SETUP
    const calls = fakeServers({ 1: [{ file_exists: true }] });

    //SUT
    const found = await sqlShare.exists(file, { prefer: 2 });

    assert.equal(found, true);
    assert.deepEqual(calls[0].candidates, { databaseId: 7, writerId: 1, preferId: 2 });
    assert.equal(calls[1].text, 'EXEC master.mostly_on.file_info @rel=@rel;');
    assert.equal(calls[1].rel, file.rel_path);
});

test('exists: true, false, or unknown when no server could answer', async () => {
    //SETUP
    const seenBySecond = { 1: [{ file_exists: false }], 2: [{ file_exists: true }] };
    const seenByNone = { 1: [{ file_exists: false }], 2: [{ file_exists: false }] };
    const firstDownSecondNo = { 1: unreachable(), 2: [{ file_exists: false }] };
    const allDown = { 1: unreachable(), 2: unreachable() };

    //SUT
    fakeServers(seenBySecond);
    const second = await sqlShare.exists(file);
    fakeServers(seenByNone);
    const none = await sqlShare.exists(file);
    fakeServers(firstDownSecondNo);
    const oneAnswer = await sqlShare.exists(file);
    fakeServers(allDown);
    const nobody = await sqlShare.exists(file);
    fakeServers({}, []);
    const noCandidates = await sqlShare.exists(file);

    assert.equal(second, true, 'one server that sees it is enough');
    assert.equal(none, false);
    assert.equal(oneAnswer, false, 'an answer from the second server counts');
    assert.equal(nobody, 'unknown');
    assert.equal(noCandidates, 'unknown');
});

test('a refused path is not retried on the other servers', async () => {
    //SETUP
    const calls = fakeServers({ 1: refused(), 2: [{ file_exists: true }] });

    //SUT
    await assert.rejects(() => sqlShare.exists(file), /refused/);

    assert.equal(calls.filter((c) => c.serverId).length, 1);
});

test('remove: deleted, missing, or postponed when no server could do it', async () => {
    //SETUP
    const deletes = { 1: [{ outcome: 'deleted' }] };
    const missing = { 1: unreachable(), 2: [{ outcome: 'missing' }] };
    const allDown = { 1: unreachable(), 2: unreachable() };

    //SUT
    const calls = fakeServers(deletes);
    const deleted = await sqlShare.remove(file);
    fakeServers(missing);
    const gone = await sqlShare.remove(file);
    fakeServers(allDown);
    const postponed = await sqlShare.remove(file);
    fakeServers({}, []);
    const noServer = await sqlShare.remove(file);

    assert.equal(deleted, 'deleted');
    assert.equal(calls[1].text, 'EXEC master.mostly_on.delete_backup_file @rel=@rel;');
    assert.equal(gone, 'missing');
    assert.equal(postponed, 'postponed');
    assert.equal(noServer, 'postponed');
});

test('remove: a file SQL Server will not delete is an error, not postponed', async () => {
    //SETUP
    fakeServers({ 1: Object.assign(new Error('SQL Server did not delete it'), { number: 50065 }), 2: [{ outcome: 'deleted' }] });

    //SUT
    await assert.rejects(() => sqlShare.remove(file), /did not delete/);
});

test('list: file names only, from the first server that answers; null when none can', async () => {
    //SETUP
    const listing = [
        { name: 'Sales_LOG_1_sql1.trn', is_directory: false, size_bytes: 10 },
        { name: 'stray', is_directory: true, size_bytes: 0 },
        { name: 'Sales_LOG_2_sql1.trn', is_directory: false, size_bytes: 10 },
    ];

    //SUT
    const calls = fakeServers({ 1: unreachable(), 2: listing });
    const names = await sqlShare.list('Sales/LOG', { databaseId: 7 });
    fakeServers({ 1: unreachable(), 2: unreachable() });
    const nothing = await sqlShare.list('Sales/LOG', { databaseId: 7 });

    assert.deepEqual(names, ['Sales_LOG_1_sql1.trn', 'Sales_LOG_2_sql1.trn']);
    assert.deepEqual(calls[0].candidates, { databaseId: 7 });
    assert.equal(nothing, null);
});

test('visibleFrom: one result per server, null for one that could not be asked', async () => {
    //SETUP
    fakeServers({ 1: [{ file_exists: true }], 2: unreachable() });

    //SUT
    const results = await sqlShare.visibleFrom(file, [sql1, sql2]);

    assert.deepEqual(
        results.map((r) => [r.serverId, r.visible]),
        [
            [1, true],
            [2, null],
        ],
    );
});

test('ensureDir and isFree ask the server that is about to write', async () => {
    //SETUP
    const calls = fakeServers({ 2: [{ file_exists: false }] });

    //SUT
    await sqlShare.ensureDir(sql2, 'Sales/LOG');
    const free = await sqlShare.isFree(sql2, file.rel_path);

    assert.deepEqual(
        calls.map((c) => [c.serverId, c.text, c.rel]),
        [
            [2, 'EXEC master.mostly_on.create_folder @rel=@rel;', 'Sales/LOG'],
            [2, 'EXEC master.mostly_on.file_info @rel=@rel;', file.rel_path],
        ],
    );
    assert.equal(free, true);
});

// --- the engine with a catalog ------------------------------------------------

const KEY = crypto.randomBytes(32);
let seq = 0;

function catalog() {
    openDb(':memory:');
    const s1 = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/var/opt/mssql/backup' }), KEY);
    const db = databases.manage({ name: 'Sales', familyGuid: 'fam', primaryServerId: s1.id });
    return { s1, db };
}

function insertFile(db, s1, type, first, last, daysAgo) {
    seq++;
    const at = new Date(Date.now() - daysAgo * 86400_000).toISOString();
    return backups.insert({
        database_id: db.id,
        server_id: s1.id,
        type,
        rel_path: `Sales/${type}/Sales_${type}_${seq}_sql1.${type === 'LOG' ? 'trn' : 'bak'}`,
        first_lsn: String(first),
        last_lsn: String(last),
        checkpoint_lsn: String(first),
        database_backup_lsn: String(first),
        family_guid: 'fam',
        recovery_fork_guid: 'fork',
        first_recovery_fork_guid: 'fork',
        backup_set_uuid: `uuid-${seq}`,
        backup_start: at,
        backup_finish: at,
        size_bytes: 1,
        has_checksum: 1,
        is_copy_only: 0,
    });
}

test('restore: "unknown" never marks a file missing; a real "no" does', async () => {
    //SETUP
    const { s1, db } = catalog();
    const f = insertFile(db, s1, 'LOG', 100, 200, 0);

    //SUT
    fakeServers({}, []);
    const unknown = await confirmOnDisk(f, { attempts: 2, delayMs: 0 });
    const statusAfterUnknown = backups.get(f.id).file_status;
    const unknownAgain = await fileOnDisk(f);
    fakeServers({ [s1.id]: [{ file_exists: false }] }, [{ id: s1.id, name: 'sql1' }]);
    const missing = await confirmOnDisk(backups.get(f.id), { attempts: 2, delayMs: 0 });
    const statusAfterNo = backups.get(f.id).file_status;
    fakeServers({ [s1.id]: [{ file_exists: true }] }, [{ id: s1.id, name: 'sql1' }]);
    const back = await fileOnDisk(backups.get(f.id));

    assert.equal(unknown, 'unknown');
    assert.equal(statusAfterUnknown, 'present');
    assert.equal(unknownAgain, 'unknown');
    assert.equal(missing, false);
    assert.equal(statusAfterNo, 'missing');
    assert.equal(back, true);
    assert.equal(backups.get(f.id).file_status, 'present');
});

test('retention: a file no server could delete stays present and is reported as postponed', async () => {
    //SETUP
    const { s1, db } = catalog();
    const old = insertFile(db, s1, 'FULL', 100, 110, 90);
    insertFile(db, s1, 'FULL', 300, 310, 1);
    fakeServers({}, []);

    //SUT
    const postponed = await applyToDatabase(db);
    const statusAfterPostponed = backups.get(old.id).file_status;
    fakeServers({ [s1.id]: [{ outcome: 'deleted' }] }, [{ id: s1.id, name: 'sql1' }]);
    const deleted = await applyToDatabase(db);

    assert.equal(postponed.blocked, null);
    assert.deepEqual(postponed.postponed, [old.rel_path]);
    assert.deepEqual(postponed.deleted, []);
    assert.equal(statusAfterPostponed, 'present');
    assert.equal(backups.get(old.id).file_status, 'deleted', 'the second run deleted it');
    assert.deepEqual(
        deleted.deleted.map((d) => [d.id, d.outcome]),
        [[old.id, 'deleted']],
    );
    assert.deepEqual(deleted.postponed, []);
});
