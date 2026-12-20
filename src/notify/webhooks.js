// Webhooks: a URL called once when a SQL Server, or the backup share, has been
// unreachable for the webhook's wait time, and not again until it has been seen
// up. People use them to start an automation or to tell a system of their own.
//
// Per webhook:
//   armed (fired_at NULL), resource down   -> remember since when (in memory)
//   down for wait_seconds                  -> one call, fired_at set (successful
//                                             or not: one attempt per outage)
//   fired, resource down or unknown        -> nothing
//   resource up                            -> forget the outage; if it had fired,
//                                             armed again (fired_at NULL)
//   resource unknown                       -> nothing (no health yet; for the
//                                             share, no server could check)
//   server disabled or removed, or webhook
//   switched off                           -> nothing, and the outage is forgotten
// fired_at is in the catalog, so a restart during an outage does not call it
// again; the wait starts over after a restart.
import * as webhooksRepo from '../store/repos/webhooks.js';
import * as serversRepo from '../store/repos/servers.js';
import * as events from '../store/repos/events.js';
import * as health from '../engine/health.js';
import { shareDown } from '../engine/share-status.js';
import { engineConfig } from '../engine/context.js';
import { publish, subscribe } from '../bus.js';
import { version } from '../version.js';
import { log } from '../log.js';
import { formatDuration } from './alert-state.js';

const TICK_MS = 5000;
const CALL_TIMEOUT_MS = 15_000;
const RESULT_TEXT = 300;

let memo = new Map(); // webhook id -> epoch ms since when its resource has been down
let timer = null;
let running = false;
let again = false;
let unsubscribe = null;

/**
 * One webhook, one look at its resource. down: true, false or null (unknown).
 * Updates memo; returns { fire, rearm, since }.
 */
export function step(hook, memoMap, { down, now }) {
    if (down === false) {
        memoMap.delete(hook.id);
        return { fire: false, rearm: !!hook.fired_at, since: null };
    }
    if (down === null) return { fire: false, rearm: false, since: memoMap.get(hook.id) ?? null };
    const since = memoMap.get(hook.id) ?? now;
    memoMap.set(hook.id, since);
    return { fire: !hook.fired_at && now - since >= hook.wait_seconds * 1000, rearm: false, since };
}

/** "sql1" or "the backup share". */
function whatOf(hook) {
    if (hook.server_id == null) return 'the backup share';
    return serversRepo.get(hook.server_id)?.name ?? `server #${hook.server_id}`;
}
// At the start of a sentence: "The backup share"; a server's name stays as it is.
const capital = (s) => (s.startsWith('the ') ? `T${s.slice(1)}` : s);

/** Method and the URL's origin, for Activity: the path or query may hold a token. */
function target(hook) {
    let origin = '';
    try {
        origin = new URL(hook.url).origin;
    } catch {
        /* validated on save */
    }
    return `${hook.method} ${origin}`;
}

/**
 * Its resource right now: { down: true | false | null, paused, reason }.
 * paused: the webhook should not run (server disabled or removed).
 */
function resourceOf(hook, share) {
    if (hook.server_id == null) return { ...share, paused: false };
    const s = serversRepo.get(hook.server_id);
    if (!s || s.removed_at || !s.enabled) return { down: null, paused: true, reason: null };
    const h = health.getHealth(s.id);
    if (!h) return { down: null, paused: false, reason: null };
    return h.ok ? { down: false, paused: false, reason: null } : { down: true, paused: false, reason: h.error };
}

/**
 * Makes the request once. hook: with its headers (getWithSecret). Resolves
 * with { ok, result }: ok for a 2xx answer; result "HTTP 204", or the status
 * and the start of the answer, or why there was none. Never throws.
 */
export async function call(hook, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
    const headers = new Headers();
    for (const [name, value] of hook.headers ?? []) headers.append(name, value);
    if (!headers.has('user-agent')) headers.set('User-Agent', `Mostly-On/${version}`);
    if (hook.body && !headers.has('content-type')) headers.set('Content-Type', looksLikeJson(hook.body) ? 'application/json' : 'text/plain; charset=utf-8');
    let res;
    try {
        res = await fetch(hook.url, { method: hook.method, headers, body: hook.body ?? undefined, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        if (err.name === 'TimeoutError') return { ok: false, result: `no answer within ${Math.round(timeoutMs / 1000)} s` };
        return { ok: false, result: `could not connect: ${err.cause?.message || err.message}` };
    }
    if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: true, result: `HTTP ${res.status}` };
    }
    let text = '';
    try {
        text = (await res.text()).replace(/\s+/g, ' ').trim();
    } catch {
        /* no body */
    }
    if (text.length > RESULT_TEXT) text = `${text.slice(0, RESULT_TEXT - 1)}…`;
    return { ok: false, result: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${text ? `: ${text}` : ''}` };
}

function looksLikeJson(s) {
    const t = s.trim();
    if (!/^[[{]/.test(t)) return false;
    try {
        JSON.parse(t);
        return true;
    } catch {
        return false;
    }
}

async function fire(hook, { since, now, reason }) {
    const what = whatOf(hook);
    const secret = webhooksRepo.getWithSecret(hook.id, engineConfig().secretKeyBytes);
    if (!secret) return; // removed meanwhile
    const r = await call(secret);
    webhooksRepo.recordFired(hook.id, { at: new Date().toISOString(), ok: r.ok, result: r.result });
    const lasted = formatDuration((now - since) / 1000);
    const refs = { serverId: hook.server_id ?? null, data: { webhookId: hook.id, ok: r.ok, result: r.result } };
    if (r.ok) {
        events.add('info', 'webhook', `Called the webhook for ${what} (${target(hook)}): ${r.result}. ${capital(what)} had been unreachable for ${lasted}${reason ? ` (${reason})` : ''}.`, refs);
    } else {
        events.add('error', 'webhook', `The webhook for ${what} failed (${target(hook)}): ${r.result}. It is not called again until ${what} has been reachable again.`, refs);
    }
}

/** One look at every webhook. Exported for tests. */
export async function tick(now = Date.now()) {
    const hooks = webhooksRepo.all();
    const ids = new Set(hooks.map((x) => x.id));
    for (const id of memo.keys()) if (!ids.has(id)) memo.delete(id);
    const share = hooks.some((x) => x.server_id == null) ? shareDown() : null;
    const fires = [];
    let changed = false;
    for (const hook of hooks) {
        const res = resourceOf(hook, share);
        if (!hook.enabled || res.paused) {
            changed ||= memo.delete(hook.id);
            continue;
        }
        const before = memo.get(hook.id) ?? null;
        const r = step(hook, memo, { down: res.down, now });
        if ((memo.get(hook.id) ?? null) !== before) changed = true;
        if (r.rearm) {
            webhooksRepo.rearm(hook.id);
            changed = true;
            const what = whatOf(hook);
            events.add('info', 'webhook', `${capital(what)} is reachable again; its webhook will be called on the next outage`, { serverId: hook.server_id ?? null, data: { webhookId: hook.id } });
        }
        if (r.fire) fires.push(fire(hook, { since: r.since, now, reason: res.reason }));
    }
    if (fires.length) {
        await Promise.all(fires);
        changed = true;
    }
    if (changed) publish('webhook.changed', {});
}

/** Since when a webhook's resource has been down (ISO), as far as this controller has seen; null if it is not. */
export function downSince(hookId) {
    const t = memo.get(hookId);
    return t == null ? null : new Date(t).toISOString();
}

/**
 * Calls a webhook now, to try it, without changing whether it has fired.
 * Resolves with { ok, result }.
 */
export async function sendTest(hook, { actor = null } = {}) {
    const secret = webhooksRepo.getWithSecret(hook.id, engineConfig().secretKeyBytes);
    const r = await call(secret);
    const what = whatOf(hook);
    events.add(r.ok ? 'info' : 'warn', 'webhook', `Test call of the webhook for ${what} (${target(hook)}): ${r.result}`, {
        serverId: hook.server_id ?? null,
        actor,
        data: { webhookId: hook.id, ok: r.ok, result: r.result, test: true },
    });
    return r;
}

/** Evaluates soon (after a health check, or a change to a webhook). */
export function tickSoon() {
    if (!timer) return; // not started (tests)
    if (running) {
        again = true;
        return;
    }
    clearTimeout(timer);
    timer = setTimeout(loop, 100);
    timer.unref?.();
}

async function loop() {
    running = true;
    try {
        await tick();
    } catch (err) {
        log.error('Webhook evaluation failed', { err });
    } finally {
        running = false;
    }
    timer = setTimeout(loop, again ? 100 : TICK_MS);
    again = false;
    timer.unref?.();
}

export function start() {
    if (timer) return;
    unsubscribe = subscribe((evt) => {
        if (evt.type === 'server.health') tickSoon();
    });
    timer = setTimeout(loop, TICK_MS);
    timer.unref?.();
}

export function stop() {
    clearTimeout(timer);
    timer = null;
    unsubscribe?.();
    unsubscribe = null;
}

/** Tests only. */
export function _resetMemo() {
    memo = new Map();
}
