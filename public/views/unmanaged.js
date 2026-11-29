// Backups of a database Mostly-On does not manage, from SQL Server's own
// backup history (msdb), whichever tool took them. There is no schedule to
// measure them against, so the limits are fixed and generous: a weekly FULL
// plus a day, and a daily LOG backup plus an hour.
import { ago } from '../dom.js';

export const RECENT_BACKUP_DAYS = 8;
export const RECENT_LOG_HOURS = 25;

const ONLY_FULL_MASTER = 'SQL Server takes only full backups of master.';

/** Why a backup type does not apply to an unmanaged database (null if it does). */
export function unmanagedNotApplicable(d, type) {
    if (d.name === 'master' && type !== 'FULL') return ONLY_FULL_MASTER;
    if (type === 'LOG' && d.recovery_model === 'SIMPLE') return `${d.name} is in SIMPLE recovery: SQL Server takes no log backups of it.`;
    return null;
}

const newest = (...isos) => isos.filter(Boolean).sort().at(-1) ?? null;

/**
 * Whether an unmanaged database is backed up: null when nothing needs saying
 * (or msdb has not been read yet), else { kind: 'warn'|'err', label, reasons }.
 *  - No FULL or DIFF at all: red "never backed up" (the chip says it all: no reason line).
 *  - None in RECENT_BACKUP_DAYS: amber "no backups" (a read-only database needs only one).
 *  - In FULL recovery with its log chain started, no LOG backup in RECENT_LOG_HOURS
 *    (counted from the newest FULL if there never was one): amber "no log backups",
 *    as its log file keeps growing.
 */
export function unmanagedHealth(d, now = Date.now()) {
    if (!d.backups_checked_at) return null;
    const at = (t) => d.latest?.[t]?.backup_finish ?? null;
    const hoursSince = (iso) => (now - new Date(iso).getTime()) / 3_600_000;
    const reasons = [];
    let level = 0;
    let label = null;
    const flag = (lvl, text, what) => {
        level = Math.max(level, lvl);
        label ??= what;
        if (text) reasons.push(text);
    };

    const base = newest(at('FULL'), at('DIFF'));
    if (!base) flag(2, null, 'never backed up');
    else if (!d.read_only && hoursSince(base) > RECENT_BACKUP_DAYS * 24) flag(1, `last backup ${ago(base)}`, 'no backups');

    const log = at('LOG');
    const logFrom = log ?? at('FULL');
    const growing = d.recovery_model === 'FULL' && d.has_log_chain && !d.read_only && !unmanagedNotApplicable(d, 'LOG');
    if (growing && logFrom && hoursSince(logFrom) > RECENT_LOG_HOURS) {
        flag(1, log ? `in FULL recovery, but the last log backup was ${ago(log)}: its log file keeps growing` : 'in FULL recovery, but no log backup yet: its log file keeps growing', 'no log backups');
    }
    return level ? { kind: level === 2 ? 'err' : 'warn', label, reasons } : null;
}
