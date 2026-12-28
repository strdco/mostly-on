// SHARE_ACCESS=filesystem (share/filesystem.js): every call is asynchronous,
// so a slow network share never holds up the controller. existsAll() lists
// each folder once and asks about a file on its own only when it is not listed.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, closeDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as fsShare from '../../src/share/filesystem.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

const KEY = crypto.randomBytes(32);
let root;
let srv;

beforeEach(() => {
    openDb(':memory:');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-share-'));
    setEngineConfig({ publicUrl: 'http://mo.test', shareAccess: 'filesystem', backupRoot: root });
    srv = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/var/opt/mssql/backup' }), KEY);
});

afterEach(() => {
    closeDb();
    fs.rmSync(root, { recursive: true, force: true });
});

const file = (id, relPath) => ({ id, server_id: srv.id, rel_path: relPath, file_status: 'present' });

test('existsAll: present, missing, and a folder that does not exist', async () => {
    //SETUP
    await fsShare.ensureDir(srv, 'Sales/LOG');
    fs.writeFileSync(path.join(root, 'Sales/LOG/a.trn'), '');
    fs.writeFileSync(path.join(root, 'Sales/LOG/b.trn'), '');

    //SUT
    const found = await fsShare.existsAll([file(1, 'Sales/LOG/a.trn'), file(2, 'Sales/LOG/b.trn'), file(3, 'Sales/LOG/gone.trn'), file(4, 'Other/FULL/x.bak')]);

    assert.deepEqual(
        [...found],
        [
            [1, true],
            [2, true],
            [3, false],
            [4, false],
        ],
    );
});

test('exists, isFree, visibleFrom, list and remove, without blocking calls', async () => {
    //SETUP
    await fsShare.ensureDir(srv, 'Sales/FULL');
    fs.writeFileSync(path.join(root, 'Sales/FULL/x.bak'), '');
    const f = file(1, 'Sales/FULL/x.bak');

    //SUT
    const before = {
        exists: await fsShare.exists(f),
        free: await fsShare.isFree(srv, 'Sales/FULL/x.bak'),
        visible: (await fsShare.visibleFrom(f))[0].visible,
        list: await fsShare.list('Sales/FULL'),
    };
    const removed = await fsShare.remove(f);
    const again = await fsShare.remove(f);

    assert.deepEqual(before, { exists: true, free: false, visible: true, list: ['x.bak'] });
    assert.equal(removed, 'deleted');
    assert.equal(again, 'missing');
    assert.equal(await fsShare.exists(f), false);
    assert.equal(await fsShare.list('Nope'), null);
});

test('ensureDir: a backup root that does not exist is an error', async () => {
    //SETUP
    setEngineConfig({ publicUrl: 'http://mo.test', shareAccess: 'filesystem', backupRoot: path.join(root, 'not-mounted') });

    //SUT + assert
    await assert.rejects(fsShare.ensureDir(srv, 'Sales/FULL'), /does not exist on the controller/);
});

/** Stands in for getfattr and setfattr: one file with these DOS attributes (as getfattr prints them), or getfattr failing. */
function fakeAttr({ hex = null, error = null, setError = null }) {
    const set = [];
    fsShare._setForTests({
        run: async (cmd, args) => {
            if (cmd === 'getfattr') {
                if (error) throw error;
                return { stdout: `# file: ${args.at(-1)}\nuser.cifs.dosattrib=0x${hex}\n\n` };
            }
            if (setError) throw setError;
            set.push({ value: args[args.indexOf('-v') + 1], path: args.at(-1) });
            return { stdout: '' };
        },
    });
    return set;
}

const toolError = (stderr) => Object.assign(new Error('Command failed'), { code: 1, stderr });

/** Runs fn and returns the log lines it wrote at level warn. */
async function warningsOf(fn) {
    const lines = [];
    const write = process.stdout.write;
    setLogLevel('warn');
    process.stdout.write = (line) => lines.push(String(line)) > 0;
    try {
        await fn();
    } finally {
        process.stdout.write = write;
        setLogLevel('error');
    }
    return lines.filter((l) => l.includes('"level":"warn"'));
}

test('unhide: clears only the hidden attribute, and leaves a file that is not hidden alone', async (t) => {
    t.after(() => fsShare._setForTests());
    const cases = [
        { hex: '22000000', written: '0x20000000' }, // archive + hidden
        { hex: '23200000', written: '0x21200000' }, // read-only, archive and not-indexed stay
        { hex: '02000000', written: '0x80000000' }, // hidden only: normal, because 0 changes nothing
        { hex: '20000000', written: null },
        { hex: '80000000', written: null },
    ];
    for (const { hex, written } of cases) {
        //SETUP
        const set = fakeAttr({ hex });

        //SUT
        const cleared = await fsShare.unhide(file(1, 'Sales/FULL/x.bak'));

        assert.equal(cleared, written !== null, hex);
        assert.deepEqual(set, written ? [{ value: written, path: path.join(root, 'Sales/FULL/x.bak') }] : [], hex);
    }
});

test('unhide: a share without DOS attributes, or a file that is gone, is skipped without a word', async (t) => {
    t.after(() => fsShare._setForTests());
    for (const answer of ['No such attribute', 'Operation not supported', 'No such file or directory']) {
        //SETUP
        fakeAttr({ error: toolError(`getfattr: /backup/x.bak: ${answer}\n`) });
        let cleared;

        //SUT
        const warnings = await warningsOf(async () => (cleared = await fsShare.unhide(file(1, 'Sales/FULL/x.bak'))));

        assert.equal(cleared, false);
        assert.deepEqual(warnings, [], answer);
    }
});

test('unhide: a failure never throws, and is logged once', async (t) => {
    t.after(() => fsShare._setForTests());
    const failures = [
        { hex: '22000000', setError: toolError('setfattr: /backup/x.bak: Permission denied\n') },
        { error: Object.assign(new Error('spawn getfattr ENOENT'), { code: 'ENOENT' }) }, // attr is not installed
        { hex: 'zz' },
    ];
    for (const failure of failures) {
        //SETUP
        fakeAttr(failure);

        //SUT
        const warnings = await warningsOf(async () => {
            assert.equal(await fsShare.unhide(file(1, 'Sales/FULL/x.bak')), false);
            assert.equal(await fsShare.unhide(file(2, 'Sales/FULL/y.bak')), false);
        });

        assert.equal(warnings.length, 1);
    }
});
