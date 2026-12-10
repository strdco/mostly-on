// SHARE_ACCESS=sql: which SQL Servers are asked about the shared backup
// folder, and in which order (src/share/agents.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderCandidates, isUsable } from '../../src/share/agents.js';

const all = () => true;

test('order: the preferred server, the writer, the database servers, then the others, each once', () => {
    //SETUP
    const input = { preferId: 3, writerId: 1, replicaServerIds: [1, 2, 3], otherServerIds: [4, 2, 5], usable: all };

    //SUT
    const ids = orderCandidates(input);

    assert.deepEqual(ids, [3, 1, 2, 4, 5]);
});

test('order: without a preference the writer comes first', () => {
    //SUT
    const ids = orderCandidates({ writerId: 2, replicaServerIds: [1, 2], usable: all });

    assert.deepEqual(ids, [2, 1]);
});

test('servers that cannot answer are left out; none left is an empty list', () => {
    //SETUP
    const down = new Set([1, 3]);
    const usable = (id) => !down.has(id);

    //SUT
    const some = orderCandidates({ preferId: 3, writerId: 1, replicaServerIds: [2, 3], usable });
    const none = orderCandidates({ preferId: 3, writerId: 1, replicaServerIds: [1, 3], usable });

    assert.deepEqual(some, [2]);
    assert.deepEqual(none, []);
});

test('usable: enabled, not removed, reachable, setup ready, and not known to miss the share', () => {
    //SETUP
    const server = { id: 1, enabled: 1, removed_at: null };
    const healthy = { ok: true, setup: { ready: true }, share: { reachable: true } };

    //SUT
    const cases = {
        healthy: isUsable(server, healthy),
        notCheckedYet: isUsable(server, { ...healthy, share: null }),
        disabled: isUsable({ ...server, enabled: 0 }, healthy),
        removed: isUsable({ ...server, removed_at: '2026-11-30T10:00:00Z' }, healthy),
        unreachable: isUsable(server, { ...healthy, ok: false }),
        noHealthYet: isUsable(server, null),
        setupOutOfDate: isUsable(server, { ...healthy, setup: { ready: false } }),
        shareNotReached: isUsable(server, { ...healthy, share: { reachable: false } }),
        shareCheckFailed: isUsable(server, { ...healthy, share: { reachable: null } }),
        noServer: isUsable(null, healthy),
    };

    assert.deepEqual(cases, {
        healthy: true,
        notCheckedYet: true,
        disabled: false,
        removed: false,
        unreachable: false,
        noHealthYet: false,
        setupOutOfDate: false,
        shareNotReached: false,
        shareCheckFailed: true,
        noServer: false,
    });
});
