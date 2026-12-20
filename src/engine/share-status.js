// Whether the backup share is reachable, as a whole, for its webhook
// (notify/webhooks.js). Returns { down: true | false | null, reason }; null
// means nobody can tell right now, which changes nothing.
//
//   SHARE_ACCESS=filesystem  the controller's own look at each controller path
//                            of the share (disk-space.js, once a minute): down
//                            when it does not see the share at any one of them
//   SHARE_ACCESS=sql         the servers' health checks: down when at least one
//                            server could check and none sees it (one server
//                            that does not is that server's problem, and has
//                            its own alert); unknown when no server could check
import * as serversRepo from '../store/repos/servers.js';
import * as health from './health.js';
import * as diskSpace from './disk-space.js';
import { shareAccess } from './context.js';

export function shareDown() {
    return shareAccess() === 'sql' ? fromServers() : fromController();
}

function fromServers() {
    const seen = serversRepo
        .list()
        .filter((s) => s.enabled)
        .map((s) => ({ s, h: health.getHealth(s.id) }))
        .filter(({ h }) => h?.ok && h.share && h.share.reachable != null);
    if (!seen.length) return { down: null, reason: null };
    if (seen.some(({ h }) => h.share.reachable)) return { down: false, reason: null };
    const names = seen.map(({ s }) => s.name);
    return { down: true, reason: `none of the servers that could check sees it (${names.join(', ')})` };
}

function fromController() {
    const paths = diskSpace.reachability().filter((p) => p.reachable === true || p.reachable === false);
    if (!paths.length) return { down: null, reason: null };
    const lost = paths.find((p) => !p.reachable);
    if (!lost) return { down: false, reason: null };
    const why = lost.error ? `: ${lost.error}` : lost.missing ? ` (it does not see ${lost.missing}, where Mostly-On has written backups: the share is probably not mounted)` : '';
    return { down: true, reason: `Mostly-On does not see it at ${lost.path}${why}` };
}
