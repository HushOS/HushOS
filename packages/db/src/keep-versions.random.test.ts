import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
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
    billingHears,
    chargedAgain,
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
import { account, driveOf, holdKey, rowOf, type Item } from '../test/kept-device';
import { add, dueAgain, familyWith, owed, save, storageOf, told, type Place } from '../test/space';
import { clearEarlierVersions } from './clear-versions';
import { db } from './client';
import * as drive from './drive';
import { setVersionTime } from './earlier-versions';
import { makeRoom } from './make-room';
import { driveObjects, driveUploads, driveVersionSettings, workspaceStorage } from './schema';
import { tellOfEndedPlans, type VersionNotice } from './version-notices';

/*
 * What happens to a file in any order: saves by two people, restores of both kinds, versions deleted by hand, the
 * time chosen, plans that end by themselves or as billing ends them, also while the worker is at it, and that come
 * back, or give storage again for a few days that the worker never sees, billing that hears of an end late, the email about it, which goes out late or not at all for a while, the
 * setting turned on and off between two saves and in the middle of one, and a worker that comes when it does; and in
 * a drive or a family's pool that is full, other files that come and go, what each upload is told, and room made for
 * them. After each step the versions that are left are held against the table of docs/version-history-design.md
 * section 1, written here a second time in the plainest way and from nothing of the code it checks: what must be there
 * is, what must be gone is.
 *
 * KEEP_VERSIONS_RUNS=2000 for a long run, KEEP_VERSIONS_SEED for the first of its seeds.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SIZE = 1_048_576n;
const GIB = 1n << 30n;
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
/*
 * And those that go while `over` says there are too many bytes of earlier versions: at a file's share of the drive, or
 * to make room in it. The bytes of a restored version are there once. `stays`: which never go for this.
 */
type Sizes = ReadonlyMap<string, bigint>;
function takesOff(
    past: Past[],
    present: Present,
    now: number,
    sizes: Sizes,
    over: (earlier: bigint) => boolean,
    stays: (v: Past) => boolean,
    next: (may: Past[], now: number) => Past | undefined = goesNext,
) {
    const left = [...past];
    const gone: Past[] = [];
    const objects = () => new Set(left.map((v) => v.object).filter((o) => o !== present.object));
    while (over([...objects()].reduce((sum, object) => sum + sizes.get(object)!, 0n))) {
        const stuck = new Set(left.filter(stays).map((v) => v.object));
        // The bytes go with the last version that has them: that one says when it is their turn.
        const turns = [...objects()]
            .filter((object) => !stuck.has(object))
            .map((object) => {
                const those = left.filter((v) => v.object === object);
                let last = those[0]!;
                for (let rest = those; rest.length; rest = rest.filter((v) => v !== last))
                    last = next(rest, now)!;
                return last;
            });
        const turn = turns.length ? next(turns, now) : undefined;
        if (!turn) break;
        for (const v of left.filter((each) => each.object === turn.object)) {
            gone.push(v);
            left.splice(left.indexOf(v), 1);
        }
    }
    return gone;
}

async function sizeOf(objectId: string) {
    const [object] = await db
        .select({ size: driveObjects.ciphertextSize })
        .from(driveObjects)
        .where(eq(driveObjects.id, objectId));
    return object!.size;
}
const newestOfAny = (past: Past[]) => (past.length ? newestOf(past) : null);
function tooLarge(past: Past[], present: Present, now: number, share: bigint, sizes: Sizes) {
    const newest = newestOfAny(past);
    const stays = (v: Past) => v === newest || v.protectedUntil > now;
    return takesOff(past, present, now, sizes, (earlier) => earlier > share, stays);
}
const longestAgo = (may: Past[]) =>
    may.length ? may.reduce((a, b) => (b.replaced < a.replaced ? b : a)) : undefined;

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
    'in a full drive, a person’s own drive',
    'in a full pool',
] as const;
type Kind = (typeof KINDS)[number];

async function run(seed: number, kind: Kind, steps: number) {
    const { below, next, pick } = dice(seed);
    let now = Date.UTC(2016, below(12), 1 + below(28), below(24), below(60));
    await setClock(new Date(now));
    /* When the clock was set to `now`: it goes on from there. */
    let set = Date.now();
    async function goOn(time: number) {
        now += time;
        await setClock(new Date(now));
        set = Date.now();
    }
    const own = kind.endsWith('own drive');
    const before = kind.startsWith('from before');
    setting.on = !before;
    const people = [await account(), await account()];
    const [first, second] = people as [(typeof people)[0], (typeof people)[0]];
    let workspaceId = first.workspaceId;
    let groupId = '';
    if (own) await holdOwnWorkspace(first);
    else {
        if (kind === 'in a full pool') {
            // A file of her own is in the pool as well, and counts as a GiB there.
            await holdOwnWorkspace(first);
            const hers = driveOf(first.workspaceId, first.userId);
            await hers.file(await hers.root());
        }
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
    /* A full drive has 8 files' worth of space and 20 more on a plan, a family's pool just those; files are of 1 to 3. */
    const full = kind.startsWith('in a full');
    const pool = kind === 'in a full pool';
    const unit = pool ? GIB / 4n : SIZE;
    const base = full ? 8n * unit : 1n << 40n;
    const share = kind === 'by size' || (before && !own) || full ? room * unit : 1n << 40n;
    const tenth = full && own ? (base + share * 10n) / 10n : share;
    let until: number | null = null;
    /* Whether its first payment is in, without which it gives no space. */
    let paid = true;
    let everPaid = false;
    /* Whether billing has heard that it ended, where it did by itself: nobody is told before. */
    let heard = false;
    const pays = (to: { until: Date; quotaBytes: bigint; unpaid: boolean } | null) =>
        own ? personPays(first.userId, to) : familyPays(groupId, to);
    async function plan(to: number, isPaid = true) {
        [until, paid, heard] = [to, isPaid, false];
        everPaid ||= isPaid;
        await pays({ until: new Date(to), quotaBytes: share * 10n, unpaid: !paid });
    }
    const planned = () => until !== null && now < until;
    await db.update(workspaceStorage).set({ baseQuotaBytes: 0n });
    if (own) await db.update(workspaceStorage).set({ baseQuotaBytes: base });
    if (!own || below(3)) await plan(now + 4000 * DAY);

    const top = await drives.root();
    const file: Item = await (await drives.upload({ into: top, size: unit })).finish();
    const chosen: { keep: Keep; at: number }[] = [{ keep: '1 year', at: -Infinity }];
    /* When the owner, or whoever manages the family, had been told of the last plan's end, or there was nothing to tell. */
    let told: number | null = null;
    /* So 30 days later the plan counts no more, `then`. Never where nobody was told. */
    const letGo = (then = now) =>
        until !== null && !planned() && told !== null && then >= Math.max(told, until) + 30 * DAY;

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
            // It may be let go while the worker is at it.
            least: letGo(now + Date.now() - set) ? '30 days' : least,
            most: letGo() ? '30 days' : most,
        };
    }

    /* Whether the last email there was to send failed: it isn't tried again at once. */
    let failedOnce = false;
    let past: Past[] = [];
    const start = await versionRow(await currentOf(file));
    const sizes = new Map([[start.objectId!, unit]]);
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
        sizes.set(top.objectId!, unit);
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

    /* The other files of a full drive, that have no earlier versions. */
    const others: { item: Item; size: bigint }[] = [];
    const some = () => (full ? BigInt(1 + below(3)) * unit : unit);
    const files = () => others.reduce((sum, { size }) => sum + size, sizes.get(present.object)!);
    const stored = () =>
        [...new Set([...past, present].map((v) => v.object))].reduce(
            (sum, object) => sum + sizes.get(object)!,
            others.reduce((sum, { size }) => sum + size, 0n),
        );
    /* So many bytes as the drive counts them: a pool in whole GiB, its folders' and Ana's own, which are one. */
    const inGib = (bytes: bigint) => ((bytes + GIB - 1n) / GIB) * GIB;
    const taken = (bytes: bigint) => (pool ? inGib(bytes) + GIB : bytes);
    const allowance = () => (planned() && paid ? share * 10n : 0n) + (own ? base : 0n);
    /* What no room is made below: a person's plan goes on counting until it is let go. A family's space ends with it. */
    const spaceKept = () => {
        if (own) return everPaid && !letGo() ? base + share * 10n : base;
        return planned() && paid ? share * 10n : null;
    };
    /* The room that is owed, and the largest upload that waits for it. */
    let owing: { to: bigint; wanted: { size: bigint; at: number } | null } | null = null;
    function owe(to: bigint, size: { of: bigint; waits: boolean }) {
        const before = owing?.wanted ?? null;
        const larger = before && now - before.at <= HOUR && before.size > size.of;
        const asks = larger ? before : { size: size.of, at: now };
        // What waited for as much as came in now waits no more.
        const waits = before && before.size > size.of ? before : null;
        owing = {
            to: owing && owing.to > to ? owing.to : to,
            wanted: size.waits ? asks : waits,
        };
    }
    /* Uploads that were told to wait, and may ask again. */
    const waiting: bigint[] = [];
    /* What an upload of so many bytes is told, and who owes room from then on. */
    function saysTo(size: bigint) {
        const kept = spaceKept();
        if (size <= allowance() - taken(stored())) return 'done';
        if (kept === null || size > allowance() - taken(files())) return 'over-quota';
        const waits = size > 2n * kept - taken(stored());
        owe(kept, { of: size, waits });
        if (waits) waiting.push(size);
        return waits ? 'making-room' : 'done';
    }
    const restores = (from: Past) => {
        const grows = sizes.get(from.object)! - sizes.get(present.object)!;
        const fits =
            grows <= 0n ||
            grows <= allowance() - taken(stored()) ||
            grows <= allowance() - taken(files());
        return fits || spaceKept() === null ? 'done' : 'over-quota';
    };
    /* What goes to make room, if the worker has the drive at `at`. */
    function makesRoom(at: number): Past[] {
        const kept = spaceKept();
        if (!owing || kept === null) return [];
        const keep = owing.to > kept ? owing.to : kept;
        const all = (earlier: bigint) => taken(files() + earlier);
        const newest = newestOfAny(past);
        const oldest = takesOff(
            past,
            present,
            at,
            sizes,
            (earlier) => all(earlier) > keep,
            (v) =>
                !v.counted || v.protectedUntil > at || (v === newest && at - v.replaced < 7 * DAY),
            longestAgo,
        );
        const { wanted } = owing;
        const waits = wanted && at - wanted.at <= HOUR ? wanted.size : null;
        const fits = (size: bigint) =>
            pool ? all(0n) + size < allowance() + GIB : size <= allowance() - files();
        if (waits === null || !fits(waits)) return oldest;
        const rest = past.filter((v) => !oldest.includes(v));
        const more = (earlier: bigint) => all(earlier) + waits > 2n * keep;
        return [...oldest, ...takesOff(rest, present, at, sizes, more, (v) => !v.counted)];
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
        sizes.set(row.objectId!, await sizeOf(row.objectId!));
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

    /* Null where the drive has no room for it, or not yet: in a full one, exactly where it should have none. */
    async function roomFor<T>(says: string, saving: Promise<T>) {
        let said = 'done';
        const done = await saving.catch((error: unknown) => {
            said = error instanceof Error ? error.message : '';
            if (said === 'over-quota' || said === 'making-room') return null;
            throw error;
        });
        if (full) expect(said, `seed ${seed}, ${kind}:\n${log.slice(-12).join('\n')}`).toBe(says);
        return done;
    }

    const actions = {
        async save() {
            const by = pick(writers);
            const begun = setting.on;
            // The setting may be another by the time it is finished.
            const turn = before && !below(4);
            const between = () => {
                if (turn) setting.on = !setting.on;
            };
            const size = some();
            const says = saysTo(size);
            const id = await roomFor(says, saveOver(drives, file, by, undefined, between, size));
            log.push(`save by ${name(by)}: ${id ? 'done' : 'no room'}, ${begun} to ${setting.on}`);
            if (id) await replaced(by, id, by, null, begun);
        },
        async session() {
            const by = pick(writers);
            const session = randomUUID();
            const begun = setting.on;
            const one = await roomFor(
                saysTo(unit),
                saveOver(drives, file, by, { id: session, amends: null }, undefined, unit),
            );
            log.push(`a session of ${name(by)}, ${begun}`);
            if (!one) return;
            await replaced(by, one, by, null, begun);
            for (let i = below(3); i > 0; i--) {
                if (before && below(2)) setting.on = !setting.on;
                // The session's own version goes, and no other does.
                const id = await roomFor(
                    saysTo(unit),
                    saveOver(
                        drives,
                        file,
                        by,
                        { id: session, amends: present.id },
                        undefined,
                        unit,
                    ),
                );
                if (!id) return;
                log.push(`and again, ${setting.on}`);
                const keeps = keepsMore();
                if (keeps) adopted();
                saved ||= keeps;
                const row = await versionRow(id);
                sizes.set(row.objectId!, unit);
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
                await goOn(40 * DAY);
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
            const id = await roomFor(restores(from), restore(drives, file, from.id, by));
            if (id) await replaced(by, id, by, from.id);
        },
        async swap() {
            if (!past.length) return;
            const by = pick(writers);
            const from = pick(past);
            log.push(`old restore of ${name(from.id)} by ${name(by)}`);
            const says = full ? restores(from) : 'done';
            const done = await drive.restoreVersion(workspaceId, from.id, by);
            expect(done.status).toBe(says === 'done' ? 'ok' : says);
            if (done.status !== 'ok') return;
            await replaced(by, from.id, by, from.id);
        },
        async byHand() {
            if (!past.length) return;
            const one = pick(past);
            log.push(`${name(one.id)} deleted`);
            await drive.discardVersion(workspaceId, one.id, first.userId);
            await check([one]);
        },
        async choose(keep: Keep = pick(['30 days', '1 year', '10 years'] as const)) {
            log.push(`keeps ${keep}`);
            await db.transaction((tx) => setVersionTime(tx, workspaceId, keep));
            if (chosen.at(-1)!.keep !== keep) chosen.push({ keep, at: now });
            await check([]);
        },
        async plan() {
            // Billing hears that it ended, or there is one again, which ends by itself where nobody says more.
            if (until === null && below(3)) return;
            if (planned() && below(2)) {
                [until, heard] = [now, true];
                log.push('plan ended');
                await pays(null);
            } else {
                // One of a few days ends by itself before anything else is said of it.
                const lasts = (1 + below(pick([10, 900]))) * DAY;
                await plan(now + lasts, own || below(3) > 0);
                log.push(`plan until ${new Date(until!).toISOString()}, paid ${paid}`);
            }
            told = null;
            await check([]);
            // The job comes every quarter of an hour, so it has seen a plan that was never paid for.
            if (!paid) await actions.mail();
            // A short one, seen to its end: nobody is told before billing hears of it.
            if (until! > now && until! - now <= 10 * DAY && below(2)) {
                if (!below(3)) await actions.choose('30 days');
                await goOn(until! - now + HOUR);
                log.push('it is over');
                for (let i = 0; i < 3; i++) {
                    await actions.mail(i > 0);
                    await goOn(HOUR + below(DAY));
                }
            }
            if (below(2)) await actions.worker();
        },
        async givesAgain() {
            // One that isn't paid, and gives storage again for some days while the worker is away: another end, whoever
            // was told of the last.
            const days = () => (1 + below(5)) * DAY;
            await plan(now + days());
            for (const again of [false, true]) {
                if (again) {
                    until = now + days();
                    await chargedAgain(new Date(until));
                }
                await goOn(until! - now + HOUR);
                await billingHears('unpaid');
                [heard, told, failedOnce] = [true, null, false];
                log.push(`unpaid since ${new Date(until!).toISOString()}`);
                await check([]);
                for (let i = below(3); i > 0; i--) {
                    await actions.mail(false);
                    await goOn(HOUR + below(DAY));
                }
            }
            if (below(2)) await actions.worker();
        },
        async again() {
            const [size] = waiting.splice(below(waiting.length), 1);
            if (size) await actions.another(size);
        },
        async another(size = some()) {
            const by = pick(writers);
            const says = saysTo(size);
            log.push(`another file of ${size / unit}: ${says}`);
            const begun = drives.upload({ into: top, size }, by);
            const item = await roomFor(
                says,
                begun.then((upload) => upload.finish()),
            );
            if (item) others.push({ item, size });
            await check([]);
        },
        async oneLess() {
            const [one] = others.splice(below(others.length), 1);
            if (!one) return;
            log.push(`the file of ${one.size / unit} is deleted`);
            const which = { workspaceId, nodeId: one.item.id, writer: first.userId };
            await drive.trashNode(which);
            expect((await drive.purgeNode(which)).status).toBe('ok');
            await check([]);
        },
        async makeRoom() {
            log.push(`makes room: ${stored() / unit} there, ${files() / unit} of files`);
            // Whenever it looks: that it waits for an hour where it can do nothing is no matter here.
            await dueAgain();
            const goes = makesRoom(now);
            const result = await makeRoom(120_000);
            expect(result).toMatchObject({ failed: 0, wrong: 0, counted: 0 });
            // It may have come to one whose protection ended while it was at it.
            const late = makesRoom(now + Date.now() - set);
            const both = goes.filter((v) => late.includes(v));
            await check(both, [...goes, ...late]);
            // Whatever waited had its turn, and asks again if it still does.
            if (owing && spaceKept() !== null) owing.wanted = null;
            // Nobody owes any once there was nothing to do.
            if (owing && spaceKept() !== null && !goes.length && !late.length) {
                const over = pool
                    ? null
                    : stored() - (owing.to > spaceKept()! ? owing.to : spaceKept()!);
                if ((await owed()).length === 0) owing = null;
                else if (over !== null) expect(over > 0n).toBe(true);
            }
            expect(await drive.auditUsage()).toEqual([]);
        },
        async worker() {
            log.push('worker');
            await judged(clearEarlierVersions(120_000));
        },
        async mail(hears = !below(2)) {
            const down = !below(3);
            if (!planned() && hears) {
                // Closed, or not paid: it is over either way. And closed later, which changes nothing.
                await billingHears(pick(['ended', 'unpaid']));
                heard = true;
            }
            const out: VersionNotice[] = [];
            const done = await tellOfEndedPlans({
                send: async (notice) => {
                    if (down) throw new Error('The provider is down.');
                    if (notice.kind === (own ? 'own' : 'family')) out.push(notice);
                },
            });
            log.push(`mail: ${down ? 'down' : done.sent}, told ${told}`);
            const said = `seed ${seed}, ${kind}:\n${log.slice(-12).join('\n')}`;
            const owes = until !== null && !planned() && heard && told === null;
            // Only what a file that keeps more has can go, and what was chosen may be no longer than without a plan.
            const { least, most } = stays();
            const any = past.some((v) => v.counted) && most !== '30 days';
            const some = any && least !== '30 days';
            if (owes && !any) told = now;
            // One that failed is tried again later, and a new end is told from the first.
            else if (owes && out.length) told = now;
            else expect(out, said).toEqual([]);
            if (owes && some && !down && !failedOnce) expect(out, said).toHaveLength(1);
            // Changed twice within a day, either may count: then it says itself which did.
            if (owes && any && !some && !out.length) {
                const its = own
                    ? eq(driveVersionSettings.workspaceId, workspaceId)
                    : eq(driveVersionSettings.groupId, groupId);
                const [row] = await db.select().from(driveVersionSettings).where(its);
                if (row?.toldAt) told = now;
            }
            failedOnce = owes && told === null;
            for (const { deletedFrom } of out) {
                const named = deletedFrom.getTime() - now;
                expect(named, said).toBeGreaterThanOrEqual(30 * DAY);
                expect(named, said).toBeLessThan(30 * DAY + 60_000);
            }
            await check([]);
            // A full drive never waits long, but here it does: until what the plan gave counts no more.
            if (full && own && told !== null && !below(3)) {
                await goOn(31 * DAY);
                log.push('31 days on');
                await check([]);
            }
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
            [until, told, heard] = [now, null, true];
            // It had nothing to ask of the drive, and was gone before the plan was.
            await (met ? judged(work!) : check([]));
        },
    };
    async function judged(work: ReturnType<typeof clearEarlierVersions>) {
        const result = await work;
        const { least, most } = stays();
        const goes = (keep: Keep, at: number) => {
            const old = tooOld(past, at, keep);
            const rest = past.filter((v) => !old.includes(v));
            return saved && planned() && paid
                ? [...old, ...tooLarge(rest, present, at, tenth, sizes)]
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
        const long = (own && !full) || kind === 'by age';
        return Math.floor(pick(long ? spans : spans.slice(0, 5)) * next());
    };
    const often = ['save', 'save', 'save', 'save', 'worker', 'worker', 'worker'] as const;
    const rare = [
        'session',
        'restore',
        'swap',
        'byHand',
        'choose',
        'plan',
        'mail',
        'mail',
        'endsMeanwhile',
        'givesAgain',
    ] as const;
    const ofRoom = [
        'save',
        'another',
        'another',
        'again',
        'oneLess',
        'makeRoom',
        'makeRoom',
        'makeRoom',
    ] as const;
    const all = [
        ...often,
        ...rare,
        ...(before ? (['turn', 'session'] as const) : []),
        ...(full ? ofRoom : []),
    ];
    for (let step = 0; step < steps; step++) {
        await goOn(wait() + 5_000);
        log.push(new Date(now).toISOString());
        await actions[pick(all)]();
        // What a step took is time gone by in the database as well.
        now += Date.now() - set;
    }
    return { left: past.length, now };
}

/*
 * Moves within a full pool, between Ana's own files and the folder, that begin and end with anything in between:
 * saves by two people, versions deleted, the switch turned, room made, others let in. After each step the sums are
 * held against the rows, worked out here once more: a move never lands on room that it hasn't, nothing is let in past
 * twice the space, and a protected version goes only for somebody who waits.
 */
async function moves(seed: number, steps: number) {
    const { below, pick } = dice(seed);
    await setClock(new Date(Date.UTC(2016, below(12), 1)));
    setting.on = true;
    const { ana, ben, folder } = await familyWith(10n * GIB);
    const unit = GIB / 4n;
    const places = [ana, folder];
    const files: { at: Place; item: Item }[] = [];
    type Open = {
        upload: Awaited<ReturnType<Place['upload']>>;
        of: (typeof files)[number];
        to: Place;
        size: bigint;
        frees: bigint;
        reserved: bigint;
        seq: number;
    };
    const open: Open[] = [];
    const waiting: bigint[] = [];
    let asked = false;
    const log: string[] = [`seed ${seed}`];
    const said = () => log.slice(-14).join('\n');

    const versionsOf = async ({ id }: Item) =>
        (
            await db.execute<{ object: string; bytes: string; now: boolean; guarded: boolean }>(sql`
                select v.object_id as object, o.ciphertext_size::text as bytes, n.current_version_id = v.id as now,
                       v.superseded_at is not null and v.guard_until > now() as guarded
                from file_versions v join drive_objects o on o.id = v.object_id join drive_nodes n on n.id = v.node_id
                where v.node_id = ${id} and v.status = 'ready'`)
        ).rows;
    const bytesOf = async (item: Item) =>
        [
            ...new Map((await versionsOf(item)).map((v) => [v.object, BigInt(v.bytes)])).values(),
        ].reduce((a, b) => a + b, 0n);
    const nowOf = async (item: Item) => BigInt((await versionsOf(item)).find((v) => v.now)!.bytes);
    const guarded = async () => {
        let count = 0;
        for (const { item } of files)
            count += (await versionsOf(item)).filter((v) => v.guarded).length;
        return count;
    };
    const inGib = (bytes: bigint) => ((bytes + GIB - 1n) / GIB) * GIB;
    /* Stored and reserved of both, and the same as an upload into `to` is checked: Ana's own part to the byte. */
    async function sums(to: Place = folder) {
        const of = async (place: Place) => {
            const { usedBytes, reservedBytes } = await storageOf(place.workspaceId);
            return usedBytes + reservedBytes;
        };
        const [own, shared] = [await of(ana), await of(folder)];
        return { exact: own + shared, counted: inGib(shared) + (to === ana ? own : inGib(own)) };
    }
    /* What was let in, or not, is held to the space there is, or to twice that. */
    async function letIn(answer: string, to: Place, before: { exact: bigint }, size: bigint) {
        log.push(`${size / unit}: ${answer}, ${setting.on}`);
        expect(['done', 'over-quota', 'making-room'], said()).toContain(answer);
        if (answer === 'making-room') {
            expect(setting.on, said()).toBe(true);
            waiting.push(size);
            asked = true;
        }
        const after = await sums(to);
        if (answer !== 'done') expect(after.exact, said()).toBe(before.exact);
        else if (after.exact > before.exact)
            expect(after.counted <= (setting.on ? 20n : 10n) * GIB, said()).toBe(true);
    }
    const some = () => BigInt(1 + below(7)) * unit;
    const actions = {
        async file(size = some(), at = pick(places)) {
            const before = await sums();
            const upload = add(at, size).then((item) => files.push({ at, item }));
            await letIn(await told(upload), at, before, size);
        },
        async save() {
            if (!files.length) return;
            const [{ at, item }, size, before] = [pick(files), some(), await sums()];
            const by = at === folder ? pick([ana, ben]).userId : ana.userId;
            await letIn(await told(save(at, item, size, by)), at, before, size);
        },
        async again() {
            const [size] = waiting.splice(below(waiting.length), 1);
            if (size) await actions.file(size);
        },
        async begin() {
            const free = files.filter((file) => !open.some(({ of }) => of === file));
            if (!free.length) return;
            // One with a history sooner than not: that is what a move may lean on.
            const three = [pick(free), pick(free), pick(free)];
            const counts = await Promise.all(three.map(({ item }) => bytesOf(item)));
            const of = three[counts.indexOf(counts.reduce((a, b) => (a > b ? a : b)))]!;
            const to = of.at === ana ? folder : ana;
            const [now, frees, size] = [await nowOf(of.item), await bytesOf(of.item), some()];
            const moveOf = {
                workspaceId: of.at.workspaceId,
                nodeId: of.item.id,
                versionId: await currentOf(of.item),
            };
            const before = await sums();
            let upload: Open['upload'] | undefined;
            const begun = to.upload({ into: to.base, moveOf, size }, ana.userId);
            await letIn(
                await told(begun.then((made) => (upload = made))),
                to,
                before,
                size > now ? size - now : 0n,
            );
            if (!upload) return;
            const [row] = await db
                .select()
                .from(driveUploads)
                .where(eq(driveUploads.id, upload.uploadId));
            const reserved = row!.reservedBytes;
            const covered = setting.on ? now : frees;
            expect(reserved, said()).toBe(size > covered ? size - covered : 0n);
            const seq = row!.moveChangeSeq!;
            open.push({ upload, of, to, size, frees, reserved, seq });
        },
        async finish() {
            const [one] = open.splice(below(open.length), 1);
            if (!one) return;
            const { of, size, reserved } = one;
            const row = await rowOf(of.item.id);
            const frees = row.purgedAt ? 0n : await bytesOf(of.item);
            const before = await sums();
            const answer = await told(one.upload.finish());
            log.push(`a move of ${size / unit}, ${reserved / unit} reserved: ${answer}`);
            const fits = frees === one.frees || (setting.on && size - frees <= reserved);
            const stands = !row.purgedAt && row.changeSeq === one.seq;
            if (stands && fits) expect(answer, said()).toBe('done');
            if (!stands || (frees !== one.frees && size - frees > reserved))
                expect(answer, said()).toBe('move-stale');
            const after = await sums();
            expect(after.exact <= before.exact, said()).toBe(true);
            if (answer !== 'done') return;
            files.splice(files.indexOf(of), 1);
            files.push({ at: one.to, item: one.upload.item });
        },
        async discard() {
            if (!files.length) return;
            const { at, item } = open.length && below(4) ? pick(open).of : pick(files);
            const earlier = await earlierOf(item);
            if (!earlier.length) return;
            log.push('a version deleted');
            await drive.discardVersion(at.workspaceId, pick(earlier).id, ana.userId);
            // And what it took is somebody else's by the time a move ends.
            for (let i = below(4); i > 0; i--) await actions.file();
        },
        async turn() {
            setting.on = !setting.on;
            log.push(`the switch ${setting.on}`);
        },
        async worker() {
            const before = await guarded();
            await dueAgain();
            const done = await makeRoom(120_000);
            log.push(`the worker: ${done.purged} gone`);
            expect(done, said()).toMatchObject({ failed: 0, wrong: 0 });
            if (!asked) expect(await guarded(), said()).toBe(before);
            asked = false;
        },
    };
    const all = [
        ...(['file', 'save', 'save', 'save', 'save', 'save', 'again'] as const),
        ...(['begin', 'begin', 'begin', 'finish', 'discard', 'discard'] as const),
        ...(['turn', 'turn', 'worker'] as const),
    ];
    // Close to twice the space from the start, more often than not: a file that two people wrote over by turns.
    const turns = pick([0, 8, 12, 16]);
    if (turns) {
        const item = await add(folder, GIB);
        files.push({ at: folder, item });
        for (let i = 0; i < turns; i++) await save(folder, item, GIB, (i % 2 ? ana : ben).userId);
        log.push(`${turns} GiB protected`);
    }
    setting.on = below(3) > 0;
    for (let step = 0; step < steps; step++) {
        await actions[pick(all)]();
        expect(await drive.auditUsage(), said()).toEqual([]);
        let reserved = 0n;
        for (const place of places) reserved += (await storageOf(place.workspaceId)).reservedBytes;
        expect(reserved, said()).toBe(open.reduce((sum, one) => sum + one.reserved, 0n));
    }
    while (open.length) await actions.finish();
    // Whatever waits gets in within a few minutes, or is told that it doesn't fit.
    setting.on = true;
    for (const size of [unit, ...waiting]) {
        let answer = 'making-room';
        for (let minute = 0; minute < 3 && answer === 'making-room'; minute++) {
            await actions.worker();
            answer = await told(add(folder, size));
            asked ||= answer === 'making-room';
        }
        log.push(`at last ${size / unit}: ${answer}`);
        // Only what a link replaced could still be in its way, and there is none.
        expect(['done', 'over-quota'], said()).toContain(answer);
    }
}

const runs = Number(process.env.KEEP_VERSIONS_RUNS ?? 16);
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

test.each(Array.from({ length: Math.ceil(runs / 4) }, (_, index) => from + index))(
    'whatever happens, a move takes no room that isn’t its own: %i',
    async (seed) => {
        await moves(seed, 40);
    },
    120_000,
);
