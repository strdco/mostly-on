// Activity: one timeline of what happened, newest first, for the Activity page
// and the database and server pages. An operation is one item, with its child
// operations and its own events inside it (a failover is one item, not a row
// plus three loose events). Events that belong to no operation, or to one that
// is gone (purged routine runs), are items of their own.
//
// show:
//   important   (default) everything but routine work (ROUTINE_OPERATION,
//               ROUTINE_EVENT). A backup that keeps failing is still told: its
//               alert's "raised" and "resolved" events are not routine.
//   everything  all of it.
//   people      the audit trail: operations a user started and events with a
//               user (sign-ins too), including a Resume or Mark resolved on an
//               operation that Mostly-On or someone else started.
//
// databaseId / serverId narrow the timeline to one database or server. An
// operation that belongs there is an item of its own when its parent does not
// (a failover of Sales inside "Fail over databases", which has no database),
// and so is an event whose operation does not belong there.
//
// Paging: items are ordered by (at, rank, id), newest first; rank is 1 for an
// operation (at = created_at) and 0 for an event (at = ts). The cursor is the
// last item's "at,rank,id", and the next page starts strictly after it, so items
// within one millisecond are never split or repeated.
import { getDb } from '../db.js';
import { OPERATION_COLUMNS, shapeOperation, childrenOf } from './operations.js';
import { EVENT_COLUMNS, shapeEvent, ofOperations } from './events.js';

export const SHOWS = ['important', 'everything', 'people'];
export const MAX_LIMIT = 500;

/**
 * Routine operations (alias o): scheduled backups whatever the outcome (a
 * failing one raises the backup alert), and scheduled job runs and test
 * restores that succeeded or are under way.
 */
export const ROUTINE_OPERATION = `(json_extract(o.params, '$.trigger')='schedule' AND (o.type='backup' OR (o.type IN ('job', 'test_restore') AND o.status IN ('queued', 'running', 'succeeded'))))`;

/**
 * Routine events (alias e; o is its operation, NULL when it is gone): clean-ups
 * and starts and stops that Mostly-On did by itself (a person changing
 * retention is not routine) and sign-ins, but no warning or error; and every
 * event of a purged operation, which was a routine run that succeeded, so its
 * events were hidden inside it before it was purged.
 */
export const ROUTINE_EVENT = `((e.level IN ('debug', 'info') AND ((e.category IN ('retention', 'controller') AND e.actor IS NULL) OR e.category='auth')) OR (e.operation_id IS NOT NULL AND o.id IS NULL))`;

const prefixed = (cols, alias) =>
    cols
        .split(',')
        .map((c) => `${alias}.${c.trim()}`)
        .join(', ');
const OP_COLS = prefixed(OPERATION_COLUMNS, 'o');
const EV_COLS = prefixed(EVENT_COLUMNS, 'e');

const CURSOR = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z),([01]),(\d+)$/;

/** Whether a "before" value is a cursor this module made. */
export const validCursor = (s) => typeof s === 'string' && CURSOR.test(s);

function parseCursor(s) {
    if (!s) return null;
    const m = CURSOR.exec(s);
    if (!m) throw new Error(`Invalid cursor: ${s}`);
    return { at: m[1], rank: Number(m[2]), id: Number(m[3]) };
}

/**
 * Whether rows of the given alias belong to the view: SQL and arguments, or
 * null for no view. nullSafe makes it a plain true/false for a column that may
 * be NULL, so NOT(...) works.
 */
function viewOf(alias, { databaseId, serverId }, { nullSafe = false } = {}) {
    const op = nullSafe ? 'IS' : '=';
    const sql = [];
    const args = [];
    if (databaseId) {
        sql.push(`${alias}.database_id ${op} ?`);
        args.push(databaseId);
    }
    if (serverId) {
        sql.push(`${alias}.server_id ${op} ?`);
        args.push(serverId);
    }
    return sql.length ? { sql: `(${sql.join(' AND ')})`, args } : null;
}

/** Operations that are items of their own: in the view, and their parent (if any) is not. */
function topOperations(show, view, cursor, limit) {
    const where = [];
    const args = [];
    const inView = viewOf('o', view);
    if (inView) {
        where.push(inView.sql);
        args.push(...inView.args);
        const parentInView = viewOf('p', view, { nullSafe: true });
        where.push(`(o.parent_id IS NULL OR p.id IS NULL OR NOT ${parentInView.sql})`);
        args.push(...parentInView.args);
    } else {
        where.push('(o.parent_id IS NULL OR p.id IS NULL)');
    }
    if (show === 'important') where.push(`NOT ${ROUTINE_OPERATION}`);
    if (show === 'people') where.push('o.created_by IS NOT NULL');
    if (cursor) {
        // After an operation: same time and a lower id, or earlier. After an event: earlier.
        if (cursor.rank === 1) {
            where.push('(o.created_at, o.id) < (?, ?)');
            args.push(cursor.at, cursor.id);
        } else {
            where.push('o.created_at < ?');
            args.push(cursor.at);
        }
    }
    return getDb()
        .prepare(
            `SELECT ${OP_COLS} FROM operations AS o LEFT JOIN operations AS p ON p.id=o.parent_id
             WHERE ${where.join(' AND ')}
             ORDER BY o.created_at DESC, o.id DESC LIMIT ?`,
        )
        .all(...args, limit)
        .map(shapeOperation)
        .map(withoutCtx);
}

/** Events that are items of their own: in the view, and not inside an operation of the view. */
function looseEvents(show, view, cursor, limit) {
    const where = [];
    const args = [];
    const inView = viewOf('e', view);
    if (inView) {
        where.push(inView.sql);
        args.push(...inView.args);
    }
    // Its operation is not shown here: none, purged, or not part of this view.
    const opInView = viewOf('o', view, { nullSafe: true });
    const loose = opInView ? `(e.operation_id IS NULL OR o.id IS NULL OR NOT ${opInView.sql})` : '(e.operation_id IS NULL OR o.id IS NULL)';
    const looseArgs = opInView ? opInView.args : [];
    if (show === 'people') {
        // Also what a person did to an operation someone else (or Mostly-On) started.
        where.push(`e.actor IS NOT NULL AND (${loose} OR o.created_by IS NOT e.actor)`);
        args.push(...looseArgs);
    } else {
        where.push(loose);
        args.push(...looseArgs);
        if (show === 'important') where.push(`NOT ${ROUTINE_EVENT}`);
    }
    if (cursor) {
        // After an operation: the same time or earlier. After an event: same time and a lower id, or earlier.
        if (cursor.rank === 1) {
            where.push('e.ts <= ?');
            args.push(cursor.at);
        } else {
            where.push('(e.ts, e.id) < (?, ?)');
            args.push(cursor.at, cursor.id);
        }
    }
    return getDb()
        .prepare(
            `SELECT ${EV_COLS} FROM events AS e LEFT JOIN operations AS o ON o.id=e.operation_id
             WHERE ${where.join(' AND ')}
             ORDER BY e.ts DESC, e.id DESC LIMIT ?`,
        )
        .all(...args, limit)
        .map(shapeEvent);
}

// The ctx of an operation is its runner's working state (plans, file ids): not for the timeline.
// Except that a person cancelled it (ops/move.js).
function withoutCtx({ ctx, ...op }) {
    return ctx.cancelled ? { ...op, cancelled: true } : op;
}

/** Newest first: by time, then operations before events, then by id. */
function newestFirst(a, b) {
    if (a.at !== b.at) return a.at < b.at ? 1 : -1;
    if (a.rank !== b.rank) return b.rank - a.rank;
    return b.id - a.id;
}

/** Fills in each operation's child operations (all levels) and the events of all of them. */
function fillIn(roots) {
    const all = [];
    let level = roots;
    while (level.length) {
        for (const op of level) Object.assign(op, { children: [], events: [] });
        all.push(...level);
        const byId = new Map(level.map((op) => [op.id, op]));
        level = childrenOf([...byId.keys()]).map(withoutCtx);
        for (const child of level) byId.get(child.parent_id).children.push(child);
    }
    const byId = new Map(all.map((op) => [op.id, op]));
    for (const e of ofOperations([...byId.keys()])) byId.get(e.operation_id).events.push(e);
}

/**
 * One page of the timeline.
 * @param {{show?:'important'|'everything'|'people', databaseId?:number|null, serverId?:number|null, before?:string|null, limit?:number}} [f]
 * @returns {{items: Array<{type:'operation', at:string, operation:object} | {type:'event', at:string, event:object}>, next: string|null}}
 */
export function list({ show = 'important', databaseId = null, serverId = null, before = null, limit = 100 } = {}) {
    if (!SHOWS.includes(show)) throw new Error(`show must be one of ${SHOWS.join(', ')}`);
    limit = Math.min(Math.max(1, Math.trunc(limit) || 100), MAX_LIMIT);
    const view = { databaseId, serverId };
    const cursor = parseCursor(before);
    // One more than a page from each: if anything is left over, there is a next page.
    const merged = [
        ...topOperations(show, view, cursor, limit + 1).map((operation) => ({ type: 'operation', at: operation.created_at, rank: 1, id: operation.id, operation })),
        ...looseEvents(show, view, cursor, limit + 1).map((event) => ({ type: 'event', at: event.ts, rank: 0, id: event.id, event })),
    ].sort(newestFirst);
    const page = merged.slice(0, limit);
    const last = page.at(-1);
    fillIn(page.filter((i) => i.type === 'operation').map((i) => i.operation));
    return {
        items: page.map(({ type, at, operation, event }) => (type === 'operation' ? { type, at, operation } : { type, at, event })),
        next: merged.length > limit ? `${last.at},${last.rank},${last.id}` : null,
    };
}
