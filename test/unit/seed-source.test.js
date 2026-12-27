// Which backup a new copy starts from (engine/seed-source.js): existing ones, a new DIFF, or a new FULL.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb, getDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as backups from '../../src/store/repos/backups.js';
import * as restores from '../../src/store/repos/restores.js';
import * as ops from '../../src/store/repos/operations.js';
import { filesInUse } from '../../src/engine/retention.js';
import { chooseSource, publicPlan } from '../../src/engine/seed-source.js';

const GB = 1e9;
const T0 = Date.parse('2026-12-20T01:00:00Z');
const iso = (s) => new Date(T0 + s * 1000).toISOString();

/** A FULL that took `took` seconds, an optional DIFF (after half of the logs), and n logs of `logSize`. */
function chain({ size = 100 * GB, took = 600, n = 0, logSize = 1e6, diff = null }) {
    const files = [{ id: 1, type: 'FULL', file_status: 'present', first_lsn: '100', last_lsn: '110', backup_set_uuid: 'F', size_bytes: size, backup_start: iso(0), backup_finish: iso(took) }];
    for (let i = 0; i < n; i++) files.push({ id: 10 + i, type: 'LOG', file_status: 'present', first_lsn: String(100 + i * 10), last_lsn: String(110 + i * 10), size_bytes: logSize, backup_start: iso(took + i * 300), backup_finish: iso(took + i * 300 + 1) });
    if (diff !== null) {
        const lsn = String(110 + Math.floor(n / 2) * 10);
        files.push({ id: 2, type: 'DIFF', file_status: 'present', first_lsn: lsn, last_lsn: lsn, differential_base_guid: 'F', size_bytes: diff, backup_start: iso(took + 1), backup_finish: iso(took + 2) });
    }
    return files;
}
const pick = (o, secondsPerLog = 0.3) => chooseSource({ files: chain(o), secondsPerLog });

test('a few log backups since the last FULL: no new backup', () => {
    const p = pick({ n: 39, logSize: 30e6 });
    assert.equal(p.source, 'latest');
    assert.equal(p.logs.length, 38, 'the log backup that ends inside the FULL is not needed');
    assert.deepEqual(publicPlan(p).full, { backup_finish: iso(600), size_bytes: 100 * GB });
});

test('it is the number of log backups too, not only their size', () => {
    // 2000 tiny ones: 2 GB would take 24 s at the speed of the FULL, but each file has a cost of its own.
    assert.equal(pick({ n: 2000 }, 0.1).source, 'latest', '200 s of files on a fast server');
    const slow = pick({ n: 2000 }, 0.5);
    assert.deepEqual([slow.source, slow.reason], ['new_diff', 'many_logs']);
});

test('large log backups: a byte of log costs more than a byte of FULL', () => {
    assert.equal(pick({ n: 11, logSize: 4 * GB }).source, 'latest');
    assert.equal(pick({ n: 11, logSize: 6 * GB }).source, 'new_diff', '60 GB of log against 100 GB of FULL');
});

test('a DIFF that already grew past half of the FULL: a new FULL', () => {
    const p = pick({ n: 4000, diff: 60 * GB });
    assert.deepEqual([p.source, p.reason], ['new_full', 'large_diff']);
    assert.equal(pick({ n: 4000, diff: 10 * GB }).source, 'new_diff');
    assert.equal(pick({ n: 20, diff: 10 * GB }).source, 'latest', 'a recent DIFF is used');
});

test('a small database: half a minute of restoring is no reason for a new backup', () => {
    assert.equal(pick({ size: 1e7, took: 0, n: 50, logSize: 1e5 }).source, 'latest');
    assert.equal(pick({ size: 1e7, took: 0, n: 1000, logSize: 1e5 }).source, 'new_diff');
});

test('no FULL, a gap, or a missing file: a new FULL, and why', () => {
    assert.deepEqual([chooseSource({ files: [] }).source, chooseSource({ files: [] }).reason], ['new_full', 'no_full']);
    const gap = chain({ n: 10 }).filter((f) => f.id !== 15);
    assert.deepEqual([chooseSource({ files: gap }).source, chooseSource({ files: gap }).reason], ['new_full', 'unusable']);
    const missing = chain({ n: 10 }).map((f) => (f.id === 15 ? { ...f, file_status: 'missing' } : f));
    assert.match(chooseSource({ files: missing }).problem, /missing from disk/);
});

// --- against a catalog ----------------------------------------------------------
let s1;
let db;
beforeEach(() => {
    openDb(':memory:');
    s1 = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/b' }), crypto.randomBytes(32));
    db = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: s1.id });
});
afterEach(() => closeDb());
const NULLS = Object.fromEntries(['checkpoint_lsn', 'database_backup_lsn', 'differential_base_lsn', 'differential_base_guid', 'family_guid', 'recovery_fork_guid', 'first_recovery_fork_guid', 'fork_point_lsn', 'operation_id'].map((k) => [k, null]));
const add = (type, first, last, extra = {}) =>
    backups.insert({ ...NULLS, has_checksum: 1, is_tail: 0, is_copy_only: 0, database_id: db.id, server_id: s1.id, type, rel_path: `Sales/${type}/${last}`, first_lsn: first, last_lsn: last, backup_set_uuid: `${type}${last}`, backup_start: iso(0), backup_finish: iso(1), size_bytes: 1000, ...extra });

test('the time per log backup is measured on the server, or on the others while it has restored too few', () => {
    assert.equal(restores.secondsPerLog(s1.id), null);
    const s2 = servers.create(servers.validate({ name: 'sql2', host: 'sql2', username: 'u', password: 'p', sql_backup_root: '/b' }), crypto.randomBytes(32));
    const f = add('LOG', '10', '20');
    for (let i = 0; i < 12; i++) {
        const id = restores.start({ backupFileId: f.id, databaseId: db.id, serverId: s2.id });
        restores.finish(id, 'success');
        getDb().prepare('UPDATE restores SET started_at=?, finished_at=? WHERE id=?').run(iso(0), new Date(T0 + 250).toISOString(), id);
    }
    for (const s of [s1, s2]) assert.ok(Math.abs(restores.secondsPerLog(s.id) - 0.25) < 0.001, s.name);
});

test('retention keeps the log backups a copy under way still needs, also when a newer FULL has arrived', () => {
    const full = add('FULL', '10', '20');
    const before = add('LOG', '5', '15');
    const after = add('LOG', '15', '30');
    add('FULL', '40', '50');
    const op = ops.create({ type: 'seed', databaseId: db.id, serverId: s1.id, status: 'running', ctx: { fullFileId: full.id, diffFileId: null } });
    assert.deepEqual([filesInUse().has(after.id), filesInUse().has(before.id)], [true, false]);
    ops.save(op.id, { status: 'succeeded' });
    assert.equal(filesInUse().has(after.id), false);
});
