// What the Register server wizard makes of an address, and what it fills in
// (public/views/server-forms.js), and the connection test's input, which comes
// before a server has a name or a folder (store/repos/servers.js validateConnection).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitAddress, suggestName, suggestFolder } from '../../public/views/server-forms.js';
import { validateConnection } from '../../src/store/repos/servers.js';

test('splitAddress: an address as people write it for SSMS', () => {
    const cases = {
        sql1: { host: 'sql1', instance: null, port: null },
        ' sql1.example.local ': { host: 'sql1.example.local', instance: null, port: null },
        'winsql02\\SQLEXPRESS': { host: 'winsql02', instance: 'SQLEXPRESS', port: null },
        'winsql02\\': { host: 'winsql02', instance: null, port: null },
        'sql1,14331': { host: 'sql1', instance: null, port: 14331 },
        'tcp:sql1, 14331': { host: 'sql1', instance: null, port: 14331 },
        'sql1:14331': { host: 'sql1', instance: null, port: 14331 },
        'winsql02\\SQLEXPRESS,1450': { host: 'winsql02', instance: null, port: 1450 }, // the port wins, as in SSMS
        'fe80::1': { host: 'fe80::1', instance: null, port: null },
        '::1,1433': { host: '::1', instance: null, port: 1433 },
        '': { host: '', instance: null, port: null },
    };
    for (const [text, want] of Object.entries(cases)) assert.deepEqual(splitAddress(text), want, text);
});

test('suggestName: short, allowed in file names, and not taken', () => {
    assert.equal(suggestName({ host: 'sql1.example.local' }), 'sql1');
    assert.equal(suggestName({ host: '10.0.0.5' }), '10.0.0.5');
    assert.equal(suggestName({ host: 'fe80::1' }), 'fe80--1');
    assert.equal(suggestName({ host: 'winsql02', instance: 'SQL$A' }), 'winsql02-SQL-A');
    assert.equal(suggestName({ host: 'localhost', port: 14332 }, ['LOCALHOST']), 'localhost-14332');
    assert.equal(suggestName({ host: 'localhost', port: 14332 }, ['localhost', 'localhost-14332']), '', 'nothing free: left to the person');
});

test('suggestFolder: what most other servers on the same kind of system use', () => {
    const servers = [
        { name: 'win1', sql_backup_root: '\\\\fileserver\\sqlbackup' },
        { name: 'lin1', sql_backup_root: '/mnt/old' },
        { name: 'lin2', sql_backup_root: '/mnt/sqlbackup' },
        { name: 'lin3', sql_backup_root: '/mnt/sqlbackup' },
    ];
    assert.deepEqual(suggestFolder('Linux', servers), { value: '/mnt/sqlbackup', from: ['lin2', 'lin3'] });
    assert.deepEqual(suggestFolder('Windows', servers), { value: '\\\\fileserver\\sqlbackup', from: ['win1'] });
    assert.deepEqual(suggestFolder('Linux', []), { value: '/var/opt/mssql/backup', from: [] });
    assert.deepEqual(suggestFolder('Windows', servers.slice(1)), { value: '', from: [] }, 'never a Linux path on Windows');
});

test('validateConnection: needs a host, login and password, and no name or folder yet', () => {
    const ok = { host: 'sql1', username: 'mostly_on', password: 'x', encrypt: true, trust_server_cert: false };
    assert.deepEqual(validateConnection(ok), { host: 'sql1', port: 1433, username: 'mostly_on', password: 'x', encrypt: 1, trust_server_cert: 0 });
    assert.equal(validateConnection({ ...ok, instance_name: 'SQLEXPRESS' }).instance_name, 'SQLEXPRESS');
    assert.equal(validateConnection({ ...ok, name: 'not valid!', sql_backup_root: 'nope' }).name, undefined, 'only the connection is looked at');
    for (const [k, message] of [['host', /host is required/], ['username', /SQL login is required/], ['password', /password is required/]]) {
        assert.throws(() => validateConnection({ ...ok, [k]: undefined }), { message, status: 400 });
    }
    assert.throws(() => validateConnection({ ...ok, password: '' }), /password is required/);
    assert.throws(() => validateConnection({ ...ok, port: 0 }), /port must be/);
});
