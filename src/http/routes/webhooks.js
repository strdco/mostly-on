// Webhooks called when a SQL Server, or the backup share, is unreachable
// (notify/webhooks.js). One per server (/api/servers/:id/webhook) and one for
// the share (/api/share/webhook). Header values are never sent back.
import { HttpError, idParam, actorOf } from '../router.js';
import * as webhooksRepo from '../../store/repos/webhooks.js';
import * as serversRepo from '../../store/repos/servers.js';
import * as events from '../../store/repos/events.js';
import * as webhooks from '../../notify/webhooks.js';
import { shareDown } from '../../engine/share-status.js';
import * as health from '../../engine/health.js';
import { publish } from '../../bus.js';

/** The webhook as the API returns it, with its resource's state right now; { configured: false } when there is none. */
export function present(hook, down) {
    if (!hook) return { configured: false, down };
    const { id, server_id: _s, created_at: _c, ...rest } = hook;
    return { configured: true, id, ...rest, down, down_since: webhooks.downSince(id) };
}

function serverDown(serverId) {
    const h = health.getHealth(serverId);
    return h ? !h.ok : null;
}

export function webhookRoutes(router, { cfg }) {
    const routes = (base, resolve) => {
        router.get(base, async (ctx) => {
            const { serverId, down } = resolve(ctx);
            return present(webhooksRepo.getFor(serverId), down());
        });

        router.put(base, async (ctx) => {
            const { serverId, what, down } = resolve(ctx);
            const saved = webhooksRepo.getFor(serverId);
            let v;
            try {
                v = webhooksRepo.validate(ctx.body || {}, { saved });
            } catch (err) {
                throw new HttpError(err.status || 400, err.message);
            }
            const hook = webhooksRepo.save(serverId, v, cfg.secretKeyBytes);
            const fields = Object.keys(v).filter((k) => k !== 'headers' || v.headers !== undefined);
            events.add('info', 'webhook', `Webhook for ${what} ${saved ? 'changed' : 'set up'}${v.enabled ? '' : ' (switched off)'}`, {
                serverId,
                actor: actorOf(ctx),
                data: { fields, header_names: hook.header_names },
            });
            publish('webhook.changed', {});
            webhooks.tickSoon();
            return present(hook, down());
        });

        router.delete(base, async (ctx) => {
            const { serverId, what, down } = resolve(ctx);
            if (webhooksRepo.remove(serverId)) {
                events.add('info', 'webhook', `Webhook for ${what} removed`, { serverId, actor: actorOf(ctx) });
                publish('webhook.changed', {});
            }
            return present(null, down());
        });

        router.post(`${base}/test`, async (ctx) => {
            const { serverId } = resolve(ctx);
            const hook = webhooksRepo.getFor(serverId);
            if (!hook) throw new HttpError(404, 'No webhook is set up');
            return webhooks.sendTest(hook, { actor: actorOf(ctx) });
        });
    };

    routes('/api/servers/:id/webhook', (ctx) => {
        const s = serversRepo.get(idParam(ctx.params.id));
        if (!s) throw new HttpError(404, 'Server not found');
        if (s.removed_at) throw new HttpError(409, 'This server was removed');
        return { serverId: s.id, what: s.name, down: () => serverDown(s.id) };
    });

    routes('/api/share/webhook', () => ({ serverId: null, what: 'the backup share', down: () => shareDown().down }));
}
