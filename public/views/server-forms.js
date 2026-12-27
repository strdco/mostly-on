// Registering a server (a wizard: connect, name and folder, setup script) and
// editing one (the same fields, in tabs).
import { h, clear, field, formDialog, wizardDialog, tabs, badge } from '../dom.js';
import { get, post, put } from '../api.js';
import { setupBadge, shortEdition } from './servers.js';

const NAME_CHARS = /[^A-Za-z0-9_.-]/g;
const PLAIN = { spellcheck: 'false', autocorrect: 'off', autocapitalize: 'none' }; // names and paths, not prose

/**
 * A server's address as people write it, taken apart: { host, instance, port }.
 * As in SSMS: host\INSTANCE, or host,port, where the port wins over an instance name. Also host:port.
 */
export function splitAddress(text) {
    let rest = String(text).trim().replace(/^tcp:/i, '');
    let port = null;
    const withPort = /^([^,]*),\s*(\d+)$/.exec(rest) ?? /^([^:]*):(\d+)$/.exec(rest); // more than one colon: IPv6
    if (withPort) [rest, port] = [withPort[1], Number(withPort[2])];
    const [host, instance = ''] = rest.split('\\', 2).map((x) => x.trim());
    return { host, instance: port === null && instance ? instance : null, port };
}

/** A name for a new server that is not taken yet, from its address; '' when there is none to suggest. */
export function suggestName({ host, instance = null, port = 1433 }, taken = []) {
    const used = new Set(taken.map((n) => n.toLowerCase()));
    const short = /^[\d.]+$|:/.test(host) ? host : host.split('.')[0]; // an IP address stays whole
    const base = instance ? `${short}-${instance}` : short;
    const names = [base, `${base}-${port}`].map((n) => n.replace(NAME_CHARS, '-').slice(0, 64));
    return names.find((n) => n && !used.has(n.toLowerCase())) ?? '';
}

const windowsPath = (p) => /^([A-Za-z]:|\\\\)/.test(p);

/** The most common value of key(server) among servers, with the names of those that have it, or null. */
function mostCommon(servers, key) {
    const by = new Map();
    for (const s of servers) if (key(s)) by.set(key(s), [...(by.get(key(s)) ?? []), s.name]);
    const [best] = [...by].sort((a, b) => b[1].length - a[1].length);
    return best ? { value: best[0], from: best[1] } : null;
}

/**
 * The shared backup folder to suggest for a new server: the one most other servers on the same kind
 * of system use ({ value, from: their names }), else the usual one in a Linux container. Nothing for
 * a first server on Windows, where no path is usual. platform: 'Windows', 'Linux' or null (unknown).
 */
export function suggestFolder(platform, servers) {
    const windows = platform === 'Windows';
    return mostCommon(servers.filter((s) => windowsPath(s.sql_backup_root) === windows), (s) => s.sql_backup_root) ?? { value: windows ? '' : '/var/opt/mssql/backup', from: [] };
}

/** "sql1", "sql1 and sql2", "sql1, sql2 and 5 more". */
function someServers(names) {
    if (names.length < 3) return names.join(' and ');
    return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

// --- the fields, shared by both dialogs -----------------------------------------------

/** The name ends up in backup file names: only characters that are safe there. Spaces become dashes as you type. */
function nameField(value = '') {
    const input = h('input', { type: 'text', name: 'name', required: true, maxlength: 64, pattern: '[A-Za-z0-9_.\\-]{1,64}', value, ...PLAIN });
    input.addEventListener('input', () => {
        const clean = input.value.replace(/\s/g, '-').replace(NAME_CHARS, '');
        if (clean !== input.value) input.value = clean;
    });
    return { input, el: field('Display name', input, 'What Mostly-On calls this server. It is part of backup file names, so it cannot be changed while Mostly-On manages databases here.') };
}

/**
 * Host and port. A named instance goes in the host field, as in SSMS (host\INSTANCE); the port is
 * then SQL Server Browser's to tell, so its field is off. read(): what to send.
 */
function addressFields(s = {}) {
    const host = h('input', { type: 'text', name: 'host', required: true, value: s.instance_name ? `${s.host}\\${s.instance_name}` : s.host || '', ...PLAIN });
    const port = h('input', { type: 'number', name: 'port', min: 1, max: 65535, required: true, value: s.port || 1433, inputmode: 'numeric' });
    const browserHint = h('span', { hidden: true }, ' Mostly-On asks the SQL Server Browser service on that machine for the port (UDP 1434).');
    let typedPort = port.value;
    const sync = () => {
        const named = !!splitAddress(host.value).instance;
        if (named === port.disabled) return;
        if (named) typedPort = port.value;
        port.disabled = named;
        port.value = named ? '' : typedPort;
        port.placeholder = named ? 'auto' : '';
        browserHint.hidden = !named;
    };
    host.addEventListener('input', sync);
    host.addEventListener('change', () => {
        const a = splitAddress(host.value);
        host.value = a.instance ? `${a.host}\\${a.instance}` : a.host;
        sync();
        if (a.port !== null) port.value = a.port;
    });
    sync();
    return {
        el: h('div.field-row.host-port', field('Host', host, ['Name or IP address. For a named instance, add its name: ', h('span.mono', 'host\\INSTANCE'), '.', browserHint]), field('Port', port)),
        read: () => {
            const a = splitAddress(host.value);
            return a.instance ? { host: a.host, instance_name: a.instance } : { host: a.host, instance_name: '', port: a.port ?? Number(port.value) };
        },
    };
}

function loginFields({ username = '', isEdit = false, hint }) {
    return h(
        'div.field-row',
        field('SQL login', h('input', { type: 'text', name: 'username', required: true, value: username, placeholder: isEdit ? null : 'mostly_on', autocomplete: 'off', ...PLAIN }), hint),
        field(
            'Password',
            h('input', { type: 'password', name: 'password', required: !isEdit, autocomplete: 'new-password' }),
            isEdit ? 'Leave empty to keep the current one. Changing the host, port, login or connection security needs it again.' : null,
        ),
    );
}

function securityFields(s = null) {
    return [
        field('Encrypt connection', h('input', { type: 'checkbox', name: 'encrypt', checked: s ? s.encrypt : true })),
        field(
            'Trust server certificate',
            h('input', { type: 'checkbox', name: 'trust_server_cert', checked: s ? s.trust_server_cert : true }),
            'Needed for the certificate SQL Server makes for itself, which is the default. Untick it if the server has one from an authority you trust.',
        ),
    ];
}

function folderInput(value = '') {
    return h('input', { type: 'text', name: 'sql_backup_root', required: true, value, placeholder: '\\\\fileserver\\backup', ...PLAIN });
}

const defaultFolderHint = (path) => (path ? [' This server’s own default backup folder is ', h('span.mono', path), ': use it only if that is the shared folder.'] : null);

/** Folders that rarely need a value. */
function otherFolderFields(s, { backupRoot = '/backup', shareAccess = 'filesystem' }) {
    return [
        field(
            'Folder for undo files of read-only copies (optional)',
            h('input', { type: 'text', name: 'standby_root', value: s?.standby_root || '', placeholder: s?.default_data_path || '(the server’s data folder)', ...PLAIN }),
            `A path on this SQL Server. Only used by readable (STANDBY) secondaries.${s ? ' If you change it, run this server’s setup script again.' : ''}`,
        ),
        // SHARE_ACCESS=sql: Mostly-On reaches the share through SQL Server and has no path of its own.
        shareAccess === 'sql'
            ? null
            : field(
                  'Shared backup folder, as Mostly-On sees it (optional)',
                  h('input', { type: 'text', name: 'controller_backup_root', value: s?.controller_backup_root || '', placeholder: backupRoot, ...PLAIN }),
                  `Leave empty to use ${backupRoot}. Only needed if this server’s share is mounted somewhere else in the Mostly-On container.`,
              ),
    ];
}

const fold = (summary, note, ...children) => h('details.fold', h('summary', summary, h('span.small.muted', ` ${note}`)), h('div.stack', children));

// --- edit --------------------------------------------------------------------------------

/** Resolves with the saved server, or null. */
export async function editServerDialog(s) {
    const info = await get('/api/info').catch(() => ({}));
    const address = addressFields(s);
    const maxParallel = info.maxParallel ?? 2;
    const items = [
        {
            id: 'general',
            label: 'General',
            panel: h(
                'div.stack',
                nameField(s.name).el,
                field(
                    'Max concurrent backups and restores (optional)',
                    h('input', { type: 'number', name: 'max_parallel', min: 1, max: 10, step: 1, inputmode: 'numeric', value: s.max_parallel ?? '', placeholder: `${maxParallel} (default)` }),
                    `Leave empty to use the default (${maxParallel}, Settings). More wait their turn, in order. Health checks do not count, and failovers and rollbacks never wait.`,
                ),
                field('Enabled', h('input', { type: 'checkbox', name: 'enabled', checked: !!s.enabled }), 'Untick to pause all work on this server, for maintenance, without removing it.'),
            ),
        },
        {
            id: 'connection',
            label: 'Connection',
            panel: h('div.stack', address.el, loginFields({ username: s.username, isEdit: true }), h('fieldset.plain', h('legend', 'Connection security'), securityFields(s))),
        },
        {
            id: 'folders',
            label: 'Backup folders',
            panel: h(
                'div.stack',
                field('Shared backup folder, as this SQL Server sees it', folderInput(s.sql_backup_root), [
                    'The folder all servers back up to, as a path on this server.',
                    s.default_backup_path !== s.sql_backup_root ? defaultFolderHint(s.default_backup_path) : null,
                    ' If you change it, run this server’s setup script again.',
                ]),
                otherFolderFields(s, info),
            ),
        },
    ];
    return formDialog({
        title: `Edit server ${s.name}`,
        fields: tabs({ label: 'Server settings', items }),
        steady: true,
        enterSubmits: true,
        onOpen: ({ form }) => {
            // A field that stops the form from being saved may be on another tab: show that tab, so the browser can point at it.
            let shown = false;
            form.addEventListener(
                'invalid',
                (e) => {
                    if (shown) return;
                    shown = true;
                    setTimeout(() => (shown = false));
                    const panel = e.target.closest('[role=tabpanel]');
                    if (panel?.hidden) document.getElementById(panel.getAttribute('aria-labelledby')).click();
                },
                { capture: true },
            );
        },
        onSubmit: (v) => {
            const { host, port, ...rest } = v;
            return put(`/api/servers/${s.id}`, { ...rest, ...address.read() });
        },
    });
}

// --- register ----------------------------------------------------------------------------

const CREATE_LOGIN = "CREATE LOGIN mostly_on WITH PASSWORD = N'…', CHECK_EXPIRATION = OFF;";
const POLL_MS = 5000;

const setupScriptUrl = (id) => `/api/servers/${id}/setup-script`;

/** "SQL Server 2025, Express, on Ubuntu 24.04", from the connection test's answer. */
function describeServer(t) {
    const os = [t.host.distribution, t.host.platform === 'Windows' ? null : t.host.release].filter(Boolean).join(' ') || t.host.platform;
    return [t.versionName, t.edition ? shortEdition(t.edition) : null, os ? `on ${os}` : null].filter(Boolean).join(', ');
}

/**
 * The Register server wizard. It connects first, so a typo in the host, login or password shows
 * right where it was made, before anything is saved; what the server says about itself then helps
 * to fill in the rest. The last step is the setup script, without which the server is no use.
 * servers: the registered ones. Resolves with { server, another } once it is registered
 * (another: register one more), or null.
 */
export async function registerServerDialog(servers) {
    const info = await get('/api/info').catch(() => ({}));
    let connection = null; // what step 1 connected with
    let server = null; // once registered
    let another = false;

    // 1. Connect
    const address = addressFields();
    const usual = mostCommon(servers, (s) => s.username);
    const connect = {
        label: 'Connect',
        fields: [
            address.el,
            loginFields({ username: usual?.value ?? '', hint: usual ? `Filled in as on ${someServers(usual.from)}.` : 'One made for Mostly-On, without any permissions.' }),
            fold(
                'No login yet?',
                'How to create one',
                h('p', 'Have a sysadmin run this on the server, in SSMS for example, with a password of your own:'),
                h('pre.code-block', CREATE_LOGIN),
                h('p', 'Give it no permissions or roles. The setup script, in the last step, gives it the few it needs.'),
            ),
            fold('Connection security', 'The defaults work for most servers', securityFields()),
        ],
        submitLabel: 'Connect',
        busyText: () => `Connecting to ${address.read().host}…`,
        onSubmit: async (v) => {
            const { host, port, ...rest } = v;
            const payload = { ...rest, ...address.read() };
            const test = await post('/api/servers/test-connection', payload);
            if (!test.ok) throw new Error(test.error);
            connection = { payload, test };
        },
    };

    // 2. Name and folder
    const name = nameField();
    const folder = folderInput();
    const found = h('div', { id: 'register-found' });
    const folderHint = h('span');
    // A suggestion follows the connection (going back may change it), until someone types their own.
    const typed = new Set();
    for (const input of [name.input, folder]) input.addEventListener('input', () => typed.add(input));
    const suggest = (input, value) => {
        if (!typed.has(input) || !input.value) input.value = value;
    };
    const details = {
        label: 'Name and folder',
        back: true,
        fields: [
            found,
            name.el,
            field('Shared backup folder, as this SQL Server sees it', folder, folderHint),
            fold('Other folders', 'Rarely needed', otherFolderFields(null, info)),
        ],
        submitLabel: 'Register',
        busyText: 'Registering…',
        onShow: () => {
            const { payload, test } = connection;
            clear(found).append(h(`div.callout.${test.problem ? 'warn' : 'ok'}`, h('strong', 'Connected. '), test.problem ?? `${describeServer(test)}.`));
            suggest(name.input, suggestName({ host: payload.host, instance: payload.instance_name || null, port: payload.port }, servers.map((s) => s.name)));
            const f = suggestFolder(test.host.platform, servers);
            suggest(folder, f.value);
            clear(folderHint).append(
                'The one folder all your SQL Servers back up to, so each can restore what the others backed up, as a path on this server. ',
                f.from.length ? `Filled in as on ${someServers(f.from)}.` : test.host.platform === 'Windows' ? 'Usually a network share, not a folder on this server’s own disk.' : '',
                ...((test.defaultBackupPath !== f.value && defaultFolderHint(test.defaultBackupPath)) || []),
            );
        },
        onSubmit: async (v, { settle }) => {
            server = await post('/api/servers', { ...connection.payload, ...v, enabled: true });
            settle({ server, another: false });
        },
    };

    // 3. Setup script
    const state = h('div', { 'aria-live': 'polite' });
    const checkText = h('span.muted.busy-text', { role: 'status' });
    const checkNow = h('button', { type: 'button' }, 'Check now');
    const finish = h('button', { type: 'button' }, 'Finish later');
    const download = () => h('a.button.primary', { href: setupScriptUrl(server.id), download: '' }, 'Download setup script');
    const ready = () => !!(server.health?.ok && server.health.setup?.ready);
    let drawn = null;
    const draw = () => {
        const hh = server.health;
        checkNow.hidden = ready();
        finish.textContent = ready() ? 'Go to server' : 'Finish later';
        finish.classList.toggle('primary', ready());
        // Redrawn only when something changed: it is read out, and the download link may have the focus.
        const now = JSON.stringify([ready(), hh?.ok, hh?.error, hh?.setup?.problems]);
        if (now === drawn) return;
        drawn = now;
        const hadFocus = state.contains(document.activeElement);
        if (ready()) {
            checkText.textContent = '';
            clear(state).append(
                h('div.callout.ok', h('p', h('strong', `${server.name} is ready. `), 'Its setup script has been run.')),
                h('p', 'Next, choose which of its databases Mostly-On backs up: they are on the ', h('strong', 'Overview'), ', under ', h('strong', 'Not managed'), '. Or have it manage all of them, on the server’s page, under ', h('strong', 'Automatic management'), '.'),
            );
            if (hadFocus) finish.focus(); // the download link is gone
            return;
        }
        clear(state).append(
            h('p', h('strong', server.name), ' is registered. Before Mostly-On can back up or restore there, a sysadmin has to run its setup script once.'),
            h(
                'ol.steps-list',
                hh && !hh.ok ? h('li', 'Make sure Mostly-On can connect. It could not: ', h('span.mono', String(hh.error).replace(/\.$/, '')), '.') : null,
                h('li', h('p', 'Download the script. The folder and the login ', h('strong', server.username), ' are filled in.'), h('p', download())),
                h('li', 'Run it on ', h('strong', server.name), ' as a sysadmin, in SSMS or sqlcmd. Running it again later is always safe.'),
                h('li', 'Wait here: this window tells you when it has worked, within a minute or so.'),
            ),
            // Run before, but not good enough: an older version, or for another folder.
            ...(hh?.setup && hh.setup.version != null
                ? [h('p.setup-problem', ...[setupBadge(hh.setup)].flat(3), ' The script was run on this server before, but has to be run again.')]
                : [h('p.setup-problem', badge('waiting for the setup script', 'warn'))]),
        );
    };
    let timer = null;
    const update = (s) => {
        server = s;
        draw();
    };
    checkNow.addEventListener('click', async () => {
        if (checkNow.getAttribute('aria-disabled') === 'true') return;
        checkNow.setAttribute('aria-disabled', 'true');
        checkText.textContent = 'Checking…';
        try {
            update(await post(`/api/servers/${server.id}/check`));
            checkText.textContent = ready() ? '' : 'Not yet: the script has not been run, or did not finish.';
            if (ready()) finish.focus();
        } catch (err) {
            checkText.textContent = err.message;
        } finally {
            checkNow.removeAttribute('aria-disabled');
        }
    });
    const setup = {
        label: 'Setup script',
        fields: state,
        onShow: () => {
            draw();
            timer = setInterval(() => {
                if (ready()) return clearInterval(timer);
                get(`/api/servers/${server.id}`).then((s) => !ready() && update(s), () => {});
            }, POLL_MS);
            return ready() ? finish : state.querySelector('a.button');
        },
        footer: ({ close }) => {
            finish.addEventListener('click', close);
            const more = h('button', { type: 'button', onclick: () => { another = true; close(); } }, 'Register another');
            return [finish, checkNow, more, checkText];
        },
    };

    const result = await wizardDialog({ title: 'Register server', steps: [connect, details, setup] });
    clearInterval(timer);
    return result && { server, another };
}
