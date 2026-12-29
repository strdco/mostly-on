// The whole brief, end to end, against real SQL Server containers. Mostly-On
// connects as the restricted login "mostly_on" (no sysadmin); the compose
// sql-setup service installed the signed helper procedures it works through.
//   1. register both servers, manage a new database on sql1, add sql2 as its secondary
//   1b. the restricted login can only act through the helper procedures, within their guard rails
//   2. ship a row, fail over to sql2 (tail-log backup), the row is there
//   3. fail back to sql1; a row written on sql2 comes along. sql2 runs Developer Edition, so its
//      backups are compressed and Express sql1 restores them; sql1's are not (Express cannot compress)
//   4. stop sql1, fail over without it: shipped rows survive, the unshipped one is lost
//   5. start sql1: its copy is out of sync; reinitialize it and it ships again
//   5b. restore copies as they were at a point in time (from the backups, and after a fresh log backup)
//   5c. roll the database back to a point in time; the secondary follows the new branch
//   5c2. rolling back to before an earlier rollback; the secondary follows
//   5c3. pinned backups: restored twice, the very first FULL, and one on an abandoned branch; the secondary follows each time
//   5g. jobs: run as Mostly-On's login on the primary, one at a time, stopped by hand, and after a failover
//   5h. test restores: never on the primary, one at a time per server, timed, CHECKDB finds damage that
//       backup checksums cannot, the copies are dropped again, and a failover moves them to the former primary
//   6. alerts: one notification per problem, none re-sent after a controller restart
//   6b. a log-shipped database switched to BULK_LOGGED recovery raises an alert; back in FULL, shipping catches up
//   7. a backup file replaced after it was taken is never restored
//   8. system databases and SIMPLE databases are backed up on their own server only
//   9. paired servers manage new databases by themselves, ship them to each other, and stop managing dropped ones
//   10. a move to another server: waits across a restart, loses nothing, drops or keeps the old copy, can be cancelled
//
// Run: npm run test:integration   (Docker required; takes several minutes)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Api, startStack, stopStack, compose, waitFor, sqlQuery, sqlAs, controllerUp, mockMessages, opSummary, sleep } from './harness.js';

const DB = 'ItShop';
const api = new Api();
let secrets;
let dbId;
const ids = {}; // server name -> id

const q = (server, text, params) => sqlQuery(secrets.saPassword, server, text, params);
const rowCount = async (server, note) =>
    (await q(server, `SELECT COUNT(*) AS n FROM ${DB}.dbo.orders WHERE note=@note;`, { note }))[0].n;
/**
 * A database's state (null if it is not there). Express opens a database with AUTO_CLOSE on first
 * use, and it shows as RECOVERING for a moment: then it looks again.
 */
async function dbState(server, name = DB) {
    for (let i = 0; ; i++) {
        const state = (await q(server, 'SELECT state_desc FROM sys.databases WHERE name=@name;', { name }))[0]?.state_desc ?? null;
        if (state !== 'RECOVERING' || i === 40) return state;
        await sleep(500);
    }
}
const replica = async (serverName) => (await api.get(`/api/databases/${dbId}`)).replicas.find((r) => r.server_name === serverName);
const primaryName = async () => (await replica('sql1'))?.role === 'primary' ? 'sql1' : 'sql2';
const dbOwner = async (server) => (await q(server, 'SELECT SUSER_SNAME(owner_sid) AS owner FROM sys.databases WHERE name=@name;', { name: DB }))[0]?.owner ?? null;
const asMostlyOn = (server, text) => sqlAs('mostly_on', secrets.moPassword, server, text);
/** ItShop's backups taken on a server (not the ones restored there), and how many are compressed. */
const backupsTakenOn = async (server) =>
    (
        await q(
            server,
            `SELECT COUNT(*) AS total, ISNULL(SUM(CASE WHEN ms.is_compressed=1 THEN 1 ELSE 0 END), 0) AS compressed
             FROM msdb.dbo.backupset AS bs INNER JOIN msdb.dbo.backupmediaset AS ms ON ms.media_set_id=bs.media_set_id
             WHERE bs.database_name=@name AND bs.server_name=@@SERVERNAME;`,
            { name: DB },
        )
    )[0];

async function insertRow(server, note) {
    await q(server, `INSERT INTO ${DB}.dbo.orders (note) VALUES (@note);`, { note });
}

async function succeeded(opPromise) {
    const op = await opPromise;
    assert.equal(op.status, 'succeeded', opSummary(op));
    return op;
}

/** Takes a LOG backup on the primary and waits until `secondary` has restored it. */
async function shipTo(secondary) {
    const { operation } = await api.post(`/api/databases/${dbId}/backups`, { type: 'LOG' });
    const op = await succeeded(api.waitOp(operation.id));
    const relPath = op.ctx.relPath;
    await waitFor(`${relPath} restored on ${secondary}`, async () => {
        const rows = await api.get(`/api/databases/${dbId}/restores?limit=20`);
        return rows.some((r) => r.server_name === secondary && r.rel_path === relPath && r.outcome === 'success');
    });
}

async function failover(target, body, as = api) {
    const { operation } = await as.post(`/api/databases/${dbId}/failover`, { server_id: ids[target], ...body });
    return succeeded(as.waitOp(operation.id));
}

/** The Mostly-On lines in a server's current error log. */
const errorLogLines = async (server) => (await q(server, "EXEC sys.xp_readerrorlog 0, 1, N'Mostly-On:';")).map((r) => r.Text);

before(async () => {
    secrets = await startStack();
    for (const s of ['sql1', 'sql2']) await waitFor(`${s} to accept connections`, () => q(s, 'SELECT 1 AS ok;'), { timeout: 300_000, interval: 3000 });
    // The sql-setup service creates the mostly_on login, then installs the helpers. Registering a
    // server before that raises real but misleading alerts ("Login failed", "not installed").
    for (const s of ['sql1', 'sql2']) {
        await waitFor(`the setup script on ${s}`, async () => (await asMostlyOn(s, 'SELECT master.mostly_on.helper_version() AS v;'))[0].v != null, { timeout: 300_000, interval: 3000 });
    }
    await waitFor('the controller', controllerUp, { timeout: 120_000 });
    await api.login(secrets.adminPassword);
    // Short loops so the scenario runs in minutes; reminders off so step 6 counts exactly.
    await api.put('/api/settings', {
        'health.interval_seconds': 5,
        'restore.poll_seconds': 5,
        'alerts.interval_seconds': 5,
        'alerts.debounce_seconds': 5,
        'alerts.reminder_hours': 0,
        'alerts.lag_threshold_minutes': 120,
        'retention.enabled': false,
    });
});

after(() => stopStack());

test('1. register servers, manage a database, add a secondary', async () => {
    for (const name of ['sql1', 'sql2']) {
        const s = await api.post('/api/servers', {
            name,
            host: name,
            port: 1433,
            username: 'mostly_on',
            password: secrets.moPassword,
            sql_backup_root: '/var/opt/mssql/backup',
            encrypt: true,
            trust_server_cert: true,
            enabled: true,
        });
        ids[name] = s.id;
    }
    await waitFor('both servers reachable and set up (sql-setup service)', async () => (await api.get('/api/servers')).every((s) => s.health?.ok && s.health.setup?.ready), {
        timeout: 300_000,
        interval: 3000,
    });
    const [s1] = await api.get('/api/servers');
    assert.equal(s1.health.setup.login, 'mostly_on');

    // The database belongs to app_owner, a login that exists only on sql1 for now.
    await q('sql1', "CREATE LOGIN app_owner WITH PASSWORD=N'App-Owner-1!x', CHECK_POLICY=OFF;");
    await q('sql1', `CREATE DATABASE ${DB};`);
    await q('sql1', `ALTER DATABASE ${DB} SET RECOVERY FULL;`);
    await q('sql1', `ALTER AUTHORIZATION ON DATABASE::${DB} TO app_owner;`);
    await q('sql1', `CREATE TABLE ${DB}.dbo.orders (id int IDENTITY(1, 1) NOT NULL, note nvarchar(100) NOT NULL, CONSTRAINT PK_orders PRIMARY KEY CLUSTERED (id));`);
    await insertRow('sql1', 'before shipping');

    const managed = await api.post('/api/databases', { server_id: ids.sql1, name: DB });
    dbId = managed.database.id;
    await succeeded(api.waitOp(managed.operation.id));

    const seed = await api.post(`/api/databases/${dbId}/secondaries`, { server_id: ids.sql2, source: 'new_full', restore_mode: 'norecovery' });
    await succeeded(api.waitOp(seed.operation.id));
    await waitFor('sql2 shipping', async () => (await replica('sql2'))?.chain_state === 'ok');
    assert.equal(await dbState('sql2'), 'RESTORING');
});

test('1a. a database with a secondary cannot stop being managed, nor its servers be removed', async () => {
    await assert.rejects(api.post(`/api/databases/${dbId}/unmanage`, { confirm: DB }), (err) => err.status === 409 && /Remove its secondaries first \(sql2/.test(err.message));
    assert.ok((await api.get('/api/databases')).some((d) => d.id === dbId), 'still managed');
    // Nor can a server holding a copy be removed.
    assert.match((await api.get(`/api/servers/${ids.sql2}`)).remove_blocker, /still holds 1 secondary copy of managed databases/);
    await assert.rejects(api.call('DELETE', `/api/servers/${ids.sql2}`), (err) => err.status === 409);
});

test('1b. the restricted login can only act through the helper procedures', async () => {
    await assert.rejects(asMostlyOn('sql1', `BACKUP DATABASE ${DB} TO DISK=N'/var/opt/mssql/backup/x.bak';`), /not able to access|permission|terminating abnormally/i, 'no direct BACKUP');
    await assert.rejects(asMostlyOn('sql1', `SELECT COUNT(*) AS n FROM ${DB}.dbo.orders;`), /not able to access/i, 'no access to the data');
    // System databases: backed up (test 8), but never restored or changed; tempdb never touched.
    const neverChanged = /never restores or changes them/;
    await assert.rejects(asMostlyOn('sql1', "EXEC master.mostly_on.restore_database @db=N'master', @path=N'/var/opt/mssql/backup/m.bak', @replace=1;"), neverChanged);
    await assert.rejects(asMostlyOn('sql1', "EXEC master.mostly_on.tail_log @db=N'model', @path=N'/var/opt/mssql/backup/m.trn', @name=N'x', @description=N'x', @mode='planned';"), neverChanged);
    await assert.rejects(asMostlyOn('sql1', "EXEC master.mostly_on.set_state @db=N'msdb', @state='OFFLINE';"), neverChanged);
    await assert.rejects(asMostlyOn('sql1', "EXEC master.mostly_on.take_backup @db=N'tempdb', @type='FULL', @path=N'/var/opt/mssql/backup/t.bak', @name=N'x', @description=N'x';"), /never touches tempdb/);
    await assert.rejects(
        asMostlyOn('sql1', "EXEC master.mostly_on.take_backup @db=N'master', @type='LOG', @path=N'/var/opt/mssql/backup/m.trn', @name=N'x', @description=N'x';"),
        /only allows full backups of master/,
    );
    await assert.rejects(
        asMostlyOn('sql1', `EXEC master.mostly_on.take_backup @db=N'${DB}', @type='FULL', @path=N'/tmp/x.bak', @name=N'x', @description=N'x';`),
        /refused the path/,
    );
    await assert.rejects(
        asMostlyOn('sql1', `EXEC master.mostly_on.take_backup @db=N'${DB}', @type='FULL', @path=N'/var/opt/mssql/backup/../x.bak', @name=N'x', @description=N'x';`),
        /refused a file path/,
    );
    await assert.rejects(asMostlyOn('sql1', 'CREATE LOGIN sneaky WITH PASSWORD=N\'Sneaky-1!x\';'), /permission/i, 'no server-level rights of its own');
    // recover only re-owns a copy Mostly-On restored itself, and never to its own login.
    const [kept] = await asMostlyOn('sql1', `DECLARE @me varbinary(85)=SUSER_SID(); EXEC master.mostly_on.recover @db=N'${DB}', @owner_sid=@me, @owner_name=N'mostly_on';`);
    assert.equal(kept.matched_by, 'kept', 'recover leaves the owner of a database it did not restore');
    await assert.rejects(asMostlyOn('sql1', `SELECT COUNT(*) AS n FROM ${DB}.dbo.orders;`), /not able to access/i, 'still no access to the data');
});

test('2. a shipped row is on sql2 after a failover with a tail-log backup', async () => {
    await insertRow('sql1', 'shipped before failover');
    await shipTo('sql2');
    await insertRow('sql1', 'only in the tail log');

    const op = await failover('sql2', { tail_log: true });
    assert.equal(op.type, 'planned_failover');
    assert.equal(await primaryName(), 'sql2');
    assert.equal(await dbState('sql2'), 'ONLINE');
    assert.equal(await rowCount('sql2', 'shipped before failover'), 1);
    assert.equal(await rowCount('sql2', 'only in the tail log'), 1, 'the tail-log backup carried the last row');
    assert.equal(await dbState('sql1'), 'RESTORING', 'the old primary waits as the new secondary');
    assert.equal((await replica('sql1')).role, 'secondary');

    // app_owner has no login on sql2: the owner falls back to sa, never to mostly_on, and an event says why.
    assert.equal(await dbOwner('sql2'), 'sa');
    assert.match(op.steps.find((s) => s.name === 'recover').detail, /owner: sa \(app_owner, the owner on the old primary, has no login on sql2\)/);
    const events = await api.get(`/api/events?database_id=${dbId}&limit=50`);
    assert.ok(events.some((e) => /is now owned by sa: app_owner/.test(e.message)), 'the fallback is reported');
});

test('3. fail back to sql1, as another user: the audit trail and both error logs name them', async () => {
    await api.post('/api/users', { username: 'alice', password: 'alice-first-1' });
    const alice = new Api();
    assert.equal((await alice.login('alice-first-1', 'alice')).mustChangePassword, true);
    await assert.rejects(alice.post(`/api/databases/${dbId}/backups`, { type: 'LOG' }), /403/, 'nothing before she chooses her own password');
    await alice.post('/api/auth/password', { current: 'alice-first-1', password: 'alice-own-pass' });

    await insertRow('sql2', 'written on sql2');
    await shipTo('sql1'); // backups on sql2 (owned by the stand-in sa) must not replace the remembered owner
    const op = await failover('sql1', { tail_log: true }, alice);
    assert.equal(op.created_by, 'alice');
    const opEvents = await api.get(`/api/events?operation_id=${op.id}&limit=50`);
    assert.ok(opEvents.length && opEvents.every((e) => e.actor === 'alice'), 'every event of her failover names her');
    // Activity: her failover is one item, with its events inside it and none of them loose; and she is in the audit trail.
    for (const show of ['important', 'everything']) {
        const { items } = await api.get(`/api/activity?database_id=${dbId}&show=${show}&limit=200`);
        const mine = items.filter((i) => i.type === 'operation' && i.operation.id === op.id);
        assert.equal(mine.length, 1, `the failover is one item (${show})`);
        assert.deepEqual(
            mine[0].operation.events.map((e) => e.id).sort((a, b) => a - b),
            opEvents.map((e) => e.id).sort((a, b) => a - b),
            `its events are inside it (${show})`,
        );
        assert.ok(!items.some((i) => i.type === 'event' && i.event.operation_id === op.id), `none of its events is loose (${show})`);
    }
    const people = await api.get('/api/activity?show=people&limit=200');
    assert.ok(people.items.some((i) => i.type === 'operation' && i.operation.id === op.id && i.operation.created_by === 'alice'), "her failover is in what people did");
    for (const server of ['sql1', 'sql2']) {
        await waitFor(`the failover in the error log of ${server}`, async () => {
            const lines = await errorLogLines(server);
            return lines.some((l) => l.includes(`(by alice, operation #${op.id})`) && /Failover of .* started/.test(l)) && lines.some((l) => /Failover of .* completed/.test(l));
        }, { timeout: 30_000 });
    }
    assert.equal(await primaryName(), 'sql1');
    assert.equal(await dbOwner('sql1'), 'app_owner', 'failing back restores the real owner (same SID on sql1)');
    assert.equal(await rowCount('sql1', 'written on sql2'), 1);

    // Developer Edition (sql2) compressed its log backups and the tail-log backup, and Express (sql1) restored them.
    const sql2 = await backupsTakenOn('sql2');
    assert.ok(sql2.total >= 2, `sql2 took backups (${sql2.total})`);
    assert.equal(sql2.compressed, sql2.total, 'every backup taken on sql2 is compressed');
    const sql1 = await backupsTakenOn('sql1');
    assert.ok(sql1.total >= 2 && sql1.compressed === 0, `Express (sql1) cannot compress (${sql1.compressed} of ${sql1.total})`);

    // Back on Express: uncompressed log backups now follow the compressed ones in the chain, and sql2 restores them.
    await insertRow('sql1', 'after failback');
    await shipTo('sql2');
});

test('4. with sql1 down, a failover keeps shipped rows and loses the unshipped one', async () => {
    // app_owner now also exists on sql2, with a different SID: matched by name.
    await q('sql2', "CREATE LOGIN app_owner WITH PASSWORD=N'App-Owner-1!x', CHECK_POLICY=OFF;");
    await insertRow('sql1', 'shipped before the crash');
    await shipTo('sql2');
    await insertRow('sql1', 'never shipped');

    compose('stop', 'sql1');
    await waitFor('sql1 reported unreachable', async () => (await api.get('/api/servers')).find((s) => s.name === 'sql1').health?.ok === false, { timeout: 60_000 });

    const preview = await api.get(`/api/databases/${dbId}/failover-preview?server_id=${ids.sql2}`);
    assert.equal(preview.plannedPossible, false, 'no lossless failover with the primary down');
    await assert.rejects(api.post(`/api/databases/${dbId}/failover`, { server_id: ids.sql2, tail_log: false }), /400/, 'data loss must be accepted');

    const op = await failover('sql2', { tail_log: false, accept_data_loss: true });
    assert.equal(op.type, 'forced_failover');
    assert.equal(await primaryName(), 'sql2');
    assert.equal(await rowCount('sql2', 'shipped before the crash'), 1);
    assert.equal(await rowCount('sql2', 'never shipped'), 0, 'the unshipped row is lost, as the dialog warned');
    assert.equal((await replica('sql1')).role, 'diverged');
    assert.equal(await dbOwner('sql2'), 'app_owner', 'owner matched by login name on sql2');
});

test('5. the old primary comes back out of sync and is reinitialized', async () => {
    compose('start', 'sql1');
    await waitFor('sql1 to accept connections', () => q('sql1', 'SELECT 1 AS ok;'), { timeout: 300_000, interval: 3000 });
    await waitFor('sql1 reported reachable', async () => (await api.get('/api/servers')).find((s) => s.name === 'sql1').health?.ok, { timeout: 60_000 });
    assert.equal(await dbState('sql1'), 'ONLINE', 'the old primary came back online on its own');
    assert.equal(await rowCount('sql1', 'never shipped'), 1, 'and still holds the row the new primary never got');
    await waitFor('the split-brain alert', async () => (await api.get('/api/alerts?status=active')).some((a) => a.kind === 'split_brain'), { timeout: 60_000 });

    const { operation } = await api.post(`/api/databases/${dbId}/replicas/${ids.sql1}/reseed`, { confirm: DB, safety_backup: true, source: 'new_full', restore_mode: 'norecovery' });
    const op = await succeeded(api.waitOp(operation.id));
    assert.equal(op.type, 'reseed');
    assert.match(op.steps.find((s) => s.name === 'safety_backup').detail, /DIVERGED/, 'a safety backup of the old copy was kept');

    assert.equal(await dbState('sql1'), 'RESTORING');
    assert.equal((await replica('sql1')).role, 'secondary');
    await insertRow('sql2', 'after reinitialize');
    await shipTo('sql1');
    const r = await replica('sql1');
    assert.equal(r.chain_state, 'ok');
    assert.equal(r.lag.files, 0, 'caught up');
});

/** Takes a LOG backup on the primary; returns its operation. */
async function logBackup() {
    const { operation } = await api.post(`/api/databases/${dbId}/backups`, { type: 'LOG' });
    return succeeded(api.waitOp(operation.id));
}

/** "Now" on a server's clock, as an ISO string (msdb keeps whole seconds: leave gaps of 2+ s around it). */
async function serverNow(server) {
    return (await q(server, 'SELECT SYSUTCDATETIME() AS now;'))[0].now.toISOString();
}

async function pointInTime(body) {
    const { operation } = await api.post(`/api/databases/${dbId}/point-in-time`, body);
    return succeeded(api.waitOp(operation.id));
}

const countIn = async (server, dbName, note) => (await q(server, `SELECT COUNT(*) AS n FROM ${dbName}.dbo.orders WHERE note=@note;`, { note }))[0].n;

test('5b. a copy restored to a point in time has what was there then, and the original is untouched', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    await insertRow(primary, 'pitr before');
    await logBackup();
    await sleep(2500);
    const then = await serverNow(primary);
    await sleep(2500);
    await insertRow(primary, 'pitr after');
    await logBackup();

    const range = await api.get(`/api/databases/${dbId}/restore-range`);
    assert.ok(range.from && new Date(range.from) < new Date(then), `restorable from ${range.from}`);
    assert.ok(range.untilNow, 'the primary is up, so any point in time until now');

    const op = await pointInTime({ mode: 'copy', at: then, target_server_id: ids[secondary], new_name: 'ItShop_then' });
    assert.equal(op.steps.find((s) => s.name === 'fresh_log').detail, 'Not needed: the backups already reach the point in time');
    assert.equal(await countIn(secondary, 'ItShop_then', 'pitr before'), 1);
    assert.equal(await countIn(secondary, 'ItShop_then', 'pitr after'), 0, 'the row written after the point in time is not in the copy');
    assert.equal(await rowCount(primary, 'pitr after'), 1, 'the original keeps it');
    assert.equal((await q(secondary, "SELECT SUSER_SNAME(owner_sid) AS owner FROM sys.databases WHERE name=N'ItShop_then';"))[0].owner, await dbOwner(primary), 'same owner as the original');

    // Now (the slider's last stop), on the primary's own server: newer than the last log backup, so a log
    // backup is taken first, and the copy's files do not collide with the original's.
    await insertRow(primary, 'pitr fresh');
    const latest = await serverNow(primary);
    const op2 = await pointInTime({ mode: 'copy', at: 'now', target_server_id: ids[primary], new_name: 'ItShop_now' });
    assert.match(op2.steps.find((s) => s.name === 'fresh_log').detail, /LOG backup #\d+/);
    assert.equal(await countIn(primary, 'ItShop_now', 'pitr fresh'), 1);

    await assert.rejects(
        api.post(`/api/databases/${dbId}/point-in-time`, { mode: 'copy', at: latest, target_server_id: ids[primary], new_name: 'ItShop_now' }),
        /already exists/,
    );
    await q(secondary, 'DROP DATABASE ItShop_then;');
    await q(primary, 'DROP DATABASE ItShop_now;');
});

test('5c. a rollback puts the database back to a point in time; the secondary follows', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    await insertRow(primary, 'rb keep');
    await logBackup();
    await sleep(2500);
    const then = await serverNow(primary);
    await sleep(2500);
    await insertRow(primary, 'rb gone'); // never in a log backup: only the tail-log backup has it
    const owner = await dbOwner(primary);

    await assert.rejects(api.post(`/api/databases/${dbId}/point-in-time`, { mode: 'rollback', at: then, confirm: 'nope' }), /Type the database name/);
    await assert.rejects(api.post(`/api/databases/${dbId}/point-in-time`, { mode: 'rollback', at: 'now', confirm: DB }), /would change nothing/);
    const op = await pointInTime({ mode: 'rollback', at: then, confirm: DB });
    assert.equal(op.type, 'pitr_rollback');
    assert.equal(await dbState(primary), 'ONLINE');
    assert.equal(await rowCount(primary, 'rb keep'), 1);
    assert.equal(await rowCount(primary, 'rb gone'), 0, 'the change after the point in time is rolled back');
    assert.equal(await rowCount(primary, 'pitr after'), 1, 'earlier changes stay');
    assert.match(op.steps.find((s) => s.name === 'secondaries').detail, new RegExp(`${secondary}: restored to the point in time`));
    assert.match(op.steps.find((s) => s.name === 'record_fork').detail, /new branch/);
    assert.equal(await dbOwner(primary), owner, 'the owner is kept');

    const files = await api.get(`/api/databases/${dbId}/backups?limit=100`);
    const tail = files.find((f) => f.is_tail && f.operation_id === op.id);
    assert.ok(tail && tail.file_status === 'present', 'the tail-log backup with the rolled-back change stays on the share');

    // The secondary continues across the new branch: the first log after the rollback reaches it.
    assert.equal((await replica(secondary)).chain_state, 'ok');
    await insertRow(primary, 'after rollback');
    await shipTo(secondary);
    const r = await replica(secondary);
    assert.equal(r.chain_state, 'ok', r.chain_reason);
    assert.equal(r.lag.files, 0, 'caught up');
});

/** After a rollback or restore, the secondary must go on with the next log backup. */
async function assertFollows(primary, secondary, note) {
    assert.equal((await replica(secondary)).chain_state, 'ok', (await replica(secondary)).chain_reason);
    await insertRow(primary, note);
    await shipTo(secondary);
    const r = await replica(secondary);
    assert.equal(r.chain_state, 'ok', r.chain_reason);
    assert.equal(r.lag.files, 0, 'caught up');
}

test('5c2. a rollback to before an earlier rollback: the secondary follows', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    const times = [];
    for (const note of ['rb2 first', 'rb2 second', 'rb2 third']) {
        await insertRow(primary, note);
        await logBackup();
        await sleep(2500);
        times.push(await serverNow(primary));
        await sleep(2500);
    }
    await pointInTime({ mode: 'rollback', at: times[1], confirm: DB });
    assert.deepEqual([await rowCount(primary, 'rb2 second'), await rowCount(primary, 'rb2 third')], [1, 0]);
    await assertFollows(primary, secondary, 'after rb2 one');
    await waitFor('a health check to see it online again', async () => (await api.get(`/api/databases/${dbId}/restore-range`)).primary.ok);
    await pointInTime({ mode: 'rollback', at: times[0], confirm: DB });
    assert.deepEqual([await rowCount(primary, 'rb2 first'), await rowCount(primary, 'rb2 second'), await rowCount(primary, 'after rb2 one')], [1, 0, 0]);
    await assertFollows(primary, secondary, 'after rb2 two');
});

test('5c3. a pinned backup is restored again and again, and the secondary follows', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    const restore = async (fileId) => {
        const { operation } = await api.post(`/api/databases/${dbId}/backups/${fileId}/restore`, { confirm: DB });
        return succeeded(api.waitOp(operation.id));
    };
    await insertRow(primary, 'pin keep');
    const { operation } = await api.post(`/api/databases/${dbId}/backups`, { type: 'FULL', pinned: true, name: 'Clean data' });
    const pinnedId = (await succeeded(api.waitOp(operation.id))).ctx.fileId;
    const [pinned] = (await api.get(`/api/databases/${dbId}`)).pinned_backups;
    assert.deepEqual([pinned.id, pinned.pin_name, pinned.pinned_by, pinned.problem], [pinnedId, 'Clean data', 'admin', null]);
    const owner = await dbOwner(primary);
    await assert.rejects(api.post(`/api/databases/${dbId}/backups/${pinnedId}/restore`, { confirm: 'nope' }), /Type the database name/);

    for (const round of [1, 2]) {
        await insertRow(primary, `pin gone ${round}`);
        const op = await restore(pinnedId);
        assert.equal(op.type, 'pitr_rollback');
        assert.match(op.steps.find((s) => s.name === 'secondaries').detail, new RegExp(`${secondary}: restored to the pinned backup`));
        assert.match(op.steps.find((s) => s.name === 'first_log').detail, /LOG backup #\d+/, 'a log backup, not a FULL, continues the chain');
        assert.equal(await rowCount(primary, 'pin keep'), 1);
        assert.equal(await rowCount(primary, `pin gone ${round}`), 0);
        assert.equal(await dbOwner(primary), owner, 'the owner is kept');
        await assertFollows(primary, secondary, `pin after ${round}`);
    }
    assert.equal(await rowCount(primary, 'pin after 1'), 0, 'the second restore dropped what came after the first');

    // The very first FULL: when it was taken, the database had no log chain yet.
    const first = (await api.get(`/api/databases/${dbId}/backups?type=FULL&limit=500`)).at(-1);
    await api.put(`/api/databases/${dbId}/backups/${first.id}/pin`, { pinned: true });
    const op = await restore(first.id);
    assert.equal(await rowCount(primary, 'before shipping'), 1);
    assert.equal(await rowCount(primary, 'pin keep'), 0);
    assert.match(op.steps.find((s) => s.name === 'first_log').detail, /LOG backup #\d+/);
    await assertFollows(primary, secondary, 'after the first FULL');

    // Forward again, to a backup that is on an abandoned branch now.
    await restore(pinnedId);
    assert.equal(await rowCount(primary, 'pin keep'), 1);
    await assertFollows(primary, secondary, 'pin after forward');
    await api.put(`/api/databases/${dbId}/backups/${first.id}/pin`, { pinned: false });
    assert.deepEqual((await api.get(`/api/databases/${dbId}`)).pinned_backups.map((f) => f.id), [pinnedId]);
});

test('5d. a delayed secondary holds back young logs, can never take over, and catches up once the delay is removed', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    const url = `/api/databases/${dbId}/replicas/${ids[secondary]}`;
    let relPath;
    const restored = async () => (await api.get(`/api/databases/${dbId}/restores?limit=20`)).some((r) => r.server_name === secondary && r.rel_path === relPath && r.outcome === 'success');
    try {
        assert.equal((await api.put(url, { restore_delay_minutes: 60 })).restore_delay_minutes, 60);
        await insertRow(primary, 'while delayed');
        relPath = (await logBackup()).ctx.relPath;
        await sleep(15_000); // the backup's own nudge, plus a few restore polls
        assert.equal(await restored(), false, 'a log younger than the delay is not restored');
        const r = await replica(secondary);
        assert.equal(r.chain_state, 'ok', 'waiting is not a failure');
        assert.ok(r.lag.files >= 1, 'the held-back log is counted as waiting');

        // Never a failover target, whichever way, and nothing changes.
        const refused = (err) => err.status === 409 && /restore delay/.test(err.message);
        await assert.rejects(api.get(`/api/databases/${dbId}/failover-preview?server_id=${ids[secondary]}`), refused);
        await assert.rejects(api.post(`/api/databases/${dbId}/failover`, { server_id: ids[secondary], tail_log: true }), refused);
        await assert.rejects(api.post(`/api/databases/${dbId}/failover`, { server_id: ids[secondary], tail_log: false, accept_data_loss: true }), refused);
        const plan = await api.get(`/api/servers/${ids[primary]}/switchover-plan?to=${ids[secondary]}`);
        assert.match(plan.databases.find((d) => d.name === DB).problem, /restore delay/);
        assert.equal(await primaryName(), primary);
        // Express closes idle databases (AUTO_CLOSE), so the primary may be briefly RECOVERING; a
        // failover would have left it RESTORING after its tail-log backup.
        await waitFor(`${DB} online on ${primary}`, async () => (await dbState(primary)) === 'ONLINE', { timeout: 30_000 });

        // Pause and resume.
        const paused = await api.post(`${url}/pause`, { hours: 1 });
        assert.ok(new Date(paused.restores_paused_until) > new Date(), 'paused for an hour');
        await api.post(`${url}/resume`);
        assert.equal(await restored(), false, 'resuming does not skip the delay');
    } finally {
        await api.put(url, { restore_delay_minutes: 0 });
    }
    // Without its delay it catches up right away, and is an ordinary secondary again.
    await waitFor(`${relPath} restored on ${secondary}`, restored, { timeout: 60_000 });
    await waitFor('the catch-up to finish', async () => (await replica(secondary)).restores_paused_until === null, { timeout: 60_000 });
    const r = await replica(secondary);
    assert.equal(r.lag.files, 0, 'caught up');
    assert.equal(r.restore_delay_minutes, 0);
});

test('5e. a readable secondary stays readable after it is reinitialized', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    const url = `/api/databases/${dbId}/replicas/${ids[secondary]}`;
    const readable = async () => (await replica(secondary)).live?.isInStandby === true;
    try {
        await api.put(url, { restore_mode: 'standby' });
        await insertRow(primary, 'readable before');
        await shipTo(secondary);
        await waitFor(`${DB} readable on ${secondary}`, readable, { timeout: 60_000 });
        const first = (await replica(secondary)).standby_undo_file;
        assert.match(first, /\.\d{8}T\d{6}Z\.tuf$/, 'switched to readable: a new undo file');

        // Reinitializing restores a FULL over the readable copy and leaves its undo file behind.
        // SQL Server refuses to overwrite that file for a login that is not sysadmin, so the
        // copy must start another one, or it never becomes readable again (error 3441).
        const { operation } = await api.post(`${url}/reseed`, { confirm: DB, safety_backup: false, source: 'new_full', restore_mode: 'standby' });
        await succeeded(api.waitOp(operation.id));
        await insertRow(primary, 'readable after reinitializing');
        await shipTo(secondary);
        await waitFor(`${DB} readable on ${secondary} again`, readable, { timeout: 60_000 });
        const second = (await replica(secondary)).standby_undo_file;
        assert.notEqual(second, first, 'a new undo file after reinitializing');
        assert.equal(await rowCount(secondary, 'readable after reinitializing'), 1, 'readers can query the newest data');

        // Readable from restore to restore: the copy keeps the undo file it uses.
        await insertRow(primary, 'readable, next log');
        await shipTo(secondary);
        assert.equal((await replica(secondary)).standby_undo_file, second);
        assert.equal(await rowCount(secondary, 'readable, next log'), 1);
    } finally {
        await api.put(url, { restore_mode: 'norecovery' });
    }
    await shipTo(secondary); // back to not readable for the tests that follow
});

test('5f. a server limited to one backup or restore at a time runs them one after the other', async () => {
    const primary = await primaryName();
    const url = `/api/servers/${ids[primary]}`;
    try {
        assert.equal((await api.put(url, { max_parallel: 1 })).work.limit, 1);
        await insertRow(primary, 'one at a time');
        // A LOG backup may run during a FULL backup of the same database; the limit makes it wait.
        const full = (await api.post(`/api/databases/${dbId}/backups`, { type: 'FULL' })).operation.id;
        const log = (await api.post(`/api/databases/${dbId}/backups`, { type: 'LOG' })).operation.id;
        await succeeded(api.waitOp(full));
        await succeeded(api.waitOp(log));
        // SQL Server's own record: the LOG backup started only once the FULL backup had finished.
        const rows = await q(primary, 'SELECT b.description, b.backup_start_date AS started, b.backup_finish_date AS finished FROM msdb.dbo.backupset AS b WHERE b.description IN (@full, @log);', {
            full: `mostly-on op:${full}`,
            log: `mostly-on op:${log}`,
        });
        const at = Object.fromEntries(rows.map((r) => [r.description, r]));
        assert.ok(at[`mostly-on op:${log}`].started >= at[`mostly-on op:${full}`].finished, `LOG started ${at[`mostly-on op:${log}`].started.toISOString()}, FULL finished ${at[`mostly-on op:${full}`].finished.toISOString()}`);
        // Health checks have their own connections: the server stayed reachable throughout.
        assert.equal((await api.get(url)).health.ok, true);
    } finally {
        assert.equal((await api.put(url, { max_parallel: null })).work.limit, 2, 'back to the default');
    }
});

test('5g. jobs run as Mostly-On\'s login on the primary, one at a time, can be stopped, and follow a failover', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    const made = [];
    const add = async (body) => {
        const j = await api.post('/api/jobs', { database_id: dbId, kind: 'none', ...body });
        made.push(j.id);
        return j;
    };
    const run = async (id) => api.waitOp((await api.post(`/api/jobs/${id}/start`)).operationId);
    const jobEvents = async () => (await api.get('/api/events?limit=100')).filter((e) => e.category === 'job').map((e) => e.message);
    const MARK = {
        name: 'Mark orders',
        sql_text: [
            // The SET options indexed views and xml methods need; XACT_ABORT (16384) off.
            "IF (SESSIONPROPERTY('ANSI_NULLS')!=1 OR SESSIONPROPERTY('ANSI_PADDING')!=1 OR SESSIONPROPERTY('ANSI_WARNINGS')!=1 OR SESSIONPROPERTY('ARITHABORT')!=1",
            "    OR SESSIONPROPERTY('CONCAT_NULL_YIELDS_NULL')!=1 OR SESSIONPROPERTY('QUOTED_IDENTIFIER')!=1 OR SESSIONPROPERTY('NUMERIC_ROUNDABORT')!=0 OR (@@OPTIONS & 16384)!=0)",
            "    THROW 50000, N'Unexpected SET options', 1;",
            `IF (SUSER_SNAME()!=N'mostly_on' OR DB_NAME()!=N'${DB}') THROW 50000, N'Wrong login or database', 1;`,
            "PRINT N'Marking';",
            "INSERT INTO dbo.orders (note) VALUES (N'from a job');",
            'SELECT * FROM dbo.orders;', // rows are dropped, not kept
        ].join('\n'),
    };
    try {
        // Mostly-On's login cannot use the database yet: saving says what to run.
        await assert.rejects(add(MARK), (err) => err.status === 400 && new RegExp(`can't use ${DB} on ${primary}.*CREATE USER \\[mostly_on\\] FOR LOGIN \\[mostly_on\\]`).test(err.message));
        await assert.rejects(add({ ...MARK, sql_text: 'SELECT 1;\nGO\nSELECT 2;' }), (err) => err.status === 400 && /A job is one batch/.test(err.message));
        await q(primary, `USE ${DB}; CREATE USER mostly_on FOR LOGIN mostly_on; ALTER ROLE db_datareader ADD MEMBER mostly_on; ALTER ROLE db_datawriter ADD MEMBER mostly_on;`);

        // SET options, login, database; on the primary; its messages are kept.
        const mark = await add(MARK);
        let op = await run(mark.id);
        assert.equal(op.status, 'succeeded', opSummary(op));
        assert.equal(op.steps[0].detail, 'Marking');
        assert.equal(await rowCount(primary, 'from a job'), 1);
        assert.equal((await api.get(`/api/jobs/${mark.id}`)).last_status, 'ok');

        // A failed run: SQL Server's messages, and an event.
        const broken = await add({ name: 'Broken', sql_text: "INSERT INTO dbo.orders (id, note) VALUES (1, N'explicit id');" });
        op = await run(broken.id);
        assert.equal(op.status, 'failed');
        assert.match(op.error, /Msg 544, line 1: Cannot insert explicit value for identity column/);
        assert.equal((await api.get(`/api/jobs/${broken.id}`)).last_status, 'failed');
        assert.ok((await jobEvents()).some((m) => m.startsWith(`Job Broken failed in ${DB} on ${primary}: Msg 544`)));

        // A batch that leaves a transaction open fails, and its work is rolled back.
        const open = await add({ name: 'Forgets to commit', sql_text: "BEGIN TRANSACTION; INSERT INTO dbo.orders (note) VALUES (N'never committed');" });
        op = await run(open.id);
        assert.equal(op.status, 'failed');
        assert.match(op.error, /left a transaction open/);
        assert.equal(await rowCount(primary, 'never committed'), 0);

        // On a schedule: a run that comes due while the previous one is going is skipped; Stop ends it.
        const SLOW = { name: 'Slow', kind: 'interval', interval_minutes: 1, sql_text: "WAITFOR DELAY '00:05:00';" };
        const slow = await add(SLOW);
        const going = await waitFor('the scheduled run to start', async () => (await api.get(`/api/jobs/${slow.id}`)).running, { timeout: 90_000, interval: 1000 });
        await waitFor('the next run to be skipped', async () => (await jobEvents()).some((m) => /^Skipped the \d\d:\d\d run of job Slow: the previous run, started at \d\d:\d\d, is still going$/.test(m)), {
            timeout: 90_000,
            interval: 2000,
        });
        await api.put(`/api/jobs/${slow.id}`, { ...SLOW, database_id: dbId, enabled: false }); // paused: it keeps its schedule
        await api.post(`/api/jobs/${slow.id}/stop`);
        op = await api.waitOp(going.operation_id, 60_000);
        assert.equal(op.status, 'stopped', opSummary(op));
        assert.match(op.error, /^Stopped by /);
        const stopped = await api.get(`/api/jobs/${slow.id}`);
        assert.deepEqual([stopped.last_status, stopped.running, stopped.enabled, stopped.next_run_at, stopped.interval_minutes], ['stopped', null, false, null, 1]);

        // After a failover the job runs on the new primary. mostly_on was created on each server
        // with its own SID, so the database user does not match it there until it is remapped.
        await failover(secondary, { tail_log: true });
        op = await run(mark.id);
        assert.equal(op.status, 'failed');
        assert.match(op.error, new RegExp(`^Run on ${secondary}: Mostly-On's login mostly_on can't use ${DB} on ${secondary}: .*same SID on every server`));
        await q(secondary, `USE ${DB}; ALTER USER mostly_on WITH LOGIN=mostly_on;`);
        op = await run(mark.id);
        assert.equal(op.status, 'succeeded', opSummary(op));
        assert.equal(await rowCount(secondary, 'from a job'), 2, 'the row from sql1, and the one from this run');
    } finally {
        for (const id of made) {
            await api.post(`/api/jobs/${id}/stop`).catch(() => {});
            await waitFor(`job ${id} to stop`, async () => !(await api.get(`/api/jobs/${id}`)).running, { timeout: 60_000 }).catch(() => {});
            await api.call('DELETE', `/api/jobs/${id}`).catch(() => {});
        }
        await q(await primaryName(), `USE ${DB}; IF USER_ID(N'mostly_on') IS NOT NULL DROP USER mostly_on;`).catch(() => {});
    }
});

test('5h. test restores: never on the primary, one at a time per server, CHECKDB finds damage, a failover moves them', async () => {
    const TEST_DB = 'ItTest';
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    const weekly = (serverName, over = {}) => ({ enabled: true, kind: 'weekly', weekday: 0, at_time: '03:00', checkdb: true, server_id: ids[serverName], ...over });
    const finished = (id) =>
        waitFor(
            `the test restore of database #${id} to finish`,
            async () => {
                const [r] = await api.get(`/api/databases/${id}/test-restores?limit=1`);
                return r && r.status !== 'running' ? r : null;
            },
            { timeout: 600_000, interval: 2000 },
        );
    const copiesOn = async (server) => (await q(server, "SELECT name FROM sys.databases WHERE name LIKE N'%[_]restore[_]test';")).map((r) => r.name);
    let testId = null;
    try {
        // Never on the primary.
        await assert.rejects(api.put(`/api/databases/${dbId}/test-restore`, weekly(primary)), (err) => err.status === 400 && /never run on the primary/.test(err.message));
        await api.put(`/api/databases/${dbId}/test-restore`, weekly(secondary));
        // A log backup after the newest FULL, whenever that was: the test restore takes it too.
        await succeeded(api.waitOp((await api.post(`/api/databases/${dbId}/backups`, { type: 'LOG' })).operation.id));

        // A second database, damaged where backup checksums cannot see it: an index whose keys are out of order.
        await q(primary, `IF DB_ID(N'${TEST_DB}') IS NULL CREATE DATABASE ${TEST_DB};`);
        await q(primary, `ALTER DATABASE ${TEST_DB} SET RECOVERY SIMPLE;`);
        await q(
            primary,
            `USE ${TEST_DB};
             CREATE TABLE dbo.t (id int NOT NULL PRIMARY KEY, v int NOT NULL);
             CREATE INDEX ix_v ON dbo.t (v);
             INSERT INTO dbo.t (id, v) SELECT TOP (1000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) FROM sys.all_objects AS a CROSS JOIN sys.all_objects AS b;
             CHECKPOINT;`,
        );
        const [{ page }] = await q(
            primary,
            `SELECT TOP (1) pa.allocated_page_page_id AS page
             FROM sys.dm_db_database_page_allocations(DB_ID(N'${TEST_DB}'), OBJECT_ID(N'${TEST_DB}.dbo.t'), 2, NULL, N'DETAILED') AS pa
             WHERE pa.page_type_desc=N'INDEX_PAGE' AND pa.page_level=0
             ORDER BY pa.allocated_page_page_id;`,
        );
        // Through the buffer pool (last argument 0), so the page checksum is recomputed and the backup succeeds.
        await q(primary, `ALTER DATABASE ${TEST_DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DBCC WRITEPAGE (N'${TEST_DB}', 1, ${Number(page)}, 97, 1, 0x7F, 0); ALTER DATABASE ${TEST_DB} SET MULTI_USER;`);
        const m = await api.post('/api/databases', { server_id: ids[primary], name: TEST_DB });
        testId = m.database.id;
        await succeeded(api.waitOp(m.operation.id));
        await api.put(`/api/databases/${testId}/test-restore`, weekly(secondary));

        // Both by hand, at once: the second waits for the first, on the same server.
        const first = await api.post(`/api/databases/${dbId}/test-restore/run`, {});
        assert.equal(first.running?.serverName, secondary, 'started at once');
        const second = await api.post(`/api/databases/${testId}/test-restore/run`, {});
        assert.equal(second.waiting?.behind, DB);
        const a = await finished(dbId);
        const b = await finished(testId);
        assert.ok(b.started_at >= a.finished_at, `one at a time on ${secondary}: ${a.started_at} to ${a.finished_at}, then ${b.started_at} to ${b.finished_at}`);

        // ItShop: its FULL and every log backup after it restored, timed, and clean.
        assert.equal(a.status, 'succeeded', a.error);
        assert.equal(a.server_name, secondary);
        assert.equal(a.checkdb, 'ok');
        assert.ok(a.restore_seconds > 0);
        assert.ok(a.log_count >= 1, 'its log backups too');
        assert.equal(a.copy_dropped, true);
        // ItTest: it restores, but CHECKDB finds the damage, and an alert says so.
        assert.equal(b.status, 'failed');
        assert.equal(b.checkdb, 'errors', b.error);
        assert.ok(b.checkdb_errors >= 1);
        assert.match(b.checkdb_summary, /Keys out of order/);
        assert.equal(b.log_count, 0, 'SIMPLE recovery: the FULL only');
        assert.equal(b.copy_dropped, true);
        await waitFor('the CHECKDB alert', async () => (await api.get('/api/alerts?status=active')).some((x) => x.kind === 'test_restore' && x.database_id === testId && x.severity === 'error'), {
            timeout: 60_000,
        });
        // The copies are gone and nothing is left registered; they were never offered as databases to manage.
        assert.deepEqual(await copiesOn(secondary), []);
        assert.equal((await q(secondary, 'SELECT COUNT(*) AS n FROM master.mostly_on.test_copies;'))[0].n, 0);
        assert.ok(!(await api.get('/api/events?limit=500')).some((e) => e.category === 'discovery' && /_restore_test/.test(e.message)));
        assert.equal((await api.get('/api/databases')).find((d) => d.id === dbId).test_restore.last.id, a.id, 'the Overview has it');

        // A failover onto the test server moves test restores to the former primary, and failing back moves them back.
        await failover(secondary, { tail_log: true });
        assert.equal((await api.get(`/api/databases/${dbId}`)).test_restore.schedule.server_id, ids[primary]);
        await failover(primary, { tail_log: true });
        assert.equal((await api.get(`/api/databases/${dbId}`)).test_restore.schedule.server_id, ids[secondary]);
    } finally {
        await api.put(`/api/databases/${dbId}/test-restore`, { enabled: false, kind: 'weekly', weekday: 0, at_time: '03:00' }).catch(() => {});
        if (testId) await api.post(`/api/databases/${testId}/unmanage`, { confirm: TEST_DB }).catch(() => {});
        await q(primary, `IF DB_ID(N'${TEST_DB}') IS NOT NULL BEGIN; ALTER DATABASE ${TEST_DB} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${TEST_DB}; END;`).catch(() => {});
    }
});

test('6. one notification per problem, none re-sent after a restart', async () => {
    const unreachable = (m) => m.message.includes('Server sql2 is unreachable') && !m.message.includes('RESOLVED');
    const resolved = (m) => m.message.includes('RESOLVED') && m.message.includes('Server sql2 is unreachable');
    const sent = await mockMessages();
    assert.ok(sent.some((m) => m.message.includes('Server sql1 is unreachable')), 'step 4 sent an alert for sql1');
    // Only what this step sends counts: earlier steps may have had their own sql2 alerts.
    const since = async () => (await mockMessages()).slice(sent.length);

    compose('stop', 'sql2');
    await waitFor('the sql2 alert', async () => (await since()).some(unreachable), { timeout: 90_000 });

    compose('restart', 'controller');
    await waitFor('the controller after restart', controllerUp, { timeout: 120_000 });
    await sleep(30_000); // several alert evaluations, well past the debounce
    assert.equal((await since()).filter(unreachable).length, 1, 'the restart did not re-send the active alert');

    compose('start', 'sql2');
    await waitFor('the sql2 alert to resolve', async () => (await since()).some(resolved), { timeout: 300_000, interval: 3000 });
    await sleep(15_000);
    const all = await since();
    assert.equal(all.filter(resolved).length, 1, 'resolved once');
    assert.equal(all.filter(unreachable).length, 1, 'still only one alert for sql2');
});

test('6b. a log-shipped database out of FULL recovery raises an alert; back in FULL, shipping catches up', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    const active = async () => (await api.get('/api/alerts?status=active')).find((a) => a.kind === 'recovery_model' && a.database_id === dbId);
    try {
        await q(primary, `ALTER DATABASE ${DB} SET RECOVERY BULK_LOGGED;`);
        const alert = await waitFor('the recovery model alert', active, { timeout: 90_000 });
        assert.equal(alert.severity, 'warn');
        assert.equal(
            alert.message,
            `${DB} is in BULK_LOGGED recovery on its primary ${primary}, so Mostly-On takes no log backups of it and its secondaries fall behind. Switch it back to FULL recovery; shipping then catches up by itself.`,
        );
        await assert.rejects(api.post(`/api/databases/${dbId}/backups`, { type: 'LOG' }), (err) => err.status === 409 && /BULK_LOGGED recovery/.test(err.message));
        await insertRow(primary, 'during BULK_LOGGED');
    } finally {
        await q(primary, `ALTER DATABASE ${DB} SET RECOVERY FULL;`);
    }
    // The log chain is intact: the next log backup carries everything since the last one.
    await shipTo(secondary);
    await waitFor('the alert to resolve', async () => !(await active()), { timeout: 90_000 });
    assert.equal((await replica(secondary)).chain_state, 'ok');
});

// Last, as it leaves shipping stopped (and alerts about it).
test('7. a backup file replaced after it was taken is never restored', async () => {
    const primary = await primaryName();
    const secondary = primary === 'sql1' ? 'sql2' : 'sql1';
    // Pause the secondary, so the file can be replaced before it is restored.
    await api.put(`/api/servers/${ids[secondary]}`, { enabled: false });
    // A restore pass that was already running finishes what it finds, which could include the log
    // taken next (say, one the schedule just took). No new pass starts on a disabled server.
    await waitFor(`no restore running on ${secondary}`, async () => !(await api.get(`/api/databases/${dbId}`)).busy.includes(`restore:${ids[secondary]}`), { timeout: 60_000, interval: 250 });
    await insertRow(primary, 'in the replaced log');
    const { operation } = await api.post(`/api/databases/${dbId}/backups`, { type: 'LOG' });
    const relPath = (await succeeded(api.waitOp(operation.id))).ctx.relPath;
    // Anyone allowed to back up the database can write another backup under the same, predictable name.
    await q(primary, `BACKUP LOG ${DB} TO DISK=@path WITH COPY_ONLY, INIT, FORMAT;`, { path: `/var/opt/mssql/backup/${relPath}` });

    await api.put(`/api/servers/${ids[secondary]}`, { enabled: true });
    await waitFor('shipping to stop', async () => (await replica(secondary)).chain_state === 'broken', { timeout: 120_000 });
    assert.match((await replica(secondary)).chain_reason, /no longer holds the backup Mostly-On took/);
    const rows = await api.get(`/api/databases/${dbId}/restores?limit=20`);
    assert.ok(!rows.some((r) => r.server_name === secondary && r.rel_path === relPath && r.outcome === 'success'), 'the replaced file was not restored');
});

// Backups-only databases: separate databases and their own folders, so it does not
// matter that test 7 left shipping of the test database stopped.
test('8. system databases and SIMPLE databases are backed up on their own server only', async () => {
    const SCRATCH = 'ItScratch';
    const managed = [];
    const conflict = (re) => (err) => err.status === 409 && re.test(err.message);
    const dbOf = (id) => api.get(`/api/databases/${id}`);
    const [{ model: modelWas }] = await q('sql2', "SELECT recovery_model_desc AS model FROM sys.databases WHERE name=N'model';");
    try {
        // Discovery lists master, model and msdb on every server, and never tempdb.
        await waitFor('the system databases to be discovered', async () => {
            const found = await api.get('/api/discovered?include_dismissed=1');
            return ['sql1', 'sql2'].every((s) => ['master', 'model', 'msdb'].every((n) => found.some((x) => x.server_name === s && x.name === n && x.system && x.manage_as === 'backup_only')));
        });
        assert.ok(!(await api.get('/api/discovered?include_dismissed=1')).some((x) => x.name === 'tempdb'));

        // master on both servers: two databases, each in a folder of its own server, FULL backups only.
        const master = {};
        for (const s of ['sql1', 'sql2']) {
            const m = await api.post('/api/databases', { server_id: ids[s], name: 'master' });
            master[s] = m.database.id;
            managed.push(m.database.id);
            assert.equal(m.database.backup_only, true);
            assert.deepEqual(m.database.schedules.map((x) => x.backup_type), ['FULL']);
            assert.match((await succeeded(api.waitOp(m.operation.id))).ctx.relPath, new RegExp(`^master@${s}/FULL/master_FULL_\\d{8}_\\d{6}_${s}\\.bak$`));
        }
        assert.notEqual(master.sql1, master.sql2);
        await assert.rejects(api.post('/api/databases', { server_id: ids.sql1, name: 'master' }), conflict(/already managed/));
        const opsBefore = (await dbOf(master.sql1)).operations.length;
        await assert.rejects(api.post(`/api/databases/${master.sql1}/backups`, { type: 'DIFF' }), conflict(/takes only full backups of master/));
        assert.equal((await dbOf(master.sql1)).operations.length, opsBefore, 'a refused DIFF leaves no operation behind');
        await assert.rejects(api.put(`/api/databases/${master.sql1}/schedules/LOG`, { kind: 'interval', interval_minutes: 5 }), conflict(/takes only full backups of master/));

        // A SIMPLE database of the same name on both servers.
        for (const s of ['sql1', 'sql2']) {
            await q(s, `IF DB_ID(N'${SCRATCH}') IS NULL CREATE DATABASE ${SCRATCH};`);
            await q(s, `ALTER DATABASE ${SCRATCH} SET RECOVERY SIMPLE;`);
        }
        const scratch = {};
        for (const s of ['sql1', 'sql2']) {
            const m = await api.post('/api/databases', { server_id: ids[s], name: SCRATCH });
            scratch[s] = m.database.id;
            managed.push(m.database.id);
            assert.deepEqual(Object.fromEntries(m.database.schedules.map((x) => [x.backup_type, x.enabled])), { FULL: true, DIFF: false, LOG: true }, 'DIFF is off by default');
            await succeeded(api.waitOp(m.operation.id));
        }
        const id = scratch.sql1;
        await assert.rejects(api.post(`/api/databases/${id}/backups`, { type: 'LOG' }), conflict(/takes only full backups of databases in SIMPLE or BULK_LOGGED recovery, and ItScratch on sql1 is in SIMPLE recovery/));
        // A LOG schedule is skipped quietly: no failed operation, no alert.
        await api.put(`/api/databases/${id}/schedules/LOG`, { kind: 'interval', interval_minutes: 1, enabled: true });
        await waitFor('the LOG schedule to be skipped', async () => (await dbOf(id)).schedules.find((x) => x.backup_type === 'LOG').last_status === 'skipped: SIMPLE recovery', {
            timeout: 150_000,
            interval: 3000,
        });
        assert.ok(!(await dbOf(id)).operations.some((o) => o.status === 'failed'), 'no failed operation');
        assert.ok(!(await api.get('/api/alerts?status=active')).some((a) => a.database_id === id), 'no alert');
        // Never shipped or restored.
        await assert.rejects(api.post(`/api/databases/${id}/secondaries`, { server_id: ids.sql2, source: 'new_full', restore_mode: 'norecovery' }), conflict(/managed as backups only/));
        await assert.rejects(api.get(`/api/databases/${id}/restore-range`), conflict(/does not perform managed restores\. Backup files live in ItScratch@sql1/));

        // But a pinned backup of a SIMPLE database can be restored: it goes OFFLINE, there is no tail-log backup.
        const marks = async () => (await q('sql1', `SELECT note FROM ${SCRATCH}.dbo.marks ORDER BY note;`)).map((r) => r.note);
        await q('sql1', `CREATE TABLE ${SCRATCH}.dbo.marks (note varchar(20) NOT NULL, CONSTRAINT PK_marks PRIMARY KEY CLUSTERED (note)); INSERT INTO ${SCRATCH}.dbo.marks (note) VALUES ('keep');`);
        const pin = (await succeeded(api.waitOp((await api.post(`/api/databases/${id}/backups`, { type: 'FULL', pinned: true })).operation.id))).ctx;
        const restorePin = async () => api.waitOp((await api.post(`/api/databases/${id}/backups/${pin.fileId}/restore`, { confirm: SCRATCH })).operation.id);
        const scratchOwner = async () => (await q('sql1', 'SELECT SUSER_SNAME(owner_sid) AS owner FROM sys.databases WHERE name=@name;', { name: SCRATCH }))[0].owner;
        const ownerWas = await scratchOwner();
        for (const round of [1, 2]) {
            await q('sql1', `INSERT INTO ${SCRATCH}.dbo.marks (note) VALUES ('gone ${round}');`);
            const op = await succeeded(restorePin());
            assert.match(op.steps.find((x) => x.name === 'tail_log').detail, /is offline/);
            assert.match(op.steps.find((x) => x.name === 'first_log').detail, /^Not needed/);
            assert.deepEqual(await marks(), ['keep']);
            assert.equal(await dbState('sql1', SCRATCH), 'ONLINE');
            assert.equal(await scratchOwner(), ownerWas);
        }
        // Its file gone: refused before anyone is disconnected.
        const onShare = `/var/opt/mssql/backup/${pin.relPath}`;
        compose('exec', '-T', 'sql1', 'mv', onShare, `${onShare}.away`);
        await q('sql1', `INSERT INTO ${SCRATCH}.dbo.marks (note) VALUES ('still here');`);
        const failed = await restorePin();
        assert.equal(failed.status, 'failed');
        assert.equal(failed.steps.find((x) => x.status === 'failed').name, 'validate');
        assert.match(failed.error, /missing from the backup share/);
        assert.deepEqual(await marks(), ['keep', 'still here']);
        await assert.rejects(api.post(`/api/databases/${id}/backups/${pin.fileId}/restore`, { confirm: SCRATCH }), conflict(/missing from the backup share\. Put it back/));
        compose('exec', '-T', 'sql1', 'mv', `${onShare}.away`, onShare);
        await succeeded(api.post(`/api/operations/${failed.id}/resume`).then(() => api.waitOp(failed.id)));
        assert.deepEqual(await marks(), ['keep']);

        // So can any other FULL backup of it, without pinning it: the Restore… dialog lists them.
        const plain = (await succeeded(api.waitOp((await api.post(`/api/databases/${id}/backups`, { type: 'FULL' })).operation.id))).ctx;
        const offered = await api.get(`/api/databases/${id}/restorable-fulls`);
        assert.equal(offered[0].id, plain.fileId, 'the newest first');
        assert.ok(offered.every((f) => f.type === 'FULL' && f.file_status === 'present'));
        await q('sql1', `INSERT INTO ${SCRATCH}.dbo.marks (note) VALUES ('gone 3');`);
        await succeeded(api.waitOp((await api.post(`/api/databases/${id}/backups/${plain.fileId}/restore`, { confirm: SCRATCH })).operation.id));
        assert.deepEqual(await marks(), ['keep']);

        // Or restored as a copy, next to it or on another server; the database itself is not touched.
        await q('sql1', `INSERT INTO ${SCRATCH}.dbo.marks (note) VALUES ('after');`);
        for (const s of ['sql1', 'sql2']) {
            const copy = await succeeded(api.waitOp((await api.post(`/api/databases/${id}/backups/${plain.fileId}/restore`, { mode: 'copy', target_server_id: ids[s], new_name: `${SCRATCH}_copy` })).operation.id));
            assert.equal(copy.type, 'pitr_copy');
            assert.deepEqual((await q(s, `SELECT note FROM ${SCRATCH}_copy.dbo.marks;`)).map((r) => r.note), ['keep']);
            await assert.rejects(
                api.post(`/api/databases/${id}/backups/${plain.fileId}/restore`, { mode: 'copy', target_server_id: ids[s], new_name: `${SCRATCH}_copy` }),
                conflict(/already exists/),
            );
            await q(s, `DROP DATABASE ${SCRATCH}_copy;`);
        }
        assert.deepEqual(await marks(), ['after', 'keep']);

        // Switched to FULL recovery, it gets LOG backups (the first one is a FULL, which starts the log chain).
        await q('sql1', `ALTER DATABASE ${SCRATCH} SET RECOVERY FULL;`);
        await waitFor('the health check to see FULL recovery', async () => (await dbOf(id)).recovery_model === 'FULL');
        let started = await api.post(`/api/databases/${id}/backups`, { type: 'LOG' });
        assert.equal(started.type, 'FULL');
        await succeeded(api.waitOp(started.operation.id));
        started = await api.post(`/api/databases/${id}/backups`, { type: 'LOG' });
        assert.equal(started.type, 'LOG');
        assert.match((await succeeded(api.waitOp(started.operation.id))).ctx.relPath, new RegExp(`^${SCRATCH}@sql1/LOG/`));
        assert.equal((await dbOf(id)).can_ship, true, 'it could be log shipped now');
        await q('sql1', `ALTER DATABASE ${SCRATCH} SET RECOVERY SIMPLE;`);
        await waitFor('the health check to see SIMPLE recovery', async () => (await dbOf(id)).recovery_model === 'SIMPLE');
        await assert.rejects(api.post(`/api/databases/${id}/backups`, { type: 'LOG' }), conflict(/SIMPLE recovery/));

        // model in FULL recovery: LOG backups, like any database in FULL recovery.
        await q('sql2', 'ALTER DATABASE model SET RECOVERY FULL;');
        const model = await api.post('/api/databases', { server_id: ids.sql2, name: 'model' });
        managed.push(model.database.id);
        await succeeded(api.waitOp(model.operation.id));
        started = await api.post(`/api/databases/${model.database.id}/backups`, { type: 'LOG' });
        assert.match((await succeeded(api.waitOp(started.operation.id))).ctx.relPath, new RegExp(`^model@sql2/(LOG|FULL)/`));

        // Another tool's FULL backup of master is noted on its page, without an alert.
        await q('sql1', "BACKUP DATABASE master TO DISK=N'/var/opt/mssql/backup/outside-master.bak' WITH INIT;");
        const noted = await waitFor('the outside backup to be noted', async () => (await dbOf(master.sql1)).latest_foreign, { timeout: 150_000, interval: 3000 });
        assert.equal(noted.type, 'FULL');
        assert.ok(noted.acknowledged_at, 'nothing to act on');
        assert.ok(!(await api.get('/api/alerts?status=active')).some((a) => a.kind === 'foreign_backup' && a.database_id === master.sql1));

        // Stop backing up master on sql2: it is offered there again, and sql1's master stays managed.
        await api.post(`/api/databases/${master.sql2}/unmanage`, { confirm: 'master' });
        assert.ok((await api.get('/api/discovered?include_dismissed=1')).some((x) => x.server_name === 'sql2' && x.name === 'master'));
        assert.ok((await api.get('/api/databases')).some((d) => d.id === master.sql1));
    } finally {
        for (const id of managed) await api.post(`/api/databases/${id}/unmanage`, { confirm: (await dbOf(id).catch(() => null))?.name }).catch(() => {});
        for (const s of ['sql1', 'sql2']) for (const n of [SCRATCH, `${SCRATCH}_copy`]) await q(s, `IF DB_ID(N'${n}') IS NOT NULL DROP DATABASE ${n};`).catch(() => {});
        await q('sql2', `ALTER DATABASE model SET RECOVERY ${modelWas};`).catch(() => {});
    }
});

test('9. paired servers manage new databases by themselves, and stop managing dropped ones', async () => {
    const [A, B] = ['ItTenantA', 'ItTenantB'];
    const dbByName = async (name) => (await api.get('/api/databases')).find((d) => d.name === name);
    const before = new Set((await api.get('/api/databases')).map((d) => d.id));
    const exists = async (server, name) => (await q(server, 'SELECT COUNT(*) AS n FROM sys.databases WHERE name=@name;', { name }))[0].n === 1;
    try {
        // sql1 ships to sql2; sql2 has no target yet, so it is paired back to sql1.
        const preview = await api.get(`/api/servers/${ids.sql1}/auto-manage-preview?ship_to=${ids.sql2}`);
        assert.equal(preview.paired?.name, 'sql2');
        const saved = await api.put(`/api/servers/${ids.sql1}/auto-manage`, { auto_manage: true, ship_to_server_id: ids.sql2 });
        assert.equal(saved.paired, 'sql2');
        const sql2 = await api.get(`/api/servers/${ids.sql2}`);
        assert.deepEqual([sql2.auto_manage, sql2.ship_to_server_id], [true, ids.sql1]);
        await assert.rejects(api.put(`/api/servers/${ids.sql1}/auto-manage`, { auto_manage: true, ship_to_server_id: ids.sql1 }), (err) => err.status === 400);

        // A new database in FULL recovery on each server: managed, with a secondary on the other one.
        await q('sql1', `CREATE DATABASE ${A}; ALTER DATABASE ${A} SET RECOVERY FULL;`);
        await q('sql2', `CREATE DATABASE ${B}; ALTER DATABASE ${B} SET RECOVERY FULL;`);
        for (const [name, primary, secondary] of [[A, 'sql1', 'sql2'], [B, 'sql2', 'sql1']]) {
            await waitFor(`${name} to be shipped to ${secondary}`, async () => {
                const d = await dbByName(name);
                return d?.primary?.server_name === primary && d.replicas.some((r) => r.server_name === secondary && r.role === 'secondary' && r.chain_state === 'ok');
            }, { timeout: 300_000, interval: 3000 });
            assert.equal(await (async () => (await q(secondary, 'SELECT state_desc AS s FROM sys.databases WHERE name=@name;', { name }))[0]?.s)(), 'RESTORING');
        }

        // Dropped on sql1: no alert while it is gone, then no longer managed, and its copy on sql2 is dropped.
        const a = await dbByName(A);
        const files = (await api.get(`/api/databases/${a.id}/backups`)).filter((f) => f.file_status === 'present');
        assert.ok(files.length > 0);
        await q('sql1', `ALTER DATABASE ${A} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${A};`);
        await waitFor(`${A} to be reported gone`, async () => (await api.get('/api/events?limit=50')).some((e) => e.message?.includes(`${A} is gone from sql1`)), { timeout: 60_000, interval: 2000 });
        await sleep(8000); // longer than the alert debounce
        assert.ok(!(await api.get('/api/alerts?status=active')).some((x) => x.database_id === a.id), 'no alert while it is gone');
        await waitFor(`${A} to stop being managed`, async () => !(await dbByName(A)), { timeout: 120_000, interval: 2000 });
        assert.equal(await exists('sql2', A), false, 'its copy on sql2 was dropped');
        assert.ok(!(await api.get('/api/alerts?status=active')).some((x) => x.database_id === a.id), 'no alert');
        // Its backup files stay until retention removes them.
        for (const f of files.slice(0, 3)) {
            const [r] = await q('sql1', 'EXEC master.dbo.xp_fileexist @path;', { path: `/var/opt/mssql/backup/${f.rel_path}` });
            assert.equal(r['File Exists'], 1, f.rel_path);
        }
        // Stopped by a drop, not by a person: created again, it is managed again.
        await q('sql1', `CREATE DATABASE ${A}; ALTER DATABASE ${A} SET RECOVERY FULL;`);
        await waitFor(`${A} to be managed again`, async () => (await dbByName(A))?.primary?.server_name === 'sql1', { timeout: 120_000, interval: 3000 });
    } finally {
        for (const s of ['sql1', 'sql2']) await api.put(`/api/servers/${ids[s]}/auto-manage`, { auto_manage: false }).catch(() => {});
        for (const d of await api.get('/api/databases')) {
            if (before.has(d.id)) continue;
            for (const r of d.replicas.filter((x) => x.role !== 'primary')) {
                await api.post(`/api/databases/${d.id}/replicas/${r.server_id}/remove`, { confirm: d.name }).catch(() => {});
            }
            await api.post(`/api/databases/${d.id}/unmanage`, { confirm: d.name }).catch(() => {});
        }
        for (const s of ['sql1', 'sql2']) {
            for (const name of [A, B]) await q(s, `IF DB_ID(N'${name}') IS NOT NULL DROP DATABASE ${name};`).catch(() => {});
        }
    }
});

test('10. a database moves to another server and back; a move can be cancelled', async () => {
    const NAME = 'ItMove';
    const onServer = (server) => dbState(server, NAME);
    const insert = (server, note) => q(server, `INSERT INTO ${NAME}.dbo.notes (note) VALUES (@note);`, { note });
    const notes = async (server) => (await q(server, `SELECT note FROM ${NAME}.dbo.notes ORDER BY id;`)).map((r) => r.note);
    await q('sql1', `CREATE DATABASE ${NAME}; ALTER DATABASE ${NAME} SET RECOVERY FULL;`);
    await q('sql1', `CREATE TABLE ${NAME}.dbo.notes (id int IDENTITY(1, 1) NOT NULL, note nvarchar(100) NOT NULL, CONSTRAINT PK_notes PRIMARY KEY CLUSTERED (id));`);
    await insert('sql1', 'before the move');
    const managed = await api.post('/api/databases', { server_id: ids.sql1, name: NAME });
    const id = managed.database.id;
    const detail = () => api.get(`/api/databases/${id}`);
    const move = async (to, body) => (await api.post(`/api/databases/${id}/move`, { server_id: ids[to], ...body })).operation.id;
    /** What the copy of a move started from (the first step of its seed). */
    const startedFrom = async (opId) => (await api.get(`/api/operations/${(await api.get(`/api/operations/${opId}`)).ctx.children.copy}`)).steps.find((s) => s.name === 'base').detail;
    const fulls = async () => (await api.get(`/api/databases/${id}/backups`)).filter((f) => f.type === 'FULL').length;
    const ready = () => waitFor('the copy to be ready', async () => (await detail()).move?.waiting, { timeout: 300_000 });
    const roles = async () => Object.fromEntries((await detail()).replicas.map((r) => [r.server_name, r.role]));
    try {
        await succeeded(api.waitOp(managed.operation.id));
        await waitFor('the health check to see it', () => api.get(`/api/databases/${id}/move-preflight?server_id=${ids.sql2}`));

        // A few log backups on top of the FULL: they are used as they are, and restored before the copy counts as ready.
        for (let i = 0; i < 5; i++) await succeeded(api.waitOp((await api.post(`/api/databases/${id}/backups`, { type: 'LOG' })).operation.id));
        assert.equal((await api.get(`/api/databases/${id}/copy-source?server_id=${ids.sql2}`)).source, 'latest');

        // To sql2, when a person says so. It is in use on sql1 meanwhile, also while Mostly-On restarts.
        const first = await move('sql2', { switch_when: 'ask', old_copy: 'drop' });
        await ready();
        assert.match(await startedFrom(first), /^No new backup needed: FULL .* then [5-9] log backups/);
        assert.equal(await fulls(), 1);
        assert.equal((await detail()).replicas.find((r) => r.server_name === 'sql2').lag.files, 0, 'caught up');
        assert.deepEqual([await onServer('sql1'), await onServer('sql2')], ['ONLINE', 'RESTORING']);
        await assert.rejects(move('sql2', { switch_when: 'ready' }), (err) => err.status === 409 && /already being moved to sql2/.test(err.message));
        await assert.rejects(api.post(`/api/databases/${id}/replicas/${ids.sql2}/remove`, { confirm: NAME }), (err) => err.status === 409 && /Cancel the move/.test(err.message));
        compose('restart', 'controller');
        await waitFor('the controller after restart', controllerUp, { timeout: 120_000 });
        await ready();
        await insert('sql1', 'while it waited');
        await waitFor('both servers reachable again', async () => (await api.get('/api/servers')).every((s) => s.health?.ok), { timeout: 120_000 });
        await api.post(`/api/databases/${id}/move/switch`);
        const op = await succeeded(api.waitOp(first));
        assert.deepEqual(await notes('sql2'), ['before the move', 'while it waited']);
        assert.equal(await onServer('sql1'), null, 'the old copy is gone');
        assert.deepEqual(await roles(), { sql2: 'primary' });
        assert.equal((await detail()).move, null);
        assert.equal(op.steps.find((s) => s.name === 'last_log').detail, 'Taken, and restored on sql2');

        // Back to sql1 with a new DIFF, as soon as the copy is ready, and sql2 goes on as a secondary.
        await waitFor('the health check to see it on sql2', () => api.get(`/api/databases/${id}/move-preflight?server_id=${ids.sql1}`));
        await insert('sql2', 'on sql2');
        const fullsBefore = await fulls(); // the failover may have taken one on sql2
        const back = await move('sql1', { switch_when: 'ready', old_copy: 'keep', source: 'new_diff' });
        await succeeded(api.waitOp(back));
        assert.match(await startedFrom(back), /^DIFF #\d+ .*, on FULL #/);
        assert.equal(await fulls(), fullsBefore);
        assert.deepEqual(await notes('sql1'), ['before the move', 'while it waited', 'on sql2']);
        assert.deepEqual(await roles(), { sql1: 'primary', sql2: 'secondary' });
        assert.equal(await onServer('sql2'), 'RESTORING');

        // Another tool takes a log backup, so the ones Mostly-On has cannot be used: a new FULL, by itself.
        // Then cancelled: the copy the move made is dropped, and nothing else changes.
        await api.post(`/api/databases/${id}/replicas/${ids.sql2}/remove`, { confirm: NAME, action: 'drop' });
        await waitFor('the copy on sql2 to be gone', async () => (await onServer('sql2')) === null);
        await q('sql1', `BACKUP LOG ${NAME} TO DISK=N'NUL';`);
        const third = await waitFor('the move to start', () => move('sql2', { switch_when: 'at', switch_at: new Date(Date.now() + 3_600_000).toISOString() }));
        await ready();
        assert.match(await startedFrom(third), /^A new FULL, because the backups already taken cannot be used/);
        assert.ok((await detail()).move.switch_at);
        await api.post(`/api/databases/${id}/move/cancel`);
        const cancelled = await api.waitOp(third);
        assert.equal(cancelled.status, 'resolved', opSummary(cancelled));
        assert.equal(await onServer('sql2'), null);
        assert.equal(await onServer('sql1'), 'ONLINE');
        assert.deepEqual(await roles(), { sql1: 'primary' });
    } finally {
        if (process.env.IT_KEEP !== '1') {
            await api.post(`/api/databases/${id}/move/cancel`).catch(() => {});
            for (const s of ['sql1', 'sql2']) await api.post(`/api/databases/${id}/replicas/${ids[s]}/remove`, { confirm: NAME }).catch(() => {});
            await api.post(`/api/databases/${id}/unmanage`, { confirm: NAME }).catch(() => {});
            for (const s of ['sql1', 'sql2']) await q(s, `IF DB_ID(N'${NAME}') IS NOT NULL DROP DATABASE ${NAME};`).catch(() => {});
        }
    }
});
