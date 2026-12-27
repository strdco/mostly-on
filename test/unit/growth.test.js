// When a database or a volume runs out of room (engine/growth.js), and how that shows.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb, getDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as samples from '../../src/store/repos/size-samples.js';
import * as health from '../../src/engine/health.js';
import { annotate, growthRate, forget, prune } from '../../src/engine/growth.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { collectConditions } from '../../src/notify/alerts.js';
import { expressSizeLimit } from '../../src/sqlversion.js';
import { dbHealth } from '../../public/views/overview.js';

const GB = 1024 ** 3;
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-27T12:00:00Z');
const EXPRESS = 4;
let made = [];

beforeEach(() => {
    openDb(':memory:');
    setEngineConfig({ publicUrl: 'http://mo.test', backupRoot: '/backup' });
});
afterEach(() => {
    for (const s of made) health.forget(s.id);
    made = [];
    closeDb();
});

function server(name, { edition = EXPRESS, version = '16.0.4100.1' } = {}) {
    const s = servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/b' }), crypto.randomBytes(32));
    getDb().prepare('UPDATE servers SET engine_edition=?, product_version=? WHERE id=?').run(edition, version, s.id);
    made.push(s);
    return s;
}
/** A health check's result, annotated. gb: the data files of Sales. */
function check(s, gb, { major = 16, edition = EXPRESS, volumes = null, prev = null, now = NOW, name = 'Sales', state = 'ONLINE', fresh = true } = {}) {
    const result = { ok: true, info: { engineEdition: edition, majorVersion: major }, databases: [{ name, databaseId: 5, state, isInStandby: false, dataBytes: gb * GB, logBytes: 900 * GB }], volumes };
    annotate(s, result, prev, { fresh, now });
    return result;
}
/** Records a size a day for `days` days before NOW: size(daysAgo) in GB. */
function history(s, kind, name, days, size) {
    for (let ago = days; ago >= 1; ago--) samples.add(s.id, kind, new Date(NOW - ago * DAY).toISOString(), [{ name, bytes: size(ago) * GB }]);
}
const points = (sizes) => sizes.map((bytes, i) => ({ at: NOW + i * DAY, bytes }));

test('Express limits: 10 GB, and 50 GB from SQL Server 2025; none for other editions', () => {
    assert.equal(expressSizeLimit(4, 15), 10 * GB);
    assert.equal(expressSizeLimit(4, 16), 10 * GB);
    assert.equal(expressSizeLimit(4, 17), 50 * GB);
    assert.equal(expressSizeLimit(3, 17), null);
    assert.equal(expressSizeLimit(4, null), null);
});

test('growth rate: steady growth counts, a single jump does not, and shrinking is no growth', () => {
    assert.equal(growthRate(points([0, 10, 20, 30, 40, 50, 60, 70, 80]), 7), 10);
    for (const at of [1, 3, 4, 5, 8]) assert.equal(growthRate(points(Array.from({ length: 9 }, (_, i) => (i >= at ? 500 : 0))), 7), 0, `jump on day ${at}`);
    assert.equal(growthRate(points([80, 70, 60, 50, 40, 30, 20, 10, 0]), 7), 0);
});

test('growth rate: unknown while the history is short, or has a hole in the middle', () => {
    assert.equal(growthRate(points([0, 10, 20]), 7), null);
    assert.equal(growthRate([{ at: NOW, bytes: 0 }, { at: NOW + 9 * DAY, bytes: 90 }], 7), null);
});

test('a database that reaches the limit within 14 days is flagged; one that takes longer is not', () => {
    const s = server('sql1');
    history(s, 'database', 'Sales', 20, (ago) => 9 - ago * 0.1);
    const soon = check(s, 9).databases[0].sizeLimit;
    assert.equal(soon.limit, 10 * GB);
    assert.equal(Math.round(soon.days), 10);

    const s2 = server('sql2');
    history(s2, 'database', 'Sales', 20, (ago) => 8 - ago * 0.1);
    assert.equal(check(s2, 8).databases[0].sizeLimit, undefined, '20 days to go');
    const s3 = server('sql3', { version: '17.0.1000.7' });
    history(s3, 'database', 'Sales', 20, (ago) => 9 - ago * 0.1);
    assert.equal(check(s3, 9, { major: 17 }).databases[0].sizeLimit, undefined, '50 GB on 2025');
});

test('close to the limit counts without growth: a full database cannot grow', () => {
    const s = server('sql1');
    assert.deepEqual(check(s, 9.6).databases[0].sizeLimit, { limit: 10 * GB, major: 16, secondary: null, bytes: 9.6 * GB, days: null });
    assert.equal(check(s, 9.4).databases[0].sizeLimit, undefined);
});

test('once flagged, a forecast is withdrawn only when it has moved well away', () => {
    const s = server('sql1');
    history(s, 'database', 'Sales', 20, (ago) => 8.5 - ago * 0.1); // 15 days to go
    assert.equal(check(s, 8.5).databases[0].sizeLimit, undefined);
    const prev = { databases: [{ name: 'Sales', sizeLimit: { days: 13.9 } }], volumes: null };
    assert.equal(Math.round(check(s, 8.5, { prev }).databases[0].sizeLimit.days), 15);
});

test('no limit on Standard Edition, unless a secondary is Express; the copy on the secondary itself is not counted', () => {
    const s1 = server('sql1', { edition: 2 });
    const s2 = server('sql2');
    const db = databases.manage({ name: 'Sales', familyGuid: 'f', primaryServerId: s1.id });
    assert.equal(check(s1, 9.8, { edition: 2 }).databases[0].sizeLimit, undefined);
    databases.addSecondary({ databaseId: db.id, serverId: s2.id, restoreMode: 'norecovery' });
    assert.equal(check(s1, 9.8, { edition: 2 }).databases[0].sizeLimit.secondary, 'sql2');
    assert.equal(check(s2, 9.8, { state: 'RESTORING' }).databases[0].sizeLimit, undefined);
});

test('a volume full within 7 days is flagged, by what is used, so a bigger disk is no shrinking', () => {
    const s = server('sql1');
    const at = (free, total = 1000) => [{ mount: 'D:\\', total: total * GB, free: free * GB, databases: ['Sales'] }];
    history(s, 'volume', 'D:\\', 12, (ago) => 700 - ago * 50);
    assert.equal(Math.round(check(s, 1, { volumes: at(300) }).volumes[0].daysLeft), 6);
    forget(s.id);
    assert.equal(check(s, 1, { volumes: at(1300, 2000) }).volumes[0].daysLeft, undefined, '26 days to go on the bigger disk');
});

test('sizes are recorded daily and volumes every 6 hours, and old ones deleted', () => {
    const s = server('sql1');
    const volumes = [{ mount: '/data', total: 100 * GB, free: 50 * GB, databases: ['Sales'] }];
    for (let h = 0; h < 48; h++) check(s, 1, { volumes, now: NOW + h * 3_600_000 });
    const count = (kind) => samples.since(s.id, kind, '2000').length;
    assert.deepEqual([count('database'), count('volume')], [2, 8]);
    assert.equal(prune(NOW + 20 * DAY), 8, 'volumes look back 14 days, databases 28');
    assert.deepEqual([count('database'), count('volume')], [2, 0]);
});

test('alerts: a warning with a reminder a day, for the database and for the volume', () => {
    const s = server('sql1');
    const db = databases.manage({ name: 'Sales', familyGuid: 'f', primaryServerId: s.id });
    health._setForTests(s.id, {
        ok: true,
        databases: [{ name: 'Sales', state: 'ONLINE', sizeLimit: { limit: 10 * GB, major: 16, secondary: null, bytes: 9.2 * GB, days: 5.2 } }],
        volumes: [{ mount: '/data', total: 100 * GB, free: 30 * GB, databases: ['Sales'], daysLeft: 3.1 }],
    });
    const c = collectConditions();
    const size = c.get(`size:${s.id}:Sales`);
    assert.deepEqual([size.kind, size.severity, size.databaseId, size.reminderMs], ['size_limit', 'warn', db.id, DAY]);
    assert.equal(
        size.message,
        'Sales on sql1 has 9.2 GB of data files, and its SQL Server Express allows 10 GB. Log files do not count. At the rate it grows, it gets there in about 5 days. ' +
            'At the limit, its files cannot grow, and once they are full, changes that need room fail. Remove data it no longer needs, or move it to SQL Server 2025 Express (50 GB) or another edition.',
    );
    const disk = c.get(`disk:${s.id}:/data`);
    assert.deepEqual([disk.severity, disk.reminderMs], ['warn', DAY]);
    assert.match(disk.message, /30 GB free of 100 GB \(30%\)\. At the rate it grows, it is full in about 3 days\./);
});

test('Overview: the chip says "size limit" or "disk space" when that is the only problem', () => {
    const d = { id: 7, name: 'Sales', recovery_model: 'FULL', primary: { server_id: 1, server_name: 'sql1', reachable: true, live: { state: 'ONLINE' } }, replicas: [{ role: 'primary', server_id: 1, server_name: 'sql1' }], schedules: [], latest: {}, busy: [] };
    const sizeLimit = { limit: 10 * GB, major: 16, secondary: null, bytes: 9.2 * GB, days: 5.2 };
    const on = (over, volumes = []) => [{ id: 1, health: { databases: [{ name: 'Sales', ...over }], volumes } }];
    const filling = [{ mount: '/data', total: 100 * GB, free: 30 * GB, databases: ['Sales'], daysLeft: 3.1 }];
    const alert = { database_id: 7, kind: 'size_limit', severity: 'warn' };

    const size = dbHealth(d, [alert], 15, on({ sizeLimit }));
    assert.deepEqual([size.kind, size.label, size.reasons], ['warn', 'size limit', ['9.2 GB of data files, 10 GB limit in about 5 days']]);
    const disk = dbHealth(d, [], 15, on({}, filling));
    assert.deepEqual([disk.kind, disk.label, disk.reasons], ['warn', 'disk space', ['on sql1, /data has 30 GB free (30%), full in about 3 days']]);
    assert.equal(dbHealth(d, [], 15, on({ sizeLimit }, filling)).label, 'warning', 'both');
    assert.equal(dbHealth(d, [], 15, on({})).label, 'healthy');
});
