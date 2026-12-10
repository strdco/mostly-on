// Calls to the signed helper procedures (src/sql/privileged.js) and the
// server readiness check (inspect.classifyHelperStatus).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../../src/sql/privileged.js';
import { classifyHelperStatus } from '../../src/sql/inspect.js';

/** The text may only name the procedure and pass @parameters: no values, names or paths. */
function assertOnlyPlaceholders(c, proc) {
    const names = Object.keys(c.params);
    assert.equal(c.text, `EXEC master.mostly_on.${proc} ${names.map((n) => `@${n}=@${n}`).join(', ')};`);
}

test('every action is an EXEC of a helper procedure with parameters only', () => {
    const evil = "Sales'; DROP DATABASE x; --";
    assertOnlyPlaceholders(P.takeBackup({ db: evil, type: 'LOG', path: '/b/x.trn', name: 'n', description: 'd' }), 'take_backup');
    assertOnlyPlaceholders(P.tailLog({ db: evil, path: '/b/t.trn', name: 'n', description: 'd', mode: 'planned' }), 'tail_log');
    assertOnlyPlaceholders(P.restoreDatabase({ db: evil, path: '/b/f.bak', moves: [{ from: 'a', to: '/d/a.mdf' }], replace: true }), 'restore_database');
    assertOnlyPlaceholders(P.restoreLog({ db: evil, path: '/b/l.trn', undo: '/d/x.tuf' }), 'restore_log');
    assertOnlyPlaceholders(P.recover({ db: evil, ownerSid: '0x01', ownerName: 'sa' }), 'recover');
    assertOnlyPlaceholders(P.setState({ db: evil, state: 'OFFLINE' }), 'set_state');
    assertOnlyPlaceholders(P.headerOnly({ path: '/b/f.bak' }), 'header_only');
    assertOnlyPlaceholders(P.fileListOnly({ path: '/b/f.bak' }), 'filelist_only');
    assertOnlyPlaceholders(P.purgeBackupHistory({ keepDays: 90 }), 'purge_backup_history');
    assertOnlyPlaceholders(P.restoreDatabase({ db: evil, path: '/b/f.bak', mustNotExist: true, testCopy: true }), 'restore_database');
    assertOnlyPlaceholders(P.recoverTestCopy({ db: evil }), 'recover_test_copy');
    assertOnlyPlaceholders(P.checkIntegrity({ db: evil }), 'check_integrity');
    assertOnlyPlaceholders(P.dropTestCopy({ db: evil }), 'drop_test_copy');
});

test('test copies: the FULL is flagged, and recovery and CHECKDB take a place in the server line', () => {
    const c = P.restoreDatabase({ db: 'Sales_restore_test', path: '/b/f.bak', mustNotExist: true, testCopy: true });
    assert.equal(c.params.test_copy.value, 1);
    assert.equal(c.params.must_not_exist.value, 1);
    assert.equal(P.restoreDatabase({ db: 'Sales', path: '/b/f.bak' }).params.test_copy, undefined);
    assert.equal(P.recoverTestCopy({ db: 'x' }).work, true);
    assert.equal(P.checkIntegrity({ db: 'x' }).work, true);
    assert.equal(P.dropTestCopy({ db: 'x' }).work, false);
});

test('MOVE targets travel as one JSON parameter', () => {
    const c = P.restoreDatabase({ db: 'Sales', path: '/b/f.bak', moves: [{ from: "it's", to: '/d/x.mdf', extra: 1 }] });
    assert.deepEqual(JSON.parse(c.params.moves.value), [{ from: "it's", to: '/d/x.mdf' }]);
    assert.equal(c.params.replace.value, 0);
});

test('the owner SID is sent as binary', () => {
    const c = P.recover({ db: 'Sales', ownerSid: '0x0105000000000005150000004A', ownerName: 'DOMAIN\\app' });
    assert.deepEqual(c.params.owner_sid.value, Buffer.from('0105000000000005150000004A', 'hex'));
    assert.equal(P.recover({ db: 'Sales' }).params.owner_sid.value, null);
});

const ready = {
    helper_version: P.HELPER_VERSION,
    procedures: 16,
    signed_procedures: 16,
    files_signed: 2,
    files_signer_sysadmin: 1,
    can_execute: 1,
    view_server_state: 1,
    view_any_definition: 1,
    read_msdb: 1,
    is_sysadmin: 0,
    login_name: 'mostly_on',
};

test('readiness: ready, missing, out of date, unsigned, no permissions', () => {
    assert.deepEqual(classifyHelperStatus(ready).problems, []);
    assert.equal(classifyHelperStatus(ready).ready, true);
    assert.match(classifyHelperStatus({ ...ready, helper_version: null }).problems[0], /not installed/);
    assert.match(classifyHelperStatus({ ...ready, helper_version: P.HELPER_VERSION - 1 }).problems[0], /needs version/);
    assert.match(classifyHelperStatus({ ...ready, signed_procedures: 10 }).problems[0], /no longer signed/);
    assert.match(classifyHelperStatus({ ...ready, can_execute: 0 }).problems[0], /may not run/);
    assert.match(classifyHelperStatus({ ...ready, read_msdb: 0 }).problems[0], /read permissions/);
});

test('readiness: the two shared-folder procedures need the mostly_on_files signature, and its login in sysadmin', () => {
    //SETUP
    const resigned = { ...ready, files_signed: 1 };
    const notSysadmin = { ...ready, files_signer_sysadmin: 0 };
    const noLogin = { ...ready, files_signer_sysadmin: null };

    //SUT
    const unsigned = classifyHelperStatus(resigned);
    const demoted = classifyHelperStatus(notSysadmin);
    const missing = classifyHelperStatus(noLogin);

    assert.equal(unsigned.ready, false);
    assert.match(unsigned.problems[0], /not signed with the mostly_on_files certificate/);
    assert.equal(demoted.ready, false);
    assert.match(demoted.problems[0], /mostly_on_files certificate is not a member of sysadmin/);
    assert.equal(missing.ready, false);
});

test('readiness query: the sysadmin membership of mostly_on_files comes from the catalog views', async () => {
    //SETUP
    const { HELPER_STATUS } = await import('../../src/sql/tsql.js');

    //SUT
    const column = /([\s\S]*?) AS files_signer_sysadmin/.exec(HELPER_STATUS.split('AS files_signed,')[1])?.[1] ?? '';

    // IS_SRVROLEMEMBER with a login name returns NULL for a caller outside sysadmin (Mostly-On's login).
    assert.doesNotMatch(column.replace(/--.*$/gm, ''), /IS_SRVROLEMEMBER/);
    assert.match(column, /sys\.server_role_members/);
    assert.match(column, /r\.name=N'sysadmin'/);
    assert.match(column, /m\.name=N'mostly_on_files'/);
});

test('shared folder calls: only the relative path travels, as a parameter', () => {
    //SETUP
    const rel = 'Sales/LOG/Sales_LOG_20261201_101500_sql1.trn';

    //SUT
    const calls = [
        [P.createFolder({ rel: 'Sales/LOG' }), 'create_folder'],
        [P.deleteBackupFile({ rel }), 'delete_backup_file'],
        [P.fileInfo({ rel }), 'file_info'],
        [P.listFolder({ rel: 'Sales/LOG' }), 'list_folder'],
    ];
    const check = P.shareCheck();

    for (const [c, proc] of calls) {
        assertOnlyPlaceholders(c, proc);
        assert.equal(c.work, false, `${proc} takes no work slot`);
    }
    assert.equal(P.deleteBackupFile({ rel }).params.rel.value, rel);
    assert.equal(check.text, 'EXEC master.mostly_on.share_check;');
    assert.throws(() => P.deleteBackupFile({ rel: '' }), /Invalid relative path/);
    assert.throws(() => P.fileInfo({ rel: 'x'.repeat(401) }), /Invalid relative path/);
});

/** The text of one procedure of the setup script, up to its GO. */
function procedureText(sql, name) {
    return new RegExp(`CREATE PROCEDURE mostly_on\\.${name}\\b[\\s\\S]*?\\nGO`).exec(sql)?.[0] ?? '';
}

test('the setup script: create_folder and delete_backup_file run as sysadmin, so they call nothing else', async () => {
    //SETUP
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../sql/mostly-on-helpers.sql', import.meta.url), 'utf8');

    //SUT
    const create = procedureText(sql, 'create_folder');
    const remove = procedureText(sql, 'delete_backup_file');

    for (const [name, body] of [['create_folder', create], ['delete_backup_file', remove]]) {
        assert.ok(body, `${name} is in the script`);
        assert.doesNotMatch(body, /sp_executesql|EXEC(UTE)?\s*\(/i, `${name}: no dynamic SQL`);
        const afterHeader = body.split('\n').slice(1).join('\n');
        assert.doesNotMatch(afterHeader, /mostly_on\.(?!settings\b)\w+/, `${name}: no other Mostly-On function or procedure`);
        assert.match(body, /@rel\s+nvarchar\(400\)\r?\nAS/, `${name} takes only the relative path`);
        assert.match(body, /COLLATE Latin1_General_BIN2 LIKE N'%\[\^A-Za-z0-9_\.~@\/-\]%'/, `${name}: only the characters of safe names`);
        assert.match(body, /CHARINDEX\(N'\.\.', @r\)>0/, `${name}: no ".."`);
        assert.match(body, /NOT IN \(N'FULL', N'DIFF', N'LOG', N'DIVERGED'\)/, `${name}: only the backup type folders`);
    }
    assert.match(create, /EXECUTE @rc=master\.sys\.xp_create_subdir @path;/);
    assert.match(remove, /EXECUTE @rc=master\.sys\.xp_delete_file 0, @path;/, 'file type 0: SQL Server backups only');
    assert.match(remove, /CASE @type WHEN N'LOG' THEN N'\.trn' ELSE N'\.bak' END/, 'the extension follows the type');
});

test('the setup script: a second certificate in sysadmin signs only the two shared-folder procedures', async () => {
    //SETUP
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../sql/mostly-on-helpers.sql', import.meta.url), 'utf8');

    //SUT
    const signatures = [...sql.matchAll(/ADD SIGNATURE TO mostly_on\.(\w+) BY CERTIFICATE mostly_on_files/g)].map((m) => m[1]);

    assert.deepEqual(signatures.sort(), ['create_folder', 'delete_backup_file']);
    assert.match(sql, /AND p\.name NOT IN \(N'create_folder', N'delete_backup_file'\);/, 'mostly_on_signing signs the others');
    assert.match(sql, /ALTER SERVER ROLE sysadmin ADD MEMBER mostly_on_files;/);
    assert.match(sql, /ALTER CERTIFICATE mostly_on_files REMOVE PRIVATE KEY;/);
    assert.match(sql, /IF \(CERT_ID\(N'mostly_on_files'\) IS NOT NULL\) DROP CERTIFICATE mostly_on_files;/, 'a new run starts clean');
    assert.doesNotMatch(sql, /xp_fileexist|xp_dirtree/, 'they answer falsely without sysadmin: never used');
    assert.doesNotMatch(sql, /sysadmin ADD MEMBER mostly_on_signing/, 'the main certificate stays out of sysadmin');
});

test('the setup script: certificate subjects have no comma (SQL Server refuses them with error 15297)', async () => {
    //SETUP
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../sql/mostly-on-helpers.sql', import.meta.url), 'utf8');

    //SUT
    const subjects = [...sql.matchAll(/WITH SUBJECT=N''(.*?)''/g)].map((m) => m[1]);

    assert.equal(subjects.length, 2, 'mostly_on_signing and mostly_on_files');
    for (const s of subjects) assert.doesNotMatch(s, /[,=+<>#;"\\]/, `"${s}": no X.500 special characters`);
});

test('readiness: a new login, before the script has run, is only told to run it', () => {
    const fresh = { helper_version: null, procedures: 0, signed_procedures: 0, can_execute: 0, view_server_state: 0, view_any_definition: 0, read_msdb: 1, is_sysadmin: 0, login_name: 'mostly_on' };
    assert.deepEqual(classifyHelperStatus(fresh).problems, ['the helper procedures are not installed.']);
});

test('readiness: a backup or undo-file folder changed after setup needs the script again', () => {
    const run = { ...ready, setup_backup_root: '/var/opt/mssql/backup', setup_standby_root: null };
    const server = { sql_backup_root: '/var/opt/mssql/backup', standby_root: null };
    assert.equal(classifyHelperStatus(run, server).ready, true);
    // The folder was changed to C:\Backup in Mostly-On, but the script was not run again.
    const moved = classifyHelperStatus(run, { ...server, sql_backup_root: 'C:\\Backup' });
    assert.equal(moved.ready, false);
    assert.match(moved.problems[0], /last run with the shared backup folder \/var\/opt\/mssql\/backup, but this server's settings in Mostly-On say C:\\Backup/);
    assert.match(classifyHelperStatus(run, { ...server, standby_root: '/var/opt/mssql/standby' }).problems[0], /the default data folder as the folder for undo files/);
    // The same folder written differently is the same folder.
    const win = { ...ready, setup_backup_root: 'c:/backup\\', setup_standby_root: '\\\\FS\\Undo' };
    assert.equal(classifyHelperStatus(win, { sql_backup_root: 'C:\\Backup', standby_root: '\\\\fs\\undo' }).ready, true);
    // An older helper version has no folders to compare: only the version is reported.
    assert.deepEqual(classifyHelperStatus({ ...run, helper_version: P.HELPER_VERSION - 1, setup_backup_root: null }, server).problems.length, 1);
});

test('readiness: a sysadmin login still needs the helper procedures, but no grants', () => {
    const sa = { ...ready, is_sysadmin: 1, can_execute: 0, view_server_state: 0, read_msdb: 0, login_name: 'sa' };
    assert.equal(classifyHelperStatus(sa).ready, true);
    assert.equal(classifyHelperStatus({ ...sa, helper_version: null }).ready, false);
});

test('the setup script: its version matches, and only take_backup may touch system databases', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../sql/mostly-on-helpers.sql', import.meta.url), 'utf8');
    const version = /CREATE FUNCTION mostly_on\.helper_version\(\)[\s\S]*?RETURN (\d+);/.exec(sql);
    assert.equal(Number(version?.[1]), P.HELPER_VERSION);
    assert.match(sql, new RegExp(`helper procedures, version ${P.HELPER_VERSION}\\.`), 'the header says the same version');
    // check_database refuses system databases unless @backup=1, which only take_backup passes.
    const calls = [...sql.matchAll(/EXEC(?:UTE)? mostly_on\.check_database ([^;]*);/g)].map((m) => m[1]);
    assert.ok(calls.length >= 6);
    assert.equal(calls.filter((c) => /@backup=1/.test(c)).length, 1);
    const takeBackup = /CREATE PROCEDURE mostly_on\.take_backup[\s\S]*?\nGO/.exec(sql)[0];
    assert.match(takeBackup, /check_database @db=@db, @backup=1;/);
    assert.match(takeBackup, /DB_ID\(@db\)=1 AND @type!='FULL'/, 'master: FULL only');
});

test('the setup script: backups are compressed only where the server can, with every value a parameter', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../sql/mostly-on-helpers.sql', import.meta.url), 'utf8');
    const fn = /CREATE FUNCTION mostly_on\.backup_compression\(\)[\s\S]*?\nGO/.exec(sql)?.[0];
    assert.ok(fn, 'one function decides');
    assert.match(fn, /EngineEdition'\)\) IN \(2, 3\) AND .*SERVERPROPERTY\(N'Edition'\)\) NOT LIKE N'Web%'\) RETURN N'COMPRESSION';/, 'not Express (4) or Web');
    assert.match(fn, /RETURN N'NO_COMPRESSION';/);
    for (const proc of ['take_backup', 'tail_log']) {
        const body = new RegExp(`CREATE PROCEDURE mostly_on\\.${proc}[\\s\\S]*?\\nGO`).exec(sql)[0];
        assert.match(body, /\+mostly_on\.backup_compression\(\)\+/, `${proc} asks the function`);
        assert.doesNotMatch(body, /^\s*BACKUP (DATABASE|LOG)\b/m, `${proc}: no static BACKUP statement left`);
        assert.match(
            body,
            /EXECUTE sys\.sp_executesql @\w+, N'@db sysname, @path nvarchar\(400\), @name nvarchar\(128\), @description nvarchar\(255\)', @db=@db, @path=@path, @name=@name, @description=@description;/,
            `${proc}: the values go in as parameters`,
        );
    }
    assert.doesNotMatch(sql, /INIT, NO_COMPRESSION/, 'no backup is uncompressed on purpose any more');
});
