// The Activity timeline (store/repos/activity.js): operations as one item each
// with their children and events inside, loose events, the three "Show"
// choices, database and server views, and paging.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb, getDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as ops from '../../src/store/repos/operations.js';
import * as activity from '../../src/store/repos/activity.js';

let s1, s2, sales, big;

beforeEach(() => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    s1 = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    s2 = servers.create(servers.validate({ name: 'sql2', host: 'sql2', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    sales = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: s1.id });
    big = databases.manage({ name: 'Big', familyGuid: null, primaryServerId: s1.id });
});

afterEach(() => closeDb());

const at = (minute, ms = 0) => new Date(Date.UTC(2026, 11, 1, 10, minute, 0, ms)).toISOString();

/** An operation that started at the given time. */
function op({ type = 'seed', databaseId = sales.id, serverId = null, parentId = null, params = {}, status = 'succeeded', createdBy = null, when }) {
    const o = ops.create({ type, databaseId, serverId, parentId, params, status, createdBy });
    getDb().prepare('UPDATE operations SET created_at=? WHERE id=?').run(when, o.id);
    return o.id;
}

/** An event at the given time (written directly: events.add logs and publishes). */
function ev({ message, level = 'info', category = 'database', databaseId = null, serverId = null, operationId = null, actor = null, when }) {
    return Number(
        getDb()
            .prepare('INSERT INTO events (ts, level, category, database_id, server_id, operation_id, actor, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(when, level, category, databaseId, serverId, operationId, actor, message).lastInsertRowid,
    );
}

const keys = (page) => page.items.map((i) => (i.type === 'operation' ? `op:${i.operation.id}` : `event:${i.event.id}`));

test('an operation is one item, with its child operations and its own events inside it', () => {
    const failover = op({ type: 'planned_failover', when: at(1), createdBy: 'alice' });
    const tail = op({ type: 'backup', params: { type: 'LOG', trigger: 'failover' }, parentId: failover, when: at(1, 500) });
    ev({ message: 'Failover of Sales started', category: 'failover', operationId: failover, actor: 'alice', when: at(1, 1) });
    ev({ message: 'Tail-log backup taken', category: 'backup', operationId: tail, actor: 'alice', when: at(1, 600) });
    ev({ message: 'Failover of Sales completed', category: 'failover', operationId: failover, actor: 'alice', when: at(2) });
    const loose = ev({ message: 'Server sql2 registered', category: 'server', serverId: s2.id, actor: 'alice', when: at(3) });

    const page = activity.list({ show: 'everything' });
    assert.deepEqual(keys(page), [`event:${loose}`, `op:${failover}`], 'newest first; the child and every event are inside the failover');
    const f = page.items[1].operation;
    assert.deepEqual(
        f.events.map((e) => e.message),
        ['Failover of Sales started', 'Failover of Sales completed'],
    );
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0].id, tail);
    assert.deepEqual(
        f.children[0].events.map((e) => e.message),
        ['Tail-log backup taken'],
    );
    assert.equal(f.ctx, undefined, 'the runner state stays out of the timeline');
    assert.equal(page.next, null);
});

test('within one millisecond: operations before events, then the newest id first', () => {
    const t = at(5);
    const e1 = ev({ message: 'a', when: t });
    const o1 = op({ when: t });
    const e2 = ev({ message: 'b', when: t });
    const o2 = op({ when: t });
    assert.deepEqual(keys(activity.list({ show: 'everything' })), [`op:${o2}`, `op:${o1}`, `event:${e2}`, `event:${e1}`]);
});

test('Important leaves out routine work; Everything shows it', () => {
    const scheduledOk = op({ type: 'backup', params: { type: 'LOG', trigger: 'schedule' }, when: at(1) });
    const scheduledFailed = op({ type: 'backup', params: { type: 'LOG', trigger: 'schedule' }, status: 'failed', when: at(2) });
    const manual = op({ type: 'backup', params: { type: 'FULL', trigger: 'manual' }, createdBy: 'alice', when: at(3) });
    const jobOk = op({ type: 'job', params: { trigger: 'schedule' }, when: at(4) });
    const jobFailed = op({ type: 'job', params: { trigger: 'schedule' }, status: 'failed', when: at(5) });
    const testRunning = op({ type: 'test_restore', params: { trigger: 'schedule' }, status: 'running', when: at(6) });
    const cleanUp = ev({ message: 'Retention removed 2 backup file(s) of Sales', category: 'retention', databaseId: sales.id, when: at(7) });
    const retentionChanged = ev({ message: 'Backup retention of Sales: FULL 14 days', category: 'retention', databaseId: sales.id, actor: 'alice', when: at(8) });
    const start = ev({ message: 'Controller starting', category: 'controller', when: at(9) });
    const cannotCheck = ev({ message: 'Cannot check 2 databases on sql2 at startup', level: 'warn', category: 'controller', serverId: s2.id, when: at(10) });
    const signIn = ev({ message: 'alice logged in', category: 'auth', actor: 'alice', when: at(11) });
    const failedSignIn = ev({ message: 'Failed login attempt', level: 'warn', category: 'auth', when: at(12) });
    const raised = ev({ message: 'Alert raised: LOG backups of Sales fail', level: 'error', category: 'alert', databaseId: sales.id, when: at(13) });
    // A purged run: its events stay, its operation is gone.
    const purged = op({ type: 'backup', params: { type: 'LOG', trigger: 'schedule' }, when: at(14) });
    const ofPurged = ev({ message: 'LOG backup of Sales taken', category: 'backup', operationId: purged, when: at(14, 1) });
    getDb().prepare('DELETE FROM operations WHERE id=?').run(purged);

    assert.deepEqual(keys(activity.list()), [`event:${raised}`, `event:${failedSignIn}`, `event:${cannotCheck}`, `event:${retentionChanged}`, `op:${jobFailed}`, `op:${manual}`]);
    assert.deepEqual(keys(activity.list({ show: 'everything' })), [
        `event:${ofPurged}`,
        `event:${raised}`,
        `event:${failedSignIn}`,
        `event:${signIn}`,
        `event:${cannotCheck}`,
        `event:${start}`,
        `event:${retentionChanged}`,
        `event:${cleanUp}`,
        `op:${testRunning}`,
        `op:${jobFailed}`,
        `op:${jobOk}`,
        `op:${manual}`,
        `op:${scheduledFailed}`,
        `op:${scheduledOk}`,
    ]);
});

test('What people did: operations a person started and what people did, sign-ins too, without repeating an operation\'s own events', () => {
    const byAlice = op({ type: 'seed', createdBy: 'alice', when: at(1) });
    ev({ message: 'Adding a secondary of Sales started', category: 'seed', operationId: byAlice, actor: 'alice', when: at(1, 1) });
    const byMostlyOn = op({ type: 'reseed', status: 'resolved', when: at(2) });
    ev({ message: 'Reinitialize of Sales failed', level: 'error', category: 'seed', operationId: byMostlyOn, when: at(3) });
    const resolvedByBob = ev({ message: 'Operation #2 marked resolved', category: 'seed', operationId: byMostlyOn, actor: 'bob', when: at(4) });
    const signIn = ev({ message: 'bob logged in', category: 'auth', actor: 'bob', when: at(5) });
    ev({ message: 'Retention removed 2 backup file(s) of Sales', category: 'retention', when: at(6) });

    const page = activity.list({ show: 'people' });
    assert.deepEqual(keys(page), [`event:${signIn}`, `event:${resolvedByBob}`, `op:${byAlice}`]);
    assert.equal(page.items[2].operation.events.length, 1, "alice's own events stay inside her operation");
});

test('a database view: a failover inside "Fail over databases" is an item of its own, and so is an event its operation does not belong to', () => {
    const all = op({ type: 'switchover_all', databaseId: null, serverId: s1.id, createdBy: 'alice', when: at(1) });
    const salesFailover = op({ type: 'planned_failover', databaseId: sales.id, parentId: all, createdBy: 'alice', when: at(1, 10) });
    const bigFailover = op({ type: 'planned_failover', databaseId: big.id, parentId: all, createdBy: 'alice', when: at(1, 20) });
    const tail = op({ type: 'backup', databaseId: sales.id, params: { type: 'LOG', trigger: 'failover' }, parentId: salesFailover, when: at(1, 30) });
    ev({ message: 'Failover of Sales completed', category: 'failover', databaseId: sales.id, operationId: salesFailover, when: at(2) });
    const skipped = ev({ message: 'Sales was skipped: it has no secondary', category: 'failover', databaseId: sales.id, operationId: all, when: at(3) });
    const otherDb = ev({ message: 'Big is fine', databaseId: big.id, when: at(4) });

    const global = activity.list({ show: 'everything' });
    assert.deepEqual(keys(global), [`event:${otherDb}`, `op:${all}`]);
    assert.deepEqual(
        global.items[1].operation.children.map((c) => c.id),
        [salesFailover, bigFailover],
    );
    assert.equal(global.items[1].operation.events.length, 1, 'the skipped note is inside "Fail over databases"');

    const salesView = activity.list({ show: 'everything', databaseId: sales.id });
    assert.deepEqual(keys(salesView), [`event:${skipped}`, `op:${salesFailover}`]);
    assert.deepEqual(
        salesView.items[1].operation.children.map((c) => c.id),
        [tail],
    );
    assert.deepEqual(
        salesView.items[1].operation.events.map((e) => e.message),
        ['Failover of Sales completed'],
    );
});

test('a server view: its events and its operations', () => {
    const backup = op({ type: 'backup', serverId: s2.id, params: { type: 'FULL', trigger: 'manual' }, createdBy: 'alice', when: at(1) });
    op({ type: 'backup', serverId: s1.id, params: { type: 'FULL', trigger: 'manual' }, createdBy: 'alice', when: at(2) });
    const down = ev({ message: 'Server sql2 is unreachable', level: 'warn', category: 'server', serverId: s2.id, when: at(3) });
    ev({ message: 'Server sql1 is unreachable', level: 'warn', category: 'server', serverId: s1.id, when: at(4) });
    assert.deepEqual(keys(activity.list({ serverId: s2.id })), [`event:${down}`, `op:${backup}`]);
});

test('paging never splits or repeats items within one millisecond, and next is null at the end', () => {
    const t = at(20);
    for (let i = 0; i < 4; i++) op({ when: t });
    for (let i = 0; i < 5; i++) ev({ message: `same ms ${i}`, when: t });
    for (let i = 0; i < 3; i++) op({ when: at(10 + i) });
    for (let i = 0; i < 3; i++) ev({ message: `earlier ${i}`, when: at(15 + i, i) });
    const whole = keys(activity.list({ show: 'everything', limit: 500 }));
    assert.equal(whole.length, 15);

    for (const limit of [1, 2, 3, 4, 7]) {
        const seen = [];
        let before = null;
        let pages = 0;
        do {
            const page = activity.list({ show: 'everything', limit, before });
            seen.push(...keys(page));
            before = page.next;
            pages++;
        } while (before && pages < 50);
        assert.deepEqual(seen, whole, `pages of ${limit}`);
    }
    assert.equal(activity.list({ show: 'everything', limit: 15 }).next, null, 'exactly one full page has no next page');
    assert.ok(activity.list({ show: 'everything', limit: 14 }).next);
});

test('a bad cursor or show is refused', () => {
    assert.equal(activity.validCursor(`${at(1)},1,5`), true);
    assert.equal(activity.validCursor('2026-12-01,1,5'), false);
    assert.equal(activity.validCursor(`${at(1)},2,5`), false);
    assert.throws(() => activity.list({ before: 'nonsense' }), /Invalid cursor/);
    assert.throws(() => activity.list({ show: 'all' }), /show must be/);
});

test('stuck operations of a database: however many newer runs there are, and never a backup', () => {
    const seed = op({ type: 'seed', status: 'interrupted', when: at(1) });
    for (let i = 0; i < 30; i++) op({ type: 'backup', params: { type: 'LOG', trigger: 'schedule' }, status: 'failed', when: at(2 + i) });
    op({ type: 'reseed', databaseId: big.id, status: 'failed', when: at(40) });
    op({ type: 'reseed', status: 'succeeded', when: at(41) });
    assert.deepEqual(
        ops.stuck(sales.id).map((o) => o.id),
        [seed],
    );
});
