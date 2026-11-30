// Jobs (engine/jobs.js): a T-SQL batch on the primary of a managed database,
// on a schedule or by hand.
import { HttpError, idParam, actorOf } from '../router.js';
import * as jobsRepo from '../../store/repos/jobs.js';
import { listJobs, describe, saveJob, deleteJob, startJob, stopJob } from '../../engine/jobs.js';

export function jobRoutes(router) {
    router.get('/api/jobs', async () => listJobs());

    router.get('/api/jobs/:id', async (ctx) => {
        const job = jobsRepo.get(idParam(ctx.params.id));
        if (!job) throw new HttpError(404, 'Job not found');
        return describe(job, { withSql: true });
    });

    // { name, database_id, sql_text, alert_on_failure, kind ('none'|'interval'|'daily'|'weekly'), enabled, interval_minutes, at_time, weekday }
    router.post('/api/jobs', async (ctx) => {
        const job = await saveJob(ctx.body || {}, { actor: actorOf(ctx) });
        ctx.status = 201;
        return job;
    });

    router.put('/api/jobs/:id', async (ctx) => saveJob(ctx.body || {}, { id: idParam(ctx.params.id), actor: actorOf(ctx) }));

    router.delete('/api/jobs/:id', async (ctx) => {
        deleteJob(idParam(ctx.params.id), { actor: actorOf(ctx) });
        return { ok: true };
    });

    router.post('/api/jobs/:id/start', async (ctx) => {
        const { operationId } = startJob(idParam(ctx.params.id), { actor: actorOf(ctx) });
        ctx.status = 202;
        return { operationId };
    });

    router.post('/api/jobs/:id/stop', async (ctx) => {
        stopJob(idParam(ctx.params.id), { actor: actorOf(ctx) });
        ctx.status = 202;
        return { ok: true };
    });
}
