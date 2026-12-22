import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextRun, validateSchedule } from '../../src/engine/schedule-math.js';

// These tests use local time; run with any TZ.
const at = (y, mo, d, h, mi, s = 0) => new Date(y, mo - 1, d, h, mi, s);

test('interval schedules align to a fixed grid', () => {
    const s = { kind: 'interval', interval_minutes: 5 };
    const from = new Date(Date.UTC(2026, 10, 20, 10, 3, 17));
    assert.equal(nextRun(s, from).toISOString(), '2026-11-20T10:05:00.000Z');
    assert.equal(nextRun(s, new Date(Date.UTC(2026, 10, 20, 10, 5, 0))).toISOString(), '2026-11-20T10:10:00.000Z');
});

test('daily schedules run later today or tomorrow', () => {
    const s = { kind: 'daily', at_time: '01:30' };
    assert.deepEqual(nextRun(s, at(2026, 11, 20, 0, 10)), at(2026, 11, 20, 1, 30));
    assert.deepEqual(nextRun(s, at(2026, 11, 20, 1, 30)), at(2026, 11, 21, 1, 30));
    assert.deepEqual(nextRun(s, at(2026, 11, 20, 23, 0)), at(2026, 11, 21, 1, 30));
});

test('weekly schedules pick the next matching weekday', () => {
    const s = { kind: 'weekly', weekday: 0, at_time: '01:00' }; // Sunday
    // 2026-11-20 is a Friday
    assert.deepEqual(nextRun(s, at(2026, 11, 20, 12, 0)), at(2026, 11, 22, 1, 0));
    assert.deepEqual(nextRun(s, at(2026, 11, 22, 0, 59)), at(2026, 11, 22, 1, 0));
    assert.deepEqual(nextRun(s, at(2026, 11, 22, 1, 0)), at(2026, 11, 29, 1, 0));
});

test('schedule validation', () => {
    assert.deepEqual(validateSchedule({ kind: 'interval', interval_minutes: 15 }), { enabled: 1, kind: 'interval', interval_minutes: 15, at_time: null, weekday: null });
    assert.throws(() => validateSchedule({ kind: 'interval', interval_minutes: 0 }));
    assert.throws(() => validateSchedule({ kind: 'daily', at_time: '25:00' }));
    assert.throws(() => validateSchedule({ kind: 'weekly', at_time: '01:00', weekday: 7 }));
    assert.throws(() => validateSchedule({ kind: 'cron' }));
});

test('a scheduled backup that does not apply right now moves on quietly; a failure retries within a minute', async () => {
    const { afterStartError } = await import('../../src/engine/scheduler.js');
    const s = { kind: 'interval', interval_minutes: 15 };
    const now = new Date(Date.UTC(2026, 10, 20, 10, 1, 0));
    const skip = afterStartError(s, Object.assign(new Error('x'), { notApplicable: true, skipStatus: 'skipped: SIMPLE recovery' }), now);
    assert.deepEqual(skip, { failed: false, status: 'skipped: SIMPLE recovery', nextRunAt: new Date(Date.UTC(2026, 10, 20, 10, 15, 0)) });
    const fail = afterStartError(s, new Error('Primary sql1 is unreachable'), now);
    assert.equal(fail.failed, true);
    assert.equal(fail.status, 'failed: Primary sql1 is unreachable');
    assert.equal(fail.nextRunAt.toISOString(), '2026-11-20T10:02:00.000Z');
});

test('default schedules as stored: every default can be off', async () => {
    const { defaultScheduleValue } = await import('../../src/http/routes/misc.js');
    const daily = { kind: 'daily', at_time: '01:30' };
    assert.deepEqual(defaultScheduleValue('schedule.default_diff', { ...daily, enabled: false }, {}), { kind: 'daily', interval_minutes: null, at_time: '01:30', weekday: null, enabled: false });
    assert.equal(defaultScheduleValue('schedule.default_diff', daily, { enabled: false }).enabled, false, 'left out: stays as it was');
    assert.equal(defaultScheduleValue('schedule.default_diff', daily, { kind: 'daily' }).enabled, true, 'stored before the switch existed: on');
    assert.equal(defaultScheduleValue('schedule.default_log', { kind: 'interval', interval_minutes: 5, enabled: false }, {}).enabled, false);
    assert.equal(defaultScheduleValue('schedule.default_full', { kind: 'weekly', weekday: 0, at_time: '01:00', enabled: false }, {}).enabled, false);
    assert.equal(defaultScheduleValue('schedule.default_test', { ...daily, enabled: false }, {}).enabled, false);
    assert.equal(defaultScheduleValue('schedule.default_full', { kind: 'weekly', weekday: 0, at_time: '01:00' }, undefined).enabled, true, 'nothing stored yet: on');
    assert.throws(() => defaultScheduleValue('schedule.default_full', null, {}), /must be a schedule/);
});

test('every N days: counted from the start date, at the same local time across a DST change', () => {
    const s = { kind: 'days', every_days: 3, at_time: '02:00', start_date: '2027-03-20' };
    // Before the start date: the start date itself.
    assert.deepEqual(nextRun(s, at(2027, 3, 1, 12, 0)), at(2027, 3, 20, 2, 0));
    // Then every third day. The cycle crosses the DST change of 28 March 2027 (Europe) without
    // moving: still every third calendar day, at 02:00 local time.
    assert.deepEqual(nextRun(s, at(2027, 3, 20, 2, 0)), at(2027, 3, 23, 2, 0));
    assert.deepEqual(nextRun(s, at(2027, 3, 23, 2, 0)), at(2027, 3, 26, 2, 0));
    assert.deepEqual(nextRun(s, at(2027, 3, 26, 2, 0)), at(2027, 3, 29, 2, 0));
    assert.deepEqual(nextRun(s, at(2027, 3, 29, 2, 0)), at(2027, 4, 1, 2, 0));
    // A start date in the past: the cycle simply goes on from it.
    const past = { ...s, start_date: '2026-11-20' };
    assert.deepEqual(nextRun(past, at(2026, 12, 1, 10, 0)), at(2026, 12, 2, 2, 0));
    assert.deepEqual(nextRun(past, at(2026, 12, 2, 1, 59)), at(2026, 12, 2, 2, 0));
});

test('schedule validation: only the kinds asked for; every N days needs a count and a real start date', () => {
    const tests = { kinds: ['daily', 'weekly', 'days'] };
    assert.throws(() => validateSchedule({ kind: 'interval', interval_minutes: 5 }, tests), /kind must be daily, weekly or days/);
    assert.throws(() => validateSchedule({ kind: 'days', at_time: '02:00', every_days: 3, start_date: '2026-12-02' }), /kind must be interval, daily or weekly/, 'backups and jobs: no "days"');
    assert.deepEqual(validateSchedule({ kind: 'days', at_time: '02:00', every_days: 3, start_date: '2026-12-02' }, tests), {
        enabled: 1,
        kind: 'days',
        at_time: '02:00',
        interval_minutes: null,
        weekday: null,
        every_days: 3,
        start_date: '2026-12-02',
    });
    assert.throws(() => validateSchedule({ kind: 'days', at_time: '02:00', every_days: 1, start_date: '2026-12-02' }, tests), /every_days must be 2-365/);
    assert.throws(() => validateSchedule({ kind: 'days', at_time: '02:00', every_days: 3, start_date: '2026-02-30' }, tests), /start_date/);
    assert.throws(() => validateSchedule({ kind: 'days', at_time: '02:00', every_days: 3 }, tests), /start_date/);
    assert.equal('every_days' in validateSchedule({ kind: 'daily', at_time: '02:00' }, tests), false);
});
