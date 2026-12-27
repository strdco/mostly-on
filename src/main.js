// Mostly-On controller entry point.
//
// Startup order matters for crash safety:
//   1. config + catalog migrations
//   2. health-check every server, then reconcile the journal with reality
//   3. start loops (health, schedules, restore loops, alerts, jobs)
//   4. start the HTTP server
import path from 'node:path';
import { loadConfig } from './config.js';
import { version } from './version.js';
import { log, setLogLevel } from './log.js';
import { openDb, closeDb, CatalogVersionError } from './store/db.js';
import * as sessions from './store/repos/sessions.js';
import * as events from './store/repos/events.js';
import * as users from './store/repos/users.js';
import { initPools, closeAll as closePools } from './sql/pool.js';
import * as health from './engine/health.js';
import * as discovery from './engine/discovery.js';
import * as diskSpace from './engine/disk-space.js';
import * as moves from './engine/ops/move.js';
import * as autoManage from './engine/auto-manage.js';
import * as scheduler from './engine/scheduler.js';
import * as jobs from './engine/jobs.js';
import * as testRestores from './engine/test-restores.js';
import * as retention from './engine/retention.js';
import * as restoreLoop from './engine/restore-loop.js';
import * as sqlUpdates from './engine/sql-updates.js';
import { replicaRoutes } from './http/routes/replicas.js';
import { failoverRoutes } from './http/routes/failover.js';
import { reconcileOnStartup } from './engine/reconcile.js';
import { setEngineConfig } from './engine/context.js';
import { createHttpServer } from './http/server.js';
import { closeAllStreams } from './http/sse.js';
import { authRoutes } from './http/routes/auth.js';
import { serverRoutes } from './http/routes/servers.js';
import { miscRoutes } from './http/routes/misc.js';
import { databaseRoutes } from './http/routes/databases.js';
import { operationRoutes } from './http/routes/operations.js';
import { alertRoutes } from './http/routes/alerts.js';
import { userRoutes } from './http/routes/users.js';
import { jobRoutes } from './http/routes/jobs.js';
import { webhookRoutes } from './http/routes/webhooks.js';
import * as P from './sql/privileged.js';
import * as notifier from './notify/notifier.js';
import { createPushover } from './notify/pushover.js';
import * as alerts from './notify/alerts.js';
import * as webhooks from './notify/webhooks.js';
import * as stallWatch from './stall-watch.js';

let cfg;
try {
    cfg = loadConfig();
} catch (err) {
    console.error(`Configuration error: ${err.message}`);
    process.exit(2);
}
setLogLevel(cfg.logLevel);

try {
    openDb(path.join(cfg.dataDir, 'mostly-on.db'));
} catch (err) {
    // Nothing has run yet: no schedules, no SQL. Say why and stop; the restart policy will retry.
    log.error(`Cannot open the catalog: ${err.message}`, { err });
    process.exit(err instanceof CatalogVersionError ? 3 : 2);
}
let firstUser;
try {
    firstUser = users.ensureFirstUser(cfg);
} catch (err) {
    console.error(`Configuration error: ${err.message}`);
    closeDb();
    process.exit(2);
}
sessions.purgeExpired();
initPools(cfg.secretKeyBytes);
setEngineConfig(cfg);
events.setErrorLogWriter(P.writeErrorLogBestEffort);
events.add('info', 'controller', `Controller ${version} starting`, { data: { version, node: process.version } });
if (firstUser === 'created') events.add('info', 'user', `Created the first user, ${cfg.adminUser}, from ADMIN_USER and ADMIN_PASSWORD_HASH`);
else if (cfg.adminPasswordHash) log.info('ADMIN_USER and ADMIN_PASSWORD_HASH are not used: users exist and are managed on the Users page.');

stallWatch.start();
await health.checkAll();
await reconcileOnStartup();
health.start();
diskSpace.start();
discovery.start();
autoManage.start(); // after discovery: both run after each health check, in this order
scheduler.applyDefaultSchedules(); // schedules that follow a default (after a catalog upgrade, they may not match it yet)
scheduler.start();
retention.start();
restoreLoop.start();
notifier.register(createPushover(cfg.pushover));
if (!notifier.anyConfigured()) log.warn('No notification channel configured (PUSHOVER_APP_TOKEN, PUSHOVER_USER_KEY); alerts are only shown in the dashboard');
alerts.start();
webhooks.start(); // calls a webhook when a server or the backup share has been unreachable for a while
await jobs.start(); // after the notifier: a run a restart cut off may send its alert
moves.rearm(); // after reconcile: moves that were waiting to switch over go on waiting
testRestores.start(); // after reconcile: runs a restart cut off are marked interrupted, and their copies dropped later
sqlUpdates.start(); // which SQL Server builds are the latest, once a day (best effort)

const deps = { cfg };
const server = createHttpServer(cfg, (router) => {
    authRoutes(router, deps);
    serverRoutes(router, deps);
    miscRoutes(router, deps);
    databaseRoutes(router, deps);
    replicaRoutes(router, deps);
    failoverRoutes(router, deps);
    operationRoutes(router, deps);
    alertRoutes(router, deps);
    userRoutes(router, deps);
    jobRoutes(router, deps);
    webhookRoutes(router, deps);
});

server.listen(cfg.port, cfg.host, () => {
    log.info('HTTP server listening', { host: cfg.host, port: cfg.port, publicUrl: cfg.publicUrl });
});

let stopping = false;
async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    log.info('Shutting down', { signal });
    stallWatch.stop();
    alerts.stop();
    webhooks.stop();
    scheduler.stop();
    jobs.stop();
    testRestores.stop();
    sqlUpdates.stop();
    restoreLoop.stop();
    retention.stop();
    discovery.stop();
    diskSpace.stop();
    health.stop();
    closeAllStreams();
    server.close();
    await closePools();
    events.add('info', 'controller', `Controller stopped (${signal})`);
    closeDb();
    process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => log.error('Unhandled promise rejection', { err }));
