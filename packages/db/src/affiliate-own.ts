import {
    and,
    asc,
    count,
    countDistinct,
    eq,
    inArray,
    isNotNull,
    isNull,
    or,
    sql,
} from 'drizzle-orm';
import { alias, union } from 'drizzle-orm/pg-core';
import { earned, orderGone, refundsOfOrder } from './affiliate-due';
import { invitationsBy } from './affiliate-invitations';
import { db } from './client';
import {
    affiliatesStats,
    earningsAsOf,
    type Executor,
    linkPendingAffiliates,
    live,
} from './growth';
import {
    affiliateCustomers,
    affiliateEarnings,
    affiliateOrderRefunds,
    affiliates,
    referrals,
    users,
} from './schema';

/*
 * What an affiliate sees on their own page: their places, whoever is below each, and what both
 * brought them. Every amount is of an earning of their own, by who sold the order: nobody else's
 * earnings are read, so nothing here says what somebody else is paid or owed.
 */

/* The last 7 and 30 days, to the hour the page was read, and all there is. */
export const FIGURE_DAYS = { week: 7, month: 30, all: null } as const;
export type FigurePeriod = keyof typeof FIGURE_DAYS;
const PERIODS = Object.keys(FIGURE_DAYS) as FigurePeriod[];

/* `brought`: people who came through them. `orders` and `earned` are of the reader's own earnings. */
export type Figures = { brought: number; orders: number; earned: Record<string, number> };
export type PeriodFigures = Record<FigurePeriod, Figures>;
const nothing = (): PeriodFigures =>
    Object.fromEntries(
        PERIODS.map((period) => [period, { brought: 0, orders: 0, earned: {} }]),
    ) as PeriodFigures;
const isNothing = (figures: PeriodFigures) => !figures.all.brought && !figures.all.orders;

const sum = (all: PeriodFigures[]) => {
    const total = nothing();
    for (const figures of all)
        for (const period of PERIODS) {
            total[period].brought += figures[period].brought;
            total[period].orders += figures[period].orders;
            for (const [currency, amount] of Object.entries(figures[period].earned))
                total[period].earned[currency] = (total[period].earned[currency] ?? 0) + amount;
        }
    return total;
};

/* A figure of one period, by when what it counts happened. */
const within = (at: typeof users.createdAt | typeof affiliateEarnings.orderPaidAt, asOf: Date) =>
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
 * What these places earned, by place and by who sold it. An order counts by when it was paid, with
 * what is left of it after refunds; one with nothing left doesn't. A row from before its seller was kept is of whoever has the order's part
 * of depth 0.
 */
async function earnedBySeller(placeIds: string[], asOf: Date, tx: Executor) {
    const first = alias(affiliateEarnings, 'first');
    const seller = sql<
        string | null
    >`coalesce(${affiliateEarnings.sellerId}, ${first.affiliateId})`;
    const paid = within(affiliateEarnings.orderPaidAt, asOf);
    const orders = (period: FigurePeriod) =>
        sql<number>`(count(*) filter (where not ${orderGone} and ${paid[period]}))::int`;
    const amount = (period: FigurePeriod) =>
        sql<string>`coalesce(sum(${earned}) filter (where ${paid[period]}), 0)`;
    const rows = await tx
        .select({
            placeId: affiliateEarnings.affiliateId,
            seller,
            currency: affiliateEarnings.currency,
            weekOrders: orders('week'),
            weekAmount: amount('week'),
            monthOrders: orders('month'),
            monthAmount: amount('month'),
            allOrders: orders('all'),
            allAmount: amount('all'),
        })
        .from(affiliateEarnings)
        .leftJoin(
            first,
            and(
                isNull(affiliateEarnings.sellerId),
                eq(first.orderId, affiliateEarnings.orderId),
                eq(first.depth, 0),
            ),
        )
        .leftJoin(affiliateOrderRefunds, refundsOfOrder)
        .where(inArray(affiliateEarnings.affiliateId, placeIds))
        .groupBy(affiliateEarnings.affiliateId, seller, affiliateEarnings.currency)
        .orderBy(asc(affiliateEarnings.currency));
    const byPlace = new Map<string, Map<string | null, PeriodFigures>>();
    for (const row of rows) {
        const sellers = byPlace.get(row.placeId) ?? new Map<string | null, PeriodFigures>();
        byPlace.set(row.placeId, sellers);
        const figures = sellers.get(row.seller) ?? nothing();
        sellers.set(row.seller, figures);
        for (const period of PERIODS) {
            const [orders, amount] = [row[`${period}Orders`], Number(row[`${period}Amount`])];
            figures[period].orders += orders;
            if (orders) figures[period].earned[row.currency] = amount;
        }
    }
    return byPlace;
}

/*
 * Who came through these: accounts that signed up through them, or whose owner
 * used their code, each once, by when the account was made.
 */
const cameThrough = (ids: string[], executor: Executor) =>
    union(
        executor
            .select({ id: referrals.affiliateId, userId: referrals.referredUserId })
            .from(referrals)
            .where(and(isNotNull(referrals.affiliateId), inArray(referrals.affiliateId, ids))),
        executor
            .select({ id: affiliateCustomers.affiliateId, userId: affiliateCustomers.userId })
            .from(affiliateCustomers)
            .where(inArray(affiliateCustomers.affiliateId, ids)),
    ).as('came');

/* How many came through each of these. */
export async function broughtIn(ids: string[], asOf: Date, executor: Executor = db) {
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
async function broughtTogether(ids: string[], asOf: Date, executor: Executor) {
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

const placeColumns = {
    id: affiliates.id,
    parentId: affiliates.parentId,
    treeId: affiliates.treeId,
    level: affiliates.level,
    name: affiliates.name,
    code: affiliates.code,
    slug: affiliates.slug,
    commissionBps: affiliates.commissionBps,
    mayBringIn: affiliates.mayBringIn,
    active: affiliates.active,
    live: sql<boolean>`${live}`,
    ended: sql<boolean>`${affiliates.endedAt} is not null`,
    accountDeleted: sql<boolean>`${affiliates.accountDeletedAt} is not null`,
};

/*
 * An account's places as of one moment, the oldest first, each with everybody below it from the top
 * down. Whoever was removed is there only while they brought something. `elsewhere`: what came
 * through people who are below this place no more.
 */
export async function ownPlaces(userId: string) {
    return db.transaction(
        async (tx) => {
            const asOf = await earningsAsOf(tx);
            const mine = await tx
                .select({
                    ...placeColumns,
                    earns: sql<boolean>`${affiliates.earningEndedAt} is null`,
                    percentOff: affiliates.percentOff,
                    duration: affiliates.duration,
                    durationMonths: affiliates.durationMonths,
                    providerDiscountId: affiliates.providerDiscountId,
                    providerDiscountWorks: affiliates.providerDiscountWorks,
                })
                .from(affiliates)
                .where(eq(affiliates.userId, userId))
                .orderBy(asc(affiliates.createdAt), asc(affiliates.id));
            if (!mine.length) return { asOf, places: [] };
            const placeIds = mine.map(({ id }) => id);
            const inTrees = await tx
                .select(placeColumns)
                .from(affiliates)
                .where(
                    or(
                        inArray(
                            affiliates.treeId,
                            mine.map(({ treeId }) => treeId!),
                        ),
                        inArray(affiliates.id, placeIds),
                    ),
                )
                .orderBy(asc(affiliates.level), asc(affiliates.createdAt), asc(affiliates.id));
            const below = (id: string) => {
                const found = new Set([id]);
                // From the top down, so whoever is above somebody was looked at before them.
                return inTrees.filter(
                    (one) => one.parentId && found.has(one.parentId) && found.add(one.id),
                );
            };
            const people = new Map(placeIds.map((id) => [id, below(id)]));
            const everybody = [...people.values()].flat().map(({ id }) => id);
            const invitations = await invitationsBy(userId, tx);
            const statsOf = await affiliatesStats(placeIds, asOf, tx);
            const earned = await earnedBySeller(placeIds, asOf, tx);
            const brought = await broughtIn([...placeIds, ...everybody], asOf, tx);
            const together = new Map<string, Record<FigurePeriod, number>>();
            for (const id of placeIds) {
                const all = [id, ...people.get(id)!.map((person) => person.id)];
                together.set(id, await broughtTogether(all, asOf, tx));
            }
            return {
                asOf,
                places: mine.map((place) => {
                    const sellers = earned.get(place.id) ?? new Map<string | null, PeriodFigures>();
                    const figuresOf = (id: string) => {
                        const figures = structuredClone(sellers.get(id) ?? nothing());
                        for (const period of PERIODS)
                            figures[period].brought = brought.get(id)?.[period] ?? 0;
                        return figures;
                    };
                    const own = figuresOf(place.id);
                    const mineBelow = people
                        .get(place.id)!
                        .map((person) => ({ ...person, figures: figuresOf(person.id) }))
                        .filter((person) => !person.ended || !isNothing(person.figures));
                    const known = new Set([place.id, ...people.get(place.id)!.map(({ id }) => id)]);
                    const elsewhere = sum(
                        [...sellers].flatMap(([id, figures]) =>
                            id && known.has(id) ? [] : [figures],
                        ),
                    );
                    const total = sum([own, elsewhere, ...mineBelow.map(({ figures }) => figures)]);
                    // Can be less than the lines of the people have together: each has whoever came
                    // through them, and here somebody who came through two of them counts once.
                    for (const period of PERIODS)
                        total[period].brought = together.get(place.id)![period];
                    const above = inTrees.find(({ id }) => id === place.parentId);
                    return {
                        ...place,
                        addedBy: above && !above.accountDeleted ? above.name : null,
                        earnings: statsOf(place.id).earnings,
                        own,
                        people: mineBelow,
                        // Only what this account sent: nobody sees whom somebody else invited.
                        invitations: invitations.filter((one) => one.affiliateId === place.id),
                        elsewhere: isNothing(elsewhere) ? null : elsewhere,
                        total,
                    };
                }),
            };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}

/*
 * Whether an account is an affiliate, removed since or not: whether it has a page to go to. One read,
 * unless they were enrolled under this account's email before it existed and aren't linked yet.
 */
export async function hasPlace(userId: string) {
    const rows = await db
        .select({ userId: affiliates.userId })
        .from(affiliates)
        .where(
            or(
                eq(affiliates.userId, userId),
                and(
                    isNull(affiliates.userId),
                    sql`${affiliates.pendingEmail} = (select ${users.normalizedEmail} from ${users} where ${users.id} = ${userId})`,
                ),
            ),
        );
    if (rows.some((row) => row.userId !== null)) return true;
    if (!rows.length) return false;
    if (await linkPendingAffiliates(userId)) return true;
    // Another read linked them in between, or there is something in the way of it.
    const [now] = await db
        .select({ id: affiliates.id })
        .from(affiliates)
        .where(eq(affiliates.userId, userId))
        .limit(1);
    return now !== undefined;
}
