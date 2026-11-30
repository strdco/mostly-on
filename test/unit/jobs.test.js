// Jobs (engine/jobs.js): validation, the schedule rules (skip a run that is
// late or overlaps, wait for a failover), failed runs and their alerts.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb, getDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as jobsRepo from '../../src/store/repos/jobs.js';
import * as ops from '../../src/store/repos/operations.js';
import * as events from '../../src/store/repos/events.js';
import * as health from '../../src/engine/health.js';
import * as notifier from '../../src/notify/notifier.js';
import * as locks from '../../src/engine/locks.js';
import * as jobs from '../../src/engine/jobs.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

const MIN = 60_000;
let s1;
let sales;
let sent;

beforeEach(() => {
    openDb(':memory:');
    setEngineConfig({ publicUrl: 'http://mo.test' });
    s1 = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'mo_service', password: 'p', sql_backup_root: '/b' }), crypto.randomBytes(32));
    sales = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: s1.id });
    health._setForTests(s1.id, { ok: true, databases: [{ name: 'Sales', state: 'ONLINE' }] });
    sent = [];
    notifier._reset();
    notifier.register({ name: 'pushover', configured: true, send: async (m) => sent.push(m) });
    jobs._reset();
    locks._reset();
});

afterEach(() => {
    health.forget(s1.id);
    notifier._reset();
    jobs.stop();
    closeDb();
});

const input = (over = {}) => ({ name: 'Nightly cleanup', database_id: sales.id, sql_text: 'DELETE FROM dbo.log WHERE ts<DATEADD(DAY, -30, SYSUTCDATETIME());', kind: 'daily', at_time: '02:00', ...over });

function addJob(over = {}, nextRunAt = null) {
    const v = jobs.validateJob(input(over));
    return jobsRepo.create({ ...v, next_run_at: nextRunAt });
}

const jobEvents = () => events.list({ limit: 50 }).filter((e) => e.category === 'job').map((e) => e.message);

test('validation: a name, a managed database, one batch without GO, and a schedule (or none)', () => {
    assert.throws(() => jobs.validateJob(input({ name: '  ' })), /Give the job a name/);
    assert.throws(() => jobs.validateJob(input({ database_id: 999 })), /Choose the database/);
    assert.throws(() => jobs.validateJob(input({ sql_text: ' \n ' })), /Enter the T-SQL/);
    for (const go of ['SELECT 1;\nGO\nSELECT 2;', 'SELECT 1;\r\n  go  \r\nSELECT 2;', 'SELECT 1;\nGO 5', 'SELECT 1;\nGO -- next batch\nSELECT 2;']) {
        assert.throws(() => jobs.validateJob(input({ sql_text: go })), /A job is one batch/, JSON.stringify(go));
    }
    for (const ok of ['GOTO done;\ndone:\nSELECT 1;', 'SELECT 1 AS go;', "PRINT 'GO';"]) {
        assert.doesNotThrow(() => jobs.validateJob(input({ sql_text: ok })), JSON.stringify(ok));
    }
    assert.throws(() => jobs.validateJob(input({ kind: 'cron' })), /kind must be/);
    assert.throws(() => jobs.validateJob(input({ kind: 'daily', at_time: '25:00' })), /HH:MM/);

    const none = jobs.validateJob(input({ kind: 'none', at_time: '02:00' }));
    assert.deepEqual([none.kind, none.at_time, none.enabled], ['none', null, 1]);
    const paused = jobs.validateJob(input({ enabled: false }));
    assert.deepEqual([paused.kind, paused.at_time, paused.enabled], ['daily', '02:00', 0]);
    assert.equal(jobs.nextRunFor(none), null);
    assert.equal(jobs.nextRunFor(paused), null, 'a paused job keeps its schedule but has no next run');
});

test('names are unique whatever their case; an edited job may keep its own name', () => {
    const job = addJob();
    assert.throws(() => jobs.validateJob(input({ name: 'NIGHTLY cleanup' })), (err) => err.status === 409 && /already a job called Nightly cleanup/.test(err.message));
    assert.doesNotThrow(() => jobs.validateJob(input({ name: 'Nightly Cleanup' }), { id: job.id }));
});

test('a job whose database is no longer managed keeps it when edited, but no new job can choose it', () => {
    const job = addJob();
    databases.unmanage(sales.id);
    assert.doesNotThrow(() => jobs.validateJob(input(), { id: job.id }));
    assert.throws(() => jobs.validateJob(input({ name: 'Other' })), /does not manage Sales/);
    assert.equal(jobsRepo.due(new Date(Date.now() + 365 * 86400_000)).length, 0, 'it never comes due');
});

test('editing keeps the next run unless the schedule changed', () => {
    const v = jobs.validateJob(input());
    const existing = { ...v, enabled: true, next_run_at: '2030-01-01T02:00:00.000Z' };
    assert.equal(jobs.nextRunFor({ ...v, sql_text: 'SELECT 2;' }, existing), existing.next_run_at);
    assert.notEqual(jobs.nextRunFor({ ...v, at_time: '03:00' }, existing), existing.next_run_at);
});

test('the tick: no next run yet means "set one", paused and by-hand jobs are never due', () => {
    const now = new Date();
    const fresh = addJob({ name: 'Fresh' });
    addJob({ name: 'Paused', enabled: false }, new Date(now - MIN).toISOString());
    addJob({ name: 'By hand', kind: 'none' }, new Date(now - MIN).toISOString());
    assert.deepEqual(jobsRepo.due(now).map((j) => j.name), ['Fresh']);
    jobs.tick(now);
    assert.ok(new Date(jobsRepo.get(fresh.id).next_run_at) > now, 'it gets a next run');
    assert.equal(ops.list({ type: 'job', includeRoutine: true }).length, 0, 'and does not run');
});

test('a run missed while Mostly-On was down is skipped, like SQL Server Agent', () => {
    const now = new Date();
    jobs._reset({ started: now.getTime() - MIN });
    const job = addJob({}, new Date(now - 10 * MIN).toISOString());
    jobs.tick(now);
    assert.ok(new Date(jobsRepo.get(job.id).next_run_at) > now);
    assert.equal(ops.list({ type: 'job', includeRoutine: true }).length, 0);
    assert.match(jobEvents()[0], /^Skipped the \d\d:\d\d run of job Nightly cleanup: Mostly-On wasn't running then$/);

    // Late for another reason (the database was held by a failover for more than 5 minutes).
    jobs._reset({ started: now.getTime() - 60 * MIN });
    jobsRepo.setNextRun(job.id, new Date(now - 6 * MIN).toISOString());
    jobs.tick(now);
    assert.match(jobEvents()[0], /could not start within 5 minutes of its time$/);
});

test('a run that comes due while the previous one is still going is skipped, with one event per run', () => {
    const now = new Date();
    const job = addJob({ kind: 'interval', interval_minutes: 1 }, new Date(now - 1000).toISOString());
    jobs._setRunningForTests(job.id, new Date(now - 90_000));
    jobs.tick(now);
    assert.match(jobEvents()[0], /: the previous run, started at \d\d:\d\d, is still going$/);
    jobsRepo.setNextRun(job.id, new Date(now - 1000).toISOString());
    jobs.tick(now);
    assert.equal(jobEvents().length, 1, 'skipped again, quietly');
    assert.ok(new Date(jobsRepo.get(job.id).next_run_at) > now);
    assert.equal(ops.list({ type: 'job', includeRoutine: true }).length, 0);
});

test('a failover or rollback holding the database keeps the job due; it runs on the new primary afterwards', () => {
    const now = new Date();
    const due = new Date(now - 1000).toISOString();
    const job = addJob({}, due);
    const release = locks.tryAcquire(sales.id, 'exclusive');
    jobs.tick(now);
    assert.equal(jobsRepo.get(job.id).next_run_at, due, 'still due');
    assert.throws(() => jobs.startJob(job.id), /A failover or rollback of Sales is running/);
    release();
});

test('a failed run: the operation, an error event and, when asked for, an alert for every failed run', async () => {
    getDb().prepare('UPDATE servers SET enabled=0 WHERE id=?').run(s1.id); // fails before it connects anywhere
    const job = addJob({ alert_on_failure: true });
    for (let i = 0; i < 2; i++) {
        const { operationId, done } = jobs.startJob(job.id, { actor: 'daniel' });
        assert.ok(jobs._isRunning(job.id));
        assert.throws(() => jobs.startJob(job.id), /already running/);
        await done;
        const op = ops.get(operationId);
        assert.equal(op.status, 'failed');
        assert.equal(op.created_by, 'daniel');
        assert.deepEqual(op.params, { jobId: job.id, jobName: 'Nightly cleanup', trigger: 'manual' });
    }
    const after = jobsRepo.get(job.id);
    assert.equal(after.last_status, 'failed');
    assert.equal(after.last_error, 'sql1 is disabled in Mostly-On');
    assert.equal(sent.length, 2, 'no deduplication: one alert per failed run');
    assert.equal(sent[0].title, 'Mostly-On: job Nightly cleanup failed');
    assert.equal(sent[0].message, 'Job Nightly cleanup failed in Sales on sql1: sql1 is disabled in Mostly-On');
    assert.equal(sent[0].url, 'http://mo.test/#/jobs');
    assert.ok(jobEvents().includes('Job Nightly cleanup failed in Sales on sql1: sql1 is disabled in Mostly-On'));
    assert.equal(ops.needingAttention().length, 0, 'a failed run is not an operation that needs attention (or an op: alert)');

    jobsRepo.update(job.id, { ...jobs.validateJob(input({ alert_on_failure: false }), { id: job.id }), next_run_at: null });
    await jobs.startJob(job.id).done;
    assert.equal(sent.length, 2, 'no alert unless asked for');
});

test('a job of a database that is no longer managed cannot be started; nor can a job that is not running be stopped', () => {
    const job = addJob();
    assert.throws(() => jobs.stopJob(job.id), /is not running/);
    databases.unmanage(sales.id);
    assert.throws(() => jobs.startJob(job.id), /no longer manages Sales/);
    jobs._setRunningForTests(job.id, new Date());
    assert.throws(() => jobs.deleteJob(job.id), /Stop it first/);
});

test('a run a restart cut off ends failed at startup, with its alert', async () => {
    const job = addJob({ alert_on_failure: true });
    jobsRepo.recordStart(job.id, { ranAt: new Date().toISOString(), operationId: null });
    await jobs.start();
    jobs.stop();
    assert.equal(jobsRepo.get(job.id).last_status, 'failed');
    assert.match(jobsRepo.get(job.id).last_error, /^Mostly-On restarted during the run/);
    assert.equal(sent.length, 1);
});

test('error text: every message with its number and line; a login without a user in the database gets an explanation', () => {
    const e = (number, lineNumber, message) => Object.assign(new Error(message), { number, lineNumber });
    assert.equal(
        jobs.errorText([e(547, 3, 'The INSERT statement conflicted with the FOREIGN KEY constraint "FK_x".'), e(3621, 3, 'The statement has been terminated.')]),
        'Msg 547, line 3: The INSERT statement conflicted with the FOREIGN KEY constraint "FK_x". Msg 3621, line 3: The statement has been terminated.',
    );
    const who = { login: 'mo_service', dbName: 'Sales', serverName: 'sql2' };
    const denied = jobs.explainRunError({ sqlErrors: [e(916, 1, 'The server principal "mo_service" is not able to access the database "Sales" under the current security context.')] }, who);
    assert.match(denied, /^Mostly-On's login mo_service can't use Sales on sql2: give it a user there/);
    assert.match(denied, /same SID on every server/);
    const login = jobs.explainRunError(Object.assign(new Error('Cannot open database "Sales" requested by the login. The login failed.'), { code: 'ELOGIN' }), who);
    assert.match(login, /^Mostly-On's login mo_service can't use Sales on sql2/);
    assert.equal(jobs.explainRunError({ sqlErrors: [e(50000, 1, 'Custom')] }, who), 'Msg 50000, line 1: Custom');
    assert.equal(
        jobs.accessHelp('mo]svc', 'Sales', 'sql1'),
        "Mostly-On's login mo]svc can't use Sales on sql1, so the job can't run there. As a sysadmin, run this on sql1: USE [Sales]; CREATE USER [mo]]svc] FOR LOGIN [mo]]svc]; " +
            'Then grant it what the job needs, for example: ALTER ROLE db_datawriter ADD MEMBER [mo]]svc];',
    );
});

test('successful scheduled runs are routine: hidden by default and purged, but never a job\'s last run', () => {
    const job = addJob();
    const old = '2020-01-01T00:00:00.000Z';
    const mk = (trigger, status) => {
        const op = ops.create({ type: 'job', databaseId: sales.id, params: { jobId: job.id, trigger }, status });
        ops.save(op.id, { finished_at: old });
        return op.id;
    };
    const routine = mk('schedule', 'succeeded');
    const last = mk('schedule', 'succeeded');
    const manual = mk('manual', 'succeeded');
    const failed = mk('schedule', 'failed');
    jobsRepo.recordStart(job.id, { ranAt: old, operationId: last });
    assert.deepEqual(ops.list({ type: 'job' }).map((o) => o.id).sort(), [manual, failed].sort());
    assert.equal(ops.list({ type: 'job', includeRoutine: true }).length, 4);
    ops.purgeRoutine(new Date().toISOString());
    assert.deepEqual(ops.list({ type: 'job', includeRoutine: true }).map((o) => o.id).sort(), [last, manual, failed].sort());
    assert.ok(!ops.get(routine));
});
