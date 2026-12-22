// Schedule editor: the backup schedules (database page, default schedules in
// Settings), the jobs' schedules and the test restores share its fields.
import { h, formDialog, field } from '../dom.js';

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const isOn = (s) => s.enabled !== 0 && s.enabled !== false; // a default schedule stored without `enabled` is on

const KIND_LABELS = { none: 'No schedule (start it by hand)', interval: 'Every N minutes', daily: 'Daily', weekly: 'Weekly', days: 'Every N days' };

export function describeSchedule(s) {
    if (s.kind === 'none') return 'by hand only';
    if (!isOn(s)) return 'disabled';
    if (s.kind === 'interval') return `every ${s.interval_minutes} min`;
    if (s.kind === 'daily') return `daily at ${s.at_time}`;
    if (s.kind === 'days') return `every ${s.every_days} days at ${s.at_time}, from ${s.start_date}`;
    return `${WEEKDAYS[s.weekday]}s at ${s.at_time}`;
}

/** Today as YYYY-MM-DD in local time: a calendar date, never a UTC instant (toISOString would shift it). */
export function localDate(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * The editor's fields, for a form of your own.
 * kinds: the repeat choices (test restores: daily, weekly and days, "Every N
 * days" from a start date). withNone: a "No schedule" choice first (kind 'none').
 * withEnabled: an on/off switch (`enabled`) labelled enabledLabel, with
 * enabledHint; with withNone it hides while No schedule is chosen.
 * Returns { fields, enabled, read(values) }: put `enabled` (null without
 * withEnabled) where it belongs; read() turns the form's values into
 * { enabled?, kind, interval_minutes, at_time, weekday, every_days, start_date },
 * with only the fields that apply to the chosen kind.
 */
export function scheduleFields({ schedule: s, kinds = ['interval', 'daily', 'weekly'], withEnabled = true, enabledLabel = 'Enabled', enabledHint = null, withNone = false }) {
    const choices = [...(withNone ? ['none'] : []), ...kinds];
    const kind = h('select', { name: 'kind' }, choices.map((k) => h('option', { value: k, selected: s.kind === k }, KIND_LABELS[k])));
    const interval = field('Every (minutes)', h('input', { type: 'number', name: 'interval_minutes', min: 1, max: 10080, step: 1, value: s.interval_minutes || 5, inputmode: 'numeric' }));
    const time = field('At (controller local time)', h('input', { type: 'time', name: 'at_time', value: s.at_time || '01:00' }));
    const weekday = field('Day', h('select', { name: 'weekday' }, WEEKDAYS.map((d, i) => h('option', { value: i, selected: s.weekday === i }, d))));
    const everyDays = field('Every (days)', h('input', { type: 'number', name: 'every_days', min: 2, max: 365, step: 1, value: s.every_days || 7, inputmode: 'numeric' }));
    const startDate = field(
        'Starting',
        h('input', { type: 'date', name: 'start_date', value: s.start_date || localDate() }),
        'The first run is on this date, and the next ones every so many days after it.',
    );
    const enabled = withEnabled ? field(enabledLabel, h('input.switch', { type: 'checkbox', switch: true, role: 'switch', name: 'enabled', checked: isOn(s) }), enabledHint) : null;
    const sync = () => {
        interval.hidden = kind.value !== 'interval';
        time.hidden = kind.value === 'interval' || kind.value === 'none';
        weekday.hidden = kind.value !== 'weekly';
        everyDays.hidden = kind.value !== 'days';
        startDate.hidden = kind.value !== 'days';
        if (enabled && withNone) enabled.hidden = kind.value === 'none';
    };
    kind.addEventListener('change', sync);
    sync();
    return {
        fields: [field('Repeat', kind), interval, everyDays, time, weekday, startDate],
        enabled,
        read(v) {
            const out = { kind: v.kind };
            if (withEnabled) out.enabled = v.enabled;
            if (v.kind === 'interval') out.interval_minutes = Number(v.interval_minutes);
            else if (v.kind !== 'none') out.at_time = v.at_time;
            if (v.kind === 'weekly') out.weekday = Number(v.weekday);
            if (v.kind === 'days') Object.assign(out, { every_days: Number(v.every_days), start_date: v.start_date });
            return out;
        },
    };
}

/**
 * Opens the editor. `note`: a line above the fields (what saving does). `kinds`, `withEnabled`,
 * `enabledHint`: as for scheduleFields.
 * `onSubmit` gets { enabled?, kind, interval_minutes, at_time, weekday, every_days, start_date }
 * with only the fields that apply to the chosen kind.
 */
export function scheduleDialog({ title, schedule, kinds, withEnabled = true, enabledHint = null, note = null, onSubmit }) {
    const f = scheduleFields({ schedule, kinds, withEnabled, enabledHint });
    return formDialog({
        title,
        fields: [note ? h('p.small.muted', note) : null, f.enabled, ...f.fields],
        onSubmit: (v) => onSubmit(f.read(v)),
    });
}
