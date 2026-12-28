import { beforeAll, describe, expect, it } from 'vitest';
import { decode, encode } from '../primitives/keys';
import { acceptRosters, nextRoster, type AcceptedRosters } from './group-trust';
import { parseRoster, rosterStatement, type Roster } from './groups';
import {
    AREA,
    NODE,
    acceptedOf,
    acceptedTo,
    history,
    inputOf,
    person,
    type History,
    type Person,
} from './group-testkit';
import {
    DUPLICATE_GRANT,
    GAP_WRITER_LEFT,
    LIST_VERSIONS_AHEAD,
    OLDER_LIST,
    ONLY_MANAGERS_REPAIR,
    SHARING_NOT_ALLOWED,
    UNLINKED_LIST,
    carryShares,
    checkMark,
    familySharesStatement,
    granteeKeysDigest,
    linkGrantee,
    markAfterRead,
    mergeFamilyShares,
    repairFamilyShares,
    replaceFamilyShares,
    parseShareRecord,
    shareRecordDigest,
    rostersOnChain,
    shareRecordStatement,
    signShareRecord,
    verifyFamilyShares,
    verifyShareRecord,
    writeFamilyShares,
    type CarryItem,
    type FamilyListEntry,
    type FamilySharesList,
    type FamilySharesMark,
    type SignedShareRecord,
    type VerifiedFamilyShares,
} from './family-shares';
import { UNKNOWN_POLICY, policyOf } from './policies';
import { signHybrid } from '../primitives/signatures';

/*
 * Sharing from family folders (docs/family-sharing-design.md 7): the roster's
 * policies, the records a share carries, the folder's list, and what a key
 * change carries. Each case fails on what a hostile server or a removed
 * member could get through.
 */

const LINK = 'c1c1c1c1-0000-4000-8000-000000000001';
const OTHER_NODE = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';

let manager: Person; // 1: billing, members
let member: Person; // 2: a plain member
let outsider: Person; // 3: never in the family
let leaver: Person; // 4: a plain member, removed at roster 4
let h: History;
/* At each roster version: 1 off, 2 everyone, 3 managers, 4 managers and the leaver removed. */
const chains: AcceptedRosters[] = [];

const people = () => [manager, member, leaver];
async function rosters(chain: AcceptedRosters) {
    return rostersOnChain(
        chain,
        h.rosters.map((r) => encode(r.statement)),
    );
}
function outsiderKeys() {
    return {
        encryptionPublicKey: decode(outsider.served.encryptionPublicKey, 32),
        kemPublicKey: outsider.kemPublicKey,
    };
}
async function recordBy(
    who: Person,
    at: AcceptedRosters,
    over: { nodeId?: string; grantee?: string } = {},
): Promise<SignedShareRecord> {
    const grantee = over.grantee ?? outsider.userId;
    return signShareRecord(
        at,
        {
            workspaceId: AREA,
            nodeId: over.nodeId ?? NODE,
            grantee,
            granteeKeyDigest: grantee.startsWith('link:')
                ? ''
                : await granteeKeysDigest(outsiderKeys()),
            role: 'viewer',
            granterUserId: who.userId,
        },
        who.signer,
        who.mlDsaPublicKey,
    );
}
async function listOf(
    who: Person,
    at: AcceptedRosters,
    current: VerifiedFamilyShares | null,
    entries: FamilyListEntry[],
) {
    return writeFamilyShares({
        chain: at,
        workspaceId: AREA,
        current,
        entries,
        writerUserId: who.userId,
        signer: who.signer,
        signerMlDsaPublicKey: who.mlDsaPublicKey,
    });
}
/* A record's entry on the list: its digest, and the item and recipient it names. */
async function entryFor(record: SignedShareRecord): Promise<FamilyListEntry> {
    const statement = decode(record.statement);
    const parsed = parseShareRecord(statement);
    return {
        digest: await shareRecordDigest(statement),
        nodeId: parsed.nodeId,
        grantee: parsed.grantee,
    };
}
function shareItem(id: string, record: SignedShareRecord | null): CarryItem {
    return { id, nodeId: NODE, grantee: outsider.userId, granteeKeys: outsiderKeys(), record };
}
function keysOf(who: Person) {
    return {
        encryptionPublicKey: decode(who.served.encryptionPublicKey, 32),
        kemPublicKey: who.kemPublicKey,
    };
}
/* A share of NODE by `who` to `to`, sealed to their keys. */
async function recordTo(who: Person, at: AcceptedRosters, to: Person) {
    return signShareRecord(
        at,
        {
            workspaceId: AREA,
            nodeId: NODE,
            grantee: to.userId,
            granteeKeyDigest: await granteeKeysDigest(keysOf(to)),
            role: 'viewer',
            granterUserId: who.userId,
        },
        who.signer,
        who.mlDsaPublicKey,
    );
}
function itemTo(id: string, record: SignedShareRecord, to: Person): CarryItem {
    return { id, nodeId: NODE, grantee: to.userId, granteeKeys: keysOf(to), record };
}

beforeAll(async () => {
    [manager, member, outsider, leaver] = await Promise.all([
        person(1),
        person(2),
        person(3),
        person(4),
    ]);
    h = await history('family', { format: 3 });
    const entries = (since: number[], leaverStatus: 'active' | 'left' = 'active') => [
        manager.entry(['billing', 'members'], since[0]),
        member.entry([], since[1]),
        leaver.entry([], since[2], leaverStatus),
    ];
    await h.roster(manager, entries([1, 1, 1]));
    h.policies = [{ name: 'sharing', value: 'everyone' }];
    await h.roster(manager, entries([1, 1, 1]));
    h.policies = [{ name: 'sharing', value: 'managers' }];
    await h.roster(manager, entries([1, 1, 1]));
    await h.roster(manager, entries([1, 1, 4], 'left'));
    for (let version = 1; version <= 4; version++)
        chains.push(await acceptedTo(h, version, people()));
});

describe('the roster’s policies', () => {
    it('reads every policy of a format 1 or 2 roster as its default', async () => {
        for (const format of [1, 2] as const) {
            const old = await history('family', { format });
            await old.roster(manager, [manager.entry(['billing', 'members'])]);
            const chain = await acceptedOf(old, [manager]);
            expect(chain.roster.policies).toBeUndefined();
            expect(policyOf(chain.roster, 'sharing')).toBe('off');
        }
        expect(policyOf(chains[0]!.roster, 'sharing')).toBe('off');
        expect(policyOf(chains[1]!.roster, 'sharing')).toBe('everyone');
    });

    it('refuses a format 3 roster whose setting the server changed', async () => {
        const signed = h.rosters[2]!;
        const text = new TextDecoder().decode(signed.statement);
        expect(text).toContain('["sharing","managers"]');
        const widened = new TextEncoder().encode(
            text.replace('["sharing","managers"]', '["sharing","everyone"]'),
        );
        const chain = await acceptRosters(
            inputOf(h, people(), {
                rosters: [h.rosters[0]!, h.rosters[1]!, { ...signed, statement: widened }],
            }),
        ).catch((error: Error) => error);
        expect(chain).toBeInstanceOf(Error);
    });

    it('refuses a value the registry does not allow, and a policy the group’s kind may not carry', async () => {
        const roster = chains[1]!.roster;
        expect(() =>
            rosterStatement({ ...roster, policies: [{ name: 'sharing', value: 'all' }] }),
        ).toThrow('Invalid group policy.');
        expect(() => rosterStatement({ ...roster, kind: 'org' })).toThrow('Invalid group policy.');
        // Nor two entries for one name, or out of order.
        expect(() =>
            rosterStatement({
                ...roster,
                policies: [
                    { name: 'sharing', value: 'off' },
                    { name: 'sharing', value: 'off' },
                ],
            }),
        ).toThrow('Invalid group policy.');
        // A format 2 roster carries none.
        expect(() => rosterStatement({ ...roster, format: 2 })).toThrow('Invalid roster.');
    });

    it('carries a policy it does not know through a role change, unchanged, and refuses to change any policy then', async () => {
        const newer = await history('family', { format: 3 });
        newer.policies = [
            { name: 'publicLinks', value: 'never' },
            { name: 'sharing', value: 'everyone' },
        ];
        await newer.roster(manager, [manager.entry(['billing', 'members']), member.entry([])]);
        const chain = await acceptedOf(newer, [manager, member]);
        const next = await nextRoster(
            chain,
            [manager.entry(['billing', 'members']), member.entry(['guardian'])],
            { signerUserId: manager.userId },
        );
        expect(next.policies).toEqual(newer.policies);
        // The bytes say so too.
        expect(parseRoster(rosterStatement(next)).policies).toEqual(newer.policies);
        await expect(
            nextRoster(chain, chain.roster.members, {
                signerUserId: manager.userId,
                policies: { sharing: 'off' },
            }),
        ).rejects.toThrow(UNKNOWN_POLICY);
    });

    it('moves a chain to format 3 the first time a policy is set, and never back', async () => {
        const old = await history('family', { format: 2 });
        await old.roster(manager, [manager.entry(['billing', 'members'])]);
        const chain = await acceptedOf(old, [manager]);
        const next = await nextRoster(chain, chain.roster.members, {
            signerUserId: manager.userId,
            policies: { sharing: 'managers' },
        });
        expect(next.format).toBe(3);
        expect(next.policies).toEqual([{ name: 'sharing', value: 'managers' }]);
        await expect(
            nextRoster(chains[3]!, chains[3]!.roster.members, {
                signerUserId: manager.userId,
                format: 2,
            }),
        ).rejects.toThrow('older format');
    });
});

describe('share records', () => {
    it('is signed only by someone the family’s setting allows at the head', async () => {
        await expect(recordBy(member, chains[0]!)).rejects.toThrow(SHARING_NOT_ALLOWED);
        await expect(recordBy(member, chains[2]!)).rejects.toThrow(SHARING_NOT_ALLOWED);
        await expect(recordBy(manager, chains[2]!)).resolves.toBeTruthy();
        await expect(recordBy(leaver, chains[3]!)).rejects.toThrow(SHARING_NOT_ALLOWED);
    });

    it('refuses a record by a granter the roster it names did not allow', async () => {
        // Made by hand: the member signs, naming roster 3, where only managers share.
        const statement = shareRecordStatement({
            groupId: h.groupId,
            workspaceId: AREA,
            nodeId: NODE,
            grantee: outsider.userId,
            granteeKeyDigest: await granteeKeysDigest(outsiderKeys()),
            role: 'viewer',
            granterUserId: member.userId,
            granterKeyVersion: 1,
            rosterVersion: 3,
        });
        const { signHybrid } = await import('../primitives/signatures');
        const forged: SignedShareRecord = {
            statement: encode(statement),
            signature: encode(await signHybrid(statement, member.signer)),
            granterMlDsaPublicKey: member.served.mlDsaPublicKey,
        };
        const at = chains[3]!;
        const verdict = await verifyShareRecord({
            chain: at,
            rosters: await rosters(at),
            signed: forged,
            expect: {
                workspaceId: AREA,
                nodeId: NODE,
                grantee: outsider.userId,
                granteeKeys: outsiderKeys(),
            },
        });
        expect(verdict).toEqual({ ok: false, reason: 'not-allowed' });
    });

    it('refuses one whose grantee keys are not the keys the share is sealed to', async () => {
        const record = await recordBy(member, chains[1]!);
        const at = chains[3]!;
        const verdict = await verifyShareRecord({
            chain: at,
            rosters: await rosters(at),
            signed: record,
            expect: {
                workspaceId: AREA,
                nodeId: NODE,
                grantee: outsider.userId,
                granteeKeys: {
                    encryptionPublicKey: decode(member.served.encryptionPublicKey, 32),
                    kemPublicKey: member.kemPublicKey,
                },
            },
        });
        expect(verdict).toEqual({ ok: false, reason: 'keys' });
    });

    it('takes a link’s only for the kind it is served as, with the keys it names', async () => {
        const chain = chains[1]!;
        const grantee = `link:${LINK}`;
        const [keys, others] = [
            encode(new Uint8Array(32).fill(5)),
            encode(new Uint8Array(32).fill(6)),
        ];
        const edits = await signShareRecord(
            chain,
            {
                workspaceId: AREA,
                nodeId: NODE,
                grantee,
                granteeKeyDigest: keys,
                role: 'editor',
                granterUserId: member.userId,
            },
            member.signer,
            member.mlDsaPublicKey,
        );
        const views = await recordBy(member, chain, { grantee });
        await expect(
            signShareRecord(
                chain,
                { ...parseShareRecord(decode(edits.statement)), role: 'viewer' },
                member.signer,
                member.mlDsaPublicKey,
            ),
        ).rejects.toThrow('Invalid share record.');
        const verdict = async (record: SignedShareRecord, linkKeys?: string) => {
            const expect = {
                workspaceId: AREA,
                nodeId: NODE,
                grantee,
                granteeKeys: null,
                linkKeys,
            };
            const at = { chain, rosters: await rosters(chain), signed: record, expect };
            const read = await verifyShareRecord(at);
            return read.ok ? read.record.role : read.reason;
        };
        expect(await verdict(edits, keys)).toBe('editor');
        expect(await verdict(edits, others)).toBe('keys');
        // A link that edits, served as one that only shows, and the other way round.
        expect(await verdict(edits)).toBe('keys');
        expect(await verdict(views, keys)).toBe('keys');
        expect(await verdict(views)).toBe('viewer');
    });

    it('refuses one for another item, signed by someone else, or naming a roster the server made up', async () => {
        const record = await recordBy(member, chains[1]!);
        const at = chains[3]!;
        const expect0 = {
            workspaceId: AREA,
            nodeId: OTHER_NODE,
            grantee: outsider.userId,
            granteeKeys: outsiderKeys(),
        };
        const check = (signed: SignedShareRecord, rosterMap?: Map<number, Roster>) =>
            rosters(at).then((map) =>
                verifyShareRecord({
                    chain: at,
                    rosters: rosterMap ?? map,
                    signed,
                    expect: { ...expect0, nodeId: NODE },
                }),
            );
        expect(
            await verifyShareRecord({
                chain: at,
                rosters: await rosters(at),
                signed: record,
                expect: expect0,
            }),
        ).toEqual({ ok: false, reason: 'other-item' });
        // Another member's ML-DSA key beside it: not the granter's entry.
        expect(
            await check({ ...record, granterMlDsaPublicKey: manager.served.mlDsaPublicKey }),
        ).toEqual({ ok: false, reason: 'invalid' });
        // A roster at version 2 that is not on the chain is never read.
        const served = await rostersOnChain(at, [
            encode(
                rosterStatement({
                    ...chains[1]!.roster,
                    previousRosterDigest: chains[3]!.rosterDigest,
                }),
            ),
        ]);
        expect(served.has(2)).toBe(false);
        expect(await check(record, served)).toEqual({ ok: false, reason: 'no-roster' });
    });
});

describe('the folder’s list', () => {
    it('opens only as its writer signed it, for this folder', async () => {
        const at = chains[1]!;
        const record = await recordBy(member, at);
        const { document } = await listOf(member, at, null, [await entryFor(record)]);
        const map = await rosters(at);
        const verified = await verifyFamilyShares({
            chain: at,
            rosters: map,
            workspaceId: AREA,
            document,
        });
        expect(verified.list.entries).toHaveLength(1);
        // The server dropping an entry breaks the writer's signature.
        const text = new TextDecoder().decode(decode(document.statement));
        const emptied = text.replace(/\[\["[A-Za-z0-9_-]{43}",1,"[^"]+","[^"]+"\]\]/, '[]');
        expect(emptied).not.toBe(text);
        await expect(
            verifyFamilyShares({
                chain: at,
                rosters: map,
                workspaceId: AREA,
                document: { ...document, statement: encode(new TextEncoder().encode(emptied)) },
            }),
        ).rejects.toThrow('could not be checked');
        // An outsider's list is no member's.
        const theirs = { ...document, signature: encode(new Uint8Array(3373)) };
        await expect(
            verifyFamilyShares({ chain: at, rosters: map, workspaceId: AREA, document: theirs }),
        ).rejects.toThrow('could not be checked');
        await expect(
            verifyFamilyShares({
                chain: at,
                rosters: map,
                workspaceId: '11111111-1111-4111-8111-111111111111',
                document,
            }),
        ).rejects.toThrow('could not be checked');
    });

    it('merges three ways, keeping both writers’ additions and either’s removals', () => {
        const at = (digest: string) => ({ digest, nodeId: NODE, grantee: outsider.userId });
        const merged = (base: string[], mine: string[], theirs: string[]) =>
            mergeFamilyShares(base.map(at), mine.map(at), theirs.map(at)).map((e) => e.digest);
        expect(merged(['a', 'b'], ['a', 'b', 'c'], ['b', 'd'])).toEqual(['b', 'c', 'd']);
        expect(merged(['a', 'b'], ['a'], ['a', 'b', 'd'])).toEqual(['a', 'd']);
        // Their entry for a digest stands; one this writer added comes with its own item.
        const linked = { digest: 'e', nodeId: OTHER_NODE, grantee: linkGrantee(LINK) };
        expect(mergeFamilyShares([], [linked], [at('b')])).toEqual([at('b'), linked]);
    });
});

describe('a key change', () => {
    /*
     * A family where everyone shares throughout: roster 1 and 2 with the leaver
     * active, roster 3 removing them. `before` is the chain at roster 2.
     */
    let open: History;
    let before: AcceptedRosters;
    let head: AcceptedRosters;
    let map: Map<number, Roster>;
    beforeAll(async () => {
        open = await history('family', { format: 3 });
        open.policies = [{ name: 'sharing', value: 'everyone' }];
        const entries = (status: 'active' | 'left', since: number) => [
            manager.entry(['billing', 'members']),
            member.entry([]),
            leaver.entry([], since, status),
        ];
        await open.roster(manager, entries('active', 1));
        await open.roster(manager, entries('active', 1));
        await open.roster(manager, entries('left', 3));
        before = await acceptedTo(open, 2, people());
        head = await acceptedTo(open, 3, people());
        map = await rostersOnChain(
            head,
            open.rosters.map((r) => encode(r.statement)),
        );
    });
    const sign = (who: Person, at: AcceptedRosters, nodeId = NODE, grantee = outsider.userId) =>
        recordBy(who, at, { nodeId, grantee });
    const write = (who: Person, current: VerifiedFamilyShares | null, entries: FamilyListEntry[]) =>
        listOf(who, before, current, entries);
    const digestFor = async (record: SignedShareRecord) =>
        shareRecordDigest(decode(record.statement));
    const carry = (
        list: VerifiedFamilyShares | null,
        mark: FamilySharesMark | null,
        items: CarryItem[],
        chain = head,
    ) =>
        carryShares({
            chain,
            rosters: chain === head ? map : map,
            workspaceId: AREA,
            list,
            mark,
            items,
        });

    it('carries only listed shares whose records verify, and reports the rest as ended', async () => {
        const listed = await sign(member, before);
        const otherNode = await sign(member, before, OTHER_NODE);
        const link = await sign(member, before, NODE, linkGrantee(LINK));
        const list = await write(member, null, [await entryFor(listed), await entryFor(link)]);
        const report = await carry(list.verified, null, [
            shareItem('listed', listed),
            shareItem('none', null),
            // Listed nowhere: a share the server alone vouches for.
            { ...shareItem('unlisted', otherNode), nodeId: OTHER_NODE },
            // A record for another item, served beside this one.
            shareItem('moved', otherNode),
            {
                id: 'link',
                nodeId: NODE,
                grantee: linkGrantee(LINK),
                granteeKeys: null,
                record: link,
            },
        ]);
        expect([...report.carried].sort()).toEqual(['link', 'listed']);
        expect(report.ended).toEqual([
            { id: 'none', reason: 'no-record' },
            { id: 'unlisted', reason: 'not-listed' },
            { id: 'moved', reason: 'record' },
        ]);
    });

    it('carries a link that edits only as the one its record names the keys of', async () => {
        const [keys, others] = [5, 6].map((fill) => encode(new Uint8Array(32).fill(fill)));
        const grantee = linkGrantee(LINK);
        const record = await signShareRecord(
            before,
            {
                workspaceId: AREA,
                nodeId: NODE,
                grantee,
                granteeKeyDigest: keys!,
                role: 'editor',
                granterUserId: member.userId,
            },
            member.signer,
            member.mlDsaPublicKey,
        );
        const list = await write(member, null, [await entryFor(record)]);
        const item = { id: 'link', nodeId: NODE, grantee, granteeKeys: null, record };
        const named = await carry(list.verified, null, [{ ...item, linkKeys: keys }]);
        expect([...named.carried]).toEqual(['link']);
        for (const linkKeys of [others, null]) {
            const swapped = await carry(list.verified, null, [{ ...item, linkKeys }]);
            expect(swapped.ended).toEqual([{ id: 'link', reason: 'record' }]);
        }
    });

    it('ends a record listed under another item or recipient than its own', async () => {
        const record = await sign(member, before);
        const entry = await entryFor(record);
        for (const listedAs of [
            { ...entry, nodeId: OTHER_NODE },
            { ...entry, grantee: member.userId },
        ]) {
            const list = await write(member, null, [listedAs]);
            const report = await carry(list.verified, null, [shareItem('s', record)]);
            expect(report.ended).toEqual([{ id: 's', reason: 'list-mismatch' }]);
        }
        // Listed as its own, it is carried.
        const list = await write(member, null, [entry]);
        expect([...(await carry(list.verified, null, [shareItem('s', record)])).carried]).toEqual([
            's',
        ]);
    });

    it('ends the shares a narrower setting no longer allows', async () => {
        // In the first family the head says "managers": a plain member’s share made under
        // "everyone" ends, a manager’s stays.
        const at = chains[3]!;
        const byMember = await recordBy(member, chains[1]!);
        const byManager = await recordBy(manager, chains[2]!, { nodeId: OTHER_NODE });
        const list = await listOf(manager, chains[2]!, null, [
            await entryFor(byMember),
            await entryFor(byManager),
        ]);
        const report = await carryShares({
            chain: at,
            rosters: await rosters(at),
            workspaceId: AREA,
            list: list.verified,
            mark: null,
            items: [
                shareItem('member', byMember),
                { ...shareItem('manager', byManager), nodeId: OTHER_NODE },
            ],
        });
        expect([...report.carried]).toEqual(['manager']);
        expect(report.ended).toEqual([{ id: 'member', reason: 'not-allowed' }]);
    });

    it('carries a removed sharer’s earlier shares, and ends what they listed after this device last looked', async () => {
        const record = await sign(leaver, before);
        // Version 1 lists it, and this device saw version 1 at roster 2, before the removal.
        const l1 = await write(member, null, [await entryFor(record)]);
        const mark = markAfterRead(null, before.roster, l1.verified);
        // Decision 3: the share outlives its sharer.
        expect([...(await carry(l1.verified, mark, [shareItem('s', record)])).carried]).toEqual([
            's',
        ]);
        // Listed only in a version this device never saw before the removal (written in the
        // window, by the person being removed, while they held the old key): ended.
        const empty = await write(member, null, []);
        const sawEmpty = markAfterRead(null, before.roster, empty.verified);
        const late = await write(leaver, empty.verified, [await entryFor(record)]);
        expect((await carry(late.verified, sawEmpty, [shareItem('s', record)])).ended).toEqual([
            { id: 's', reason: 'added-after-removal' },
        ]);
        // A device that never saw the list before the removal carries it, and says so.
        const unseen = await carry(late.verified, null, [shareItem('s', record)]);
        expect([...unseen.carried]).toEqual(['s']);
        expect(unseen.fromRemoved).toBe(1);
    });

    it('judges a removed sharer’s share by the records this device saw, never by the addedAt the list claims', async () => {
        const record = await sign(leaver, before);
        const digest = await digestFor(record);
        const v1 = await write(member, null, []);
        const v2 = await write(member, v1.verified, []);
        const mark = markAfterRead(null, before.roster, v2.verified);
        // Removed, the leaver still holds the old key and writes version 3 after the one this
        // device saw, back-dating their record's entry to version 1.
        const forged: FamilySharesList = {
            groupId: open.groupId,
            workspaceId: AREA,
            listVersion: 3,
            previousDigest: v2.verified.digest,
            writerUserId: leaver.userId,
            writerKeyVersion: 1,
            rosterVersion: 2,
            entries: [{ digest, addedAt: 1, nodeId: NODE, grantee: outsider.userId }],
        };
        const statement = familySharesStatement(forged);
        const list = await verifyFamilyShares({
            chain: head,
            rosters: map,
            workspaceId: AREA,
            document: {
                format: 1,
                statement: encode(statement),
                signature: encode(await signHybrid(statement, leaver.signer)),
                mlDsaPublicKey: encode(leaver.mlDsaPublicKey),
            },
        });
        expect((await carry(list, mark, [shareItem('s', record)])).ended).toEqual([
            { id: 's', reason: 'added-after-removal' },
        ]);
    });

    it('refuses a next version that does not follow the one this device saw', async () => {
        const record = await sign(member, before);
        const v1 = await write(member, null, [await entryFor(record)]);
        const seen = await write(member, v1.verified, []);
        // A rival version 2 the server kept aside, and a version 3 on top of it that still lists
        // the share this device saw ended.
        const rival = await write(manager, v1.verified, [await entryFor(record)]);
        const forked = await write(manager, rival.verified, [await entryFor(record)]);
        const mark = markAfterRead(null, before.roster, seen.verified);
        await expect(carry(forked.verified, mark, [shareItem('s', record)])).rejects.toThrow(
            UNLINKED_LIST,
        );
        expect(() => markAfterRead(mark, head.roster, forked.verified)).toThrow(UNLINKED_LIST);
        // The one that follows it is read.
        const next = await write(member, seen.verified, [await entryFor(record)]);
        expect([...(await carry(next.verified, mark, [shareItem('s', record)])).carried]).toEqual([
            's',
        ]);
    });

    it('across versions this device never saw, carries no removed sharer’s record it did not see, and no list they wrote', async () => {
        const kept = await sign(leaver, before);
        const added = await sign(leaver, before, OTHER_NODE);
        const v1 = await write(member, null, [await entryFor(kept)]);
        // This device first looked after the removal (roster 3): no row from before it.
        const mark = markAfterRead(null, head.roster, v1.verified);
        const v2 = await write(member, v1.verified, [await entryFor(kept)]);
        const v3 = await write(member, v2.verified, [await entryFor(kept), await entryFor(added)]);
        const report = await carry(v3.verified, mark, [
            shareItem('kept', kept),
            { ...shareItem('added', added), nodeId: OTHER_NODE },
        ]);
        expect([...report.carried]).toEqual(['kept']);
        expect(report.ended).toEqual([{ id: 'added', reason: 'added-after-removal' }]);
        expect(report.fromRemoved).toBe(1);
        // Version 3 written by the leaver themselves, after versions this device never saw.
        const theirs = await write(leaver, v2.verified, [await entryFor(kept)]);
        await expect(carry(theirs.verified, mark, [shareItem('kept', kept)])).rejects.toThrow(
            GAP_WRITER_LEFT,
        );
    });

    it('refuses a node that names one id twice, whichever entry verifies', async () => {
        const listed = await sign(member, before);
        const link = await sign(member, before, NODE, linkGrantee(LINK));
        const list = await write(member, null, [await entryFor(listed), await entryFor(link)]);
        // The server names a second share under the listed one's id, sealed to keys of its choosing.
        await expect(
            carry(list.verified, null, [shareItem('s', listed), shareItem('s', null)]),
        ).rejects.toThrow(DUPLICATE_GRANT);
        // Across a share and a link too.
        await expect(
            carry(list.verified, null, [
                {
                    id: 'x',
                    nodeId: NODE,
                    grantee: linkGrantee(LINK),
                    granteeKeys: null,
                    record: link,
                },
                shareItem('x', null),
            ]),
        ).rejects.toThrow(DUPLICATE_GRANT);
    });

    it('ends a share made to a member, and carries one made to someone after they left until they are back', async () => {
        // Everyone throughout: the leaver active at 1-2, left at 3-4, back at 5, gone again at 6.
        const back = await history('family', { format: 3 });
        back.policies = [{ name: 'sharing', value: 'everyone' }];
        for (const [status, since] of [
            ['active', 1],
            ['active', 1],
            ['left', 3],
            ['left', 3],
            ['active', 5],
            ['left', 6],
        ] as const)
            await back.roster(manager, [
                manager.entry(['billing', 'members']),
                member.entry([]),
                leaver.entry([], since, status),
            ]);
        const whileIn = await acceptedTo(back, 2, people());
        const afterLeft = await acceptedTo(back, 3, people());
        const toMember = await recordTo(manager, whileIn, member);
        const toLeaverIn = await recordTo(member, whileIn, leaver);
        const toLeaverOut = await recordTo(member, afterLeft, leaver);
        const list = await listOf(member, afterLeft, null, [
            await entryFor(toMember),
            await entryFor(toLeaverIn),
            await entryFor(toLeaverOut),
        ]);
        const judge = async (
            version: number,
            items: CarryItem[],
            on = list,
            served = [1, 2, 3, 4, 5, 6],
        ) => {
            const at = await acceptedTo(back, version, people());
            return carryShares({
                chain: at,
                rosters: await rostersOnChain(
                    at,
                    served.map((v) => encode(back.rosters[v - 1]!.statement)),
                ),
                workspaceId: AREA,
                list: on.verified,
                mark: null,
                items,
            });
        };
        const report = await judge(4, [
            itemTo('member', toMember, member),
            itemTo('while-in', toLeaverIn, leaver),
        ]);
        expect(report.carried.size).toBe(0);
        expect(report.ended).toEqual([
            { id: 'member', reason: 'grantee-member' },
            { id: 'while-in', reason: 'grantee-member' },
        ]);
        // Made to the leaver after they left: an outsider's share, carried.
        expect([...(await judge(4, [itemTo('after', toLeaverOut, leaver)])).carried]).toEqual([
            'after',
        ]);
        // Once they are back in the family it ends: they open the folder as a member.
        expect((await judge(5, [itemTo('after', toLeaverOut, leaver)])).ended).toEqual([
            { id: 'after', reason: 'grantee-member' },
        ]);
        // Gone again before this key change: an outsider when it was made, a member since, so the
        // new key is not theirs either.
        expect((await judge(6, [itemTo('after', toLeaverOut, leaver)])).ended).toEqual([
            { id: 'after', reason: 'grantee-member' },
        ]);
        // A member list in between that the server withholds: nothing to judge it by.
        expect(
            (await judge(6, [itemTo('after', toLeaverOut, leaver)], list, [1, 2, 3, 4, 6])).ended,
        ).toEqual([{ id: 'after', reason: 'no-roster' }]);
        // Made after their last departure: an outsider's again, carried.
        const lastLeft = await acceptedTo(back, 6, people());
        const toLeaverLast = await recordTo(member, lastLeft, leaver);
        const late = await listOf(member, lastLeft, null, [await entryFor(toLeaverLast)]);
        expect([...(await judge(6, [itemTo('last', toLeaverLast, leaver)], late)).carried]).toEqual(
            ['last'],
        );
    });

    it('ends a share that a narrower setting ended, though a later one widens it again', async () => {
        // Everyone (1), off (2), everyone (3).
        const flip = await history('family', { format: 3 });
        const entries = () => [manager.entry(['billing', 'members']), member.entry([])];
        flip.policies = [{ name: 'sharing', value: 'everyone' }];
        await flip.roster(manager, entries());
        flip.policies = [{ name: 'sharing', value: 'off' }];
        await flip.roster(manager, entries());
        flip.policies = [{ name: 'sharing', value: 'everyone' }];
        await flip.roster(manager, entries());
        const first = await acceptedTo(flip, 1, [manager, member]);
        const now = await acceptedTo(flip, 3, [manager, member]);
        const record = await recordBy(member, first);
        const list = await listOf(member, first, null, [await entryFor(record)]);
        const judge = (served: number[]) =>
            rostersOnChain(
                now,
                served.map((v) => encode(flip.rosters[v - 1]!.statement)),
            ).then((rosters) =>
                carryShares({
                    chain: now,
                    rosters,
                    workspaceId: AREA,
                    list: list.verified,
                    mark: null,
                    items: [shareItem('s', record)],
                }),
            );
        expect((await judge([1, 2, 3])).ended).toEqual([{ id: 's', reason: 'not-allowed' }]);
        // A roster in between the server withholds: nothing to judge it by.
        expect((await judge([1, 3])).ended).toEqual([{ id: 's', reason: 'no-roster' }]);
    });

    it('keeps in its mark the records each list held, within its bounds', async () => {
        const record = await sign(member, before);
        const v1 = await write(member, null, [await entryFor(record)]);
        const mark = markAfterRead(null, before.roster, v1.verified);
        expect(mark.seen).toEqual([[2, 1, v1.verified.digest, [await digestFor(record)]]]);
        // A mark kept before the sets were reads as one without them.
        expect(checkMark({ seen: [[2, 1, v1.verified.digest]] }).seen).toEqual([
            [2, 1, v1.verified.digest, null],
        ]);
        // Out of order, or past the bound: not a mark this device wrote.
        const sorted = Array.from({ length: 2049 }, (_, n) => {
            const bytes = new Uint8Array(32);
            bytes[0] = n >> 8;
            bytes[1] = n & 255;
            return encode(bytes);
        }).sort();
        expect(() =>
            checkMark({ seen: [[2, 1, v1.verified.digest, [...sorted].reverse()]] }),
        ).toThrow('Invalid family share mark.');
        expect(() =>
            checkMark({
                seen: [
                    [1, 1, v1.verified.digest, sorted],
                    [2, 2, v1.verified.digest, sorted],
                ],
            }),
        ).toThrow('Invalid family share mark.');
    });

    it('does not carry a back-dated record from someone removed', async () => {
        const listed = await sign(member, before);
        const list = await write(member, null, [await entryFor(listed)]);
        // After roster 3 removed them, the leaver signs a record naming roster 2, where they
        // were allowed: it verifies, but no list holds it.
        const late = await sign(leaver, before, OTHER_NODE);
        expect(
            (
                await verifyShareRecord({
                    chain: head,
                    rosters: map,
                    signed: late,
                    expect: {
                        workspaceId: AREA,
                        nodeId: OTHER_NODE,
                        grantee: outsider.userId,
                        granteeKeys: outsiderKeys(),
                    },
                })
            ).ok,
        ).toBe(true);
        const report = await carry(
            list.verified,
            markAfterRead(null, before.roster, list.verified),
            [{ ...shareItem('late', late), nodeId: OTHER_NODE }],
        );
        expect(report.carried.size).toBe(0);
        expect(report.ended).toEqual([{ id: 'late', reason: 'not-listed' }]);
    });

    it('refuses a list older than the newest this device has seen', async () => {
        const listed = await sign(member, before);
        const v1 = await write(member, null, [await entryFor(listed)]);
        const v2 = await write(member, v1.verified, []);
        const mark = markAfterRead(null, before.roster, v2.verified);
        // The server replays version 1, which still lists an ended share.
        await expect(carry(v1.verified, mark, [shareItem('s', listed)])).rejects.toThrow(
            OLDER_LIST,
        );
        // Nor a list the server withholds altogether.
        await expect(carry(null, mark, [])).rejects.toThrow(OLDER_LIST);
        // Nor another list at the version this device saw.
        expect(() =>
            markAfterRead(mark, head.roster, { ...v2.verified, digest: v1.verified.digest }),
        ).toThrow(OLDER_LIST);
    });
});

describe('a list written out of turn', () => {
    /* Roster 2: everyone shares, the manager manages; roster 3 marks the leaver left. */
    let open: History;
    let before: AcceptedRosters;
    let head: AcceptedRosters;
    beforeAll(async () => {
        open = await history('family', { format: 3 });
        open.policies = [{ name: 'sharing', value: 'everyone' }];
        const entries = (status: 'active' | 'left', since: number) => [
            manager.entry(['billing', 'members']),
            member.entry([]),
            leaver.entry([], since, status),
        ];
        await open.roster(manager, entries('active', 1));
        await open.roster(manager, entries('active', 1));
        await open.roster(manager, entries('left', 3));
        before = await acceptedTo(open, 2, people());
        head = await acceptedTo(open, 3, people());
    });
    const record = (who: Person, nodeId = NODE) => recordBy(who, before, { nodeId });
    /* A list `who` signs at `listVersion`, after `previous` (a digest), stored as document `at`. */
    async function signed(
        who: Person,
        listVersion: number,
        at: number,
        entries: FamilyListEntry[],
        previous: VerifiedFamilyShares | null = null,
    ) {
        const written = await writeFamilyShares({
            chain: before,
            workspaceId: AREA,
            current:
                listVersion === 1
                    ? null
                    : {
                          list: {
                              ...(previous?.list ?? {
                                  groupId: before.groupId,
                                  workspaceId: AREA,
                                  previousDigest: '',
                                  writerUserId: who.userId,
                                  writerKeyVersion: 1,
                                  rosterVersion: 2,
                              }),
                              listVersion: listVersion - 1,
                              entries: [],
                          } as FamilySharesList,
                          digest: previous?.digest ?? encode(new Uint8Array(32).fill(listVersion)),
                      },
            entries,
            writerUserId: who.userId,
            signer: who.signer,
            signerMlDsaPublicKey: who.mlDsaPublicKey,
        });
        return { ...written.verified, documentVersion: at };
    }
    const repair = (
        served: VerifiedFamilyShares,
        mark: FamilySharesMark | null,
        live: string[],
        options: { by?: Person; ended?: { nodeId: string; grantee: string }[] } = {},
    ) =>
        repairFamilyShares({
            chain: head,
            workspaceId: AREA,
            served,
            mark,
            live: new Set(live),
            ended: options.ended ?? [],
            writerUserId: (options.by ?? manager).userId,
            signer: (options.by ?? manager).signer,
            signerMlDsaPublicKey: (options.by ?? manager).mlDsaPublicKey,
        });
    const digests = (list: VerifiedFamilyShares) => list.list.entries.map((at) => at.digest);

    it('is repaired by a manager’s device to what this device saw, the server lists as live, and it didn’t end', async () => {
        const kept = await entryFor(await record(member));
        const stopped = await entryFor(await record(member, OTHER_NODE));
        const owed = await entryFor(await record(manager, LINK));
        const v1 = await signed(member, 1, 1, [kept, stopped, owed]);
        const v2 = await signed(member, 2, 2, [kept, stopped, owed], v1);
        const mark = markAfterRead(null, head.roster, v2);
        // A member's version 3 that names some other version 2, with a share of their own nobody saw.
        const added = await entryFor(await record(member, '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d'));
        const rival = await signed(member, 3, 3, [kept, stopped, owed, added]);
        expect(() => markAfterRead(mark, head.roster, rival)).toThrow(UNLINKED_LIST);
        // Only a manager's device repairs it.
        await expect(repair(rival, mark, [], { by: member })).rejects.toThrow(ONLY_MANAGERS_REPAIR);
        // `stopped` the server has ended since; `owed` this device ended and still owes the list.
        const repaired = (await repair(rival, mark, [kept.digest, owed.digest, added.digest], {
            ended: [{ nodeId: owed.nodeId, grantee: owed.grantee }],
        }))!;
        expect(digests(repaired.verified)).toEqual([kept.digest]);
        // Past the refused one and named after it, so every device goes on from it.
        expect(repaired.verified.list).toMatchObject({
            listVersion: 4,
            previousDigest: rival.digest,
            writerUserId: manager.userId,
        });
        expect(repaired.verified.documentVersion).toBe(4);
        const stored = { ...repaired.verified, documentVersion: 4 };
        // This device, one that took the refused list, one that never saw any, and a mark from
        // before the number was kept (released apps) all take it.
        markAfterRead(mark, head.roster, stored);
        markAfterRead(markAfterRead(null, head.roster, rival), head.roster, stored);
        markAfterRead(null, head.roster, stored);
        markAfterRead({ seen: mark.seen }, head.roster, stored);
        expect(repaired.mark.documentVersion).toBe(4);
        // A list that follows needs none.
        expect(await repair(stored, repaired.mark, [kept.digest])).toBeNull();
    });

    it('is repaired after versions nobody saw by someone since removed, never one an older copy explains', async () => {
        const kept = await entryFor(await record(member));
        const v1 = await signed(member, 1, 1, [kept]);
        const mark = markAfterRead(null, before.roster, v1);
        const v2 = await signed(leaver, 2, 2, [kept], v1);
        const v3 = await signed(leaver, 3, 3, [kept], v2);
        expect(() => markAfterRead(mark, head.roster, v3)).toThrow(GAP_WRITER_LEFT);
        expect(digests((await repair(v3, mark, [kept.digest]))!.verified)).toEqual([kept.digest]);
        // A replay of the list this device saw before, at its own number or one before it.
        const v4 = await signed(manager, 4, 4, [kept], v3);
        const now = markAfterRead(markAfterRead(null, head.roster, v3), head.roster, v4);
        for (const replay of [v3, { ...v1, documentVersion: 4 }, { ...v1, documentVersion: 1 }]) {
            expect(() => markAfterRead(now, head.roster, replay)).toThrow(OLDER_LIST);
            await expect(repair(replay, now, [kept.digest])).rejects.toThrow(OLDER_LIST);
        }
        // Another list at a version this device saw, under a later number: written out of turn.
        const again = await signed(member, 4, 5, [kept], v3);
        expect(() => markAfterRead(now, head.roster, again)).toThrow(UNLINKED_LIST);
        // A mark from before the number was kept can't tell the two apart, and takes neither.
        expect(() => markAfterRead({ seen: now.seen }, head.roster, again)).toThrow(OLDER_LIST);
        // Nor does such a mark take an older copy the server serves under that copy's own lower
        // number, which no longer reaches the rows that refuse it: written by someone still here,
        // or by someone since marked left.
        for (const replay of [
            { ...v1, documentVersion: 1 },
            { ...(await signed(leaver, 1, 1, [kept])), documentVersion: 1 },
        ])
            expect(() => markAfterRead({ seen: now.seen }, head.roster, replay)).toThrow(
                OLDER_LIST,
            );
        // With no record digests in the mark there is nothing to repair it by.
        const bare = { seen: now.seen.map(([r, l, d]) => [r, l, d, null]), documentVersion: 4 };
        expect(await repair(again, bare as FamilySharesMark, [kept.digest])).toBeNull();
    });

    it('takes a list as far above its document’s number as the limit, and repairs one further, also where a device took it', async () => {
        const kept = await entryFor(await record(member));
        const v1 = await signed(member, 1, 1, [kept]);
        const mark = markAfterRead(null, head.roster, v1);
        // Exactly at the limit: taken, and the next honest version too, as the number moves with it.
        const at = await signed(member, 2 + LIST_VERSIONS_AHEAD, 2, [kept], v1);
        const atLimit = markAfterRead(mark, head.roster, at);
        const next = await signed(member, 3 + LIST_VERSIONS_AHEAD, 3, [kept], at);
        markAfterRead(atLimit, head.roster, next);
        // One above it, and 2^52 - 1: refused as out of turn, with or without a mark.
        for (const version of [3 + LIST_VERSIONS_AHEAD, 2 ** 52 - 1]) {
            const above = await signed(member, version, 2, [kept], v1);
            expect(() => markAfterRead(mark, head.roster, above)).toThrow(UNLINKED_LIST);
            expect(() => markAfterRead(null, head.roster, above)).toThrow(UNLINKED_LIST);
            const repaired = (await repair(above, mark, [kept.digest]))!;
            // Within the limit of the document it goes in: never one that needs repairing again.
            expect(repaired.verified.list.listVersion).toBe(3);
            const stored = { ...repaired.verified, documentVersion: 3 };
            markAfterRead(mark, head.roster, stored);
            // A released app took the planted list as its newest, with no number in its mark. Where
            // the row is in reach of the repaired list's number it can't tell that list from an
            // older copy, and refuses it as one; beyond reach it has nothing to judge by, and takes
            // none: a manager's device repairs from there.
            const took = { seen: [[3, version, above.digest, [kept.digest]]] } as FamilySharesMark;
            expect(() => markAfterRead(took, head.roster, stored)).toThrow(
                version === 2 ** 52 - 1 ? UNLINKED_LIST : OLDER_LIST,
            );
            const fromTook = (await repair(above, took, [kept.digest]))!;
            expect(fromTook.verified.list.listVersion).toBe(3);
            // The repairing device's own mark goes on from it, the planted row gone.
            expect(fromTook.mark.seen.map((row) => row[1])).toEqual([3]);
        }
    });

    it('stays within the limit after a server went back to a backup', async () => {
        const kept = await entryFor(await record(member));
        // This device saw version 8 at document 8; the server went back to document 5, version 5.
        const v8 = await signed(member, 8, 8, [kept]);
        const mark = markAfterRead(null, head.roster, v8);
        // A list that doesn't read there is replaced past both, and the replacement is in reach.
        const replaced = await replaceFamilyShares({
            chain: head,
            workspaceId: AREA,
            mark,
            served: { version: 5, envelope: new Uint8Array(8) },
            writerUserId: manager.userId,
            signer: manager.signer,
            signerMlDsaPublicKey: manager.mlDsaPublicKey,
        });
        expect(replaced.verified.list.listVersion).toBe(9);
        const nine = { ...replaced.verified, documentVersion: 6 };
        const after = markAfterRead(mark, head.roster, nine);
        // One written out of turn after it is repaired within the limit too.
        const rival = await signed(member, 10, 7, [kept]);
        expect(() => markAfterRead(after, head.roster, rival)).toThrow(UNLINKED_LIST);
        const repaired = (await repair(rival, after, [kept.digest]))!;
        expect(repaired.verified.list.listVersion).toBe(11);
        markAfterRead(after, head.roster, { ...repaired.verified, documentVersion: 8 });
    });
});
