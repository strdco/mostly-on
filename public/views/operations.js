// Operations (backups, failovers, adding secondaries, job runs …): how they are
// named and shown, and Resume / Mark resolved. They are listed on the Activity
// page (activity.js) and on the database page.
import { h, dataTable, badge, timeTag, formDialog, field, toast } from '../dom.js';
import { post } from '../api.js';

export const STATUS_KIND = { succeeded: 'ok', running: '', queued: '', failed: 'err', interrupted: 'err', resolved: 'warn', stopped: '' };
/** Its status as a chip. A move a person cancelled is stored as resolved. */
export const statusBadge = (op) => ((op.cancelled || op.ctx?.cancelled) && op.status === 'resolved' ? badge('cancelled') : badge(op.status, STATUS_KIND[op.status]));
const STEP_KIND = { done: 'ok', skipped: 'ok', running: '', pending: '', failed: 'err', interrupted: 'err', stopped: '' };

/** Who did it: a user, or Mostly-On itself (schedules, log shipping, automatic management). */
export const actorText = (actor) => actor ?? h('span.muted', 'Mostly-On');

/**
 * What an operation is, in words. links: false leaves the link to the Jobs page
 * out, for a title inside a button (a show/hide toggle).
 */
export function opTitle(op, { links = true } = {}) {
    if (op.type === 'backup') return `${op.params.type} backup${op.params.trigger ? ` (${op.params.trigger})` : ''}`;
    if (op.type === 'seed') return `Add secondary${op.params.overwrite ? ' (replacing an existing copy)' : ''}`;
    if (op.type === 'move_database') return `Move from ${op.params.fromServerName} to ${op.params.toServerName}`;
    if (op.type === 'pitr_copy') return ['Restore a copy as it was at ', timeTag(op.params.at), ` (${op.params.newName})`];
    if (op.type === 'pitr_rollback' && op.params.fileId) return [`Restore ${op.params.pinned === false ? 'full' : 'pinned'} backup${op.params.pinName ? ` “${op.params.pinName}”` : ''} from `, timeTag(op.params.at)];
    if (op.type === 'pitr_rollback') return ['Roll back to ', timeTag(op.params.at)];
    if (op.type === 'job') {
        const name = `Job ${op.params.jobName}`;
        return [links ? h('a', { href: '#/jobs' }, name) : name, op.params.trigger === 'schedule' ? ' (schedule)' : ''];
    }
    if (op.type === 'test_restore') return `Test restore as ${op.params.copyName}${op.params.checkdb ? ', with CHECKDB' : ''}${op.params.trigger === 'schedule' ? ' (schedule)' : ''}`;
    const titles = {
        reseed: 'Reinitialize',
        planned_failover: 'Failover',
        forced_failover: 'Failover (forced: data may be lost)',
        switchover_all: 'Fail over databases',
    };
    return titles[op.type] || op.type;
}

export async function resumeOperation(op) {
    try {
        await post(`/api/operations/${op.id}/resume`);
        toast(`Operation #${op.id} resumed`, 'ok');
    } catch (err) {
        toast(err.message, 'err');
    }
}

export async function resolveOperation(op) {
    const done = await formDialog({
        title: `Mark operation #${op.id} as resolved?`,
        fields: [
            h('p', 'Use this when you have checked the servers and dealt with the outcome by hand. Mostly-On changes nothing on the servers.'),
            field('Note (optional)', h('input', { type: 'text', name: 'note', maxlength: 500, autocomplete: 'off' })),
        ],
        submitLabel: 'Mark resolved',
        onSubmit: (v) => post(`/api/operations/${op.id}/resolve`, { note: v.note }),
    });
    if (done) toast(`Operation #${op.id} marked as resolved`, 'ok');
    return !!done;
}

/** Resume and Mark resolved, for an operation that offers them (or nothing). */
export function opActions(o) {
    if (!o.resumable && !o.resolvable) return null;
    return h(
        'div.actions',
        o.resumable ? h('button.primary', { type: 'button', onclick: () => resumeOperation(o) }, 'Resume') : null,
        o.resolvable ? h('button', { type: 'button', onclick: () => resolveOperation(o) }, 'Mark resolved') : null,
    );
}

export function stepList(op) {
    return h(
        'ol.steps',
        op.steps.map((s) =>
            h(
                'li',
                badge(s.status, STEP_KIND[s.status]),
                ' ',
                s.label || s.name,
                s.detail ? h('div.muted.mono', s.detail) : null,
                s.error ? h(s.status === 'stopped' ? 'div.muted' : 'div.error-text', s.error) : null,
                s.guidance && ['failed', 'interrupted'].includes(s.status) ? h('div.callout.warn', h('strong', 'What to do: '), s.guidance) : null,
            ),
        ),
    );
}

/** Operations as a table with their steps behind a toggle (the database page's stopped operations). */
export function operationsTable(rows, caption = 'Operations', limit = 0) {
    return dataTable({
        caption,
        rows,
        limit,
        empty: 'No operations.',
        rowKey: (o) => o.id,
        columns: [
            { label: '#', header: true, cell: (o) => `#${o.id}` },
            { label: 'Operation', cell: (o) => opTitle(o) },
            { label: 'Database', cell: (o) => (o.database_id ? h('a', { href: `#/databases/${o.database_id}` }, o.database_name || `#${o.database_id}`) : '–') },
            { label: 'Status', cell: (o) => statusBadge(o) },
            {
                label: 'Steps',
                cell: (o) => (o.error ? h(o.status === 'stopped' ? 'span.muted' : 'span.error-text', o.error) : o.current_step ? `Running: ${o.current_step}` : `${o.steps.length} step(s)`),
                // The steps open below the operation, across the whole table.
                detail: (o) => (o.steps.length ? stepList(o) : null),
            },
            { label: 'Started', cell: (o) => timeTag(o.created_at) },
            { label: 'Started by', cell: (o) => actorText(o.created_by) },
            { label: 'Finished', cell: (o) => timeTag(o.finished_at) },
            ...(rows.some((o) => o.resumable || o.resolvable) ? [{ label: 'Actions', cell: (o) => opActions(o) ?? '' }] : []),
        ],
    });
}
