// When free disk space counts as low: the backup share (read by the controller)
// and the volumes holding each server's data and log files. Shared by the
// dashboard and the alerts (notify/alerts.js), so they always agree.
//
// Amber below the larger of 10 GB and 10% free, red below the larger of 2 GB
// and 5% free. On a small volume the GB floors would mean "always amber", so
// amber never starts above half the volume free, and red never above a quarter.
//
// Amber too when it is full within a week at the rate it grows (daysLeft, from
// the server: engine/growth.js).
import { formatBytes } from '../dom.js';

const GB = 1024 ** 3;

/** The free bytes below which a volume of `total` bytes is amber (warn) and red (err). */
export function spaceLimits(total) {
    return {
        warn: Math.min(Math.max(10 * GB, total * 0.1), total * 0.5),
        err: Math.min(Math.max(2 * GB, total * 0.05), total * 0.25),
    };
}

/** 'ok' | 'warn' | 'err' for { total, free } in bytes; null when unknown. */
export function spaceLevel(v) {
    if (!v?.total || v.free == null) return null;
    const l = spaceLimits(v.total);
    return v.free < l.err ? 'err' : v.free < l.warn || v.daysLeft != null ? 'warn' : 'ok';
}

const pct = (v) => {
    const p = (v.free / v.total) * 100;
    return p < 1 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
};

/** "8.2 GB free of 100 GB (8%)" */
export function spaceText(v) {
    return `${formatBytes(v.free)} free of ${formatBytes(v.total)} (${pct(v)})`;
}

/** "8.2 GB free (8%)" */
export function spaceShort(v) {
    return `${formatBytes(v.free)} free (${pct(v)})`;
}

/** "about 5 days" */
export function aboutDays(days) {
    if (days < 1) return 'less than a day';
    const n = Math.round(days);
    return `about ${n} day${n === 1 ? '' : 's'}`;
}

/** ", full in about 5 days", or '' when that is not in sight. */
export function fullSoon(v) {
    return v.daysLeft == null ? '' : `, full in ${aboutDays(v.daysLeft)}`;
}

/** "9.2 GB of data files, 10 GB limit in about 5 days": a database close to the size limit of Express (sizeLimit, from engine/growth.js). */
export function sizeLimitShort(x) {
    const limit = `${formatBytes(x.limit)} limit`;
    const size = `${dbSize(x.bytes)} of data files`;
    if (x.bytes >= x.limit) return `${size}, over the ${limit}`;
    return x.days == null ? `${size}, close to the ${limit}` : `${size}, ${limit} in ${aboutDays(x.days)}`;
}

/** The same in full: what happens, and what to do. where: "Sales on sql1". */
export function sizeLimitText(x, where) {
    const express = x.secondary ? `SQL Server Express on its secondary ${x.secondary}` : 'its SQL Server Express';
    const state = x.bytes >= x.limit ? `more than the ${formatBytes(x.limit)} that ${express} allows` : `and ${express} allows ${formatBytes(x.limit)}`;
    const when = x.bytes >= x.limit ? '' : x.days == null ? ' It is close to that limit.' : ` At the rate it grows, it gets there in ${aboutDays(x.days)}.`;
    const then = x.secondary ? `Past the limit, ${x.secondary} can no longer restore its backups.` : 'At the limit, its files cannot grow, and once they are full, changes that need room fail.';
    const upgrade = x.major < 17 ? 'move it to SQL Server 2025 Express (50 GB) or another edition' : 'move it to another edition';
    return `${where} has ${dbSize(x.bytes)} of data files, ${state}. Log files do not count.${when} ${then} Remove data it no longer needs, or ${upgrade}.`;
}

/**
 * A database's size, readable at a glance: whole MB up to 1500 MB, GB with
 * one decimal up to 1200 GB, then TB with two ("812 MB", "34.5 GB", "1.27 TB").
 * Binary units, as SQL Server counts them. Empty when unknown.
 */
export function dbSize(bytes) {
    if (bytes == null || !Number.isFinite(Number(bytes))) return '';
    const mb = Number(bytes) / 1024 ** 2;
    if (mb > 0 && mb < 0.5) return '< 1 MB';
    if (mb < 1500) return `${Math.round(mb)} MB`;
    const gb = mb / 1024;
    if (gb < 1200) return `${gb.toFixed(1)} GB`;
    return `${(gb / 1024).toFixed(2)} TB`;
}

/** The limits in words, for tooltips. */
export const SPACE_RULE =
    'Amber below 10 GB or 10% free, whichever is larger, and red below 2 GB or 5% free (on a small volume: below half and a quarter free).';

/** The same for a volume with database files, which also counts as low when it fills up soon. */
export const VOLUME_RULE = `${SPACE_RULE} Also amber when it is full within 7 days at the rate it has grown lately.`;
