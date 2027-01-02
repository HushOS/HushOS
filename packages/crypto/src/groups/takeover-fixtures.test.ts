import type { GroupPin } from '../trust/pins';
import { CHECKED } from './group-testkit';
import { acceptRosters, pinAfter } from './group-trust';
import { LATER_KIND } from '../protocol';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { decode } from '../primitives/keys';
import { NOT_THIS_ACCOUNT } from '../protocol';
import { groupKeySet, parseGroupTakeover } from './groups';
import { check, fixture, standIn } from './takeover-testkit';
import { unwire } from './roster-calls-testkit';

/* Written by crates/hushos-core/examples/takeover_fixtures.rs. */
const core = JSON.parse(
    readFileSync(new URL('../__fixtures__/core-takeovers.json', import.meta.url), 'utf8'),
);

test('a take-over the core built is taken here, and its key reaches everybody who manages', async () => {
    await expect(check(core)).resolves.toBeUndefined();
});

test('so is one this twin builds', async () => {
    await expect(check(await fixture())).resolves.toBeUndefined();
});

test('the family’s key never becomes a smaller one, whatever keys the stand-in has', async () => {
    const setOf = async (family: Awaited<ReturnType<typeof standIn>>) => {
        const { takeover } = await family.takeOver();
        const says = parseGroupTakeover(decode(takeover.statement));
        return groupKeySet({
            ed25519PublicKey: says.newEd25519PublicKey,
            mlDsaPublicKey: says.newMlDsaPublicKey,
        });
    };
    expect(await setOf(await standIn())).toBe('ml-dsa-65');
    const larger = await standIn(async (h, one) => {
        h.groupKeySet = 'ml-dsa-87';
        await h.succession(one);
    });
    expect(await setOf(larger)).toBe('ml-dsa-87');
});

test('nothing is given back while the key wouldn’t reach somebody who manages the family', async () => {
    const { takeOver, kems, three } = await standIn();
    const { [three.userId]: _, ...others } = kems;
    await expect(takeOver({ kems: others })).rejects.toThrow('couldn’t load everyone’s keys');
    // Another key than the one the list names is the server's word alone.
    await expect(
        takeOver({ kems: { ...kems, [three.userId]: Object.values(others)[0]! } }),
    ).rejects.toThrow();
    // Whoever takes over holds the new key, whatever is said of them.
    const { seals } = await takeOver({ left: ['00000002-ABCD-4abc-8abc-abcdefabcdef'] });
    expect(seals).toHaveLength(3);
    // Whoever left, however their id is written: no key of theirs is needed, and none is sealed to them.
    const without = await takeOver({ kems: others, left: [three.userId.toUpperCase()] });
    expect(without.seals.map((seal) => seal.holderUserId)).not.toContain(three.userId);
    expect(without.seals).toHaveLength(2);
});

test('nothing is given back once the family’s list or its key moved on, or the account was locked, while it was made', async () => {
    const following = 'does not follow the family’s member list';
    const list = await standIn();
    // Read again meanwhile, and nothing new.
    await expect(list.takeOverWhile(list.sync)).resolves.toBeDefined();
    const moved = async (change: () => Promise<unknown>) => {
        await change();
        await list.sync();
    };
    await expect(list.takeOverWhile(() => moved(list.nextList))).rejects.toThrow(following);
    // Its key replaced alone, and its list as it was.
    await expect(list.takeOverWhile(() => moved(list.nextKey))).rejects.toThrow(following);
    // Unlocked again with the same family: still not the session it was asked in.
    const locked = list.takeOverWhile(() => moved(async () => list.forget()));
    await expect(locked).rejects.toThrow(NOT_THIS_ACCOUNT);
});

test('asks for an update when a kind of key signed it that came after this app, and for none when it is broken', async () => {
    const { groupId, served, takeOver, nextKey } = await standIn();
    const body = await takeOver();
    const take = unwire(body.takeover);
    const list = unwire(body.roster);
    const family = (lists: (typeof take)[], successions: (typeof take)[], pins: GroupPin[] = []) =>
        acceptRosters({
            groupId,
            firstKeys: served.firstKeys,
            anchor: 'created',
            pins,
            rosters: [...served.rosters.map(unwire), ...lists],
            successions,
            mlDsaKeys: served.signerKeys,
            me: { userId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', identities: [] },
            cache: null,
        });
    const accept = (takeover: typeof take, roster: typeof take, ...others: (typeof take)[]) =>
        family([roster], [takeover, ...others]);
    expect(await accept(take, list)).toMatchObject({ status: 'accepted' });
    const byFamily = (signed: typeof take, length: number) => ({
        ...signed,
        signature: { ...signed.signature, mlDsa: new Uint8Array(length) },
    });
    const byMember = (signed: typeof take, length: number) => ({
        ...signed,
        signerSignature: new Uint8Array(length),
    });
    for (const change of [byFamily, byMember]) {
        await expect(accept(change(take, 5000), list)).rejects.toThrow(LATER_KIND);
        await expect(accept(take, change(list, 5000))).rejects.toThrow(LATER_KIND);
        await expect(accept(change(take, 10), list)).rejects.toThrow('does not hold');
        await expect(accept(take, change(list, 10))).rejects.toThrow('does not hold');
    }
    // Whatever other change comes beside it, before or after it by digest.
    const other = await takeOver();
    for (const one of [body, other]) {
        const signed = byMember(unwire(one.roster), 5000);
        await expect(accept(take, signed, unwire(other.takeover))).rejects.toThrow(LATER_KIND);
    }
    const byManager = await nextKey();
    const replaced = byMember(byManager, 5000);
    await expect(accept(replaced, list, byMember(take, 10))).rejects.toThrow(LATER_KIND);
    // The family's key replaced alone, and its new one known from another device.
    const alone = await family([], [byManager]);
    if (alone.status !== 'accepted') throw new Error(alone.status);
    const pins = [await pinAfter([], alone, CHECKED)];
    await expect(family([], [replaced], pins)).rejects.toThrow(LATER_KIND);
    const broken = family([], [byMember(byManager, 10)], pins);
    await expect(broken).rejects.toThrow('older member list');
    const parts = JSON.parse(new TextDecoder().decode(replaced.statement)) as unknown[];
    const tied = parts.lastIndexOf(2);
    for (let version = 3; version < 12; version++) {
        parts[tied] = version;
        const statement = new TextEncoder().encode(JSON.stringify(parts));
        const untied = { ...byMember(replaced, 10), statement };
        await expect(accept(untied, list)).rejects.toThrow('not tied');
        await expect(accept(untied, list, replaced)).rejects.toThrow(LATER_KIND);
    }
});
