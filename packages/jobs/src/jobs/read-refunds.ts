import { readRefunds } from '@hushos/billing/refunds';
import { createLogger } from '@hushos/logging';
import type { Job } from 'pg-boss';
import type { JobPayloads, queues } from '../client';
import { failed } from './failed';

/* What went back of orders at Polar, for the commissions on them. One wide event, counts only. */
export async function readOrderRefunds(job: Job<JobPayloads[typeof queues.billingReadRefunds]>) {
    const event = createLogger({ job: { id: job.id, queue: job.name } });
    try {
        event.set({ orders: await readRefunds(job.signal) });
    } catch (error) {
        throw failed(event, error);
    } finally {
        event.emit();
    }
}
