// Settings, in tabs (#/settings/<tab>): notifications and alert rules; default
// schedules, retention and msdb history; monitoring intervals and connections.
// Each in its own card, and every card saves on its own; the server validates
// everything before storing.
import { h, clear, toast, timeTag, tabs } from '../dom.js';
import { get, post, put } from '../api.js';
import { scheduleDialog, describeSchedule } from './schedule.js';
import { retentionProblem } from './retention.js';
import { webhookPanel } from './webhook.js';

/*
 * Card fields:
 *   { key, label, unit, min, max?, step?, hint? } a number, with its unit after the box
 *   { key, label, type: 'switch', hint? }         an on/off switch
 *   { group: 'Legend', fields: [...] }            short number fields side by side
 */
const CARDS = [
    {
        id: 'alerts',
        title: 'Notifications and alerts',
        top: 'channels', // the Pushover status and test button go first
        saved: 'Alert settings',
        intro: ['Sent once when a problem starts, as reminders while it lasts, and once when it is resolved. ', h('a', { href: '#/activity' }, 'See current alerts in Activity'), '.'],
        fields: [
            { key: 'alerts.lag_threshold_minutes', label: 'Alert when a secondary is late by', unit: 'minutes', min: 1, hint: 'On top of each database’s log backup interval: with logs every 15 minutes and 10 here, it alerts after 25 minutes. Amber at half of it.' },
            { key: 'alerts.reminder_hours', label: 'Remind every', unit: 'hours', min: 0, step: 'any', hint: '0 = no reminders. For a certificate that is about to expire: once a day.' },
            { key: 'alerts.debounce_seconds', label: 'Wait before alerting', unit: 'seconds', min: 0, hint: 'A problem must last this long to alert, and be gone this long to resolve.' },
            { key: 'alerts.interval_seconds', label: 'Check alerts every', unit: 'seconds', min: 5 },
        ],
    },
    {
        id: 'monitoring',
        title: 'Monitoring',
        intro: 'How often Mostly-On looks at the servers.',
        fields: [
            { key: 'health.interval_seconds', label: 'Check server health every', unit: 'seconds', min: 5, hint: 'Connectivity, version and the state of every database.' },
            { key: 'restore.poll_seconds', label: 'Look for logs to restore every', unit: 'seconds', min: 5, hint: 'Secondaries also restore right after each backup; this is the fallback.' },
            { key: 'discovery.interval_seconds', label: 'Look for new databases every', unit: 'seconds', min: 30 },
            {
                key: 'auto_manage.drop_after_minutes',
                label: 'Stop managing a dropped database after',
                unit: 'minutes',
                min: 5,
                hint: 'Only on servers that manage their databases automatically (server page). A database gone this long is no longer managed, its copies on secondaries are dropped, and its backups are kept until retention removes them.',
            },
        ],
    },
    {
        id: 'load',
        title: 'SQL Servers connections',
        intro:
            'Backups and restores over the limit wait their turn, in order, so a long FULL backup can hold up LOG backups and restores on the same server. ' +
            'Failovers and rollbacks never wait, and health checks have their own connections.',
        fields: [
            {
                key: 'servers.max_parallel',
                label: 'Maximum concurrent backups and restores, per server',
                min: 1,
                max: 16,
                hint: 'Server settings can override this value.',
            },
        ],
    },
    {
        id: 'retention',
        title: 'Backup retention',
        intro: 'The defaults; a database can have its own (on its page). Files a secondary still needs, and the newest complete set for each database, are always kept.',
        check: (v) => retentionProblem({ full: v['retention.full_days'], diff: v['retention.diff_days'], log: v['retention.log_days'] }),
        fields: [
            { key: 'retention.enabled', label: 'Delete old backup files', type: 'switch' },
            {
                group: 'Keep backups for (days)',
                fields: [
                    { key: 'retention.full_days', label: 'FULL', min: 1 },
                    { key: 'retention.diff_days', label: 'DIFF', min: 1 },
                    { key: 'retention.log_days', label: 'LOG', min: 1 },
                ],
            },
            { key: 'retention.interval_minutes', label: 'Look for old files every', unit: 'minutes', min: 1 },
        ],
    },
    {
        id: 'msdb',
        title: 'Backup history in SQL Server',
        intro: 'SQL Server records every backup and restore in msdb. With a log backup every few minutes, that history grows without limit and slows msdb down.',
        fields: [
            { key: 'msdb_history.purge_enabled', label: 'Purge old history on every server (daily)', type: 'switch' },
            { key: 'msdb_history.keep_days', label: 'Keep history for', unit: 'days', min: 1, hint: 'At least as long as your longest backup retention.' },
        ],
    },
];

/** The tabs, and their cards in order ('schedules' is the Default schedules card). */
const TABS = [
    { id: 'notifications', label: 'Notifications', cards: ['alerts', 'shareWebhook'] },
    { id: 'backups', label: 'Backups', cards: ['schedules', 'retention', 'msdb'] },
    { id: 'servers', label: 'Servers', cards: ['monitoring', 'load'] },
];

const DEFAULT_SCHEDULES = [
    ['FULL', 'schedule.default_full'],
    ['DIFF', 'schedule.default_diff'],
    ['LOG', 'schedule.default_log'],
    ['TEST', 'schedule.default_test'], // test restores: daily, weekly or every N days
];
const TEST_KINDS = ['daily', 'weekly', 'days'];

let seq = 0;
const uid = (key) => `set-${key.replace(/\W/g, '-')}-${++seq}`;

/** One field; returns [element, [{ f, input }]] so the card can read the values back. */
function settingField(f, values) {
    if (f.group) {
        const parts = f.fields.map((g) => settingField(g, values));
        return [h('fieldset.days', h('legend', f.group), parts.map(([el]) => el)), parts.flatMap(([, inputs]) => inputs)];
    }
    const id = uid(f.key);
    const hintId = f.hint ? `${id}-hint` : null;
    if (f.type === 'switch') {
        const input = h('input.switch', { type: 'checkbox', switch: true, role: 'switch', id, name: f.key, checked: !!values[f.key], 'aria-describedby': hintId });
        return [h('div.setting-switch', input, h('label', { for: id }, f.label), f.hint ? h('span.hint', { id: hintId }, f.hint) : null), [{ f, input }]];
    }
    const input = h('input', {
        type: 'number',
        id,
        name: f.key,
        value: String(values[f.key]),
        min: String(f.min ?? 0),
        max: f.max === undefined ? null : String(f.max),
        step: String(f.step ?? 1),
        required: true,
        inputmode: f.step === 'any' ? 'decimal' : 'numeric',
        'aria-describedby': [f.unit ? `${id}-unit` : null, hintId].filter(Boolean).join(' ') || null,
    });
    return [
        h(
            'div.field',
            h('label', { for: id }, f.label),
            h('div.with-unit', input, f.unit ? h('span.unit', { id: `${id}-unit` }, f.unit) : null),
            f.hint ? h('span.hint', { id: hintId }, f.hint) : null,
        ),
        [{ f, input }],
    ];
}

/** A card: heading, a line of explanation, its fields side by side, and its own Save. */
function settingsCard(card, values, extra = null) {
    const parts = card.fields.map((f) => settingField(f, values));
    const inputs = parts.flatMap(([, i]) => i);
    const problem = h('p.error-text', { role: 'alert' });
    const save = h('button.primary', { type: 'submit' }, 'Save', h('span.visually-hidden', ` ${card.title}`));
    const switches = parts.filter(([el]) => el.classList.contains('setting-switch')).map(([el]) => el);
    const rest = parts.filter(([el]) => !el.classList.contains('setting-switch')).map(([el]) => el);
    const form = h('form.card-form', { 'aria-labelledby': `h-${card.id}` }, switches, h('div.setting-grid', rest), problem, h('div.actions', save));
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const v = Object.fromEntries(inputs.map(({ f, input }) => [f.key, f.type === 'switch' ? input.checked : Number(input.value)]));
        problem.textContent = card.check?.(v) || '';
        if (problem.textContent) return;
        save.disabled = true; // no double posts
        try {
            await put('/api/settings', v);
            toast(`${card.saved ?? card.title} saved`, 'ok');
        } catch (err) {
            problem.textContent = err.message;
        } finally {
            save.disabled = false;
        }
    });
    return h('section.settings-card', { 'aria-labelledby': `h-${card.id}` }, h('h2', { id: `h-${card.id}` }, card.title), extra, card.intro ? h('p.muted.small', card.intro) : null, form);
}

/** tab: the tab to show first (from the address), or the first one. */
export function settingsView(tab) {
    let channelBox;
    let schedulesBox;
    let shareWebhook;

    async function loadChannels() {
        const d = await get('/api/notifications');
        const pushover = d.channels.find((c) => c.name === 'pushover');
        const testBtn = h('button', { type: 'button', onclick: () => sendTest(testBtn) }, 'Send test notification');
        clear(channelBox).append(
            ...[
                h(
                    'div.inline-row',
                    h('span', 'Pushover: ', pushover?.configured ? h('strong', 'configured') : h('strong', 'not configured')),
                    pushover?.configured ? testBtn : null,
                ),
                pushover?.configured ? null : h('p.small.muted', 'Set PUSHOVER_APP_TOKEN and PUSHOVER_USER_KEY in the controller’s environment and restart it.'),
                d.lastSentAt ? h('p.small.muted', 'Last notification sent ', timeTag(d.lastSentAt), '.') : null,
                d.lastError ? h('div.callout.err', h('strong', 'The last notification failed: '), d.lastError, d.nextAttemptAt ? [' Next attempt ', timeTag(d.nextAttemptAt), '.'] : '') : null,
            ].filter((x) => x !== null),
        );
    }

    async function sendTest(btn) {
        btn.disabled = true;
        try {
            const r = await post('/api/notifications/test');
            toast(`Test notification sent (${r.sent.join(', ')})`, 'ok');
        } catch (err) {
            toast(err.message, 'err');
        } finally {
            btn.disabled = false;
            loadChannels().catch(() => {});
        }
    }

    /** "Used by 12 databases. Sales and HR have their own." (links to their pages, where they can follow the default again) */
    function useLine(use) {
        if (!use || (!use.follows && !use.own.length)) return null;
        const count = (n) => (n === 1 ? '1 database' : `${n} databases`);
        const links = use.own.flatMap((d, i) => [i ? (i === use.own.length - 1 ? ' and ' : ', ') : '', h('a', { href: `#/databases/${d.id}` }, d.name)]);
        return h(
            'div.small.muted',
            use.follows ? `Used by ${count(use.follows)}.` : 'Not used by any database.',
            use.own.length ? [' ', ...links, use.own.length === 1 ? ' has its own.' : ' have their own.'] : null,
        );
    }

    function renderSchedules(values, use) {
        clear(schedulesBox).append(
            h(
                'dl.schedule-list',
                DEFAULT_SCHEDULES.map(([type, key]) => [
                    h('dt', type),
                    h('dd', describeSchedule(values[key]), useLine(use?.[type])),
                    h(
                        'dd',
                        h(
                            'button.small-button',
                            {
                                type: 'button',
                                onclick: async () => {
                                    const n = use?.[type]?.follows ?? 0;
                                    const updated = await scheduleDialog({
                                        title: `Default ${type} schedule`,
                                        schedule: values[key],
                                        kinds: type === 'TEST' ? TEST_KINDS : undefined,
                                        enabledHint:
                                            type === 'TEST'
                                                ? 'Off: databases that follow this default get no test restores on a schedule. Those with their own schedule still do.'
                                                : `Off: databases that follow this default get no ${type} backups on a schedule. Those with their own schedule still do.`,
                                        note: n ? `Saving changes the ${type} schedule of the ${n === 1 ? 'database' : `${n} databases`} that follow this default, right away.` : null,
                                        onSubmit: (v) => put('/api/settings', { [key]: v }),
                                    });
                                    if (updated) {
                                        toast(`Default ${type} schedule saved`, 'ok');
                                        renderSchedules(updated, await scheduleUse());
                                    }
                                },
                            },
                            h('span', 'Edit'),
                            h('span.visually-hidden', ` default ${type} schedule`),
                        ),
                    ),
                ]),
            ),
        );
    }

    const scheduleUse = () =>
        get('/api/info')
            .then((i) => i.defaultScheduleUse)
            .catch(() => null);

    return {
        async render(el) {
            const [values, use, info] = await Promise.all([get('/api/settings'), scheduleUse(), get('/api/info').catch(() => ({}))]);
            const sqlShare = info.shareAccess === 'sql';
            channelBox = h('div.stack-tight');
            schedulesBox = h('div');
            const cards = Object.fromEntries(CARDS.map((c) => [c.id, settingsCard(c, values, c.top === 'channels' ? channelBox : null)]));
            cards.schedules = h(
                'section.settings-card',
                { 'aria-labelledby': 'h-schedules' },
                h('h2', { id: 'h-schedules' }, 'Default schedules'),
                h(
                    'p.muted.small',
                    'Every database follows these, unless it has its own schedule (set on the database’s page). Times are the controller’s local time. ' +
                        'Each default can be switched off, which stops it for the databases that follow it; give a database its own schedule to keep it running there. ' +
                        'DIFF backups are optional: they make restoring and reinitializing a secondary faster, at the cost of more backup files. ' +
                        'Without LOG backups, secondaries fall behind and the transaction log of a database in FULL recovery keeps growing. ' +
                        'Test restores are off until you turn them on for a database, on its page.',
                ),
                schedulesBox,
            );
            shareWebhook = webhookPanel({
                apiPath: '/api/share/webhook',
                what: () => 'the backup share',
                waitHint: sqlShare
                    ? `The servers look at the share with every health check (every ${values['health.interval_seconds']} seconds), so the call can come up to that much later.`
                    : 'Mostly-On looks at the share once a minute, so the call can come up to a minute later.',
            });
            cards.shareWebhook = h(
                'section.settings-card',
                { 'aria-labelledby': 'h-share-webhook' },
                h('h2', { id: 'h-share-webhook' }, 'Webhook when the backup share is unreachable'),
                h(
                    'p.muted.small',
                    sqlShare
                        ? 'Unreachable means that no SQL Server sees the shared backup folder, while at least one could check. A server that cannot be reached has its own webhook, on its page.'
                        : `Unreachable means that Mostly-On does not see the shared backup folder (${info.backupRoot ?? 'BACKUP_ROOT'}), or sees only an empty folder where the share should be mounted. Each server's own webhook is on its page.`,
                ),
                shareWebhook.el,
            );
            el.append(
                h('h1', 'Settings'),
                h('p.muted', 'Each box saves on its own.'),
                tabs({
                    label: 'Settings',
                    selected: tab,
                    // The address follows the tab, without a history entry per tab.
                    onSelect: (id) => history.replaceState(null, '', `#/settings/${id}`),
                    items: TABS.map((t) => ({ id: t.id, label: t.label, panel: h('div.settings-grid', t.cards.map((c) => cards[c])) })),
                }),
            );
            renderSchedules(values, use);
            await Promise.all([loadChannels(), shareWebhook.load().catch(() => {})]);
        },
        onEvent(evt) {
            if (evt.type === 'webhook.changed') shareWebhook?.load().catch(() => {});
        },
    };
}
