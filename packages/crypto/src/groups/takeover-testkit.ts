import { ROOT } from '../account/device-record-testkit';
import { decode, encode } from '../primitives/keys';
import { createAreaLedger } from './area-ledger';
import {
    acceptedOf,
    CHECKED,
    history,
    mlDsaKeysOf,
    person,
    type History,
    type Person,
} from './group-testkit';
import { acceptRosters, pinAfter } from './group-trust';
import { groupKeyPair, openGroupKey, sameGroupKey } from './groups';
import { unwire, wire } from './roster-calls-testkit';
import {
    createGroupSession,
    type GroupHost,
    type GroupMessage,
    type GroupResults,
    type ListedSigner,
    type SealWire,
    type ServedChain,
    type SignedStatementWire,
} from './session-groups';

/*
 * Take-overs as each twin builds them (docs/groups-design.md 3.7), for the other to read: the twin of
 * crates/hushos-core/tests/common/takeovers.rs. The family: person 1 made it and manages it, person 3
 * manages it too, person 4 doesn't, and person 2 is the stand-in who takes over. What must come of
 * each is said here.
 */
const CALLS = [
    { name: 'everybody who manages', left: [], holders: [1, 2, 3] },
    { name: 'one of them has left', left: [3], holders: [1, 2] },
];
type Body = { takeover: SignedStatementWire; roster: SignedStatementWire; seals: SealWire[] };
type Doc = {
    family: { groupId: string } & Omit<ServedChain, 'successions'>;
    calls: { name: string; body: Body }[];
};

/* The family, `before` it names person 2, and the call of their browser with its list committed. */
export async function standIn(before: (h: History, one: Person) => unknown = () => {}) {
    const [one, two, three, four] = await Promise.all([1, 2, 3, 4].map((n) => person(n)));
    const h = await history('family', { format: 3 });
    const all = [
        one!.entry(['billing', 'members']),
        two!.entry([]),
        three!.entry(['members']),
        four!.entry([]),
    ];
    await h.roster(one!, all);
    await before(h, one!);
    h.policies = [{ name: 'standIn', value: two!.userId }];
    await h.roster(one!, all);
    const servedNow = () => ({
        rosters: h.rosters.map(wire),
        firstKeys: h.keys[0]!.publicKey,
        signerKeys: mlDsaKeysOf(one!, two!, three!, four!),
    });
    const served = servedNow();
    /* What happens in their browser while the new key is sealed, once. */
    let meanwhile: (() => unknown) | null = null;
    const worker = createGroupSession({
        unlocked: () => ({ userId: two!.userId, root: ROOT.slice(), keyVersion: 1 }),
        identity: () => ({ userId: two!.userId, served: two!.served, history: [] }),
        hybridKeys: () => ({
            signingKey: two!.signer.signingKey.slice(),
            mlDsaSecretKey: two!.signer.mlDsaSecretKey.slice(),
        }),
        asListed: async (_chain: unknown, sign: (signer: ListedSigner) => unknown) => {
            const happens = meanwhile;
            meanwhile = null;
            await happens?.();
            return sign({ keys: two!.signer, mlDsaPublicKey: two!.mlDsaPublicKey });
        },
        ledger: createAreaLedger(),
    } as unknown as GroupHost);
    let id = 0;
    const call = <K extends keyof GroupResults>(operation: K, input: unknown) =>
        worker.handle({ id: ++id, operation, input } as GroupMessage) as Promise<GroupResults[K]>;
    const pin = await pinAfter([], await acceptedOf(h, [one!, two!, three!, four!]), CHECKED);
    /* The family as it is now, committed there: after a lock as after an unlock. */
    const sync = async () => {
        worker.useSettings(two!.userId, { groups: { [h.groupId]: pin }, contacts: {} } as never);
        const accepted = await call('groupAccept', {
            userId: two!.userId,
            groupId: h.groupId,
            served: { ...servedNow(), successions: h.successions.map(wire) },
            record: null,
            checkedAt: CHECKED,
        });
        if (accepted.status !== 'accepted') throw new Error(accepted.status);
    };
    await sync();
    const kems = Object.fromEntries(
        [one!, three!].map((at) => [at.userId, at.served.kemPublicKey]),
    );
    const takeOver = (over: { kems?: Record<string, string>; left?: string[] } = {}) =>
        call('groupTakeover', { groupId: h.groupId, kems, ...over });
    const takeOverWhile = (happens: () => unknown) => {
        meanwhile = happens;
        return takeOver();
    };
    return {
        groupId: h.groupId,
        served,
        kems,
        takeOver,
        takeOverWhile,
        sync,
        forget: () => worker.forget(),
        nextList: () => h.roster(one!, all),
        nextKey: () => h.succession(one!),
        three: three!,
    };
}

export async function fixture(): Promise<Doc> {
    const { groupId, served, takeOver } = await standIn();
    const calls = [];
    for (const { name, left } of CALLS)
        calls.push({
            name,
            body: await takeOver({
                left: await Promise.all(left.map(async (n) => (await person(n)).userId)),
            }),
        });
    return { family: { groupId, ...served }, calls };
}

/* Each as any other member takes it, and the new key opened by everybody it has to reach. */
export async function check(doc: Doc) {
    if (doc.calls.map((at) => at.name).join() !== CALLS.map((at) => at.name).join())
        throw new Error('other calls than declared');
    const people = await Promise.all([1, 2, 3].map((n) => person(n)));
    for (const [at, { holders }] of CALLS.entries()) {
        const { name, body } = doc.calls[at]!;
        const after = await acceptRosters({
            groupId: doc.family.groupId,
            firstKeys: doc.family.firstKeys,
            anchor: 'created',
            pins: [],
            rosters: [...doc.family.rosters, body.roster].map(unwire),
            successions: [unwire(body.takeover)],
            mlDsaKeys: doc.family.signerKeys,
            me: { userId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', identities: [] },
            cache: null,
        });
        if (after.status !== 'accepted') throw new Error(`${name}: ${after.status}`);
        const managers = after.roster.members.filter((entry) => entry.roles.includes('members'));
        if (
            after.roster.rosterVersion !== 3 ||
            after.groupKeyVersion !== 2 ||
            managers.length !== 3
        )
            throw new Error(`${name}: another list`);
        const reached = [];
        for (const seal of body.seals) {
            const holder = people.find((one) => one.userId === seal.holderUserId) as Person;
            const seed = await openGroupKey(
                decode(seal.envelope),
                { ...seal, groupId: doc.family.groupId, sealerUserId: people[1]!.userId },
                {
                    chain: after,
                    sealerMlDsaPublicKey: people[1]!.mlDsaPublicKey,
                    reader: { userId: holder.userId, keyVersion: 1 },
                    holder: holder.secrets,
                },
            );
            if (!sameGroupKey((await groupKeyPair(seed, 'ml-dsa-65')).publicKey, after.groupKey))
                throw new Error(`${name}: the seal is of another key`);
            reached.push(holder.n);
        }
        if (encode(new Uint8Array(reached)) !== encode(new Uint8Array(holders)))
            throw new Error(`${name}: sealed to ${reached.join()}`);
    }
}
