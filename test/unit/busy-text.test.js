// What the Overview and the database page say is running on a database.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { busyText } from '../../public/views/overview.js';
import { lockHolder } from '../../src/engine/ops/shared.js';
import { holders, exclusivePurpose, _reset } from '../../src/engine/locks.js';

beforeEach(() => _reset());

/** The text while operation op holds the database's exclusive lock. */
async function textDuring(op) {
    const holder = lockHolder({ id: 1 });
    await holder.acquire({ op, progress() {} });
    const d = { busy: holders(1), busy_with: exclusivePurpose(1), replicas: [] };
    holder.release();
    return busyText(d, d.busy);
}

test('an operation that holds the whole database is named for what it is', async () => {
    assert.equal(await textDuring({ type: 'pitr_rollback', params: { fileId: 7 } }), 'restoring a full backup');
    assert.equal(await textDuring({ type: 'pitr_rollback', params: { at: '2026-01-01T00:00:00Z' } }), 'rolling back to a point in time');
    assert.equal(await textDuring({ type: 'planned_failover', params: {} }), 'failover');
    assert.equal(await textDuring({ type: 'forced_failover', params: {} }), 'failover');
});

test('an unnamed holder, backups and restores on a secondary', () => {
    const d = { busy: ['exclusive'], busy_with: null, replicas: [{ server_id: 2, server_name: 'sql2' }] };
    assert.equal(busyText(d, d.busy), 'another operation');
    assert.equal(busyText(d, ['log', 'restore:2']), 'LOG backup, restoring on sql2');
});
