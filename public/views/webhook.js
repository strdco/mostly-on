// A webhook Mostly-On calls when a SQL Server (its page) or the backup share
// (Settings, Notifications) has been unreachable for a while: its state, and
// the dialog to set it up. The server side is src/notify/webhooks.js.
import { h, clear, badge, formDialog, field, toast, timeTag } from '../dom.js';
import { get, put, post, del } from '../api.js';

const METHODS = ['POST', 'GET', 'PUT', 'PATCH', 'DELETE'];

const secondsSince = (iso) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
const capital = (s) => (s.startsWith('the ') ? `T${s.slice(1)}` : s);

/** "45 seconds", "2 minutes", "1 hour 30 minutes". */
export function duration(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const unit = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    if (s < 60 || (s < 120 && s % 60)) return unit(s, 'second');
    if (s < 3600) return unit(Math.round(s / 60), 'minute');
    const hrs = Math.floor(s / 3600);
    const min = Math.round((s % 3600) / 60);
    return min ? `${unit(hrs, 'hour')} ${unit(min, 'minute')}` : unit(hrs, 'hour');
}

/** What the webhook is doing right now, in one line. */
function statusLine(d, what) {
    if (!d.enabled) return h('p', badge('Off'), ' Switched off: Mostly-On does not call it.');
    if (d.fired_at) {
        return h(
            'p',
            d.last_ok ? badge('Called', 'ok') : badge('Call failed', 'err'),
            ' Called ',
            timeTag(d.fired_at),
            `: ${d.last_result}. `,
            `Mostly-On calls it again only after ${what} has been reachable again.`,
        );
    }
    if (d.down && d.down_since) {
        const down = secondsSince(d.down_since);
        const left = d.wait_seconds - down;
        return h(
            'p',
            badge('Waiting', 'warn'),
            ` ${capital(what)} has been unreachable for ${duration(down)}. `,
            left > 0 ? `If it still is in ${duration(left)}, Mostly-On calls the webhook.` : 'Mostly-On is calling the webhook.',
        );
    }
    return h('p', badge('Ready', 'ok'), ` Mostly-On calls it once ${what} has been unreachable for ${duration(d.wait_seconds)}.`);
}

/**
 * The webhook's state and buttons. apiPath: /api/servers/<id>/webhook or
 * /api/share/webhook. what(): "sql1" or "the backup share". waitHint: how often
 * the resource is checked, for the dialog (text, or a function giving it). Returns { el, load }.
 */
export function webhookPanel({ apiPath, what, waitHint = '' }) {
    const el = h('div.stack-tight.webhook-panel');
    let data = null;

    async function load() {
        data = await get(apiPath);
        render();
    }

    function render() {
        const w = what();
        const edit = h('button', { type: 'button', onclick: async () => { if (await webhookDialog({ apiPath, what: w, saved: data, waitHint: typeof waitHint === 'function' ? waitHint() : waitHint })) load(); } }, data.configured ? 'Edit' : 'Set up');
        if (!data.configured) {
            clear(el).append(
                h('p.muted', `Not set up. Mostly-On can call a URL of your choice when ${w} has been unreachable for a while, for example to start an automation or to alert a system of your own.`),
                h('div.actions', edit),
            );
            return;
        }
        clear(el).append(
            ...[
                statusLine(data, w),
                h(
                    'dl.kv',
                    h('dt', 'Request'), h('dd.mono', `${data.method} ${data.url}`),
                    h('dt', 'Headers'), h('dd', data.header_names.length ? h('span.mono', data.header_names.join(', ')) : h('span.muted', 'none')),
                    h('dt', 'Body'), h('dd', data.body ? h('span.mono', data.body.length > 200 ? `${data.body.slice(0, 199)}…` : data.body) : h('span.muted', 'none')),
                    h('dt', 'Wait'), h('dd', duration(data.wait_seconds)),
                ),
                !data.fired_at && data.last_called_at ? h('p.small.muted', 'Last called ', timeTag(data.last_called_at), `: ${data.last_result}.`) : null,
                h(
                    'div.actions',
                    edit,
                    h('button', { type: 'button', onclick: () => testDialog(apiPath, data) }, 'Send test'),
                    h('button.danger', { type: 'button', onclick: async () => { if (await removeDialog(apiPath, w)) load(); } }, 'Remove'),
                ),
            ].filter((x) => x !== null),
        );
    }

    return { el, load };
}

/** Set up or edit. Resolves with the saved webhook, or null. */
export function webhookDialog({ apiPath, what, saved, waitHint = '' }) {
    const isEdit = !!saved?.configured;
    const names = isEdit ? saved.header_names : [];
    const method = h(
        'select',
        { name: 'method' },
        METHODS.map((m) => h('option', { value: m, selected: (saved?.method ?? 'POST') === m }, m)),
    );
    const mono = { spellcheck: 'false', autocorrect: 'off', autocapitalize: 'none' };
    return formDialog({
        title: isEdit ? `Webhook for ${what}` : `Set up a webhook for ${what}`,
        wide: true,
        fields: [
            h('p.muted', `Mostly-On calls this URL once when ${what} has been unreachable for the wait below, and not again until ${what} has been reachable again. Use it to start an automation or to alert a system of your own.`),
            h(
                'div.field-row.method-url',
                field('Method', method),
                field('URL', h('input', { type: 'url', name: 'url', required: true, maxlength: 2000, value: saved?.url ?? '', placeholder: 'https://', ...mono })),
            ),
            field(
                'Headers',
                h('textarea.code', { name: 'headers', rows: 4, placeholder: 'Authorization: Bearer …\nAccept: application/json', ...mono }),
                isEdit && names.length
                    ? `Leave empty to keep the current headers (${names.join(', ')}). They are stored encrypted and never shown again. If you change the URL, enter them again.`
                    : 'One per line, as Name: value. Stored encrypted, and never shown again, as they often hold a token.',
            ),
            isEdit && names.length ? field('Remove the stored headers', h('input', { type: 'checkbox', name: 'clear_headers' })) : null,
            field(
                'Body',
                h('textarea.code', { name: 'body', rows: 5, ...mono }, saved?.body ?? ''),
                'Sent as it is with every call; nothing in it is filled in. A JSON body is sent as application/json unless you set a Content-Type header. Leave empty for GET.',
            ),
            field(
                'Wait before calling (seconds)',
                h('input', { type: 'number', name: 'wait_seconds', min: 0, max: 86400, step: 1, inputmode: 'numeric', required: true, value: saved?.wait_seconds ?? 120 }),
                `How long ${what} must be unreachable first, so a short network blip does not call it. ${waitHint}`.trim(),
            ),
            isEdit ? field('Enabled', h('input', { type: 'checkbox', name: 'enabled', checked: saved.enabled }), 'Untick to keep the settings without calling it.') : null,
        ].filter((x) => x !== null),
        submitLabel: isEdit ? 'Save' : 'Set up',
        onSubmit: (v) => put(apiPath, { ...v, enabled: isEdit ? v.enabled : true }),
    });
}

async function testDialog(apiPath, d) {
    const r = await formDialog({
        title: 'Send a test call?',
        fields: [h('p', 'Mostly-On calls ', h('span.mono', `${d.method} ${d.url}`), ' now, exactly as it would during an outage, so whatever it starts will run.'), h('p.muted', 'This does not change whether the webhook has been called.')],
        submitLabel: 'Call it now',
        busyText: 'Calling…',
        onSubmit: () => post(`${apiPath}/test`),
    });
    if (r) toast(r.ok ? `The test call worked: ${r.result}` : `The test call failed: ${r.result}`, r.ok ? 'ok' : 'err');
}

function removeDialog(apiPath, what) {
    return formDialog({
        title: 'Remove the webhook?',
        fields: [h('p', `Mostly-On no longer calls anything when ${what} is unreachable. Its stored headers are deleted.`)],
        submitLabel: 'Remove',
        danger: true,
        onSubmit: () => del(apiPath),
    });
}
