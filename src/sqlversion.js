// SQL Server version facts the controller depends on.
//
// Supported: SQL Server 2019 (15.x) and newer. The backup/restore mechanics
// Mostly-On uses (BACKUP ... WITH CHECKSUM/INIT/NORECOVERY, RESTORE ... WITH
// NORECOVERY/STANDBY/MOVE, msdb backupset/restorehistory, recovery forks) are
// unchanged across this range. T-SQL sent by the controller must therefore
// stay within the 2019 feature set (no IS NOT DISTINCT FROM, GREATEST/LEAST,
// DATETRUNC, etc.).
export const MIN_MAJOR = 15;

const NAMES = { 15: '2019', 16: '2022', 17: '2025' };

export function majorOf(productVersion) {
    const n = Number.parseInt(String(productVersion ?? '').split('.')[0], 10);
    return Number.isFinite(n) ? n : null;
}

/** '2022' for 16: the release year of a major version, or null. */
export function yearOf(major) {
    return NAMES[major] ?? null;
}

/** 16 for '2022': the major version of a release year, or null. */
export function majorOfYear(year) {
    const hit = Object.entries(NAMES).find(([, y]) => y === String(year));
    return hit ? Number(hit[0]) : null;
}

export function versionName(major) {
    return NAMES[major] ? `SQL Server ${NAMES[major]}` : `SQL Server ${major}.x`;
}

const EXPRESS = 4; // SERVERPROPERTY('EngineEdition')

/**
 * The most a database's data files may take together on SQL Server Express, in bytes:
 * 50 GB from 2025, 10 GB before. Log files do not count. Null for other editions, or when unknown.
 */
export function expressSizeLimit(engineEdition, major) {
    if (engineEdition !== EXPRESS || !Number.isInteger(major)) return null;
    return (major >= 17 ? 50 : 10) * 1024 ** 3;
}

export function isSupported(major) {
    return Number.isInteger(major) && major >= MIN_MAJOR;
}

/**
 * Can a backup taken on sourceMajor be restored on targetMajor?
 * Restores only go to the same or a newer version, and STANDBY (read-only
 * access) needs the same version, because reading the database on a newer
 * version would mean upgrading it, which ends the restore sequence.
 */
export function restoreCompatibility(sourceMajor, targetMajor) {
    if (!Number.isInteger(sourceMajor) || !Number.isInteger(targetMajor)) {
        return { ok: false, standby: false, reason: 'Unknown version' };
    }
    if (targetMajor < sourceMajor) {
        return { ok: false, standby: false, reason: `${versionName(targetMajor)} cannot restore backups from ${versionName(sourceMajor)}` };
    }
    if (targetMajor > sourceMajor) {
        return {
            ok: true,
            standby: false,
            reason: `${versionName(targetMajor)} can restore from ${versionName(sourceMajor)} with NORECOVERY only, and after a failover to it the database cannot be shipped back to ${versionName(sourceMajor)}`,
        };
    }
    return { ok: true, standby: true, reason: null };
}
