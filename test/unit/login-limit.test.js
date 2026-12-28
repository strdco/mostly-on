// The limit on failed logins, without a proxy setting and with TRUST_PROXY.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../../src/store/db.js';
import { hashPassword } from '../../src/crypto.js';
import { createHttpServer } from '../../src/http/server.js';
import { clientAddress } from '../../src/http/auth.js';
import { authRoutes } from '../../src/http/routes/auth.js';
import * as users from '../../src/store/repos/users.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

before(async () => {
    openDb(':memory:');
    const passwordHash = await hashPassword('right', { N: 1024, r: 8, p: 1, keylen: 64 });
    for (const username of ['alice', 'bob']) users.create({ username, passwordHash, mustChangePassword: false });
});
after(() => closeDb());

/** A server of its own, so with limits of its own. login() returns the status. */
async function start(t, trustProxy) {
    const cfg = { trustProxy, sessionTtlHours: 1, cookieSecure: false, publicOrigin: 'http://localhost:1' };
    const server = createHttpServer(cfg, (r) => authRoutes(r, { cfg }));
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    t.after(() => server.close());
    return async (username, password, forwardedFor) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(forwardedFor && { 'X-Forwarded-For': forwardedFor }) },
            body: JSON.stringify({ username, password }),
        });
        await res.arrayBuffer();
        return res.status;
    };
}

test('failed logins of one user do not lock out others at the same address', async (t) => {
    const login = await start(t, 0);
    for (let i = 0; i < 10; i++) assert.equal(await login('alice', 'wrong'), 401);
    assert.equal(await login('alice', 'right'), 429);
    assert.equal(await login('ALICE', 'right'), 429, 'user names ignore case');
    assert.equal(await login('bob', 'right'), 200);
});

test('without TRUST_PROXY, a faked X-Forwarded-For does not get around the limit', async (t) => {
    const login = await start(t, 0);
    for (let i = 0; i < 10; i++) assert.equal(await login('alice', 'wrong', `10.0.0.${i}`), 401);
    assert.equal(await login('alice', 'right', '10.0.0.99'), 429);
});

test('with TRUST_PROXY, people behind the proxy have limits of their own', async (t) => {
    const login = await start(t, 1);
    // The first entry is what the client sent; the proxy added the last one.
    for (let i = 0; i < 10; i++) assert.equal(await login('alice', 'wrong', `1.1.1.${i}, 10.0.0.1`), 401);
    assert.equal(await login('alice', 'right', '10.0.0.1'), 429);
    assert.equal(await login('alice', 'right', '10.0.0.2'), 200);
});

test('trying many user names from one address is stopped', async (t) => {
    const login = await start(t, 1);
    for (let i = 0; i < 100; i++) assert.equal(await login(`name${i}`, 'wrong', '10.0.0.1'), 401);
    assert.equal(await login('bob', 'right', '10.0.0.1'), 429);
    assert.equal(await login('bob', 'right', '10.0.0.2'), 200);
});

test('clientAddress', () => {
    const at = (trustProxy, header) => clientAddress({ trustProxy }, { socket: { remoteAddress: '172.18.0.1' }, headers: header === undefined ? {} : { 'x-forwarded-for': header } });
    assert.equal(at(0, '10.0.0.1'), '172.18.0.1');
    assert.equal(at(1, undefined), '172.18.0.1');
    assert.equal(at(1, '9.9.9.9, 10.0.0.1'), '10.0.0.1');
    assert.equal(at(2, '9.9.9.9, 10.0.0.1, 10.0.0.2'), '10.0.0.1');
    assert.equal(at(2, '10.0.0.1'), '172.18.0.1', 'fewer entries than proxies');
    assert.equal(at(1, '10.0.0.1:51234'), '10.0.0.1', 'IIS adds the port');
    assert.equal(at(1, '[2001:db8::1]:51234'), '2001:db8::1');
    assert.equal(at(1, '2001:db8::1'), '2001:db8::1');
    assert.equal(at(1, 'unknown'), '172.18.0.1');
});
