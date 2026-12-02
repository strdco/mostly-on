// Read-only queries that lose a deadlock run again (sql/pool.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeadlock, retryDeadlocks } from '../../src/sql/pool.js';

/** An error as the mssql driver throws it for SQL Server Msg `number`. */
const sqlError = (number) => Object.assign(new Error(`Msg ${number}`), { number });
const deadlock = () => sqlError(1205);

test('a deadlock victim is recognized however the driver reports it', () => {
    assert.equal(isDeadlock(deadlock()), true);
    assert.equal(isDeadlock(Object.assign(new Error('x'), { originalError: { info: { number: 1205 } } })), true);
    assert.equal(isDeadlock(Object.assign(sqlError(3621), { precedingErrors: [deadlock()] })), true, 'behind a later error');
    assert.equal(isDeadlock(sqlError(1222)), false, 'a lock timeout is not a deadlock');
    assert.equal(isDeadlock(new Error('connection lost')), false);
    assert.equal(isDeadlock(undefined), false);
});

test('a deadlock victim runs again, and the answer comes back', async () => {
    let runs = 0;
    const answer = await retryDeadlocks(
        async () => {
            runs++;
            if (runs < 3) throw deadlock();
            return 'rows';
        },
        { pauseMs: 1 },
    );
    assert.equal(answer, 'rows');
    assert.equal(runs, 3);
});

test('after the last try, the deadlock is thrown', async () => {
    let runs = 0;
    await assert.rejects(
        retryDeadlocks(
            async () => {
                runs++;
                throw deadlock();
            },
            { tries: 3, pauseMs: 1 },
        ),
        (err) => err.number === 1205,
    );
    assert.equal(runs, 3);
});

test('any other error is thrown at once', async () => {
    let runs = 0;
    await assert.rejects(
        retryDeadlocks(
            async () => {
                runs++;
                throw sqlError(208);
            },
            { pauseMs: 1 },
        ),
        (err) => err.number === 208,
    );
    assert.equal(runs, 1);
});
