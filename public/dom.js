// Tiny DOM helpers. All text goes through textContent; never innerHTML.

/**
 * h('div.panel', {onclick}, 'text', child, [children])
 * Tag may carry .classes and a #id. Attributes starting with "on" become listeners.
 */
export function h(tag, attrs, ...children) {
    const [, name = 'div', rest = ''] = /^([a-z0-9-]*)(.*)$/i.exec(tag);
    const el = document.createElement(name || 'div');
    for (const part of rest.match(/[.#][^.#]+/g) || []) {
        if (part[0] === '.') el.classList.add(part.slice(1));
        else el.id = part.slice(1);
    }
    if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
        children.unshift(attrs);
        attrs = null;
    }
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v === undefined || v === null || v === false) continue;
        if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'class') el.className = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
    }
    append(el, children);
    return el;
}

function append(el, children) {
    for (const c of children) {
        if (c === null || c === undefined || c === false) continue;
        if (Array.isArray(c)) append(el, c);
        else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
}

export function clear(el) {
    el.replaceChildren();
    return el;
}

/**
 * Tabs: a tablist, and one panel per tab with only the selected one shown.
 * items: [{ id, label, panel }]. Arrow keys, Home and End move between the tabs
 * (one Tab stop), and the selection follows. Hidden panels are hidden="until-found",
 * so find in page still reaches them and selects their tab. onSelect(id) after
 * every change of tab, not for the first one.
 */
export function tabs({ label, items, selected, onSelect = () => {} }) {
    const prefix = `tab-${Math.random().toString(36).slice(2, 9)}`;
    const buttons = items.map((t) => h('button', { type: 'button', role: 'tab', id: `${prefix}-${t.id}` }, t.label));
    const panels = items.map((t, i) => h('div', { role: 'tabpanel', 'aria-labelledby': buttons[i].id }, t.panel));
    const tablist = h('div.tablist', { role: 'tablist', 'aria-label': label }, buttons);
    let current = -1;
    const select = (index, { focus = false } = {}) => {
        buttons.forEach((b, i) => {
            b.setAttribute('aria-selected', String(i === index));
            b.tabIndex = i === index ? 0 : -1;
        });
        panels.forEach((p, i) => (p.hidden = i === index ? false : 'until-found')); // plain hidden where until-found isn't supported
        if (focus) buttons[index].focus();
        if (current !== -1 && index !== current) onSelect(items[index].id);
        current = index;
    };
    buttons.forEach((b, i) => b.addEventListener('click', () => select(i)));
    panels.forEach((p, i) => p.addEventListener('beforematch', () => select(i)));
    tablist.addEventListener('keydown', (e) => {
        const i = buttons.indexOf(document.activeElement);
        if (i === -1) return;
        const step = tablist.matches(':dir(rtl)') ? -1 : 1;
        const next = { ArrowRight: i + step, ArrowLeft: i - step, Home: 0, End: buttons.length - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        select((next + buttons.length) % buttons.length, { focus: true });
    });
    select(Math.max(0, items.findIndex((t) => t.id === selected)));
    return h('div.tabs', tablist, panels);
}

/**
 * Responsive data table. columns: [{label, cell:(row)=>node|string, num?:bool, header?:bool, detail?:(row)=>node|null, className?:string}]
 * The first column with header:true is rendered as a row header (<th scope=row>).
 * className goes on every cell of the column, its heading too (for a fixed width, say).
 * A column with `detail` shows its cell as a show/hide toggle for a row of its own, right
 * below, across the whole table (for a row that has a detail; the others show the cell as is).
 */
// Tables the user expanded with "Show all", by caption, so a live re-render keeps them open.
const expandedTables = new Set();
// Detail rows the user opened, by caption and rowKey, so a live re-render keeps them open.
const openDetails = new Set();

/** Hides or shows a row and its detail row; a detail row only shows while its toggle is open. */
function setRowHidden(tr, hidden) {
    tr.hidden = hidden;
    if (tr.detailRow) tr.detailRow.hidden = hidden || tr.detailToggle.getAttribute('aria-expanded') !== 'true';
}

/** A row, followed by its detail row if it has one. */
const withDetail = (tr) => (tr.detailRow ? [tr, tr.detailRow] : tr);

/** A column's className as a tag suffix for h() (".a.b"), or ''. */
const colClass = (c) => (c.className ? `.${c.className.trim().split(/\s+/).join('.')}` : '');

const isEmpty = (v) => v === null || v === undefined || v === '' || v === false || (Array.isArray(v) && v.every(isEmpty));

/**
 * A table that stacks into cards in narrow containers. Its caption names it for screen
 * readers but is not drawn (app.css): put the table under a heading that says what it holds.
 * @param {object} o
 * @param {number} [o.limit]  show this many rows, with a "Show all" toggle for the rest
 * @param {(row) => string} [o.rowClass]
 * @param {(row) => string|number} [o.rowKey]  identifies a row across re-renders, so an open detail row stays open
 * @param {{header: any, rows: object[], more?: {summary: any, rows: object[], open: boolean, onToggle?: (open: boolean) => void}}[]} [o.groups]
 *   instead of rows: one <tbody> per group, its header in a row of its own (th scope=rowgroup),
 *   so the columns line up across groups (no "Show all" toggle). A group's `more` rows follow
 *   its own, behind a show/hide toggle row.
 */
/** A group's extra rows, behind a toggle row that shows or hides them in place. */
function moreRows(more, colspan, row) {
    let open = !!more.open;
    const trs = more.rows.map((r) => row(r, !open));
    trs.forEach((tr) => (tr.id = `more-${Math.random().toString(36).slice(2, 9)}`));
    const toggle = h('button.disclosure', { type: 'button', 'aria-expanded': String(open), 'aria-controls': trs.map((tr) => tr.id).join(' ') }, more.summary);
    toggle.addEventListener('click', () => {
        open = !open;
        toggle.setAttribute('aria-expanded', String(open));
        for (const tr of trs) setRowHidden(tr, !open);
        more.onToggle?.(open);
    });
    return [h('tr.group-more', h('td', { colspan }, toggle)), trs.map(withDetail)];
}

export function dataTable({ caption, columns, rows = [], groups = null, empty = 'Nothing here yet.', limit = 0, rowClass = null, rowKey = null }) {
    const captionId = `cap-${Math.random().toString(36).slice(2, 9)}`;
    if (groups ? !groups.some((g) => g.rows.length || g.more?.rows.length) : !rows.length) return h('p.muted', empty);
    if (groups) limit = 0;
    const extra = limit && rows.length > limit + 2 ? rows.length - limit : 0; // don't hide just one or two rows
    let open = expandedTables.has(caption);
    const detailColumn = columns.find((c) => c.detail);
    /** A row's detail row and the toggle that shows it, or null when the row has no detail. */
    const detailFor = (r, hidden) => {
        const body = detailColumn?.detail(r);
        if (!body) return null;
        const key = rowKey ? `${caption}\n${rowKey(r)}` : null;
        let shown = key !== null && openDetails.has(key);
        const id = `detail-${Math.random().toString(36).slice(2, 9)}`;
        const tr = h('tr.row-detail', { id, hidden: hidden || !shown }, h('td', { colspan: columns.length }, body));
        const toggle = h('button.disclosure.detail-toggle', { type: 'button', 'aria-expanded': String(shown), 'aria-controls': id }, detailColumn.cell(r));
        toggle.addEventListener('click', () => {
            shown = !shown;
            toggle.setAttribute('aria-expanded', String(shown));
            tr.hidden = !shown;
            if (key === null) return;
            if (shown) openDetails.add(key);
            else openDetails.delete(key);
        });
        return { tr, toggle };
    };
    const row = (r, hidden = false) => {
        const detail = detailFor(r, hidden);
        const tr = h(
            'tr',
            { class: rowClass?.(r) || null, hidden },
            columns.map((c) => {
                const content = detail && c === detailColumn ? detail.toggle : c.cell(r);
                if (c.header) return h(`th${colClass(c)}`, { scope: 'row' }, content);
                return h(`td${c.num ? '.num' : ''}${colClass(c)}`, { 'data-label': c.label, 'data-empty': isEmpty(content) }, content);
            }),
        );
        if (detail) Object.assign(tr, { detailRow: detail.tr, detailToggle: detail.toggle });
        return tr;
    };
    const trs = groups ? [] : rows.map((r, i) => row(r, extra > 0 && !open && i >= limit));
    const bodies = groups
        ? groups.map((g) =>
              h(
                  'tbody',
                  h('tr.group-head', h('th', { scope: 'rowgroup', colspan: columns.length }, g.header)),
                  g.rows.map((r) => withDetail(row(r))),
                  g.more?.rows.length ? moreRows(g.more, columns.length, row) : null,
              ),
          )
        : [h('tbody', trs.map(withDetail))];
    const table = h(
        'div.table-wrapper',
        { tabindex: 0, role: 'region', 'aria-labelledby': captionId },
        h('table.data', h('caption', { id: captionId }, caption), h('thead', h('tr', columns.map((c) => h(`th${c.num ? '.num' : ''}${colClass(c)}`, { scope: 'col' }, c.label)))), bodies),
    );
    if (!extra) return table;
    // The toggle stays in place (and keeps focus) in both states.
    const label = () => (open ? `Show the first ${limit}` : `Show all ${rows.length}`);
    const toggle = h('button.link', { type: 'button', 'aria-expanded': String(open) }, label());
    toggle.addEventListener('click', () => {
        open = !open;
        if (open) expandedTables.add(caption);
        else expandedTables.delete(caption);
        trs.forEach((tr, i) => setRowHidden(tr, !open && i >= limit));
        toggle.setAttribute('aria-expanded', String(open));
        toggle.textContent = label();
    });
    return h('div', table, h('p.table-more', toggle));
}

export function badge(text, kind = '') {
    return h(`span.badge${kind ? '.' + kind : ''}`, text);
}

/**
 * A badge that explains itself: a button whose only job is to show `help` as a
 * tooltip (on hover, focus, click or tap). Returns [button, tip] for one cell.
 */
export function tipBadge(text, kind, help) {
    const button = h(`button.badge.has-tip${kind ? '.' + kind : ''}`, { type: 'button' }, text);
    return [button, tooltip(button, help, { toggle: true }).tip];
}

export function toast(message, kind = '') {
    const box = document.getElementById('toasts');
    const t = h(`div.toast${kind ? '.' + kind : ''}`, message);
    box.append(t);
    setTimeout(() => t.remove(), kind === 'err' ? 10000 : 5000);
}

export function formatBytes(n) {
    if (n === null || n === undefined) return '–';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = Number(n);
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** A moment in the browser's local time, ISO style: "2026-11-21 14:03:09". */
export function formatTime(iso) {
    if (!iso) return '–';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '–';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/**
 * formatTime as a <time> element, for anything shown on the page (formatTime is for
 * attributes and plain text). When it has to wrap, it wraps between the date and the
 * time, never inside the date. Copied, it is the same plain text as formatTime.
 */
export function timeTag(iso) {
    const text = formatTime(iso);
    if (text === '–') return text;
    const [date, time] = text.split(' ');
    return h('time.datetime', { datetime: new Date(iso).toISOString() }, h('span', date), ' ', h('span', time));
}

export function ago(iso) {
    if (!iso) return '–';
    const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 0) return 'just now';
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${(s / 3600).toFixed(1)}h ago`;
    return `${(s / 86400).toFixed(1)}d ago`;
}

/**
 * Modal dialog built from a form. Resolves with FormData values or null on dismiss.
 * onOpen({ form, submit }) runs before it opens, e.g. to set aria-disabled on the
 * submit button while the form cannot be sent (it stays focusable; the form refuses it).
 * While onSubmit(values, { signal }) runs, the form cannot be sent again and busyText
 * (a string, or a function of the values) is shown; signal aborts if the dialog is closed.
 */
/**
 * A modal form. wide: room for longer content (code). extraActions({ close, error }): more buttons
 * (type="button") left of Cancel, such as Delete; close(result) closes the dialog with that result,
 * error(message) shows a message in it. enterSubmits: Enter in a field submits; otherwise it presses
 * the first button, Cancel. steady: the top edge stays put when the content changes height (tabs).
 */
export function formDialog({ title, fields, submitLabel = 'Save', cancelLabel = 'Cancel', danger = false, busyText = null, wide = false, steady = false, enterSubmits = false, extraActions = null, onSubmit, onOpen }) {
    return new Promise((resolve) => {
        const titleId = `dlg-${Math.random().toString(36).slice(2, 9)}`;
        const err = h('p.error-text', { role: 'alert' });
        const status = h('p.muted.busy-text', { role: 'status' });
        const submit = h(danger ? 'button.danger' : 'button.primary', { type: 'submit', value: 'ok' }, submitLabel);
        let dlg;
        const extra = extraActions?.({
            close: (result) => {
                dlg.close('ok');
                resolve(result);
            },
            error: (message) => {
                err.textContent = message;
            },
        });
        const form = h(
            'form.stack',
            { method: 'dialog' },
            fields,
            err,
            h(
                'div.actions',
                extra,
                enterSubmits
                    ? h('button', { type: 'button', onclick: () => dlg.close() }, cancelLabel)
                    : h('button', { type: 'submit', value: 'cancel', formnovalidate: true, autofocus: danger }, cancelLabel),
                submit,
                status,
            ),
        );
        dlg = h(`dialog${wide ? '.wide' : ''}${steady ? '.steady' : ''}`, { 'aria-labelledby': titleId }, h('h2', { id: titleId }, title), form);
        document.body.append(dlg);
        const closed = new AbortController();
        let busy = false;
        form.addEventListener('submit', async (e) => {
            if (e.submitter?.value !== 'ok') return; // Cancel: let method=dialog close it
            e.preventDefault();
            if (busy || submit.getAttribute('aria-disabled') === 'true') return;
            err.textContent = '';
            const values = Object.fromEntries(new FormData(form));
            for (const cb of form.querySelectorAll('input[type=checkbox]')) values[cb.name] = cb.checked;
            // aria-disabled, not disabled: the button keeps focus while it waits.
            busy = true;
            const wasDisabled = submit.getAttribute('aria-disabled');
            submit.setAttribute('aria-disabled', 'true');
            status.textContent = (typeof busyText === 'function' ? busyText(values) : busyText) ?? '';
            try {
                const result = onSubmit ? await onSubmit(values, { signal: closed.signal }) : values;
                if (closed.signal.aborted) return;
                dlg.close('ok');
                resolve(result);
            } catch (ex) {
                err.textContent = ex.message;
            } finally {
                busy = false;
                status.textContent = '';
                if (wasDisabled === null) submit.removeAttribute('aria-disabled');
                else submit.setAttribute('aria-disabled', wasDisabled);
            }
        });
        dlg.addEventListener('close', () => {
            closed.abort();
            if (dlg.returnValue !== 'ok') resolve(null);
            dlg.remove();
        });
        onOpen?.({ form, submit });
        dlg.showModal();
    });
}

/**
 * A modal that takes one thing at a time: steps, each a form of its own, with the list of steps
 * above it. What was typed in a step stays when going back and forth.
 * steps: [{ label, fields, submitLabel, busyText, back, onSubmit, onShow, footer }]
 * onSubmit(values, { signal, settle }) runs before the next step; an error it throws is shown in the
 * step, which stays. onShow() runs each time the step is reached, and may return the element to focus
 * (else its first text field). footer({ close }): buttons in place of Cancel, Back and the submit button.
 * Resolves, however the dialog is closed, with the last value given to settle(), or null.
 */
export function wizardDialog({ title, steps }) {
    return new Promise((resolve) => {
        const titleId = `dlg-${Math.random().toString(36).slice(2, 9)}`;
        const closed = new AbortController();
        let result = null;
        const settle = (value) => (result = value);
        const close = () => dlg.close();
        const announce = h('p.visually-hidden', { role: 'status' });
        const marks = steps.map((s) => h('li', h('span', s.label)));

        const show = (index) => {
            steps.forEach((s, i) => {
                forms[i].hidden = i !== index;
                marks[i].classList.toggle('done', i < index);
                if (i === index) marks[i].setAttribute('aria-current', 'step');
                else marks[i].removeAttribute('aria-current');
            });
            const target = steps[index].onShow?.() ?? forms[index].querySelector('input:is([type="text"], [type="password"])');
            announce.textContent = `Step ${index + 1} of ${steps.length}: ${steps[index].label}`;
            target?.focus();
        };

        const forms = steps.map((s, i) => {
            let busy = false; // while onSubmit runs, neither sent again nor left
            const err = h('p.error-text', { role: 'alert' });
            const status = h('p.muted.busy-text', { role: 'status' });
            // The only submit button, so Enter in a field presses it.
            const submit = s.footer ? null : h('button.primary', { type: 'submit' }, s.submitLabel);
            const back = s.back ? h('button', { type: 'button', onclick: () => busy || show(i - 1) }, 'Back') : null;
            const form = h(
                'form.stack',
                { 'aria-labelledby': titleId },
                s.fields,
                err,
                h('div.actions', s.footer ? s.footer({ close }) : [h('button', { type: 'button', onclick: close }, 'Cancel'), back, submit, status]),
            );
            form.addEventListener('submit', async (e) => {
                e.preventDefault();
                if (busy || !submit) return;
                busy = true;
                err.textContent = '';
                const values = Object.fromEntries(new FormData(form));
                for (const cb of form.querySelectorAll('input[type=checkbox]')) values[cb.name] = cb.checked;
                // aria-disabled, not disabled: the button keeps focus while it waits.
                for (const b of [submit, back]) b?.setAttribute('aria-disabled', 'true');
                status.textContent = (typeof s.busyText === 'function' ? s.busyText(values) : s.busyText) ?? '';
                try {
                    await s.onSubmit(values, { signal: closed.signal, settle });
                    if (closed.signal.aborted) return;
                    if (i + 1 < steps.length) show(i + 1);
                    else close();
                } catch (ex) {
                    err.textContent = ex.message;
                    // A long message can push the buttons out of a dialog that is full already.
                    submit.scrollIntoView({ block: 'nearest' });
                } finally {
                    busy = false;
                    status.textContent = '';
                    for (const b of [submit, back]) b?.removeAttribute('aria-disabled');
                }
            });
            return form;
        });

        const dlg = h('dialog.steady', { 'aria-labelledby': titleId }, h('h2', { id: titleId }, title), h('ol.wizard-steps', { 'aria-label': 'Steps' }, marks), announce, forms);
        document.body.append(dlg);
        dlg.addEventListener('close', () => {
            closed.abort();
            resolve(result);
            dlg.remove();
        });
        dlg.showModal();
        show(0);
    });
}

export function field(label, input, hint) {
    const id = input.id || `f-${Math.random().toString(36).slice(2, 9)}`;
    input.id = id;
    let hintEl = null;
    if (hint) {
        // Screen readers read the hint after the label.
        hintEl = h('span.hint', { id: `${id}-hint` }, hint);
        input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), hintEl.id].filter(Boolean).join(' '));
    }
    if (input.type === 'checkbox') {
        return h('div.check', input, h('label', { for: id }, label), hintEl);
    }
    return h('div.field', h('label', { for: id }, label), input, hintEl);
}

let tipSeq = 0;

/**
 * A tooltip on `trigger`: shown on hover and keyboard focus (and by calling
 * show(), e.g. when a disabled control is tapped), hidden on leaving, blur or
 * Escape; the pointer can move onto it without it closing. It is a manual
 * popover (top layer, so table wrappers never clip it) positioned by script,
 * and is the trigger's accessible description even while hidden.
 * With toggle (a button whose only job is the tooltip, see tipBadge()), a click
 * or tap shows it too, and the trigger's aria-expanded says whether it is open
 * instead of the tooltip being its description.
 * Returns { tip, show }: put `tip` right after the trigger in the DOM.
 */
export function tooltip(trigger, text, { toggle = false } = {}) {
    const tip = h('div.tooltip', { id: `tip-${++tipSeq}`, role: 'tooltip', popover: 'manual' }, text);
    if (toggle) trigger.setAttribute('aria-expanded', 'false');
    else trigger.setAttribute('aria-describedby', [trigger.getAttribute('aria-describedby'), tip.id].filter(Boolean).join(' '));
    const popover = typeof tip.showPopover === 'function';
    let hideTimer = null;

    const place = () => {
        const r = trigger.getBoundingClientRect();
        const t = tip.getBoundingClientRect();
        const gap = 8;
        const top = r.top - t.height - gap >= gap ? r.top - t.height - gap : r.bottom + gap;
        const left = Math.min(Math.max(gap, r.left), window.innerWidth - t.width - gap);
        tip.style.top = `${Math.round(top)}px`;
        tip.style.left = `${Math.round(Math.max(gap, left))}px`;
    };
    const onKey = (e) => {
        if (e.key === 'Escape') hide(0);
    };
    function show() {
        clearTimeout(hideTimer);
        if (!tip.isConnected) return;
        tip.classList.add('open');
        if (popover && !tip.matches(':popover-open')) tip.showPopover();
        place();
        if (toggle) trigger.setAttribute('aria-expanded', 'true');
        document.addEventListener('keydown', onKey);
    }
    function hide(delay = 150) {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            tip.classList.remove('open');
            if (popover && tip.matches(':popover-open')) tip.hidePopover();
            if (toggle) trigger.setAttribute('aria-expanded', 'false');
            document.removeEventListener('keydown', onKey);
        }, delay);
    }
    if (toggle) trigger.addEventListener('click', show);
    trigger.addEventListener('mouseenter', show);
    trigger.addEventListener('mouseleave', () => hide());
    trigger.addEventListener('focus', show);
    trigger.addEventListener('blur', () => hide(0));
    tip.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    tip.addEventListener('mouseleave', () => hide());
    return { tip, show };
}

let menuSeq = 0;

/**
 * A button that opens a popup menu of commands: an auto popover (light
 * dismiss, Escape) placed below the button by script. Arrow keys, Home and
 * End move between items; opening from the keyboard (Enter, Space,
 * ArrowDown) focuses the first usable item; closing returns focus to the
 * button. Items: [{ label, hint?, disabled?, onSelect }]; a disabled item
 * stays reachable (aria-disabled) so its hint is read out. caret: false for a
 * button that already looks like a menu (⋯).
 * Returns [button, menu]: keep them next to each other.
 */
export function menuButton(label, items, { className = '', caret = true } = {}) {
    const id = `menu-${++menuSeq}`;
    const trigger = h(
        `button${className}`,
        { type: 'button', id: `${id}-trigger`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': id },
        label,
        caret ? h('span.menu-caret', { 'aria-hidden': 'true' }, ' ▾') : null,
    );
    const buttons = items.map((it) =>
        h(
            'button',
            { type: 'button', role: 'menuitem', tabindex: '-1', 'aria-disabled': it.disabled ? 'true' : null },
            h('span', it.label),
            it.hint ? h('span.menu-hint', it.hint) : null,
        ),
    );
    const menu = h('div.menu', { id, popover: 'auto', role: 'menu', 'aria-labelledby': trigger.id }, buttons);
    const usable = () => buttons.filter((b) => b.getAttribute('aria-disabled') !== 'true');
    const isOpen = () => menu.matches(':popover-open');
    let enterOnOpen = false;

    const place = () => {
        const r = trigger.getBoundingClientRect();
        const m = menu.getBoundingClientRect();
        const gap = 4;
        const below = r.bottom + gap + m.height <= window.innerHeight - 8 || r.top - gap - m.height < 8;
        menu.style.top = `${Math.round(below ? r.bottom + gap : r.top - gap - m.height)}px`;
        menu.style.left = `${Math.round(Math.max(8, Math.min(r.left, window.innerWidth - m.width - 8)))}px`;
    };
    const open = (enter) => {
        enterOnOpen = enter;
        if (!isOpen()) menu.showPopover();
        else if (enter) (usable()[0] ?? buttons[0])?.focus();
    };
    const close = ({ restore = true, fromPointer = false } = {}) => {
        if (restore) trigger.focus({ focusVisible: !fromPointer });
        if (isOpen()) menu.hidePopover();
    };

    menu.addEventListener('toggle', (e) => {
        const opened = e.newState === 'open';
        trigger.setAttribute('aria-expanded', String(opened));
        if (opened) {
            place();
            if (enterOnOpen) (usable()[0] ?? buttons[0])?.focus();
        } else if (menu.contains(document.activeElement)) {
            trigger.focus();
        }
    });
    trigger.addEventListener('click', (e) => {
        if (isOpen()) return close({ fromPointer: e.detail > 0 });
        open(e.detail === 0); // detail 0: Enter or Space, so enter the menu
    });
    trigger.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            open(true);
        }
    });
    menu.addEventListener('keydown', (e) => {
        const i = buttons.indexOf(document.activeElement);
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
            e.preventDefault();
            const n = buttons.length;
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowUp' ? -1 : 1) + n) % n;
            buttons[next].focus();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            close();
        } else if (e.key === 'Tab') {
            close({ restore: false });
        }
    });
    buttons.forEach((b, i) => {
        b.addEventListener('pointermove', () => b !== document.activeElement && b.focus({ focusVisible: false }));
        b.addEventListener('click', (e) => {
            if (b.getAttribute('aria-disabled') === 'true') return;
            close({ fromPointer: e.detail > 0 });
            items[i].onSelect();
        });
    });
    return [trigger, menu];
}
