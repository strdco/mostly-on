// Moving a database to another server (engine/ops/move.js): what is refused up
// front, waiting for the switch, and cancelling. The move itself, against real
// SQL Servers, is in test/integration.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as activity from '../../src/store/repos/activity.js';
import * as ops from '../../src/store/repos/operations.js';
import { reconcileOnStartup } from '../../src/engine/reconcile.js';
import { resolveOperation } from '../../src/engine/ops/index.js';
import { MOVE, volumeOf, roomFor, movePreflight, startMove, moveStatus, answerMove, rearm, wasWaiting } from '../../src/engine/ops/move.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('silent');
const GB = 1024 ** 3;
let s1;
let s2;
let db;
const tick = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
    openDb(':memory:');
    const mk = (name) => servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/b' }), crypto.randomBytes(32));
    [s1, s2] = ['sql1', 'sql2'].map(mk);
    db = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: s1.id });
});
afterEach(() => closeDb());

/** A move whose copy is done (sql2 was a secondary already), at its wait step. */
function waitingMove(params = {}, status = 'running') {
    databases.addSecondary({ databaseId: db.id, serverId: s2.id, restoreMode: 'norecovery' });
    databases.updateReplica(db.id, s2.id, { chain_state: 'ok' });
    const names = ['copy', 'catch_up', 'wait', 'last_log', 'switch', 'old_copy'];
    const op = ops.create({
        type: MOVE, databaseId: db.id, serverId: s2.id, status,
        params: { fromServerId: s1.id, fromServerName: 'sql1', toServerId: s2.id, toServerName: 'sql2', source: 'new_full', switchWhen: 'ask', switchAt: null, oldCopy: 'drop', ...params },
        steps: names.map((name, i) => ({ name, label: name, status: i < 2 ? 'done' : i === 2 ? 'running' : 'pending' })),
    });
    return ops.save(op.id, { current_step: 'wait' });
}

test('the volume a folder is on: the longest mount point, on Windows and Linux', () => {
    const v = (...mounts) => mounts.map((mount) => ({ mount }));
    assert.equal(volumeOf(v('C:\\', 'D:\\', 'D:\\Data\\'), 'd:\\data\\sql').mount, 'D:\\Data\\');
    assert.equal(volumeOf(v('/var/opt/mssql/data', '/var'), '/var/opt/mssql/data/').mount, '/var/opt/mssql/data');
    assert.equal(volumeOf(v('/var/opt/mssql/data'), '/var/opt/mssql/data2'), null);
    assert.equal(volumeOf(null, 'D:\\Data'), null);
});

test('room: data and log on one volume add up; too little is a problem, a tight fit a warning', () => {
    const base = { dataPath: 'D:\\Data', logPath: 'D:\\Log', serverName: 'sql2' };
    const vol = (free) => [{ mount: 'D:\\', total: 1000 * GB, free: free * GB }];
    assert.match(roomFor({ ...base, dataBytes: 60 * GB, logBytes: 50 * GB, volumes: vol(100) }).problem, /not enough room on sql2: the files need 110 GB, and D:\\ has 100 GB free/);
    const tight = roomFor({ ...base, dataBytes: 60 * GB, logBytes: 10 * GB, volumes: vol(100) });
    assert.equal(tight.problem, null);
    assert.match(tight.warnings[0], /only 30 GB free/);
    assert.deepEqual(roomFor({ ...base, dataBytes: 60 * GB, logBytes: 10 * GB, volumes: vol(900) }), { problem: null, warnings: [] });
    assert.deepEqual(roomFor({ ...base, dataBytes: 60 * GB, logBytes: 10 * GB, volumes: null }), { problem: null, warnings: [] }, 'unknown');
});

test('refused: a time in the past or too far away, and a second move of the same database', async () => {
    const start = (o) => startMove(db.id, { serverId: s2.id, ...o });
    await assert.rejects(start({ switchWhen: 'at', switchAt: new Date(Date.now() - 1000).toISOString() }), /has passed/);
    await assert.rejects(start({ switchWhen: 'at', switchAt: new Date(Date.now() + 15 * 86_400_000).toISOString() }), /within 14 days/);
    await assert.rejects(start({ switchWhen: 'at' }), /Choose when/);
    await assert.rejects(start({ oldCopy: 'burn' }), /old_copy/);
    waitingMove();
    await assert.rejects(movePreflight(db.id, s2.id), /already being moved to sql2/);
});

test('a waiting move survives a restart, and can be cancelled; the secondary it found stays', async () => {
    const op = waitingMove();
    assert.ok(wasWaiting(op));
    await reconcileOnStartup();
    assert.equal(ops.get(op.id).status, 'running', 'not interrupted');
    assert.throws(() => answerMove(db.id, 'switch'), /not waiting right now/);
    rearm();
    await tick();
    assert.equal(moveStatus(db.id).waiting, true);

    answerMove(db.id, 'cancel', { actor: 'alice' });
    await tick();
    const done = ops.get(op.id);
    assert.equal(done.status, 'resolved');
    assert.match(done.steps[2].detail, /sql2 stays a secondary/);
    assert.deepEqual(done.steps.slice(3).map((s) => s.status), ['skipped', 'skipped', 'skipped'], 'nothing was switched or dropped');
    assert.equal(databases.primaryOf(db.id).server_name, 'sql1');
    assert.equal(databases.replica(db.id, s2.id).role, 'secondary');
    assert.equal(moveStatus(db.id), null);
    const shown = activity.list({ show: 'everything', limit: 50 }).items.find((i) => i.operation?.id === op.id).operation;
    assert.deepEqual([shown.cancelled, shown.ctx], [true, undefined], 'the timeline can call it cancelled');
});

test('a move whose time passed while Mostly-On was down stops, and does not switch over late', async () => {
    const op = waitingMove({ switchWhen: 'at', switchAt: new Date(Date.now() - 3_600_000).toISOString() });
    rearm();
    await tick();
    const stopped = ops.get(op.id);
    assert.equal(stopped.status, 'failed');
    assert.match(stopped.error, /does not switch over later by itself/);
    assert.equal(stopped.ctx.go, true, 'resuming it switches over');
    assert.equal(databases.primaryOf(db.id).server_name, 'sql1');
});

test('the set time ends the waiting; a database that moved elsewhere meanwhile is left alone', async () => {
    const op = waitingMove({ switchWhen: 'at', switchAt: new Date(Date.now() + 60).toISOString() });
    const s3 = servers.create(servers.validate({ name: 'sql3', host: 'sql3', username: 'u', password: 'p', sql_backup_root: '/b' }), crypto.randomBytes(32));
    databases.addSecondary({ databaseId: db.id, serverId: s3.id, restoreMode: 'norecovery' });
    databases.swapPrimary(db.id, { newPrimaryId: s3.id, oldPrimaryId: s1.id, oldPrimaryRole: 'secondary' });
    rearm();
    for (let i = 0; i < 100 && ops.get(op.id).status === 'running'; i++) await tick();
    const stopped = ops.get(op.id);
    assert.equal(stopped.status, 'failed');
    assert.match(stopped.error, /no longer on sql1: its primary is sql3/);
    assert.ok(databases.replica(db.id, s1.id), 'the old copy is not dropped');
});

test('marking a stopped move resolved also settles the operation that stopped it', () => {
    const op = waitingMove({}, 'failed');
    const child = ops.create({ type: 'planned_failover', databaseId: db.id, serverId: s2.id, parentId: op.id, status: 'failed' });
    resolveOperation(op.id);
    assert.equal(ops.get(child.id).status, 'resolved');
});
