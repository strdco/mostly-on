// Jobs: a T-SQL batch that runs on the primary of a managed database, on a
// schedule or by hand. For servers without SQL Server Agent.
import { h, clear, dataTable, badge, tipBadge, timeTag, formatTime, ago, formDialog, field, toast } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { scheduleFields, describeSchedule } from './schedule.js';

const RESULT_KIND = { ok: 'ok', failed: 'err', stopped: '' };
const NEW_JOB = { kind: 'daily', enabled: true, at_time: '01:00', alert_on_failure: false, sql_text: '', name: '' };

const timeAgo = (iso) => h('time', { datetime: iso, title: formatTime(iso) }, ago(iso));

function result(j) {
    if (j.running) return badge(j.running.stopping ? 'stopping' : 'running');
    if (!j.last_status) return '';
    if (j.last_status === 'failed') return tipBadge('failed', 'err', j.last_error || 'The run failed.');
    if (j.last_status === 'stopped') return tipBadge('stopped', '', j.last_error || 'Stopped by a user.');
    return badge(j.last_status, RESULT_KIND[j.last_status]);
}

function nextRun(j) {
    if (!j.database_managed) {
        return tipBadge('database not managed', 'warn', `Mostly-On no longer manages ${j.database_label}, so this job doesn't run. Edit it to choose another database, or delete it.`);
    }
    if (j.kind === 'none') return h('span.muted', 'by hand only');
    if (!j.enabled) return [badge('paused'), h('div.muted.small', describeSchedule({ ...j, enabled: true }))];
    return [j.next_run_at ? timeTag(j.next_run_at) : '–', h('div.muted.small', describeSchedule(j))];
}

async function startJob(j) {
    try {
        await post(`/api/jobs/${j.id}/start`);
        toast(`Job ${j.name} started`, 'ok');
    } catch (err) {
        toast(err.message, 'err');
    }
}

async function stopJob(j) {
    try {
        await post(`/api/jobs/${j.id}/stop`);
        toast(`Stopping job ${j.name}`);
    } catch (err) {
        toast(err.message, 'err');
    }
}

async function deleteJob(j) {
    return formDialog({
        title: `Delete job ${j.name}?`,
        fields: [h('p', 'Its past runs stay in Operations and Events.')],
        submitLabel: 'Delete job',
        danger: true,
        onSubmit: () => del(`/api/jobs/${j.id}`),
    });
}

/** The add/edit dialog. `job`: null for a new job. */
async function editJob(job) {
    const [dbs, full, notify] = await Promise.all([
        get('/api/databases'),
        job ? get(`/api/jobs/${job.id}`) : Promise.resolve(NEW_JOB),
        get('/api/notifications').catch(() => null),
    ]);
    const options = dbs
        .map((d) => ({ id: d.id, text: d.backup_only || !d.primary ? d.label : `${d.label} (primary: ${d.primary.server_name})` }))
        .sort((a, b) => a.text.localeCompare(b.text));
    if (job && !dbs.some((d) => d.id === full.database_id)) options.unshift({ id: full.database_id, text: `${full.database_label} (not managed)` });

    const database = h(
        'select',
        { name: 'database_id', required: true },
        job ? null : h('option', { value: '' }, 'Choose a database'),
        options.map((o) => h('option', { value: o.id, selected: o.id === full.database_id }, o.text)),
    );
    const sqlText = h('textarea.code', { name: 'sql_text', required: true, rows: 10, spellcheck: 'false', autocorrect: 'off', autocapitalize: 'none' }, full.sql_text);
    const schedule = scheduleFields({
        schedule: full,
        withNone: true,
        enabledLabel: 'Enable schedule',
      //enabledHint: 'Off: the job keeps its schedule, but only runs when you start it.',
    });
    const pushover = notify?.channels?.find((c) => c.name === 'pushover');
    const alert = field(
        'Send a Pushover alert when it fails',
        h('input', { type: 'checkbox', name: 'alert_on_failure', checked: !!full.alert_on_failure }),
        pushover?.configured ? 'Sends an alert for every failed run.' : "Pushover isn't set up yet, so no alert can be sent (see Settings).",
    );

    const saved = await formDialog({
        title: job ? `Edit job ${job.name}` : 'Add job',
        wide: true,
        fields: [
            field('Name', h('input', { type: 'text', name: 'name', required: true, maxlength: 128, autocomplete: 'off', value: full.name })),
            field('Database', database, 'The job always runs on its current primary.'),
            field(
                'T-SQL',
                sqlText,
                "This batch will run using Mostly-On's login, with the SET options that indexed views and xml methods need: " +
                    'ANSI_NULLS, ANSI_PADDING, ANSI_WARNINGS, ARITHABORT, CONCAT_NULL_YIELDS_NULL and QUOTED_IDENTIFIER ON, NUMERIC_ROUNDABORT OFF.',
            ),
            ...schedule.fields,
            schedule.enabled,
            alert,
        ],
        submitLabel: job ? 'Save' : 'Add job',
        extraActions: job
            ? ({ close }) => [
                  h(
                      'button.danger',
                      {
                          type: 'button',
                          onclick: async () => {
                              if (await deleteJob(job)) close({ deleted: true });
                          },
                      },
                      'Delete',
                  ),
              ]
            : null,
        onSubmit: (v) => {
            const body = {
                name: v.name,
                database_id: Number(v.database_id),
                sql_text: v.sql_text,
                alert_on_failure: v.alert_on_failure,
                ...schedule.read(v),
            };
            return job ? put(`/api/jobs/${job.id}`, body) : post('/api/jobs', body);
        },
    });
    if (saved?.deleted) toast(`Job ${job.name} deleted`, 'ok');
    else if (saved) toast(job ? `Job ${saved.name} saved` : `Job ${saved.name} added`, 'ok');
}

export function jobsView() {
    let box;
    let timer;
    const open = (job) => editJob(job).catch((err) => toast(err.message, 'err'));
    async function load() {
        const jobs = await get('/api/jobs');
        clear(box).append(
            dataTable({
                caption: 'Jobs',
                rows: jobs,
                rowKey: (j) => j.id,
                empty: 'No jobs yet.',
                columns: [
                    { label: 'Job', header: true, cell: (j) => [j.name, h('div.muted.small', j.place)] },
                    { label: 'Last run', cell: (j) => (j.last_run_at ? timeAgo(j.last_run_at) : h('span.muted', 'Never')) },
                    { label: 'Result', cell: result },
                    { label: 'Next run', cell: nextRun },
                    {
                        label: 'Actions',
                        cell: (j) =>
                            h(
                                'div.actions',
                                h('button', { type: 'button', onclick: () => open(j) }, 'Edit'),
                                j.running
                                    ? h('button', { type: 'button', 'aria-disabled': j.running.stopping ? 'true' : null, onclick: () => !j.running.stopping && stopJob(j) }, 'Stop')
                                    : h('button', { type: 'button', onclick: () => startJob(j) }, 'Start'),
                            ),
                    },
                ],
            }),
        );
    }
    return {
        async render(el) {
            box = h('div');
            el.append(
                h('h1', 'Jobs'),
                h(
                    'p.muted',
                    "Run simple T-SQL batches, with an optional schedule. Jobs always run on the database's current primary. ",
                ),
                h('div.actions', h('button.primary', { type: 'button', onclick: () => open(null) }, 'Add job')),
                box,
            );
            await load();
        },
        onEvent(evt) {
            if (evt.type !== 'job.updated') return;
            clearTimeout(timer);
            timer = setTimeout(() => load().catch(() => {}), 300);
        },
    };
}
