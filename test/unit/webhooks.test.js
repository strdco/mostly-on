// Webhooks called when a SQL Server or the backup share is unreachable
// (notify/webhooks.js, store/repos/webhooks.js, engine/share-status.js).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openDb, closeDb, getDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as webhooksRepo from '../../src/store/repos/webhooks.js';
import * as events from '../../src/store/repos/events.js';
import * as health from '../../src/engine/health.js';
import * as fsShare from '../../src/share/filesystem.js';
import { shareDown } from '../../src/engine/share-status.js';
import { step, tick, call, _resetMemo } from '../../src/notify/webhooks.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

const KEY = crypto.randomBytes(32);
const T0 = Date.parse('2026-12-20T03:00:00Z');
const SEC = 1000;

let receiver; // local HTTP server the webhooks call
let requests;
let answer;

function startReceiver() {
    requests = [];
    answer = { status: 204, body: '' };
    receiver = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            requests.push({ method: req.method, url: req.url, headers: req.headers, body });
            res.writeHead(answer.status);
            res.end(answer.body);
        });
    });
    return new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
}
const receiverUrl = (p = '/hook') => `http://127.0.0.1:${receiver.address().port}${p}`;

function newServer(name = 'sql1') {
    return servers.create(servers.validate({ name, host: name, username: 'u', password: 'p', sql_backup_root: '/var/opt/mssql/backup' }), KEY);
}
const up = (id) => health._setForTests(id, { ok: true, checkedAt: new Date().toISOString(), databases: [], setup: { ready: true }, share: null });
const down = (id) => health._setForTests(id, { ok: false, checkedAt: new Date().toISOString(), error: 'Failed to connect to sql1:1433', databases: [] });
const hookFor = (serverId, input = {}) => webhooksRepo.save(serverId, webhooksRepo.validate({ method: 'POST', url: receiverUrl(), body: '{"ref":"main"}', wait_seconds: 60, ...input }), KEY);
const webhookEvents = () => events.list({ limit: 50 }).filter((e) => e.category === 'webhook').map((e) => e.message);

beforeEach(async () => {
    openDb(':memory:');
    setEngineConfig({ publicUrl: 'http://mo.test', shareAccess: 'filesystem', backupRoot: '/backup', secretKeyBytes: KEY });
    _resetMemo();
    await startReceiver();
});

afterEach(async () => {
    closeDb();
    await new Promise((resolve) => receiver.close(resolve));
});

// --- step: the state machine ---------------------------------------------------

test('step: down shorter than the wait does nothing; at the wait it fires once', () => {
    //SETUP
    const memo = new Map();
    const hook = { id: 1, wait_seconds: 60, fired_at: null };

    //SUT
    const early = step(hook, memo, { down: true, now: T0 });
    const later = step(hook, memo, { down: true, now: T0 + 59 * SEC });
    const due = step(hook, memo, { down: true, now: T0 + 60 * SEC });
    const afterFired = step({ ...hook, fired_at: 'x' }, memo, { down: true, now: T0 + 3600 * SEC });

    assert.equal(early.fire, false);
    assert.equal(later.fire, false);
    assert.equal(due.fire, true);
    assert.equal(due.since, T0);
    assert.equal(afterFired.fire, false, 'once per outage');
});

test('step: a blip shorter than the wait starts the wait over', () => {
    //SETUP
    const memo = new Map();
    const hook = { id: 1, wait_seconds: 60, fired_at: null };
    step(hook, memo, { down: true, now: T0 });
    step(hook, memo, { down: false, now: T0 + 30 * SEC });

    //SUT
    const r = step(hook, memo, { down: true, now: T0 + 70 * SEC });

    assert.equal(r.fire, false);
    assert.equal(r.since, T0 + 70 * SEC);
});

test('step: unknown changes nothing; up re-arms a webhook that fired', () => {
    //SETUP
    const memo = new Map();
    const hook = { id: 1, wait_seconds: 0, fired_at: null };
    step(hook, memo, { down: true, now: T0 });

    //SUT
    const unknown = step(hook, memo, { down: null, now: T0 + SEC });
    const back = step({ ...hook, fired_at: 'x' }, memo, { down: false, now: T0 + 2 * SEC });
    const upAgain = step(hook, memo, { down: false, now: T0 + 3 * SEC });

    assert.deepEqual(unknown, { fire: false, rearm: false, since: T0 });
    assert.equal(back.rearm, true);
    assert.equal(memo.has(1), false);
    assert.equal(upAgain.rearm, false, 'never fired: nothing to re-arm');
});

// --- validate --------------------------------------------------------------------

test('validate: headers, method, URL, body and wait', () => {
    //SETUP
    const ok = { method: 'post', url: 'https://api.example.com/hook', headers: 'Authorization: Bearer abc\n\nAccept: application/json', body: '{}', wait_seconds: '30' };
    const bad = (input, re) => assert.throws(() => webhooksRepo.validate({ ...ok, ...input }), re);

    //SUT
    const v = webhooksRepo.validate(ok);

    assert.equal(v.method, 'POST');
    assert.deepEqual(v.headers, [
        ['Authorization', 'Bearer abc'],
        ['Accept', 'application/json'],
    ]);
    assert.equal(v.wait_seconds, 30);
    assert.equal(webhooksRepo.validate({ ...ok, wait_seconds: '' }).wait_seconds, 120, 'default wait');
    bad({ method: 'TRACE' }, /method must be/);
    bad({ url: 'ftp://x/y' }, /https:\/\//);
    bad({ url: 'not a url' }, /full URL/);
    bad({ headers: 'no colon here' }, /line 1/);
    bad({ headers: 'Bad Name: x' }, /line 1/);
    bad({ headers: 'Content-Length: 4' }, /set by Mostly-On/);
    bad({ method: 'GET' }, /GET request cannot have a body/);
    bad({ wait_seconds: -1 }, /wait/);
    bad({ wait_seconds: 1.5 }, /wait/);
    bad({ wait_seconds: 86_401 }, /wait/);
});

// --- repo --------------------------------------------------------------------------

test('repo: headers are stored encrypted, only their names are shown, and empty headers keep them', () => {
    //SETUP
    const s = newServer();
    const saved = hookFor(s.id, { headers: 'Authorization: Bearer secret-token' });

    //SUT
    const edited = webhooksRepo.save(s.id, webhooksRepo.validate({ method: 'POST', url: receiverUrl(), headers: '', wait_seconds: 10 }, { saved }), KEY);

    const raw = getDb().prepare('SELECT headers_enc FROM webhooks WHERE id=?').pluck().get(saved.id);
    assert.ok(raw && !raw.includes('secret-token'), 'encrypted at rest');
    assert.deepEqual(saved.header_names, ['Authorization']);
    assert.equal('headers' in saved, false);
    assert.equal(edited.wait_seconds, 10);
    assert.deepEqual(webhooksRepo.getWithSecret(saved.id, KEY).headers, [['Authorization', 'Bearer secret-token']]);
});

test('repo: a new URL needs the headers again; removing them is explicit', () => {
    //SETUP
    const s = newServer();
    const saved = hookFor(s.id, { headers: 'Authorization: Bearer secret-token' });

    //SUT + assert
    assert.throws(() => webhooksRepo.validate({ method: 'POST', url: 'https://elsewhere.example/hook' }, { saved }), /Enter the headers again/);
    const cleared = webhooksRepo.save(s.id, webhooksRepo.validate({ method: 'POST', url: 'https://elsewhere.example/hook', clear_headers: true }, { saved }), KEY);
    assert.deepEqual(cleared.header_names, []);
    assert.deepEqual(webhooksRepo.getWithSecret(saved.id, KEY).headers, []);
});

test('repo: one webhook for the share; removing a server removes its webhook', () => {
    //SETUP
    const s = newServer();
    hookFor(s.id);
    const share = hookFor(null);

    //SUT
    const again = hookFor(null, { wait_seconds: 5 });
    const how = servers.removeOrRetire(s.id);

    assert.equal(again.id, share.id, 'saved over the same row');
    assert.equal(how, 'deleted');
    assert.equal(webhooksRepo.getFor(s.id), null);
    assert.equal(webhooksRepo.all().length, 1);
});

// --- call ----------------------------------------------------------------------------

test('call: sends the configured request; 2xx is success, anything else is not', async () => {
    //SETUP
    const hook = { method: 'POST', url: receiverUrl('/dispatch?x=1'), headers: [['Authorization', 'Bearer t'], ['Accept', 'application/vnd.github+json']], body: '{"ref":"main"}' };

    //SUT
    const ok = await call(hook);
    answer = { status: 422, body: '{"message":"No ref found for: nope"}' };
    const refused = await call(hook);

    assert.deepEqual(ok, { ok: true, result: 'HTTP 204' });
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/dispatch?x=1');
    assert.equal(requests[0].headers.authorization, 'Bearer t');
    assert.equal(requests[0].headers.accept, 'application/vnd.github+json');
    assert.equal(requests[0].headers['content-type'], 'application/json', 'a JSON body is sent as JSON');
    assert.match(requests[0].headers['user-agent'], /^Mostly-On\//);
    assert.equal(requests[0].body, '{"ref":"main"}');
    assert.equal(refused.ok, false);
    assert.match(refused.result, /^HTTP 422 .*No ref found/);
});

test('call: no answer is a failure, not an exception', async () => {
    //SETUP
    const port = receiver.address().port;
    await new Promise((resolve) => receiver.close(resolve));

    //SUT
    const r = await call({ method: 'GET', url: `http://127.0.0.1:${port}/`, headers: [] });

    assert.equal(r.ok, false);
    assert.match(r.result, /could not connect/);
    await startReceiver(); // for afterEach
});

// --- tick: end to end with the catalog -------------------------------------------------

test('tick: a server down for the wait is called once, survives a restart, and re-arms when back', async () => {
    //SETUP
    const s = newServer();
    hookFor(s.id, { wait_seconds: 60 });
    down(s.id);

    //SUT
    await tick(T0);
    await tick(T0 + 30 * SEC);
    const beforeWait = requests.length;
    await tick(T0 + 61 * SEC);
    await tick(T0 + 120 * SEC);
    _resetMemo(); // a controller restart
    await tick(T0 + 300 * SEC);
    await tick(T0 + 400 * SEC);
    const duringOutage = requests.length;
    up(s.id);
    await tick(T0 + 500 * SEC);
    down(s.id);
    await tick(T0 + 600 * SEC);
    await tick(T0 + 661 * SEC);

    assert.equal(beforeWait, 0);
    assert.equal(duringOutage, 1, 'once per outage, also across a restart');
    assert.equal(requests.length, 2, 'the next outage calls it again');
    const msgs = webhookEvents();
    assert.ok(msgs.some((m) => /^Called the webhook for sql1 \(POST http:\/\/127\.0\.0\.1:\d+\): HTTP 204\. sql1 had been unreachable for 1 min/.test(m)), msgs.join('\n'));
    assert.ok(msgs.some((m) => m.startsWith('sql1 is reachable again')));
    assert.ok(!msgs.some((m) => m.includes('/hook')), 'the path is not logged');
});

test('tick: a failed call is not retried during the outage', async () => {
    //SETUP
    const s = newServer();
    hookFor(s.id, { wait_seconds: 0 });
    down(s.id);
    answer = { status: 500, body: 'oops' };

    //SUT
    await tick(T0);
    await tick(T0 + 600 * SEC);

    assert.equal(requests.length, 1);
    const hook = webhooksRepo.getFor(s.id);
    assert.equal(hook.last_ok, false);
    assert.match(hook.last_result, /HTTP 500/);
    assert.ok(hook.fired_at);
    assert.ok(webhookEvents().some((m) => m.startsWith('The webhook for sql1 failed')));
});

test('tick: nothing for a disabled server, a switched-off webhook, or a server with no health yet', async () => {
    //SETUP
    const a = newServer('sql1');
    const b = newServer('sql2');
    const c = newServer('sql3');
    hookFor(a.id, { wait_seconds: 0 });
    hookFor(b.id, { wait_seconds: 0, enabled: false });
    hookFor(c.id, { wait_seconds: 0 });
    servers.update(a.id, { enabled: 0 }, KEY);
    down(a.id);
    down(b.id);

    //SUT
    await tick(T0);
    await tick(T0 + 60 * SEC);

    assert.equal(requests.length, 0);
});

// --- the share -----------------------------------------------------------------------------

test('shareDown, SHARE_ACCESS=sql: down only when every server that could check does not see it', () => {
    //SETUP
    setEngineConfig({ publicUrl: 'http://mo.test', shareAccess: 'sql', backupRoot: '/backup', secretKeyBytes: KEY });
    const a = newServer('sql1');
    const b = newServer('sql2');
    const sees = (id, reachable) => health._setForTests(id, { ok: true, databases: [], setup: { ready: true }, share: { reachable, root: '/var/opt/mssql/backup', missing: null } });

    //SUT + assert
    assert.equal(shareDown().down, null, 'no health yet');
    sees(a.id, false);
    down(b.id);
    assert.equal(shareDown().down, true, 'the only server that could check does not see it');
    sees(b.id, true);
    assert.equal(shareDown().down, false, 'one server sees it: a problem of sql1, not of the share');
    down(a.id);
    down(b.id);
    assert.equal(shareDown().down, null, 'nobody can tell');
});

test('filesystem seesShare: the folder alone is not enough once backups exist', async () => {
    //SETUP
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-hook-'));
    fs.mkdirSync(path.join(root, 'Sales', 'LOG'), { recursive: true });
    const probes = ['Sales/LOG/Sales_LOG_20261220_030000_sql1.trn'];

    try {
        //SUT
        const mounted = await fsShare.seesShare(root, probes);
        const empty = await fsShare.seesShare(root, ['Other/FULL/Other_FULL_20261220_030000_sql1.bak']);
        const noBackups = await fsShare.seesShare(root, []);
        const gone = await fsShare.seesShare(path.join(root, 'nope'), probes);

        assert.deepEqual(mounted, { sees: true, missing: null });
        assert.deepEqual(empty, { sees: false, missing: 'Other/FULL' });
        assert.deepEqual(noBackups, { sees: true, missing: null });
        assert.deepEqual(gone, { sees: false, missing: null });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
