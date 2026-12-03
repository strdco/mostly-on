// When a secondary counts as behind (public/views/lag.js): the threshold is
// measured on top of the database's own LOG interval, so a normal wait for
// the next log backup never turns amber or alerts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lagLimits, logIntervalMinutes, delayedGap } from '../../public/views/lag.js';

const every = (minutes) => ({ enabled: true, kind: 'interval', interval_minutes: minutes });

test('logs every 15 minutes with a 10-minute threshold: amber after 20, alert after 25', () => {
    const l = lagLimits(every(15), 10);
    assert.equal(l.warn, 20 * 60);
    assert.equal(l.alert, 25 * 60);
    // Just before the next log backup the data is about 15 minutes old: normal, no colour.
    assert.ok(15 * 60 < l.warn);
});

test('the same threshold adapts to each database', () => {
    assert.equal(lagLimits(every(5), 30).alert, 35 * 60);
    assert.equal(lagLimits(every(60), 30).alert, 90 * 60);
    assert.equal(logIntervalMinutes({ enabled: true, kind: 'daily' }), 1440);
});

test('with LOG backups switched off, only the threshold counts', () => {
    assert.equal(logIntervalMinutes({ enabled: false, kind: 'interval', interval_minutes: 5 }), 0);
    assert.equal(lagLimits(undefined, 30).alert, 30 * 60);
});

test('a secondary kept behind on purpose adds its restore delay to both limits', () => {
    const l = lagLimits(every(5), 30, 720);
    assert.equal(l.delayMinutes, 720);
    assert.equal(l.logMinutes, 5, 'the log interval itself is unchanged');
    assert.equal(l.warn, (720 + 5 + 15) * 60);
    assert.equal(l.alert, (720 + 5 + 30) * 60);
    // About 12 h 5 min behind, which is normal for it: no colour, no alert.
    assert.ok((720 + 5) * 60 < l.warn);
    assert.deepEqual(lagLimits(every(5), 30, 0), lagLimits(every(5), 30), 'no delay: as before');
});

test('a delayed secondary after a gap in log backups: held where the gap began until the next log is old enough', () => {
    // Logs every 5 minutes, 3 h delay. Nothing from 21:38 until 16:08 the next day (Mostly-On stopped).
    const limits = lagLimits(every(5), 30, 180);
    const lag = {
        lastRestored: { backup_finish: '2026-12-02T21:38:12.000Z' },
        next: { backup_finish: '2026-12-03T16:08:03.000Z', due_at: '2026-12-03T19:08:03.000Z' },
    };
    const now = Date.parse('2026-12-03T16:20:00.000Z');
    assert.deepEqual(delayedGap(lag, limits, {}, now), { since: '2026-12-02T21:38:12.000Z', takenAt: '2026-12-03T16:08:03.000Z', dueAt: '2026-12-03T19:08:03.000Z' });
    assert.equal(delayedGap(lag, limits, {}, Date.parse('2026-12-03T19:09:00.000Z')), null, 'due now: it is restored');
    assert.equal(delayedGap(lag, limits, { restores_paused_until: '2026-12-03T20:00:00.000Z' }, now), null, 'paused: says so itself');
    assert.equal(delayedGap(lag, lagLimits(every(5), 30, 0), {}, now), null, 'not delayed');
    const normal = { ...lag, next: { backup_finish: '2026-12-02T21:43:12.000Z', due_at: '2026-12-03T00:43:12.000Z' } };
    assert.equal(delayedGap(normal, limits, {}, Date.parse('2026-12-02T21:50:00.000Z')), null, 'one log interval apart: no gap');
});
