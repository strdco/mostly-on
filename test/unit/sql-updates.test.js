// Which SQL Server builds are the latest (engine/sql-updates.js): reading the
// tags and image labels on mcr.microsoft.com, and each server's chip.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb, getDb } from '../../src/store/db.js';
import { parseTag, compareBuilds, check, statusFor, reload } from '../../src/engine/sql-updates.js';
import * as builds from '../../src/store/repos/sql-builds.js';

const BASE = 'https://mcr.example';

// A small registry: tag → build, served the way mcr.microsoft.com does.
const IMAGES = {
    '2022-RTM-ubuntu-20.04': '16.0.1000.6',
    '2022-RTM-GDR1-ubuntu-20.04': '16.0.1050.5',
    '2022-CU20-ubuntu-22.04': '16.0.4205.1',
    '2022-CU27-ubuntu-22.04': '16.0.4295.3',
    '2022-CU27-GDR1-ubuntu-22.04': '16.0.4305.5',
    '2022-CU27-GDR2-ubuntu-22.04': '16.0.4315.2',
    '2022-CU28-ubuntu-20.04': '16.0.4325.4',
    '2022-CU28-ubuntu-22.04': '16.0.4325.4',
    '2019-CU32-ubuntu-20.04': '15.0.4430.1',
    '2019-CU32-GDR1-ubuntu-20.04': '15.0.4435.7',
    '2019-CU32-GDR3-ubuntu-20.04': '15.0.4440.1',
    '2019-CU32-GDR5-ubuntu-20.04': '15.0.4455.2',
    '2017-CU31-ubuntu-18.04': '14.0.3456.2',
    '2025-CU11-ubuntu-26.04-preview': '17.0.5065.9',
};
const LATEST = { '2022-latest': '2022-CU28-ubuntu-22.04', '2019-latest': '2019-CU32-GDR5-ubuntu-20.04' };
const digestOf = (tag) => `sha256:${Buffer.from(tag).toString('hex').slice(0, 40)}`;

function registry({ broken = new Set(), down = false } = {}) {
    const calls = [];
    const byDigest = new Map(Object.keys(IMAGES).map((t) => [digestOf(t), t]));
    const json = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
    const fetchFn = async (url) => {
        calls.push(url);
        if (down) throw new TypeError('fetch failed');
        const path = url.slice(BASE.length);
        if (path === '/api/v1/catalog/mssql/server/tags?reg=mar') {
            return json([
                ...Object.keys(IMAGES).map((name) => ({ name, digest: digestOf(name) })),
                ...Object.entries(LATEST).map(([name, tag]) => ({ name, digest: digestOf(tag) })),
            ]);
        }
        let m = /^\/v2\/mssql\/server\/manifests\/(.+)$/.exec(path);
        if (m) {
            const tag = byDigest.get(m[1]);
            if (!tag || broken.has(tag)) return json({}, 404);
            return json({ config: { digest: `cfg-${m[1]}` } });
        }
        m = /^\/v2\/mssql\/server\/blobs\/cfg-(.+)$/.exec(path);
        if (m) return json({ config: { Labels: { 'com.microsoft.version': IMAGES[byDigest.get(m[1])] } } });
        return json({}, 404);
    };
    return { fetchFn, calls };
}

before(() => openDb(':memory:'));
after(() => closeDb());
beforeEach(() => {
    for (const t of ['sql_builds', 'sql_build_latest', 'sql_build_check']) getDb().exec(`DELETE FROM ${t}`);
    reload();
});

test('tags: released levels of supported versions only', () => {
    assert.deepEqual(parseTag('2022-CU27-GDR2-ubuntu-22.04'), { major: 16, cu: 27, gdr: 2 });
    assert.deepEqual(parseTag('2022-RTM-CU1-ubuntu-20.04'), { major: 16, cu: 1, gdr: 0 });
    assert.deepEqual(parseTag('2022-RTM-GDR1-ubuntu-20.04'), { major: 16, cu: 0, gdr: 1 });
    assert.deepEqual(parseTag('2025-RTM-ubuntu-22.04'), { major: 17, cu: 0, gdr: 0 });
    for (const t of ['2022-latest', 'latest', '2025-CTP2.0-ubuntu-22.04', '2025-RC1-ubuntu-24.04', '2025-CU11-ubuntu-26.04-preview', '2017-CU31-ubuntu-18.04', '2022-preview-ubuntu-22.04']) {
        assert.equal(parseTag(t), null, t);
    }
});

test('builds compare part by part', () => {
    assert.ok(compareBuilds('16.0.4325.4', '16.0.4315.2') > 0);
    assert.ok(compareBuilds('16.0.999.1', '16.0.1000.6') < 0);
    assert.equal(compareBuilds('15.0.4430.1', '15.0.4430.1'), 0);
});

test('a check reads each level once, and records the latest', async () => {
    const r = registry();
    const first = await check({ base: BASE, fetchFn: r.fetchFn });
    assert.deepEqual(first, { added: 11, failed: 0, complete: true });
    assert.equal(builds.all().find((b) => b.major === 16 && b.cu === 27 && b.gdr === 2).build, '16.0.4315.2');
    assert.deepEqual(builds.latest().sort((a, b) => a.major - b.major), [
        { major: 15, cu: 32, gdr: 5 },
        { major: 16, cu: 28, gdr: 0 },
    ]);
    assert.ok(builds.succeededAt());

    r.calls.length = 0;
    assert.deepEqual(await check({ base: BASE, fetchFn: r.fetchFn }), { added: 0, failed: 0, complete: true });
    assert.equal(r.calls.length, 1, 'only the tag list');
});

test('chips: red for a newer GDR on its CU, amber for a newer CU, green for the latest', async () => {
    await check({ base: BASE, fetchFn: registry().fetchFn });
    assert.deepEqual(statusFor('16.0.4295.3'), { color: 'err', label: 'CU27', tip: 'CU27 (upgrade to CU27+GDR2 or CU28)', year: '2022' });
    assert.deepEqual(statusFor('16.0.4305.5'), { color: 'err', label: 'CU27+GDR1', tip: 'CU27+GDR1 (upgrade to CU27+GDR2 or CU28)', year: '2022' });
    assert.deepEqual(statusFor('16.0.4315.2'), { color: 'warn', label: 'CU27+GDR2', tip: 'CU27+GDR2 (upgrade to CU28)', year: '2022' });
    assert.deepEqual(statusFor('16.0.4205.1'), { color: 'warn', label: 'CU20', tip: 'CU20 (upgrade to CU28)', year: '2022' });
    assert.deepEqual(statusFor('16.0.4325.4'), { color: 'ok', label: 'CU28', tip: 'CU28 (latest)', year: '2022' });
    assert.deepEqual(statusFor('16.0.1000.6'), { color: 'warn', label: 'RTM', tip: 'RTM (upgrade to CU28)', year: '2022' });
    // The newest GDR on its CU is the latest: named once.
    assert.deepEqual(statusFor('15.0.4430.1'), { color: 'err', label: 'CU32', tip: 'CU32 (upgrade to CU32+GDR5)', year: '2019' });
    assert.deepEqual(statusFor('15.0.4455.2'), { color: 'ok', label: 'CU32+GDR5', tip: 'CU32+GDR5 (latest)', year: '2019' });
});

test('a build without an image (a GDR for Windows only) is placed on its CU', async () => {
    await check({ base: BASE, fetchFn: registry().fetchFn });
    assert.deepEqual(statusFor('15.0.4445.1'), { color: 'err', label: 'CU32+GDR', tip: 'CU32+GDR (upgrade to CU32+GDR5)', year: '2019' });
    assert.deepEqual(statusFor('16.0.4300.1'), { color: 'err', label: 'CU27+GDR', tip: 'CU27+GDR (upgrade to CU27+GDR2 or CU28)', year: '2022' });
    assert.deepEqual(statusFor('16.0.4330.1'), { color: 'ok', label: 'CU28+GDR', tip: 'CU28+GDR (latest)', year: '2022' });
});

test('no chip: GDR-only branch, unsupported or unknown versions, no data, old data', async () => {
    assert.equal(statusFor('16.0.4325.4'), null, 'nothing read yet');
    await check({ base: BASE, fetchFn: registry().fetchFn });
    assert.equal(statusFor('16.0.1050.5'), null, 'RTM+GDR1');
    assert.equal(statusFor('16.0.1220.3'), null, 'a newer GDR-only build');
    assert.equal(statusFor('14.0.3456.2'), null);
    assert.equal(statusFor('17.0.5065.9'), null, 'no latest for 2025');
    assert.equal(statusFor(null), null);
    assert.equal(statusFor('garbage'), null);
    assert.equal(statusFor('16.0.4325.4', { now: Date.now() + 8 * 86400_000 }), null, 'a week without a successful check');
});

test('without internet access a check fails and the builds read before stay', async () => {
    await check({ base: BASE, fetchFn: registry().fetchFn });
    const before = builds.succeededAt();
    await assert.rejects(check({ base: BASE, fetchFn: registry({ down: true }).fetchFn }));
    assert.equal(builds.succeededAt(), before);
    assert.equal(statusFor('16.0.4325.4').color, 'ok');
});

test('a level that cannot be read is retried; without the latest the check is incomplete', async () => {
    const r = await check({ base: BASE, fetchFn: registry({ broken: new Set(['2022-CU27-GDR1-ubuntu-22.04', '2022-CU28-ubuntu-20.04']) }).fetchFn });
    assert.deepEqual(r, { added: 9, failed: 2, complete: false });
    assert.equal(builds.succeededAt(), null);
    assert.equal(statusFor('15.0.4455.2'), null, 'not shown before a complete check');
    assert.deepEqual(await check({ base: BASE, fetchFn: registry().fetchFn }), { added: 2, failed: 0, complete: true });
});
