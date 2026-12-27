// Activity: what is wrong right now, what runs right now, and what happened
// (one timeline of operations and events, /api/activity). The database and
// server pages show the same timeline for themselves (historyPanel).
import { h, clear, dataTable, badge, timeTag } from '../dom.js';
import { get } from '../api.js';
import { formatDuration } from './overview.js';
import { opTitle, opActions, stepList, actorText, STATUS_KIND } from './operations.js';

/** What kind of problem an alert is (alerts.js conditions). */
export const KIND_LABEL = {
    server_unreachable: 'Server unreachable',
    setup: 'Server setup',
    db_state: 'Database state',
    recovery_model: 'Recovery model',
    chain: 'Shipping stopped',
    lag: 'Lag',
    restore_failed: 'Restore failed',
    backup_failed: 'Backup failed',
    test_restore: 'Test restore',
    foreign_backup: 'Backup taken outside Mostly-On',
    diverged: 'Out-of-sync copy',
    split_brain: 'Split-brain risk',
    operation: 'Stopped before it finished',
    disk_space: 'Disk space',
    size_limit: 'Size limit',
    certificate: 'TLS certificate',
};

const SHOW = {
    important: { label: 'Important', caption: 'What happened, without routine work', hint: 'Leaves out routine work: scheduled backups, clean-ups, restarts and sign-ins. A backup that keeps failing shows up here as an alert.' },
    everything: { label: 'Everything', caption: 'Everything that happened', hint: 'Everything Mostly-On and people did, scheduled backups included.' },
    people: { label: 'What people did', caption: 'What people did', hint: 'The audit trail: who did what, and when.' },
};

const pad2 = (n) => String(n).padStart(2, '0');
const secondsSince = (iso) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));

/** The browser's local calendar day of a moment, "2026-12-02". */
function dayOf(iso) {
    const d = new Date(iso);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** "Today", "Yesterday", or "Monday 30 November" (with the year when it is not this year). */
function dayLabel(day) {
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (day === dayOf(now.toISOString())) return 'Today';
    if (day === dayOf(yesterday.toISOString())) return 'Yesterday';
    const [y, m, d] = day.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', ...(y === now.getFullYear() ? {} : { year: 'numeric' }) });
}

/** A time of day in the browser's local time ("14:03"; with seconds: "14:03:09"). */
function clock(iso, { seconds = false } = {}) {
    const d = new Date(iso);
    const text = `${pad2(d.getHours())}:${pad2(d.getMinutes())}${seconds ? `:${pad2(d.getSeconds())}` : ''}`;
    return h('time', { datetime: d.toISOString() }, text);
}

// --- Problems now -----------------------------------------------------------

/** Where the alert is: its database (or a failed operation's), else its server, by name as in History. */
function goTo(a, op) {
    return where(!a.database_id && op?.database_id ? op : a);
}

/** What the person can do: alerts are never dismissed by hand, each clears once its cause is gone. */
function whatToDo(a, op) {
    if (a.kind === 'operation') return op ? (opActions(op) ?? h('span.small.muted', 'Clears once it is resumed or marked resolved.')) : null;
    if (a.kind === 'foreign_backup') return h('span.small.muted', 'Clears when you acknowledge it on the database page.');
    return h('span.small.muted', 'Clears by itself once the problem is fixed.');
}

const severityBadge = (severity) => badge(severity === 'error' ? 'error' : 'warning', severity === 'error' ? 'err' : 'warn');

/** The active alerts, with what to do; a failed or interrupted operation with Resume / Mark resolved and its steps. */
async function problemsSection() {
    const [alerts, delivery] = await Promise.all([get('/api/alerts?status=active'), get('/api/notifications')]);
    const active = alerts.filter((a) => a.status === 'active');
    // A failed operation's alert carries the operation itself: its steps and the decision.
    const ops = new Map(
        await Promise.all(
            active
                .filter((a) => a.kind === 'operation')
                .map(async (a) => {
                    const id = Number(a.key.split(':')[1]);
                    return [a.key, await get(`/api/operations/${id}`).catch(() => null)];
                }),
        ),
    );
    const configured = delivery.channels.some((c) => c.configured);
    return [
        h('h2', 'Problems now'),
        configured && delivery.lastError
            ? h(
                  'div.callout.err',
                  h('strong', 'Notifications are failing: '),
                  delivery.lastError,
                  delivery.nextAttemptAt ? [' Next attempt ', timeTag(delivery.nextAttemptAt), '. '] : ' ',
                  h('a', { href: '#/settings/notifications' }, 'Settings'),
              )
            : null,
        active.length
            ? dataTable({
                  caption: active.length === 1 ? '1 active alert' : `${active.length} active alerts, most serious first`,
                  rows: active,
                  rowKey: (a) => a.key,
                  columns: [
                      { label: 'Severity', cell: (a) => severityBadge(a.severity) },
                      {
                          label: 'Problem',
                          header: true,
                          // The kind on the first line (after the toggle's ▸, when it has one), the message below.
                          cell: (a) => [h('span.small.muted', KIND_LABEL[a.kind] || a.kind), h('span.line', a.message)],
                          detail: (a) => (ops.get(a.key)?.steps?.length ? stepList(ops.get(a.key)) : null),
                      },
                      {
                          label: 'Since',
                          cell: (a) => [
                              timeTag(a.first_seen_at),
                              h('div.small.muted', `for ${formatDuration(secondsSince(a.first_seen_at))}`, configured ? (a.last_notified_at ? ', notified' : ', not notified yet') : ''),
                          ],
                      },
                      { label: 'Where', cell: (a) => goTo(a, ops.get(a.key)) },
                      { label: 'What to do', cell: (a) => whatToDo(a, ops.get(a.key)) },
                  ],
              })
            : h('p.muted', 'Nothing needs your attention right now.'),
        active.length && !configured ? h('p.small.muted', "You aren't being notified of these: no notification channel is set up (", h('a', { href: '#/settings/notifications' }, 'Settings'), ').') : null,
    ].filter((x) => x !== null);
}

// --- Running now --------------------------------------------------------------

/** Scheduled backups run every few minutes for seconds: the Overview's activity icons show them. */
const shownWhileRunning = (o) => !o.parent_id && !(o.type === 'backup' && o.params?.trigger === 'schedule');

async function runningSection() {
    const rows = (await get('/api/operations?status=queued,running&limit=100')).filter(shownWhileRunning);
    if (!rows.length) return [];
    return [
        h('h2', 'Running now'),
        dataTable({
            caption: `${rows.length} operation${rows.length === 1 ? '' : 's'} under way`,
            rows,
            rowKey: (o) => o.id,
            columns: [
                {
                    label: 'What',
                    header: true,
                    cell: (o) => {
                        const text = [opTitle(o, { links: false }), ' ', badge(o.status, STATUS_KIND[o.status]), o.current_step ? h('span.line.small.muted', `Now: ${o.steps.find((s) => s.name === o.current_step)?.label ?? o.current_step}`) : null];
                        return o.steps.length ? text : plain(text);
                    },
                    detail: (o) => (o.steps.length ? stepList(o) : null),
                },
                { label: 'Where', cell: (o) => where(o) },
                { label: 'Started', cell: (o) => [timeTag(o.created_at), h('div.small.muted', `${formatDuration(secondsSince(o.created_at))} ago`)] },
                { label: 'Who', className: 'col-who', cell: (o) => actorText(o.created_by) },
            ],
        }),
    ];
}

// --- History ------------------------------------------------------------------

/** A link to the database the item is about, or else its server; not to the page it is shown on. */
function where(x, view = {}) {
    if (x.database_id && x.database_id !== view.databaseId) return h('a', { href: `#/databases/${x.database_id}` }, x.database_name ?? `#${x.database_id}`);
    if (x.server_id && x.server_id !== view.serverId) return h('a', { href: `#/servers/${x.server_id}` }, x.server_name ?? `#${x.server_id}`);
    return '';
}

function levelBadge(e) {
    if (e.category === 'alert') {
        if (e.message.startsWith('Alert resolved')) return badge('resolved', 'ok');
        return severityBadge(e.data?.severity ?? (e.level === 'error' ? 'error' : 'warn'));
    }
    if (e.level === 'error') return badge('error', 'err');
    if (e.level === 'warn') return badge('warning', 'warn');
    return null;
}

/** An event's message, after its badge when it has one (warnings, errors, alerts). */
function eventText(e) {
    const b = levelBadge(e);
    return b ? [b, ' ', e.message] : e.message;
}

/**
 * A row header's text in regular weight, for a row that neither expands nor
 * reports a warning or error: those stay bold, so they stand out in the list.
 */
const plain = (content) => h('span.plain', content);
const isWarnOrError = (e) => e.level === 'warn' || e.level === 'error' || (e.category === 'alert' && !e.message.startsWith('Alert resolved'));

/** An operation's own events, inside its detail. */
function eventList(events, op) {
    return h(
        'ul.op-events',
        events.map((e) => h('li', clock(e.ts, { seconds: true }), ' ', eventText(e), e.actor && e.actor !== op.created_by ? h('span.muted', ` (${e.actor})`) : null)),
    );
}

/**
 * How long an operation took to succeed ("took under 1s" rather than "0s", as for test
 * restores). Not for one that stopped: an interrupted one "finished" when a restart noticed.
 */
function took(op) {
    if (op.status !== 'succeeded' || !op.finished_at) return null;
    const seconds = (Date.parse(op.finished_at) - Date.parse(op.created_at)) / 1000;
    return seconds < 1 ? 'took under 1s' : `took ${formatDuration(Math.round(seconds))}`;
}

/** Child operations (a failover's tail-log backup, the failovers of "Fail over databases"), and theirs. */
function childList(children, parent) {
    return h(
        'ul.op-children',
        children.map((c) =>
            h(
                'li',
                opTitle(c, { links: false }),
                c.database_id && c.database_id !== parent.database_id ? ` of ${c.database_name ?? `#${c.database_id}`}` : '',
                ' ',
                badge(c.status, STATUS_KIND[c.status]),
                c.error && c.status !== 'succeeded' ? h('div.small.error-text', c.error) : null,
                ['failed', 'interrupted'].includes(c.status) && c.steps.length ? stepList(c) : null,
                c.events.length ? eventList(c.events, c) : null,
                c.children.length ? childList(c.children, c) : null,
            ),
        ),
    );
}

function opDetail(op) {
    const actions = opActions(op);
    if (!op.steps.length && !op.children.length && !op.events.length && !actions) return null;
    return h(
        'div.op-detail',
        op.steps.length ? stepList(op) : null,
        op.children.length ? childList(op.children, op) : null,
        op.events.length ? eventList(op.events, op) : null,
        actions,
    );
}

/** The timeline, one group per day. view: { databaseId } or { serverId } on those pages. */
export function activityTable(items, { caption, view = {}, empty = 'Nothing here yet.' } = {}) {
    const days = Map.groupBy(items, (i) => dayOf(i.at));
    return dataTable({
        caption,
        empty,
        groups: [...days].map(([day, rows]) => ({ header: dayLabel(day), rows })),
        rowKey: (i) => (i.type === 'operation' ? `op:${i.operation.id}` : `event:${i.event.id}`),
        columns: [
            { label: 'Time', cell: (i) => clock(i.at) },
            {
                label: 'What',
                header: true,
                cell: (i) => {
                    if (i.type === 'event') return isWarnOrError(i.event) ? eventText(i.event) : plain(eventText(i.event));
                    const o = i.operation;
                    const duration = took(o);
                    const text = [
                        opTitle(o, { links: false }),
                        ' ',
                        badge(o.status, STATUS_KIND[o.status]),
                        duration ? h('span.small.muted', ` ${duration}`) : null,
                        o.error && o.status !== 'succeeded' ? h(`span.line.small${o.status === 'stopped' ? '.muted' : '.error-text'}`, o.error) : null,
                    ];
                    return opDetail(o) || STATUS_KIND[o.status] === 'err' ? text : plain(text);
                },
                detail: (i) => (i.type === 'operation' ? opDetail(i.operation) : null),
            },
            { label: 'Where', cell: (i) => where(i.type === 'operation' ? i.operation : i.event, view) },
            { label: 'Who', className: 'col-who', cell: (i) => actorText(i.type === 'operation' ? i.operation.created_by : i.event.actor) },
        ],
    });
}

/** One page of the timeline (see src/store/repos/activity.js). */
export function fetchActivity({ show = 'important', databaseId = null, serverId = null, before = null, limit = 100 } = {}) {
    const q = new URLSearchParams({ show, limit: String(limit) });
    if (databaseId) q.set('database_id', String(databaseId));
    if (serverId) q.set('server_id', String(serverId));
    if (before) q.set('before', before);
    return get(`/api/activity?${q}`);
}

const rankOf = (i) => (i.type === 'operation' ? 1 : 0);
const idOf = (i) => (i.type === 'operation' ? i.operation.id : i.event.id);
/** Whether item a comes after (is older than) item b in the timeline's order. */
const isOlder = (a, b) => a.at < b.at || (a.at === b.at && (rankOf(a) < rankOf(b) || (rankOf(a) === rankOf(b) && idOf(a) < idOf(b))));

let panels = 0;

/**
 * The timeline with its "Show" choice and "Show older", for the Activity page
 * (the whole controller) or a database or server page (view: { databaseId } or
 * { serverId }). It keeps what was loaded across live updates: onEvent
 * re-fetches the newest page and keeps the older pages already shown.
 */
export function historyPanel({ view = {}, pageSize = 100 } = {}) {
    const name = `show-${++panels}`;
    let show = 'important';
    let items = [];
    let next = null;
    let timer = null;
    let loaded = false;
    const tableBox = h('div');
    const hint = h('p.small.muted.show-hint', { id: `${name}-hint` }, SHOW[show].hint);
    const olderButton = h('button.link', { type: 'button', hidden: true, onclick: () => older().catch(() => {}) }, 'Show older');

    // A box of its own, so the choice is hard to miss: radio buttons drawn as segments, and what the chosen one shows.
    const choices = h(
        'fieldset.show-choice',
        { 'aria-describedby': hint.id },
        h('legend', 'Show'),
        h(
            'div.segments',
            Object.entries(SHOW).map(([value, s]) => {
                const input = h('input', { type: 'radio', name, value, id: `${name}-${value}`, checked: value === show });
                input.addEventListener('change', () => {
                    show = value;
                    hint.textContent = SHOW[show].hint;
                    reload().catch(() => {});
                });
                return [input, h('label', { for: input.id }, s.label)];
            }),
        ),
        hint,
    );

    function render() {
        clear(tableBox).append(activityTable(items, { caption: SHOW[show].caption, view, empty: show === 'people' ? 'Nobody did anything here yet.' : 'Nothing happened here yet.' }));
        olderButton.hidden = !next;
    }

    async function reload() {
        const wanted = show;
        const page = await fetchActivity({ show, ...view, limit: pageSize });
        if (wanted !== show) return; // another choice was made meanwhile; its own reload shows it
        items = page.items;
        next = page.next;
        loaded = true;
        render();
    }

    /** The newest page again, keeping the older pages that were loaded with "Show older". */
    async function refresh() {
        const wanted = show;
        const page = await fetchActivity({ show, ...view, limit: pageSize });
        if (wanted !== show) return; // the choice changed meanwhile
        const last = page.items.at(-1);
        const olderLoaded = page.next && last ? items.filter((i) => isOlder(i, last)) : [];
        items = [...page.items, ...olderLoaded];
        if (!olderLoaded.length) next = page.next;
        render();
    }

    async function older() {
        if (!next) return;
        const wanted = show;
        const page = await fetchActivity({ show, ...view, before: next, limit: pageSize });
        if (wanted !== show) return;
        const have = new Set(items.map((i) => `${i.type}:${idOf(i)}`));
        items = [...items, ...page.items.filter((i) => !have.has(`${i.type}:${idOf(i)}`))];
        next = page.next;
        render();
    }

    /** Whether a live update concerns this timeline. */
    function relevant(evt) {
        const p = evt.payload || {};
        if (evt.type === 'event') return (!view.databaseId || p.databaseId === view.databaseId) && (!view.serverId || p.serverId === view.serverId);
        if (evt.type === 'operation.updated') return p.status !== 'running' && (!view.databaseId || p.databaseId === view.databaseId) && (!view.serverId || p.serverId === view.serverId);
        return false;
    }

    return {
        el: h('div.history', choices, tableBox, h('p.table-more', olderButton)),
        load: () => (loaded ? refresh() : reload()),
        onEvent(evt) {
            // At most one refresh each 400 ms, never put off for good by a stream of updates.
            if (!loaded || !relevant(evt) || timer) return;
            timer = setTimeout(() => {
                timer = null;
                refresh().catch(() => {});
            }, 400);
        },
    };
}

// --- The page -----------------------------------------------------------------

export function activityView() {
    const problemsBox = h('section');
    const runningBox = h('section');
    const history = historyPanel();
    // At most one reload per section in each interval. Not restarted by every update: a
    // restore reports progress every second or so, which would put the reload off for good.
    const timers = {};
    const later = (key, fn, ms) => {
        if (timers[key]) return; // already due, and it loads the newest state
        timers[key] = setTimeout(() => {
            timers[key] = null;
            fn().catch(() => {});
        }, ms);
    };

    // Fetched first, then swapped in: clearing before the fetch would blank the section meanwhile.
    const loadProblems = async () => {
        const parts = await problemsSection();
        clear(problemsBox).append(...parts);
    };
    const loadRunning = async () => {
        const parts = await runningSection();
        clear(runningBox).append(...parts);
    };

    return {
        async render(el) {
            el.append(h('h1', 'Activity'), problemsBox, runningBox, h('section', h('h2', 'History'), history.el));
            await Promise.all([loadProblems(), loadRunning(), history.load()]);
        },
        onEvent(evt) {
            if (evt.type === 'alert.changed') later('problems', loadProblems, 400);
            if (evt.type === 'operation.updated') {
                // Progress messages come often: the running list follows at most once a second.
                later('running', loadRunning, evt.payload?.status === 'running' ? 1000 : 300);
                if (evt.payload?.status !== 'running') later('problems', loadProblems, 400); // a resumed or resolved operation
            }
            history.onEvent(evt);
        },
    };
}
