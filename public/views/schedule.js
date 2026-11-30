// Schedule editor: the backup schedules (database page, default schedules in
// Settings) and the jobs' schedules share its fields.
import { h, formDialog, field } from '../dom.js';

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const isOn = (s) => s.enabled !== 0 && s.enabled !== false; // a default schedule stored without `enabled` is on

export function describeSchedule(s) {
    if (s.kind === 'none') return 'by hand only';
    if (!isOn(s)) return 'disabled';
    if (s.kind === 'interval') return `every ${s.interval_minutes} min`;
    if (s.kind === 'daily') return `daily at ${s.at_time}`;
    return `${WEEKDAYS[s.weekday]}s at ${s.at_time}`;
}

/**
 * The editor's fields, for a form of your own.
 * withNone: a "No schedule" choice (kind 'none'). withEnabled: an on/off switch
 * (`enabled`) labelled enabledLabel, with enabledHint; with withNone it hides
 * while No schedule is chosen.
 * Returns { fields, enabled, read(values) }: put `enabled` (null without
 * withEnabled) where it belongs; read() turns the form's values into
 * { enabled?, kind, interval_minutes, at_time, weekday }, with only the fields
 * that apply to the chosen kind.
 */
export function scheduleFields({ schedule: s, withEnabled = true, enabledLabel = 'Enabled', enabledHint = null, withNone = false }) {
    const kinds = [...(withNone ? [['none', 'No schedule (start it by hand)']] : []), ['interval', 'Every N minutes'], ['daily', 'Daily'], ['weekly', 'Weekly']];
    const kind = h('select', { name: 'kind' }, kinds.map(([k, label]) => h('option', { value: k, selected: s.kind === k }, label)));
    const interval = field('Every (minutes)', h('input', { type: 'number', name: 'interval_minutes', min: 1, max: 10080, step: 1, value: s.interval_minutes || 5, inputmode: 'numeric' }));
    const time = field('At (controller local time)', h('input', { type: 'time', name: 'at_time', value: s.at_time || '01:00' }));
    const weekday = field('Day', h('select', { name: 'weekday' }, WEEKDAYS.map((d, i) => h('option', { value: i, selected: s.weekday === i }, d))));
    const enabled = withEnabled ? field(enabledLabel, h('input.switch', { type: 'checkbox', switch: true, role: 'switch', name: 'enabled', checked: isOn(s) }), enabledHint) : null;
    const sync = () => {
        interval.hidden = kind.value !== 'interval';
        time.hidden = kind.value === 'interval' || kind.value === 'none';
        weekday.hidden = kind.value !== 'weekly';
        if (enabled && withNone) enabled.hidden = kind.value === 'none';
    };
    kind.addEventListener('change', sync);
    sync();
    return {
        fields: [field('Repeat', kind), interval, time, weekday],
        enabled,
        read(v) {
            const out = { kind: v.kind };
            if (withEnabled) out.enabled = v.enabled;
            if (v.kind === 'interval') out.interval_minutes = Number(v.interval_minutes);
            else if (v.kind !== 'none') out.at_time = v.at_time;
            if (v.kind === 'weekly') out.weekday = Number(v.weekday);
            return out;
        },
    };
}

/**
 * Opens the editor. `note`: a line above the fields (what saving does). `onSubmit` gets { enabled?, kind, interval_minutes, at_time, weekday }
 * with only the fields that apply to the chosen kind.
 */
export function scheduleDialog({ title, schedule, withEnabled = true, note = null, onSubmit }) {
    const f = scheduleFields({ schedule, withEnabled });
    return formDialog({
        title,
        fields: [note ? h('p.small.muted', note) : null, f.enabled, ...f.fields],
        onSubmit: (v) => onSubmit(f.read(v)),
    });
}
