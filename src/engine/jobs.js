// Jobs: a T-SQL batch that runs on the primary of a managed database, on a
// schedule or by hand. For servers without SQL Server Agent.
//
// - Each run gets a connection of its own (sql/pool.js openJobConnection):
//   never one that backups and restores use, and it does not count toward a
//   server's parallel limit. It runs as Mostly-On's login, with whatever
//   permissions the DBA gave that login in the database.
// - A run always goes to the database's current primary. Failovers and
//   restores do not wait for jobs: they end a job's session like any other,
//   and the run fails. A scheduled run that comes due during a failover or
//   rollback waits for it, then runs on the new primary.
// - Never two runs of one job at a time: a run that comes due while the
//   previous one is still going is skipped. Like SQL Server Agent, missed runs
//   are not made up: a run more than LATE_MS late (Mostly-On was not running,
//   or the database was held that long) is skipped too.
// - Each run is an operation (type 'job'), so it shows in Operations; who did
//   what, failures and skips are events. alert_on_failure: a Pushover alert
//   for every failed run.
import * as jobsRepo from '../store/repos/jobs.js';
import * as databases from '../store/repos/databases.js';
import * as serversRepo from '../store/repos/servers.js';
import * as opsRepo from '../store/repos/operations.js';
import * as events from '../store/repos/events.js';
import * as health from './health.js';
import * as notifier from '../notify/notifier.js';
import { createOperation, runOperation } from './operations.js';
import { nextRun, validateSchedule } from './schedule-math.js';
import { holders } from './locks.js';
import { pendingDrop } from './auto-manage.js';
import { isBackupOnly, dbLabel } from './backup-rules.js';
import { engineConfig } from './context.js';
import { query, T, openJobConnection, runJobBatch, openTransactions, sqlErrorText } from '../sql/pool.js';
import { publish } from '../bus.js';
import { log } from '../log.js';

const TICK_MS = 5000;
export const LATE_MS = 5 * 60_000;
const STOP_GRACE_MS = 30_000;
const OUTPUT_LINES = 50;
export const MAX_SQL_LENGTH = 500_000;
const SCHEDULE_KEYS = ['kind', 'enabled', 'interval_minutes', 'at_time', 'weekday'];

// A line that is only GO (optionally a count, or a comment): the batch separator of SSMS and sqlcmd.
const GO_LINE = /^[ \t]*GO(?:[ \t]+\d+)?[ \t]*(?:--[^\r\n]*)?\r?$/im;

const running = new Map(); // jobId -> { opId, since: Date, request, pool, stoppedBy, skipNoted }
let startedAt = Date.now();
let timer = null;

const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });
const quoteName = (name) => `[${String(name).replace(/]/g, ']]')}]`;
const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** "Sales on sql1", or "master on sql1" for a backups-only database. */
function placeOf(db, serverName) {
    if (isBackupOnly(db) || !serverName) return dbLabel(db);
    return `${db.name} on ${serverName}`;
}

const heldExclusively = (databaseId) => holders(databaseId).includes('exclusive');

/** Validates a job from the API. `id`: the job being edited. Returns the columns to save (without next_run_at). */
export function validateJob(input, { id = null } = {}) {
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    if (!name) throw fail(400, 'Give the job a name.');
    if (name.length > 128) throw fail(400, 'A job name can be at most 128 characters.');
    const other = jobsRepo.findByName(name);
    if (other && other.id !== id) throw fail(409, `There is already a job called ${other.name}.`);

    const databaseId = Number(input.database_id);
    const db = Number.isInteger(databaseId) ? databases.get(databaseId) : null;
    if (!db) throw fail(400, 'Choose the database the job runs in.');
    const keeps = id != null && jobsRepo.get(id)?.database_id === db.id; // an existing job may keep a database that is no longer managed
    if (db.status !== 'managed' && !keeps) throw fail(400, `Mostly-On does not manage ${dbLabel(db)}. Choose a managed database.`);

    const sqlText = typeof input.sql_text === 'string' ? input.sql_text : '';
    if (!sqlText.trim()) throw fail(400, 'Enter the T-SQL the job runs.');
    if (sqlText.length > MAX_SQL_LENGTH) throw fail(400, `The T-SQL can be at most ${MAX_SQL_LENGTH.toLocaleString('en-US')} characters. Put longer code in a stored procedure and call that.`);
    if (GO_LINE.test(sqlText)) {
        throw fail(400, "A job is one batch. GO isn't T-SQL: SSMS and sqlcmd use it to split a script into batches. Remove it, or make one job per batch.");
    }

    const enabled = input.enabled === undefined ? 1 : input.enabled ? 1 : 0;
    const schedule = input.kind === 'none' ? { enabled, kind: 'none', interval_minutes: null, at_time: null, weekday: null } : validateSchedule({ ...input, enabled });
    return { name, database_id: db.id, sql_text: sqlText, alert_on_failure: !!input.alert_on_failure, ...schedule };
}

/** When a job with these columns runs next; `existing` keeps its next run if the schedule did not change. */
export function nextRunFor(v, existing = null, now = new Date()) {
    if (v.kind === 'none' || !v.enabled) return null;
    const norm = (k, x) => (k === 'enabled' ? Number(!!x) : (x ?? null));
    const same = existing && SCHEDULE_KEYS.every((k) => norm(k, existing[k]) === norm(k, v[k]));
    if (same && existing.next_run_at) return existing.next_run_at;
    return nextRun(v, now).toISOString();
}

/** What to run on `serverName` so Mostly-On's login can use the database. */
export function accessHelp(login, dbName, serverName) {
    return (
        `Mostly-On's login ${login} can't use ${dbName} on ${serverName}, so the job can't run there. ` +
        `As a sysadmin, run this on ${serverName}: USE ${quoteName(dbName)}; CREATE USER ${quoteName(login)} FOR LOGIN ${quoteName(login)}; ` +
        `Then grant it what the job needs, for example: ALTER ROLE db_datawriter ADD MEMBER ${quoteName(login)};`
    );
}

/**
 * Refuses (400, with what to run) if Mostly-On's login cannot use the job's
 * database on its current primary. Says nothing when it cannot tell (the
 * primary is unreachable, or the database is not online there).
 */
export async function checkAccess(v) {
    const db = databases.get(v.database_id);
    const primary = db && databases.primaryOf(db.id);
    const server = primary && serversRepo.get(primary.server_id);
    if (!server?.enabled || !health.getHealth(server.id)?.ok) return;
    let row;
    try {
        row = (await query(server.id, 'SELECT HAS_DBACCESS(@db) AS has_access, SUSER_SNAME() AS login_name;', { db: T.sysname(db.name) })).recordset[0];
    } catch (err) {
        log.debug('Could not check the access of a job', { server: server.name, err });
        return;
    }
    if (row?.has_access === 0) throw fail(400, accessHelp(row.login_name, db.name, server.name));
}

/** Errors SQL Server raised in a run, as one line: "Msg 547, line 3: … Msg 3621, line 3: …". */
export function errorText(errors) {
    return errors
        .map((e) => (e.number ? `Msg ${e.number}${e.lineNumber ? `, line ${e.lineNumber}` : ''}: ${e.message}` : e.message))
        .join(' ')
        .slice(0, 2000);
}

// 916: the login has no user in the database; 4060: cannot open the database at login.
const ACCESS_NUMBERS = new Set([916, 4060]);
function isAccessError(err) {
    const n = err?.number ?? err?.originalError?.info?.number ?? err?.originalError?.number;
    return ACCESS_NUMBERS.has(n) || /Cannot open database .* requested by the login|is not able to access the database/i.test(err?.message ?? '');
}

function noAccessText({ login, dbName, serverName }, detail) {
    return (
        `Mostly-On's login ${login} can't use ${dbName} on ${serverName}: give it a user there with the permissions the job needs. ` +
        `If the job worked before a failover, the database user does not match the login on this server: a SQL login needs the same SID on every server. (${detail})`
    );
}

/** A plain explanation when the login cannot use the database; else the error text. */
export function explainRunError(err, who) {
    const text = err.sqlErrors ? errorText(err.sqlErrors) : sqlErrorText(err);
    return [err, ...(err.sqlErrors ?? [])].some(isAccessError) ? noAccessText(who, text) : text;
}

/**
 * Why a job could not connect to its database. SQL Server tells a client only
 * "Login failed" when the login may not use the database, so this asks the
 * server (on Mostly-On's usual connection) whether the database is there, is
 * online, and can be used by the login.
 */
async function whyNoConnection(err, server, db, who) {
    const text = explainRunError(err, who);
    if (text !== sqlErrorText(err)) return text;
    let row;
    try {
        row = (await query(server.id, 'SELECT d.state_desc AS state, HAS_DBACCESS(d.name) AS has_access FROM sys.databases AS d WHERE d.name=@db;', { db: T.sysname(db.name) })).recordset[0];
    } catch {
        return `${server.name} is unreachable: ${text}`;
    }
    if (!row) return `${db.name} was not found on ${server.name}`;
    if (row.state !== 'ONLINE') return `${db.name} is ${row.state} on ${server.name}`;
    if (row.has_access === 0) return noAccessText(who, text);
    return text;
}

/** Jobs for the API, with where each runs now and whether a run is going. sql_text only with withSql. */
export function describe(job, { withSql = false } = {}) {
    const db = databases.get(job.database_id);
    const primary = db ? databases.primaryOf(db.id) : null;
    const run = running.get(job.id);
    const { sql_text: sqlText, ...rest } = job;
    return {
        ...rest,
        ...(withSql ? { sql_text: sqlText } : {}),
        database_label: db ? dbLabel(db) : `database ${job.database_id}`,
        database_managed: db?.status === 'managed',
        server_name: primary?.server_name ?? null,
        place: db ? placeOf(db, primary?.server_name) : `database ${job.database_id}`, // "Sales on sql1"
        running: run ? { since: run.since.toISOString(), operation_id: run.opId, stopping: !!run.stoppedBy } : null,
    };
}

export function listJobs() {
    return jobsRepo.list().map((j) => describe(j));
}

function mustGet(id) {
    const job = jobsRepo.get(id);
    if (!job) throw fail(404, 'Job not found');
    return job;
}

function changed(jobId) {
    publish('job.updated', { jobId });
}

/** Adds (id null) or changes a job. Throws 400/409 with a plain message. */
export async function saveJob(input, { id = null, actor = null } = {}) {
    const existing = id != null ? mustGet(id) : null;
    const v = validateJob(input, { id });
    if (!existing || existing.database_id !== v.database_id || existing.sql_text !== v.sql_text) await checkAccess(v);
    const row = { ...v, next_run_at: nextRunFor(v, existing) };
    let job;
    try {
        job = existing ? jobsRepo.update(id, row) : jobsRepo.create(row, { createdBy: actor });
    } catch (err) {
        if (/UNIQUE/.test(err.message)) throw fail(409, `There is already a job called ${v.name}.`);
        throw err;
    }
    const db = databases.get(job.database_id);
    const renamed = existing && existing.name !== job.name ? ` (was ${existing.name})` : '';
    events.add('info', 'job', existing ? `Job ${job.name}${renamed} changed` : `Job ${job.name} added, in ${dbLabel(db)}`, { databaseId: db.id, actor, data: { jobId: job.id } });
    changed(job.id);
    return describe(job, { withSql: true });
}

export function deleteJob(id, { actor = null } = {}) {
    const job = mustGet(id);
    if (running.has(id)) throw fail(409, `Job ${job.name} is running. Stop it first.`);
    jobsRepo.remove(id);
    events.add('info', 'job', `Job ${job.name} deleted`, { databaseId: job.database_id, actor, data: { jobId: id } });
    changed(id);
}

/** Starts a run by hand. Returns { operationId, done } (done settles when the run has ended). */
export function startJob(id, { actor = null } = {}) {
    const job = mustGet(id);
    if (running.has(id)) throw fail(409, `Job ${job.name} is already running.`);
    const db = databases.get(job.database_id);
    if (db?.status !== 'managed') throw fail(409, `Mostly-On no longer manages ${db ? dbLabel(db) : 'its database'}, so job ${job.name} can't run. Edit the job to choose another database.`);
    if (heldExclusively(db.id)) throw fail(409, `A failover or rollback of ${db.name} is running. Start the job when it's done.`);
    events.add('info', 'job', `Job ${job.name} started by hand`, { databaseId: db.id, actor, data: { jobId: id } });
    const done = runJob(job, { trigger: 'manual', actor });
    return { operationId: running.get(id)?.opId ?? null, done };
}

/** Stops a running job: cancels its batch, and closes its connection if that has not ended it within STOP_GRACE_MS. */
export function stopJob(id, { actor = null } = {}) {
    const job = mustGet(id);
    const entry = running.get(id);
    if (!entry) throw fail(409, `Job ${job.name} is not running.`);
    if (!entry.stoppedBy) {
        entry.stoppedBy = actor || 'a user';
        events.add('info', 'job', `Stopping job ${job.name}`, { databaseId: job.database_id, operationId: entry.opId, actor, data: { jobId: id } });
    }
    try {
        entry.request?.cancel();
    } catch (err) {
        log.debug('Could not cancel a job', { job: job.name, err });
    }
    setTimeout(() => {
        if (running.get(id) === entry) entry.pool?.close().catch(() => {});
    }, STOP_GRACE_MS).unref?.();
    changed(id);
}

/** The run itself (the operation's one step). Returns the messages the batch printed. */
async function execute(job, db, server, entry, ctx) {
    if (db.status !== 'managed') throw new Error(`Mostly-On no longer manages ${dbLabel(db)}`);
    if (!server) throw new Error(`${db.name} has no primary`);
    if (!server.enabled) throw new Error(`${server.name} is disabled in Mostly-On`);
    // No checks against the last health check: right after a failover it may still show the new
    // primary RESTORING. Connecting tells: SQL Server says why if the database cannot be used.

    const who = { login: server.username, dbName: db.name, serverName: server.name };
    const stopped = () => Object.assign(new Error(`Stopped by ${entry.stoppedBy}`), { stopped: true });
    ctx.progress(`Connecting to ${server.name}`);
    let pool;
    try {
        pool = await openJobConnection(server.id, db.name);
    } catch (err) {
        if (entry.stoppedBy) throw stopped();
        throw new Error(await whyNoConnection(err, server, db, who));
    }
    entry.pool = pool;
    // The last OUTPUT_LINES messages (PRINT, RAISERROR below 11), shown at most once a second while it runs.
    const output = [];
    let shownAt = 0;
    const show = () => output.length && ctx.progress(output.join('\n'));
    try {
        if (entry.stoppedBy) throw stopped();
        ctx.progress('Running');
        const onInfo = (m) => {
            output.push(String(m.message).slice(0, 500));
            if (output.length > OUTPUT_LINES) output.shift();
            if (Date.now() - shownAt >= 1000) {
                shownAt = Date.now();
                show();
            }
        };
        const errors = await runJobBatch(pool, job.sql_text, { onInfo, onRequest: (req) => (entry.request = req) });
        entry.request = null;
        show();
        if (entry.stoppedBy) throw stopped();
        if (errors.length) throw new Error(explainRunError({ sqlErrors: errors }, who));
        const open = await openTransactions(pool).catch(() => 0);
        if (open > 0) {
            throw new Error(
                `The batch left ${open === 1 ? 'a transaction' : `${open} transactions`} open (BEGIN TRANSACTION without COMMIT). ` +
                    'SQL Server rolled back its work when Mostly-On closed the connection.',
            );
        }
        return output.length ? output.join('\n') : 'Done';
    } finally {
        entry.pool = null;
        entry.request = null;
        await pool.close().catch(() => {});
    }
}

/**
 * One run of a job. Never throws for a failed run (it is recorded); the
 * caller must have checked that the job is not running already.
 */
export async function runJob(job, { trigger, actor = null }) {
    const entry = { opId: null, since: new Date(), request: null, pool: null, stoppedBy: null, skipNoted: false };
    running.set(job.id, entry);
    let place = 'its database';
    try {
        const db = databases.get(job.database_id);
        const primary = databases.primaryOf(job.database_id);
        const server = primary ? serversRepo.get(primary.server_id) : null;
        place = placeOf(db, server?.name);
        const stepDefs = [{ name: 'run', label: server ? `Run on ${server.name}` : 'Run', run: (ctx) => execute(job, db, server, entry, ctx) }];
        const op = createOperation({
            type: 'job',
            databaseId: db.id,
            serverId: server?.id ?? null,
            params: { jobId: job.id, jobName: job.name, trigger },
            stepDefs,
            createdBy: actor,
        });
        entry.opId = op.id;
        jobsRepo.recordStart(job.id, { ranAt: entry.since.toISOString(), operationId: op.id });
        changed(job.id);

        const final = await runOperation(op.id, stepDefs, { quiet: true });
        if (final.status === 'succeeded') {
            jobsRepo.recordFinish(job.id, { status: 'ok' });
        } else if (entry.stoppedBy) {
            const error = `Stopped by ${entry.stoppedBy}`;
            const steps = final.steps.map((s) => (s.status === 'failed' ? { ...s, status: 'stopped', error } : s));
            const saved = opsRepo.save(op.id, { status: 'stopped', error, steps });
            publish('operation.updated', { id: op.id, type: 'job', status: 'stopped', databaseId: db.id, steps: saved.steps });
            jobsRepo.recordFinish(job.id, { status: 'stopped', error });
            events.add('info', 'job', `Job ${job.name} stopped`, { databaseId: db.id, serverId: server?.id, operationId: op.id, data: { jobId: job.id } });
        } else {
            const error = final.steps[0]?.error || final.error || 'Unknown error';
            await recordFailure(job, { error, place, databaseId: db.id, serverId: server?.id, operationId: op.id });
        }
    } catch (err) {
        log.error('Job run failed unexpectedly', { job: job.name, err });
        try {
            await recordFailure(job, { error: err.message, place, databaseId: job.database_id, serverId: null, operationId: entry.opId });
        } catch (err2) {
            log.error('Could not record a failed job run', { job: job.name, err: err2 });
        }
    } finally {
        running.delete(job.id);
        changed(job.id);
    }
}

async function recordFailure(job, { error, place, databaseId, serverId, operationId }) {
    jobsRepo.recordFinish(job.id, { status: 'failed', error });
    events.add('error', 'job', `Job ${job.name} failed in ${place}: ${error}`, { databaseId, serverId, operationId, data: { jobId: job.id } });
    const current = jobsRepo.get(job.id) ?? job; // it may have been edited while it ran
    if (current.alert_on_failure) await sendAlert(current, `Job ${current.name} failed in ${place}: ${error}`);
}

/** One Pushover alert per failed run (no deduplication: the user asked for every one). */
async function sendAlert(job, message) {
    let base = '';
    try {
        base = engineConfig().publicUrl ?? '';
    } catch {
        /* tests: no configuration */
    }
    try {
        await notifier.sendAll({ title: `Mostly-On: job ${job.name} failed`, message: message.slice(0, 1000), priority: 0, url: `${base}/#/jobs`, urlTitle: 'Open Jobs' });
    } catch (err) {
        events.add('warn', 'job', `Could not send the alert for job ${job.name}: ${err.message}`, { databaseId: job.database_id, data: { jobId: job.id } });
    }
}

function skip(job, now, why) {
    jobsRepo.setNextRun(job.id, nextRun(job, now).toISOString());
    events.add('info', 'job', `Skipped the ${hhmm(new Date(job.next_run_at))} run of job ${job.name}: ${why}`, { databaseId: job.database_id, data: { jobId: job.id } });
    changed(job.id);
}

/** Starts the jobs that are due (every TICK_MS). */
export function tick(now = new Date()) {
    for (const job of jobsRepo.due(now)) {
        if (!job.next_run_at) {
            jobsRepo.setNextRun(job.id, nextRun(job, now).toISOString());
            continue;
        }
        const dueAt = new Date(job.next_run_at).getTime();
        if (now.getTime() - dueAt > LATE_MS) {
            skip(job, now, dueAt < startedAt ? "Mostly-On wasn't running then" : `it could not start within ${LATE_MS / 60_000} minutes of its time`);
            continue;
        }
        const run = running.get(job.id);
        if (run) {
            if (run.skipNoted) {
                jobsRepo.setNextRun(job.id, nextRun(job, now).toISOString());
                changed(job.id);
            } else {
                run.skipNoted = true;
                skip(job, now, `the previous run, started at ${hhmm(run.since)}, is still going`);
            }
            continue;
        }
        if (heldExclusively(job.database_id)) continue; // a failover or rollback: run on the new primary when it is done
        if (pendingDrop(job.database_id)) {
            jobsRepo.setNextRun(job.id, nextRun(job, now).toISOString()); // gone from its server: quietly not run
            continue;
        }
        jobsRepo.setNextRun(job.id, nextRun(job, now).toISOString());
        runJob(job, { trigger: 'schedule' });
    }
}

/**
 * At startup: runs a restart cut off end 'failed' (an event, and the job's
 * alert), then the tick starts. Runs that were due while Mostly-On was down
 * are skipped by tick() (due before startedAt).
 */
export async function start() {
    startedAt = Date.now();
    for (const job of jobsRepo.failInterruptedRuns('Mostly-On restarted during the run. SQL Server rolled back anything it had not committed.')) {
        const db = databases.get(job.database_id);
        await recordFailure(job, { error: job.last_error, place: db ? dbLabel(db) : job.name, databaseId: job.database_id, serverId: null, operationId: job.last_operation_id });
    }
    if (timer) return;
    timer = setInterval(() => {
        try {
            tick();
        } catch (err) {
            log.error('Job tick failed', { err });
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
    running.clear();
    startedAt = started;
}

/** Tests only: whether a job is running (in memory). */
export function _isRunning(id) {
    return running.has(id);
}

/** Tests only: pretend a run of the job is going (since: Date), or not (null). */
export function _setRunningForTests(id, since) {
    if (since) running.set(id, { opId: null, since, request: null, pool: null, stoppedBy: null, skipNoted: false });
    else running.delete(id);
}
