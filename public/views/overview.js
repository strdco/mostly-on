import { h, clear, dataTable, badge, tipBadge, formDialog, field, toast, ago, timeTag, tooltip, formatTime, menuButton } from '../dom.js';
import { get, post } from '../api.js';
import { stopManagingBlocker, stopManagingDialog } from './database.js';
import { lagLimits, delayText, restoresPaused, delayedGap } from './lag.js';
import { describeSchedule } from './schedule.js';
import { unmanagedHealth, unmanagedNotApplicable, backupsNotNeeded, RECENT_BACKUP_DAYS, RECENT_LOG_HOURS } from './unmanaged.js';
import { certificateChip } from './certificate.js';
import { spaceLevel, spaceShort, fullSoon, dbSize, sizeLimitShort, sizeLimitText, VOLUME_RULE } from './space.js';

// As in engine/backup-rules.js (the dashboard does not import engine code).
const ONLY_FULL_MASTER = 'Mostly-On takes only full backups of master, and of databases in SIMPLE or BULK_LOGGED recovery.';

// Database states in words; the SQL Server name stays in brackets where it is a problem.
const STATE_TEXT = {
    ONLINE: 'online',
    RESTORING: 'receiving',
    OFFLINE: 'offline',
    RECOVERING: 'starting up',
    RECOVERY_PENDING: 'cannot start (RECOVERY_PENDING)',
    SUSPECT: 'damaged (SUSPECT)',
    EMERGENCY: 'emergency mode (EMERGENCY)',
};

/**
 * A server's CU (and GDR), coloured by how up to date it is: red when its CU has a newer GDR,
 * amber when a newer CU exists, green when it is the latest. Null when unknown (patch from /api/servers).
 * withYear: '2025 CU11', where the version is not shown next to it. withBuild: the full version in the tooltip.
 */
export function patchBadge(s, { withYear = false, withBuild = false } = {}) {
    const p = s?.patch;
    if (!p) return null;
    return tipBadge(withYear ? `${p.year} ${p.label}` : p.label, p.color, withBuild ? `${s.product_version}: ${p.tip}` : p.tip);
}

/**
 * A managed database's name, linked to its page. With a description (written on
 * that page), an (i) button after the name shows it as a tooltip.
 */
export function databaseLink({ id, name, description }) {
    const link = h('a', { href: `#/databases/${id}` }, name);
    if (!description) return link;
    const info = h('button.info-tip', { type: 'button' }, h('span', { 'aria-hidden': 'true' }, 'i'), h('span.visually-hidden', `Description of ${name}`));
    return [link, info, tooltip(info, description, { toggle: true }).tip];
}

/** Plain-language state of one copy of a database, coloured by whether it is what its role needs. */
export function stateText(live, role) {
    if (!live) return 'not found';
    if (live.isInStandby) return 'read-only';
    if (role === 'primary' && live.state === 'RESTORING') return 'not online (RESTORING)';
    return STATE_TEXT[live.state] || live.state.toLowerCase();
}

function stateExpected(live, role) {
    return role === 'primary' ? live.state === 'ONLINE' && !live.isInStandby : live.state === 'RESTORING' || live.isInStandby;
}

/**
 * A primary that is starting up (RECOVERING) is usually back online a moment
 * later: SQL Server reopens a database with AUTO_CLOSE (the default on Express)
 * each time it is used after a quiet spell. No colour: the db_state alert says
 * when it lasts.
 */
const startingUp = (live, role) => role === 'primary' && live?.state === 'RECOVERING';

function stateKind(live, role) {
    return stateExpected(live, role) ? 'ok' : startingUp(live, role) ? '' : 'err';
}

export function stateBadge(live, role) {
    if (!live) return badge('unknown');
    return badge(stateText(live, role), stateKind(live, role));
}

/**
 * What a copy's state means, for its role (role: primary, secondary or diverged).
 * delayMinutes: the secondary's restore delay (a delayed copy never takes over).
 */
export function stateHelp(live, role, delayMinutes = 0) {
    if (!live) return 'Mostly-On could not read the state of this copy: the server is unreachable, or the database is missing there.';
    const kept = role === 'secondary' && delayMinutes > 0 ? ` It is kept ${delayText(delayMinutes)} behind on purpose (restore delay), so it never takes over in a failover.` : '';
    if (live.isInStandby) return `A read-only copy: people can run read-only queries (reports) on it between restores. Everyone using it is disconnected each time a log backup is restored.${kept}`;
    switch (live.state) {
        case 'ONLINE':
            if (role === 'primary') return 'Online: your applications can read and write it. This is how the primary should be.';
            if (role === 'diverged') return 'Online and writable: applications may be writing to this old copy instead of the primary (split brain). Take it offline or reinitialize it.';
            return 'Online and writable, so it no longer receives log backups from the primary. A secondary should be receiving (RESTORING). Reinitialize it.';
        case 'RESTORING':
            if (role === 'primary') return 'Not online: applications cannot use the database. A failover or restore may have stopped halfway; check Activity.';
            if (role === 'diverged') return 'Restoring and not in use. Reinitialize it to make it a secondary again.';
            if (kept) return `Receiving: SQL Server restores the primary's log backups into this copy. Nobody can query it.${kept}`;
            return 'Receiving: SQL Server restores the primary\'s log backups into this copy. Nobody can query it; it is ready to take over in a failover. This is how a secondary should be.';
        case 'OFFLINE':
            if (role === 'diverged') return 'Offline, so nothing can write to this old copy. Reinitialize it to make it a secondary again.';
            return 'Offline: nobody can use this copy. To bring it back, run ALTER DATABASE … SET ONLINE on that server.';
        case 'RECOVERING':
            return (
                'Starting up: SQL Server is bringing the database online. This usually takes a moment, and happens each time a database with AUTO_CLOSE on (the default on Express) is used after a quiet spell. ' +
                'If it lasts more than a minute, Mostly-On raises an alert.'
            );
        case 'RECOVERY_PENDING':
            return 'SQL Server cannot start the database, often because a data or log file is missing or cannot be opened. Check the SQL Server error log.';
        case 'SUSPECT':
            return 'SQL Server found damage and will not open the database. Check the SQL Server error log; fail over, or restore from a backup.';
        case 'EMERGENCY':
            return 'Emergency mode: only sysadmins can read it, for repairs.';
        default:
            return `SQL Server reports the state ${live.state}.`;
    }
}

/** stateBadge() with its meaning as a tooltip. */
export function stateTipBadge(live, role, delayMinutes = 0) {
    if (!live) return tipBadge('unknown', '', stateHelp(live, role, delayMinutes));
    return tipBadge(stateText(live, role), stateKind(live, role), stateHelp(live, role, delayMinutes));
}

/** Age badge for a last-backup timestamp against an expected interval (minutes; none expected: no colour). */
export function ageBadge(iso, expectMinutes) {
    if (!iso) return badge('never', expectMinutes ? 'warn' : '');
    const mins = (Date.now() - new Date(iso).getTime()) / 60000;
    const kind = !expectMinutes ? '' : mins > expectMinutes * 3 ? 'err' : mins > expectMinutes * 1.5 ? 'warn' : 'ok';
    return badge(ago(iso), kind);
}

/** How long a test restore or CHECKDB took: a small database restores in under a second, which is not "0s". */
export function restoreTime(seconds) {
    if (seconds === null || seconds === undefined) return '–';
    return seconds < 1 ? 'under 1s' : formatDuration(Math.round(seconds));
}

export function formatDuration(seconds) {
    if (seconds === null || seconds === undefined) return '–';
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
    if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
    return `${(seconds / 86400).toFixed(1)}d`;
}

/** The active alerts at the top of the Overview, in short (Activity has the details and the actions), or nothing. */
function activeAlertsCallout(alerts) {
    const active = alerts.filter((a) => a.status === 'active');
    if (!active.length) return null;
    const errors = active.some((a) => a.severity === 'error');
    const since = (iso) => formatDuration(Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000)));
    return h(
        errors ? 'div.callout.err' : 'div.callout.warn',
        h('strong', `${active.length} active alert${active.length === 1 ? '' : 's'}. `),
        h('a', { href: '#/activity' }, 'See them in Activity'),
        h(
            'ul',
            active.map((a) => h('li', badge(a.severity === 'error' ? 'error' : 'warning', a.severity === 'error' ? 'err' : 'warn'), ' ', a.message, ' ', h('span.muted', `(for ${since(a.first_seen_at)})`))),
        ),
    );
}

const EXCLUSIVE_TEXT = { failover: 'failover', rollback: 'rolling back to a point in time', restore: 'restoring a full backup' };

/**
 * What is running on a database d, in words (the API reports internal lock names).
 * busy: which of d.busy to name.
 */
export function busyText(d, busy) {
    const name = (id) => d.replicas.find((r) => String(r.server_id) === String(id))?.server_name ?? `server ${id}`;
    const words = {
        full: 'FULL backup',
        diff: 'DIFF backup',
        log: 'LOG backup',
        exclusive: EXCLUSIVE_TEXT[d.busy_with] ?? 'another operation',
        retention: 'removing old backup files',
    };
    return [...new Set(busy.map((k) => (k.startsWith('restore:') ? `restoring on ${name(k.slice(8))}` : words[k] || k)))].join(', ');
}

/**
 * `content` (a badge) with a tiny icon after it while work runs: 'backup'
 * (play) or 'restore' (fast-forward). The icon sits in the table cell's end
 * padding, out of the flow (app.css .activity), so it comes and goes without
 * moving anything. label: what runs, in words (its name and tooltip).
 */
export function withActivity(content, icon, label) {
    if (!icon) return content;
    const i = h(`span.activity-icon.${icon}`, { role: 'img', 'aria-label': label });
    const { tip } = tooltip(i, label);
    i.removeAttribute('aria-describedby'); // the label already says it
    return [h('span.activity', content, i), tip];
}

const BACKUP_LOCKS = ['full', 'diff', 'log'];

/**
 * What runs on a database that has no icon of its own on the Overview (a failover, retention ...), in lock names.
 * A secondary's restore lock is left out even while its icon is off: the restore loop also takes it for
 * its quick "anything new?" check, and the icon (r.restoring) shows only while a RESTORE really runs.
 */
function busyWithoutIcon(d) {
    const restoreShown = (k) => !d.backup_only && d.replicas.some((r) => r.role !== 'primary' && k === `restore:${r.server_id}`);
    return d.busy.filter((k) => !BACKUP_LOCKS.includes(k) && !restoreShown(k));
}

/**
 * d.busy (lock names) without a secondary's restore lock while no RESTORE runs there: the restore
 * loop also takes that lock for its quick "anything new?" check (r.restoring: the API's live flag).
 */
export function busyNow(d) {
    return d.busy.filter((k) => !k.startsWith('restore:') || d.replicas.some((r) => `restore:${r.server_id}` === k && r.restoring));
}

const CHAIN = {
    ok: ['shipping', 'ok'],
    seeding: ['being set up', ''],
    broken: ['shipping stopped', 'err'],
    needs_reseed: ['needs reinitializing', 'err'],
};

/** Shipping state of a secondary (catalog chain_state plus the restore loop's retry state). */
export function chainBadge(r) {
    if (r.role === 'diverged') return badge('out of sync', 'err');
    if (r.chain_state === 'ok' && r.lag?.loop?.failures) return badge(`retrying (${r.lag.loop.failures} failed attempt${r.lag.loop.failures === 1 ? '' : 's'})`, 'warn');
    const [text, kind] = CHAIN[r.chain_state] || [r.chain_state, ''];
    return badge(text, kind);
}

/**
 * How far behind the primary a secondary's data is (age of the newest restored
 * log backup), plus log backups still waiting, coloured against its lag limits
 * (lag.js: its LOG interval, its restore delay, plus the alert threshold).
 * rep: the replica, for its pause. Paused: amber, so a pause is not forgotten
 * (the badge also says "paused"). Catching up afterwards: behind on purpose, no colour.
 */
function lagKind(lag, limits, rep) {
    if (restoresPaused(rep)) return 'warn';
    if (rep?.restores_paused_until) return '';
    return lag.seconds > limits.alert ? 'err' : lag.seconds > limits.warn ? 'warn' : 'ok';
}

function lagText(lag, limits, rep) {
    if (limits?.delayMinutes) return `${formatDuration(lag.seconds)} behind · ${restoresPaused(rep) ? 'paused' : `delay ${delayText(limits.delayMinutes)}`}`;
    const waiting = lag.files ? ` · ${lag.files} log backup${lag.files === 1 ? '' : 's'} to restore` : '';
    return `${formatDuration(lag.seconds)} behind${waiting}`;
}

export function lagBadge(lag, limits, rep = null) {
    if (!lag || lag.seconds === null) return badge('behind: unknown');
    return badge(lagText(lag, limits, rep), lagKind(lag, limits, rep));
}

const minutesText = (m) => (m < 60 ? `${m} min` : `${+(m / 60).toFixed(1)} h`);

/** lagBadge() with what it means as a tooltip: where the data ends, and when it counts as too far behind. */
export function lagTipBadge(lag, limits, rep = null) {
    if (!lag || lag.seconds === null) {
        return tipBadge('behind: unknown', '', 'Mostly-On cannot tell yet how far behind this copy is: no log backup has been restored on it yet.');
    }
    const parts = [];
    const delay = limits.delayMinutes;
    if (delay) parts.push(`This copy is kept ${delayText(delay)} behind on purpose (restore delay): it restores a log backup only once that backup is ${delayText(delay)} old.`);
    if (restoresPaused(rep)) parts.push(['Its restores are paused until ', timeTag(rep.restores_paused_until), ', so nobody using it is disconnected meanwhile.']);
    else if (rep?.restores_paused_until) parts.push('It is catching up after a pause or a smaller delay.');
    const finish = lag.lastRestored?.backup_finish;
    parts.push(
        finish
            ? ['The newest data on this copy is from ', timeTag(finish), ': when the last log backup restored here was taken.']
            : `The newest data on this copy is ${formatDuration(lag.seconds)} old.`,
    );
    const n = lag.files;
    if (!n) parts.push('Every log backup taken so far has been restored here.');
    else if (delay) {
        parts.push(`${n} newer log backup${n === 1 ? ' is' : 's are'} waiting until ${n === 1 ? 'it is' : 'they are'} old enough.`);
        const gap = delayedGap(lag, limits, rep);
        if (gap) {
            parts.push([
                'No log backup was taken between ', timeTag(gap.since), ' and ', timeTag(gap.takenAt),
                `. The secondary will be restored at `, timeTag(gap.dueAt), `.`,
            ]);
        } else if (lag.next?.due_at && !restoresPaused(rep)) {
            parts.push(['The next one is restored at ', timeTag(lag.next.due_at), '.']);
        }
    }
    else parts.push(`${n} newer log backup${n === 1 ? ' is' : 's are'} waiting to be restored.`);
    if (rep?.restores_paused_until) {
        parts.push('No lag alert while its restores are paused or catching up.');
    } else {
        const normalMin = limits.logMinutes + (delay || 0);
        const normal = normalMin ? `Up to ${minutesText(normalMin)} is normal (${delay ? 'its delay plus ' : ''}the time between log backups). ` : '';
        parts.push(`${normal}It turns amber after ${minutesText(limits.warn / 60)}, and red with an alert after ${minutesText(limits.alert / 60)}.`);
    }
    return tipBadge(lagText(lag, limits, rep), lagKind(lag, limits, rep), parts.flatMap((p, i) => (i ? [' ', p] : [p])));
}

/**
 * A neutral "backups only" tag (engine/backup-rules.js) for a managed
 * database, with what it means as a tooltip. Never on an unmanaged database:
 * it would read as if that one were backed up.
 */
export function backupOnlyTag(d) {
    const help =
        `${d.system ? 'A system database, backed' : 'Backed'} up on ${d.server_name} only, in the folder ${d.folder} on the backup share. ` +
        'No secondaries, no failover. Mostly-On cannot perform managed restores of system databases.' +
        (d.can_ship ? ' Database is in FULL recovery now: to give it secondaries, stop managing it, then manage it again.' : '');
    return tipBadge('backups only', '', help);
}

/**
 * Why a backup type does not apply to a database right now (null if it does):
 * a backups-only database not in FULL recovery, or master (FULL only).
 */
export function typeNotApplicable(d, type) {
    if (d.skipped?.[type]) return d.skipped[type];
    if (d.backup_only && !d.schedules.some((s) => s.backup_type === type)) return d.name === 'master' ? ONLY_FULL_MASTER : `${d.label} has no ${type} schedule.`;
    return null;
}

/** The "Last FULL/DIFF/LOG" cell: its age against the schedule, or why there is none. */
export function lastBackupBadge(d, type) {
    const s = d.schedules.find((x) => x.backup_type === type);
    const at = d.latest[type]?.backup_finish;
    const why = typeNotApplicable(d, type);
    if (why) return tipBadge(at ? ago(at) : 'n/a', '', why); // older backups, from before, stay listed
    if (!s?.enabled && !at) return tipBadge('off', '', `${type} backups are off for this database. Turn them on in its ${type} schedule (database page, Schedules, Edit).`);
    return ageBadge(at, expectedMinutes(s));
}

/**
 * An unmanaged database's "Last FULL/DIFF/LOG" cell, from msdb (any tool took it), without
 * colour: there is no schedule to measure it against (its Health chip says when backups are missing).
 */
function unmanagedBackupBadge(d, type) {
    if (!d.backups_checked_at) return null; // msdb not read yet
    const b = d.latest[type];
    const why = unmanagedNotApplicable(d, type);
    if (!b) return why ? tipBadge('n/a', '', why) : badge('never');
    return tipBadge(ago(b.backup_finish), '', [`${type} backup taken `, timeTag(b.backup_finish), b.device ? [', to ', h('code', b.device)] : null, '.']);
}

/** What an unmanaged database's backup chip means, and what to do about it. */
function unmanagedHelp(d, x) {
    const history = `SQL Server's backup history on ${d.server_name}`;
    if (x.label === 'no log backups') {
        return (
            `${d.name} is in FULL recovery, so its log file keeps growing until a log backup is taken, and ${history} shows no log backups from the last ${RECENT_LOG_HOURS} hours. ` +
            'Configure tool that manages it to take log backups too, switch it to SIMPLE recovery, or set Mostly-On to back it up.'
        );
    }
    const none = x.kind === 'err' ? 'shows no backup of it at all' : `shows no full or differential backup of it from the last ${RECENT_BACKUP_DAYS} days`;
    const skip = d.read_only
        ? `If it was backed up before it was made read-only, choose "Does not need backup" in its ⋯ menu.`
        : `If it needs no backups (it can be recreated), choose "Does not need backup" in its ⋯ menu.`;
    return `Mostly-On does not manage ${d.name}, and ${history} ${none}, from any tool. If another tool should back it up, check that tool; or configure Mostly-On to manage it. ${skip}`;
}

/** What a "no backup needed" chip means: who said so, when, why, and how to undo it. */
function notNeededHelp(d, m) {
    return [
        `${m.created_by ?? 'Someone'} marked ${d.name} as not needing backups on `,
        timeTag(m.created_at),
        '.',
        m.note ? [' Their note: ', h('q', m.note), '.'] : null,
        ` Mostly-On does not warn that it is not backed up${m.reason === 'read_only' ? ' while it stays read-only' : ''}. To resume backups, start managing it with Mostly-On.`,
    ];
}

export function expectedMinutes(schedule) {
    if (!schedule?.enabled) return null;
    if (schedule.kind === 'interval') return schedule.interval_minutes;
    if (schedule.kind === 'daily') return 24 * 60;
    if (schedule.kind === 'days') return schedule.every_days * 24 * 60;
    return 7 * 24 * 60;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The Last TEST cell, with the restore icon while a test restore runs. */
export function lastTestCell(d) {
    const running = d.test_restore?.running;
    return withActivity(lastTestBadge(d), running && 'restore', running ? `A test restore is running now on ${running.serverName}` : '');
}

/** A failed test restore that only failed because its server could not be reached (a warning, as its alert is). */
const unreachableOnly = (run) => /is unreachable/.test(run?.error ?? '');

/**
 * The "Last TEST" cell: how long ago the newest test restore ran. Red when it
 * failed or CHECKDB found errors; amber when CHECKDB could not finish;
 * otherwise it ages against its schedule like the backup columns. The tooltip
 * says how long the restore took (without CHECKDB). Nothing for a database
 * whose backups were never test restored.
 */
export function lastTestBadge(d) {
    const t = d.test_restore;
    const s = t?.schedule;
    const last = t?.last;
    if (!last) {
        if (t?.running) return badge('running');
        if (!s?.scheduled) return null;
        return tipBadge('not yet', '', ['Test restores are on, and none has run yet. The first one is due ', timeTag(s.next_run_at), '.']);
    }
    const at = last.finished_at;
    const took = restoreTime(last.restore_seconds);
    if (last.checkdb === 'errors') {
        return tipBadge(ago(at), 'err', [
            `CHECKDB found ${plural(last.checkdb_errors ?? 0, 'consistency error')} in the copy restored on ${last.server_name}, `,
            timeTag(at),
            `. The restore took ${took}. The database page says more.`,
        ]);
    }
    if (last.status === 'failed') {
        return tipBadge(ago(at), unreachableOnly(last) ? 'warn' : 'err', ['The test restore on ', last.server_name, ' failed, ', timeTag(at), `: ${last.error ?? 'unknown error'}`]);
    }
    const expect = s?.scheduled ? expectedMinutes(s) : null;
    const mins = (Date.now() - new Date(at).getTime()) / 60000;
    const age = !expect ? 0 : mins > expect * 3 ? 2 : mins > expect * 1.5 ? 1 : 0;
    const level = Math.max(age, last.checkdb === 'failed' ? 1 : 0);
    const kind = level ? ['', 'warn', 'err'][level] : expect ? 'ok' : '';
    const checked = {
        ok: ' CHECKDB found no errors.',
        failed: ` CHECKDB could not finish: ${last.checkdb_summary ?? 'unknown error'}`,
        stopped: ` CHECKDB did not run: ${last.server_name} had become the primary.`,
    }[last.checkdb];
    return tipBadge(ago(at), kind, [`Restore took ${took} on ${last.server_name}, `, timeTag(at), '.', checked ?? '']);
}

/**
 * The volumes on a server (from /api/servers) that are low on free space, each with its
 * level ('warn' | 'err'; public/views/space.js); only those holding dbName's files, if given.
 */
export function lowVolumes(server, dbName = null) {
    return (server?.health?.volumes ?? [])
        .filter((v) => !dbName || v.databases.includes(dbName))
        .map((v) => ({ ...v, level: spaceLevel(v) }))
        .filter((v) => v.level === 'warn' || v.level === 'err');
}

const DISK_HELP =
    'Little free space is left where the files of this database are, or it will run out soon at the rate it is used. When a volume is full, the database cannot grow, so changes to it fail, and restores on a secondary stop. ' +
    `${VOLUME_RULE} Every volume is listed on its server's page.`;

/** A database on a server (from /api/servers), as its last health check saw it; null if it did not. */
const liveOn = (server, name) => server?.health?.databases?.find((x) => x.name.toLowerCase() === name.toLowerCase()) ?? null;

/** The amber "size limit" chip of a database close to what SQL Server Express allows; null for any other. */
export function sizeLimitChip(live, serverName) {
    return live?.sizeLimit ? tipBadge('size limit', 'warn', sizeLimitText(live.sizeLimit, `${live.name} on ${serverName}`)) : null;
}

/** The "dropped" chip's tooltip: what happens to a database gone from a server that manages its databases automatically. */
function droppedHelp(d) {
    const srv = d.primary?.server_name ?? 'its server';
    const secondaries = d.replicas.filter((r) => r.role === 'secondary').map((r) => r.server_name);
    const what = d.primary?.live ? `was dropped on ${srv}, and the database with that name there now is a new one` : `is gone from ${srv}`;
    return (
        `${d.name} ${what}. ${srv} manages its databases automatically, so this was most likely done on purpose: Mostly-On takes no backups of it and raises no alerts for it. ` +
        `If it is not back by ${formatTime(d.pending_drop_at).slice(0, 16)} (restored from its backups, say), Mostly-On stops managing it` +
        `${secondaries.length ? ` and drops its secondary copies (on ${secondaries.join(', ')})` : ''}. Its backup files are kept until retention removes them.`
    );
}

/**
 * Overall health of one database row: 'ok' | 'warn' | 'err', with the reasons
 * in words (colour is never the only signal), and help for a label that needs
 * explaining. servers (/api/servers): for the free space where its files are,
 * and its size. When one of those is the only problem, the label says "disk
 * space" or "size limit" instead of "warning" or "error".
 */
export function dbHealth(d, alerts, thresholdMinutes, servers = []) {
    // Gone from a server that manages its databases automatically: no alerts, no backups, and
    // nothing else about it matters any more. Until Mostly-On stops managing it, it says so.
    if (d.pending_drop_at) {
        const left = Math.round((new Date(d.pending_drop_at).getTime() - Date.now()) / 1000);
        const where = d.primary?.live ? `dropped and created again on ${d.primary.server_name}` : `gone from ${d.primary?.server_name}`;
        return { kind: 'warn', label: 'dropped', help: droppedHelp(d), reasons: [`${where}: no longer managed ${left > 0 ? `in ${formatDuration(left)}` : 'shortly'}`] };
    }
    const reasons = [];
    let level = 0;
    const about = new Set(); // what the problems are about: 'disk', 'size' or 'other'
    const flag = (lvl, text, what = 'other') => {
        level = Math.max(level, lvl);
        reasons.push(text);
        about.add(what);
    };
    // Starting up counts only once it lasts: then its db_state alert is active (after the alert debounce).
    const stateAlert = alerts.some((a) => a.database_id === d.id && a.kind === 'db_state' && a.server_id === d.primary?.server_id);
    if (!d.primary) flag(2, 'no primary');
    else if (d.primary.live && (d.primary.live.state !== 'ONLINE' || d.primary.live.isInStandby)) {
        if (!startingUp(d.primary.live, 'primary') || stateAlert) flag(2, `primary is ${stateText(d.primary.live, 'primary')}`);
    }
    // Its server answers, but the database is not there (dropped or renamed). Not during a failover or reinitialize.
    else if (!d.primary.live && d.primary.reachable && !d.busy.includes('exclusive')) flag(2, `not found on ${d.primary.server_name}`);
    // A log-shipped database out of FULL recovery gets no log backups (an alert says what to do).
    if (!d.backup_only && d.recovery_model && d.recovery_model !== 'FULL') flag(d.recovery_model === 'SIMPLE' ? 2 : 1, `in ${d.recovery_model} recovery: no log backups`);
    for (const r of d.replicas) {
        if (r.role === 'diverged') flag(1, `out-of-sync copy on ${r.server_name} needs reinitializing`);
        if (r.role !== 'secondary') continue;
        if (['broken', 'needs_reseed'].includes(r.chain_state)) flag(2, `shipping to ${r.server_name} stopped`);
        else if (r.chain_state === 'ok' && r.lag?.seconds != null && !r.restores_paused_until) {
            const limits = lagLimits(d.schedules.find((s) => s.backup_type === 'LOG'), thresholdMinutes, r.restore_delay_minutes);
            if (r.lag.seconds > limits.alert) flag(2, `${r.server_name} is ${formatDuration(r.lag.seconds)} behind`);
            else if (r.lag.seconds > limits.warn) flag(1, `${r.server_name} is ${formatDuration(r.lag.seconds)} behind`);
        }
    }
    for (const t of ['FULL', 'DIFF', 'LOG']) {
        if (typeNotApplicable(d, t)) continue;
        const expect = expectedMinutes(d.schedules.find((s) => s.backup_type === t));
        const at = d.latest[t]?.backup_finish;
        if (!expect) continue;
        if (!at) {
            flag(1, `no ${t} backup yet`);
            continue;
        }
        const mins = (Date.now() - new Date(at).getTime()) / 60000;
        if (mins > expect * 3) flag(2, `last ${t} backup ${ago(at)}`);
        else if (mins > expect * 1.5) flag(1, `last ${t} backup ${ago(at)}`);
    }
    const lastTest = d.test_restore?.schedule?.scheduled ? d.test_restore.last : null;
    if (lastTest?.checkdb === 'errors') flag(2, `CHECKDB found ${plural(lastTest.checkdb_errors ?? 0, 'error')} in its last test restore`);
    else if (lastTest?.status === 'failed') flag(unreachableOnly(lastTest) ? 1 : 2, 'its last test restore failed');
    else if (lastTest?.checkdb === 'failed') flag(1, 'CHECKDB could not finish in its last test restore');
    // Without secondaries (backups only), a log backup taken elsewhere only matters for a restore by hand.
    if (d.foreignLogBackups) flag(d.backup_only ? 1 : 2, 'log backup taken outside Mostly-On');
    const mine = alerts.filter((a) => a.database_id === d.id && a.kind !== 'size_limit'); // that one has its own line, below
    if (mine.length) flag(mine.some((a) => a.severity === 'error') ? 2 : 1, `${mine.length} active alert${mine.length === 1 ? '' : 's'}`);
    // Free space where its files are, on each of its servers.
    for (const r of d.replicas) {
        for (const v of lowVolumes(servers.find((s) => s.id === r.server_id), d.name)) {
            flag(v.level === 'err' ? 2 : 1, `on ${r.server_name}, ${v.mount} has ${spaceShort(v)}${fullSoon(v)}`, 'disk');
        }
    }
    const size = liveOn(servers.find((s) => s.id === d.primary?.server_id), d.name)?.sizeLimit;
    if (size) flag(1, sizeLimitShort(size), 'size');
    const only = about.size === 1 ? { disk: { label: 'disk space', help: DISK_HELP }, size: { label: 'size limit', help: size && sizeLimitText(size, `${d.name} on ${d.primary.server_name}`) } }[[...about][0]] : null;
    return { kind: ['ok', 'warn', 'err'][level], label: only?.label ?? ['healthy', 'warning', 'error'][level], help: only?.help ?? null, reasons };
}

// How a database is managed, in words, for the manage control's accessible name.
const MANAGE_STATE_TEXT = { off: 'not managed', local: 'managed, no secondaries', shipped: 'managed, log shipped to secondaries' };

/**
 * The manage control: a button drawn as a three-position slider, so the state
 * shows at a glance. O: not managed. I: managed, no secondaries (backups
 * only, or log shipped but without a secondary yet). II: log shipped to
 * secondaries (which also means it cannot be switched off here). The position
 * is not picked here: activating it opens the Manage or Stop managing dialog,
 * and the list reloads afterwards. One that cannot be used
 * stays focusable; its reason is a tooltip (on hover, focus, or a tap) and its
 * accessible description.
 *   state: 'off' | 'local' | 'shipped'
 *   system: a system database (its own colour; app.css)
 */
function manageControl({ state, system = false, who, reason, onActivate }) {
    const button = h('button.manage-state', {
        type: 'button',
        'data-state': state,
        'data-system': system ? '' : null,
        'aria-label': `${who}: ${MANAGE_STATE_TEXT[state]}`,
        'aria-disabled': reason ? 'true' : null,
    });
    const tip = reason ? tooltip(button, reason) : null;
    button.addEventListener('click', () => (tip ? tip.show() : onActivate()));
    return [button, tip?.tip];
}

// The order of the list: databases without a primary first, then by server; system databases after the others.
const byName = (a, b) => (a.name ?? '').localeCompare(b.name ?? '', undefined, { sensitivity: 'base' });
const byServer = (a, b) => (a.id == null ? -1 : b.id == null ? 1 : byName(a, b));
const byDatabase = (a, b) => Number(!!a.system) - Number(!!b.system) || byName(a, b);

export function overviewView() {
    let listBox;
    let alertsBox;
    let statusBox;
    let timer = null;
    let loads = 0;
    let names = null; // showNames(), under way or done
    let detailed = false; // the full list has been shown at least once

    // Servers whose "Not managed" list is open, so a live re-render keeps it open.
    const openLists = new Set();
    // Point-in-time copies shown as being restored: operation id -> { step: its label when loaded },
    // and the line that shows the step's progress.
    const restoreOps = new Map();
    const progressLines = new Map();

    /**
     * The first thing on the page: the managed databases by name, under their servers, with
     * placeholders where the details go. load() replaces it as soon as it has them.
     */
    async function showNames() {
        const dbs = await get('/api/databases?brief=1');
        if (detailed || !dbs.length) return; // the details were faster, or nothing to list yet
        const groups = new Map();
        for (const d of dbs) {
            const key = d.primary?.server_id ?? null;
            if (!groups.has(key)) groups.set(key, { id: key, name: d.primary?.server_name, rows: [] });
            groups.get(key).rows.push(d);
        }
        const placeholder = () => h('span.placeholder', { 'aria-hidden': 'true' });
        clear(listBox).append(
            dataTable({
                caption: 'Databases',
                groups: [...groups.values()].sort(byServer).map((g) => ({
                    header: g.id == null ? h('span.group-name', 'No primary') : h('a.group-name', { href: `#/servers/${g.id}` }, g.name),
                    rows: g.rows.sort(byDatabase),
                })),
                columns: [
                    {
                        label: 'Database',
                        header: true,
                        cell: (d) =>
                            h(
                                'div.db-name',
                                manageControl({ state: d.has_secondaries ? 'shipped' : 'local', system: d.system, who: d.label, reason: 'The details of this database are still loading.' }),
                                h('span', databaseLink(d)),
                            ),
                    },
                    { label: 'Health', cell: placeholder },
                    { label: 'Secondaries', cell: placeholder },
                    ...['FULL', 'DIFF', 'LOG', 'TEST'].map((t) => ({ label: `Last ${t}`, className: 'col-age', cell: placeholder })),
                ],
            }),
        );
        listBox.setAttribute('aria-busy', 'true');
        statusBox.textContent = 'Loading the details of each database';
    }

    /** No longer loading: the details are shown, or could not be loaded (the placeholders go; app.js says why). */
    function doneLoading() {
        listBox.removeAttribute('aria-busy');
        statusBox.textContent = '';
    }

    async function load() {
        const mine = ++loads;
        const [dbs, discovered, settings, alerts, servers] = await Promise.all([
            get('/api/databases'),
            get('/api/discovered?include_dismissed=1'),
            get('/api/settings'),
            get('/api/alerts?status=active'),
            get('/api/servers'),
        ]).catch(async (err) => {
            await names;
            if (mine === loads && !detailed) doneLoading();
            throw err;
        });
        if (mine !== loads) return; // a newer load started meanwhile: its data is fresher
        detailed = true;
        doneLoading();
        progressLines.clear();
        clear(alertsBox).append(...[activeAlertsCallout(alerts)].filter((x) => x !== null));
        const threshold = settings['alerts.lag_threshold_minutes'];
        const health = new Map(dbs.map((d) => [d.id, dbHealth(d, alerts, threshold, servers)]));

        // One group per server: a log-shipped database under its primary, a
        // backups-only one under its own server, then the databases found
        // there that Mostly-On does not manage. Databases without a primary first.
        const groups = new Map();
        const groupFor = (id, name) => {
            const key = id ?? 'none';
            if (!groups.has(key)) groups.set(key, { key, id, name, server: servers.find((s) => s.id === id) ?? null, servers, managed: [], unmanaged: [], copies: [] });
            return groups.get(key);
        };
        // Data and log files together, as on its primary (or its own server, when not managed).
        const sizeOf = (serverId, name) => {
            const live = liveOn(servers.find((s) => s.id === serverId), name);
            return live && (live.dataBytes != null || live.logBytes != null) ? (live.dataBytes ?? 0) + (live.logBytes ?? 0) : null;
        };
        for (const d of dbs)
            groupFor(d.primary?.server_id ?? null, d.primary?.server_name).managed.push({
                managed: true,
                ...d,
                server_name: d.server_name ?? d.primary?.server_name,
                size: d.primary ? sizeOf(d.primary.server_id, d.name) : null,
            });
        for (const d of discovered) groupFor(d.server_id, d.server_name).unmanaged.push({ managed: false, ...d, backupHealth: unmanagedHealth(d), live: liveOn(servers.find((s) => s.id === d.server_id), d.name), size: sizeOf(d.server_id, d.name) });
        // Point-in-time copies being restored: not online yet, so not among the databases found there.
        restoreOps.clear();
        for (const s of servers) {
            for (const c of s.restoring_copies ?? []) {
                groupFor(s.id, s.name).copies.push({ managed: false, copy: true, ...c, server_id: s.id, server_name: s.name });
                restoreOps.set(c.operation_id, { step: c.step?.label ?? null });
            }
        }
        const sorted = [...groups.values()].sort(byServer);

        clear(listBox).append(
            dataTable({
                caption: 'Databases',
                groups: sorted.map((g) => ({ header: groupHeader(g), rows: [...g.managed.sort(byDatabase), ...g.copies], more: notManaged(g, g.unmanaged.sort(byDatabase)) })),
                empty: 'No databases found on your servers yet. Register a server (Servers page).',
                rowClass: (d) =>
                    d.copy
                        ? null
                        : !d.managed
                        ? ['row-unmanaged', (d.backupHealth || d.live?.sizeLimit) && `row-${d.backupHealth?.kind ?? 'warn'}`].filter(Boolean).join(' ')
                        : health.get(d.id).kind !== 'ok'
                          ? `row-${health.get(d.id).kind}`
                          : null,
                columns: [
                    { label: 'Database', header: true, cell: nameCell },
                    {
                        label: 'Health',
                        cell: (d) => {
                            if (d.copy) return copyHealthCell(d);
                            if (!d.managed) {
                                // Only when backups are missing: Mostly-On does not look after it, so it is never "healthy".
                                // Marked "Does not need backup": a neutral chip, so the decision stays in sight.
                                const x = d.backupHealth;
                                const mark = backupsNotNeeded(d);
                                const size = sizeLimitChip(d.live, d.server_name);
                                return [
                                    mark ? tipBadge('never backed up', '', notNeededHelp(d, mark)) : null,
                                    mark && x ? ' ' : null,
                                    x ? [tipBadge(x.label, x.kind, unmanagedHelp(d, x)), x.reasons.length ? h('ul.health-reasons', x.reasons.map((r) => h('li', r))) : null] : null,
                                    size ? [(mark || x) && ' ', size, h('ul.health-reasons', h('li', sizeLimitShort(d.live.sizeLimit)))] : null,
                                ];
                            }
                            const x = health.get(d.id);
                            // Backups and restores show as icons in their own columns; only the rest needs a line here.
                            const other = busyWithoutIcon(d);
                            return [
                                x.help ? tipBadge(x.label, x.kind, x.help) : badge(x.label, x.kind),
                                x.reasons.length ? h('ul.health-reasons', x.reasons.map((r) => h('li', r))) : null,
                                other.length ? h('p.running', `Running: ${busyText(d, other)}`) : null,
                            ];
                        },
                    },
                    {
                        label: 'Secondaries',
                        cell: (d) => {
                            if (!d.managed) return null; // nothing is backed up yet, so no "backups only" tag either
                            if (d.backup_only) return backupOnlyTag(d); // why there are none
                            const sec = d.replicas.filter((r) => r.role !== 'primary');
                            return sec.length
                                ? sec.map((r) =>
                                      h(
                                          'div',
                                          r.server_name,
                                          ' ',
                                          stateBadge(r.live, r.role),
                                          ' ',
                                          withActivity(
                                              r.chain_state === 'ok' && r.role === 'secondary' && !r.lag?.loop?.failures
                                                  ? lagBadge(r.lag, lagLimits(d.schedules.find((s) => s.backup_type === 'LOG'), threshold, r.restore_delay_minutes), r)
                                                  : chainBadge(r),
                                              r.restoring && 'restore',
                                              `${r.server_name} is restoring backups now`,
                                          ),
                                      ),
                                  )
                                : h('span.muted', 'none');
                        },
                    },
                    ...['FULL', 'DIFF', 'LOG'].map((t) => ({
                        label: `Last ${t}`,
                        className: 'col-age',
                        cell: (d) => (d.copy ? null : d.managed ? withActivity(lastBackupBadge(d, t), d.busy.includes(t.toLowerCase()) && 'backup', `A ${t} backup is running now`) : unmanagedBackupBadge(d, t)),
                    })),
                    {
                        label: 'Last TEST',
                        className: 'col-age',
                        cell: (d) => (d.managed ? lastTestCell(d) : null),
                    },
                ],
            }),
        );
    }

    /**
     * The Health cell of a point-in-time copy being restored: what it is, and the
     * step it is at, with the step's progress (kept current from the operation's
     * live updates, without reloading the page).
     */
    function copyHealthCell(c) {
        const source = c.source_name ? h('a', { href: `#/databases/${c.source_id}` }, c.source_name) : 'a database';
        const help = [
            `${c.name} is being restored on ${c.server_name}: a copy of `,
            c.source_name ?? 'a database',
            ' as it was at ',
            timeTag(c.at),
            `. It was started ${c.created_by ? `by ${c.created_by} ` : ''}`,
            timeTag(c.started_at),
            '. Nobody can use it until the restore has finished. Mostly-On does not manage the copy, and lists it under "Not managed" once it is online.',
        ];
        const detail = h('p.running', c.step?.detail ?? '');
        progressLines.set(c.operation_id, detail);
        return [
            withActivity(tipBadge('being restored', '', help), 'restore', `${c.server_name} is restoring ${c.name} now`),
            h('p.running', 'Copy of ', source, ' as it was at ', timeTag(c.at), '. ', h('a', { href: '#/activity' }, 'Details in Activity')),
            c.step ? h('p.running', `Step ${c.step.number} of ${c.step.count}: ${c.step.label}`) : null,
            detail,
        ];
    }

    /** A server's name (a link to its page), its patch level, and why it needs attention, if it does. */
    function groupHeader(g) {
        if (g.id == null) return h('span.group-name', 'No primary');
        const s = g.server;
        const name = s ? h('a.group-name', { href: `#/servers/${g.id}` }, g.name) : h('span.group-name', g.name);
        const problem = !s ? null : !s.enabled ? badge('disabled') : s.health && !s.health.ok ? badge('unreachable', 'err') : null;
        // Low free space anywhere it keeps database files (tempdb and unmanaged databases too).
        const low = lowVolumes(s);
        const disk = low.length
            ? tipBadge('disk space', low.some((v) => v.level === 'err') ? 'err' : 'warn', [
                  `Little free space on ${s.name}: `,
                  low.map((v) => `${v.mount} has ${spaceShort(v)}${fullSoon(v)}`).join('; '),
                  `. When a volume is full, the databases on it cannot grow, and restores there fail. ${VOLUME_RULE}`,
              ])
            : null;
        const cert = s?.enabled ? certificateChip(s) : null;
        const shipTo = s?.auto_manage ? g.servers.find((x) => x.id === s.ship_to_server_id) : null;
        const auto = s?.auto_manage
            ? tipBadge(
                  shipTo ? `automatic → ${shipTo.name}` : 'automatic',
                  '',
                  `Mostly-On manages the user databases on ${s.name} automatically, and stops managing those that are dropped. ` +
                      (shipTo ? `New databases in FULL recovery are log shipped to ${shipTo.name}.` : 'New databases are backed up only.') +
                      ' Change it on the server page.',
              )
            : null;
        const patch = patchBadge(s, { withYear: true });
        return [name, patch ? [' ', patch] : null, problem ? [' ', problem] : null, disk ? [' ', disk] : null, cert ? [' ', cert] : null, auto ? [' ', auto] : null];
    }

    /**
     * The databases found on a server that Mostly-On does not manage: rows of their own, hidden until shown,
     * with their names in the toggle, and how many need backups (the list starts closed).
     */
    function notManaged(g, list) {
        const names = list.map((d) => d.name);
        const shown = names.length > 6 ? `${names.slice(0, 6).join(', ')}, …` : names.join(', ');
        const flagged = list.filter((d) => d.backupHealth);
        const need = flagged.length
            ? [' ', badge(`${flagged.length} ${flagged.length === 1 ? 'needs' : 'need'} backups`, flagged.some((d) => d.backupHealth.kind === 'err') ? 'err' : 'warn')]
            : null;
        const full = list.some((d) => d.live?.sizeLimit) ? [' ', badge('size limit', 'warn')] : null;
        return {
            summary: [`Not managed (${list.length})`, h('span.names', `: ${shown}`), need, full],
            rows: list,
            open: openLists.has(g.key),
            onToggle: (open) => (open ? openLists.add(g.key) : openLists.delete(g.key)),
        };
    }

    /** Manage control, name (a link for managed databases) and, if the control cannot be used, why. */
    function nameCell(d) {
        if (d.copy) {
            const sw = manageControl({ state: 'off', who: `${d.name} on ${d.server_name}`, reason: `${d.name} is still being restored. Once it is online, Mostly-On can manage it.` });
            return h('div.db-name', sw, h('span', d.name));
        }
        const sw = d.managed
            ? manageControl({
                  state: d.replicas.some((r) => r.role !== 'primary') ? 'shipped' : 'local',
                  system: !!d.system,
                  who: d.label ?? d.name,
                  reason: stopManagingBlocker(d) ? `To stop managing this database, first remove its secondaries (${d.replicas.filter((r) => r.role !== 'primary').map((r) => r.server_name).join(', ')}) on its page.` : null,
                  onActivate: () => stopManaging(d),
              })
            : manageControl({
                  state: 'off',
                  who: `${d.name} on ${d.server_name}`,
                  reason: null,
                  onActivate: () => manage(d),
              });
        const size = d.size != null ? [' ', h('span.db-size', { title: `Data and log files on ${d.server_name}` }, dbSize(d.size))] : null;
        // The "backups only" tag goes under Secondaries.
        if (d.managed) return h('div.db-name', sw, h('span', databaseLink(d), size));
        return h('div.db-name', sw, h('span', d.name, size), rowMenu(d));
    }

    /**
     * The ⋯ menu of a database Mostly-On does not manage, only while "Does not need
     * backup" would quiet its chip (not for "no log backups": that is about disk space).
     */
    function rowMenu(d) {
        if (!d.backupHealth?.backupsMissing) return null;
        return menuButton(
            [h('span', { 'aria-hidden': 'true' }, '⋯'), h('span.visually-hidden', `Actions for ${d.name} on ${d.server_name}`)],
            [{ label: 'Does not need backup…', onSelect: () => notNeeded(d) }],
            { className: '.row-menu', caret: false },
        );
    }

    /**
     * "Does not need backup": stops the warnings that it is not backed up. Why depends on
     * its state now (the server decides the same way): read-only, it was backed up before
     * it was made read-only (and is warned about again if it becomes writable); otherwise
     * it can be recreated. The "no log backups" warning stays: it is about disk space.
     */
    async function notNeeded(d) {
        const ro = !!d.read_only;
        const logGrows = !ro && d.recovery_model === 'FULL' && d.has_log_chain && !unmanagedNotApplicable(d, 'LOG');
        const note = h('input', { type: 'text', name: 'note', maxlength: 500, autocomplete: 'off' });
        const res = await formDialog({
            title: `Stop warning about backups of ${d.name}?`,
            fields: [
                ro
                    ? h(
                          'p',
                          `${d.name} on ${d.server_name} is read-only. A backup taken after its last change, before it was made read-only, still restores it exactly as it is now, ` +
                              `even though SQL Server's backup history no longer shows it. Mostly-On warns again if ${d.name} becomes writable.`,
                      )
                    : h(
                          'p',
                          `Mostly-On will stop warning you that there is no recent backup of ${d.name}. `,
                      ),
                ro ? field('Where is that backup?', note, 'Optional, but whoever restores it one day will need to know.') : null,
                logGrows
                    ? h(
                          'div.callout.note',
                          h('p', `${d.name} is in FULL recovery, so its log file keeps growing until a log backup is taken. Mostly-On still warns about that. If it needs no backups, switch it to SIMPLE recovery.`),
                      )
                    : null,
                h('p.muted', `Managing the database with Mostly-On will resume monitoring for backups.`),
            ].filter((x) => x !== null),
            submitLabel: 'Stop warning',
            onSubmit: (v) => post('/api/discovered/backups-not-needed', { server_id: d.server_id, name: d.name, note: v.note }),
        });
        if (res) {
            toast(`Mostly-On no longer warns about the backups of ${d.name} on ${d.server_name}`, 'ok');
            load().catch(() => {});
        }
    }

    let defaults = null; // the default schedules (/api/info), for the Manage dialog
    const scheduleWords = (types) =>
        types
            .map((t) => [t, defaults?.[t]])
            .filter(([, s]) => s && s.enabled !== false)
            .map(([t, s]) => `${t} ${describeSchedule(s)}`)
            .join(', ');

    /** "From now on, only Mostly-On may take log backups", with a required "I understand". */
    function logWarning(consequence) {
        const warningId = `warn-${Math.random().toString(36).slice(2, 9)}`;
        const understand = h('input', { type: 'checkbox', name: 'understand', required: true, 'aria-describedby': warningId });
        const validity = () => understand.setCustomValidity(understand.checked ? '' : 'Tick "I understand" to confirm that no other tool takes log backups of this database.');
        validity();
        understand.addEventListener('change', validity);
        return h(
            'div.callout.warn.ack',
            h(
                'div',
                { id: warningId },
                h('p', h('strong', 'From now on, only Mostly-On may take log backups of this database.')),
                h('p', `If another tool (a maintenance plan, a backup agent) also takes log backups, ${consequence} Backups taken with the COPY_ONLY option are fine.`),
            ),
            field('I understand', understand),
        );
    }

    async function manage(d) {
        if (!defaults) defaults = (await get('/api/info').catch(() => ({}))).defaultSchedules ?? null;
        const local = d.manage_as === 'backup_only';
        const master = d.system && d.name === 'master';
        const logs = d.recovery_model === 'FULL' && !master; // LOG backups (and the warning about them)
        const fields = local
            ? [
                  h(
                      'p',
                      `Mostly-On backs up ${d.name} on ${d.server_name} only: no secondaries, no failover, and no platform-managed restore. ` +
                          `This will take a FULL backup right away, then ${scheduleWords(logs ? ['FULL', 'DIFF', 'LOG'] : ['FULL']) || (defaults ? 'nothing on a schedule (the default schedules are switched off in Settings)' : 'on the default schedules')}.`,
                  ),
                  master
                      ? h('p.muted', ONLY_FULL_MASTER)
                      : logs
                        ? null
                        : h('p.muted', `Mostly-On takes only full backups of databases in SIMPLE or BULK_LOGGED recovery. LOG backups of ${d.name} start by themselves if it is switched to FULL recovery.`),
                  logs
                      ? logWarning('restoring this database to a point in time needs their files as well.')
                      : h('div.callout.note', h('p', 'Turn off other backup jobs for this database, so its backups and their retention live in one place.')),
              ]
            : [
                  h('p', `${d.server_name} becomes the primary for ${d.name}. Mostly-On takes a FULL backup right away and then runs the default schedules (${scheduleWords(['FULL', 'DIFF', 'LOG']) || 'see Settings'}).`),
                  logWarning('the secondaries never get the changes in them, and shipping stops until you reinitialize them.'),
              ];
        const res = await formDialog({
            title: local ? `Back up ${d.name} on ${d.server_name}?` : `Manage ${d.name}?`,
            fields: fields.filter((x) => x !== null),
            submitLabel: local ? 'Back up' : 'Manage',
            onSubmit: () => post('/api/databases', { server_id: d.server_id, name: d.name }),
        });
        if (res) {
            toast(res.warning || `${local ? `Backing up ${d.name} on ${d.server_name}` : `Managing ${d.name}`}; initial FULL backup started`, res.warning ? 'err' : 'ok');
            load().catch(() => {});
        }
    }

    async function stopManaging(d) {
        if (await stopManagingDialog(d)) {
            toast(`Mostly-On no longer manages ${d.label ?? d.name}`, 'ok');
            load().catch(() => {});
        }
    }

    return {
        async render(el) {
            listBox = h('div');
            alertsBox = h('div');
            statusBox = h('p.visually-hidden', { role: 'status' });
            el.append(
                h('h1', 'Overview'),
                alertsBox,
                statusBox,
                listBox,
            );
            // Asked for first, so it is answered first. Not essential: without it, the list comes with the details.
            names = showNames().catch(() => {});
            await load();
        },
        onEvent(evt) {
            // A point-in-time copy: started or finished (reload), at a new step (reload), or progress within one (its line only).
            if (evt.type === 'operation.updated' && evt.payload.type === 'pitr_copy') {
                const p = evt.payload;
                const seen = restoreOps.get(p.id);
                const step = p.steps?.find((st) => st.name === p.currentStep);
                if (seen && p.status === 'running' && step?.label === seen.step) {
                    const line = progressLines.get(p.id);
                    if (line) line.textContent = step.detail ?? '';
                    return;
                }
                if (!seen && p.status !== 'running') return; // not shown, and not starting
            } else if (!['database.changed', 'replica.changed', 'backup.started', 'backup.finished', 'backup.failed', 'discovery.changed', 'server.health', 'foreign.detected', 'alert.changed'].includes(evt.type)) return;
            // backup.started: the backup's icon shows at once. A restore's icon goes with the
            // replica.changed sent when its pass is over.
            // One reload 400 ms after the first event of a burst. Not pushed back by each new one, so a
            // steady stream of events (backups starting one after another) cannot hold it off.
            if (timer) return;
            timer = setTimeout(() => {
                timer = null;
                load().catch(() => {});
            }, 400);
        },
    };
}
