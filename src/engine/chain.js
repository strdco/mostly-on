// Pure backup-chain logic (no I/O), shared by retention and shipping.
// All LSNs are decimal strings compared with lsn.js.
import * as L from '../lsn.js';

const DAY_MS = 86400_000;

/**
 * The newest restorable base: newest FULL on disk, plus its newest DIFF.
 * Returns { full, diff, position } where position is the LSN a restore of the
 * base leaves the database at (logs from there on are needed), or null.
 */
export function newestBase(files) {
    const fulls = files.filter((f) => f.type === 'FULL' && f.file_status === 'present' && f.last_lsn);
    if (!fulls.length) return null;
    const full = fulls.reduce((a, b) => (newer(b, a) ? b : a));
    const diffs = files.filter(
        (f) => f.type === 'DIFF' && f.file_status === 'present' && f.differential_base_guid && f.differential_base_guid === full.backup_set_uuid,
    );
    const diff = diffs.length ? diffs.reduce((a, b) => (L.gt(b.last_lsn, a.last_lsn) ? b : a)) : null;
    return { full, diff, position: diff ? diff.last_lsn : full.last_lsn };
}

function newer(a, b) {
    if (a.backup_finish !== b.backup_finish) return a.backup_finish > b.backup_finish;
    return a.id > b.id;
}

const covers = (f, lsn) => L.lte(f.first_lsn, lsn) && L.lt(lsn, f.last_lsn);

// --- recovery forks --------------------------------------------------------------
//
// Every RESTORE ... WITH RECOVERY starts a new recovery fork at a fork point
// (the LSN the database was recovered at). The active lineage is the list of
// forks from the root to the current primary's fork, each with the LSN where
// it branched off its parent: [{fork_guid, fork_point_lsn}], root first.
//
// A backup is on the lineage when its last fork is on it and, if that fork is
// an ancestor, the backup ends at or before the point where the lineage
// branched away (anything later on that fork was abandoned, e.g. logs the old
// primary wrote after the last log that reached the new primary).

/** Is a backup file on the active lineage? (true when no lineage is known) */
export function onLineage(file, lineage) {
    if (!lineage?.length || !file.recovery_fork_guid) return true;
    const idx = lineage.findIndex((f) => f.fork_guid === file.recovery_fork_guid);
    if (idx < 0) return false;
    if (file.first_recovery_fork_guid && file.first_recovery_fork_guid !== file.recovery_fork_guid) {
        // A log that crosses a fork: it must cross exactly at the lineage's fork point.
        if (idx === 0 || lineage[idx - 1].fork_guid !== file.first_recovery_fork_guid) return false;
    }
    if (idx < lineage.length - 1) {
        const branch = lineage[idx + 1].fork_point_lsn;
        if (branch && file.last_lsn && L.gt(file.last_lsn, branch)) return false;
    }
    return true;
}

/**
 * Can a copy at (position, forkGuid) still follow the active lineage?
 * Returns null if it can, otherwise the reason it needs a reseed.
 */
export function lineageProblem({ position, forkGuid, lineage }) {
    if (!lineage?.length || !forkGuid || !position) return null;
    const idx = lineage.findIndex((f) => f.fork_guid === forkGuid);
    if (idx < 0) return `it is on recovery fork ${forkGuid}, which is not on the current primary's recovery path`;
    if (idx < lineage.length - 1) {
        const branch = lineage[idx + 1].fork_point_lsn;
        if (branch && L.gt(position, branch)) {
            return `it already holds changes the current primary never had: it kept going past the point where the current primary took over (LSN ${branch})`;
        }
    }
    return null;
}

/**
 * Picks the next log backup a secondary at `position` must restore.
 *
 *   { status: 'restore', file }      the log whose range covers the position
 *   { status: 'caught_up' }          no log covers it and no later log exists
 *   { status: 'broken', reason }     a later log exists but the one in between
 *                                    is not in the catalog, or the file needed
 *                                    is missing/deleted: never guess
 *
 * Only logs on the active lineage are considered.
 *
 * @param {{files:object[], position:string, forkGuid?:string|null, lineage?:object[]|null}} p
 *   files: catalog rows of the database (any file_status)
 */
export function nextLog({ files, position, forkGuid = null, lineage = null }) {
    const logs = files.filter((f) => f.type === 'LOG' && f.first_lsn && f.last_lsn && onLineage(f, lineage));
    let candidates = logs.filter((f) => covers(f, position));
    if (candidates.length > 1 && forkGuid) {
        const sameFork = candidates.filter((f) => f.first_recovery_fork_guid === forkGuid);
        if (sameFork.length) candidates = sameFork;
    }
    if (candidates.length > 1) {
        const usable = candidates.filter((f) => f.file_status === 'present');
        if (usable.length === 1) candidates = usable;
    }
    if (candidates.length > 1) {
        return { status: 'broken', reason: `${candidates.length} different log backups could each be the next one to restore (${candidates.map((f) => f.rel_path).join(', ')}), so Mostly-On does not guess (LSN ${position})` };
    }
    if (candidates.length === 1) {
        const file = candidates[0];
        if (file.file_status !== 'present') {
            return { status: 'broken', file, reason: `The next log backup ${file.rel_path} is ${file.file_status === 'deleted' ? 'deleted' : 'missing from disk'}` };
        }
        return { status: 'restore', file };
    }
    const later = logs.filter((f) => L.gt(f.last_lsn, position));
    if (!later.length) return { status: 'caught_up' };
    const next = later.reduce((a, b) => (L.lt(b.first_lsn, a.first_lsn) ? b : a));
    return {
        status: 'broken',
        reason: `A log backup is missing: the next one Mostly-On knows about (${next.rel_path}) starts later than where this copy stopped. Was a log backup taken by another tool? (stopped at LSN ${position}, next starts at LSN ${next.first_lsn})`,
    };
}

/**
 * Shipping lag of a secondary at `position`.
 *   files:        LOG backups with last_lsn > position (not yet restored)
 *   lastRestored: the catalog file ending at the position (LOG preferred),
 *                 i.e. the last backup the secondary has applied
 *   next:         the first of those not restored yet (null if none)
 *   seconds:      now minus that file's backup_finish
 */
export function lag({ files, position, now = new Date(), lineage = null }) {
    if (!position) return { files: null, seconds: null, lastRestored: null, next: null };
    const logs = files.filter((f) => f.type === 'LOG' && f.last_lsn && f.file_status !== 'deleted' && onLineage(f, lineage));
    const pending = logs.filter((f) => L.gt(f.last_lsn, position) && L.lt(f.first_lsn, f.last_lsn));
    const rank = { LOG: 3, DIFF: 2, FULL: 1 };
    const atPos = files
        .filter((f) => rank[f.type] && f.last_lsn && L.eq(f.last_lsn, position))
        .sort((a, b) => rank[b.type] - rank[a.type] || (b.backup_finish || '').localeCompare(a.backup_finish || ''));
    const lastRestored = atPos[0] || null;
    const next = pending.reduce((a, b) => (a && L.lt(a.first_lsn, b.first_lsn) ? a : b), null);
    const finish = lastRestored?.backup_finish ? new Date(lastRestored.backup_finish).getTime() : null;
    return {
        files: pending.length,
        seconds: finish === null ? null : Math.max(0, Math.round((now.getTime() - finish) / 1000)),
        lastRestored: lastRestored ? { id: lastRestored.id, type: lastRestored.type, backup_finish: lastRestored.backup_finish } : null,
        next: next ? { id: next.id, backup_finish: next.backup_finish, created_at: next.created_at } : null,
    };
}

/**
 * Walks the chain from `position` as far as the catalog allows.
 * Returns { position, lastFile, files, gap } where position is where a copy
 * would end up after restoring every reachable log, lastFile the last of
 * them (null if none) and gap the reason it stops early (null if it reaches
 * the newest log).
 */
export function reachable({ files, position, forkGuid = null, lineage = null }) {
    const logs = files.filter((f) => f.type === 'LOG' && f.first_lsn && f.last_lsn && onLineage(f, lineage));
    let pos = position;
    let fork = forkGuid;
    const walked = [];
    const result = (gap) => ({ position: pos, lastFile: walked.at(-1) ?? null, files: walked.length, logs: walked, gap });
    for (let i = 0; i < 100_000; i++) {
        const next = nextLog({ files: logs, position: pos, forkGuid: fork, lineage });
        if (next.status === 'caught_up') return result(null);
        if (next.status === 'broken') return result(next.reason);
        walked.push(next.file);
        pos = next.file.last_lsn;
        fork = next.file.recovery_fork_guid || fork;
    }
    return result('Too many log backups to check');
}

/**
 * Logs between a base position and the newest log, checked for gaps.
 * Returns null if the chain from `position` to the newest log is complete,
 * otherwise a description of the gap.
 */
export function chainGap(files, position, lineage = null) {
    return reachable({ files, position, lineage }).gap;
}

/** newestBase() restricted to backups on the active lineage. */
export function newestBaseOnLineage(files, lineage) {
    return newestBase(files.filter((f) => onLineage(f, lineage)));
}

/**
 * What a test restore restores: the newest FULL on the active lineage, its
 * newest DIFF, then every log backup after it up to the newest one.
 * Returns { full, diff, logs } or { problem } (no FULL yet, or a gap in the logs).
 */
export function latestChain({ files, lineage = null }) {
    const base = newestBaseOnLineage(files, lineage);
    if (!base) return { problem: 'There is no FULL backup on the backup share yet.' };
    const r = reachable({ files, position: base.position, lineage });
    if (r.gap) return { problem: `Some log backups after ${(base.diff ?? base.full).rel_path} cannot be restored: ${r.gap}` };
    return { full: base.full, diff: base.diff, logs: r.logs };
}

/** Protects the newest restorable chain and what secondaries still need; returns why nothing may go, if so. */
function protectChains(present, secondaries, lineage, protect) {
    const active = secondaries.filter((s) => s.role === 'secondary' && s.chain_state !== 'needs_reseed');
    const unknown = active.find((s) => !s.position_lsn && s.chain_state !== 'seeding');
    if (unknown) return `secondary on server ${unknown.server_id} has no known restore position`;

    const base = newestBaseOnLineage(present, lineage);
    if (!base) return 'no FULL backup on disk';
    protect(base.full, 'newest FULL');
    if (base.diff) protect(base.diff, 'newest DIFF of the newest FULL');
    for (const f of present) {
        if (f.type === 'LOG' && L.gt(f.last_lsn, base.position)) protect(f, 'needed to restore the newest chain');
    }

    for (const s of active) {
        if (!s.position_lsn) continue;
        for (const f of present) {
            if (f.type === 'LOG' && L.gt(f.last_lsn, s.position_lsn)) protect(f, `not yet restored on server ${s.server_id}`);
        }
    }
    return null;
}

/**
 * Decides which files retention may delete.
 *
 * Protected (never deleted):
 *  - the newest FULL, its newest DIFF and every LOG after that base (the
 *    newest restorable chain);
 *  - every LOG a secondary has not restored yet (last_lsn > its position);
 *  - DIVERGED safety backups;
 *  - pinned backups, until a person unpins them;
 *  - anything in `extraProtected` (files in use by running operations).
 * If a secondary that is shipping (or broken) has no known position, or no
 * FULL exists, nothing is deleted at all. Secondaries that need a reseed do
 * not protect anything; a seeding secondary protects from its position once
 * it has one (its base files are protected through `extraProtected`).
 * dropped: the database was dropped on its server (engine/auto-manage.js), so
 * there is no newest chain to keep and no secondary: every file goes once it
 * is past its retention (in-use files, pinned and DIVERGED safety backups stay).
 *
 * @param {{files:object[], secondaries:{server_id:number, role:string, chain_state?:string, position_lsn:string|null}[],
 *          retentionDays:{FULL:number, DIFF:number, LOG:number}, now:Date, extraProtected?:Set<number>}} p
 * @returns {{deletable:object[], protectedIds:Map<number,string>, blocked:string|null}}
 */
export function retentionPlan({ files, secondaries, retentionDays, now, extraProtected = new Set(), lineage = null, dropped = false }) {
    const present = files.filter((f) => f.file_status === 'present');
    const protectedIds = new Map();
    const protect = (f, why) => {
        if (!protectedIds.has(f.id)) protectedIds.set(f.id, why);
    };
    if (!dropped) {
        const blocked = protectChains(present, secondaries, lineage, protect);
        if (blocked) return { deletable: [], protectedIds, blocked };
    }

    for (const f of present) {
        if (f.pinned_at) protect(f, 'pinned');
        if (f.type === 'DIVERGED') protect(f, 'safety backup of a diverged replica');
        if (extraProtected.has(f.id)) protect(f, 'in use by a running operation');
    }

    const deletable = present.filter((f) => {
        if (protectedIds.has(f.id)) return false;
        const days = retentionDays[f.type];
        if (days === undefined || days === null) return false;
        const finished = new Date(f.backup_finish || f.created_at).getTime();
        return now.getTime() - finished > days * DAY_MS;
    });
    return { deletable, protectedIds, blocked: null };
}

// --- point-in-time restore ---------------------------------------------------------
//
// msdb records backup times to the whole second (truncated), so:
//  - a FULL or DIFF can be the base for a point in time only if it finished at least
//    a second before it (RESTORE ... STOPAT refuses a point in time inside the base);
//  - a log backup surely holds every change up to its recorded start time.

const SECOND_MS = 1000;
const ms = (iso) => new Date(iso).getTime();
const baseReady = (f, t) => !!f.backup_finish && ms(f.backup_finish) + SECOND_MS <= t;

/**
 * The points in time a database can be restored to from the backups on disk on the
 * active lineage: every one from `from` to `to` (ISO strings, UTC).
 *   from  a second after the oldest FULL or DIFF from which every log backup
 *         up to the newest one is there
 *   to    the start of the newest log backup (null if there is none after the
 *         base yet: then only a fresh log backup makes a point in time restorable)
 * Returns { from, to, newestLog } or { problem } when nothing can be restored.
 */
export function restorableRange({ files, lineage = null }) {
    const present = files.filter((f) => f.file_status === 'present' && f.last_lsn && onLineage(f, lineage));
    const fulls = present.filter((f) => f.type === 'FULL');
    if (!fulls.length) return { from: null, to: null, newestLog: null, problem: 'There is no FULL backup on the backup share.' };
    const bases = [
        ...fulls.map((f) => ({ file: f, position: f.last_lsn })),
        ...present.filter((f) => f.type === 'DIFF' && fulls.some((b) => b.backup_set_uuid === f.differential_base_guid)).map((f) => ({ file: f, position: f.last_lsn })),
    ].sort((a, b) => ms(a.file.backup_finish) - ms(b.file.backup_finish));
    let gap = null;
    for (const base of bases) {
        const r = reachable({ files, position: base.position, lineage });
        if (r.gap) {
            gap = r.gap;
            continue;
        }
        const from = ms(base.file.backup_finish) + SECOND_MS;
        const start = r.lastFile?.backup_start ? ms(r.lastFile.backup_start) : null;
        return {
            from: new Date(from).toISOString(),
            to: start !== null && start >= from ? new Date(start).toISOString() : null,
            newestLog: r.lastFile,
            problem: null,
        };
    }
    return { from: null, to: null, newestLog: null, problem: `No FULL or DIFF backup has every log backup after it: ${gap}` };
}

/**
 * What to restore for the point in time `at` (ISO, UTC):
 *   full, diff  the newest FULL finished before the point in time, and its newest DIFF
 *               finished before it (or null)
 *   logs        every log from there, in order, up to the first one that surely
 *               holds the point in time (restore each WITH STOPAT; stop as soon as the
 *               database stops inside a log, see stopReached())
 * Returns { full, diff, logs, stopAt, problem } where problem explains why the
 * point in time cannot be restored (null if it can).
 */
export function pointInTimePlan({ files, lineage = null, at }) {
    const t = ms(at);
    if (!Number.isFinite(t)) return { problem: 'That is not a valid point in time.' };
    const present = files.filter((f) => f.file_status === 'present' && f.last_lsn && onLineage(f, lineage));
    const fulls = present.filter((f) => f.type === 'FULL' && baseReady(f, t));
    if (!fulls.length) return { full: null, diff: null, logs: [], stopAt: at, problem: `There is no FULL backup from before ${at} on the backup share.` };
    const full = fulls.reduce((a, b) => (newer(b, a) ? b : a));
    const diffs = present.filter((f) => f.type === 'DIFF' && f.differential_base_guid === full.backup_set_uuid && baseReady(f, t));
    const diff = diffs.length ? diffs.reduce((a, b) => (L.gt(b.last_lsn, a.last_lsn) ? b : a)) : null;

    const logs = [];
    let position = diff ? diff.last_lsn : full.last_lsn;
    let fork = null;
    for (;;) {
        const next = nextLog({ files, position, forkGuid: fork, lineage });
        if (next.status === 'broken') return { full, diff, logs, stopAt: at, problem: next.reason };
        if (next.status === 'caught_up') break;
        logs.push(next.file);
        if (ms(next.file.backup_start) > t) return { full, diff, logs, stopAt: at, problem: null };
        if (logs.length >= 100_000) break;
        position = next.file.last_lsn;
        fork = next.file.recovery_fork_guid || fork;
    }
    return { full, diff, logs, stopAt: at, problem: `The log backups do not reach ${at} yet; a new log backup is needed first.` };
}

/**
 * After RESTORE LOG ... WITH STOPAT, NORECOVERY: did the database stop at the
 * point in time inside this log (true), or did the whole log come before it (false:
 * restore the next one)? A stopped database's position is inside the log.
 */
export function stopReached(position, file) {
    return !!position && L.lt(position, file.last_lsn);
}

/**
 * STOPAT is read in the local time of the server that wrote the log (commit
 * times in the log are local). Returns a Date whose UTC fields are that local
 * wall-clock time, for a datetime2 parameter sent with useUTC.
 */
export function stopAtLocal(atIso, offsetMinutes) {
    return new Date(ms(atIso) + (offsetMinutes || 0) * 60_000);
}
