import { HttpError, idParam, actorOf } from '../router.js';
import * as ops from '../../store/repos/operations.js';
import * as activity from '../../store/repos/activity.js';
import * as databases from '../../store/repos/databases.js';
import * as serversRepo from '../../store/repos/servers.js';
import { evaluateSoon } from '../../notify/alerts.js';
import { canResume, canResolve, resumeOperation, resolveOperation } from '../../engine/ops/index.js';

const STATUSES = ['queued', 'running', 'succeeded', 'failed', 'interrupted', 'resolved', 'stopped'];

/** Database and server names by id, looked up once per request. */
export function namer() {
    const dbs = new Map();
    const servers = new Map();
    return {
        database(id) {
            if (!id) return null;
            if (!dbs.has(id)) {
                const db = databases.get(id);
                dbs.set(id, db ? databases.label(db) : null);
            }
            return dbs.get(id);
        },
        server(id) {
            if (!id) return null;
            if (!servers.has(id)) servers.set(id, serversRepo.get(id)?.name ?? null);
            return servers.get(id);
        },
    };
}

/** An operation for the browser: names, and whether it can be resumed or marked resolved; its child operations too. */
export function withNames(op, names = namer()) {
    return {
        ...op,
        database_name: names.database(op.database_id),
        server_name: names.server(op.server_id),
        resumable: canResume(op),
        resolvable: canResolve(op),
        ...(op.children ? { children: op.children.map((c) => withNames(c, names)) } : {}),
    };
}

const optionalId = (v, name) => (v === undefined || v === '' ? null : idParam(v, name));

export function operationRoutes(router) {
    router.get('/api/operations', async (ctx) => {
        const status = ctx.query.status ? ctx.query.status.split(',').filter((s) => STATUSES.includes(s)) : undefined;
        const names = namer();
        return ops
            .list({
                status,
                type: ctx.query.type || undefined,
                databaseId: ctx.query.database_id ? Number(ctx.query.database_id) : undefined,
                includeRoutine: ctx.query.include_routine === '1',
                beforeId: ctx.query.before_id ? Number(ctx.query.before_id) : undefined,
                limit: Number(ctx.query.limit) || 100,
            })
            .map((op) => withNames(op, names));
    });

    router.get('/api/operations/:id', async (ctx) => {
        const op = ops.get(idParam(ctx.params.id));
        if (!op) throw new HttpError(404, 'Operation not found');
        return withNames(op);
    });

    router.post('/api/operations/:id/resume', async (ctx) => {
        const op = await resumeOperation(idParam(ctx.params.id), { actor: actorOf(ctx) });
        ctx.status = 202;
        return withNames(ops.get(op.id));
    });

    router.post('/api/operations/:id/resolve', async (ctx) => {
        const note = typeof ctx.body?.note === 'string' ? ctx.body.note.slice(0, 500) : '';
        const op = withNames(resolveOperation(idParam(ctx.params.id), note, { actor: actorOf(ctx) }));
        evaluateSoon(); // its alert clears right away
        return op;
    });

    // The timeline (repos/activity.js): ?show=important|everything|people,
    // ?database_id= or ?server_id=, ?before=<the previous page's next>, ?limit=
    router.get('/api/activity', async (ctx) => {
        const show = ctx.query.show || 'important';
        if (!activity.SHOWS.includes(show)) throw new HttpError(400, `show must be one of ${activity.SHOWS.join(', ')}`);
        const before = ctx.query.before || null;
        if (before && !activity.validCursor(before)) throw new HttpError(400, 'before must be the next value of a previous page');
        const page = activity.list({
            show,
            databaseId: optionalId(ctx.query.database_id, 'database_id'),
            serverId: optionalId(ctx.query.server_id, 'server_id'),
            before,
            limit: Number(ctx.query.limit) || 100,
        });
        const names = namer();
        return {
            items: page.items.map((i) =>
                i.type === 'operation'
                    ? { ...i, operation: withNames(i.operation, names) }
                    : { ...i, event: { ...i.event, database_name: names.database(i.event.database_id), server_name: names.server(i.event.server_id) } },
            ),
            next: page.next,
        };
    });
}
