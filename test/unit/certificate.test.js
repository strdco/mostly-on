// The TLS certificate of a server's connection: what is read from it
// (sql/certificate.js), when it counts as expiring, and its alert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setLogLevel } from '../../src/log.js';
import { openDb, closeDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as health from '../../src/engine/health.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { describeCertificate, certificateOf, noteCertificate, forgetCertificate, _setForTests } from '../../src/sql/certificate.js';
import { collectConditions, confirmedFixed } from '../../src/notify/alerts.js';
import { certificateLevel, certificateProblem, encryptionStatus } from '../../public/views/certificate.js';
import { shortEdition } from '../../public/views/servers.js';

const DAY = 86_400_000;

// Made for this test, valid for 100 years; nobody has the keys. For sql1.example.com, *.db.example.com and 10.0.0.5, issued by "Example CA".
const ISSUED = `-----BEGIN CERTIFICATE-----
MIIBvjCCAWOgAwIBAgIUelK2uHPHvuMF9dfWhvA8lbPOZtQwCgYIKoZIzj0EAwIw
JzETMBEGA1UEAwwKRXhhbXBsZSBDQTEQMA4GA1UECgwHRXhhbXBsZTAgFw0yNjEy
MjUxNzM0MDlaGA8yMTI2MTIwMTE3MzQwOVowGzEZMBcGA1UEAwwQc3FsMS5leGFt
cGxlLmNvbTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABNiFdbMDN+E+pv+NckV2
LBbn4uLt9Q5GD1Cu/Vd/OpCu4MupHvOp+rCgvbj2k6C0p9c8ooxOFoJSUMrLkGHP
cMejdzB1MDMGA1UdEQQsMCqCEHNxbDEuZXhhbXBsZS5jb22CECouZGIuZXhhbXBs
ZS5jb22HBAoAAAUwHQYDVR0OBBYEFDKsuUr/5P46J6OLpKnw1kZPQmUOMB8GA1Ud
IwQYMBaAFK2mkGi3YMKYt2LpWq2vthlQFcHtMAoGCCqGSM49BAMCA0kAMEYCIQD6
K179uahpGsmeGz/E+YncuySdGkUtejr/vxnrxMqawAIhAKlEjzcwk0hkQ6bhYn1K
Idd4LD7174hxn+qygGoMqFdf
-----END CERTIFICATE-----`;
// Like the one SQL Server makes itself.
const BUILT_IN = `-----BEGIN CERTIFICATE-----
MIIBnjCCAUOgAwIBAgIUVUB5QsRBkiUnPTZwSvJEb2mx3KkwCgYIKoZIzj0EAwIw
IzEhMB8GA1UEAwwYU1NMX1NlbGZfU2lnbmVkX0ZhbGxiYWNrMCAXDTI2MTIyNTE3
MzQwOVoYDzIxMjYxMjAxMTczNDA5WjAjMSEwHwYDVQQDDBhTU0xfU2VsZl9TaWdu
ZWRfRmFsbGJhY2swWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAR9wkCVzNwi9QU8
C10KAVu0Di3cLUaXkeZmyXQyspVIie7rzjBVLuvN4T8G/TMvuBKCJbJ26eC/HATk
jFXLZ8Kyo1MwUTAdBgNVHQ4EFgQUp0ZlQI7gNNDWwq/GOA1fVCgTCNswHwYDVR0j
BBgwFoAUp0ZlQI7gNNDWwq/GOA1fVCgTCNswDwYDVR0TAQH/BAUwAwEB/zAKBggq
hkjOPQQDAgNJADBGAiEAllxY+sTej5wTQAJFVGT8zQzwMdeWMGGZbSfA3MWnSFYC
IQCn0WH/zpNV/41bAmild5SqsMFuesO4HgeaKaNDEhJThw==
-----END CERTIFICATE-----`;

const read = (pem, host) => describeCertificate(new crypto.X509Certificate(pem), host);

test('a certificate from an authority: who issued it, the names it is for, and whether the host is one of them', () => {
    //SUT
    const c = read(ISSUED, 'SQL1.example.com');

    assert.deepEqual([c.name, c.issuer, c.selfSigned, c.builtIn, c.nameMatches], ['sql1.example.com', 'Example CA', false, false, true]);
    assert.deepEqual(c.names, ['sql1.example.com', '*.db.example.com', '10.0.0.5']);
    assert.match(c.validTo, /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.equal(read(ISSUED, 'a.db.example.com').nameMatches, true);
    assert.equal(read(ISSUED, '10.0.0.5').nameMatches, true);
    assert.equal(read(ISSUED, 'sql1').nameMatches, false, 'the short name is not on it');
    assert.equal(read(ISSUED, '10.0.0.6').nameMatches, false);
});

test("SQL Server's own certificate: self-signed, and for no host name", () => {
    //SUT
    const c = read(BUILT_IN, 'sql1');

    assert.deepEqual([c.selfSigned, c.builtIn, c.nameMatches, c.names], [true, true, false, ['SSL_Self_Signed_Fallback']]);
});

test('noted from a connection; one that cannot be read never breaks the connection', () => {
    const server = { id: 99, encrypt: true };
    //SUT
    noteCertificate(99, { getPeerX509Certificate: () => new crypto.X509Certificate(ISSUED) }, 'sql1.example.com');
    assert.equal(certificateOf(server).nameMatches, true);
    setLogLevel('error');
    noteCertificate(99, { getPeerX509Certificate: () => { throw new Error('odd certificate'); } }, 'sql1.example.com');
    assert.equal(certificateOf(server), null);
});

test('expiring: less than 7 days left', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const level = (ms) => certificateLevel({ validTo: new Date(now + ms).toISOString() }, now);

    //SUT
    assert.deepEqual([level(7 * DAY), level(7 * DAY - 1), level(1), level(0), level(-DAY)], ['ok', 'warn', 'warn', 'err', 'err']);
    assert.equal(certificateLevel(null), null);
});

test('the message says how long is left, what it breaks, and what to do', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const c = (days, extra) => ({ name: 'sql1.example.com', validTo: new Date(now + days * DAY).toISOString(), ...extra });
    const trusting = { name: 'sql1', trust_server_cert: true };
    const checking = { name: 'sql1', trust_server_cert: false };

    //SUT
    const soon = certificateProblem(checking, c(5.5), now);

    assert.equal(soon.severity, 'warn');
    assert.match(soon.message, /^The TLS certificate of sql1 \(sql1\.example\.com\) expires in 5 days, on 2026-12-07\. .*will not be able to connect.*Install a new certificate/);
    assert.match(certificateProblem(trusting, c(1.2), now).message, /expires in 1 day, .*will still connect/);
    assert.match(certificateProblem(trusting, c(0.5), now).message, /expires in less than a day, /);
    const expired = certificateProblem(checking, c(-1), now);
    assert.equal(expired.severity, 'error');
    assert.match(expired.message, /expired on 2026-11-30\. .*cannot make new connections/);
    assert.match(certificateProblem(trusting, c(3, { builtIn: true }), now).message, /Restart SQL Server: it makes itself a new certificate/);
    assert.equal(certificateProblem(trusting, c(8), now), null);
});

test('the Servers list: one word on the encryption, the most pressing first', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const at = (days) => new Date(now + days * DAY).toISOString();
    const good = { name: 'sql1', names: ['sql1'], issuer: 'CA', selfSigned: false, nameMatches: true, validFrom: at(-100), validTo: at(100) };
    const bad = { selfSigned: true, nameMatches: false };
    const status = (certificate, over) => {
        const x = encryptionStatus({ name: 'sql1', host: 'sql1', encrypt: true, trust_server_cert: true, certificate, ...over }, now);
        assert.ok(x.help);
        return [x.label, x.kind];
    };

    //SUT
    assert.deepEqual(status(null, { encrypt: false }), ['no', 'warn']);
    assert.deepEqual(status(null), ['unknown', '']);
    assert.deepEqual(status({ ...good, ...bad, validTo: at(-1) }), ['expired', 'err']);
    assert.deepEqual(status({ ...good, ...bad, validTo: at(6) }), ['expiring soon', 'err']);
    assert.deepEqual(status({ ...good, ...bad }), ['self-signed', 'warn']);
    assert.deepEqual(status({ ...good, nameMatches: false }), ['server name', 'warn']);
    assert.deepEqual(status(good), ['encrypted', 'ok']);
});

test('the alert: once a day, also while the server is unreachable, and none for a disabled server or an unencrypted connection', () => {
    openDb(':memory:');
    setEngineConfig({ publicUrl: 'http://mo.test', backupRoot: '/backup' });
    const key = crypto.randomBytes(32);
    const s = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/b', encrypt: true }), key);
    const id = `cert:${s.id}`;
    const inDays = (d) => ({ name: 'sql1', validTo: new Date(Date.now() + d * DAY).toISOString() });
    health._setForTests(s.id, { ok: true, databases: [], volumes: [] });
    assert.equal(collectConditions().has(id), false, 'not read yet');

    _setForTests(s.id, inDays(3.5));
    //SUT
    const c = collectConditions().get(id);
    assert.deepEqual([c.kind, c.severity, c.serverId, c.reminderMs, c.link], ['certificate', 'warn', s.id, DAY, `http://mo.test/#/servers/${s.id}`]);
    assert.equal(confirmedFixed().has(id), false);

    _setForTests(s.id, inDays(-1));
    health._setForTests(s.id, { ok: false, error: 'certificate has expired', databases: [] });
    assert.equal(collectConditions().get(id).severity, 'error');

    servers.update(s.id, { enabled: 0 }, key);
    assert.equal(collectConditions().has(id), false);
    servers.update(s.id, { enabled: 1, encrypt: 0 }, key);
    assert.equal(certificateOf(servers.get(s.id)), null);
    assert.equal(collectConditions().has(id), false);

    servers.update(s.id, { encrypt: 1 }, key);
    health._setForTests(s.id, { ok: true, databases: [], volumes: [] });
    _setForTests(s.id, inDays(365));
    assert.equal(collectConditions().has(id), false);
    assert.ok(confirmedFixed().has(id), 'a new certificate resolves it at once');
    forgetCertificate(s.id);
    assert.equal(certificateOf(servers.get(s.id)), null);
    health.forget(s.id);
    closeDb();
});

test('editions in a word or two', () => {
    const cases = {
        'Express Edition (64-bit)': 'Express',
        'Express Edition with Advanced Services (64-bit)': 'Express',
        'Web Edition (64-bit)': 'Web',
        'Standard Edition (64-bit)': 'Standard',
        'Developer Edition (64-bit)': 'Developer',
        'Enterprise Developer Edition (64-bit)': 'Enterprise Dev.',
        'Standard Developer Edition (64-bit)': 'Standard Dev.',
        'Enterprise Edition: Core-based Licensing (64-bit)': 'Enterprise',
        'Enterprise Evaluation Edition (64-bit)': 'Enterprise Eval.',
    };
    //SUT
    for (const [full, short] of Object.entries(cases)) assert.equal(shortEdition(full), short);
    assert.equal(shortEdition(null), '–');
});
