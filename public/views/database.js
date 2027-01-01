import { dbSize } from './space.js';
import { h, clear, dataTable, badge, tipBadge, formDialog, field, toast, formatBytes, formatTime, timeTag, tooltip, menuButton } from '../dom.js';
import { get, post, put } from '../api.js';
import { stateTipBadge, stateText, chainBadge, lagTipBadge, formatDuration, restoreTime, busyText, busyNow, backupOnlyTag, typeNotApplicable, lastBackupBadge, lastTestCell } from './overview.js';
import { operationsTable } from './operations.js';
import { historyPanel } from './activity.js';
import { scheduleDialog, describeSchedule, scheduleFields, WEEKDAYS } from './schedule.js';
import { retentionProblem } from './retention.js';
import { lagLimits, delayText, restoresPaused } from './lag.js';

function editSchedule(db, s) {
    return scheduleDialog({
        title: `${s.backup_type} schedule for ${db.name}`,
        schedule: s,
        note: s.follows_default ? `This schedule follows the default ${s.backup_type} schedule in Settings. Saving gives ${db.name} its own, which stays as it is when the default changes.` : null,
        onSubmit: (v) => put(`/api/databases/${db.id}/schedules/${s.backup_type}`, v),
    });
}

/** Follow the default schedule again (after asking: the database's own schedule is replaced). */
async function useDefaultSchedule(db, s) {
    const ok = await formDialog({
        title: `Use the default ${s.backup_type} schedule?`,
        fields: [h('p', `${db.name} will get the default ${s.backup_type} schedule, as configured in Settings, starting immediately.`)],
        submitLabel: 'Use default',
        onSubmit: () => put(`/api/databases/${db.id}/schedules/${s.backup_type}`, { use_default: true }),
    });
    if (ok) toast(`${db.name} follows the default ${s.backup_type} schedule`, 'ok');
    return ok;
}

const MAX_DESCRIPTION = 200; // src/http/routes/databases.js has the same limit

/** What the database is, in the person's own words, for names that do not tell. */
function descriptionDialog(db) {
    const input = h('input', { type: 'text', name: 'description', maxlength: MAX_DESCRIPTION, autocomplete: 'off', autofocus: true, value: db.description ?? '' });
    return formDialog({
        title: `Description of ${db.label ?? db.name}`,
        fields: [field('Description', input, 'What this database is, such as the customer or application it belongs to. It shows behind an (i) next to the database name on the Overview. Leave it empty for none.')],
        onOpen: ({ form, submit }) =>
            // Enter saves: by itself it would press the form's first button, Cancel.
            input.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                if (e.isComposing || e.keyCode === 229) return; // Enter that picks a word in an input method (Safari: keyCode 229)
                form.requestSubmit(submit);
            }),
        onSubmit: (v) => put(`/api/databases/${db.id}/description`, { description: v.description }),
    });
}

/** The line under the page's heading: the description, and the button to write or change it. */
function descriptionLine(db, reload) {
    const edit = async () => {
        if (await descriptionDialog(db)) reload();
    };
    return h(
        'div.db-description',
        db.description ? h('span', db.description) : null,
        h('button.link', { type: 'button', onclick: edit }, db.description ? ['Edit', h('span.visually-hidden', ' description')] : 'Add description'),
    );
}

const uid = () => Math.random().toString(36).slice(2, 9);

// --- test restores -------------------------------------------------------------------

const TEST_OFF_HELP =
    'Test restores are off. Turned on, Mostly-On restores the newest backups as a temporary copy on another server every so often, ' +
    'to prove that they can be restored and to time it, and drops the copy again.';

/**
 * Servers that test restores of `db` may run on: every enabled server but its primary.
 * why: the reason one cannot (an older SQL Server version than the primary), or null.
 */
function testServerChoices(db, servers) {
    return restoreServerChoices(db, servers).filter((c) => c.server.id !== db.primary?.server_id);
}

/** The same for a copy a person asks for, which may also go to the primary. */
function restoreServerChoices(db, servers) {
    const primary = servers.find((s) => s.id === db.primary?.server_id)?.health?.info;
    return servers
        .filter((s) => s.enabled)
        .map((s) => {
            const info = s.health?.info;
            const tooOld = primary?.majorVersion && info?.majorVersion && info.majorVersion < primary.majorVersion;
            return { server: s, why: tooOld ? `${info.versionName} cannot restore backups from ${primary.versionName}` : null };
        });
}

/** The test restore settings of a database (the TEST row's Edit). testDefault: the TEST default schedule in Settings. */
function editTestRestore(db, servers, testDefault) {
    const t = db.test_restore;
    const s = t.schedule ?? { follows_default: true, checkdb: true };
    const choices = testServerChoices(db, servers);
    const usable = choices.filter((c) => !c.why);
    // A secondary already has the room and the version for a copy; else the first server that can.
    const preferred = s.server_id ?? (usable.find((c) => db.replicas.some((r) => r.server_id === c.server.id && r.role === 'secondary')) ?? usable[0])?.server.id;
    const enabled = field('Test restores', h('input.switch', { type: 'checkbox', switch: true, role: 'switch', name: 'enabled', checked: !!s.enabled }));
    const server = h(
        'select',
        { name: 'server_id' },
        choices.map((c) => h('option', { value: c.server.id, selected: c.server.id === preferred, disabled: !!c.why }, c.why ? `${c.server.name} (${c.why})` : c.server.name)),
    );
    // The default (Settings), or a schedule of its own, whose fields only show when chosen.
    const which = h(
        'select',
        { name: 'which_schedule' },
        h('option', { value: 'default', selected: s.follows_default }, `The default (${describeSchedule(testDefault)})`),
        h('option', { value: 'own', selected: !s.follows_default }, 'Its own'),
    );
    const own = scheduleFields({ schedule: s.follows_default ? testDefault : s, kinds: ['daily', 'weekly', 'days'], withEnabled: false });
    const ownBox = h('fieldset.plain', own.fields);
    const sync = () => (ownBox.hidden = which.value !== 'own');
    which.addEventListener('change', sync);
    sync();
    const checkdb = t.checkdb_offered
        ? field(
              'Check the copy for corruption (DBCC CHECKDB)',
              h('input', { type: 'checkbox', name: 'checkdb', checked: s.checkdb !== false }),
              `Runs on the copy, so it does not slow down ${db.primary?.server_name ?? 'the primary'}. It often takes as long as the restore, and it finds damage that backup checksums cannot.`,
          )
        : h('p.small.muted', 'CHECKDB is not offered for master.');
    return formDialog({
        title: `Test restores of ${db.label ?? db.name}`,
        fields: [
            h('p.small.muted', 'Restores the newest backups as a temporary copy on another server, then drops it.'),
            enabled,
            field('Restore on', server),
            field('Schedule', which),
            ownBox,
            checkdb,
        ],
        onSubmit: (v) =>
            put(`/api/databases/${db.id}/test-restore`, {
                enabled: !!v.enabled,
                server_id: Number(v.server_id),
                checkdb: !!v.checkdb,
                ...(v.which_schedule === 'own' ? { follows_default: false, ...own.read(v) } : { follows_default: true }),
            }),
    });
}

async function testNow(db) {
    try {
        const r = await post(`/api/databases/${db.id}/test-restore/run`, {});
        toast(r.waiting ? `The test restore of ${db.name} waits for the one running on its server` : `Test restore of ${db.name} started`, 'ok');
    } catch (err) {
        toast(err.message, 'err');
    }
}

/** The TEST row's Schedule cell. */
/** "every 28 days", "Sundays", "daily": the time and start date are in the Next run column. */
function shortTestSchedule(s) {
    if (s.kind === 'daily') return 'daily';
    if (s.kind === 'weekly') return `${WEEKDAYS[s.weekday]}s`;
    return `every ${s.every_days} days`;
}

function testScheduleCell(db, choices) {
    const s = db.test_restore.schedule;
    if (!choices.length) return h('span.muted', 'Test restore cannot run on the primary server.');
    if (!s?.enabled) return tipBadge('off', '', TEST_OFF_HELP);
    if (!s.scheduled) {
        return [
            `${shortTestSchedule(s)} on ${s.server_name}`,
            ' ',
            tipBadge('default disabled', '', 'Follows the default TEST schedule in Settings, which is disabled: no test restores run on a schedule until it is switched on again, or until this database gets its own. Test now still works.'),
        ];
    }
    return [
        `${shortTestSchedule(s)} on ${s.server_name}`,
        s.checkdb ? [' ', tipBadge('CHECKDB', '', 'Each test restore is checked for corruption with DBCC CHECKDB.')] : null,
        ' ',
        s.follows_default
            ? tipBadge('default', '', 'Follows the default TEST schedule in Settings, and changes with it.')
            : tipBadge('custom', '', `${db.name} has its own test restore schedule: changing the default in Settings does not change it.`),
    ];
}

const TEST_STATUS = {
    succeeded: (r) => (r.checkdb === 'failed' ? ['ok, CHECKDB did not finish', 'warn'] : ['ok', 'ok']),
    failed: (r) => (r.checkdb === 'errors' ? [`CHECKDB: ${r.checkdb_errors} error${r.checkdb_errors === 1 ? '' : 's'}`, 'err'] : ['failed', 'err']),
    interrupted: () => ['interrupted', 'warn'],
    running: () => ['running', ''],
};

const testStatusBadge = (r) => badge(...(TEST_STATUS[r.status]?.(r) ?? [r.status, '']));

/** The TEST row's Last run cell: running, waiting for its server, or how the newest run ended. */
function testLastRun(db) {
    const t = db.test_restore;
    if (t.running) return [badge('running'), ` on ${t.running.serverName}, since `, timeTag(t.running.since)];
    if (t.waiting) {
        return tipBadge(
            'waiting',
            '',
            `Waits for the test restore of ${t.waiting.behind ?? 'another database'} on ${t.schedule?.server_name ?? 'its server'} to finish: one test restore runs at a time on each server, so their times can be compared.`,
        );
    }
    const r = t.last;
    if (!r) return '–';
    return [timeTag(r.finished_at), ' ', testStatusBadge(r), r.status === 'failed' && r.checkdb !== 'errors' && r.error ? h('div.small.error-text', r.error) : null];
}

function radio(name, value, label, checked = false) {
    const input = h('input', { type: 'radio', name, value, id: `r-${uid()}`, checked });
    return h('div.check', input, h('label', { for: input.id }, label));
}

const plural = (n, what) => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;

/** What "Automatic" does, in one line (plan: GET copy-source). */
function sourceText(plan) {
    const full = plan.full && `the FULL backup from ${formatTime(plan.full.backup_finish).slice(0, 16)} (${formatBytes(plan.full.size_bytes)})`;
    const logs = `${plural(plan.logs, 'log backup')}${plan.logs ? ` (${formatBytes(plan.log_bytes)})` : ''}`;
    if (plan.source === 'latest') {
        const parts = [full, plan.diff && `a DIFF (${formatBytes(plan.diff.size_bytes)})`, plan.logs && logs].filter(Boolean);
        return `Uses ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]}. No new backup needed.`;
    }
    if (plan.source === 'new_diff') return `Takes a new DIFF backup and uses ${full}. That is quicker than restoring ${logs}.`;
    if (plan.reason === 'large_diff') return 'Takes a new FULL backup, because much of the database has changed since the last one.';
    if (plan.reason === 'no_full') return 'Takes a new FULL backup first: there is none to start from yet.';
    return `Takes a new FULL backup, because the ones already taken cannot be used. ${plan.problem}`;
}

/**
 * Which backup a new copy starts from: a line that says so, and the choice behind "More…".
 * update(serverId) asks what Automatic would do for that server.
 */
function sourceChoice(db) {
    const TEXT = {
        new_full: 'Takes a new FULL backup first.',
        new_diff: 'Takes a new DIFF backup first, and uses the most recent FULL.',
        latest: 'Uses the most recent FULL (and DIFF) backup, and every log backup since. No new backup is taken.',
    };
    const line = h('p.small', { role: 'status' });
    const choices = h(
        'fieldset.choices',
        h('legend', 'Start from'),
        radio('source', 'auto', 'Automatic: whatever is quickest', true),
        radio('source', 'latest', 'The most recent FULL (and DIFF) backup already taken'),
        radio('source', 'new_diff', 'A new DIFF backup, on top of the most recent FULL'),
        radio('source', 'new_full', 'A new FULL backup'),
    );
    let auto = '';
    const show = () => (line.textContent = TEXT[choices.querySelector('input:checked').value] ?? auto);
    choices.addEventListener('change', show);
    const node = h(
        'div.source-choice',
        line,
        h('details.fold', h('summary', h('span.more-label', 'More…'), h('span.small.muted', ' which backup to start from')), h('div.stack', choices)),
    );
    let asked = 0;
    const update = async (serverId) => {
        const mine = ++asked;
        auto = '';
        show();
        try {
            const plan = await get(`/api/databases/${db.id}/copy-source?server_id=${serverId}`);
            if (mine === asked) auto = sourceText(plan);
        } catch {
            /* the line stays empty: it is chosen when the copy starts */
        }
        if (mine === asked) show();
    };
    return { node, update };
}

function confirmNameInput(name) {
    return h('input', { type: 'text', name, autocomplete: 'off', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false' });
}

/** "Add secondary": pick a server, the backup to start from and the restore mode. */
const MODE_LABEL = { norecovery: 'Not readable (NORECOVERY)', standby: 'Readable between restores (STANDBY)' };

/** The secondary's restore mode, explained for people who do not live in SQL Server. */
function restoreModeFields({ mode = 'norecovery' } = {}) {
    const select = h(
        'select',
        { name: 'restore_mode' },
        h('option', { value: 'norecovery', selected: mode === 'norecovery' }, `${MODE_LABEL.norecovery}, recommended`),
        h('option', { value: 'standby', selected: mode === 'standby' }, `${MODE_LABEL.standby}, for reports`),
    );
    const modeField = field(
        'Secondary copy',
        select,
        'Not readable: nobody can query the copy; it is only there to take over if the primary fails. ' +
            'Readable: people can run read-only queries (reports) on it and see the data as of the last restore. ' +
            'Each time a log is restored (as often as the LOG backups run), anyone using the copy is disconnected and their running queries are cancelled.',
    );
    return { select, fields: [modeField] };
}

/**
 * The copy's restore mode as a neutral tag (it is a choice, not a problem),
 * with what it means in a tooltip. Delay and pause show in the Behind column.
 */
function modeTag(r) {
    const delayed = r.restore_delay_minutes > 0;
    const never = delayed ? ' It is kept behind on purpose (restore delay), so it never takes over in a failover.' : '';
    if (r.restore_mode !== 'standby') {
        return tipBadge(
            'norecovery',
            '',
            `Not readable (NORECOVERY): nobody can query this copy. It only receives the primary's log backups${delayed ? '.' : ', ready to take over if the primary fails.'}${never}`,
        );
    }
    // Reinitializing or a rollback leaves it RESTORING; the next log restore makes it readable again.
    const notNow =
        r.live?.state === 'RESTORING' && !r.live.isInStandby ? ' Not readable right now: it becomes readable again with its next log restore.' : '';
    return tipBadge(
        'standby',
        '',
        'Readable between restores (STANDBY): people can run read-only queries (reports) on this copy and see the data as of its last restore. ' +
            `Each time a log backup is restored, everyone using it is disconnected and their running queries are cancelled.${notNow}${never}`,
    );
}

const MAX_DELAY_MINUTES = 7 * 24 * 60; // src/engine/restore-plan.js MAX_RESTORE_DELAY_MINUTES

async function seedDialog(db) {
    // Servers that already hold a copy are handled from their row in the Replicas table (Reinitialize).
    const servers = (await get('/api/servers')).filter((s) => s.enabled && !db.replicas.some((r) => r.server_id === s.id));
    if (!servers.length) {
        toast(`Every server already holds a copy of ${db.name}. Register another SQL Server first (Servers page).`, 'err');
        return null;
    }
    const target = h(
        'select',
        { name: 'server_id', required: true },
        servers.map((s) => h('option', { value: s.id }, s.name)),
    );
    const statusId = `st-${uid()}`;
    const status = h('p.status-text.muted', { id: statusId, role: 'status', 'aria-live': 'polite' });
    target.setAttribute('aria-describedby', statusId);

    const rm = restoreModeFields();
    const mode = rm.select;
    const overwriteBox = h('input', { type: 'checkbox', name: 'overwrite' });
    const confirm = confirmNameInput('confirm');
    const overwrite = h(
        'div.callout.err',
        { hidden: true },
        h('p', h('strong', `${db.name} already exists on this server. `), 'Adding the secondary replaces it. Its data is lost unless you have a backup of it.'),
        field('Overwrite the existing database', overwriteBox),
        field(`Type ${db.name} to confirm`, confirm),
    );
    const source = sourceChoice(db);

    // "Add secondary" stays unusable until the check says the server can take a secondary;
    // it keeps focus and points at the status text, which says why.
    let submit = null;
    let blocked = true;
    const setBlocked = (b) => {
        blocked = b;
        if (!submit) return;
        if (b) submit.setAttribute('aria-disabled', 'true');
        else submit.removeAttribute('aria-disabled');
    };

    let check = 0;
    const preflight = async () => {
        const mine = ++check;
        status.textContent = 'Checking the server…';
        setBlocked(true);
        overwrite.hidden = true;
        source.update(target.value);
        try {
            const pf = await get(`/api/databases/${db.id}/seed-preflight?server_id=${target.value}`);
            if (mine !== check) return;
            setBlocked(!pf.compat.ok);
            const notes = [];
            if (!pf.compat.ok) notes.push(pf.compat.reason);
            else if (pf.compat.reason) notes.push(pf.compat.reason);
            notes.push(`Files go to ${pf.dataPath} (data) and ${pf.logPath} (log).`);
            const standbyOk = pf.compat.standby && pf.standbyPath;
            mode.querySelector('option[value=standby]').disabled = !standbyOk;
            if (mode.value === 'standby' && !standbyOk) mode.value = 'norecovery';
            if (!standbyOk) {
                notes.push(
                    !pf.compat.standby
                        ? 'A read-only copy is not possible here: it needs the same SQL Server version on both servers.'
                        : 'A read-only copy is not possible here until the server has a STANDBY folder (edit the server).',
                );
            }
            if (pf.existsOnTarget) {
                overwrite.hidden = false;
                notes.push(
                    pf.existsOnTarget.sameDatabase
                        ? `That server already has an older copy of ${db.name}.`
                        : `That server already has a different database called ${db.name}.`,
                );
            }
            status.textContent = notes.join(' ');
            status.classList.toggle('error-text', !pf.compat.ok);
        } catch (err) {
            if (mine !== check) return;
            status.textContent = err.message;
            status.classList.add('error-text');
        }
    };
    target.addEventListener('change', preflight);
    preflight();

    return formDialog({
        title: `Add a secondary for ${db.name}`,
        fields: [
            field('Target server', target),
            status,
            source.node,
            ...rm.fields,
            overwrite,
        ],
        submitLabel: 'Add secondary',
        enterSubmits: true,
        onOpen: ({ submit: button }) => {
            submit = button;
            submit.setAttribute('aria-describedby', statusId);
            setBlocked(blocked);
        },
        onSubmit: (v) =>
            post(`/api/databases/${db.id}/secondaries`, {
                server_id: Number(v.server_id),
                source: v.source,
                restore_mode: v.restore_mode,
                overwrite: !overwrite.hidden && v.overwrite,
                confirm: v.confirm,
            }),
    });
}

function settingsDialog(db, r) {
    const rm = restoreModeFields({ mode: r.restore_mode });
    const delay = h('input', { type: 'number', name: 'restore_delay_minutes', min: 0, max: MAX_DELAY_MINUTES, step: 1, inputmode: 'numeric', value: r.restore_delay_minutes || 0 });
    return formDialog({
        title: `Shipping to ${r.server_name}`,
        fields: [
            ...rm.fields,
            field(
                'Restore delay (minutes)',
                delay,
                'Keeps this copy behind on purpose, so you can look at older data: for example, 120 keeps it 2 hours behind; 0 means no delay. ' +
                    'A delayed copy can never take over in a failover, and only a readable copy can be queried.',
            ),
            h('p.muted', 'Changes apply from the next log restore.'),
        ],
        onSubmit: (v) =>
            put(`/api/databases/${db.id}/replicas/${r.server_id}`, { restore_mode: v.restore_mode, restore_delay_minutes: Number(v.restore_delay_minutes || 0) }),
    });
}

/** Hold the restores of a delayed copy while someone looks at it. */
function pauseDialog(db, r) {
    const hours = h(
        'select',
        { name: 'hours' },
        [1, 4, 12, 24].map((n) => h('option', { value: n, selected: n === 4 }, n === 1 ? '1 hour' : `${n} hours`)),
    );
    return formDialog({
        title: `Pause synchronization to ${r.server_name}`,
        fields: [
            h('p', `${r.server_name} stops restoring log backups of ${db.name}, so nobody using the copy is disconnected while you look at it. Meanwhile the copy falls further behind.`),
            field('Pause for', hours, 'Restores resume automatically, or with Resume sync.'),
        ],
        submitLabel: 'Pause',
        onSubmit: (v) => post(`/api/databases/${db.id}/replicas/${r.server_id}/pause`, { hours: Number(v.hours) }),
    });
}

/** A delayed copy is never a failover target: a greyed-out Failover button that says why. */
function delayedFailoverButton(r) {
    const button = h('button.primary', { type: 'button', 'aria-disabled': 'true' }, 'Failover');
    const tip = tooltip(button, `${r.server_name} is kept ${delayText(r.restore_delay_minutes)} behind on purpose, so it can never take over. To fail over to it, set its restore delay to 0 first (Settings).`);
    button.addEventListener('click', () => tip.show());
    return [button, tip.tip];
}

const MOVE_LEAVES = 'Logins, SQL Server Agent jobs and linked servers belong to the server, not to the database. Create the ones it needs on the new server first, and point the applications there after the switch.';

/** "Move…": to which server, when users are interrupted, and what happens to the old copy. */
async function moveDialog(db) {
    const from = db.primary.server_name;
    const servers = (await get('/api/servers')).filter((s) => s.enabled && s.id !== db.primary.server_id);
    if (!servers.length) {
        toast(`There is no other server to move ${db.name} to. Register one first (Servers page).`, 'err');
        return null;
    }
    const target = h('select', { name: 'server_id', required: true }, servers.map((s) => h('option', { value: s.id }, s.name)));
    const statusId = `st-${uid()}`;
    const status = h('div.move-check', { id: statusId, role: 'status', 'aria-live': 'polite' });
    target.setAttribute('aria-describedby', statusId);

    const soon = new Date(Date.now() + 86_400_000);
    soon.setHours(3, 0, 0, 0);
    const time = h('input', { type: 'datetime-local', name: 'switch_at', value: localInputValue(soon).slice(0, 16) });
    const timeField = field('Time', time, 'Your local time. If the copy is not ready by then, the move stops and tells you, rather than switching over at a moment nobody expects.');
    const when = h(
        'fieldset.choices',
        h('legend', 'Switch over'),
        h('p.small.muted', `Copying does not disturb anyone. When ${db.name} switches over, its users are disconnected while the last changes are copied.`),
        radio('switch_when', 'ready', 'As soon as the copy is ready', true),
        radio('switch_when', 'at', 'At a set time'),
        radio('switch_when', 'ask', 'When I say so: a button on this page'),
        timeField,
    );
    when.addEventListener('change', () => {
        const at = when.querySelector('input:checked').value === 'at';
        timeField.hidden = !at;
        time.required = at;
    });
    timeField.hidden = true;

    const old = h(
        'fieldset.choices',
        h('legend', `The old copy on ${from}`),
        radio('old_copy', 'drop', `Drop it, once ${db.name} is online on the new server`, true),
        radio('old_copy', 'keep', 'Keep it as a secondary, so you can fail back'),
    );
    const source = sourceChoice(db);

    let submit = null;
    let blocked = true;
    const setBlocked = (b) => {
        blocked = b;
        if (b) submit?.setAttribute('aria-disabled', 'true');
        else submit?.removeAttribute('aria-disabled');
    };
    let check = 0;
    const preflight = async () => {
        const mine = ++check;
        setBlocked(true);
        clear(status).append(h('p.muted', 'Checking the server…'));
        source.update(target.value);
        try {
            const pf = await get(`/api/databases/${db.id}/move-preflight?server_id=${target.value}`);
            if (mine !== check) return;
            const keep = old.querySelector('input[value=keep]');
            keep.disabled = !pf.canKeep;
            if (!pf.canKeep && keep.checked) old.querySelector('input[value=drop]').checked = true;
            source.node.hidden = pf.hasCopy;
            clear(status).append(
                h(
                    'p',
                    pf.hasCopy
                        ? `${pf.to.name} is a secondary already, so there is nothing left to copy.`
                        : `${dbSize(pf.size)} to copy. Files go to ${pf.dataPath}${pf.logPath === pf.dataPath ? '' : ` (data) and ${pf.logPath} (log)`}.`,
                    pf.otherSecondaries.length ? ` ${pf.otherSecondaries.join(', ')} will receive the log backups from ${pf.to.name}.` : '',
                ),
                ...pf.warnings.map((w) => h('div.callout.warn', w)),
            );
            setBlocked(false);
        } catch (err) {
            if (mine === check) clear(status).append(h('p.error-text', err.message));
        }
    };
    target.addEventListener('change', preflight);
    preflight();

    return formDialog({
        title: `Move ${db.name} to another server`,
        fields: [
            field('Move to', target),
            status,
            when,
            old,
            source.node,
            h('div.callout.note', h('strong', 'Not moved with it. '), MOVE_LEAVES),
        ],
        submitLabel: 'Move',
        onOpen: ({ submit: button }) => {
            submit = button;
            submit.setAttribute('aria-describedby', statusId);
            setBlocked(blocked);
        },
        onSubmit: (v) =>
            post(`/api/databases/${db.id}/move`, {
                server_id: Number(v.server_id),
                switch_when: v.switch_when,
                switch_at: v.switch_when === 'at' ? new Date(v.switch_at).toISOString() : null,
                old_copy: v.old_copy,
                source: v.source,
            }),
    });
}

/** The move under way: what it is doing, and while it waits, the buttons to switch over or cancel. */
function moveCallout(db) {
    const m = db.move;
    if (!m || m.status !== 'running') return null; // one that stopped is listed with the stopped operations
    if (!m.waiting) return h('div.callout.note', h('p', h('strong', `Moving to ${m.to}. `), m.step ? `Now: ${m.step}. ` : '', h('a', { href: '#/activity' }, 'Follow it in Activity')));
    const answer = (action, options) =>
        formDialog({ ...options, onSubmit: () => post(`/api/databases/${db.id}/move/${action}`) }).catch((err) => toast(err.message, 'err'));
    return h(
        'div.callout.note',
        h('p', h('strong', `The copy on ${m.to} is ready. `), `${db.name} is still in use on ${m.from}, and the copy is kept up to date. `, m.switch_at ? ['It switches over at ', timeTag(m.switch_at), '.'] : 'Switch over when it suits its users.'),
        h(
            'div.actions',
            h(
                'button.primary',
                {
                    type: 'button',
                    onclick: () =>
                        answer('switch', {
                            title: `Switch ${db.name} over to ${m.to} now?`,
                            fields: [h('p', `Everyone using ${db.name} on ${m.from} is disconnected, and the last changes are copied. After that, applications have to connect to ${m.to}.`), h('p.muted', MOVE_LEAVES)],
                            submitLabel: 'Switch over now',
                        }),
                },
                'Switch over now',
            ),
            h(
                'button',
                {
                    type: 'button',
                    onclick: () =>
                        answer('cancel', {
                            title: `Cancel the move to ${m.to}?`,
                            fields: [h('p', `${db.name} stays on ${m.from}. `, m.made_copy ? `The copy on ${m.to} is dropped.` : `${m.to} stays a secondary, as it was before.`)],
                            submitLabel: 'Cancel the move',
                            cancelLabel: 'Keep it going',
                        }),
                },
                'Cancel the move',
            ),
        ),
    );
}

/** "Move…"; when it cannot be used, its tooltip says why. System databases never move, so they have none. */
function moveButton(db) {
    if (db.system) return null;
    const reason = db.backup_only
        ? `${db.name} is managed as backups only, and a move needs log backups. Switch it to FULL recovery, stop managing it, then manage it again.`
        : !db.primary
          ? `${db.name} has no primary to move.`
          : db.move
            ? `${db.name} is already being moved to ${db.move.to}.`
            : null;
    if (!reason) return dialogButton('Move…', () => moveDialog(db));
    const button = h('button', { type: 'button', 'aria-disabled': 'true' }, 'Move…');
    const { tip, show } = tooltip(button, reason);
    button.addEventListener('click', show);
    return [button, tip];
}

/**
 * "Remove": stop shipping to a secondary, and say what happens to its copy
 * there. Dropping it is the default. An out-of-sync copy is only ever left as it is.
 */
async function removeDialog(db, r) {
    const where = r.server_name;
    const readable = r.restore_mode === 'standby';
    const choices =
        r.role === 'secondary'
            ? h(
                  'fieldset.choices',
                  h('legend', `The old copy of ${db.name} on ${where}`),
                  radio('action', 'drop', 'Drop it.', true),
                  radio('action', 'recover', 'Bring it online as a standalone database (RECOVERY)'),
                  radio('action', 'leave', readable ? 'Leave it read-only (STANDBY), no longer updated' : 'Leave it offline, restoring (NORECOVERY)'),
              )
            : null;
    const res = await formDialog({
        title: `Stop shipping ${db.name} to ${where}?`,
        fields: [
            h('p', `${where} is removed from ${db.name}'s replicas and no more logs are restored there.`),
            choices ?? h('p', `The out-of-sync copy on ${where} is left exactly as it is.`),
            field(`Type ${db.name} to confirm`, confirmNameInput('confirm')),
        ].filter((x) => x !== null),
        submitLabel: 'Remove secondary',
        danger: true,
        enterSubmits: true,
        onSubmit: (v) => post(`/api/databases/${db.id}/replicas/${r.server_id}/remove`, { confirm: v.confirm, action: v.action ?? 'leave' }),
    });
    if (res?.outcome) toast(res.outcome, 'ok');
    return res;
}

function previewList(pf) {
    const items = [];
    if (pf.target.error) items.push(h('li.error-text', pf.target.error));
    const n = pf.chain.logsToApply;
    items.push(
        h(
            'li',
            n == null
                ? `Mostly-On could not work out how far behind ${pf.target.name} is.`
                : n === 0
                  ? `${pf.target.name} has restored every log backup taken so far.`
                  : `${pf.target.name} restores ${n} more log backup${n === 1 ? '' : 's'} before it takes over.`,
        ),
    );
    if (pf.chain.gap) items.push(h('li.error-text', `A log backup is missing, so ${pf.target.name} can only be brought up to an earlier point. ${pf.chain.gap}`));
    for (const o of pf.otherSecondaries) items.push(h('li', `${o.server}: ${o.note}.`));
    if (pf.oldPrimaryCanFollow) items.push(h('li.error-text', pf.oldPrimaryCanFollow));
    return h('ul', items);
}

/** What happens to the old primary, for the current state of the tail-log checkbox. */
function tailOutcome(pf, tailLog) {
    const old = pf.oldPrimary.name;
    const since = pf.dataLoss.since ? [timeTag(pf.dataLoss.since), ` (${formatDuration(pf.dataLoss.seconds)} ago)`] : 'the last shipped log (time unknown)';
    if (tailLog && pf.plannedPossible) {
        return h('p', `${old} disconnects all users of the database, takes the tail-log backup and becomes the secondary. Nothing is lost.`);
    }
    if (tailLog) {
        return h(
            'div.callout.warn',
            h('strong', 'Data may be lost. '),
            `A failover without data loss is not possible: ${pf.plannedBlocker}. Mostly-On attempts a best-effort tail-log backup on ${old}; transactions committed after `,
            since,
            ' that it cannot capture are lost. ',
            `${old} is then marked out of sync and must be reinitialized from the new primary (Reinitialize).`,
        );
    }
    return h(
        'div.callout.err',
        h('strong', 'Without a tail-log backup, data will be lost. '),
        `Transactions committed on ${old} after `,
        since,
        ` will never reach ${pf.target.name}. `,
        `${old} will be set OFFLINE so nothing can keep writing to it. `,
        pf.plannedPossible ? h('strong', `${old} looks healthy: with the tail-log backup, nothing would be lost.`) : '',
    );
}

async function failoverDialog(db, r) {
    const pf = await get(`/api/databases/${db.id}/failover-preview?server_id=${r.server_id}`);
    const old = pf.oldPrimary.name;
    const outcomeId = `tail-outcome-${r.server_id}`;
    const tail = h('input', { type: 'checkbox', name: 'tail_log', checked: pf.oldPrimary.reachable, 'aria-describedby': outcomeId });
    // Polite live region: unchecking the box announces the data-loss warning.
    const outcome = h('div', { id: outcomeId, 'aria-live': 'polite' });
    const sync = () => clear(outcome).append(tailOutcome(pf, tail.checked));
    tail.addEventListener('change', sync);
    sync();
    const lastCheck = pf.oldPrimary.checkedAt ? [' at the last check (', timeTag(pf.oldPrimary.checkedAt), ')'] : '';
    return formDialog({
        title: `Fail over ${db.name} to ${r.server_name}`,
        fields: [
            previewList(pf),
            field(
                `Perform tail log backup on ${old}`,
                tail,
                [
                    `A final log backup of ${old} that captures the transactions not yet copied to ${r.server_name}. ` +
                        `${old} was ${pf.oldPrimary.reachable ? `reachable (${pf.oldPrimary.state ? stateText({ state: pf.oldPrimary.state, isInStandby: pf.oldPrimary.state === 'STANDBY' }, 'primary') : 'database state unknown'})` : 'unreachable'}`,
                    lastCheck,
                    '.',
                ],
            ),
            outcome,
        ],
        submitLabel: 'Fail over',
        danger: true,
        onSubmit: (v) =>
            post(`/api/databases/${db.id}/failover`, {
                server_id: r.server_id,
                tail_log: v.tail_log,
                // The dialog showed a data-loss warning; the server refuses a lossy failover without this.
                accept_data_loss: !(v.tail_log && pf.plannedPossible),
            }),
    });
}

function reseedDialog(db, r) {
    const rm = restoreModeFields({ mode: r.restore_mode || 'norecovery' });
    const source = sourceChoice(db);
    source.update(r.server_id);
    return formDialog({
        title: `Reinitialize ${db.name} on ${r.server_name}`,
        fields: [
            h('p', `The copy on ${r.server_name} is replaced with a fresh copy from the primary, and becomes a working secondary again.`),
            field(
                'Back up the current copy first (safety backup)',
                h('input', { type: 'checkbox', name: 'safety_backup', checked: true }),
                'Recommended. After a failover, the old copy may hold the only record of transactions the new primary never received. ' +
                    'The backup goes to the DIVERGED folder of the backup share and is never deleted automatically. Skipped if the copy cannot be backed up (for example while it is receiving logs).',
            ),
            source.node,
            ...rm.fields,
            field(`Type ${db.name} to confirm`, confirmNameInput('confirm')),
        ],
        submitLabel: 'Reinitialize',
        danger: true,
        enterSubmits: true,
        onSubmit: (v) =>
            post(`/api/databases/${db.id}/replicas/${r.server_id}/reseed`, {
                confirm: v.confirm,
                safety_backup: v.safety_backup,
                source: v.source,
                restore_mode: v.restore_mode,
            }),
    });
}

function takeOfflineDialog(db, r) {
    return formDialog({
        title: `Take the old copy on ${r.server_name} offline?`,
        fields: [
            h('p', `Everyone using ${db.name} on ${r.server_name} is disconnected and the database is set OFFLINE, so no application can keep writing to it. You can still reinitialize it later.`),
            field(`Type ${db.name} to confirm`, confirmNameInput('confirm')),
        ],
        submitLabel: 'Take offline',
        danger: true,
        enterSubmits: true,
        onSubmit: (v) => post(`/api/databases/${db.id}/replicas/${r.server_id}/take-offline`, { confirm: v.confirm }),
    });
}

// --- point-in-time restore ------------------------------------------------------------

const pad = (n) => String(n).padStart(2, '0');

/** A Date as the value of <input type=datetime-local> (the browser's local time, seconds included). */
function localInputValue(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function offsetText(minutes) {
    const m = Math.abs(minutes);
    return `UTC${minutes < 0 ? '−' : '+'}${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** The same point in time on a server's clock, e.g. "2026-11-21 13:15:00 (UTC+00:00)". */
function serverClock(d, offsetMinutes) {
    const s = new Date(d.getTime() + offsetMinutes * 60_000).toISOString();
    return `${s.slice(0, 10)} ${s.slice(11, 19)} (${offsetText(offsetMinutes)})`;
}

/** A default name for a copy: Sales_20261121_1415 (the point in time, local time). */
function copyName(db, d) {
    return `${db.name}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`.slice(0, 100);
}

const copyNameInput = () =>
    h('input', { type: 'text', name: 'new_name', required: true, maxlength: 100, pattern: '[A-Za-z0-9_][A-Za-z0-9_\\-]*', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false' });

/**
 * What putting the database back does to the people using it and to its secondaries, as list items.
 *   what: 'rollback' or 'restore'; to: 'point in time' or 'backup'; extra: more items, after the first
 */
function putBackConsequences(db, { what, to, extra = [] }) {
    const secondaries = (db.replicas || []).filter((r) => r.role === 'secondary');
    const names = secondaries.filter((r) => !(r.restore_delay_minutes > 0)).map((r) => r.server_name);
    const delayed = secondaries.filter((r) => r.restore_delay_minutes > 0).map((r) => r.server_name); // they get their own line
    const one = delayed.length === 1;
    return [
        h('li', `Everyone using ${db.name} on ${db.primary?.server_name} is disconnected, and it accepts no changes until the ${what} is done.`),
        ...extra,
        names.length
            ? h('li', `${names.join(' and ')} ${names.length === 1 ? `is restored to the same ${to} and then continues` : `are restored to the same ${to} and then continue`} as usual. A secondary that cannot be restored is marked for reinitializing.`)
            : null,
        delayed.length
            ? h(
                  'li',
                  `${delayed.join(' and ')} ${one ? 'is' : 'are'} kept behind on purpose (restore delay), and the ${what} brings ${one ? 'it' : 'them'} to the same ${to} too: ` +
                      `the older data ${one ? 'it shows' : 'they show'} now is replaced. To keep that view, restore a copy as it was then first.`,
              )
            : null,
    ];
}

// --- pinned backups ----------------------------------------------------------------------

const MAX_PIN_NAME = 100; // src/http/routes/databases.js has the same limit

const pinNameField = (value = '') =>
    field('Name (optional)', h('input', { type: 'text', name: 'name', maxlength: MAX_PIN_NAME, value, autocomplete: 'off' }), 'What it is, for example "Before release 4.2".');

const setPin = (db, f, body) => put(`/api/databases/${db.id}/backups/${f.id}/pin`, body);

/** "Full backup (pinned)…": a FULL backup that retention never deletes. */
function pinnedBackupDialog(db) {
    return formDialog({
        title: `Take a pinned backup of ${db.label ?? db.name}`,
        fields: [
            h('p', db.system ? 'A full backup that is kept until you unpin it.' : `A full backup that is kept until you unpin it. You can put ${db.name} back to exactly this backup at any time.`),
            pinNameField(),
        ],
        submitLabel: 'Back up',
        enterSubmits: true,
        onSubmit: (v) => post(`/api/databases/${db.id}/backups`, { type: 'FULL', pinned: true, name: v.name }),
    });
}

function renamePinDialog(db, f) {
    return formDialog({
        title: 'Rename pinned backup',
        fields: [h('p', 'Full backup from ', timeTag(f.backup_finish), '.'), pinNameField(f.pin_name ?? '')],
        enterSubmits: true,
        onSubmit: (v) => setPin(db, f, { pinned: true, name: v.name }),
    });
}

/** Unpins; asks first when the next clean-up would delete the file. Resolves to false if cancelled. */
async function unpin(db, f, settings) {
    const r = db.retention.effective;
    const days = Math.max(r.full, r.diff, r.log); // as retention does (engine/retention-rules.js safeRetention())
    if (settings['retention.enabled'] && f.file_status === 'present' && Date.now() - new Date(f.backup_finish) > days * 86_400_000) {
        const ok = await formDialog({
            title: 'Unpin this backup?',
            fields: [h('p', f.pin_name ? `“${f.pin_name}”, from ` : 'The full backup from ', timeTag(f.backup_finish), `, is older than the ${days} days full backups are kept. Once it is unpinned, the next clean-up may delete it.`)],
            submitLabel: 'Unpin',
            danger: true,
            onSubmit: () => setPin(db, f, { pinned: false }),
        });
        return !!ok;
    }
    await setPin(db, f, { pinned: false });
    return true;
}

/** What restoring a full backup over the database does. since: from when changes are lost (text or an element). */
function overwriteCallout(db, since) {
    const noLog = db.recovery_model && db.recovery_model !== 'FULL';
    return h(
        'div.callout.err',
        h('p', h('strong', `Every change made to ${db.name} `, since, ' disappears from the database.')),
        h(
            'ul',
            putBackConsequences(db, {
                what: 'restore',
                to: 'backup',
                extra: noLog ? [h('li', `${db.name} is in ${db.recovery_model} recovery, so changes made since its last full backup are not in any backup: they are lost for good.`)] : [],
            }),
            h('li', `If you might want to come back to how it is now, cancel and take a ${db.backup_only ? 'full' : 'pinned'} backup first (Backup menu).`),
        ),
    );
}

/** Put the database back to one pinned backup: nothing to choose, only to confirm. */
function restorePinnedDialog(db, f) {
    return formDialog({
        title: f.pin_name ? `Restore ${db.name} to “${f.pin_name}”?` : `Restore ${db.name} to this backup?`,
        fields: [
            h('p', `${db.name} goes back to exactly how it was when this backup was taken, `, timeTag(f.backup_finish), '.'),
            overwriteCallout(db, 'since then'),
            field(`Type ${db.name} to confirm`, confirmNameInput('confirm')),
        ],
        submitLabel: 'Restore',
        danger: true,
        enterSubmits: true,
        onSubmit: (v) => post(`/api/databases/${db.id}/backups/${f.id}/restore`, { confirm: v.confirm }),
    });
}

/**
 * "Restore…" of a backups-only database: it has no point-in-time restore, so choose one of its
 * full backups instead, and restore it as a copy or over the database.
 */
async function restoreFullDialog(db, servers) {
    const files = await get(`/api/databases/${db.id}/restorable-fulls`);
    const newest = files.find((f) => !f.problem);
    if (!newest) {
        toast(`${db.name} cannot be restored yet: it has no full backup on the backup share.`, 'err');
        return null;
    }
    const label = (f) =>
        [formatTime(f.backup_finish), formatBytes(f.size_bytes), f.pinned_at ? (f.pin_name ? `pinned: ${f.pin_name}` : 'pinned') : null, f.problem ? `an earlier database called ${db.name}` : null]
            .filter(Boolean)
            .join(' · ');
    const select = h(
        'select',
        { name: 'file_id' },
        files.map((f) => h('option', { value: f.id, selected: f === newest, disabled: !!f.problem }, label(f))),
    );
    const chosen = () => files.find((f) => f.id === Number(select.value));

    // On its own server first: that is where someone would copy rows back from it.
    const choices = restoreServerChoices(db, servers).filter((c) => c.server.health?.ok);
    const usable = choices.filter((c) => !c.why);
    const preferred = usable.find((c) => c.server.id === db.primary?.server_id) ?? usable[0];
    const serverSelect = h(
        'select',
        { name: 'target_server_id' },
        choices.map((c) => h('option', { value: c.server.id, selected: c === preferred, disabled: !!c.why }, c.why ? `${c.server.name} (${c.why})` : c.server.name)),
    );
    const nameInput = copyNameInput();
    let nameEdited = false;
    nameInput.addEventListener('input', () => {
        nameEdited = true;
    });
    const copyGroup = h('fieldset.plain', field('Restore to', serverSelect), field('Name of the restored database', nameInput, 'Letters, digits, _ and -.'));
    const since = h('span');
    const overwriteGroup = h('fieldset.plain', { hidden: true, disabled: true }, overwriteCallout(db, since), field(`Type ${db.name} to confirm`, confirmNameInput('confirm')));
    const modes = h(
        'fieldset.choices',
        h('legend', 'What to do'),
        radio('mode', 'copy', 'Restore a fresh copy (existing database is unchanged)', true),
        radio('mode', 'rollback', `Put ${db.name} itself back to this backup`),
    );
    const sync = () => {
        const overwrite = modes.querySelector('input[value=rollback]').checked;
        copyGroup.hidden = copyGroup.disabled = overwrite;
        overwriteGroup.hidden = overwriteGroup.disabled = !overwrite;
        since.replaceChildren('after ', timeTag(chosen().backup_finish));
        if (!nameEdited) nameInput.value = copyName(db, new Date(chosen().backup_finish));
    };
    select.addEventListener('change', sync);
    modes.addEventListener('change', sync);
    sync();
    return formDialog({
        title: `Restore ${db.name}`,
        fields: [field('Full backup to restore', select, `${db.name} exactly as it was when this backup was taken.`), modes, copyGroup, overwriteGroup],
        submitLabel: 'Restore',
        enterSubmits: true,
        onSubmit: (v) => {
            const url = `/api/databases/${db.id}/backups/${v.file_id}/restore`;
            if (v.mode === 'rollback') return post(url, { mode: 'rollback', confirm: v.confirm });
            if (!v.target_server_id) throw new Error('No server that can restore this backup is reachable right now');
            return post(url, { mode: 'copy', target_server_id: Number(v.target_server_id), new_name: v.new_name });
        },
    });
}

/** "Restore…" of a pinned backup; when it cannot be used, its tooltip says why. System databases have none. */
function restorePinnedButton(db, f) {
    if (db.system) return null;
    if (!f.problem) return dialogButton('Restore…', () => restorePinnedDialog(db, f), 'button.primary');
    const button = h('button', { type: 'button', 'aria-disabled': 'true' }, 'Restore…');
    const { tip, show } = tooltip(button, f.problem);
    button.addEventListener('click', show);
    return [button, tip];
}

/** The pinned backups, on the page itself so that restoring one takes no searching. Nothing without any. */
function pinnedTable(db, settings, reload) {
    if (!db.pinned_backups.length) return [];
    const act = (fn) => async () => {
        try {
            if (await fn()) reload();
        } catch (err) {
            toast(err.message, 'err');
        }
    };
    return [
        h('h2', 'Pinned backups'),
        h('p.muted', 'Full backups that are kept until you unpin them.', db.system ? '' : ` Restore puts ${db.name} back to exactly that backup.`),
        dataTable({
            caption: 'Pinned backups',
            rows: db.pinned_backups,
            columns: [
                { label: 'Name', header: true, cell: (f) => f.pin_name ?? h('span.muted', 'no name') },
                { label: 'Taken', cell: (f) => [timeTag(f.backup_finish), f.file_status === 'present' ? null : [' ', badge(...FILE_STATUS[f.file_status])]] },
                { label: 'Size', num: true, cell: (f) => formatBytes(f.size_bytes) },
                {
                    label: 'Actions',
                    cell: (f) =>
                        h(
                            'div.actions',
                            restorePinnedButton(db, f),
                            h('button', { type: 'button', onclick: act(() => renamePinDialog(db, f)) }, 'Rename'),
                            h('button', { type: 'button', onclick: act(() => unpin(db, f, settings)) }, 'Unpin'),
                        ),
                },
            ],
        }),
    ];
}

/** The Pinned column of the backup history: an on/off switch for a FULL backup that is still on disk. */
function pinSwitch(db, f, settings, reload) {
    if (f.type !== 'FULL' || (f.file_status !== 'present' && !f.pinned_at)) return '';
    const sw = h('input.switch', { type: 'checkbox', switch: true, role: 'switch', id: `pin-${f.id}`, checked: !!f.pinned_at, 'aria-label': `Pin the full backup from ${formatTime(f.backup_finish)}` });
    sw.addEventListener('change', async () => {
        const on = sw.checked;
        sw.disabled = true; // one change at a time
        try {
            if (on) {
                await setPin(db, f, { pinned: true });
                toast('Backup pinned: it is kept until you unpin it', 'ok');
            } else if (!(await unpin(db, f, settings))) {
                sw.checked = true;
                return;
            }
            sw.disabled = false;
            sw.focus({ preventScroll: true });
            reload();
        } catch (err) {
            sw.checked = !on;
            toast(err.message, 'err');
        } finally {
            sw.disabled = false;
        }
    });
    return sw;
}

async function pointInTimeDialog(db) {
    const range = await get(`/api/databases/${db.id}/restore-range`);
    if (!range.from) {
        toast(`${db.name} cannot be restored to a point in time yet: ${range.problem}`, 'err');
        return null;
    }
    const from = new Date(range.from);
    const until = range.untilNow ? new Date(range.now) : new Date(range.to ?? range.from);
    const primaryName = range.primary.name;

    const atInput = h('input', {
        type: 'datetime-local',
        name: 'at',
        step: 1,
        required: true,
        min: localInputValue(from),
        max: localInputValue(until),
        value: localInputValue(new Date(Math.max(from.getTime(), until.getTime() - 15 * 60_000))),
    });
    const atField = field(
        `Restore to (your time, ${offsetText(-new Date().getTimezoneOffset())})`,
        atInput,
        `Date and time, to the second, or drag the slider below.${range.untilNow ? ' Its last stop is Now: everything up to when you click Restore.' : ''}`,
    );
    // Now (the slider's last stop): the field says so instead of a time, which would be the time the
    // dialog was opened, and the restore goes up to when it starts. Clicking it, or typing, picks a time.
    const nowInput = h('input', { type: 'text', id: `${atInput.id}-now`, value: 'Now', readonly: true, hidden: true, 'aria-describedby': atInput.getAttribute('aria-describedby') });
    atInput.after(nowInput);
    let atNow = false;
    const setNow = (on) => {
        atNow = on;
        atInput.hidden = atInput.disabled = on; // disabled: not validated while hidden
        nowInput.hidden = !on;
        atField.querySelector('label').htmlFor = on ? nowInput.id : atInput.id;
    };
    const pickTime = () => {
        setNow(false);
        atInput.value = localInputValue(until);
        atInput.focus();
        sync();
    };
    nowInput.addEventListener('click', pickTime);
    nowInput.addEventListener('keydown', (e) => {
        if (/^[0-9 ]$/.test(e.key) || e.key === 'Backspace' || e.key === 'Delete') {
            e.preventDefault();
            pickTime();
        }
    });
    // The point in time on the primary's clock, when it differs from this browser's. Not a live
    // region: dragging the slider would announce it at every step.
    const clock = h('p.small.muted');
    const chosen = () => (atNow ? new Date() : atInput.value ? new Date(atInput.value) : null);

    // A slider over the same range, one step per second, kept in sync with the field. While the
    // backups can reach now, one more stop after the last second: Now.
    const toSec = (d) => Math.floor(d.getTime() / 1000);
    const nowStop = range.untilNow ? toSec(until) + 1 : null;
    const slider = h('input.range', { type: 'range', min: toSec(from), max: nowStop ?? toSec(until), step: 1, 'aria-label': 'Point in time to restore to' });
    const syncSlider = () => {
        const d = chosen();
        if (atNow) slider.value = String(nowStop);
        else if (d) slider.value = String(toSec(d));
        slider.setAttribute('aria-valuetext', atNow ? 'now' : d ? formatTime(d.toISOString()) : 'no point in time chosen');
        slider.style.setProperty('--control-value', slider.value);
    };
    slider.addEventListener('input', () => {
        const v = Number(slider.value);
        setNow(v === nowStop);
        if (!atNow) atInput.value = localInputValue(new Date(v * 1000));
        atInput.setCustomValidity('');
        sync();
    });
    const sliderBlock = h(
        'div.range-block',
        slider,
        h('div.range-ends.small.muted', { 'aria-hidden': 'true' }, h('span', 'earliest possible'), h('span', range.untilNow ? 'now' : timeTag(range.to ?? range.from))),
    );

    const servers = range.servers.filter((s) => s.ok);
    const preferred = servers.find((s) => s.role === 'secondary') ?? servers[0];
    const serverSelect = h(
        'select',
        { name: 'target_server_id' },
        servers.map((s) => h('option', { value: s.id, selected: s === preferred }, `${s.name}${s.role === 'primary' ? ' (the primary)' : s.role === 'secondary' ? ' (a secondary)' : ''}`)),
    );
    const nameInput = copyNameInput();
    let nameEdited = false;
    nameInput.addEventListener('input', () => {
        nameEdited = true;
    });

    const lost = h('strong');
    const copyGroup = h(
        'fieldset.plain',
        field('Restore to', serverSelect, ''),
        field('Name of the restored database', nameInput, 'Letters, digits, _ and -.'),
    );
    const rollbackGroup = h(
        'fieldset.plain',
        { hidden: true, disabled: true },
        h(
            'div.callout.err',
            h('p', h('strong', `Every change made to ${db.name} after `), lost, h('strong', ' disappears from the database.')),
            h(
                'ul',
                putBackConsequences(db, {
                    what: 'rollback',
                    to: 'point in time',
                    extra: [h('li', 'If you might need some of those changes, restore a copy as it is now first, before rolling back.')],
                }),
            ),
        ),
        field(`Type ${db.name} to confirm`, confirmNameInput('confirm')),
    );

    const modes = h(
        'fieldset.choices',
        h('legend', 'What to do'),
        radio('mode', 'copy', 'Restore a fresh copy (existing database is unchanged)', true),
        radio('mode', 'rollback', `Roll back ${db.name} to that point in time on all replicas`),
    );

    const sync = () => {
        const d = chosen();
        const rollback = modes.querySelector('input[value=rollback]').checked;
        copyGroup.hidden = copyGroup.disabled = rollback;
        rollbackGroup.hidden = rollbackGroup.disabled = !rollback;
        lost.replaceChildren(d && !atNow ? timeTag(d.toISOString()) : 'the point in time you choose');
        if (d && !nameEdited) nameInput.value = copyName(db, d);
        const offset = range.primary.tz_offset_minutes;
        clear(clock).append(d && !atNow && offset != null && offset !== -d.getTimezoneOffset() ? `That is ${serverClock(d, offset)} on ${primaryName}'s clock.` : '');
        syncSlider();
    };
    atInput.addEventListener('input', sync);
    modes.addEventListener('change', sync);
    sync();

    const span = range.untilNow
        ? ['any point in time from ', timeTag(range.from), ' until now.']
        : ['any point in time from ', timeTag(range.from), ', but no later than ', timeTag(range.to ?? range.from), ` because ${primaryName} is not reachable.`];

    return formDialog({
        title: `Restore ${db.name}`,
        fields: [
            h('p', `Mostly-On can restore ${db.name} to `, span),
            atField,
            sliderBlock,
            clock,
            modes,
            copyGroup,
            rollbackGroup,
        ],
        submitLabel: 'Restore',
        enterSubmits: true,
        onSubmit: (v) => {
            const d = chosen();
            if (!d) throw new Error('Choose the date and time to restore to');
            if (atNow && v.mode === 'rollback') throw new Error(`Rolling ${db.name} back to now would change nothing. Choose an earlier point in time.`);
            // Now: the server takes the time when the restore starts.
            const at = atNow ? 'now' : d.toISOString();
            return v.mode === 'rollback'
                ? post(`/api/databases/${db.id}/point-in-time`, { mode: 'rollback', at, confirm: v.confirm })
                : post(`/api/databases/${db.id}/point-in-time`, { mode: 'copy', at, target_server_id: Number(v.target_server_id), new_name: v.new_name });
        },
    });
}

async function replicaAction(fn, okMessage) {
    try {
        await fn();
        if (okMessage) toast(okMessage, 'ok');
    } catch (err) {
        toast(err.message, 'err');
    }
}

function dialogButton(label, open, cls = 'button') {
    return h(
        cls,
        {
            type: 'button',
            onclick: async () => {
                try {
                    const res = await open();
                    if (res?.operation) toast(`Operation #${res.operation.id} started`, 'ok');
                } catch (err) {
                    toast(err.message, 'err');
                }
            },
        },
        label,
    );
}

function replicaActions(db, r, reload) {
    if (r.role === 'primary') return '';
    if (r.role === 'diverged') {
        return h(
            'div.actions',
            dialogButton('Reinitialize', () => reseedDialog(db, r), 'button.primary'),
            r.live && r.live.state !== 'OFFLINE' ? dialogButton('Take offline', () => takeOfflineDialog(db, r), 'button.danger') : null,
            h(
                'button',
                {
                    type: 'button',
                    onclick: async () => {
                        if (await removeDialog(db, r)) reload();
                    },
                },
                'Remove',
            ),
        );
    }
    return h(
        'div.actions',
        ['ok', 'broken'].includes(r.chain_state)
            ? r.restore_delay_minutes > 0
                ? delayedFailoverButton(r)
                : dialogButton('Failover', () => failoverDialog(db, r), 'button.primary')
            : null,
        r.restore_delay_minutes > 0 && r.chain_state === 'ok'
            ? restoresPaused(r)
                ? h('button', { type: 'button', onclick: async () => { await replicaAction(() => post(`/api/databases/${db.id}/replicas/${r.server_id}/resume`), `Restores on ${r.server_name} resume`); reload(); } }, 'Resume sync')
                : h('button', { type: 'button', onclick: async () => { if (await pauseDialog(db, r)) reload(); } }, 'Pause sync…')
            : null,
        r.chain_state === 'needs_reseed' ? dialogButton('Reinitialize', () => reseedDialog(db, r), 'button.primary') : null,
        ['broken', 'needs_reseed'].includes(r.chain_state)
            ? h('button', { type: 'button', onclick: () => replicaAction(() => post(`/api/databases/${db.id}/replicas/${r.server_id}/recheck`), `Trying ${r.server_name} again`) }, 'Try again')
            : null,
        h(
            'button',
            {
                type: 'button',
                onclick: async () => {
                    if (await settingsDialog(db, r)) reload();
                },
            },
            'Settings',
        ),
        h(
            'button.danger',
            {
                type: 'button',
                onclick: async () => {
                    if (await removeDialog(db, r)) reload();
                },
            },
            'Remove',
        ),
    );
}

/**
 * The database's own retention days. Empty fields use the global default
 * (shown as placeholder); the same FULL >= DIFF/LOG rule as the server.
 */
function retentionForm(db, settings, reload) {
    const defaults = { full: settings['retention.full_days'], diff: settings['retention.diff_days'], log: settings['retention.log_days'] };
    const own = db.retention?.own || {};
    const input = (key) =>
        h('input', { type: 'number', name: key, min: 1, max: 3650, step: 1, inputmode: 'numeric', value: own[key] ?? '', placeholder: `${defaults[key]} (default)` });
    const inputs = { full: input('full'), diff: input('diff'), log: input('log') };
    const problem = h('p.error-text', { role: 'alert' });
    const save = h('button.primary', { type: 'submit' }, 'Set retention');
    const clearBtn = h('button', { type: 'button' }, 'Revert to defaults');
    const valueOf = (k) => (inputs[k].value === '' ? null : Number(inputs[k].value));
    const submit = async (body) => {
        const effective = { full: body.full_days ?? defaults.full, diff: body.diff_days ?? defaults.diff, log: body.log_days ?? defaults.log };
        problem.textContent = retentionProblem(effective) || '';
        if (problem.textContent) return;
        save.disabled = true;
        try {
            await put(`/api/databases/${db.id}/retention`, body);
            toast(`Retention of ${db.name} saved`, 'ok');
            reload();
        } catch (err) {
            problem.textContent = err.message;
        } finally {
            save.disabled = false;
        }
    };
    const form = h(
        'form.stack.settings-form',
        h(
            'fieldset.retention-days',
            h('legend', 'Keep backups for (days)'),
            field('FULL', inputs.full),
            field('DIFF', inputs.diff),
            field('LOG', inputs.log),
        ),
        problem,
        h('div.actions', save, clearBtn),
    );
    form.addEventListener('submit', (e) => {
        e.preventDefault();
        submit({ full_days: valueOf('full'), diff_days: valueOf('diff'), log_days: valueOf('log') });
    });
    clearBtn.addEventListener('click', () => {
        for (const i of Object.values(inputs)) i.value = '';
        submit({ full_days: null, diff_days: null, log_days: null });
    });
    return [h('h2', 'Backup retention'), h('section.panel', h('p.muted', 'Leave fields empty to use the defaults.'), form)];
}

const OUTCOME_KIND = { success: 'ok', already_applied: 'ok', running: '', failed: 'err', interrupted: 'warn' };
const OUTCOME_TEXT = { success: 'restored', already_applied: 'already restored', running: 'running', failed: 'failed', interrupted: 'interrupted' };
const ROLE_TEXT = { primary: 'primary', secondary: 'secondary', diverged: 'out of sync' };
const FILE_STATUS = { present: ['on disk', 'ok'], missing: ['missing', 'err'], deleted: ['removed (retention)', ''] };

/** Why a managed database cannot stop being managed right now (null if it can). */
export function stopManagingBlocker(db) {
    const others = db.replicas.filter((r) => r.role !== 'primary');
    if (!others.length) return null;
    return `Remove its secondaries first (${others.map((r) => r.server_name).join(', ')}: Replicas table, Remove).`;
}

/** "Stop managing": typed-name confirmation; resolves to the API result, or null if cancelled. */
export function stopManagingDialog(db) {
    return formDialog({
        title: `Stop managing ${db.label ?? db.name}?`,
        fields: [
            h('p', 'Schedules stop and no more backups or restores run. Nothing is changed on the servers and backup files stay on disk.'),
            field(`Type ${db.name} to confirm`, h('input', { type: 'text', name: 'confirm', required: true, autocomplete: 'off', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false' })),
        ],
        submitLabel: 'Stop managing',
        danger: true,
        enterSubmits: true,
        onSubmit: (v) => post(`/api/databases/${db.id}/unmanage`, { confirm: v.confirm }),
    });
}

export function databaseView(id) {
    let root;
    let timer;
    let moreOpen = false; // "Show more…" stays as the user left it across live re-renders
    let historyType = ''; // so does the backup history's filter: '' (all types) or 'FULL'
    // Made once: it keeps its "Show" choice and the pages it loaded across re-renders, and follows live updates itself.
    const history = historyPanel({ view: { databaseId: id }, pageSize: 20 });

    async function backupNow(type) {
        try {
            const r = await post(`/api/databases/${id}/backups`, { type });
            toast(`${r.type} backup started (operation #${r.operation.id})${r.type !== type ? ` instead of ${type}` : ''}`, 'ok');
        } catch (err) {
            toast(err.message, 'err');
        }
    }

    /**
     * A log-shipped database that left FULL recovery gets no log backups (as
     * its alert says). SIMPLE also breaks its log chain.
     */
    function recoveryCallout(db) {
        const rm = db.recovery_model;
        if (db.backup_only || !rm || rm === 'FULL') return null;
        const secondaries = db.replicas.some((r) => r.role === 'secondary');
        const where = `${db.name} is in ${rm} recovery on its primary ${db.primary?.server_name ?? ''}`.trim();
        if (rm === 'SIMPLE') {
            return h(
                'div.callout.err',
                h('p', h('strong', `${where}, so its log cannot be backed up and its log chain is broken.`)),
                h('p', secondaries ? 'Switch it back to FULL recovery, then reinitialize its secondaries (Reinitialize).' : 'Switch it back to FULL recovery; Mostly-On then starts a new log chain with a full backup.'),
            );
        }
        return h(
            'div.callout.warn',
            h('p', h('strong', `${where}, so Mostly-On takes no log backups of it${secondaries ? ' and its secondaries fall behind' : ''}.`)),
            h('p', `Switch it back to FULL recovery; ${secondaries ? 'shipping then catches up' : 'log backups then continue'} by itself.`),
        );
    }

    /**
     * A schedule that takes no backups now, so its row is greyed out: the type does not
     * apply, or the database is log shipped but in SIMPLE recovery (recoveryCallout() says so).
     */
    const scheduleIdle = (db, type) => !!typeNotApplicable(db, type) || (type !== 'FULL' && db.recovery_model === 'SIMPLE');

    // DIFF and LOG backups build on a FULL: until Mostly-On has one, they are greyed out.
    // A backups-only database takes them only in FULL recovery, and master never.
    function backupMenu(db) {
        const noFull = !db.latest.FULL;
        const item = (label, type) => {
            const why = typeNotApplicable(db, type);
            const hint = why ? (db.backup_only && db.name === 'master' ? 'master: full backups only' : 'only in FULL recovery') : noFull ? 'needs a full backup first' : null;
            return { label, hint, disabled: !!why || noFull, onSelect: () => backupNow(type) };
        };
        const pinned = async () => {
            const r = await pinnedBackupDialog(db);
            if (r) toast(`Pinned FULL backup started (operation #${r.operation.id})`, 'ok');
        };
        return menuButton('Backup', [{ label: 'Full backup', onSelect: () => backupNow('FULL') }, { label: 'Full backup (pinned)…', onSelect: pinned }, item('Differential backup', 'DIFF'), item('Log backup', 'LOG')]);
    }

    /** Backups-only: the one server it lives on, instead of the Replicas table. */
    function serverTable(db) {
        return [
            h('h2', 'Server'),
            dataTable({
                caption: 'The server it is backed up on',
                rows: db.primary ? [db.primary] : [],
                empty: 'No server.',
                columns: [
                    { label: 'Server', header: true, cell: (r) => h('a', { href: `#/servers/${r.server_id}` }, r.server_name) },
                    { label: 'State', cell: (r) => stateTipBadge(r.live, 'primary') },
                    { label: 'Reachable', cell: (r) => (r.reachable ? badge('yes', 'ok') : badge('no', 'err')) },
                    { label: 'Recovery model', cell: () => db.recovery_model ?? '–' },
                ],
            }),
        ];
    }

    /** Backups-only: what another tool did lately (noted only; a LOG is in the callout above). */
    function latestForeignLine(db) {
        const f = db.latest_foreign;
        if (!f || !f.acknowledged_at) return null;
        return h('p.small.muted', `Also backed up by another tool: ${f.type}, `, timeTag(f.finish_at), ', to ', h('span.mono', f.device), '. Turn that job off if Mostly-On should be the only one.');
    }

    // Disabled (but focusable, with its reason as a tooltip) while other copies exist.
    function stopButton(db) {
        const blocker = stopManagingBlocker(db);
        const button = h('button.danger', { type: 'button', 'aria-disabled': blocker ? 'true' : null }, 'Stop managing');
        const tip = blocker ? tooltip(button, `To stop managing ${db.name}, first remove its secondaries (${db.replicas.filter((r) => r.role !== 'primary').map((r) => r.server_name).join(', ')}) in the Replicas table below.`) : null;
        button.addEventListener('click', async () => {
            if (tip) return tip.show();
            if (await stopManagingDialog(db)) location.hash = '#/';
        });
        return [button, tip?.tip];
    }

    async function load() {
        const [db, files, restoreRows, settings, servers, testRuns] = await Promise.all([
            get(`/api/databases/${id}`),
            get(`/api/databases/${id}/backups?limit=100${historyType ? `&type=${historyType}` : ''}`),
            get(`/api/databases/${id}/restores?limit=50`),
            get('/api/settings'),
            get('/api/servers'),
            get(`/api/databases/${id}/test-restores?limit=50`),
        ]);
        const testChoices = testServerChoices(db, servers);
        const threshold = settings['alerts.lag_threshold_minutes'];
        const stopped = db.replicas.filter((r) => r.role !== 'diverged' && (['broken', 'needs_reseed'].includes(r.chain_state) || (r.chain_state === 'seeding' && r.chain_reason)));
        const diverged = db.replicas.filter((r) => r.role === 'diverged');
        const unacked = db.foreignBackups.filter((f) => !f.acknowledged_at);
        const stuckOps = db.stuck_operations;
        const focused = root.contains(document.activeElement) ? document.activeElement.id : null;
        // Native append() would render null as the text "null"; h() skips it.
        clear(root).append(
            ...[
            h('h1', db.label ?? db.name, db.backup_only ? [' ', backupOnlyTag(db)] : null),
            descriptionLine(db, load),
            // Backups only: never shipped, so no Add secondary, and restored to a full backup, not to a point in time
            // (a system database not at all).
            h(
                'div.actions',
                backupMenu(db),
                db.backup_only ? (db.system ? null : dialogButton('Restore…', () => restoreFullDialog(db, servers))) : dialogButton('Restore…', () => pointInTimeDialog(db)),
                db.backup_only
                    ? null
                    : h(
                          'button.primary',
                          {
                              type: 'button',
                              onclick: async () => {
                                  const r = await seedDialog(db).catch((err) => toast(err.message, 'err'));
                                  if (r?.operation) toast(`Setting up the secondary (operation #${r.operation.id})`, 'ok');
                              },
                          },
                          'Add secondary',
                      ),
                moveButton(db),
                stopButton(db),
            ),
            db.can_ship
                ? h('div.callout.note', h('p', `${db.name} is in FULL recovery now. To give it secondaries, stop managing it, then manage it again: it is then log shipped.`))
                : null,
            moveCallout(db),
            recoveryCallout(db),
            stopped.length
                ? h(
                      'div.callout.err',
                      h('strong', 'Shipping has stopped for some secondaries, so their copies are getting older. '),
                      h(
                          'ul',
                          stopped.map((r) =>
                              h(
                                  'li',
                                  h('strong', r.server_name),
                                  `: ${r.chain_reason || r.chain_state}`,
                                  r.chain_state === 'broken' ? ' If you can put the missing backup file back, do so and press Try again. Otherwise, reinitialize it (Reinitialize).' : '',
                                  r.chain_state === 'needs_reseed' ? ' This copy cannot catch up any more: reinitialize it (Reinitialize).' : '',
                              ),
                          ),
                      ),
                  )
                : null,
            diverged.length
                ? h(
                      'div.callout.err',
                      h('strong', 'Out-of-sync copies (diverged). '),
                      'After a failover that could not move the old primary over cleanly (no tail-log backup, or the primary was down or damaged), the old primary may hold transactions the new primary never received. ' +
                          'Mostly-On leaves such a copy alone: it never restores onto it or backs it up. Reinitialize it to make it a secondary again; a safety backup of it is taken first.',
                      h(
                          'ul',
                          diverged.map((r) =>
                              h(
                                  'li',
                                  h('strong', r.server_name),
                                  ` is ${r.live ? stateText(r.live, 'diverged') : 'unreachable or missing'}`,
                                  r.live?.state === 'ONLINE' && !r.live.isInStandby
                                      ? ': applications can still write to it, so two servers may be taking changes at once (split brain). Take it offline or reinitialize it.'
                                      : '.',
                              ),
                          ),
                      ),
                  )
                : null,
            unacked.length
                ? h(
                      db.backup_only ? 'div.callout.warn' : 'div.callout.err',
                      h('strong', 'Backups taken outside Mostly-On were found. '),
                      'Another tool (a maintenance plan, a backup agent, someone running BACKUP by hand) backed up this database. ' +
                          (db.backup_only
                              ? 'Restoring it to a point after a LOG backup like that also needs that file. '
                              : 'A LOG backup like that holds transactions the secondaries never receive, so shipping stops. A FULL backup changes what DIFF backups are based on. ') +
                          'Stop the other tool, or make it use COPY_ONLY. Acknowledge each one once you have dealt with it.',
                      h(
                          'ul',
                          unacked.map((f) =>
                              h(
                                  'li',
                                  `${f.type} backup on ${f.server_name} at `,
                                  timeTag(f.finish_at),
                                  ' to ',
                                  h('span.mono', f.device),
                                  ' ',
                                  h(
                                      'button.link',
                                      {
                                          type: 'button',
                                          onclick: async () => {
                                              await post(`/api/foreign-backups/${f.backup_set_uuid}/acknowledge`);
                                              load();
                                          },
                                      },
                                      'Acknowledge',
                                  ),
                              ),
                          ),
                      ),
                  )
                : null,
            db.backup_only ? latestForeignLine(db) : null,
            busyNow(db).length ? h('p', badge(`Running now: ${busyText(busyNow(db), db.replicas)}`)) : null,
            ...(db.backup_only ? serverTable(db) : [h('h2', 'Replicas')]),
            db.backup_only ? null : dataTable({
                caption: 'Replicas',
                rows: db.replicas,
                columns: [
                    { label: 'Server', header: true, cell: (r) => h('a', { href: `#/servers/${r.server_id}` }, r.server_name) },
                    // Without a secondary, the primary is backed up only (as on the server's page).
                    { label: 'Role', cell: (r) => (r.role === 'primary' && !db.replicas.some((x) => x.role === 'secondary') ? 'backups only' : ROLE_TEXT[r.role] || r.role) },
                    { label: 'State', cell: (r) => stateTipBadge(r.live, r.role, r.restore_delay_minutes) },
                    { label: 'Reachable', cell: (r) => (r.reachable ? badge('yes', 'ok') : badge('no', 'err')) },
                    {
                        label: 'Shipping',
                        cell: (r) =>
                            r.role === 'primary'
                                ? ''
                                : [
                                      chainBadge(r),
                                      r.lag?.loop?.lastError ? h('div.small.error-text', r.lag.loop.lastError) : null,
                                  ],
                    },
                    {
                        label: 'Copy',
                        cell: (r) => (r.role === 'secondary' ? modeTag(r) : ''),
                    },
                    { label: 'Behind', cell: (r) => (r.role === 'secondary' && r.position_lsn ? lagTipBadge(r.lag, lagLimits(db.schedules.find((s) => s.backup_type === 'LOG'), threshold, r.restore_delay_minutes), r) : '') },
                    { label: 'Actions', cell: (r) => replicaActions(db, r, load) },
                ],
            }),
            ...pinnedTable(db, settings, load),
            h('h2', 'Schedules'),
            h('p.muted', 'Backup schedules follow the ', h('a', { href: '#/settings/backups' }, 'default schedules in Settings'), ', unless you edit them here. Test restores are off unless you turn them on.'),
            dataTable({
                caption: 'Backup schedules',
                rows: [...db.schedules, { backup_type: 'TEST', test: true }],
                rowClass: (s) => (!s.test && scheduleIdle(db, s.backup_type) ? 'row-off' : null),
                columns: [
                    { label: 'Type', header: true, cell: (s) => s.backup_type },
                    {
                        label: 'Schedule',
                        cell: (s) => s.test ? testScheduleCell(db, testChoices) : [
                            describeSchedule(s),
                            s.enabled && db.skipped?.[s.backup_type] ? [' ', tipBadge('only in FULL recovery', '', db.skipped[s.backup_type])] : null,
                            ' ',
                            s.follows_default
                                ? tipBadge('default', '', `Follows the default ${s.backup_type} schedule in Settings, and changes with it.`)
                                : tipBadge('custom', '', `${db.name} has its own ${s.backup_type} schedule: changing the default in Settings does not change it. Use default to follow the default again.`),
                        ],
                    },
                    { label: 'Latest', cell: (s) => (s.test ? lastTestCell(db) : lastBackupBadge(db, s.backup_type)) },
                    {
                        label: 'Last run',
                        cell: (s) =>
                            s.test
                                ? testLastRun(db)
                                : s.last_status
                                  ? [timeTag(s.last_run_at), ' ', badge(s.last_status, s.last_status.startsWith('ok') ? 'ok' : s.last_status.startsWith('skipped') ? '' : 'err')]
                                  : '–',
                    },
                    { label: 'Next run', cell: (s) => (s.test ? (db.test_restore.schedule?.scheduled ? timeTag(db.test_restore.schedule.next_run_at) : '–') : scheduleIdle(db, s.backup_type) ? '–' : timeTag(s.next_run_at)) },
                    {
                        label: 'Actions',
                        cell: (s) =>
                            s.test
                                ? testChoices.length
                                    ? h(
                                          'div.inline-row',
                                          h(
                                              'button',
                                              {
                                                  type: 'button',
                                                  onclick: async () => {
                                                      if (await editTestRestore(db, servers, settings['schedule.default_test'])) load();
                                                  },
                                              },
                                              'Edit',
                                          ),
                                          db.test_restore.schedule?.server_id
                                              ? h('button', { type: 'button', disabled: !!(db.test_restore.running || db.test_restore.waiting), onclick: () => testNow(db) }, 'Test now')
                                              : null,
                                      )
                                    : null
                                : h(
                                'div.inline-row',
                                h(
                                    'button',
                                    {
                                        type: 'button',
                                        onclick: async () => {
                                            if (await editSchedule(db, s)) load();
                                        },
                                    },
                                    'Edit',
                                ),
                                s.follows_default
                                    ? null
                                    : h(
                                          'button',
                                          {
                                              type: 'button',
                                              onclick: async () => {
                                                  if (await useDefaultSchedule(db, s)) load();
                                              },
                                          },
                                          'Use default',
                                      ),
                            ),
                    },
                ],
            }),
            db.backup_only && db.name === 'master' ? h('p.small.muted', 'Mostly-On takes only full backups of master, and of databases in SIMPLE or BULK_LOGGED recovery, so master has no DIFF or LOG schedule.') : null,
            ...retentionForm(db, settings, load),
            // Failed or interrupted operations stay in view: they are resumed from here.
            stuckOps.length ? h('h2', 'Needs your attention') : null,
            stuckOps.length ? operationsTable(stuckOps, 'Operations that stopped before they finished') : null,
            h(
                'details.more',
                {
                    open: moreOpen,
                    ontoggle: (e) => {
                        moreOpen = e.target.open;
                        e.target.querySelector('.more-label').textContent = moreOpen ? 'Show less' : 'Show more…';
                    },
                },
                h(
                    'summary',
                    h('span.more-label', moreOpen ? 'Show less' : 'Show more…'),
                    h('span.small.muted', db.backup_only ? ' Backup and test restore history, activity' : ' Backup, restore and test restore history, activity'),
                ),
                h('h2', 'Backup history'),
                h(
                    'div.table-filter',
                    h('label', { for: 'backup-history-type' }, 'Show'),
                    h(
                        'select',
                        {
                            id: 'backup-history-type',
                            onchange: (e) => {
                                historyType = e.target.value;
                                load().catch((err) => toast(err.message, 'err'));
                            },
                        },
                        h('option', { value: '', selected: !historyType }, 'All backups'),
                        h('option', { value: 'FULL', selected: historyType === 'FULL' }, 'Full backups only'),
                    ),
                ),
                dataTable({
                    caption: historyType ? '100 most recent full backups' : '100 most recent backup files',
                    rows: files,
                    limit: 10,
                    empty: 'No backups yet.',
                    columns: [
                        { label: 'Type', header: true, cell: (f) => f.type + (f.is_tail ? ' (tail-log, from a failover)' : '') },
                        { label: 'Finished', cell: (f) => timeTag(f.backup_finish) },
                        { label: 'File', cell: (f) => h('span.mono', f.rel_path.split('/').pop()) },
                        { label: 'Size', num: true, cell: (f) => formatBytes(f.size_bytes) },
                        { label: 'Status', cell: (f) => badge(...(FILE_STATUS[f.file_status] || [f.file_status, ''])) },
                        { label: 'Pinned', cell: (f) => pinSwitch(db, f, settings, load) },
                    ],
                }),
                db.backup_only ? null : h('h2', 'Restore history'),
                db.backup_only ? null : dataTable({
                    caption: '50 most recent restores on secondaries',
                    rows: restoreRows,
                    limit: 10,
                    empty: 'Nothing restored yet.',
                    columns: [
                        { label: 'Started', header: true, cell: (x) => timeTag(x.started_at) },
                        { label: 'Server', cell: (x) => x.server_name },
                        { label: 'Backup', cell: (x) => [`${x.backup_type} `, h('span.mono', x.rel_path.split('/').pop())] },
                        { label: 'Outcome', cell: (x) => [badge(OUTCOME_TEXT[x.outcome] || x.outcome, OUTCOME_KIND[x.outcome]), x.error ? h('div.small.error-text', x.error) : null] },
                        {
                            label: 'Took',
                            num: true,
                            cell: (x) => (x.finished_at ? formatDuration(Math.round((new Date(x.finished_at) - new Date(x.started_at)) / 1000)) : '–'),
                        },
                        { label: 'Operation', cell: (x) => (x.operation_id ? `#${x.operation_id}` : 'restore loop') },
                    ],
                }),
                h('h2', 'Test restore history'),
                dataTable({
                    caption: '50 most recent test restores',
                    rows: testRuns,
                    limit: 10,
                    empty: 'No test restores yet.',
                    columns: [
                        { label: 'Started', header: true, cell: (x) => timeTag(x.started_at) },
                        { label: 'Server', cell: (x) => x.server_name },
                        {
                            label: 'Backups',
                            cell: (x) =>
                                x.full_file_id
                                    ? [`FULL${x.diff_file_id ? ' + DIFF' : ''}${x.log_count ? ` + ${x.log_count} log` : ''}`, x.restored_to ? [', up to ', timeTag(x.restored_to)] : null]
                                    : '–',
                        },
                        { label: 'Restore took', num: true, cell: (x) => restoreTime(x.restore_seconds) },
                        {
                            label: 'CHECKDB',
                            cell: (x) => {
                                if (!x.checkdb) return '–';
                                const took = x.checkdb_seconds != null ? ` (${restoreTime(x.checkdb_seconds)})` : '';
                                const [text, kind] = { ok: ['no errors', 'ok'], errors: [`${x.checkdb_errors} error${x.checkdb_errors === 1 ? '' : 's'}`, 'err'], failed: ['did not finish', 'warn'], stopped: ['did not run', ''] }[x.checkdb];
                                return [badge(text, kind), took, x.checkdb_summary && x.checkdb !== 'ok' ? h('div.small.pre-line', x.checkdb_summary) : null];
                            },
                        },
                        { label: 'Outcome', cell: (x) => [testStatusBadge(x), x.status !== 'succeeded' && x.checkdb !== 'errors' && x.error ? h('div.small.error-text', x.error) : null] },
                        { label: 'Operation', cell: (x) => (x.operation_id ? `#${x.operation_id}` : '–') },
                    ],
                }),
                h('h2', 'Activity'),
                history.el,
            ),
            ].filter((x) => x !== null),
        );
        // The page is drawn anew: keyboard users stay on the switch or filter they just used.
        if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
    }

    return {
        async render(el) {
            root = h('div');
            el.append(root);
            await Promise.all([load(), history.load()]);
        },
        onEvent(evt) {
            history.onEvent(evt);
            const p = evt.payload || {};
            const relevant =
                (['database.changed', 'replica.changed', 'restore.finished', 'backup.started', 'backup.finished', 'backup.failed', 'foreign.detected'].includes(evt.type) && p.databaseId === id) ||
                (evt.type === 'operation.updated' && p.databaseId === id && p.status !== 'running') ||
                (evt.type === 'event' && p.databaseId === id) ||
                evt.type === 'server.health';
            if (!relevant) return;
            clearTimeout(timer);
            timer = setTimeout(() => load().catch(() => {}), 400);
        },
    };
}
