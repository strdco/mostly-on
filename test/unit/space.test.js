// When free disk space counts as low (public/views/space.js): amber below the
// larger of 10 GB and 10%, red below the larger of 2 GB and 5%, but on a small
// volume never above half (amber) and a quarter (red) of it free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spaceLimits, spaceLevel, spaceText, spaceShort, dbSize } from '../../public/views/space.js';

const GB = 1024 ** 3;
const limits = (totalGb) => {
    const l = spaceLimits(totalGb * GB);
    return { warn: l.warn / GB, err: l.err / GB };
};

test('a large volume: the percentages', () => {
    assert.deepEqual(limits(500), { warn: 50, err: 25 });
    assert.deepEqual(limits(2000), { warn: 200, err: 100 });
});

test('a mid-sized volume: the GB floors', () => {
    assert.deepEqual(limits(50), { warn: 10, err: 2.5 });
    assert.deepEqual(limits(30), { warn: 10, err: 2 });
});

test('a small volume: at most half and a quarter, so it is not amber forever', () => {
    assert.deepEqual(limits(4), { warn: 2, err: 1 });
    assert.deepEqual(limits(15), { warn: 7.5, err: 2 });
});

test('levels, at the limits', () => {
    const v = (freeGb) => spaceLevel({ total: 100 * GB, free: freeGb * GB });
    assert.equal(v(50), 'ok');
    assert.equal(v(10), 'ok', 'exactly at the amber limit is still fine');
    assert.equal(v(9.99), 'warn');
    assert.equal(v(5), 'warn');
    assert.equal(v(4.99), 'err');
    assert.equal(v(0), 'err');
});

test('unknown space has no level', () => {
    assert.equal(spaceLevel(null), null);
    assert.equal(spaceLevel({ total: null, free: null }), null);
    assert.equal(spaceLevel({ total: 100 * GB, free: null }), null);
});

test('in words', () => {
    assert.equal(spaceText({ total: 100 * GB, free: 8.2 * GB }), '8.2 GB free of 100 GB (8%)');
    assert.equal(spaceShort({ total: 1000 * GB, free: 3 * GB }), '3.0 GB free (0.3%)');
});

test('database sizes: whole MB, then GB with one decimal, then TB with two', () => {
    const MB = 1024 ** 2;
    const TB = 1024 ** 4;
    assert.equal(dbSize(8 * MB), '8 MB');
    assert.equal(dbSize(812.4 * MB), '812 MB');
    assert.equal(dbSize(1499 * MB), '1499 MB');
    assert.equal(dbSize(1500 * MB), '1.5 GB');
    assert.equal(dbSize(34.56 * GB), '34.6 GB');
    assert.equal(dbSize(1199.9 * GB), '1199.9 GB');
    assert.equal(dbSize(1200 * GB), '1.17 TB');
    assert.equal(dbSize(2.5 * TB), '2.50 TB');
});

test('database sizes: tiny and unknown', () => {
    assert.equal(dbSize(0), '0 MB');
    assert.equal(dbSize(504 * 1024), '< 1 MB');
    assert.equal(dbSize(null), '');
    assert.equal(dbSize(undefined), '');
});
