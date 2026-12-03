// Alerts and notification delivery.
import { HttpError, actorOf } from '../router.js';
import * as alertsRepo from '../../store/repos/alerts.js';
import { deliveryStatus, sendTest } from '../../notify/alerts.js';
import { namer } from './operations.js';

export function alertRoutes(router) {
    // ?status=active|resolved (default: both), ?limit=. With the names of the database and server they are about.
    router.get('/api/alerts', async (ctx) => {
        const status = ctx.query.status || null;
        if (status && !['active', 'resolved'].includes(status)) throw new HttpError(400, 'status must be active or resolved');
        const names = namer();
        return alertsRepo.list({ status, limit: Number(ctx.query.limit) || 200 }).map((a) => ({ ...a, database_name: names.database(a.database_id), server_name: names.server(a.server_id) }));
    });

    router.get('/api/notifications', async () => deliveryStatus());

    router.post('/api/notifications/test', async (ctx) => {
        const r = await sendTest({ actor: actorOf(ctx) });
        return { ok: true, sent: r.sent, errors: r.errors };
    });
}
