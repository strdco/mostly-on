// Periodic health checks of every registered server. Keeps the latest result
// in memory (for the API and other engine parts) and persists the essentials.
import * as serversRepo from '../store/repos/servers.js';
import * as events from '../store/repos/events.js';
import * as settings from '../store/repos/settings.js';
import * as inspect from '../sql/inspect.js';
import { sqlErrorText } from '../sql/pool.js';
import { publish } from '../bus.js';
import { log } from '../log.js';
import { MIN_MAJOR, isSupported, versionName } from '../sqlversion.js';
import { shareAccess } from './context.js';
import { seesShare } from '../share/sql.js';
import * as growth from './growth.js';

const state = new Map(); // serverId -> { ok, checkedAt, error, info, databases, warnings, setup, volumes, volumesAt, share }
// Free space on the data and log volumes changes slowly, and the limits leave room, so a health
// check reads it only this often (and right after Mostly-On starts or the server is reachable again).
const VOLUMES_MS = 15 * 60_000;
// How long to wait before a second look at helpers that were ready and now seem not to be (checkServer).
const SETUP_RECHECK_MS = 10_000;
let timer = null;
let running = false;

export function getHealth(serverId) {
    return state.get(serverId) || null;
}

export function allHealth() {
    return Object.fromEntries(state);
}

/** Latest known state of a database on a server, or null. */
export function dbState(serverId, dbName) {
    const h = state.get(serverId);
    return h?.ok ? h.databases.find((d) => d.name === dbName) || null : null;
}

export function forget(serverId) {
    state.delete(serverId);
    growth.forget(serverId);
}

/** Tests only: pretend a health check returned `h`. */
export function _setForTests(serverId, h) {
    state.set(serverId, h);
}

export async function checkServer(serverId) {
    const server = serversRepo.get(serverId);
    if (!server) return null;
    const prev = state.get(serverId);
    const checkedAt = new Date().toISOString();
    let result;
    try {
        const [info, dbs, firstSetup] = await Promise.all([inspect.serverInfo(serverId), inspect.databases(serverId), inspect.helperStatus(server)]);
        let setup = firstSetup;
        // Running the setup script again drops the helpers, creates them one by one and signs them
        // only at the end: a check in that second or two finds them missing or unsigned. Ready
        // helpers count as broken only if a second look, a little later, agrees.
        if (prev?.setup?.ready && !setup.ready) {
            await new Promise((r) => setTimeout(r, SETUP_RECHECK_MS));
            setup = await inspect.helperStatus(server);
        }
        const warnings = [];
        info.versionName = versionName(info.majorVersion);
        if (!isSupported(info.majorVersion)) {
            warnings.push(`${info.versionName} (${info.productVersion}) is not supported; Mostly-On needs ${versionName(MIN_MAJOR)} or newer.`);
        }
        if (!setup.ready) {
            warnings.push(`Mostly-On cannot back up or restore here yet: ${setup.problems.join(' ')} Download the setup script (the Setup button above) and run it on this server as a sysadmin.`);
        }
        // Free space where the database files are. A login without VIEW SERVER STATE yet (before the
        // setup script) cannot read it: unknown (null), and the server is still reachable.
        let volumes = prev?.volumes ?? null;
        let volumesAt = prev?.volumesAt ?? null;
        const fresh = !volumesAt || Date.now() - new Date(volumesAt).getTime() >= VOLUMES_MS;
        if (fresh) {
            volumes = await inspect.volumes(serverId).catch((err) => {
                log.debug('Could not read free disk space', { server: server.name, err });
                return null;
            });
            volumesAt = checkedAt;
        }
        const share = await checkShare(server, setup);
        if (share?.reachable === false) {
            warnings.push(
                share.missing
                    ? `This SQL Server sees ${share.root}, but not ${share.missing} in it, where Mostly-On has written backups: the share is probably not mounted, and an empty local folder is in its place. Backups here wait until it is. Check that the share is mounted for SQL Server on this server.`
                    : `This SQL Server does not reach the shared backup folder ${share.root}: backups and restores here fail. Check that the folder is mounted (or the share is reachable) for SQL Server on this server.`,
            );
        }
        result = { ok: true, checkedAt, error: null, info, databases: dbs, warnings, setup, volumes, volumesAt, share };
        serversRepo.recordHealth(serverId, { ok: true, ...info });
        try {
            growth.annotate(server, result, prev, { fresh });
        } catch (err) {
            // Only the forecasts are missing: the server is still reachable.
            log.warn('Could not work out how fast the databases grow', { server: server.name, err });
        }
    } catch (err) {
        result = { ok: false, checkedAt, error: sqlErrorText(err), info: prev?.info || null, databases: [], warnings: [], setup: prev?.setup ?? null, volumes: null, volumesAt: null, share: null };
        serversRepo.recordHealth(serverId, { ok: false, error: result.error });
    }
    state.set(serverId, result);

    if (prev && prev.ok !== result.ok) {
        if (result.ok) events.add('info', 'server', `Server ${server.name} is reachable again`, { serverId });
        else events.add('error', 'server', `Server ${server.name} is unreachable: ${result.error}`, { serverId });
    } else if (!prev && !result.ok) {
        events.add('warn', 'server', `Server ${server.name} is unreachable: ${result.error}`, { serverId });
    }
    const reach = (h) => (h?.ok ? (h.share?.reachable ?? null) : null);
    if (reach(prev) !== null && reach(result) !== null && reach(prev) !== reach(result)) {
        if (reach(result)) events.add('info', 'server', `${server.name} reaches the shared backup folder again`, { serverId });
        else {
            const why = result.share.missing ? ` (it does not see ${result.share.missing}, where Mostly-On has written backups: the share is probably not mounted)` : '';
            events.add('error', 'server', `${server.name} does not reach the shared backup folder ${result.share.root}${why}`, { serverId });
        }
    }
    if (result.ok && result.setup && prev?.setup && prev.setup.ready !== result.setup.ready) {
        if (result.setup.ready) events.add('info', 'server', `The helper procedures on ${server.name} are ready (version ${result.setup.version})`, { serverId });
        else events.add('error', 'server', `Mostly-On cannot back up or restore on ${server.name}: ${result.setup.problems.join(' ')}`, { serverId });
    }
    // setupFixed: restores held back by the setup script retry at once instead of waiting out their backoff.
    const setupFixed = !!(result.ok && result.setup?.ready && prev?.setup && !prev.setup.ready);
    publish('server.health', { serverId, ok: result.ok, checkedAt, setupFixed });
    return result;
}

/**
 * SHARE_ACCESS=sql: whether the server reaches the shared backup folder
 * ({ reachable, root, missing, error }); null in filesystem mode or before the
 * setup script is ready. reachable null: the check itself failed. The folder
 * existing is not enough: an unmounted share leaves an empty folder at its
 * mount point, so the server must also see where Mostly-On has written backups
 * (seesShare); missing: the backup folder it does not see.
 */
async function checkShare(server, setup) {
    if (shareAccess() !== 'sql' || !setup?.ready) return null;
    try {
        const r = await inspect.shareCheck(server.id);
        const root = r?.backup_root ?? null;
        if (!r?.reachable) return { reachable: false, root, missing: null, error: null };
        const { sees, missing } = await seesShare(server);
        return { reachable: sees, root, missing, error: null };
    } catch (err) {
        return { reachable: null, root: null, missing: null, error: sqlErrorText(err) };
    }
}

export async function checkAll() {
    const servers = serversRepo.list().filter((s) => s.enabled);
    await Promise.allSettled(servers.map((s) => checkServer(s.id)));
}

export function start() {
    const loop = async () => {
        if (running) return;
        running = true;
        try {
            await checkAll();
        } catch (err) {
            log.error('Health loop failed', { err });
        } finally {
            running = false;
        }
        timer = setTimeout(loop, settings.get('health.interval_seconds') * 1000);
        timer.unref?.();
    };
    loop();
}

export function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
}
