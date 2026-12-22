// Test restores (engine/test-restores.js, engine/ops/test-restore.js): the
// settings and their checks, never two at a time on one server (and waiting
// for one's turn is never "late"), missed runs, failovers, removed servers,
// discovery, CHECKDB results and alerts.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as testRestoresRepo from '../../src/store/repos/test-restores.js';
import * as events from '../../src/store/repos/events.js';
import * as health from '../../src/engine/health.js';
import * as testRestores from '../../src/engine/test-restores.js';
import { syncFromHealth } from '../../src/engine/discovery.js';
import { parseCheckdb, copyNameFor, backupsText } from '../../src/engine/ops/test-restore.js';
import { testRestoreCondition } from '../../src/notify/alerts.js';
import { LATE_MS } from '../../src/engine/jobs.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

const MIN = 60_000;
const key = crypto.randomBytes(32);
let s1, s2, s3, sales, billing;
let started; // runs the fake starter began: { databaseId, serverId, trigger, finish() }

const server = (name) => servers.create(servers.validate({ name, host: name, username: 'mo_service', password: 'p', sql_backup_root: '/b' }), key);
const up = (srv, major = 16, dbs = []) =>
    health._setForTests(srv.id, { ok: true, info: { majorVersion: major, versionName: `SQL Server ${major}` }, databases: dbs.map((name) => ({ name, state: 'ONLINE', recoveryModel: 'FULL' })) });

beforeEach(() => {
    openDb(':memory:');
    setEngineConfig({ publicUrl: 'http://mo.test' });
    [s1, s2, s3] = ['sql1', 'sql2', 'sql3'].map(server);
    for (const s of [s1, s2, s3]) up(s);
    sales = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: s1.id });
    billing = databases.manage({ name: 'Billing', familyGuid: null, primaryServerId: s1.id });
    testRestores._reset();
    started = [];
    testRestores._setStarterForTests(({ databaseId, serverId, trigger }) => {
        const run = testRestoresRepo.createRun({ databaseId, serverId, trigger, copyName: `db${databaseId}_restore_test` });
        let finish;
        const done = new Promise((resolve) => (finish = resolve));
        started.push({ databaseId, serverId, trigger, finish: () => finish({ run }) });
        return { run, done };
    });
});

afterEach(() => {
    testRestores._setStarterForTests(null);
    testRestores.stop();
    for (const s of [s1, s2, s3]) health.forget(s.id);
    closeDb();
});

const weekly = (over = {}) => ({ enabled: true, kind: 'weekly', weekday: 0, at_time: '03:00', checkdb: true, server_id: s3.id, ...over });
const testEvents = () => events.list({ limit: 50 }).filter((e) => e.category === 'test_restore').map((e) => e.message);
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Sets a test restore up, due at `dueAt`. */
function dueAt(db, at, over = {}) {
    testRestores.saveSchedule(db.id, weekly(over));
    testRestoresRepo.setNextRun(db.id, at.toISOString());
}

test('settings: never on the primary, a server for a switched-on test, no CHECKDB for master, no older SQL Server version', () => {
    assert.throws(() => testRestores.saveSchedule(sales.id, weekly({ server_id: s1.id })), /sql1 is the primary of Sales, and test restores never run on the primary/);
    assert.throws(() => testRestores.saveSchedule(sales.id, weekly({ server_id: null })), /Choose the server/);
    assert.throws(() => testRestores.saveSchedule(sales.id, weekly({ kind: 'interval', interval_minutes: 5 })), /kind must be daily, weekly or days/);
    up(s3, 15);
    assert.throws(() => testRestores.saveSchedule(sales.id, weekly()), /SQL Server 2019 cannot restore backups from SQL Server 2022/);
    up(s3, 17);
    const saved = testRestores.saveSchedule(sales.id, weekly());
    assert.equal(saved.server_name, 'sql3');
    assert.equal(saved.enabled, true);
    assert.ok(saved.next_run_at, 'switched on: it has a next run');
    assert.match(testEvents()[0], /Test restores of Sales: Sundays at 03:00 on sql3, with CHECKDB/);
    // Off, without a server: fine.
    assert.equal(testRestores.saveSchedule(billing.id, { kind: 'daily', at_time: '02:00', enabled: false }).next_run_at, null);

    const master = databases.manage({ name: 'master', familyGuid: null, primaryServerId: s1.id, backupOnly: true, fullOnly: true });
    assert.throws(() => testRestores.saveSchedule(master.id, weekly()), /CHECKDB is not offered for master/);
    assert.equal(testRestores.saveSchedule(master.id, weekly({ checkdb: false })).checkdb, false);
    assert.equal(copyNameFor(databases.get(master.id)), 'master_sql1_restore_test');
    assert.equal(copyNameFor(databases.get(sales.id)), 'Sales_restore_test');
});

test('never two test restores at a time on one server: the second waits its turn, however long, and is never late', async () => {
    const now = new Date();
    dueAt(sales, new Date(now.getTime() - MIN));
    dueAt(billing, new Date(now.getTime() - MIN));
    testRestores.tick(now);
    assert.equal(started.length, 1, 'one at a time on sql3');
    assert.equal(started[0].databaseId, sales.id, 'oldest due first (then by id)');
    const billingStatus = testRestores.statusOf(billing.id);
    assert.equal(billingStatus.waiting.behind, 'Sales');
    assert.equal(testRestores.statusOf(sales.id).running.serverName, 'sql3');

    // An hour later the first one still runs: the second still waits, and is not skipped as late.
    testRestores.tick(new Date(now.getTime() + 60 * MIN));
    assert.equal(started.length, 1);
    assert.ok(testRestores.statusOf(billing.id).waiting);
    assert.equal(testEvents().filter((m) => /Skipped/.test(m)).length, 0);

    started[0].finish();
    await flush();
    testRestores.tick(new Date(now.getTime() + 61 * MIN));
    assert.equal(started.length, 2);
    assert.equal(started[1].databaseId, billing.id);
    assert.ok(new Date(testRestoresRepo.getSchedule(billing.id).next_run_at) > new Date(now.getTime() + 61 * MIN), 'its next run moved on when it started');
});

test('test restores on different servers run at the same time', () => {
    const now = new Date();
    dueAt(sales, new Date(now.getTime() - MIN));
    dueAt(billing, new Date(now.getTime() - MIN), { server_id: s2.id });
    testRestores.tick(now);
    assert.deepEqual(started.map((r) => r.serverId).sort(), [s2.id, s3.id].sort());
});

test('a run missed while Mostly-On was down is skipped, like a job; one that is due now starts', () => {
    const now = new Date();
    testRestores._reset({ started: now.getTime() });
    dueAt(sales, new Date(now.getTime() - LATE_MS - MIN));
    testRestores.tick(now);
    assert.equal(started.length, 0);
    assert.match(testEvents()[0], /Skipped the \d\d:\d\d test restore of Sales: Mostly-On wasn't running then/);
    assert.ok(new Date(testRestoresRepo.getSchedule(sales.id).next_run_at) > now);

    dueAt(billing, new Date(now.getTime() - MIN));
    testRestores.tick(now);
    assert.equal(started.length, 1);
});

test('"Test now" queues a run behind the one on its server, even with test restores off', async () => {
    testRestores.saveSchedule(sales.id, weekly());
    testRestores.saveSchedule(billing.id, weekly({ enabled: false }));
    testRestores.runNow(sales.id);
    assert.equal(started.length, 1);
    assert.equal(started[0].trigger, 'manual');
    assert.throws(() => testRestores.runNow(sales.id), /is running already/);
    const st = testRestores.runNow(billing.id);
    assert.equal(st.waiting.behind, 'Sales');
    started[0].finish();
    await flush();
    testRestores.tick();
    assert.equal(started.length, 2);
    assert.equal(started[1].databaseId, billing.id);
    assert.equal(testRestoresRepo.getSchedule(billing.id).next_run_at, null, 'still off: no scheduled run');
});

test('a failover onto the test server moves test restores to the former primary', () => {
    testRestores.saveSchedule(sales.id, weekly({ server_id: s2.id }));
    testRestores.followFailover(databases.get(sales.id), { newPrimary: s2, oldPrimary: s1 });
    assert.equal(testRestoresRepo.getSchedule(sales.id).server_id, s1.id);
    assert.match(testEvents()[0], /Test restores of Sales now run on sql1: sql2 is its primary now/);
    // Onto another server: nothing moves.
    testRestores.followFailover(databases.get(sales.id), { newPrimary: s3, oldPrimary: s2 });
    assert.equal(testRestoresRepo.getSchedule(sales.id).server_id, s1.id);
});

test('a removed server switches its test restores off; managing a database again starts with them off', () => {
    testRestores.saveSchedule(sales.id, weekly());
    testRestores.serverRemoved(s3);
    const s = testRestoresRepo.getSchedule(sales.id);
    assert.equal(s.enabled, false);
    assert.equal(s.server_id, null);
    assert.match(testEvents()[0], /Test restores of Sales are off: sql3, where they ran, was removed/);

    testRestores.saveSchedule(billing.id, weekly());
    databases.unmanage(billing.id);
    assert.equal(testRestoresRepo.getSchedule(billing.id).enabled, false);
    databases.manage({ name: 'Billing', familyGuid: null, primaryServerId: s1.id });
    assert.equal(testRestoresRepo.getSchedule(billing.id), undefined);
});

test('a test copy on a server never shows up as a database to manage', () => {
    up(s3, 16, ['Inventory', 'Sales_restore_test']);
    testRestoresRepo.createRun({ databaseId: sales.id, serverId: s3.id, trigger: 'schedule', copyName: 'Sales_restore_test' });
    syncFromHealth(s3.id);
    assert.deepEqual(databases.discovered().filter((d) => d.server_id === s3.id).map((d) => d.name), ['Inventory']);
});

test('a restart: running runs end interrupted, and copies they started restoring wait for the cleanup', () => {
    const run = testRestoresRepo.createRun({ databaseId: sales.id, serverId: s3.id, trigger: 'schedule', copyName: 'Sales_restore_test' });
    // Cut off before it restored anything: there is nothing of its own to drop, whatever has that name.
    const early = testRestoresRepo.createRun({ databaseId: billing.id, serverId: s3.id, trigger: 'schedule', copyName: 'Billing_restore_test' });
    testRestoresRepo.updateRun(run.id, { copy_dropped: false }); // its restore step started
    testRestores.start();
    assert.equal(testRestoresRepo.getRun(early.id).status, 'interrupted');
    assert.equal(testRestoresRepo.leftBehind(s3.id, 'Billing_restore_test'), false);
    testRestores.stop();
    assert.equal(testRestoresRepo.getRun(run.id).status, 'interrupted');
    assert.deepEqual(testRestoresRepo.pendingCleanup().map((r) => r.id), [run.id]);
    assert.equal(testRestoresRepo.leftBehind(s3.id, 'Sales_restore_test'), true);
    assert.equal(testRestoresRepo.leftBehind(s3.id, 'Sales_restore_test', { exceptRunId: run.id }), false, 'a run never counts its own copy as left behind');
    testRestoresRepo.markCopiesDropped(s3.id, 'Sales_restore_test');
    assert.deepEqual(testRestoresRepo.pendingCleanup(), []);
});

test('CHECKDB results: clean, and damaged with the summary and the repair level', () => {
    assert.deepEqual(parseCheckdb([]), { errors: 0, summary: null });
    const rows = [
        { Error: 2511, Level: 16, MessageText: 'Table error: ... Keys out of order on page (1:360), slots 0 and 1.', RepairLevel: 'repair_rebuild' },
        { Error: 8990, Level: 10, MessageText: "CHECKDB found 0 allocation errors and 1 consistency errors in table 't'." },
        { Error: 8989, Level: 10, MessageText: "CHECKDB found 0 allocation errors and 1 consistency errors in database 'Sales_restore_test'." },
    ];
    const r = parseCheckdb(rows);
    assert.equal(r.errors, 1);
    assert.match(r.summary, /^CHECKDB found 0 allocation errors and 1 consistency errors in database/);
    assert.match(r.summary, /Keys out of order/);
    assert.match(r.summary, /Minimum repair level: repair_rebuild\./);
    // A server in another language: the summary row is not understood, the error rows still count.
    assert.equal(parseCheckdb([{ Error: 2511, Level: 16, MessageText: 'Tabellfel' }]).errors, 1);
});

test('alerts: CHECKDB errors and a failed restore are errors; an unreachable server or an unfinished CHECKDB are warnings', () => {
    const db = databases.get(sales.id);
    const base = { server_name: 'sql3', diff_file_id: 7, log_count: 96, full_file_id: 1 };
    assert.equal(backupsText(base), 'the newest FULL, a DIFF and 96 log backups');
    assert.equal(testRestoreCondition(db, { ...base, status: 'succeeded', checkdb: 'ok' }), null);
    const corrupt = testRestoreCondition(db, { ...base, status: 'failed', checkdb: 'errors', checkdb_errors: 12 }, 'sql1');
    assert.equal(corrupt.severity, 'error');
    assert.match(corrupt.message, /CHECKDB found 12 consistency errors in a test restore of Sales \(the newest FULL, a DIFF and 96 log backups\)\. .*run DBCC CHECKDB on Sales on sql1/);
    assert.equal(testRestoreCondition(db, { ...base, status: 'failed', error: 'Restore Sales_restore_test on sql3: Msg 3257: not enough space' }).severity, 'error');
    assert.equal(testRestoreCondition(db, { ...base, status: 'failed', error: 'Check sql3: sql3 is unreachable' }).severity, 'warn');
    assert.equal(testRestoreCondition(db, { ...base, status: 'succeeded', checkdb: 'failed', checkdb_summary: 'tempdb is full' }).severity, 'warn');
});

test('the TEST default in Settings: followed unless a database has its own, and a change reaches every follower', async () => {
    const { defaultScheduleValue } = await import('../../src/http/routes/misc.js');
    const settings = await import('../../src/store/repos/settings.js');
    // Follows the default (weekly, Sundays at 03:00): the API sends no schedule of its own.
    const followed = testRestores.saveSchedule(sales.id, { enabled: true, follows_default: true, server_id: s3.id, checkdb: true });
    assert.deepEqual([followed.follows_default, followed.kind, followed.weekday, followed.at_time], [true, 'weekly', 0, '03:00']);
    assert.match(testEvents()[0], /Test restores of Sales: Sundays at 03:00 \(the default\) on sql3, with CHECKDB/);
    testRestores.saveSchedule(billing.id, { enabled: true, follows_default: false, kind: 'daily', at_time: '01:00', server_id: s3.id });
    const off = databases.manage({ name: 'Archive', familyGuid: null, primaryServerId: s1.id });
    testRestores.saveSchedule(off.id, { enabled: false, follows_default: true, server_id: s3.id });

    // The default becomes every 14 days: Sales follows, Billing keeps its own; Archive follows too, but stays off.
    settings.set('schedule.default_test', defaultScheduleValue('schedule.default_test', { kind: 'days', every_days: 14, at_time: '02:30', start_date: '2027-01-04' }));
    assert.deepEqual(testRestores.applyDefault({ now: new Date(2026, 11, 1, 12, 0) }), [sales.id], 'only switched-on followers are reported');
    const s = testRestoresRepo.getSchedule(sales.id);
    assert.deepEqual([s.kind, s.every_days, s.start_date, s.at_time, s.weekday], ['days', 14, '2027-01-04', '02:30', null]);
    assert.deepEqual(new Date(s.next_run_at), new Date(2027, 0, 4, 2, 30));
    assert.equal(testRestoresRepo.getSchedule(billing.id).kind, 'daily');
    assert.equal(testRestoresRepo.getSchedule(off.id).kind, 'days');
    assert.equal(testRestoresRepo.getSchedule(off.id).next_run_at, null);
    assert.match(testEvents()[0], /Changed the test restore schedule of 1 database to the default/);
    assert.deepEqual(testRestores.applyDefault(), [], 'nothing left to change');
    assert.deepEqual(testRestoresRepo.defaultUse(), { follows: 1, own: [{ id: billing.id, name: 'Billing' }] });

    // As stored: only the test restore kinds, and a start date for "every N days".
    assert.throws(() => defaultScheduleValue('schedule.default_test', { kind: 'interval', interval_minutes: 5 }), /kind must be daily, weekly or days/);
    assert.throws(() => defaultScheduleValue('schedule.default_test', { kind: 'days', every_days: 14, at_time: '02:30' }), /start_date/);
    assert.deepEqual(defaultScheduleValue('schedule.default_test', { kind: 'daily', at_time: '04:00', every_days: 3 }), { kind: 'daily', at_time: '04:00', weekday: null, enabled: true });
});

test('the TEST default switched off: its followers are not tested on a schedule, those with their own are, and Test now still works', async () => {
    const { defaultScheduleValue } = await import('../../src/http/routes/misc.js');
    const settings = await import('../../src/store/repos/settings.js');
    const setDefault = (v) => settings.set('schedule.default_test', defaultScheduleValue('schedule.default_test', v, settings.get('schedule.default_test')));
    testRestores.saveSchedule(sales.id, { enabled: true, follows_default: true, server_id: s3.id, checkdb: true });
    testRestores.saveSchedule(billing.id, { enabled: true, follows_default: false, kind: 'daily', at_time: '01:00', server_id: s2.id });

    setDefault({ kind: 'weekly', weekday: 0, at_time: '03:00', enabled: false });
    assert.deepEqual(testRestores.applyDefault(), [sales.id]);
    assert.match(testEvents()[0], /The default TEST schedule is disabled: no scheduled test restores of the 1 database that follow it/);
    const s = testRestoresRepo.getSchedule(sales.id);
    assert.deepEqual([s.enabled, s.scheduled, s.next_run_at], [true, false, null], 'still switched on for the database, but not scheduled');
    assert.equal(testRestoresRepo.getSchedule(billing.id).scheduled, true, 'its own schedule: unaffected');
    assert.deepEqual(testRestores.applyDefault(), [], 'nothing left to change');

    // Never due, even with a next run left over; Billing, with its own schedule, still runs.
    const now = new Date();
    testRestoresRepo.setNextRun(sales.id, new Date(now.getTime() - MIN).toISOString());
    testRestoresRepo.setNextRun(billing.id, new Date(now.getTime() - MIN).toISOString());
    assert.deepEqual(testRestoresRepo.due(now).map((r) => r.database_id), [billing.id]);
    testRestores.tick(now);
    assert.deepEqual(started.map((r) => r.databaseId), [billing.id]);

    // Saving the database's settings while the default is off: on, but no next run.
    testRestores.saveSchedule(sales.id, { enabled: true, follows_default: true, server_id: s3.id, checkdb: true });
    assert.equal(testRestoresRepo.getSchedule(sales.id).next_run_at, null);
    assert.match(testEvents()[0], /not run while the default TEST schedule is disabled/);

    // Test now still works.
    testRestores.runNow(sales.id);
    assert.deepEqual(started.map((r) => r.databaseId), [billing.id, sales.id]);

    // Switched on again: a next run, and scheduled.
    setDefault({ kind: 'weekly', weekday: 0, at_time: '03:00' });
    assert.equal(settings.get('schedule.default_test').enabled, false, 'left out: stays off');
    setDefault({ kind: 'weekly', weekday: 0, at_time: '03:00', enabled: true });
    assert.deepEqual(testRestores.applyDefault(), [sales.id]);
    assert.match(testEvents()[0], /Changed the test restore schedule of 1 database to the default/);
    const on = testRestoresRepo.getSchedule(sales.id);
    assert.equal(on.scheduled, true);
    assert.ok(new Date(on.next_run_at) > now);
});
