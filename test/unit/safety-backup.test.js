// The safety backup before Reinitialize (engine/ops/seed.js): it waits while SQL
// Server recovers the old copy, and stops rather than go on without the backup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForRecovery, safetyBackupBlocker } from '../../src/engine/ops/seed.js';

/** A readState that answers the given states in turn (the last one from then on), counting its calls. */
function states(...list) {
    const read = async () => {
        read.calls++;
        const s = list[Math.min(read.calls - 1, list.length - 1)];
        return s === null ? null : { state: s, restoring: s === 'RESTORING' };
    };
    read.calls = 0;
    return read;
}

test('a database SQL Server is still recovering (a restart, or a reopen after AUTO_CLOSE) is waited for', async () => {
    let waits = 0;
    const read = states('RECOVERING', 'RECOVERING', 'ONLINE');
    const live = await waitForRecovery(read, { pollMs: 1, onWait: () => waits++ });
    assert.equal(live.state, 'ONLINE');
    assert.equal(read.calls, 3);
    assert.equal(waits, 1, 'said once that it waits');
});

test('no wait for a database that is not recovering, nor for one that is gone', async () => {
    for (const s of ['ONLINE', 'OFFLINE', 'RESTORING', 'SUSPECT', null]) {
        let waits = 0;
        const read = states(s);
        const live = await waitForRecovery(read, { pollMs: 1, onWait: () => waits++ });
        assert.equal(live?.state ?? null, s);
        assert.equal(read.calls, 1);
        assert.equal(waits, 0);
    }
});

test('the wait ends: a database still recovering after it is reported as such', async () => {
    const live = await waitForRecovery(states('RECOVERING'), { waitMs: 20, pollMs: 5 });
    assert.equal(live.state, 'RECOVERING');
});

test('the backup is taken of an ONLINE or OFFLINE copy; any other state stops Reinitialize instead of skipping it', () => {
    assert.equal(safetyBackupBlocker({ state: 'ONLINE' }, 'Sales', 'sql1'), null);
    assert.equal(safetyBackupBlocker({ state: 'OFFLINE' }, 'Sales', 'sql1'), null, 'brought online for the backup');
    assert.equal(safetyBackupBlocker({ state: 'SUSPECT' }, 'Sales', 'sql1'), 'Sales is SUSPECT on sql1, so the safety backup cannot be taken');
    assert.equal(safetyBackupBlocker({ state: 'RECOVERY_PENDING' }, 'Sales', 'sql1'), 'Sales is RECOVERY_PENDING on sql1, so the safety backup cannot be taken');
    assert.match(safetyBackupBlocker({ state: 'RECOVERING' }, 'Sales', 'sql1'), /^Sales is RECOVERING on sql1 after 5 minutes of waiting for SQL Server to recover it, so the safety backup cannot be taken$/);
});
