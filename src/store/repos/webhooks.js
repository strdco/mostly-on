// Webhooks called when a SQL Server or the backup share is unreachable
// (notify/webhooks.js). One per server, and one for the share (server_id NULL).
// Header values often hold a token: they are stored encrypted and, like a
// server's password, never sent back to the dashboard.
import { getDb, nowIso } from '../db.js';
import { encrypt, decrypt } from '../../crypto.js';

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
export const DEFAULT_WAIT_SECONDS = 120;
export const MAX_WAIT_SECONDS = 86_400;
const MAX_URL = 2000;
const MAX_HEADERS = 50;
const MAX_HEADER_VALUE = 8192;
const MAX_BODY = 64 * 1024;
// RFC 7230 token.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Set by the HTTP client itself; a value of one's own would break the request.
const RESERVED = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer']);

const COLS = 'id, server_id, enabled, method, url, header_names, body, wait_seconds, fired_at, last_called_at, last_result, last_ok, created_at, updated_at';

function toPublic(r) {
    if (!r) return null;
    return { ...r, enabled: !!r.enabled, header_names: JSON.parse(r.header_names || '[]'), last_ok: r.last_ok === null ? null : !!r.last_ok };
}

const where = (serverId) => (serverId == null ? ['server_id IS NULL', []] : ['server_id=?', [serverId]]);

/** The webhook of a server, or of the share (serverId null), or null. */
export function getFor(serverId) {
    const [w, args] = where(serverId);
    return toPublic(getDb().prepare(`SELECT ${COLS} FROM webhooks WHERE ${w}`).get(...args));
}

export function all() {
    return getDb().prepare(`SELECT ${COLS} FROM webhooks ORDER BY id`).all().map(toPublic);
}

/** The webhook with its header values: only for calling it. */
export function getWithSecret(id, key) {
    const r = getDb().prepare(`SELECT ${COLS}, headers_enc FROM webhooks WHERE id=?`).get(id);
    if (!r) return null;
    const { headers_enc: enc, ...rest } = r;
    return { ...toPublic(rest), headers: enc ? JSON.parse(decrypt(enc, key)) : [] };
}

function bad(message) {
    const e = new Error(message);
    e.status = 400;
    throw e;
}

/** "Name: value" lines (blank lines ignored) as [[name, value], ...]; throws on a line that is not a header. */
export function parseHeaders(text) {
    const out = [];
    for (const [i, raw] of String(text).split(/\r?\n/).entries()) {
        const line = raw.trim();
        if (!line) continue;
        const colon = line.indexOf(':');
        const name = colon > 0 ? line.slice(0, colon).trim() : '';
        const value = colon > 0 ? line.slice(colon + 1).trim() : '';
        if (!HEADER_NAME.test(name)) bad(`Header line ${i + 1} is not "Name: value"`);
        if (RESERVED.has(name.toLowerCase())) bad(`The ${name} header is set by Mostly-On itself; leave it out`);
        if (value.length > MAX_HEADER_VALUE || /[\0\r\n]/.test(value)) bad(`The value of the ${name} header is too long or has invalid characters`);
        out.push([name, value]);
    }
    if (out.length > MAX_HEADERS) bad(`At most ${MAX_HEADERS} headers`);
    return out;
}

/**
 * Validates user input. saved: the stored webhook when editing. Returns
 * { enabled, method, url, headers, body, wait_seconds }, where headers is an
 * array to store, undefined to keep the stored ones, or [] to remove them.
 * Empty headers keep the stored ones, but not with a new URL: a stored token is
 * only ever sent to the URL it was entered for (as a server's password is only
 * sent with the connection settings it was saved with).
 */
export function validate(input, { saved = null } = {}) {
    const out = {};
    out.enabled = input.enabled === undefined ? (saved?.enabled ?? true) : !!input.enabled;

    const method = String(input.method ?? '').toUpperCase();
    if (!METHODS.includes(method)) bad(`method must be one of ${METHODS.join(', ')}`);
    out.method = method;

    const url = String(input.url ?? '').trim();
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        bad('Enter the full URL, starting with https:// or http://');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) bad('The URL must start with https:// or http://');
    if (url.length > MAX_URL) bad(`The URL must be at most ${MAX_URL} characters`);
    out.url = url;

    const headerText = typeof input.headers === 'string' ? input.headers : '';
    if (input.clear_headers === true || input.clear_headers === 'true') out.headers = [];
    else if (headerText.trim()) out.headers = parseHeaders(headerText);
    else if (!saved) out.headers = [];
    else if (saved.header_names.length && saved.url !== url) {
        bad(`Enter the headers again: you changed the URL, and Mostly-On only sends the stored headers (${saved.header_names.join(', ')}) to the URL they were entered for.`);
    }

    const body = typeof input.body === 'string' ? input.body : '';
    if (body.length > MAX_BODY) bad('The body must be at most 64 KB');
    if (body.trim() && method === 'GET') bad('A GET request cannot have a body: choose POST, or leave the body empty');
    out.body = body.trim() ? body : null;

    const rawWait = input.wait_seconds;
    const wait = rawWait === undefined || rawWait === null || rawWait === '' ? DEFAULT_WAIT_SECONDS : Number(rawWait);
    if (!Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) bad(`The wait must be a whole number of seconds from 0 to ${MAX_WAIT_SECONDS}`);
    out.wait_seconds = wait;
    return out;
}

/** Creates or replaces the webhook of a server, or of the share (serverId null). Keeps whether it has fired. */
export function save(serverId, v, key) {
    const saved = getFor(serverId);
    const now = nowIso();
    const args = {
        server_id: serverId ?? null,
        enabled: v.enabled ? 1 : 0,
        method: v.method,
        url: v.url,
        body: v.body,
        wait_seconds: v.wait_seconds,
        now,
    };
    const headerCols = v.headers === undefined ? '' : ', headers_enc=@headers_enc, header_names=@header_names';
    if (v.headers !== undefined) {
        args.headers_enc = v.headers.length ? encrypt(JSON.stringify(v.headers), key) : null;
        args.header_names = JSON.stringify(v.headers.map(([n]) => n));
    }
    if (saved) {
        const { server_id: _, ...cols } = args;
        getDb()
            .prepare(`UPDATE webhooks SET enabled=@enabled, method=@method, url=@url, body=@body, wait_seconds=@wait_seconds, updated_at=@now${headerCols} WHERE id=@id`)
            .run({ ...cols, id: saved.id });
    } else {
        getDb()
            .prepare(
                `INSERT INTO webhooks (server_id, enabled, method, url, headers_enc, header_names, body, wait_seconds, created_at, updated_at)
                 VALUES (@server_id, @enabled, @method, @url, @headers_enc, @header_names, @body, @wait_seconds, @now, @now)`,
            )
            .run({ headers_enc: null, header_names: '[]', ...args });
    }
    return getFor(serverId);
}

/** Removes the webhook of a server, or of the share (serverId null). Whether there was one. */
export function remove(serverId) {
    const [w, args] = where(serverId);
    return getDb().prepare(`DELETE FROM webhooks WHERE ${w}`).run(...args).changes > 0;
}

/** Records a call made because the resource was down: it does not fire again until the resource is up. */
export function recordFired(id, { at, ok, result }) {
    getDb()
        .prepare('UPDATE webhooks SET fired_at=@at, last_called_at=@at, last_ok=@ok, last_result=@result WHERE id=@id')
        .run({ id, at, ok: ok ? 1 : 0, result: String(result).slice(0, 1000) });
}

/** The resource is up again: the next outage calls it again. */
export function rearm(id) {
    getDb().prepare('UPDATE webhooks SET fired_at=NULL WHERE id=?').run(id);
}
