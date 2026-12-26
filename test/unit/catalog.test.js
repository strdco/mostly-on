import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { openDb, closeDb, getDb, migrate } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as settings from '../../src/store/repos/settings.js';
import * as databases from '../../src/store/repos/databases.js';
import * as schedules from '../../src/store/repos/schedules.js';
import * as ops from '../../src/store/repos/operations.js';
import * as backups from '../../src/store/repos/backups.js';
import { removeBlocker } from '../../src/http/routes/servers.js';
import { databaseRoutes } from '../../src/http/routes/databases.js';
import { Router } from '../../src/http/router.js';
import * as health from '../../src/engine/health.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

test('migrations create the schema and are idempotent', () => {
    openDb(':memory:');
    const tables = getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all();
    for (const t of ['servers', 'databases', 'database_replicas', 'backup_files', 'restores', 'operations', 'events', 'schedules', 'settings', 'notification_state', 'forks', 'sessions']) {
        assert.ok(tables.includes(t), `missing table ${t}`);
    }
    migrate(getDb()); // second run is a no-op
    const files = fs.readdirSync(new URL('../../src/store/migrations/', import.meta.url)).filter((f) => /^\d{3}_.+\.sql$/.test(f));
    assert.equal(getDb().prepare('SELECT COUNT(*) FROM schema_migrations').pluck().get(), files.length);
    closeDb();
});

test('server credentials are stored encrypted', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const v = servers.validate({ name: 'sql1', host: 'sql1', username: 'sa', password: 'P@ssw0rd!', sql_backup_root: '/var/opt/mssql/backup' });
    const s = servers.create(v, key);
    assert.equal(s.password, undefined);
    const raw = getDb().prepare('SELECT password_enc FROM servers WHERE id=?').pluck().get(s.id);
    assert.ok(!raw.includes('P@ssw0rd!'));
    assert.equal(servers.getWithSecret(s.id, key).password, 'P@ssw0rd!');
    closeDb();
});

test('server validation rejects bad input', () => {
    assert.throws(() => servers.validate({ name: 'bad name', host: 'h', username: 'u', password: 'p', sql_backup_root: '/b' }), /name/);
    assert.throws(() => servers.validate({ name: 'ok', host: 'h;drop', username: 'u', password: 'p', sql_backup_root: '/b' }), /host/);
    assert.throws(() => servers.validate({ name: 'ok', host: 'h', username: 'u', password: 'p', sql_backup_root: 'relative' }), /absolute/);
    assert.throws(() => servers.validate({ name: 'ok', host: 'h', username: 'u', password: 'p', sql_backup_root: '/a/../b' }), /absolute/);
    const partial = servers.validate({ port: 1500 }, { partial: true });
    assert.deepEqual(partial, { port: 1500 });
});

test('only one primary per database', () => {
    openDb(':memory:');
    const db = getDb();
    const now = new Date().toISOString();
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const b = servers.create(servers.validate({ name: 'b', host: 'b', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    db.prepare("INSERT INTO databases (id, name, created_at, updated_at) VALUES (1, 'x', ?, ?)").run(now, now);
    db.prepare("INSERT INTO database_replicas (database_id, server_id, role, updated_at) VALUES (1, ?, 'primary', ?)").run(a.id, now);
    assert.throws(() => db.prepare("INSERT INTO database_replicas (database_id, server_id, role, updated_at) VALUES (1, ?, 'primary', ?)").run(b.id, now), /UNIQUE/);
    db.prepare("INSERT INTO database_replicas (database_id, server_id, role, updated_at) VALUES (1, ?, 'secondary', ?)").run(b.id, now);
    closeDb();
});

test('a database with other copies cannot stop being managed until they are removed', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const b = servers.create(servers.validate({ name: 'b', host: 'b', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const db = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: a.id });
    databases.addSecondary({ databaseId: db.id, serverId: b.id, restoreMode: 'norecovery' });
    assert.match(databases.unmanageBlocker(db.id), /Remove its secondaries first \(b:/);
    assert.throws(() => databases.unmanage(db.id), /secondaries first/);
    getDb().prepare("UPDATE database_replicas SET role='diverged' WHERE server_id=?").run(b.id);
    assert.throws(() => databases.unmanage(db.id), /secondaries first/, 'an out-of-sync copy counts too');
    databases.removeReplica(db.id, b.id);
    assert.equal(databases.unmanageBlocker(db.id), null);
    databases.unmanage(db.id);
    assert.equal(databases.get(db.id).status, 'unmanaged');
    closeDb();
});

test("a server's copies name the secondaries a database is shipped to, so a shipping primary stands apart", () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const mk = (name) => servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const [a, b, c] = [mk('a'), mk('C'), mk('b')];
    const shipped = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: a.id });
    databases.manage({ name: 'Local', familyGuid: null, primaryServerId: a.id });
    databases.addSecondary({ databaseId: shipped.id, serverId: b.id, restoreMode: 'norecovery' });
    databases.addSecondary({ databaseId: shipped.id, serverId: c.id, restoreMode: 'norecovery' });
    const onA = Object.fromEntries(databases.replicasOnServer(a.id).map((r) => [r.database_name, r.secondary_names]));
    assert.deepEqual(onA, { Local: null, Sales: 'b, C' }, 'sorted by name, ignoring case');
    getDb().prepare("UPDATE database_replicas SET role='diverged' WHERE server_id=?").run(b.id);
    assert.equal(databases.replicasOnServer(a.id).find((r) => r.database_name === 'Sales').secondary_names, 'b', 'an out-of-sync copy is not shipped to');
    closeDb();
});

test('Remove: a server without history is deleted; one with history is hidden but kept, and comes back when registered again', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const mk = (name) => servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const typo = mk('sq1');
    assert.equal(servers.removeOrRetire(typo.id), 'deleted');
    assert.equal(servers.get(typo.id), undefined);

    const old = mk('old');
    ops.create({ type: 'backup', serverId: old.id, status: 'succeeded' }); // history refers to it
    assert.equal(servers.removeOrRetire(old.id), 'removed');
    assert.ok(servers.get(old.id).removed_at, 'the row stays, so its backup files are still found');
    assert.equal(servers.get(old.id).enabled, false);
    assert.deepEqual(servers.list().map((s) => s.name), [], 'hidden from every list');

    const back = servers.revive(old.id, servers.validate({ name: 'old', host: 'newhost', username: 'u2', password: 'p2', sql_backup_root: '/b2' }), key);
    assert.equal(back.id, old.id, 'same record, history attached');
    assert.equal(back.removed_at, null);
    assert.equal(back.enabled, true);
    assert.equal(back.host, 'newhost');
    assert.equal(servers.getWithSecret(old.id, key).password, 'p2');
    closeDb();
});

test('Remove is blocked while the server holds a copy or an unfinished operation involves it', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const b = servers.create(servers.validate({ name: 'b', host: 'b', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const db = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: a.id });
    assert.match(removeBlocker(a.id), /still holds 1 primary copy of managed databases/);
    for (const name of ['Big', 'Crm']) databases.manage({ name, familyGuid: null, primaryServerId: a.id });
    databases.addSecondary({ databaseId: db.id, serverId: b.id, restoreMode: 'norecovery' });
    assert.match(removeBlocker(a.id), /still holds 3 primary copies of/, 'counts, never a list of names');
    assert.match(removeBlocker(b.id), /still holds 1 secondary copy of/);
    databases.removeReplica(db.id, b.id);
    assert.equal(removeBlocker(b.id), null);
    const op = ops.create({ type: 'planned_failover', databaseId: db.id, serverId: a.id, params: { targetServerId: a.id, oldPrimaryServerId: b.id }, status: 'failed' });
    assert.match(removeBlocker(b.id), new RegExp(`Operation #${op.id} involving it stopped`));
    ops.save(op.id, { status: 'resolved' });
    assert.equal(removeBlocker(b.id), null);
    closeDb();
});

test('settings have defaults and validate types', () => {
    openDb(':memory:');
    assert.equal(settings.get('alerts.lag_threshold_minutes'), 30);
    settings.set('alerts.lag_threshold_minutes', 45);
    assert.equal(settings.get('alerts.lag_threshold_minutes'), 45);
    assert.throws(() => settings.set('alerts.lag_threshold_minutes', 'x'));
    assert.throws(() => settings.set('nope', 1));
    closeDb();
});

test('backups-only databases: one per server and name, next to a log-shipped database of the same name', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const mk = (name) => servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const [a, b, c] = [mk('a'), mk('b'), mk('c')];
    const seen = (serverId, name, recovery_model = 'SIMPLE') => ({ name, recoveryModel: recovery_model, state: 'ONLINE', lastLogBackupLsn: null });
    databases.syncDiscovered(a.id, [seen(a.id, 'master'), seen(a.id, 'Util')]);
    databases.syncDiscovered(b.id, [seen(b.id, 'master'), seen(b.id, 'Util'), seen(b.id, 'Sales', 'FULL')]);

    const m1 = databases.manage({ name: 'master', familyGuid: 'g1', primaryServerId: a.id, backupOnly: true, fullOnly: true });
    const m2 = databases.manage({ name: 'master', familyGuid: 'g2', primaryServerId: b.id, backupOnly: true, fullOnly: true });
    assert.notEqual(m1.id, m2.id);
    assert.equal(databases.label(m1), 'master on a');
    assert.equal(m2.backup_only_server_name, 'b');
    assert.deepEqual(getDb().prepare('SELECT backup_type FROM schedules WHERE database_id=?').pluck().all(m1.id), ['FULL'], 'master: FULL only');
    // Managing master on a removed only a's discovered row.
    assert.deepEqual(databases.discovered().map((d) => `${d.server_name}:${d.name}`), ['b:Sales', 'a:Util', 'b:Util']);

    const shipped = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: b.id });
    assert.equal(databases.label(shipped), 'Sales');
    assert.equal(databases.find('Sales').id, shipped.id);
    const util = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: c.id, backupOnly: true });
    assert.notEqual(util.id, shipped.id, 'a backups-only database may share a log-shipped name');
    assert.equal(databases.find('Sales', c.id).id, util.id);

    // Which names count as managed on each server (discovery hides them).
    assert.deepEqual([...databases.namesManagedOn(a.id)].sort(), ['Sales', 'master']);
    assert.deepEqual([...databases.namesManagedOn(c.id)].sort(), ['Sales']);

    // Managing it again reuses the row of that server.
    databases.unmanage(m1.id);
    assert.equal(databases.manage({ name: 'master', familyGuid: 'g1', primaryServerId: a.id, backupOnly: true, fullOnly: true }).id, m1.id);

    // A server that backups-only databases belong to is kept (retired), like one with history.
    assert.match(removeBlocker(a.id), /backs up 1 database only on this server.*Stop managing it first/);
    databases.unmanage(m1.id);
    assert.equal(removeBlocker(a.id), null);
    assert.equal(servers.removeOrRetire(a.id), 'removed');
    closeDb();
});

test('discovered databases say how they would be managed', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    databases.syncDiscovered(a.id, [
        { name: 'msdb', recoveryModel: 'SIMPLE', state: 'ONLINE' },
        { name: 'model', recoveryModel: 'FULL', state: 'ONLINE' },
        { name: 'Sales', recoveryModel: 'FULL', state: 'ONLINE' },
        { name: 'Stage', recoveryModel: 'BULK_LOGGED', state: 'ONLINE' },
    ]);
    const by = Object.fromEntries(databases.discovered().map((d) => [d.name, [d.manage_as, d.system, d.shippable]]));
    assert.deepEqual(by, {
        msdb: ['backup_only', true, false],
        model: ['backup_only', true, false],
        Sales: ['shipped', false, true],
        Stage: ['backup_only', false, false],
    });
    closeDb();
});

test('default schedules: DIFF is off unless switched on; a stored DIFF default from before the switch stays on', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const sched = (id) => Object.fromEntries(getDb().prepare('SELECT backup_type, enabled, next_run_at FROM schedules WHERE database_id=?').all(id).map((r) => [r.backup_type, [r.enabled, r.next_run_at !== null]]));
    const one = databases.manage({ name: 'One', familyGuid: null, primaryServerId: a.id });
    assert.deepEqual(sched(one.id), { FULL: [1, true], DIFF: [0, false], LOG: [1, true] });

    settings.set('schedule.default_diff', { kind: 'daily', at_time: '02:00' }); // stored before `enabled` existed
    const two = databases.manage({ name: 'Two', familyGuid: null, primaryServerId: a.id });
    assert.deepEqual(sched(two.id).DIFF, [1, true]);

    // Managing again takes the whole default, not just the next run.
    getDb().prepare("UPDATE schedules SET kind='interval', interval_minutes=1, at_time=NULL, follows_default=0 WHERE database_id=? AND backup_type='DIFF'").run(one.id);
    databases.unmanage(one.id);
    databases.manage({ name: 'One', familyGuid: null, primaryServerId: a.id });
    assert.deepEqual(getDb().prepare("SELECT enabled, kind, at_time, follows_default FROM schedules WHERE database_id=? AND backup_type='DIFF'").get(one.id), { enabled: 1, kind: 'daily', at_time: '02:00', follows_default: 1 });
    closeDb();
});

test('schedules follow the default until edited on the database; Use default follows it again', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const one = databases.manage({ name: 'One', familyGuid: null, primaryServerId: a.id });
    const two = databases.manage({ name: 'Two', familyGuid: null, primaryServerId: a.id });
    const gone = databases.manage({ name: 'Gone', familyGuid: null, primaryServerId: a.id });
    databases.unmanage(gone.id);
    const diff = (id) => schedules.get(id, 'DIFF');
    assert.equal(diff(one.id).follows_default, true);

    // Two gets its own DIFF schedule.
    schedules.update(two.id, 'DIFF', { enabled: 1, kind: 'interval', interval_minutes: 60, at_time: null, weekday: null });
    assert.equal(diff(two.id).follows_default, false);
    const fullBefore = schedules.get(one.id, 'FULL').next_run_at;

    // DIFF switched on by default: only the managed database that follows it changes.
    settings.set('schedule.default_diff', { kind: 'daily', at_time: '02:00', enabled: true });
    const now = new Date();
    assert.deepEqual(schedules.applyDefaults(undefined, now), { FULL: [], DIFF: [one.id], LOG: [] });
    const d1 = diff(one.id);
    assert.deepEqual([d1.enabled, d1.kind, d1.at_time, d1.follows_default, d1.next_run_at !== null], [true, 'daily', '02:00', true, true]);
    assert.equal(schedules.get(one.id, 'FULL').next_run_at, fullBefore, 'a schedule that already matches keeps its next run');
    assert.equal(diff(two.id).kind, 'interval', 'its own schedule stays');
    assert.equal(diff(gone.id).enabled, false, 'not managed: left alone');
    assert.deepEqual(schedules.applyDefaults(), { FULL: [], DIFF: [], LOG: [] }, 'nothing left to change');

    // Switched off again: no next run.
    settings.set('schedule.default_diff', { kind: 'daily', at_time: '02:00', enabled: false });
    schedules.applyDefaults(['DIFF']);
    assert.deepEqual([diff(one.id).enabled, diff(one.id).next_run_at], [false, null]);

    // FULL and LOG defaults can be switched off too; a database with its own LOG schedule keeps it.
    schedules.update(two.id, 'LOG', { enabled: 1, kind: 'interval', interval_minutes: 15, at_time: null, weekday: null });
    settings.set('schedule.default_log', { kind: 'interval', interval_minutes: 5, enabled: false });
    assert.deepEqual(schedules.applyDefaults(['LOG']), { LOG: [one.id] });
    assert.deepEqual([schedules.get(one.id, 'LOG').enabled, schedules.get(one.id, 'LOG').next_run_at], [false, null]);
    assert.equal(schedules.get(two.id, 'LOG').enabled, true);
    assert.ok(!schedules.due(new Date(Date.now() + 86_400_000)).some((r) => r.database_id === one.id && r.backup_type === 'LOG'));

    assert.deepEqual(schedules.defaultUse().DIFF, { follows: 1, own: [{ id: two.id, name: 'Two' }] });

    // Use default: Two follows the default again.
    const s = schedules.useDefault(two.id, 'DIFF');
    assert.deepEqual([s.follows_default, s.enabled, s.kind, s.interval_minutes, s.at_time, s.next_run_at], [true, false, 'daily', null, '02:00', null]);
    closeDb();
});

test('"Does not need backup": kept by server and name, through a drop and re-create; managing it removes the mark', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const mk = (name) => servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const [a, b] = [mk('a'), mk('b')];
    const seen = (name, recoveryModel = 'SIMPLE') => ({ name, recoveryModel, state: 'ONLINE', lastLogBackupLsn: null });
    const mark = (serverId, name) => databases.discovered().find((d) => d.server_id === serverId && d.name === name)?.backups_not_needed;
    databases.syncDiscovered(a.id, [seen('Stage'), seen('Archive'), seen('Sales', 'FULL')]);
    databases.syncDiscovered(b.id, [seen('Sales', 'FULL'), seen('Util')]);

    assert.equal(mark(a.id, 'Stage'), null);
    databases.setBackupsNotNeeded(a.id, 'Stage', { reason: 'recreatable', note: 'restored from PROD every night', by: 'daniel' });
    assert.deepEqual({ ...mark(a.id, 'Stage'), created_at: null }, { reason: 'recreatable', note: 'restored from PROD every night', created_at: null, created_by: 'daniel' });
    assert.equal(mark(b.id, 'Stage'), undefined, 'per server');

    // Marking again replaces it (a read-only mark that lapsed, marked again once writable).
    databases.setBackupsNotNeeded(a.id, 'Archive', { reason: 'read_only', note: '\\\\nas\\archive\\Archive.bak', by: 'daniel' });
    databases.setBackupsNotNeeded(a.id, 'Archive', { reason: 'recreatable', note: '', by: 'eva' });
    assert.deepEqual([mark(a.id, 'Archive').reason, mark(a.id, 'Archive').note, mark(a.id, 'Archive').created_by], ['recreatable', null, 'eva']);
    assert.throws(() => databases.setBackupsNotNeeded(a.id, 'Archive', { reason: 'bored' }), /CHECK/);

    // Gone from the server for a while (dropped, restoring): back with its mark.
    databases.syncDiscovered(a.id, [seen('Archive'), seen('Sales', 'FULL')]);
    assert.equal(mark(a.id, 'Stage'), undefined);
    databases.syncDiscovered(a.id, [seen('Stage'), seen('Archive'), seen('Sales', 'FULL')]);
    assert.equal(mark(a.id, 'Stage').reason, 'recreatable');

    // Managed, it needs backups: backups-only on its own server, log shipped on every server.
    databases.setBackupsNotNeeded(a.id, 'Sales', { reason: 'recreatable' });
    databases.setBackupsNotNeeded(b.id, 'Sales', { reason: 'recreatable' });
    databases.setBackupsNotNeeded(b.id, 'Util', { reason: 'recreatable' });
    const stage = databases.manage({ name: 'Stage', familyGuid: null, primaryServerId: a.id, backupOnly: true });
    databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: b.id });
    assert.equal(getDb().prepare('SELECT COUNT(*) FROM backups_not_needed WHERE name IN (?, ?)').pluck().get('Stage', 'Sales'), 0);
    databases.unmanage(stage.id);
    databases.syncDiscovered(a.id, [seen('Stage'), seen('Archive')]);
    assert.equal(mark(a.id, 'Stage'), null, 'no longer managed: starts without a mark');
    assert.equal(mark(b.id, 'Util').reason, 'recreatable', 'other databases keep theirs');

    // A removed server takes its marks along.
    ops.create({ type: 'backup', serverId: b.id, status: 'succeeded' }); // history: removed, not deleted
    assert.equal(servers.removeOrRetire(b.id), 'removed');
    assert.equal(getDb().prepare('SELECT COUNT(*) FROM backups_not_needed WHERE server_id=?').pluck().get(b.id), 0);
    const c = mk('c'); // no history: deleted, and its marks with it
    databases.syncDiscovered(c.id, [seen('Tmp')]);
    databases.setBackupsNotNeeded(c.id, 'Tmp', { reason: 'recreatable' });
    assert.equal(servers.removeOrRetire(c.id), 'deleted');
    assert.equal(getDb().prepare('SELECT COUNT(*) FROM backups_not_needed WHERE server_id=?').pluck().get(c.id), 0);
    closeDb();
});

test('POST /api/discovered/backups-not-needed: why comes from the database being read-only now; audited', async () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    databases.syncDiscovered(a.id, [
        { name: 'Archive', recoveryModel: 'SIMPLE', state: 'ONLINE' },
        { name: 'Stage', recoveryModel: 'SIMPLE', state: 'ONLINE' },
    ]);
    const router = new Router();
    databaseRoutes(router);
    const call = (body) => router.match('POST', '/api/discovered/backups-not-needed').route.handler({ body, query: {}, params: {}, session: { username: 'daniel' } });
    const mark = (name) => databases.discovered().find((d) => d.name === name).backups_not_needed;

    // No health check yet: it cannot tell whether it is read-only.
    await assert.rejects(call({ server_id: a.id, name: 'Stage' }), (e) => e.status === 409);
    health._setForTests(a.id, {
        ok: true,
        databases: [
            { name: 'Archive', state: 'ONLINE', isReadOnly: true },
            { name: 'Stage', state: 'ONLINE', isReadOnly: false },
        ],
    });
    assert.deepEqual(await call({ server_id: a.id, name: 'Archive', note: '  \\\\nas\\archive  ' }), { ok: true, reason: 'read_only' });
    assert.deepEqual(await call({ server_id: a.id, name: 'Stage' }), { ok: true, reason: 'recreatable' });
    assert.deepEqual([mark('Archive').reason, mark('Archive').note, mark('Archive').created_by], ['read_only', '\\\\nas\\archive', 'daniel']);
    assert.equal(mark('Stage').note, null);
    const ev = getDb().prepare("SELECT actor, message FROM events WHERE category='discovery' AND message LIKE '%not needing backups%' ORDER BY id").all();
    assert.deepEqual(ev.map((e) => e.actor), ['daniel', 'daniel']);
    assert.match(ev[0].message, /Archive on a .*read-only/);

    await assert.rejects(call({ server_id: a.id, name: 'Nope' }), (e) => e.status === 404);
    await assert.rejects(call({ server_id: a.id }), (e) => e.status === 400);
    await assert.rejects(call({ server_id: a.id, name: 'Stage', note: 'x'.repeat(501) }), (e) => e.status === 400);
    health.forget(a.id);
    closeDb();
});

test('latestByType: the newest backup of each type of that database, without going through its backups once per backup', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const one = databases.manage({ name: 'One', familyGuid: null, primaryServerId: a.id });
    const two = databases.manage({ name: 'Two', familyGuid: null, primaryServerId: a.id });
    const ins = getDb().prepare("INSERT INTO backup_files (database_id, server_id, type, rel_path, created_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')");
    for (const [db, type, file] of [[one, 'FULL', '1f1'], [one, 'LOG', '1l1'], [two, 'FULL', '2f1'], [one, 'LOG', '1l2'], [two, 'LOG', '2l1'], [one, 'FULL', '1f2'], [two, 'DIFF', '2d1']]) ins.run(db.id, a.id, type, file);

    const conn = getDb();
    const prepare = conn.prepare.bind(conn);
    let sql;
    conn.prepare = (s) => prepare((sql = s));
    //SUT
    const latest = (db) => Object.fromEntries(Object.entries(backups.latestByType(db.id)).map(([type, b]) => [type, b.rel_path]));
    assert.deepEqual(latest(one), { FULL: '1f2', LOG: '1l2' });
    assert.deepEqual(latest(two), { FULL: '2f1', DIFF: '2d1', LOG: '2l1' });
    // Correlated, it took seconds with weeks of log backups.
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(one.id).map((r) => r.detail).join('; ');
    assert.doesNotMatch(plan, /CORRELATED/);
    closeDb();
});

test('GET /api/databases?brief=1: the same databases as the full list, with only what is needed to list them', async () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const mk = (name) => servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const [a, b] = [mk('a'), mk('b')];
    const sales = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: a.id });
    databases.addSecondary({ databaseId: sales.id, serverId: b.id, restoreMode: 'norecovery' });
    const master = databases.manage({ name: 'master', familyGuid: null, primaryServerId: a.id, backupOnly: true, fullOnly: true });
    const router = new Router();
    databaseRoutes(router);
    const list = (query) => router.match('GET', '/api/databases').route.handler({ query, params: {} });

    //SUT
    const brief = await list({ brief: '1' });

    const primary = { server_id: a.id, server_name: 'a' };
    assert.deepEqual(brief, [
        { id: sales.id, name: 'Sales', label: 'Sales', description: null, system: false, primary, has_secondaries: true },
        { id: master.id, name: 'master', label: 'master on a', description: null, system: true, primary, has_secondaries: false },
    ]);
    const full = await list({});
    assert.deepEqual(full.map((d) => [d.id, d.label, d.system]), brief.map((d) => [d.id, d.label, d.system]));
    closeDb();
});

test('PUT /api/databases/:id/description: one trimmed line, shown wherever the database is listed; audited', async () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const db = databases.manage({ name: 'md_01', familyGuid: null, primaryServerId: a.id });
    const router = new Router();
    databaseRoutes(router);
    const put = (description, id = db.id) =>
        router.match('PUT', `/api/databases/${id}/description`).route.handler({ body: { description }, query: {}, params: { id: String(id) }, session: { username: 'daniel' } });
    const list = (query) => router.match('GET', '/api/databases').route.handler({ query, params: {} });
    const audit = () => getDb().prepare("SELECT actor, message FROM events WHERE message LIKE 'Description of%' ORDER BY id").all();

    //SUT
    assert.equal((await put('  Contoso,\n production ')).description, 'Contoso, production');

    assert.equal((await list({ brief: '1' }))[0].description, 'Contoso, production');
    assert.equal((await list({}))[0].description, 'Contoso, production');
    assert.equal(databases.replicasOnServer(a.id)[0].database_description, 'Contoso, production');
    await put('Contoso, production'); // unchanged: not another line in the audit trail
    assert.deepEqual(audit(), [{ actor: 'daniel', message: 'Description of md_01 set to "Contoso, production"' }]);

    await put('x'.repeat(200));
    await assert.rejects(put('x'.repeat(201)), (e) => e.status === 400);
    await assert.rejects(put(42), (e) => e.status === 400);
    await assert.rejects(put('x', 99), (e) => e.status === 404);
    assert.equal((await put(' ')).description, null);
    assert.equal(audit().at(-1).message, 'Description of md_01 removed');
    closeDb();
});

test('a description survives Stop managing, but not a drop: the name may be another database by then', () => {
    openDb(':memory:');
    const key = crypto.randomBytes(32);
    const a = servers.create(servers.validate({ name: 'a', host: 'a', username: 'u', password: 'p', sql_backup_root: '/b' }), key);
    const manage = () => databases.manage({ name: 'md_01', familyGuid: null, primaryServerId: a.id });
    const db = manage();
    databases.setDescription(db.id, 'Contoso');
    databases.unmanage(db.id);
    assert.equal(manage().description, 'Contoso');
    databases.unmanage(db.id, { stoppedBy: 'dropped' });
    assert.equal(manage().description, null);
    closeDb();
});
