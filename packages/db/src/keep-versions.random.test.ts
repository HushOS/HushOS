import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';

const setting = vi.hoisted(() => {
    process.env.PGOPTIONS = '-c search_path=clock,pg_catalog,public';
    return { on: true };
});
vi.mock('@hushos/env/versions', () => ({
    versionsEnv: {
        get DRIVE_KEEP_VERSIONS_ENABLED() {
            return setting.on;
        },
    },
}));
vi.mock('@hushos/env/billing', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    billingEnv: { BILLING_PROVIDER: 'polar' },
}));

import { setClock, startClock, stopClock } from '../test/clock';
import { closeDatabase, createTestFamily, holdOwnWorkspace, resetDatabase } from '../test/helpers';
import {
    currentOf,
    earlierOf,
    familyPays,
    manyMore,
    personPays,
    restore,
    saveOver,
    versionRow,
    waited,
} from '../test/keep-versions';
import { account, driveOf, holdKey, type Item } from '../test/kept-device';
import { clearEarlierVersions } from './clear-versions';
import { db } from './client';
import * as drive from './drive';
import { setVersionTime } from './earlier-versions';
import { workspaceStorage } from './schema';

/*
 * What happens to a file in any order: saves by two people, restores of both kinds, versions deleted by hand, the
 * time chosen, plans that end by themselves or as billing ends them, also while the worker is at it, and that come
 * back, the setting turned on and off between two saves and in the middle of one, and a worker that comes when it
 * does. After each step the versions
 * that are left are held against the table of docs/version-history-design.md section 1, written here a second time
 * in the plainest way and from nothing of the code it checks: what must be there is, what must be gone is.
 *
 * KEEP_VERSIONS_RUNS=2000 for a long run, KEEP_VERSIONS_SEED for the first of its seeds.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SIZE = 1_048_576n;
const THOUSAND = 1000;
const YEARS = { '30 days': 0, '1 year': 1, '10 years': 10 } as const;
type Keep = keyof typeof YEARS;

function dice(seed: number) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), state | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const below = (n: number) => Math.floor(next() * n);
    return { next, below, pick: <T>(from: readonly T[]) => from[below(from.length)]! };
}

/* One earlier version as the table speaks of it. */
type Past = {
    id: string;
    object: string;
    /* When it became the file, and when something took its place. */
    since: number;
    replaced: number;
    protectedUntil: number;
    /* Whether the file kept more by then, or somebody has saved over it since it does. */
    counted: boolean;
};
type Present = Omit<Past, 'replaced'> & { whose: string };

const month = (at: number) => new Date(at).toISOString().slice(0, 7);
const shortest = (a: Past, b: Past) =>
    a.replaced - a.since < b.replaced - b.since ||
    (a.replaced - a.since === b.replaced - b.since && a.replaced < b.replaced)
        ? a
        : b;
const newestOf = (past: Past[]) => past.reduce((a, b) => (b.replaced > a.replaced ? b : a));

/* What of `may` goes next at a limit: the shortest the file, today's when no other is left, then the protected. */
function goesNext(may: Past[], now: number) {
    const free = may.filter((v) => v.protectedUntil <= now);
    const before = free.filter((v) => now - v.replaced >= DAY);
    const from = [before, free, may].find((some) => some.length);
    return from?.reduce(shortest);
}

/* Those that age takes at `now`, where the monthly ones stay for `keep`: of a file from before, its only one. */
function tooOld(past: Past[], now: number, keep: Keep) {
    const old = past.filter((v) => now - v.replaced > 30 * DAY && v.protectedUntil <= now);
    return old.filter((v) => {
        if (!v.counted) return true;
        const end = new Date(v.replaced);
        end.setUTCFullYear(end.getUTCFullYear() + YEARS[keep]);
        const later = old.some(
            (w) => month(w.replaced) === month(v.replaced) && w.replaced > v.replaced,
        );
        return later || keep === '30 days' || end.getTime() < now;
    });
}
/* And those that a file's share of the drive takes. The bytes of a restored version are there once. */
function tooLarge(past: Past[], present: Present, now: number, share: bigint) {
    const left = [...past];
    const gone: Past[] = [];
    const objects = () => new Set(left.map((v) => v.object).filter((o) => o !== present.object));
    const newest = past.length ? newestOf(past) : null;
    while (BigInt(objects().size) * SIZE > share) {
        const stuck = new Set(
            left.filter((v) => v === newest || v.protectedUntil > now).map((v) => v.object),
        );
        // The bytes go with the last version that has them: that one says when it is their turn.
        const turns = [...objects()]
            .filter((object) => !stuck.has(object))
            .map((object) => {
                const those = left.filter((v) => v.object === object);
                let last = those[0]!;
                for (let rest = those; rest.length; rest = rest.filter((v) => v !== last))
                    last = goesNext(rest, now)!;
                return last;
            });
        const turn = turns.length ? goesNext(turns, now) : undefined;
        if (!turn) break;
        for (const v of left.filter((each) => each.object === turn.object)) {
            gone.push(v);
            left.splice(left.indexOf(v), 1);
        }
    }
    return gone;
}

beforeAll(startClock);
beforeEach(resetDatabase);
afterAll(async () => {
    await stopClock();
    await closeDatabase();
});

/* What a run is about. The first knows no limits; the others stay close to one. */
const KINDS = [
    'by age',
    'by age, in a person’s own drive',
    'at a thousand',
    'by size',
    'from before',
    'from before, in a person’s own drive',
] as const;
type Kind = (typeof KINDS)[number];

async function run(seed: number, kind: Kind, steps: number) {
    const { below, next, pick } = dice(seed);
    let now = Date.UTC(2016, below(12), 1 + below(28), below(24), below(60));
    await setClock(new Date(now));
    /* When the clock was set to `now`: it goes on from there. */
    let set = Date.now();
    const own = kind.endsWith('own drive');
    const before = kind.startsWith('from before');
    setting.on = !before;
    const people = [await account(), await account()];
    const [first, second] = people as [(typeof people)[0], (typeof people)[0]];
    let workspaceId = first.workspaceId;
    let groupId = '';
    if (own) await holdOwnWorkspace(first);
    else {
        const family = await createTestFamily({
            organizerId: first.userId,
            members: [{ userId: second.userId }],
            pooled: true,
        });
        [workspaceId, groupId] = [family.areaIds[0]!, family.groupId];
        for (const { userId } of people) await holdKey(workspaceId, userId);
    }
    const drives = driveOf(workspaceId, first.userId);
    const writers = own ? [first.userId] : people.map((one) => one.userId);

    /* A plan until then, or never one. In a tenth of the space there is room for six in the runs about size, for two from before. */
    const room = kind === 'by size' ? 6n : 2n;
    const share = kind === 'by size' || (before && !own) ? room * SIZE : 1n << 40n;
    let until: number | null = null;
    /* Whether its first payment is in, without which it gives no space. */
    let paid = true;
    const pays = (to: { until: Date; quotaBytes: bigint; unpaid: boolean } | null) =>
        own ? personPays(first.userId, to) : familyPays(groupId, to);
    async function plan(to: number, isPaid = true) {
        [until, paid] = [to, isPaid];
        await pays({ until: new Date(to), quotaBytes: share * 10n, unpaid: !paid });
    }
    const planned = () => until !== null && now < until;
    await db.update(workspaceStorage).set({ baseQuotaBytes: 0n });
    if (own) await db.update(workspaceStorage).set({ baseQuotaBytes: 1n << 40n });
    if (!own || below(3)) await plan(now + 4000 * DAY);

    const file: Item = await drives.file(await drives.root());
    const chosen: { keep: Keep; at: number }[] = [{ keep: '1 year', at: -Infinity }];
    /* The first time since the plan ended that the worker came while there was anything over 30 days old. */
    let seenGone: number | null = null;

    /* The longest and the shortest that the monthly ones may stay for now. */
    function stays(): { least: Keep; most: Keep } {
        if (until === null) return { least: '30 days', most: '30 days' };
        const longest = (some: typeof chosen) =>
            some.map((one) => one.keep).reduce((a, b) => (YEARS[a] > YEARS[b] ? a : b));
        const till = (i: number) => chosen[i + 1]?.at ?? Infinity;
        // Whatever was chosen for some of the last day counts still.
        const least = longest(chosen.filter((_, i) => till(i) > now - DAY));
        // Changed again within a day, an earlier one may go on to count: back to the last that had its day.
        let quiet = chosen.length - 1;
        while (quiet > 0 && Math.min(till(quiet), now) - chosen[quiet]!.at < DAY) quiet--;
        const most = longest(chosen.slice(quiet));
        return {
            least: now < until + 30 * DAY ? least : '30 days',
            most:
                now < until || seenGone === null || now < Math.max(seenGone, until) + 30 * DAY
                    ? most
                    : '30 days',
        };
    }

    let past: Past[] = [];
    const start = await versionRow(await currentOf(file));
    let present: Present = {
        id: start.id,
        object: start.objectId!,
        since: start.readyAt!.getTime(),
        whose: first.userId,
        protectedUntil: 0,
        counted: setting.on,
    };
    let saved = false;
    /* Once a version of it was made or kept by a server set to keep more, a file does. */
    const keepsMore = (begun = false) =>
        setting.on || begun || present.counted || past.some((v) => v.counted);
    /* From then on the one from before goes by the same rule, guarded from when it was replaced. */
    function adopted() {
        for (const v of past) {
            if (v.counted) continue;
            v.protectedUntil = Math.max(v.protectedUntil, v.replaced + 30 * DAY);
            v.counted = true;
        }
    }

    if (kind === 'at a thousand') {
        const old = await saveOver(drives, file);
        const at = (i: number) => now - 20 * DAY + i * 23 * 60_000 + 10 * 60_000;
        // How long each was the file, no two the same.
        const stood = Array.from(
            { length: THOUSAND },
            (_, i) => 60_000 + ((i * 7919) % 1009) * 977,
        );
        const many = await manyMore(start.id, THOUSAND - 6, (i) => ({
            readyAt: new Date(at(i) - stood[i]!),
            supersededAt: new Date(at(i)),
            guardUntil: i % 3 ? null : new Date(at(i) + 30 * DAY),
        }));
        past = many.map((id, i) => ({
            id,
            object: present.object,
            since: at(i) - stood[i]!,
            replaced: at(i),
            protectedUntil: i % 3 ? 0 : at(i) + 30 * DAY,
            counted: true,
        }));
        const row = await versionRow(start.id);
        past.push({ ...present, replaced: row.supersededAt!.getTime() });
        const top = await versionRow(old);
        present = { ...present, id: old, object: top.objectId!, since: top.readyAt!.getTime() };
        saved = true;
    }

    const log: string[] = [];
    const name = (id: string) => id.slice(0, 6);
    async function check(mustGo: Past[], mayGo: Past[] = mustGo) {
        const there = new Set((await earlierOf(file)).map((v) => v.id));
        const told = `seed ${seed}, ${kind}:\n${log.slice(-12).join('\n')}`;
        const lost = past.filter((v) => !there.has(v.id) && !mayGo.includes(v));
        const left = past.filter((v) => there.has(v.id) && mustGo.includes(v));
        expect({ lost: lost.map((v) => v.id), left: left.map((v) => v.id) }, told).toEqual({
            lost: [],
            left: [],
        });
        past = past.filter((v) => there.has(v.id));
        // And nothing that nobody made.
        expect(past.length, told).toBe(there.size);
        expect(await currentOf(file), told).toBe(present.id);
    }

    /*
     * `by` has replaced the present one by `id`, and the limit of a thousand is kept to. `begun`: by a server set
     * to keep more, whatever the one that finished it is set to.
     */
    async function replaced(
        by: string,
        id: string,
        whose: string,
        from: string | null,
        begun = false,
    ) {
        const row = await versionRow(id);
        const at = (await versionRow(present.id)).supersededAt!.getTime();
        expect(Math.abs(at - (now + Date.now() - set))).toBeLessThan(60_000);
        const keeps = keepsMore(begun);
        if (keeps) adopted();
        const days = present.whose !== by ? 30 : at - present.since >= DAY ? 7 : 0;
        const guard = Math.max(present.protectedUntil, keeps && days ? at + days * DAY : 0);
        const others = past.filter((v) => v.id !== id);
        past.push({ ...present, replaced: at, protectedUntil: guard, counted: keeps });
        const again = past.find((v) => v.id === id);
        past = past.filter((v) => v.id !== id);
        present = {
            id,
            object: row.objectId!,
            // What was the file before counts from then: longer, never shorter.
            since: again?.since ?? row.readyAt!.getTime(),
            whose,
            protectedUntil: again?.protectedUntil ?? 0,
            counted: keeps,
        };
        // By the rule from before there is one, what was just replaced.
        if (!keeps) return check(others);
        saved = true;
        const gone: Past[] = [];
        for (
            let left = past;
            left.length > THOUSAND;
            left = past.filter((v) => !gone.includes(v))
        ) {
            const newest = newestOf(past);
            const turn = goesNext(
                left.filter((v) => v !== newest && v.id !== from),
                at,
            );
            if (!turn) break;
            gone.push(turn);
        }
        await check(gone);
    }

    /* Null where the drive has no room for it. */
    const roomFor = (saving: Promise<string>) =>
        saving.catch((error: unknown) => {
            if (error instanceof Error && error.message === 'over-quota') return null;
            throw error;
        });

    const actions = {
        async save() {
            const by = pick(writers);
            const begun = setting.on;
            // The setting may be another by the time it is finished.
            const turn = before && !below(4);
            const between = () => {
                if (turn) setting.on = !setting.on;
            };
            const id = await roomFor(saveOver(drives, file, by, undefined, between));
            log.push(`save by ${name(by)}: ${id ? 'done' : 'no room'}, ${begun} to ${setting.on}`);
            if (id) await replaced(by, id, by, null, begun);
        },
        async session() {
            const by = pick(writers);
            const session = randomUUID();
            const begun = setting.on;
            const one = await roomFor(saveOver(drives, file, by, { id: session, amends: null }));
            log.push(`a session of ${name(by)}, ${begun}`);
            if (!one) return;
            await replaced(by, one, by, null, begun);
            for (let i = below(3); i > 0; i--) {
                if (before && below(2)) setting.on = !setting.on;
                // The session's own version goes, and no other does.
                const id = await roomFor(
                    saveOver(drives, file, by, { id: session, amends: present.id }),
                );
                if (!id) return;
                log.push(`and again, ${setting.on}`);
                const keeps = keepsMore();
                if (keeps) adopted();
                saved ||= keeps;
                const row = await versionRow(id);
                present = {
                    ...present,
                    id,
                    object: row.objectId!,
                    since: row.readyAt!.getTime(),
                    counted: keeps,
                };
                await check([]);
            }
            // Nobody saves for a while: what a session took along, or didn't, is as old as it needs to be.
            if (before && below(2)) {
                now += 40 * DAY;
                await setClock(new Date(now));
                set = Date.now();
                await actions.worker();
            }
        },
        async turn() {
            if (before) setting.on = !setting.on;
            log.push(`the setting is ${setting.on}`);
            await check([]);
        },
        async restore() {
            if (!past.length) return;
            const by = pick(writers);
            const from = pick(past);
            // What was copied for the start has no record of its own to open.
            if (kind === 'at a thousand' && from.object === start.objectId && from.id !== start.id)
                return;
            log.push(`restore of ${name(from.id)} by ${name(by)}`);
            const id = await roomFor(restore(drives, file, from.id, by));
            if (id) await replaced(by, id, by, from.id);
        },
        async swap() {
            if (!past.length) return;
            const by = pick(writers);
            const from = pick(past);
            log.push(`old restore of ${name(from.id)} by ${name(by)}`);
            const done = await drive.restoreVersion(workspaceId, from.id, by);
            expect(done.status).toBe('ok');
            await replaced(by, from.id, by, from.id);
        },
        async byHand() {
            if (!past.length) return;
            const one = pick(past);
            log.push(`${name(one.id)} deleted`);
            await drive.discardVersion(workspaceId, one.id, first.userId);
            await check([one]);
        },
        async choose() {
            const keep = pick(['30 days', '1 year', '10 years'] as const);
            log.push(`keeps ${keep}`);
            await db.transaction((tx) => setVersionTime(tx, workspaceId, keep));
            if (chosen.at(-1)!.keep !== keep) chosen.push({ keep, at: now });
            await check([]);
        },
        async plan() {
            // Billing hears that it ended, or there is one again, which ends by itself where nobody says more.
            if (until === null && below(3)) return;
            if (planned() && below(2)) {
                until = now;
                log.push('plan ended');
                await pays(null);
            } else {
                await plan(now + (1 + below(900)) * DAY, own || below(3) > 0);
                log.push(`plan until ${new Date(until!).toISOString()}, paid ${paid}`);
            }
            seenGone = null;
            await check([]);
            if (below(2)) await actions.worker();
        },
        async worker() {
            log.push('worker');
            await judged(clearEarlierVersions(120_000));
        },
        async endsMeanwhile() {
            if (!planned()) return;
            log.push('worker, and the plan ends before it has the drive');
            let work: ReturnType<typeof clearEarlierVersions> | undefined;
            let [over, met] = [false, false];
            await db.transaction(async (tx) => {
                await drive.lockWorkspace(tx, workspaceId);
                work = clearEarlierVersions(120_000).finally(() => (over = true));
                met = await waited(() => over);
                await pays(null);
            });
            [until, seenGone] = [now, null];
            // It had nothing to ask of the drive, and was gone before the plan was.
            await (met ? judged(work!) : check([]));
        },
    };
    async function judged(work: ReturnType<typeof clearEarlierVersions>) {
        const result = await work;
        if (until !== null && !planned() && past.some((v) => now - v.replaced > 30 * DAY))
            seenGone ??= now;
        const { least, most } = stays();
        const goes = (keep: Keep, at: number) => {
            const old = tooOld(past, at, keep);
            const rest = past.filter((v) => !old.includes(v));
            return saved && planned() && paid
                ? [...old, ...tooLarge(rest, present, at, share)]
                : old;
        };
        expect(result.failed).toBe(0);
        // It may have come to one that turned as old as that while it was at it.
        await check(goes(most, now), goes(least, now + Date.now() - set));
        saved = false;
        expect(await drive.auditUsage()).toEqual([]);
    }
    const wait = () => {
        const spans = [HOUR / 60, HOUR, 5 * HOUR, DAY, 4 * DAY, 20 * DAY, 70 * DAY];
        // Where the size counts, saves have to come within the days that something is guarded for.
        return Math.floor(pick(own || kind === 'by age' ? spans : spans.slice(0, 5)) * next());
    };
    const often = ['save', 'save', 'save', 'save', 'worker', 'worker', 'worker'] as const;
    const rare = [
        'session',
        'restore',
        'swap',
        'byHand',
        'choose',
        'plan',
        'endsMeanwhile',
    ] as const;
    const all = [...often, ...rare, ...(before ? (['turn', 'session'] as const) : [])];
    for (let step = 0; step < steps; step++) {
        now += wait() + 5_000;
        await setClock(new Date(now));
        set = Date.now();
        log.push(new Date(now).toISOString());
        await actions[pick(all)]();
        // What a step took is time gone by in the database as well.
        now += Date.now() - set;
    }
    return { left: past.length, now };
}

const runs = Number(process.env.KEEP_VERSIONS_RUNS ?? 12);
const from = Number(process.env.KEEP_VERSIONS_SEED ?? 1);
test.each(
    Array.from(
        { length: runs },
        (_, index) => [from + index, KINDS[index % KINDS.length]!] as const,
    ),
)(
    'whatever happens, a file has the versions the table says: %i, %s',
    async (seed, kind) => {
        await run(seed, kind, 50);
    },
    120_000,
);
