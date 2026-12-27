// When a database or a volume runs out of room at the rate it grows:
//  - a database whose data files reach the size limit of SQL Server Express
//    within 14 days, on its own server or on a secondary that is Express;
//  - a volume with database files that is full within 7 days.
// The health check calls annotate(), which notes both on its result, for the
// alerts (notify/alerts.js) and the dashboard alike:
//   database.sizeLimit  { limit, bytes, days, major, secondary }
//   volume.daysLeft     days until it is full
// Neither is there when nothing is wrong.
//
// The rate is taken over a period twice as long as the forecast, split in two:
// it is that of the slower half. So something that happens once (a big restore,
// a data load, a file made bigger by hand) is not taken for growth.
import * as samples from '../store/repos/size-samples.js';
import * as testRestores from '../store/repos/test-restores.js';
import * as databases from '../store/repos/databases.js';
import { SYSTEM_DATABASE_IDS } from './backup-rules.js';
import { expressSizeLimit, majorOf } from '../sqlversion.js';

const DAY = 86_400_000;
/** How many days ahead each kind is looked at. */
export const HORIZON_DAYS = { database: 14, volume: 7 };
const SAMPLE_MS = { database: DAY, volume: DAY / 4 };
// A full database cannot grow, so there is no rate to go by just when it matters: this close to the limit always counts.
const NEARLY_FULL = 0.95;
// Once reported, a forecast has to move this much further away to be withdrawn, so it does not come and go.
const EASED = 1.5;

const key = (name) => name.toLowerCase(); // SQL Server names ignore case by default
const lookBackMs = (kind) => 2 * HORIZON_DAYS[kind] * DAY;

/** serverId -> { database, volume }: Map of name -> bytes per day. */
const rates = new Map();

export function forget(serverId) {
    rates.delete(serverId);
}

/**
 * Bytes per day, from points [{ at (ms), bytes }], oldest first; 0 when it does not grow steadily,
 * null while the history is too short (less than half of horizonDays) or has nothing in the middle.
 */
export function growthRate(points, horizonDays) {
    if (points.length < 3) return null;
    const last = points.at(-1);
    const pts = points.filter((p) => p.at >= last.at - 2 * horizonDays * DAY);
    const first = pts[0];
    if (last.at - first.at < (horizonDays / 2) * DAY || pts.length < 3) return null;
    const half = (first.at + last.at) / 2;
    const mid = pts.slice(1, -1).reduce((a, b) => (Math.abs(b.at - half) < Math.abs(a.at - half) ? b : a));
    const perDay = (a, b) => ((b.bytes - a.bytes) / (b.at - a.at)) * DAY;
    return Math.max(0, Math.min(perDay(first, mid), perDay(mid, last)));
}

/** Days until `room` bytes are used up, if that is within the kind's forecast; else null. */
function daysIfSoon(kind, room, rate, wasSoon) {
    if (!rate) return null;
    const days = Math.max(0, room / rate);
    return days <= HORIZON_DAYS[kind] * (wasSoon ? EASED : 1) ? days : null;
}

/** Records the current sizes if it is time to, and works out how fast each of them grows. */
function track(serverId, kind, entries, now) {
    const last = samples.lastAt(serverId, kind);
    if (entries.length && (!last || now - Date.parse(last) >= SAMPLE_MS[kind])) samples.add(serverId, kind, new Date(now).toISOString(), entries);
    const byName = new Map();
    for (const s of samples.since(serverId, kind, new Date(now - lookBackMs(kind)).toISOString())) {
        if (!byName.has(key(s.name))) byName.set(key(s.name), []);
        byName.get(key(s.name)).push({ at: Date.parse(s.at), bytes: s.bytes });
    }
    const out = new Map();
    for (const e of entries) {
        const points = (byName.get(key(e.name)) ?? []).filter((p) => p.at < now);
        out.set(key(e.name), growthRate([...points, { at: now, bytes: e.bytes }], HORIZON_DAYS[kind]));
    }
    return out;
}

/**
 * Notes on a health check's result which databases and volumes are about to run out of room.
 * prev: the result before it. fresh: its volumes were read just now (every 15 minutes; the rates
 * are worked out then), not carried over from prev.
 */
export function annotate(server, result, prev, { fresh, now = Date.now() }) {
    const { info } = result;
    // A test restore's copy comes and goes.
    const copies = new Set([...testRestores.activeCopies(server.id)].map(key));
    const dbs = result.databases.filter((d) => d.dataBytes != null && !SYSTEM_DATABASE_IDS.includes(d.databaseId) && !copies.has(key(d.name)));
    if (fresh || !rates.has(server.id)) {
        rates.set(server.id, {
            database: track(server.id, 'database', dbs.map((d) => ({ name: d.name, bytes: d.dataBytes })), now),
            volume: track(server.id, 'volume', (result.volumes ?? []).map((v) => ({ name: v.mount, bytes: v.total - v.free })), now),
        });
    }
    const rate = rates.get(server.id);

    const own = expressSizeLimit(info.engineEdition, info.majorVersion);
    const express = new Map(); // database -> its Express secondary with the lowest limit
    for (const r of databases.secondariesOfPrimariesOn(server.id)) {
        const limit = expressSizeLimit(r.engine_edition, majorOf(r.product_version));
        const k = key(r.database_name);
        if (limit && !(express.get(k)?.limit <= limit)) express.set(k, { limit, major: majorOf(r.product_version), secondary: r.server_name });
    }
    const before = new Set((prev?.databases ?? []).filter((d) => d.sizeLimit?.days != null).map((d) => key(d.name)));
    for (const d of dbs) {
        if (d.state !== 'ONLINE' || d.isInStandby) continue; // a secondary: its primary's size counts
        const sec = express.get(key(d.name));
        const at = own && !(sec?.limit < own) ? { limit: own, major: info.majorVersion, secondary: null } : sec;
        if (!at) continue;
        const days = daysIfSoon('database', at.limit - d.dataBytes, rate.database.get(key(d.name)), before.has(key(d.name)));
        if (days != null || d.dataBytes >= at.limit * NEARLY_FULL) d.sizeLimit = { ...at, bytes: d.dataBytes, days };
    }

    if (!fresh || !result.volumes) return;
    const low = new Set((prev?.volumes ?? []).filter((v) => v.daysLeft != null).map((v) => v.mount));
    for (const v of result.volumes) {
        const days = daysIfSoon('volume', v.free, rate.volume.get(key(v.mount)), low.has(v.mount));
        if (days != null) v.daysLeft = days;
    }
}

/** Deletes recorded sizes the forecasts no longer look at. */
export function prune(now = Date.now()) {
    return Object.keys(HORIZON_DAYS).reduce((n, kind) => n + samples.prune(kind, new Date(now - lookBackMs(kind) - DAY).toISOString()), 0);
}
