// Pure schedule arithmetic. Times of day are in the controller's local time
// zone (TZ environment variable); the result is an absolute Date.

/**
 * Next run strictly after `from`.
 * 'days': every `every_days` days at `at_time`, counted from `start_date`
 * (local YYYY-MM-DD): never before that date.
 * @param {{kind:'interval'|'daily'|'weekly'|'days', interval_minutes?:number, at_time?:string, weekday?:number,
 *          every_days?:number, start_date?:string}} s
 * @param {Date} from
 */
export function nextRun(s, from) {
    const t = from.getTime();
    if (s.kind === 'interval') {
        const ms = s.interval_minutes * 60_000;
        // Aligned to a fixed grid so a 5-minute schedule runs at :00, :05, ...
        return new Date(Math.floor(t / ms) * ms + ms);
    }
    const [hh, mm] = s.at_time.split(':').map(Number);
    const d = new Date(from);
    d.setHours(hh, mm, 0, 0);
    if (s.kind === 'daily') {
        if (d.getTime() <= t) d.setDate(d.getDate() + 1);
        d.setHours(hh, mm, 0, 0); // re-apply after a DST shift
        return d;
    }
    if (s.kind === 'weekly') {
        let add = (s.weekday - d.getDay() + 7) % 7;
        if (add === 0 && d.getTime() <= t) add = 7;
        d.setDate(d.getDate() + add);
        d.setHours(hh, mm, 0, 0);
        return d;
    }
    if (s.kind === 'days') {
        const [y, mo, da] = s.start_date.split('-').map(Number);
        const start = new Date(y, mo - 1, da, hh, mm, 0, 0);
        if (start.getTime() > t) return start;
        // Whole calendar days from the start date, so a DST change never shifts the cycle.
        const behind = dayNumber(d) - dayNumber(start);
        let add = (s.every_days - (behind % s.every_days)) % s.every_days;
        if (add === 0 && d.getTime() <= t) add = s.every_days;
        d.setDate(d.getDate() + add);
        d.setHours(hh, mm, 0, 0);
        return d;
    }
    throw new Error(`Unknown schedule kind ${s.kind}`);
}

/** The local calendar date of `d` as a day count (no DST in UTC). */
function dayNumber(d) {
    return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

/** Today's local date as YYYY-MM-DD. */
export function localDate(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const DEFAULT_KINDS = ['interval', 'daily', 'weekly'];

/**
 * Validates schedule input from the API. Returns a normalized object or throws.
 * kinds: the kinds allowed here (test restores: daily, weekly and days). Only
 * a 'days' schedule has every_days and start_date in the result.
 */
export function validateSchedule(input, { kinds = DEFAULT_KINDS } = {}) {
    const err = (m) => Object.assign(new Error(m), { status: 400 });
    const out = { enabled: input.enabled === undefined ? 1 : input.enabled ? 1 : 0, kind: input.kind };
    if (!kinds.includes(out.kind)) throw err(`kind must be ${kinds.join(', ').replace(/, ([^,]*)$/, ' or $1')}`);
    if (out.kind === 'interval') {
        const n = Number(input.interval_minutes);
        if (!Number.isInteger(n) || n < 1 || n > 10080) throw err('interval_minutes must be 1-10080');
        Object.assign(out, { interval_minutes: n, at_time: null, weekday: null });
    } else {
        if (typeof input.at_time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.at_time)) throw err('at_time must be HH:MM');
        out.at_time = input.at_time;
        out.interval_minutes = null;
        if (out.kind === 'weekly') {
            const w = Number(input.weekday);
            if (!Number.isInteger(w) || w < 0 || w > 6) throw err('weekday must be 0 (Sunday) to 6');
            out.weekday = w;
        } else out.weekday = null;
        if (out.kind === 'days') {
            const n = Number(input.every_days);
            if (!Number.isInteger(n) || n < 2 || n > 365) throw err('every_days must be 2-365');
            if (!isLocalDate(input.start_date)) throw err('start_date must be a date (YYYY-MM-DD)');
            Object.assign(out, { every_days: n, start_date: input.start_date });
        }
    }
    return out;
}

function isLocalDate(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const [y, m, d] = v.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}
