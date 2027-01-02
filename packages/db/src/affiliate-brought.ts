import { and, count, countDistinct, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { union } from 'drizzle-orm/pg-core';
import { db } from './client';
import type { Executor } from './growth';
import { affiliateCustomers, type affiliateEarnings, referrals, users } from './schema';

/* Who came through affiliates: for their own page and the operators' list, which count alike. */

/* The last 7 and 30 days, to the hour the page was read, and all there is. */
export const FIGURE_DAYS = { week: 7, month: 30, all: null } as const;
export type FigurePeriod = keyof typeof FIGURE_DAYS;
export const PERIODS = Object.keys(FIGURE_DAYS) as FigurePeriod[];

/* A figure of one period, by when what it counts happened. */
export const within = (
    at: typeof users.createdAt | typeof affiliateEarnings.orderPaidAt,
    asOf: Date,
) =>
    Object.fromEntries(
        PERIODS.map((period) => {
            const days = FIGURE_DAYS[period];
            return [
                period,
                days
                    ? sql`${at} > ${asOf.toISOString()}::timestamptz - make_interval(hours => ${days * 24})`
                    : sql`true`,
            ];
        }),
    ) as Record<FigurePeriod, ReturnType<typeof sql>>;

/*
 * Who came through these, or anybody: accounts that signed up through them, or whose owner
 * used their code, each once, by when the account was made.
 */
const cameThrough = (ids: string[] | null, executor: Executor) =>
    union(
        executor
            .select({ id: referrals.affiliateId, userId: referrals.referredUserId })
            .from(referrals)
            .where(
                and(
                    isNotNull(referrals.affiliateId),
                    ids ? inArray(referrals.affiliateId, ids) : undefined,
                ),
            ),
        executor
            .select({ id: affiliateCustomers.affiliateId, userId: affiliateCustomers.userId })
            .from(affiliateCustomers)
            .where(ids ? inArray(affiliateCustomers.affiliateId, ids) : undefined),
    ).as('came');

/* How many came through each of these, or through everybody. */
export async function broughtIn(ids: string[] | null, asOf: Date, executor: Executor = db) {
    const came = cameThrough(ids, executor);
    const made = within(users.createdAt, asOf);
    const rows = await executor
        .select({
            id: came.id,
            week: sql<number>`(count(*) filter (where ${made.week}))::int`,
            month: sql<number>`(count(*) filter (where ${made.month}))::int`,
            all: count(),
        })
        .from(came)
        .innerJoin(users, eq(users.id, came.userId))
        .groupBy(came.id);
    return new Map(rows.map((row) => [row.id!, row]));
}

/* And through all of them together: somebody who came through two is one person. */
export async function broughtTogether(ids: string[], asOf: Date, executor: Executor) {
    const came = cameThrough(ids, executor);
    const made = within(users.createdAt, asOf);
    const people = (period: FigurePeriod) =>
        sql<number>`(count(distinct ${came.userId}) filter (where ${made[period]}))::int`;
    const [row] = await executor
        .select({ week: people('week'), month: people('month'), all: countDistinct(came.userId) })
        .from(came)
        .innerJoin(users, eq(users.id, came.userId));
    return row!;
}
