/*
 * Polar for the browser tests that need a server selling plans (needs-plans.txt). CI's
 * `plans` job loads it into its own server, on the command line and nowhere else:
 *
 *   bun --preload e2e/polar-stand-in.ts apps/web/.output/server/index.mjs
 *
 * It answers the product list, made from the price table the seed script sends Polar
 * (packages/billing/src/seed-prices.ts), and nothing else. Any other call to Polar is refused,
 * and written down in UNANSWERED, which fails the job: a test that needs one is a decision to
 * make here. No call leaves the machine, and the token can be any text.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
    GROUP_KIND_METADATA_KEY,
    INCLUDED_MEMBERS_METADATA_KEY,
    PLAN_METADATA_KEY,
    QUOTA_METADATA_KEY,
    RECOMMENDED_METADATA_KEY,
    TIER_METADATA_KEY,
} from '../packages/billing/src/protocol';
import {
    familyIncluded,
    familyPrices,
    familyTiers,
    personalPrices,
    tiers,
} from '../packages/billing/src/seed-prices';

const scratchpad = join(import.meta.dir, '../scratchpad');
const UNANSWERED = join(scratchpad, 'polar-unanswered.txt');

let made = 0;
const product = (
    name: string,
    interval: 'month' | 'year',
    prices: object[],
    metadata: Record<string, string>,
) => ({
    id: `00000000-0000-4000-8000-${String(++made).padStart(12, '0')}`,
    created_at: '2026-01-01T00:00:00Z',
    name: `${name} (${interval === 'month' ? 'monthly' : 'yearly'})`,
    description: `${name}, for tests.`,
    recurring_interval: interval,
    is_recurring: true,
    is_archived: false,
    prices: prices.map((price) => ({ ...price, is_archived: false })),
    metadata,
});

const products = (['month', 'year'] as const).flatMap((interval) => [
    ...tiers.map((tier) =>
        product(
            tier.name,
            interval,
            personalPrices(tier[interval]).map(({ create }) => create),
            {
                [PLAN_METADATA_KEY]: tier.name.toLowerCase(),
                [QUOTA_METADATA_KEY]: String(tier.quota),
                [RECOMMENDED_METADATA_KEY]: String(tier.recommended),
            },
        ),
    ),
    ...familyTiers.map((tier) =>
        product(tier.name, interval, familyPrices(tier, interval), {
            [PLAN_METADATA_KEY]: 'family',
            [GROUP_KIND_METADATA_KEY]: 'family',
            [TIER_METADATA_KEY]: tier.tier,
            [QUOTA_METADATA_KEY]: String(tier.quota),
            [INCLUDED_MEMBERS_METADATA_KEY]: String(familyIncluded),
            [RECOMMENDED_METADATA_KEY]: String(tier.recommended),
        }),
    ),
]);

const real = globalThis.fetch;
const standIn = async (...[input, init]: Parameters<typeof fetch>) => {
    const { hostname, pathname } = new URL(input instanceof Request ? input.url : input);
    if (!/(^|\.)polar\.sh$/.test(hostname)) return real(input, init);
    const { method } = new Request(input, init);
    if (method === 'GET' && pathname === '/v1/products/')
        return Response.json({
            items: products,
            pagination: { total_count: products.length, max_page: 1 },
        });
    const call = `${method} ${pathname}`;
    mkdirSync(scratchpad, { recursive: true });
    appendFileSync(UNANSWERED, `${call}\n`);
    console.error(`e2e/polar-stand-in.ts has no answer for ${call}`);
    return Response.json({ error: 'NotInTheStandIn', detail: call }, { status: 501 });
};
globalThis.fetch = Object.assign(standIn, real);
console.log('Polar is e2e/polar-stand-in.ts in this server.');
