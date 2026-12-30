import { settleAffiliates } from '@hushos/billing/growth';
import { createLogger } from '@hushos/logging';
import type { Job } from 'pg-boss';
import type { JobPayloads, queues } from '../client';
import { failed } from './failed';

/*
 * Ends the codes of affiliates who were paused, removed or deleted at Polar's checkout, and lets
 * those of resumed ones work again. One wide event, counts only: `ended` of the first run after an
 * update is how many were paused before it.
 */
export async function settleAffiliateCodes(
    job: Job<JobPayloads[typeof queues.billingSettleAffiliates]>,
) {
    const event = createLogger({ job: { id: job.id, queue: job.name } });
    try {
        event.set({ codes: await settleAffiliates(job.signal) });
    } catch (error) {
        throw failed(event, error);
    } finally {
        event.emit();
    }
}
