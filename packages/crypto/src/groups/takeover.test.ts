import { describe, expect, test } from 'vitest';
import { metadataStatement, metadataStatements, signStatement } from '../primitives/signatures';
import {
    acceptedOf,
    AREA,
    GROUP,
    groupKeyAt,
    history,
    mlDsaKeysOf,
    person,
    standardAreas,
    succeed,
    type History,
    type Person,
} from './group-testkit';
import { checkNextTakeover, groupIntegrityOf, groupWriterTrust } from './group-trust';
import { rosterDigest, signGroupTakeover, type GroupRole } from './groups';

/*
 * What a take-over (docs/groups-design.md 3.7) doesn't do for the keys its list puts on the stand-in's
 * own entry: they stand there as the keys on anybody's entry do, on a list anybody signed. Which
 * take-overs hold at all is stand-in-cases.test.ts.
 */
const MANAGER: GroupRole[] = ['billing', 'members'];

async function people() {
    const [maya, sam, eve] = [await person(1), await person(2), await person(4)];
    return { maya, sam, eve, ...(await succeed(sam)) };
}
type People = Awaited<ReturnType<typeof people>>;

async function named({ maya, sam }: People) {
    const h = await history('family', { format: 3, areas: await standardAreas(3) });
    h.policies = [{ name: 'standIn', value: sam.userId }];
    await h.roster(maya, [maya.entry(MANAGER), sam.entry([])]);
    return h;
}

/* Sam takes over, signing with the keys the list names, and puts `now`'s on his entry. */
async function takesOver(h: History, { maya, sam }: People, now: Person) {
    const [old, next] = [h.keys.at(-1)!, await groupKeyAt(h.keys.length + 1)];
    h.successions.push(
        await signGroupTakeover(
            {
                groupId: h.groupId,
                oldVersion: h.keys.length,
                newVersion: h.keys.length + 1,
                oldEd25519PublicKey: old.publicKey.ed25519PublicKey,
                oldMlDsaPublicKey: old.publicKey.mlDsaPublicKey,
                newEd25519PublicKey: next.publicKey.ed25519PublicKey,
                newMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
                lastRosterVersion: h.rosters.length,
                lastRosterDigest: await rosterDigest(h.rosters.at(-1)!.statement),
                signerUserId: sam.userId,
            },
            next,
            sam.signer,
        ),
    );
    h.keys.push(next);
    h.policies = [{ name: 'standIn', value: 'none' }];
    await h.roster(sam, [maya.entry(MANAGER), { ...now.entry(['members']), userId: sam.userId }]);
}

describe('the keys a take-over puts on the stand-in’s entry', () => {
    /* What a reader makes of a record signed with `writer`'s keys, in the family's folder. */
    async function reads(
        h: History,
        p: People,
        writer: Person,
        over: Partial<Parameters<typeof groupWriterTrust>[0]>,
    ) {
        const chain = await acceptedOf(h, [p.maya, p.sam]);
        const said = {
            workspaceId: AREA,
            nodeId: '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e',
            kind: 'file' as const,
            metadataVersion: 1,
        };
        const envelope = new Uint8Array(96).fill(5);
        const trust = await groupWriterTrust({
            groupId: GROUP,
            areas: { [AREA]: 1 },
            reading: { status: 'accepted', chain },
            workspaceId: AREA,
            writerUserId: p.sam.userId,
            pinned: null,
            served: { ...writer.served },
            links: [],
            ...over,
        });
        const verdict = await groupIntegrityOf(
            () => metadataStatements(said, envelope),
            await signStatement(await metadataStatement(said, envelope), writer.signer.signingKey),
            trust,
            null,
        );
        return verdict.integrity;
    }

    test.each(['a take-over', 'a manager’s list'])(
        'are followed or warned about as after any change of keys: %s',
        async (by) => {
            const p = await people();
            const change = async (now: Person) => {
                const h = await named(p);
                if (by === 'a take-over') await takesOver(h, p, now);
                else
                    await h.roster(p.maya, [
                        p.maya.entry(MANAGER),
                        { ...now.entry([]), userId: p.sam.userId },
                    ]);
                return h;
            };
            const pinned = await p.sam.pinned();
            const newer = await change(p.next);
            // Whoever compared words with Sam follows his signed link to the new keys.
            expect(await reads(newer, p, p.next, { pinned, links: [p.link] })).toBe('verified');
            // Without one it is the warning, however well the list is signed.
            expect(await reads(newer, p, p.next, { pinned })).toBe('key-conflict');
            // Whoever compared nothing has the list's word for them, as for everybody.
            expect(await reads(newer, p, p.next, {})).toBe('verified');
            const others = await change(p.eve);
            expect(await reads(others, p, p.eve, { pinned, links: [p.link] })).toBe('key-conflict');
        },
    );

    test('are refused by the server where that person never had them', async () => {
        const p = await people();
        const identities = {
            [p.maya.userId]: [p.maya.served],
            [p.sam.userId]: [p.sam.served, p.next.served],
        };
        const check = async (now: Person) => {
            const h = await named(p);
            const before = await acceptedOf(h, [p.maya]);
            await takesOver(h, p, now);
            return checkNextTakeover(
                before,
                h.successions[0]!,
                h.rosters[1]!,
                mlDsaKeysOf(p.maya, p.sam),
                identities,
            );
        };
        for (const now of [p.sam, p.next])
            expect((await check(now)).roster.signerUserId).toBe(p.sam.userId);
        await expect(check(p.eve)).rejects.toThrow('This entry names keys its member never had.');
    });
});
