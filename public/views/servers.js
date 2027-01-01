import { h, clear, dataTable, badge, tipBadge, formDialog, field, toast, ago, tooltip, timeTag, formatBytes } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { stateText, stateBadge, chainBadge, patchBadge, databaseLink, sizeLimitChip } from './overview.js';
import { encryptionChip, encryptionCell } from './certificate.js';
import { spaceLevel, spaceShort, fullSoon, dbSize, SPACE_RULE, VOLUME_RULE } from './space.js';
import { historyPanel } from './activity.js';
import { webhookPanel } from './webhook.js';
import { registerServerDialog, editServerDialog } from './server-forms.js';

/** host:port, or host\INSTANCE for a named instance. */
export function serverAddress(s) {
    return s.instance_name ? `${s.host}\\${s.instance_name}` : `${s.host}:${s.port}`;
}

/**
 * Where a server runs, from its last health check (inspect.js hostOf()):
 * { short: 'Linux container' | 'Linux' | 'Windows' ..., long: 'Ubuntu 24.04, in a container' }, or null.
 * Whether it is in a container is left out while unknown (host.container null).
 */
export function platformOf(host) {
    if (!host?.platform) return null;
    const os = host.platform === 'Windows' ? host.distribution || 'Windows' : [host.distribution, host.release].filter(Boolean).join(' ') || host.platform;
    return {
        short: host.container ? `${host.platform} container` : host.platform,
        long: host.container ? `${os}, in a container (Docker, Kubernetes or similar)` : host.container === false ? `${os}, not in a container` : os,
    };
}

/**
 * The Servers list's version, short: '2025' and the CU chip, with the full version in its tooltip,
 * or '2025 17.0.5065.9' while the chip is unknown.
 */
function versionCell(s) {
    if (!s.product_version) return '–';
    const year = (s.health?.info?.versionName || '').replace(/^SQL Server /, '');
    return s.patch ? [`${s.patch.year} `, patchBadge(s, { withBuild: true })] : `${year} ${s.product_version}`.trim();
}

/**
 * SQL Server's edition in a word or two, for the Servers list: 'Express', 'Enterprise Dev.'.
 * Without the architecture, the licensing and "with Advanced Services"; the server's page has it in full.
 */
export function shortEdition(edition) {
    if (!edition) return '–';
    return edition
        .replace(/\s*\([^)]*\)|:.*$/g, '')
        .replace(/ with Advanced Services/i, '')
        .replace(/ Edition\b/i, '')
        .replace(/(\S) Developer$/, '$1 Dev.')
        .replace(/(\S) Evaluation$/, '$1 Eval.')
        .trim();
}

/**
 * What to do about a container without a host name of its own, or null. Docker then uses the
 * first 12 hex digits of the container's ID, so the name changes when the container is recreated.
 * Only a tip: nothing in Mostly-On depends on the name, so there is no alert.
 */
export function hostNameTip(s) {
    const host = s.health?.info?.host;
    if (!host?.container || !/^[0-9a-f]{12}$/i.test(host.name ?? '')) return null;
    const example = /^[a-z][a-z0-9-]{0,14}$/i.test(s.name) ? s.name : 'sql1';
    return (
        `This container has no host name of its own, so it was given a random one (${host.name}). That name changes each time the container is recreated, for example when you update SQL Server. ` +
        `Mostly-On and its backups are not affected, but other tools may take it for a new server. To fix it, give it a fixed host name, for example "hostname: ${example}" in its compose file, and recreate the container.`
    );
}

/** platformOf() as a tag with the details in its tooltip: neutral, or amber with a hostNameTip(). */
function platformTag(s) {
    const p = platformOf(s.health?.info?.host);
    if (!p) return '–';
    const tip = hostNameTip(s);
    return tipBadge(p.short, tip ? 'warn' : '', tip ? `${p.long}. ${tip}` : p.long);
}

/** The server page's Platform line. */
function platformCell(s) {
    const tip = hostNameTip(s);
    return [platformOf(s.health?.info?.host)?.long ?? '–', tip && [' ', tipBadge('no fixed host name', 'warn', tip)]];
}

const RUN_SETUP = "Download this server's setup script (the Setup button at the top of its page) and have a sysadmin run it. Running it again is always safe.";

/** The setup state as a chip whose tooltip says why and what to do. */
export function setupBadge(setup) {
    if (!setup) return badge('setup not checked yet');
    if (setup.ready) {
        return tipBadge(`up-to-date (v${setup.version})`, 'ok', 'The setup script has been run: the signed helper procedures in master are current, and the login has permissions.');
    }
    if (setup.version == null) {
        return tipBadge('setup required', 'err', `Mostly-On cannot manage this server yet: the setup script hasn't been run on this server. ${RUN_SETUP}`);
    }
    const why = (setup.problems || []).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
    return tipBadge('out of date', 'err', `${why || 'The helper procedures on this server are older than the current version of Mostly-On.'} Mostly-On cannot manage this server. ${RUN_SETUP}`);
}

/** SHARE_ACCESS=sql: whether this SQL Server reaches the shared backup folder (its last health check). */
function shareAccessBadge(s, hh) {
    if (!hh?.ok) return badge('unknown while the server is unreachable');
    if (!hh.share) return badge(hh.setup?.ready ? 'not checked yet' : 'unknown until the setup script is run');
    if (hh.share.reachable === null) return badge(`not checked: ${hh.share.error}`, 'warn');
    if (hh.share.reachable) return badge(sameFolder(hh.share.root ?? '', s.sql_backup_root) ? 'reachable' : `reachable (${hh.share.root})`, 'ok');
    // An empty folder where the share should be: an unmounted share, most likely.
    if (hh.share.missing) return badge(`not mounted? ${hh.share.missing} not found in ${hh.share.root}`, 'err');
    return badge(`not reachable (${hh.share.root})`, 'err');
}

export function healthBadge(s) {
    if (!s.enabled) return badge('disabled');
    if (!s.health) return badge('unknown');
    return s.health.ok ? badge('reachable', 'ok') : badge('unreachable', 'err');
}

export function serversView() {
    let list;
    let timer;
    async function load() {
        const servers = await get('/api/servers');
        clear(list).append(
            dataTable({
                caption: 'Registered SQL Server instances',
                rows: servers,
                empty: 'No servers registered yet.',
                columns: [
                    { label: 'Server', header: true, cell: (s) => h('a', { href: `#/servers/${s.id}` }, s.name) },
                    { label: 'Address', cell: (s) => h('span.mono', serverAddress(s)) },
                    { label: 'Status', cell: (s) => [healthBadge(s), s.health?.setup && !s.health.setup.ready ? [' ', setupBadge(s.health.setup)] : null] },
                    { label: 'Encryption', cell: encryptionChip },
                    { label: 'Version', cell: versionCell },
                    { label: 'Edition', cell: (s) => h('span.nowrap', shortEdition(s.edition)) },
                    { label: 'Platform', cell: (s) => platformTag(s) },
                    // User databases; master, model and msdb are on every server.
                    { label: 'Databases', num: true, cell: (s) => (s.health?.ok ? String(s.health.databases.filter((d) => !isSystem(d)).length) : '–') },
                    {
                        label: 'Automatic',
                        cell: (s) => {
                            if (!s.auto_manage) return h('span.muted', 'off');
                            const to = servers.find((x) => x.id === s.ship_to_server_id);
                            return tipBadge(
                                to ? `on → ${to.name}` : 'on',
                                '',
                                `${s.name} manages its databases automatically: new user databases are managed by themselves, and dropped ones stop being managed. ` +
                                    (to ? `New databases in FULL recovery are log shipped to ${to.name}.` : 'New databases are backed up only.'),
                            );
                        },
                    },
                    { label: 'Checked', cell: (s) => ago(s.health?.checkedAt) },
                ],
            }),
        );
    }
    return {
        async render(el) {
            list = h('div');
            el.append(
                h('h1', 'Servers'),
                h(
                    'div.actions',
                    h(
                        'button.primary',
                        {
                            type: 'button',
                            onclick: async () => {
                                let r;
                                do {
                                    r = await registerServerDialog(await get('/api/servers').catch(() => []));
                                    if (r) load().catch(() => {});
                                } while (r?.another);
                                if (r) location.hash = `#/servers/${r.server.id}`;
                            },
                        },
                        'Register server',
                    ),
                ),
                list,
            );
            await load();
        },
        onEvent(evt) {
            if (evt.type !== 'server.health') return;
            clearTimeout(timer);
            timer = setTimeout(load, 300);
        },
    };
}

/**
 * "Fail over databases…", always shown so it can be found. Greyed out (reason
 * in a tooltip) when the server is the primary of no log-shipped database,
 * when it is unreachable, or when none of its primaries has a working
 * secondary anywhere.
 */
function failoverButton(s, targets, primaryCount) {
    const blocker = !primaryCount
        ? `${s.name} is not the primary of any log-shipped database, so there is nothing to fail over. Databases fail over from the server that is their primary.`
        : !targets
          ? null
          : !targets.from.reachable
            ? `${s.name} is unreachable. A failover without data loss needs it: fail each database over from its own page instead.`
            : !targets.targets.length
              ? `None of the databases whose primary is ${s.name} has a working secondary on another server.`
              : null;
    const button = h('button.primary', { type: 'button', 'aria-disabled': blocker ? 'true' : null }, 'Fail over databases…');
    const tip = blocker ? tooltip(button, blocker) : null;
    button.addEventListener('click', async () => {
        if (tip) return tip.show();
        try {
            const r = await switchoverDialog(s, targets);
            if (r?.operation) toast(`Failover of the databases started (operation #${r.operation.id})`, 'ok');
        } catch (err) {
            toast(err.message, 'err');
        }
    });
    return [button, tip?.tip];
}

/** Pick a target server; every database with a working secondary there moves, the rest stay. */
async function switchoverDialog(s, targets) {
    const opts = targets?.targets ?? [];
    const preferred = opts.find((t) => t.reachable) ?? opts[0];
    const target = h(
        'select',
        { name: 'to_server_id' },
        opts.map((t) =>
            h(
                'option',
                { value: t.id, selected: t === preferred, disabled: !t.reachable },
                `${t.name}: ${t.covers} of ${targets.total} database${targets.total === 1 ? '' : 's'}${t.reachable ? '' : ' (unreachable)'}`,
            ),
        ),
    );
    const planId = `plan-${Math.random().toString(36).slice(2, 9)}`;
    const plan = h('div', { id: planId, role: 'status', 'aria-live': 'polite' });
    target.setAttribute('aria-describedby', planId);
    const load = async () => {
        plan.replaceChildren(h('p.muted', 'Checking…'));
        try {
            const p = await get(`/api/servers/${s.id}/switchover-plan?to=${target.value}`);
            const moving = p.databases.filter((d) => d.moves);
            const staying = p.databases.filter((d) => !d.moves);
            // Native replaceChildren() would render null as the text "null"; filter it out.
            plan.replaceChildren(...[
                h('p', `${moving.length} database${moving.length === 1 ? '' : 's'} move${moving.length === 1 ? 's' : ''} to ${p.to.name}, one at a time, each with a tail-log backup so nothing is lost; ${s.name} becomes its secondary. If one fails, the rest wait until you resume.`),
                h('ul', moving.map((d) => h('li', d.name, ' ', badge(`moves to ${p.to.name}`, 'ok'), d.note ? h('div.small.warn-text', d.note) : null))),
                staying.length
                    ? h(
                          'div.callout.warn',
                          h('strong', `${staying.length} database${staying.length === 1 ? ' stays' : 's stay'} on ${s.name}`),
                          ` and will be unavailable if ${s.name} is down. To move ${staying.length === 1 ? 'it' : 'them'} too, run this again with another server, or fail over from the database's own page.`,
                          h('ul', staying.map((d) => h('li', `${d.name}: ${d.problem}`))),
                      )
                    : null,
            ].filter((x) => x !== null));
        } catch (err) {
            plan.replaceChildren(h('p.error-text', err.message));
        }
    };
    target.addEventListener('change', load);
    load();
    return formDialog({
        title: `Fail over databases from ${s.name}`,
        fields: [
            field('Move them to', target, 'Only servers that hold a working secondary of at least one of these databases are listed.'),
            plan,
            field(`Type ${s.name} to confirm`, h('input', { type: 'text', name: 'confirm', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false' })),
        ],
        submitLabel: 'Fail over',
        danger: true,
        enterSubmits: true,
        onSubmit: (v) => post(`/api/servers/${s.id}/switchover`, { to_server_id: Number(v.to_server_id), confirm: v.confirm }),
    });
}

/** "Remove": greyed out (focusable, reason in a tooltip) while the server is still in use. */
function removeButton(s) {
    const button = h('button.danger', { type: 'button', 'aria-disabled': s.remove_blocker ? 'true' : null }, 'Remove');
    const tip = s.remove_blocker ? tooltip(button, `${s.name} cannot be removed yet. ${s.remove_blocker}`) : null;
    button.addEventListener('click', async () => {
        if (tip) return tip.show();
        const ok = await formDialog({
            title: `Remove server ${s.name}?`,
            fields: [
                h('p', `Mostly-On stops connecting to ${s.name} and no longer lists it. Nothing on the SQL Server is changed.`),
                h('p.muted', `Backups ${s.name} took stay usable until retention removes them. To use it again later, register a server under the same name.`),
            ],
            submitLabel: 'Remove',
            danger: true,
            onSubmit: () => del(`/api/servers/${s.id}`),
        });
        if (ok) location.hash = '#/servers';
    });
    return [button, tip?.tip];
}

/** master, model or msdb (by the id the server reports). */
const isSystem = (d) => d?.databaseId != null && [1, 3, 4].includes(d.databaseId);

const SPACE_WORDS = { ok: 'enough', warn: 'low', err: 'very low' };

/** Free space as a badge: green, amber or red against the limits (public/views/space.js). */
function spaceBadge(v, rule = SPACE_RULE) {
    const level = spaceLevel(v);
    const text = `${spaceShort(v)}${fullSoon(v)}`;
    return tipBadge(text, level ?? '', `${v.daysLeft == null ? `Free space is ${SPACE_WORDS[level] ?? 'unknown'}` : `This volume is${fullSoon(v).slice(1)} at the rate it has grown lately`}. ${rule}`);
}

/** Whether the shared backup folder has room, or why that is unknown: for its row in the Disk space table. */
function shareBadge(s, hh, shareAccess) {
    if (shareAccess === 'sql') return shareAccessBadge(s, hh);
    const v = s.share;
    if (!v) return badge('not checked yet');
    if (v.reachable === false && v.missing) {
        // An empty folder where the share should be: its free space would be that of another disk.
        return tipBadge('not mounted?', 'err', `Mostly-On sees the folder ${v.path}, but not ${v.missing} in it, where it has written backups. The share is probably not mounted.`);
    }
    if (!v.total) return tipBadge('unknown', 'warn', `Mostly-On cannot read the free space of ${v.path}${v.error ? `: ${v.error}` : '.'}`);
    return spaceBadge(v);
}

/**
 * Free space where this server's backups go, and where it keeps database files: one row for the
 * shared backup folder, then one per volume (on Linux, per folder).
 */
function diskSpaceSection(s, hh, shareAccess) {
    const names = (list) => (list.length > 6 ? `${list.slice(0, 6).join(', ')}, and ${list.length - 6} more` : list.join(', '));
    const share = shareAccess === 'sql' ? null : s.share;
    const rows = [
        { mount: s.sql_backup_root, total: share?.total ?? null, free: share?.free ?? null, backups: true },
        ...((hh?.ok && hh.volumes) || []),
    ];
    const missing = !hh?.ok
        ? 'The volumes with database files are not available while the server is unreachable.'
        : !hh.volumes
          ? 'Mostly-On cannot read the free space of the volumes with database files yet. It needs the VIEW SERVER STATE permission, which the setup script grants.'
          : null;
    return [
        dataTable({
            caption: 'Disk space',
            rows,
            rowClass: (v) => ({ warn: 'row-warn', err: 'row-err' })[spaceLevel(v)] ?? null,
            columns: [
                { label: 'Folder or volume', header: true, cell: (v) => h('span.mono', v.mount) },
                { label: 'Used for', cell: (v) => (v.backups ? 'Backups: the shared backup folder, as this server sees it' : `Databases: ${names(v.databases)}`) },
                { label: 'Size', num: true, cell: (v) => (v.total ? formatBytes(v.total) : '') },
                { label: 'Free', cell: (v) => (v.backups ? shareBadge(s, hh, shareAccess) : spaceBadge(v, VOLUME_RULE)) },
            ],
        }),
        missing ? h('p.small.muted', missing) : null,
    ];
}

/** SQL Server lets only some people into the database (user_access_desc): rare, so shown only then. */
function accessBadge(d) {
    if (!d?.userAccess || d.userAccess === 'MULTI_USER') return null;
    return d.userAccess === 'SINGLE_USER'
        ? tipBadge('single user', 'warn', 'Only one connection at a time can use this database (SINGLE_USER). To let everyone in again, run ALTER DATABASE … SET MULTI_USER.')
        : tipBadge('restricted', 'warn', 'Only administrators and database owners can use this database (RESTRICTED_USER). To let everyone in again, run ALTER DATABASE … SET MULTI_USER.');
}

/** A managed copy that is missing, out of sync or no longer kept up to date, or any database close to its size limit. */
const needsAttention = (x, hh) => !!x.live?.sizeLimit || !!x.role && ((hh?.ok && !x.live) || x.role.role === 'diverged' || (x.role.role === 'secondary' && ['broken', 'needs_reseed'].includes(x.role.chain_state)));

/**
 * Every user database on the server, managed or not, by name: the first 25, with a
 * toggle for the rest, so ones that need attention come first. Managed ones
 * (roles) link to their page and show their role; the rest say "unmanaged".
 * State and recovery model come from the server's last health check.
 */
function serverDatabasesTable(roles, hh, serverName) {
    const key = (name) => name.toLowerCase(); // SQL Server names ignore case by default
    const live = new Map((hh?.ok ? hh.databases : []).map((d) => [key(d.name), d]));
    const rows = roles.map((r) => ({ name: r.database_name, role: r, live: live.get(key(r.database_name)) ?? null }));
    const managed = new Set(rows.map((x) => key(x.name)));
    for (const d of live.values()) if (!managed.has(key(d.name))) rows.push({ name: d.name, role: null, live: d });
    // System databases (master, model, msdb) after the others.
    rows.sort((a, b) => Number(needsAttention(b, hh)) - Number(needsAttention(a, hh)) || Number(isSystem(a.live)) - Number(isSystem(b.live)) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    // A primary is only a primary while it ships to a secondary; without one it is backed up only.
    const roleText = (r) =>
        r.backup_only_server_id != null || (r.role === 'primary' && !r.secondary_names)
            ? 'backups only'
            : r.role === 'diverged'
              ? 'old primary, out of sync'
              : r.role === 'secondary' && r.restore_delay_minutes > 0
                ? 'secondary (delayed)'
                : r.role;
    // A secondary: its shipping state. A primary with secondaries: "shipping", so it
    // stands apart from a primary that is backed up only (no secondaries yet).
    const shippingCell = (r) => {
        if (r?.role === 'secondary') return chainBadge(r);
        if (r?.role === 'primary' && r.secondary_names) return tipBadge('shipping', 'ok', `Log shipped to ${r.secondary_names}. Each secondary's own state is on the database's page.`);
        return '';
    };
    const roleBadge = (r) => (r ? badge(roleText(r), r.role === 'diverged' ? 'err' : '') : badge('unmanaged'));
    const stateCell = ({ role, live: d }) => {
        if (!d) return hh?.ok ? badge('not found', 'err') : badge('unknown');
        if (role) return stateBadge(d, role.role);
        return badge(stateText(d, d.state === 'RESTORING' ? 'secondary' : 'primary'), d.state === 'ONLINE' || d.state === 'RESTORING' ? 'ok' : 'warn');
    };
    return dataTable({
        caption: 'Databases on this server',
        rows,
        limit: 25,
        empty: hh?.ok ? 'No databases on this server.' : 'Not available while the server is unreachable.',
        columns: [
            {
                label: 'Database',
                header: true,
                cell: (x) => [x.role ? databaseLink({ id: x.role.database_id, name: x.name, description: x.role.database_description }) : x.name, isSystem(x.live) ? [' ', badge('system')] : null],
            },
            { label: 'Role', cell: (x) => roleBadge(x.role) },
            { label: 'Shipping', cell: (x) => shippingCell(x.role) },
            { label: 'State', cell: (x) => [stateCell(x), ' ', accessBadge(x.live)] },
            { label: 'Recovery model', cell: (x) => x.live?.recoveryModel ?? '' },
            { label: 'Data size', num: true, cell: (x) => [sizeLimitChip(x.live, serverName), ' ', dbSize(x.live?.dataBytes)] },
            { label: 'Log size', num: true, cell: (x) => dbSize(x.live?.logBytes) },
        ],
    });
}

/** The same folder, trailing separators aside (Windows paths ignore case). */
function sameFolder(a, b) {
    const key = (p) => {
        const t = String(p).replace(/[\\/]+$/, '');
        return /^([A-Za-z]:|\\\\)/.test(p) ? t.toLowerCase() : t;
    };
    return key(a) === key(b);
}

/**
 * The server's own default backup folder (SQL Server's setting, read at each
 * health check). Mostly-On never uses it, and never changes the shared backup
 * folder to match it: when the two differ, a note says which one it uses.
 */
function defaultBackupPathCell(s) {
    if (!s.default_backup_path) return '–';
    return [
        h('span.mono', s.default_backup_path),
        sameFolder(s.default_backup_path, s.sql_backup_root)
            ? null
            : h('div.small.muted', 'SQL Server’s own default, for backups taken outside Mostly-On (in SSMS, for example). Mostly-On always uses the shared backup folder (Disk space, below).'),
    ];
}

/** "A, B, C and 9 more": database names for a dialog, without a wall of text. */
function someNames(names, max = 8) {
    if (names.length <= max) return names.join(', ');
    return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/** What automatic management does on this server, in a sentence or two (the switch says whether it is on). */
function autoManageText(s, servers, dropAfter) {
    if (!s.auto_manage) return `New databases on ${s.name} appear on the Overview as not managed, and you manage each one yourself.`;
    const target = servers.find((x) => x.id === s.ship_to_server_id);
    return (
        `Mostly-On manages the user databases on ${s.name} by itself, a minute after they appear, and stops managing one that has been gone for ${dropAfter} minutes. ` +
        (target ? `New databases in FULL recovery are log shipped to ${target.name}.` : 'New databases are backed up only: no server is set to log ship them to.')
    );
}

/**
 * Turns automatic management on, or changes the server new databases are log
 * shipped to, after showing what that does now. Resolves with the saved
 * result, or null if cancelled.
 */
async function autoManageDialog(s, servers, dropAfter) {
    const others = servers.filter((x) => x.id !== s.id && x.enabled && !x.removed_at);
    const target = h(
        'select',
        { name: 'ship_to_server_id' },
        h('option', { value: '' }, 'None: back them up only'),
        others.map((x) => h('option', { value: String(x.id), selected: x.id === s.ship_to_server_id }, x.name)),
    );
    const preview = h('div.callout.note', { 'aria-live': 'polite', hidden: true });
    let seq = 0;
    async function update() {
        const mine = ++seq;
        const p = await get(`/api/servers/${s.id}/auto-manage-preview${target.value ? `?ship_to=${target.value}` : ''}`).catch(() => null);
        if (mine !== seq || !p) return;
        const lines = [];
        if (p.would_manage.length) lines.push(`Mostly-On also starts managing the ${p.would_manage.length} user database${p.would_manage.length === 1 ? '' : 's'} on ${s.name} it does not manage yet: ${someNames(p.would_manage)}.`);
        if (p.paired) {
            lines.push(
                `${p.paired.name} will be configured to log ship back to ${s.name} in case of a failover.` +
                    (p.paired.would_manage.length ? ` Mostly-On also starts managing its ${p.paired.would_manage.length} user database${p.paired.would_manage.length === 1 ? '' : 's'}: ${someNames(p.paired.would_manage)}.` : ''),
            );
        }
        clear(preview).append(...lines.map((t) => h('p', t)));
        preview.hidden = !lines.length;
    }
    target.addEventListener('change', update);
    const res = await formDialog({
        title: s.auto_manage ? `Log shipping of new databases on ${s.name}` : `Manage databases on ${s.name} automatically?`,
        fields: [
            s.auto_manage
                ? null
                : h(
                      'p',
                      `For servers where databases come and go (one per customer, say). A user database is managed a minute after it appears. One that has been gone for ${dropAfter} minutes (Settings) ` +
                          'is no longer managed: its copies on secondaries are dropped, and its backups are kept until retention removes them. System databases, and databases you stopped managing yourself, are left alone.',
                  ),
            field(
                'Log ship new databases to',
                target,
                'Only databases in FULL recovery. Others are backed up on this server only. To have new databases in FULL recovery, set the model database to FULL recovery.',
            ),
            preview,
        ].filter((x) => x !== null),
        submitLabel: s.auto_manage ? 'Save' : 'Turn on',
        onOpen: () => update(),
        onSubmit: (v) => put(`/api/servers/${s.id}/auto-manage`, { auto_manage: true, ship_to_server_id: v.ship_to_server_id ? Number(v.ship_to_server_id) : null }),
    });
    if (res) toast(res.paired ? `Saved. ${res.paired} now log ships its new databases to ${s.name}.` : 'Saved', 'ok');
    return res;
}

/** The on/off switch for automatic management, its explanation, and (while on) a button to change the target. */
function autoManageSection(s, servers, dropAfter, reload) {
    const id = `am-${s.id}`;
    const sw = h('input.switch', { type: 'checkbox', switch: true, role: 'switch', id, checked: s.auto_manage, 'aria-describedby': `${id}-hint` });
    sw.addEventListener('change', async () => {
        sw.disabled = true;
        try {
            if (sw.checked) {
                if (!(await autoManageDialog(s, servers, dropAfter))) sw.checked = false; // cancelled
            } else {
                await put(`/api/servers/${s.id}/auto-manage`, { auto_manage: false });
                toast(`${s.name} no longer manages its databases automatically`, 'ok');
            }
        } catch (err) {
            sw.checked = !sw.checked;
            toast(err.message, 'err');
        } finally {
            sw.disabled = false;
        }
        reload();
    });
    return h(
        'section.panel',
        h('div.setting-switch', sw, h('label', { for: id }, 'Manage databases automatically'), h('span.hint', { id: `${id}-hint` }, autoManageText(s, servers, dropAfter))),
        s.auto_manage
            ? h('p.auto-target', h('button', { type: 'button', onclick: async () => { if (await autoManageDialog(s, servers, dropAfter)) reload(); } }, 'Change where new databases are shipped'))
            : null,
    );
}

/** Downloads the setup script. In the colour of the warning below it while the script has to be run. */
function setupButton(s) {
    const setup = s.health?.setup;
    const link = h(setup && !setup.ready ? 'a.button.attention' : 'a.button', { href: `/api/servers/${s.id}/setup-script`, download: '' }, 'Setup');
    return [link, tooltip(link, "Downloads this server's setup script, for a sysadmin to run on it. Running it again is always safe.").tip];
}

/** What the server is, at a glance; the rest (paths, limits) behind "Show more…". more: { open }, kept across re-renders. */
function factsPanel(s, info, more) {
    const hh = s.health;
    const label = h('span.more-label', more.open ? 'Show less' : 'Show more…');
    const seen = s.last_seen_at ? h('span.muted', ` ${hh?.ok ? 'checked' : 'last seen'} ${ago(s.last_seen_at)}`) : null;
    return h(
        'section.panel.server-facts',
        h(
            'dl.kv',
            h('dt', 'Status'), h('dd', healthBadge(s), hh?.setup ? [' ', setupBadge(hh.setup)] : null, seen),
            h('dt', 'Address'), h('dd.mono', serverAddress(s)),
            h('dt', 'Version'), h('dd', s.product_version ? [`${hh?.info?.versionName || ''} (${s.product_version}) `, patchBadge(s)] : '–'),
            h('dt', 'Edition'), h('dd', s.edition || '–'),
            h('dt', 'Platform'), h('dd', platformCell(s)),
            h('dt', 'Encryption'), h('dd', encryptionCell(s)),
        ),
        h(
            'details.fold',
            {
                open: more.open,
                ontoggle: (e) => {
                    more.open = e.target.open;
                    label.textContent = more.open ? 'Show less' : 'Show more…';
                },
            },
            h('summary', label, h('span.small.muted', ' Login, limits and default folders')),
            h(
                'dl.kv',
                h('dt', 'SQL login'), h('dd', h('span.mono', s.username)),
                h('dt', 'Backups and restores'),
                h('dd', s.work ? `At most ${s.work.limit} at a time${s.max_parallel == null ? ' (default)' : ''}: ${s.work.running} running now${s.work.waiting ? `, ${s.work.waiting} waiting` : ''}` : '–'),
                h('dt', 'Default data folder'), h('dd.mono', s.default_data_path || '–'),
                h('dt', 'Default log folder'), h('dd.mono', s.default_log_path || '–'),
                h('dt', 'Default backup folder'), h('dd', defaultBackupPathCell(s)),
                // SHARE_ACCESS=sql: Mostly-On has no path of its own to the shared backup folder.
                info.shareAccess === 'sql'
                    ? null
                    : [
                          h('dt', 'Shared backup folder, in Mostly-On'),
                          h('dd', h('span.mono', s.controller_backup_root || (info.backupRoot ?? 'BACKUP_ROOT')), s.controller_backup_root ? null : ' (default)'),
                      ],
            ),
        ),
    );
}

export function serverDetailView(id) {
    let root;
    let timer;
    const more = { open: false }; // "Show more…" stays as the user left it across live re-renders
    // Made once: it keeps its "Show" choice and the pages it loaded across re-renders, and follows live updates itself.
    const history = historyPanel({ view: { serverId: id }, pageSize: 20 });
    let serverName = `server #${id}`;
    let checkEvery = 30;
    const webhook = webhookPanel({
        apiPath: `/api/servers/${id}/webhook`,
        what: () => serverName,
        waitHint: () => `Mostly-On checks each server every ${checkEvery} seconds (Settings, Servers), so the call can come up to that much later.`,
    });
    async function load() {
        const [s, roles, info, servers, settings] = await Promise.all([
            get(`/api/servers/${id}`),
            get(`/api/servers/${id}/roles`),
            get('/api/info').catch(() => ({})),
            get('/api/servers'),
            get('/api/settings').catch(() => ({})),
        ]);
        const dropAfter = settings['auto_manage.drop_after_minutes'] ?? 30;
        serverName = s.name;
        checkEvery = settings['health.interval_seconds'] ?? checkEvery;
        if (s.removed_at) {
            clear(root).append(
                h('h1', `Server ${s.name}`),
                h(
                    'div.callout.warn',
                    `${s.name} was removed on `,
                    timeTag(s.removed_at),
                    '. Mostly-On no longer connects to it; the backup files it wrote stay usable until retention removes them. ' +
                        'To use it again, register a server under the same name (Servers page).',
                ),
                h('h2', 'Activity'),
                history.el,
            );
            return;
        }
        const hh = s.health;
        // Backups-only databases never move to another server.
        const primaries = roles.filter((r) => r.role === 'primary' && r.backup_only_server_id == null);
        const targets = primaries.length ? await get(`/api/servers/${id}/switchover-targets`).catch(() => null) : null;
        // Native append() would render null as the text "null"; filter it out.
        clear(root).append(...[
            h('h1', `Server ${s.name}`),
            h(
                'div.actions',
                h('button', { type: 'button', onclick: async () => { await post(`/api/servers/${id}/check`); load(); } }, 'Check now'),
                failoverButton(s, targets, primaries.length),
                h('button', { type: 'button', onclick: async () => { if (await editServerDialog(s)) load(); } }, 'Edit'),
                ...setupButton(s),
                removeButton(s),
            ),
            hh && !hh.ok ? h('div.callout.err', `Unreachable: ${hh.error}`) : null,
            ...(hh?.warnings || []).map((w) => h('div.callout.warn', w)),
            factsPanel(s, info, more),
            h('h2', 'Disk space'),
            ...diskSpaceSection(s, hh, info.shareAccess),
            h('h2', 'Databases on this server'),
            serverDatabasesTable(roles, hh, s.name),
            hh && !hh.ok && roles.length ? h('p.muted', 'The server is unreachable, so only the databases Mostly-On manages are listed.') : null,
            h('h2', 'Automatic management'),
            autoManageSection(s, servers, dropAfter, () => load().catch(() => {})),
            h('h2', 'Webhook when unreachable'),
            h('section.panel', webhook.el),
            h('h2', 'Activity'),
            history.el,
        ].filter((x) => x !== null));
    }
    return {
        async render(el) {
            root = h('div');
            el.append(root);
            await Promise.all([load(), history.load()]);
            await webhook.load().catch(() => {});
        },
        onEvent(evt) {
            history.onEvent(evt);
            if (evt.type === 'webhook.changed') webhook.load().catch(() => {});
            if (evt.type !== 'server.health' || evt.payload.serverId !== id) return;
            clearTimeout(timer);
            timer = setTimeout(load, 300);
        },
    };
}
