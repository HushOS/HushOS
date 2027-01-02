import { beforeAll, describe, expect, test } from 'vitest';
import {
    metadataContext,
    originOpeningKey,
    rekeyEnvelope,
    sealMetadata,
    wrapOriginKey,
} from '../drive/drive';
import { historyListBy, signHistoryList } from '../drive/history';
import { decode, encode } from '../primitives/keys';
import {
    integrityOf,
    metadataRekeyedStatement,
    metadataStatement,
    metadataStatements,
    signStatement,
    type RekeyedRecord,
    type TrustedSigner,
} from '../primitives/signatures';
import { packRecordSignature, readRecordSignature } from '../drive/record-signature';
import { createHeldHalves, type HeldHalves } from '../drive/held-halves';
import { edAlone, edHalf } from '../drive/row-verdict';
import {
    recordStatement,
    type KeptOrigin,
    type RecordForm,
    type SignedRecord,
} from '../drive/signed-records';
import { digest } from '../primitives/signatures';
import { signBatch, type BatchProof } from '../primitives/signature-batch';
import { servedKeyDigest } from '../trust/pins';
import { judgeWith, recordVerdicts } from './group-verdicts';
import { LATER_KIND } from '../protocol';
import type { MemberLink } from '../account/identity-v3';
import type { GroupWriter } from './session-groups';
import { signIdentity } from '../primitives/identity-signatures';
import { openV3Known, sealV3 } from '../primitives/sealing-v3';
import {
    AREA,
    AREA_SEED,
    CHECKED,
    ENVELOPE,
    GROUP,
    NODE,
    RECORD,
    acceptedOf,
    acceptedTo,
    areaKeyAt,
    atRoster,
    history,
    inputOf,
    pattern,
    person,
    personOf,
    recordSignature,
    signedBy,
    succeed,
    type History,
    type Person,
} from './group-testkit';
import { replaceKeys, upgrade } from './family-v3-testkit';
import {
    groupKeyPair,
    groupSuccessionStatement,
    openAreaGrant,
    openEarlierAreaGrant,
    openGroupKey,
    parseGroupSuccession,
    rosterDigest,
    rosterStatement,
    sealAreaGrant,
    sealGroupKey,
    signGroup,
    signGroupSuccession,
    verifyGroup,
    type AreaGrantContext,
    type GroupKeySealContext,
    type GroupKeySuccession,
} from './groups';
import {
    acceptRosters,
    foldInEntry,
    groupWriterTrust,
    newRosterEntry,
    ownRosterEntry,
    pinAfter,
    trustAsGroupDoes,
    type AcceptedRosters,
} from './group-trust';
import { invitationEmailDigest, invitedRolesOn, signInvitation } from './invitation';
import { signShareRecord, granteeKeysDigest } from './family-shares';
import { commitmentBeforeUpgrade } from './outbox-upgrade';
import { readOutboxEntry } from './outbox';
import { entryCommitment, keyCommitment } from '../trust/pins';

/*
 * A family while its members move to identity version 3 (docs/identity-v3-design.md
 * 3, "Member lists"): Maya and Sam manage it, Kim is a member. Maya upgrades, puts
 * her new keys in the list with her old ones, then signs with the new ones. Then
 * Kim's, then Sam's go in, and the family key moves to the larger set.
 */

const MANAGER = ['billing', 'members'] as const;
let maya: Person, sam: Person, kim: Person, maya3: Person, sam3: Person, kim3: Person;
let mayaLink: MemberLink, samLink: MemberLink, kimLink: MemberLink;
let h: History;
let people: Person[];

beforeAll(async () => {
    [maya, sam, kim] = [await person(1), await person(2), await person(3)];
    ({ next: maya3, link: mayaLink } = await upgrade(maya));
    ({ next: sam3, link: samLink } = await upgrade(sam));
    ({ next: kim3, link: kimLink } = await upgrade(kim));
    people = [maya, sam, kim, maya3, sam3, kim3];
    h = await history();
    const at = (m: Person, s: Person, k: Person) => [
        m.entry([...MANAGER]),
        s.entry(['members']),
        k.entry([]),
    ];
    await h.roster(maya, at(maya, sam, kim)); // 1: everybody on version 2
    await h.roster(maya, at(maya3, sam, kim)); // 2: her new keys, signed with her old ones
    await h.roster(maya3, at(maya3, sam, kim3)); // 3: signed with the new ones, Kim's taken in
    await h.roster(sam, at(maya3, sam3, kim3)); // 4: a manager on version 2 signs on
});

const upTo = (version: number) => acceptedTo(h, version, people);

describe('a list', () => {
    test('is checked from its beginning, and on from any list a device kept', async () => {
        const whole = await acceptedOf(h, people);
        expect(whole.roster.rosterVersion).toBe(4);
        for (let kept = 1; kept < 4; kept++) {
            const { cache } = await upTo(kept);
            const chain = await acceptedOf(h, people, { cache, rosters: h.rosters.slice(kept) });
            expect(chain.rosterDigest, `kept at ${kept}`).toBe(whole.rosterDigest);
        }
    });

    test('is refused under a key its signer’s entry doesn’t have, the newer one or the older', async () => {
        const early = await history();
        await early.roster(maya, h.statements[0]!.members);
        await early.roster(maya3, h.statements[1]!.members);
        await expect(acceptRosters(inputOf(early, people))).rejects.toThrow(
            'not signed by the member it names',
        );
        const late = await history();
        await late.roster(maya, h.statements[0]!.members);
        await late.roster(maya, h.statements[1]!.members);
        await late.roster(maya, h.statements[1]!.members);
        await expect(acceptRosters(inputOf(late, people))).rejects.toThrow(
            'not signed by the member it names',
        );
    });

    test('asks for an update when a kind of key signed it that came after this app', async () => {
        const at = async () => inputOf(h, people);
        /* A change of the family key with `bytes` at one place of its statement. */
        const changeTo = (
            input: Awaited<ReturnType<typeof at>>,
            version: number,
            place: number,
            bytes: number,
        ) => {
            const parts: unknown[] = Array.from({ length: 14 }, () => 'AAAA');
            parts.splice(0, 2, 'hushos/group/key-succession', version);
            parts[place] = encode(new Uint8Array(bytes));
            const statement = new TextEncoder().encode(JSON.stringify(parts));
            input.successions = [{ ...input.rosters[0]!, statement }];
        };
        const later: Record<string, (input: Awaited<ReturnType<typeof at>>) => void> = {
            'the member’s signature': ({ rosters }) => {
                rosters[1] = { ...rosters[1]!, signerSignature: new Uint8Array(5000) };
            },
            'the family’s signature': ({ rosters }) => {
                const { signature } = rosters[1]!;
                rosters[1] = {
                    ...rosters[1]!,
                    signature: { ...signature, mlDsa: new Uint8Array(5000) },
                };
            },
            'a member’s key': ({ mlDsaKeys }) => {
                for (const digest of Object.keys(mlDsaKeys))
                    mlDsaKeys[digest] = encode(new Uint8Array(3000));
            },
            'the family’s next key': (input) => changeTo(input, 2, 10, 3000),
            'a statement of a version to come': (input) => changeTo(input, 3, 10, 1952),
        };
        for (const [what, change] of Object.entries(later)) {
            const input = await at();
            input.rosters = [...input.rosters];
            input.mlDsaKeys = { ...input.mlDsaKeys };
            change(input);
            await expect(acceptRosters(input), what).rejects.toMatchObject({
                message: LATER_KIND,
                refusedChain: true,
            });
        }
        // One nothing is checked by changes no other refusal.
        const unused = await at();
        unused.mlDsaKeys = { ...unused.mlDsaKeys, unused: encode(new Uint8Array(3000)) };
        unused.rosters = unused.rosters.map((roster, index) =>
            index === 1 ? { ...roster, signerSignature: new Uint8Array(10) } : roster,
        );
        await expect(acceptRosters(unused)).rejects.toThrow('not signed by the member it names');
        // The family's first keys, of a later kind: the ones that were checked, or others.
        const first = await at();
        const key = new Uint8Array(3000);
        const pin = await pinAfter([], await upTo(1), CHECKED);
        first.firstKeys = { ...first.firstKeys, mlDsaPublicKey: encode(key) };
        first.pins = [{ ...pin, firstMlDsaPublicKeyDigest: await digest(key) }];
        await expect(acceptRosters(first)).rejects.toThrow(LATER_KIND);
        first.pins = [pin];
        await expect(acceptRosters(first)).rejects.toThrow(
            'not the group keys this person checked',
        );
        // As long a value elsewhere in it is no key.
        const input = await at();
        changeTo(input, 2, 12, 3000);
        await expect(acceptRosters(input)).rejects.not.toThrow(LATER_KIND);
        // One of a length it knows that doesn't hold, or a shorter one, is a list it refuses: no update helps.
        for (const length of [4691, 4690, 3373, 10]) {
            const input = await at();
            input.rosters = input.rosters.map((roster, index) =>
                index === 1 ? { ...roster, signerSignature: new Uint8Array(length) } : roster,
            );
            await expect(acceptRosters(input)).rejects.toThrow('not signed by the member it names');
        }
    });

    test('keeps the mark a device had, through the lists of an upgraded manager', async () => {
        const pin = await pinAfter([], await upTo(1), CHECKED);
        const chain = await acceptedOf(h, people, { pins: [pin] });
        expect(chain.roster.rosterVersion).toBe(4);
    });
});

describe('new keys in the list', () => {
    const entry = () => maya.entry([...MANAGER]);

    test('go in along the upgrade link alone', async () => {
        const folded = await foldInEntry(entry(), maya3.served, [mayaLink], 2);
        expect(folded).toMatchObject({ changed: true, needsCheck: false });
        expect(folded.entry).toEqual({ ...maya3.entry([...MANAGER]), sinceVersion: 2 });
        // Made on two of her devices at once: the same keys, so no fork.
        const again = await upgrade(maya);
        expect(again.link.signature).not.toBe(mayaLink.signature);
        const both = await foldInEntry(entry(), maya3.served, [mayaLink, again.link], 2);
        expect(both.changed).toBe(true);
    });

    test('never go in by another person’s link, a changed one, or none', async () => {
        const flipped = decode(mayaLink.signature);
        const lies: [string, MemberLink[]][] = [
            ['none', []],
            ['Sam’s', [samLink]],
            ['Sam’s keys under her name', [{ ...mayaLink, ...samLink } as MemberLink]],
        ];
        // Each of the three signatures counts: Ed25519, the old ML-DSA key and the new one.
        for (const at of [0, 64, 64 + 3309]) {
            const signature = flipped.slice();
            signature[at]! ^= 1;
            lies.push([`byte ${at}`, [{ ...mayaLink, signature: encode(signature) }]]);
        }
        for (const [name, links] of lies)
            expect(await foldInEntry(entry(), maya3.served, links, 2), name).toMatchObject({
                changed: false,
                needsCheck: true,
            });
        // The link holds, but the keys served beside it don't belong together.
        const mixed = { ...maya3.served, kemPublicKey: sam3.served.kemPublicKey };
        expect((await foldInEntry(entry(), mixed, [mayaLink], 2)).changed).toBe(false);
    });

    test('go in after an upgrade and a replacement, and not along a replacement of another version', async () => {
        const later = await replaceKeys(maya3);
        const both = await foldInEntry(entry(), later.next.served, [later.link, mayaLink], 2);
        expect(both).toMatchObject({ changed: true });
        // Straight from the upgraded entry too, and never back to the keys before.
        const upgraded = maya3.entry([...MANAGER]);
        expect((await foldInEntry(upgraded, later.next.served, [later.link], 3)).changed).toBe(
            true,
        );
        expect((await foldInEntry(upgraded, maya.served, [mayaLink], 3)).changed).toBe(false);
        const skipped = await replaceKeys(maya3, maya3.keyVersion + 1);
        const lie = [mayaLink, skipped.link];
        expect((await foldInEntry(entry(), skipped.next.served, lie, 2)).changed).toBe(false);
    });

    test('start a family, or join it by a pin, only if they belong together', async () => {
        const own = await ownRosterEntry(maya.userId, maya3.served, { roles: [...MANAGER] });
        expect(own).toEqual(maya3.entry([...MANAGER]));
        const options = { roles: [], rosterVersion: 5 };
        const joined = await newRosterEntry(await kim3.pin(), kim3.served, options);
        expect(joined).toEqual({ ...kim3.entry([]), sinceVersion: 5 });
        const mixed = { ...kim3.served, encryptionPublicKey: kim.served.encryptionPublicKey };
        await expect(ownRosterEntry(kim.userId, mixed, options)).rejects.toThrow('this account');
        await expect(
            newRosterEntry(
                { ...(await kim3.pin()), encryptionPublicKey: kim.served.encryptionPublicKey },
                mixed,
                options,
            ),
        ).rejects.toThrow('words were checked');
        const contact = { email: 'a@example.com', name: 'Kim', pinnedAt: CHECKED };
        const trusted = await trustAsGroupDoes(await upTo(3), kim.userId, kim3.served, contact);
        const { email: _, name: __, pinnedAt: ___, ...keys } = await kim3.pin();
        expect(trusted).toMatchObject(keys);
    });
});

describe('a record in a family folder', () => {
    const trustOf = async (chain: AcceptedRosters, served: Person, links: MemberLink[]) => {
        const trust = await groupWriterTrust({
            groupId: GROUP,
            areas: { [AREA]: 1 },
            reading: { status: 'accepted', chain },
            workspaceId: AREA,
            writerUserId: served.userId,
            pinned: null,
            served: served.served,
            links,
        });
        if (trust.trust !== 'roster') throw new Error(trust.trust);
        return {
            current: encode(trust.signer.current),
            retired: trust.signer.retired.map((key) => encode(key)),
        };
    };

    test('is by the writer’s present key before and after an upgrade, never by a replaced one', async () => {
        const present = { current: kim.served.signingPublicKey, retired: [] };
        expect(await trustOf(await upTo(2), kim3, [kimLink])).toEqual(present);
        expect(await trustOf(await upTo(3), kim3, [kimLink])).toEqual(present);
        // Replaced on purpose later, that key is one she has replaced.
        const { next, link } = await replaceKeys(kim3);
        for (const version of [2, 3]) {
            const trust = await trustOf(await upTo(version), next, [kimLink, link]);
            expect(trust.current, `list ${version}`).toBe(next.served.signingPublicKey);
            expect(new Set(trust.retired)).toEqual(new Set([kim.served.signingPublicKey]));
        }
    });
});

/*
 * A key that never signed version 1 (docs/identity-v3-design.md 4), in a family folder: as in My files, whether the
 * reader noted it or the member's own signatures show it. Never on a word of the list's or the server's.
 */
describe('a version 1 record in a family folder', () => {
    let began: Person, replaced: Person, replacedLink: MemberLink;
    beforeAll(async () => {
        const seeds = {
            encryption: pattern(32, 201),
            signing: pattern(32, 202),
            mlDsa: pattern(32, 203),
            kem: pattern(64, 204),
        };
        began = await personOf(5, kim.userId, 1, 3, seeds);
        ({ next: replaced, link: replacedLink } = await replaceKeys(began));
    });
    /* A list with `member` on it, and one they have left. */
    const listWith = async (member: Person, status: 'active' | 'left' = 'active') => {
        const own = await history();
        await own.roster(maya, [maya.entry([...MANAGER]), member.entry([])]);
        if (status === 'left')
            await own.roster(maya, [maya.entry([...MANAGER]), member.entry([], 2, 'left')]);
        return acceptedOf(own, [maya, member]);
    };
    const trusts = (keys: Person, noted: Person[] = [], retired: Person[] = []): TrustedSigner => ({
        current: decode(keys.served.signingPublicKey),
        retired: retired.map((who) => decode(who.served.signingPublicKey)),
        onlyVersion2: noted.map((who) => decode(who.served.signingPublicKey)),
    });
    type Known = {
        served?: Partial<Person['served']> | null;
        links?: MemberLink[] | null;
        personal?: TrustedSigner;
    };
    const verdictsOf = (chain: AcceptedRosters, member: Person, known: Known) =>
        recordVerdicts({
            groupId: GROUP,
            workspaceId: AREA,
            reading: { status: 'accepted', chain },
            writers: [
                {
                    userId: member.userId,
                    pinned: null,
                    served: known.served === null ? null : { ...member.served, ...known.served },
                    links: known.links === undefined ? [] : known.links,
                    personal: null,
                },
            ],
            trusted: new Map(known.personal ? [[member.userId, known.personal]] : []),
            me: maya.userId,
            areas: { [AREA]: 1 },
        });
    const statements = () => metadataStatements(RECORD, ENVELOPE);
    const said = async (chain: AcceptedRosters, by: Person, now: Person, known: Known = {}) => {
        const signature = encode(await recordSignature(by.signer.signingKey));
        return (await verdictsOf(chain, now, known)(statements, now.userId, signature)).integrity;
    };

    test('reads the same as in My files where the reader noted the key, for a member and a former one', async () => {
        const signature = await recordSignature(kim3.signer.signingKey);
        for (const [noted, inMyFiles, member, former] of [
            [[], 'verified', 'verified', 'former-member'],
            [[began], 'verified', 'verified', 'former-member'],
            [[kim3], 'bad-signature', 'bad-signature', 'bad-signature'],
        ] as const) {
            const personal = trusts(kim3, [...noted]);
            expect(await integrityOf(statements, signature, personal)).toBe(inMyFiles);
            expect(await said(await listWith(kim3), kim3, kim3, { personal })).toBe(member);
            const left = await listWith(kim3, 'left');
            expect(await said(left, kim3, kim3, { personal })).toBe(former);
        }
        // An earlier key of theirs the same, once the links lead from it.
        const list = await listWith(began);
        const links = [replacedLink];
        const personal = trusts(replaced, [began], [began]);
        const earlier = await recordSignature(began.signer.signingKey);
        expect(await integrityOf(statements, earlier, personal)).toBe('bad-signature');
        expect(await said(list, began, replaced, { links, personal })).toBe('bad-signature');
    });

    test('isn’t by somebody whose first keys were already version 3, by their keys statement alone', async () => {
        const list = await listWith(began);
        expect(await said(list, began, began)).toBe('bad-signature');
        // Without the statement, or with one that isn’t of these keys, it reads as it did.
        for (const keysSignature of [undefined, kim3.served.keysSignature])
            expect(await said(list, began, began, { served: { keysSignature } })).toBe('verified');
        expect(await said(list, began, began, { served: null })).toBe('verified');
        // Somebody who upgraded signed with that key before, whatever version the server says it is.
        const upgraded = await listWith(kim3);
        expect(await said(upgraded, kim3, kim3, { served: { keyVersion: 1 } })).toBe('verified');
        expect(await said(upgraded, kim3, kim3, { links: [kimLink] })).toBe('verified');
    });

    test('isn’t by keys that replaced version 3 ones, by the links alone', async () => {
        const links = [kimLink];
        const { next, link } = await replaceKeys(kim3);
        links.push(link);
        for (const at of [kim, kim3, next]) {
            const list = await listWith(at);
            expect(await said(list, next, next, { links })).toBe('bad-signature');
            // Nor when all that is served of the way there is the last of it.
            if (at !== kim)
                expect(await said(list, next, next, { links: [link] })).toBe('bad-signature');
            if (at !== next) expect(await said(list, kim3, next, { links })).toBe('retired-key');
        }
        // One that doesn't hold, or none, shows nothing: it reads as it did.
        const list = await listWith(next);
        const wrong = { ...link, signature: replacedLink.signature } as MemberLink;
        for (const served of [[kimLink, wrong], [], null])
            expect(await said(list, next, next, { links: served })).toBe('verified');
    });

    test('nor when a key change has kept it, by its writer or by whoever made the change', async () => {
        const [old, key] = [pattern(32, 211), pattern(32, 212)];
        const envelope = await sealMetadata(
            { name: 'budget.ods', mime: null, size: 9, modified: null },
            old,
            RECORD,
        );
        /* What `writer` signed in version 1, locked again by `by` in version 1. */
        const keptBy = async (writer: Person, by: Person): Promise<RekeyedRecord> => {
            const now = await rekeyEnvelope(envelope, old, key, metadataContext(RECORD));
            const origin = {
                envelope,
                signerId: writer.userId,
                signature: await signStatement(
                    await metadataStatement(RECORD, envelope),
                    writer.signer.signingKey,
                ),
                keyEnvelope: await wrapOriginKey(originOpeningKey(envelope, old), key, {
                    workspaceId: AREA,
                    nodeId: NODE,
                    keyEpoch: 2,
                    record: { kind: 'metadata', metadataVersion: 1 },
                    originEnvelope: envelope,
                }),
            };
            return {
                record: 'metadata',
                statement: RECORD,
                keyEpoch: 2,
                envelope: now,
                origin,
                rekeySignature: await signStatement(
                    await metadataRekeyedStatement({ ...RECORD, keyEpoch: 2 }, now, origin),
                    by.signer.signingKey,
                ),
            };
        };
        const read = async (chain: AcceptedRosters, writer: Person, by: Person, known: Known) => {
            const member = writer === sam ? by : writer;
            const { origin, rekeyer, bound } = await verdictsOf(chain, member, known).rekeyed(
                await keptBy(writer, by),
                key,
                by.userId,
            );
            return [origin.integrity, rekeyer.integrity, bound];
        };
        for (const [status, as] of [
            ['active', 'verified'],
            ['left', 'former-member'],
        ] as const) {
            const list = await listWith(kim3, status);
            for (const [personal, reads] of [
                [undefined, as],
                [trusts(kim3, [kim3]), 'bad-signature'],
            ] as const) {
                const known = { personal };
                expect(await read(list, kim3, sam, known)).toEqual([reads, 'unknown-signer', true]);
                expect((await read(list, sam, kim3, known))[1]).toBe(reads);
            }
        }
        // By the member's own signature the same, with nothing noted.
        expect((await read(await listWith(began), began, sam, {}))[0]).toBe('bad-signature');
    });

    test('nor does the list of a past key hold by such a key', async () => {
        const list = {
            version: 1,
            workspaceId: AREA,
            nodeId: NODE,
            closes: { key: new Uint8Array(16).fill(9) },
            signer: { userId: began.userId, keyVersion: 1 },
        };
        const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(0)));
        const signed = await signHistoryList(list, 0, sum, began.signer.signingKey);
        const chain = await listWith(began);
        const by = async (known: Known) =>
            historyListBy(
                list,
                new Uint8Array(0),
                signed.signature,
                await verdictsOf(chain, began, known).listSigner(began.userId),
            );
        expect(await by({ served: { keysSignature: undefined } })).toEqual(signed.statementDigest);
        expect(await by({})).toBeNull();
    });
});

/* One signed in version 2, by both halves, under the pair of keys its key version had. */
/* `who`'s keys as somebody's pin has them. */
const pinOf = async ({ keyVersion, served }: Person) => ({
    keyVersion,
    encryptionPublicKey: served.encryptionPublicKey,
    signingPublicKey: served.signingPublicKey,
    mlDsaPublicKeyHash: (await servedKeyDigest(served.mlDsaPublicKey))!,
});
describe('a version 2 record in a family folder', () => {
    let replaced: Person, link: MemberLink;
    beforeAll(async () => {
        ({ next: replaced, link } = await replaceKeys(kim3));
    });
    const NAME: SignedRecord = { record: 'metadata', statement: RECORD, envelope: ENVELOPE };
    const statements = () => metadataStatements(RECORD, ENVELOPE);
    /* What `by` signs, as a row has it, with its lattice half. */
    const signedBy2 = async (by: Person, form: Exclude<RecordForm, 'rekeyed'> = 'written') => {
        const writer = { kind: 'account' as const, userId: by.userId, keyVersion: by.keyVersion };
        const message = await recordStatement(NAME, { form, writer });
        const { signature, places } = await signBatch([message], writer, by.signer.mlDsaSecretKey);
        return {
            row: packRecordSignature({
                form,
                writer: 'account',
                version: by.keyVersion,
                linkId: null,
                originVersion: null,
                held: false,
                signature: await signStatement(message, by.signer.signingKey),
            }),
            proof: { ...places[0]!, signature } as BatchProof,
        };
    };
    type Row = Awaited<ReturnType<typeof signedBy2>>;
    /* `who`'s keys as this person's own pin has them. */
    const pinnedAs = async (who: Person) => ({ ...(await pinOf(who)), trustedVia: null });
    const listOf = async (...lists: ReturnType<Person['entry']>[]) => {
        const own = await history();
        for (const entry of lists) await own.roster(maya, [maya.entry([...MANAGER]), entry]);
        return acceptedOf(own, [maya, kim, kim3, replaced]);
    };
    type Reader = Partial<Parameters<typeof recordVerdicts>[0]['writers'][number]> & {
        chain: AcceptedRosters | null;
        me?: Person;
        signer?: Person | null;
        /* By the Ed25519 half alone. */
        alone?: true;
    };
    /* What a reader who was served what `now` has of Kim judges by, with `row`'s half. */
    const verdictsTo = (row: Row, now: Person, reader: Reader) => {
        const { chain, me = maya, signer: _whose, alone, ...writer } = reader;
        const trusted = new Map<string, TrustedSigner>();
        const keysOf = (who: Person, retired: Person[] = []) => ({
            current: decode(who.served.signingPublicKey),
            retired: retired.map((one) => decode(one.served.signingPublicKey)),
        });
        if (writer.personal) trusted.set(kim.userId, keysOf(now));
        trusted.set(me.userId, keysOf(me));
        return recordVerdicts({
            groupId: GROUP,
            workspaceId: AREA,
            reading: chain ? { status: 'accepted', chain } : { status: 'unavailable' },
            writers: [
                {
                    userId: kim.userId,
                    pinned: null,
                    served: now.served,
                    links: [],
                    personal: null,
                    ...writer,
                },
            ],
            trusted,
            me: me.userId,
            own: { current: me.served, retired: [] },
            areas: { [AREA]: 1 },
            proofOf: alone
                ? edAlone
                : (ed) => (encode(ed) === encode(edHalf(row.row)) ? row.proof : null),
        });
    };
    /* What is said of `row`, which names Kim. */
    const read = async (row: Row, now: Person, reader: Reader) => {
        const { signer = kim } = reader;
        const verdict = verdictsTo(row, now, reader);
        const id = signer?.userId ?? null;
        const { integrity, via } = await verdict(statements, id, encode(row.row), () => NAME);
        return via ? `${integrity} by the family` : integrity;
    };

    test('the list of a past key is checked by both halves too, and by whose keys the family has', async () => {
        /* A list of no versions, closed by `by`. */
        const closedBy = async (by: Person) => {
            const signer = { userId: by.userId, keyVersion: by.keyVersion };
            const list = {
                version: 2,
                workspaceId: AREA,
                nodeId: NODE,
                closes: { key: new Uint8Array(16).fill(9) },
                signer,
            };
            const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(0)));
            const made = await signHistoryList(list, 0, sum, by.signer.signingKey);
            const writer = { kind: 'account' as const, ...signer };
            const { signature, places } = await signBatch(
                [made.statement],
                writer,
                by.signer.mlDsaSecretKey,
            );
            const row = packRecordSignature({
                form: 'written',
                writer: 'account',
                version: by.keyVersion,
                linkId: null,
                originVersion: null,
                held: false,
                signature: made.signature,
            });
            const proof = { ...places[0]!, signature } as BatchProof;
            return { list, row, proof, digest: made.statementDigest };
        };
        type Closed = Awaited<ReturnType<typeof closedBy>>;
        const said = async ({ list, ...row }: Closed, now: Person, reader: Reader) => {
            const signer = await verdictsTo(row, now, reader).listSigner(kim.userId);
            const held = await historyListBy(list, new Uint8Array(0), row.row, signer);
            return held && held !== 'unchecked' ? encode(held) === encode(row.digest) : held;
        };
        const [chain, left, nobody] = [
            await listOf(kim3.entry([])),
            await listOf(kim3.entry([]), kim3.entry([], 2, 'left')),
            await listOf(sam.entry([])),
        ];
        const closed = await closedBy(kim3);
        // Closed while they were a member, it stands after they left.
        expect(await said(closed, kim3, { chain })).toBe(true);
        expect(await said(closed, kim3, { chain: left })).toBe(true);
        expect(await said({ ...closed, proof: null as never }, kim3, { chain })).toBe('unchecked');
        // Keys of theirs the family hasn't heard of may be theirs; another's under their name are not.
        expect(await said(await closedBy(replaced), kim3, { chain })).toBe('unchecked');
        const forged = await closedBy({ ...maya3, userId: kim.userId });
        expect(await said(forged, kim3, { chain })).toBeNull();
        // Their larger key didn't come: the list waits for it, as the Ed25519 half tells. Another's doesn't, nor does any
        // while the family's own list isn't here.
        const without = { chain, served: null };
        expect(await said(closed, kim3, without)).toBe('unchecked');
        expect(await said(closed, kim3, { ...without, alone: true })).toBe(true);
        expect(await said(forged, kim3, { ...without, alone: true })).not.toBe(true);
        expect(await said(closed, kim3, { chain: null, alone: true })).toBe('unchecked');
        // Nobody who was never on it closes a key here, whoever this person trusts.
        const known = {
            current: kim3.served.signingPublicKey,
            retired: [],
            pin: await pinOf(kim3),
        };
        expect(await said(closed, kim3, { chain: nobody, personal: known })).toBeNull();
        expect(await said(closed, kim3, { chain: null })).toBe('unchecked');
        // This person's own, by their own keys.
        const mine = await closedBy(kim3);
        expect(await said(mine, kim3, { chain, me: kim3 })).toBe(true);
    });

    test('is its member’s once both halves hold, and a former member’s after they left', async () => {
        const [chain, left] = [
            await listOf(kim3.entry([])),
            await listOf(kim3.entry([]), kim3.entry([], 2, 'left')),
        ];
        const [row, other] = [await signedBy2(kim3), await signedBy2(kim3, 'saved')];
        expect(await read(row, kim3, { chain })).toBe('verified by the family');
        expect(await read(other, kim3, { chain })).toBe('saved-from-link by the family');
        expect(await read(await signedBy2(kim3, 'resealed'), kim3, { chain })).toBe('resealed');
        expect(await read(row, kim3, { chain: left })).toBe('former-member');
        for (const list of [chain, left]) {
            const said = (over: Partial<Row>) => read({ ...row, ...over }, kim3, { chain: list });
            expect(await said({ proof: null as never })).toBe('unchecked');
            expect(await said({ proof: other.proof })).toBe('bad-signature');
            expect(await said({ row: other.row, proof: row.proof })).toBe('bad-signature');
        }
        // Nobody's name on it: whoever that was.
        expect(await read(row, kim3, { chain, signer: null })).toBe('unknown-signer');
    });

    test('is copied for what it is once both halves hold, and not at all while that can’t be told', async () => {
        const chain = await listOf(kim3.entry([]));
        const copied = async (row: Row, over: Partial<Row> = {}) => {
            const { row: signature, proof } = { ...row, ...over };
            const verdict = recordVerdicts({
                groupId: GROUP,
                workspaceId: AREA,
                reading: { status: 'accepted', chain },
                writers: [
                    {
                        userId: kim.userId,
                        pinned: null,
                        served: kim3.served,
                        links: [],
                        personal: null,
                    },
                ],
                trusted: new Map(),
                me: maya.userId,
                areas: { [AREA]: 1 },
                proofOf: () => proof,
            });
            return judgeWith(verdict)({
                statements,
                signed: () => NAME,
                signer: kim.userId,
                signature: encode(signature),
            });
        };
        const [row, other] = [await signedBy2(kim3), await signedBy2(kim3, 'saved')];
        expect(await copied(row)).toBe('ordinary');
        expect(await copied(other)).toBe('saved');
        expect(await copied(row, { proof: other.proof })).toBe('resealed');
        const later = Uint8Array.from(row.row, (byte, at) => (at === 1 ? 9 : byte));
        for (const over of [{ proof: null as never }, { row: later }])
            await expect(copied(row, over)).rejects.toThrow('couldn’t check who wrote this');
    });

    test('counts under new keys before the list has them, along a link that holds', async () => {
        const row = await signedBy2(kim3);
        const chain = await listOf(kim.entry([]));
        const wrong = { ...kimLink, signature: mayaLink.signature } as MemberLink;
        expect(await read(row, kim3, { chain, links: [kimLink] })).toBe('verified by the family');
        for (const links of [[], [wrong], null])
            expect(await read(row, kim3, { chain, links })).toBe('unchecked');
        // And two steps on.
        const next = await signedBy2(replaced);
        const links = [kimLink, link];
        expect(await read(next, replaced, { chain, links })).toBe('verified by the family');
        expect(await read(row, replaced, { chain, links })).toBe('retired-key');
    });

    test('is under a replaced pair only where the family knew its member by it', async () => {
        const row = await signedBy2(kim3);
        const links = [kimLink, link];
        for (const chain of [
            await listOf(kim3.entry([])),
            await listOf(kim3.entry([]), { ...replaced.entry([]), sinceVersion: 1 }),
        ])
            expect(await read(row, replaced, { chain, links })).toBe('retired-key');
        // They came with the new keys: whose the old ones were is nothing the list says.
        const chain = await listOf(replaced.entry([]));
        expect(await read(row, replaced, { chain, links })).toBe('unchecked');
        // Nor under one from before somebody else's keys, which this person has for that member.
        const left = await listOf(
            kim3.entry([]),
            { ...replaced.entry([]), sinceVersion: 1 },
            { ...replaced.entry([], 3, 'left'), sinceVersion: 1 },
        );
        const { signingPublicKey, encryptionPublicKey, mlDsaPublicKey } = sam.served;
        const pinned = {
            keyVersion: 1,
            encryptionPublicKey,
            signingPublicKey,
            mlDsaPublicKeyHash: (await servedKeyDigest(mlDsaPublicKey))!,
            trustedVia: null,
        };
        expect(await read(row, replaced, { chain: left, links })).toBe('former-member');
        expect(await read(row, replaced, { chain: left, links, pinned })).toBe('unchecked');
        // The same where the list has the old ones still, and only the link the new.
        const lagging = await listOf(kim3.entry([]), kim3.entry([], 2, 'left'));
        expect(await read(row, replaced, { chain: lagging, links })).toBe('former-member');
        expect(await read(row, replaced, { chain: lagging, links, pinned })).toBe('unchecked');
        // Never tried under another pair than the one it names.
        const named = await signedBy2({ ...kim3, keyVersion: replaced.keyVersion });
        expect(await read(named, replaced, { chain, links })).toBe('bad-signature');
    });

    test('goes by the member’s own word for a key version before a manager’s', async () => {
        const row = await signedBy2(kim3);
        const chain = await listOf({ ...kim3.entry([]), keyVersion: 1000 });
        expect(await read(row, kim3, { chain })).toBe('verified by the family');
        const [unsaid, links] = [{ ...kim3.served, keysSignature: undefined }, [link]];
        expect(await read(row, kim3, { chain, served: unsaid })).toBe('unchecked');
        const next = { ...replaced.served, keysSignature: undefined };
        expect(await read(row, replaced, { chain, served: next, links })).toBe('retired-key');
        // Nor by the server's, where nobody signed it.
        const lie = { ...unsaid, keyVersion: 7 };
        const listed = await listOf(kim3.entry([]));
        expect(await read(row, kim3, { chain: listed, served: lie })).toBe(
            'verified by the family',
        );
    });

    test('isn’t called wrong under a key version that only a manager gave', async () => {
        const [row, other] = [await signedBy2(kim3), await signedBy2(kim3, 'saved')];
        // Kim signed it with the keys she replaced. The list gives her new ones that version, and nobody her word.
        const lie = { ...replaced.entry([]), keyVersion: kim3.keyVersion };
        const served = { ...replaced.served, keysSignature: undefined };
        expect(await read(row, replaced, { chain: await listOf(lie), served })).toBe('unchecked');
        // Where it is hers, the same failure is one.
        const chain = await listOf(kim3.entry([]));
        const wrong = { ...row, proof: other.proof };
        expect(await read(wrong, kim3, { chain })).toBe('bad-signature');
        const unsaid = { ...kim3.served, keysSignature: undefined };
        expect(await read(wrong, kim3, { chain, served: unsaid })).toBe('unchecked');
        expect(await read(wrong, replaced, { chain, links: [link] })).toBe('bad-signature');
        // Hers too by the link that led to the keys she joined with, which nobody has to follow.
        const joined = await listOf(replaced.entry([]));
        const [mine, not] = [await signedBy2(replaced), await signedBy2(replaced, 'saved')];
        const mixed = { ...mine, proof: not.proof };
        const now = { chain: joined, served: { ...replaced.served, keysSignature: undefined } };
        expect(await read(mixed, replaced, { ...now, links: [link] })).toBe('bad-signature');
        // One that doesn't hold says nothing, nor does any of the keys they replaced.
        const broken = { ...link, signature: mayaLink.signature } as MemberLink;
        for (const links of [[], [broken]])
            expect(await read(mixed, replaced, { ...now, links })).toBe('unchecked');
        expect(await read(row, replaced, { ...now, links: [link] })).toBe('unchecked');
    });

    test('is read past a link that isn’t one, as version 1 is', async () => {
        const [chain, lagging] = [await listOf(kim3.entry([])), await listOf(kim.entry([]))];
        const old = {
            row: await signStatement(
                await metadataStatement(RECORD, ENVELOPE),
                kim.signer.signingKey,
            ),
            proof: null as never,
        };
        const broken = [null, 'no link', { ...kimLink, newMlDsaPublicKey: 7 }] as never[];
        for (const row of [old, await signedBy2(kim3)])
            for (const reader of [
                { chain, links: broken },
                { chain: lagging, links: [...broken, kimLink] },
            ])
                expect(await read(row, kim3, reader)).toBe('verified by the family');
    });

    test('has a person’s own keys looked up only where the family says nothing, and once', async () => {
        const row = await signedBy2(kim3);
        const { keyVersion, served } = kim3;
        const pin = {
            keyVersion,
            encryptionPublicKey: served.encryptionPublicKey,
            signingPublicKey: served.signingPublicKey,
            mlDsaPublicKeyHash: await servedKeyDigest(served.mlDsaPublicKey),
        };
        for (const [chain, times] of [
            [await listOf(kim3.entry([])), 0],
            [await listOf(sam.entry([])), 1],
        ] as const) {
            let looked = 0;
            const personal = {
                current: served.signingPublicKey,
                retired: [],
                get pin() {
                    looked++;
                    return pin;
                },
            };
            const verdict = recordVerdicts({
                groupId: GROUP,
                workspaceId: AREA,
                reading: { status: 'accepted', chain },
                writers: [{ userId: kim.userId, pinned: null, served, links: [], personal }],
                trusted: new Map([
                    [kim.userId, { current: decode(served.signingPublicKey), retired: [] }],
                ]),
                me: maya.userId,
                areas: { [AREA]: 1 },
                proofOf: () => row.proof,
            });
            const one = () => verdict(statements, kim.userId, encode(row.row), () => NAME);
            for (const said of [await one(), await one(), await one()])
                expect(said.integrity).toBe('verified');
            expect(looked).toBe(times);
        }
    });

    test('accuses nobody where the keys can’t be told', async () => {
        const row = await signedBy2(kim3);
        const chain = await listOf(kim3.entry([]));
        const { mlDsaPublicKey } = maya3.served;
        for (const reader of [
            { chain: null },
            { chain, served: null, links: null },
            // Their account is gone, and what the server kept of its keys may come yet.
            { chain, served: null, links: null, gone: true, kept: 'no answer' as const },
            { chain, served: { ...kim3.served, mlDsaPublicKey } },
        ])
            expect(await read(row, kim3, reader)).toBe('unchecked');
        // Nothing will come any more: whose it is can't be told, for good.
        const nothing = { chain, served: null, links: null, gone: true };
        expect(await read(row, kim3, nothing)).toBe('untold');
        // As one that can't be read, which is wrong only where whose it isn't can be told.
        const cut = { ...row, row: row.row.slice(0, -1) };
        expect(await read(cut, kim3, nothing)).toBe('untold');
        expect(await read(cut, kim3, { chain })).toBe('bad-signature');
        // Keys kept of an account that is gone count like any other, by the list.
        const kept = { chain, gone: true };
        expect(await read(row, kim3, kept)).toBe('verified by the family');
        // A form that came after this app says so whoever it names, and whatever is known of them.
        const later = {
            ...row,
            row: Uint8Array.from(row.row, (byte, at) => (at === 1 ? 9 : byte)),
        };
        const pinned = {
            keyVersion: 1,
            encryptionPublicKey: sam.served.encryptionPublicKey,
            signingPublicKey: sam.served.signingPublicKey,
            mlDsaPublicKeyHash: (await servedKeyDigest(sam.served.mlDsaPublicKey))!,
            trustedVia: null,
        };
        expect(await read(row, kim3, { chain, pinned })).toBe('key-conflict');
        for (const reader of [
            { chain },
            { chain: null },
            { chain, pinned },
            { chain, signer: null },
        ])
            expect(await read(later, kim3, reader)).toBe('newer-app');
    });

    test('of somebody who is gone names nobody where nothing joins the pin and the list, and isn’t copied', async () => {
        const chain = await listOf(replaced.entry([]));
        const pinned = await pinnedAs(kim3);
        const gone = async (by: Person, over: Partial<GroupWriter>) => {
            const { row, proof } = await signedBy2(by);
            const verdict = recordVerdicts({
                groupId: GROUP,
                workspaceId: AREA,
                reading: { status: 'accepted', chain },
                writers: [
                    {
                        userId: kim.userId,
                        pinned,
                        served: replaced.served,
                        links: [link],
                        gone: true,
                        personal: null,
                        ...over,
                    },
                ],
                trusted: new Map(),
                me: maya.userId,
                areas: { [AREA]: 1 },
                proofOf: () => proof,
                signs: true,
            });
            const signature = encode(row);
            const signed = () => NAME;
            const { integrity } = await verdict(statements, kim.userId, signature, signed);
            const record = { statements, signed, signer: kim.userId, signature };
            return [integrity, await judgeWith(verdict)(record).catch(() => 'refused')];
        };
        // The link they signed joins the pin to the keys on the list.
        expect(await gone(replaced, {})).toEqual(['verified', 'ordinary']);
        for (const over of [
            { served: null, links: null },
            { links: [] },
            { links: [{ ...link, signature: mayaLink.signature } as MemberLink] },
        ])
            for (const by of [replaced, kim3])
                expect(await gone(by, over)).toEqual(['untold', 'refused']);
        // The server's word that they are gone, of somebody who is there.
        const stranger = { pinned: await pinnedAs(sam) };
        expect(await gone(replaced, stranger)).toEqual(['untold', 'refused']);
        expect(await gone(replaced, { ...stranger, gone: false })).toEqual([
            'key-conflict',
            'resealed',
        ]);
    });

    test('is signed again by the keys the server kept, and one in version 1 as it was before it kept any', async () => {
        // The pin has the keys she upgraded from, and the link leads to those on the list.
        const chain = await listOf(kim3.entry([]));
        const pinned = await pinnedAs(kim);
        const signature = await signStatement(
            await metadataStatement(RECORD, ENVELOPE),
            kim.signer.signingKey,
        );
        const said = async (kept: boolean, signs: boolean, answer?: 'no answer') => {
            const verdict = recordVerdicts({
                groupId: GROUP,
                workspaceId: AREA,
                reading: { status: 'accepted', chain },
                writers: [
                    {
                        userId: kim.userId,
                        pinned,
                        served: kept ? kim3.served : null,
                        links: kept ? [kimLink] : null,
                        gone: true,
                        kept: answer,
                        personal: null,
                    },
                ],
                trusted: new Map(),
                me: maya.userId,
                areas: { [AREA]: 1 },
                signs,
            });
            const record = {
                statements,
                signed: () => NAME,
                signer: kim.userId,
                signature: encode(signature),
            };
            const { integrity } = await verdict(statements, record.signer, record.signature);
            return [integrity, await judgeWith(verdict)(record)];
        };
        // On screen it reads better with them; what is signed by it stays what it was.
        expect((await said(true, false))[0]).toBe('verified');
        expect(await said(true, true)).toEqual(['unknown-signer', 'resealed']);
        expect(await said(false, true)).toEqual(['unknown-signer', 'resealed']);
        expect(await said(false, true, 'no answer')).toEqual(['unknown-signer', 'resealed']);
    });

    test('goes by this person’s own keys, and by their pin of somebody the list doesn’t name', async () => {
        const row = await signedBy2(kim3);
        const chain = await listOf(sam.entry([]));
        // Their own is theirs by their own keys, on the list or not.
        for (const list of [chain, await listOf(kim3.entry([]))])
            expect(await read(row, kim3, { chain: list, me: kim3 })).toBe('verified');
        expect(await read(row, kim3, { chain })).toBe('unknown-signer');
        const personal = {
            current: kim3.served.signingPublicKey,
            retired: [],
            pin: {
                keyVersion: kim3.keyVersion,
                encryptionPublicKey: kim3.served.encryptionPublicKey,
                signingPublicKey: kim3.served.signingPublicKey,
                mlDsaPublicKeyHash: await servedKeyDigest(kim3.served.mlDsaPublicKey),
            },
        };
        expect(await read(row, kim3, { chain, personal })).toBe('verified');
        const without = { chain, personal, served: null };
        expect(await read(row, kim3, without)).toBe('unchecked');
        // Somebody who never was a member, of whom the server says that it has nothing.
        expect(await read(row, kim3, { ...without, kept: 'nothing' })).toBe('untold');
        expect(await read(row, kim3, { ...without, kept: 'no answer' })).toBe('unchecked');
        // The same of one that fails under the pin. One in version 1 goes by the pin alone, as ever.
        const wrong = { ...row, row: row.row.slice(0, -1) };
        const message = await metadataStatement(RECORD, ENVELOPE);
        const old = await signStatement(message, replaced.signer.signingKey);
        const says = [
            [undefined, 'bad-signature'],
            ['nothing', 'untold'],
            ['no answer', 'unchecked'],
        ] as const;
        for (const [kept, said] of says) {
            expect(await read(wrong, kim3, { ...without, kept })).toBe(said);
            const inVersion1 = await read({ ...row, row: old }, kim3, { ...without, kept });
            expect(inVersion1).toBe('bad-signature');
        }
        const unpinned = { chain, served: null, kept: 'nothing' as const };
        expect(await read(row, kim3, unpinned)).toBe('unknown-signer');
    });

    test('in version 1 by somebody gone of whom nothing is kept accuses nobody, and is re-sealed as ever', async () => {
        const chain = await listOf(kim3.entry([]));
        const by = async (who: Person) => {
            const message = await metadataStatement(RECORD, ENVELOPE);
            const row = await signStatement(message, who.signer.signingKey);
            return (over: Partial<Reader>) =>
                read({ row, proof: null as never }, kim3, {
                    chain,
                    served: null,
                    links: null,
                    gone: true,
                    ...over,
                });
        };
        const [hers, other] = [await by(kim3), await by(replaced)];
        expect(await hers({})).toBe('verified by the family');
        expect(await other({})).toBe('unknown-signer');
        expect(await other({ kept: 'nothing' })).toBe('unknown-signer');
        // Hers may come yet, or have come and say that it isn't hers.
        expect(await other({ kept: 'no answer' })).toBe('unchecked');
        expect(await other({ served: kim3.served, links: [] })).toBe('bad-signature');
    });
});

/* One a key change kept, where its writer or whoever made the change signed in version 2. */
describe('a record locked again in a family folder', () => {
    const [old, key] = [pattern(32, 221), pattern(32, 222)];
    const seal = (name: string, under: Uint8Array) =>
        sealMetadata({ name, mime: null, size: 9, modified: null }, under, RECORD);
    let sealed: Uint8Array, replaced: Person, link: MemberLink;
    beforeAll(async () => {
        sealed = await seal('budget.ods', old);
        ({ next: replaced, link } = await replaceKeys(kim3));
    });
    const proofs = new Map<string, BatchProof>();
    const half = (signature: Uint8Array) => encode(edHalf(signature));
    /* `by`'s signature of version 2 as a row has it, its lattice half kept in `proofs`. */
    const sign2 = async (
        by: Person,
        signed: SignedRecord,
        as: { form: 'written' | 'saved' } | { form: 'rekeyed'; origin: KeptOrigin },
    ) => {
        const writer = { kind: 'account' as const, userId: by.userId, keyVersion: by.keyVersion };
        const message = await recordStatement(signed, { ...as, writer });
        const { signature, places } = await signBatch([message], writer, by.signer.mlDsaSecretKey);
        const kept = as.form === 'rekeyed' ? as.origin : null;
        const row = packRecordSignature({
            form: as.form,
            writer: 'account',
            version: by.keyVersion,
            linkId: null,
            originVersion: kept?.writer.kind === 'account' ? kept.writer.keyVersion : null,
            held: kept?.held ?? false,
            signature: await signStatement(message, by.signer.signingKey),
        });
        proofs.set(half(row), { ...places[0]!, signature });
        return row;
    };
    const nameOf = (envelope: Uint8Array): SignedRecord => ({
        record: 'metadata',
        statement: RECORD,
        envelope,
    });
    /* What `writer` signed in version `inVersions[0]`, locked again by `by` in version `inVersions[1]`. */
    const lockedAgain = async (
        writer: Person,
        by: Person,
        inVersions: readonly [1 | 2, 1 | 2] = [2, 2],
        {
            envelope,
            named = writer.keyVersion,
            held = true,
        }: { envelope?: Uint8Array; named?: number; held?: boolean } = {},
    ): Promise<RekeyedRecord> => {
        const now = envelope ?? (await rekeyEnvelope(sealed, old, key, metadataContext(RECORD)));
        const signature =
            inVersions[0] === 2
                ? await sign2(writer, nameOf(sealed), { form: 'written' })
                : await signStatement(
                      await metadataStatement(RECORD, sealed),
                      writer.signer.signingKey,
                  );
        const keyEnvelope = await wrapOriginKey(originOpeningKey(sealed, old), key, {
            workspaceId: AREA,
            nodeId: NODE,
            keyEpoch: 2,
            record: { kind: 'metadata', metadataVersion: 1 },
            originEnvelope: sealed,
        });
        const origin = { envelope: sealed, signerId: writer.userId, signature, keyEnvelope };
        const rekeySignature =
            inVersions[1] === 2
                ? await sign2(by, nameOf(now), {
                      form: 'rekeyed',
                      origin: {
                          writer: { kind: 'account', userId: writer.userId, keyVersion: named },
                          envelope: sealed,
                          signature: edHalf(signature),
                          keyEpoch: 2,
                          keyEnvelope,
                          held,
                      },
                  })
                : await signStatement(
                      await metadataRekeyedStatement({ ...RECORD, keyEpoch: 2 }, now, origin),
                      by.signer.signingKey,
                  );
        return {
            record: 'metadata',
            statement: RECORD,
            keyEpoch: 2,
            envelope: now,
            origin,
            rekeySignature,
        };
    };
    /* The same record, with the change signed anew by `by` in version 1. */
    const relocked = async (record: RekeyedRecord, by: Person): Promise<RekeyedRecord> => ({
        ...record,
        rekeySignature: await signStatement(
            await metadataRekeyedStatement(
                { ...RECORD, keyEpoch: 2 },
                record.envelope,
                record.origin as Parameters<typeof metadataRekeyedStatement>[2],
            ),
            by.signer.signingKey,
        ),
    });
    /* A list for each entry of Kim's, Maya's own beside it. */
    const listOf = async (manager: Person, ...entries: ReturnType<Person['entry']>[]) => {
        const own = await history();
        for (const entry of entries)
            await own.roster(manager, [manager.entry([...MANAGER]), entry]);
        return acceptedOf(own, [maya, maya3, kim, kim3, replaced]);
    };
    type Writers = Parameters<typeof recordVerdicts>[0]['writers'];
    const verdictsOf = (
        chain: AcceptedRosters,
        served: readonly Person[],
        links: MemberLink[] = [],
        over: Partial<Writers[number]> = {},
        without: readonly Uint8Array[] = [],
        signs = false,
        held?: HeldHalves,
    ) =>
        recordVerdicts({
            groupId: GROUP,
            workspaceId: AREA,
            reading: { status: 'accepted', chain },
            writers: served.map((who) => ({
                userId: who.userId,
                pinned: null,
                served: who.served,
                links: who.userId === kim.userId ? links : [],
                personal: null,
                ...(who.userId === kim.userId ? over : {}),
            })),
            trusted: new Map(
                over.personal
                    ? [[kim.userId, { current: decode(over.personal.current), retired: [] }]]
                    : [],
            ),
            me: sam.userId,
            areas: { [AREA]: 1 },
            signs,
            held,
            proofOf: (ed) =>
                without.some((row) => half(row) === encode(ed))
                    ? null
                    : (proofs.get(encode(ed)) ?? null),
        });
    const read = async (
        record: RekeyedRecord,
        by: Person | null,
        ...of: Parameters<typeof verdictsOf>
    ) => {
        const said = await verdictsOf(...of).rekeyed(record, key, by?.userId ?? null);
        return [said.origin.integrity, said.rekeyer.integrity, said.bound];
    };

    test('is its writer’s, whoever locked it, and a former member’s after they left', async () => {
        const chain = await listOf(maya3, kim3.entry([]));
        const left = await listOf(maya3, kim3.entry([]), kim3.entry([], 2, 'left'));
        const people = [maya3, kim3];
        const row = await lockedAgain(kim3, maya3);
        expect(await read(row, maya3, chain, people)).toEqual(['verified', 'verified', true]);
        expect(await read(row, maya3, left, people)).toEqual(['former-member', 'verified', true]);
        const hers = await lockedAgain(maya3, kim3);
        expect(await read(hers, kim3, left, people)).toEqual(['verified', 'former-member', true]);
        // Either half held back is that person's alone, and accuses nobody.
        const [writers, lockers] = [row.origin.signature!, row.rekeySignature!];
        const without = (one: Uint8Array) => read(row, maya3, chain, people, [], {}, [one]);
        expect(await without(writers)).toEqual(['unchecked', 'verified', true]);
        expect(await without(lockers)).toEqual(['verified', 'unchecked', true]);
        // Something else than what was written, as whoever locked it signed.
        const swapped = await lockedAgain(kim3, maya3, [2, 2], { envelope: await seal('x', key) });
        // That needs nobody's keys but hers.
        for (const over of [{}, { served: null, links: null }]) {
            const reads = await read(swapped, maya3, chain, people, [], over);
            expect(reads).toEqual(['bad-signature', 'verified', false]);
        }
    });

    test('needs neither half once both were good, but its people are judged anew', async () => {
        const chain = await listOf(maya3, kim3.entry([]));
        const people = [maya3, kim3];
        const row = await lockedAgain(kim3, maya3);
        const neither = [row.origin.signature!, row.rekeySignature!];
        const held = createHeldHalves();
        const said = (without: readonly Uint8Array[], of = chain, over = {}) =>
            read(row, maya3, of, people, [], over, without, false, held);
        expect(await said(neither)).toEqual(['unchecked', 'unchecked', true]);
        expect(await said([])).toEqual(['verified', 'verified', true]);
        expect(await said(neither)).toEqual(['verified', 'verified', true]);
        const left = await listOf(maya3, kim3.entry([]), kim3.entry([], 2, 'left'));
        expect(await said(neither, left)).toEqual(['former-member', 'verified', true]);
        // With no keys of hers here there is nobody it could be good of.
        const none = { served: null, links: null };
        expect((await said(neither, left, none))[0]).not.toBe('former-member');
    });

    test('is one signature of version 1 over one of version 2, and the other way round', async () => {
        // Whoever locks it is on version 2 keys still.
        const chain = await listOf(maya, kim3.entry([]));
        const mixed = await lockedAgain(kim3, maya, [2, 1]);
        const people = [maya, kim3];
        expect(await read(mixed, maya, chain, people)).toEqual(['verified', 'verified', true]);
        const held = await read(mixed, maya, chain, people, [], {}, [mixed.origin.signature!]);
        expect(held).toEqual(['unchecked', 'verified', true]);
        // Kim wrote in version 1 before her upgrade, which kept that key, and before she replaced it.
        const later = await listOf(maya3, kim.entry([]));
        const before = await lockedAgain(kim, maya3, [1, 2]);
        const upgraded = await read(before, maya3, later, [maya3, kim3], [kimLink]);
        expect(upgraded).toEqual(['verified', 'verified', true]);
        const since = await read(before, maya3, later, [maya3, replaced], [kimLink, link]);
        expect(since).toEqual(['retired-key', 'verified', true]);
    });

    test('isn’t called wrong under a key version that only a manager gave', async () => {
        // As above: the list gives Kim's new keys the version of those she signed with.
        const entry = { ...replaced.entry([]), keyVersion: kim3.keyVersion };
        const over = { served: { ...replaced.served, keysSignature: undefined } };
        const chain = await listOf(maya3, entry);
        const people = [maya3, replaced];
        const said = (record: RekeyedRecord, by: Person, of = chain, who = people) =>
            read(record, by, of, who, [], over);
        for (const inVersions of [
            [2, 2],
            [1, 2],
        ] as const) {
            const row = await lockedAgain(kim3, maya3, inVersions);
            expect(await said(row, maya3)).toEqual(['unchecked', 'verified', true]);
        }
        const mixed = await lockedAgain(kim3, maya, [2, 1]);
        const before = await said(mixed, maya, await listOf(maya, entry), [maya, replaced]);
        expect(before).toEqual(['unchecked', 'verified', true]);
        const hers = await lockedAgain(maya3, kim3);
        expect((await said(hers, kim3)).slice(0, 2)).toEqual(['verified', 'unchecked']);
        // Nobody's keys make a record of a change of keys, whatever version its writer is said to have.
        const kept = readRecordSignature(mixed.origin.signature!);
        if (kept.is !== 'v2') throw new Error('Expected version 2.');
        const { is: _, ...head } = kept;
        const changed = packRecordSignature({
            ...head,
            form: 'rekeyed',
            originVersion: 1,
            held: true,
        });
        const { signature: __, ...rest } = mixed.origin;
        const again = await relocked({ ...mixed, origin: { ...rest, signature: changed } }, maya);
        const planted = await said(again, maya, await listOf(maya, entry), [maya, replaced]);
        expect(planted).toEqual(['bad-signature', 'verified', true]);
        // Other content is, whosever keys: that is by the one who locked it.
        const swapped = await lockedAgain(kim3, maya3, [2, 2], { envelope: await seal('x', key) });
        expect(await said(swapped, maya3)).toEqual(['bad-signature', 'verified', false]);
        // And so is one that fails under a version of Kim's own word.
        const wrong = await lockedAgain({ ...replaced, keyVersion: kim3.keyVersion }, maya3);
        const listed = await listOf(maya3, kim3.entry([]));
        const reads = await read(wrong, maya3, listed, [maya3, kim3]);
        expect(reads).toEqual(['bad-signature', 'verified', true]);
    });

    test('isn’t called wrong under a version that whoever locked it couldn’t tell, only under one they could', async () => {
        // Kim's in version 1 by the keys she replaced since, which this reader knows and Maya's device didn't.
        const chain = await listOf(maya3, kim.entry([]), replaced.entry([]));
        const said = (record: RekeyedRecord) =>
            read(record, maya3, chain, [maya3, replaced], [kimLink, link]);
        const at = replaced.keyVersion;
        const untold = { named: at, held: false };
        expect(await said(await lockedAgain(kim, maya3, [1, 2], untold))).toEqual([
            'unchecked',
            'verified',
            true,
        ]);
        // That it was good is Maya's word then, and it isn't.
        expect(await said(await lockedAgain(kim, maya3, [1, 2], { named: at }))).toEqual([
            'bad-signature',
            'verified',
            true,
        ]);
        // No keys of Kim's made it, under any version.
        const forged = { ...sam, userId: kim.userId } as Person;
        expect(await said(await lockedAgain(forged, maya3, [1, 2], untold))).toEqual([
            'bad-signature',
            'verified',
            true,
        ]);
    });

    test('isn’t anybody’s in version 1 under a key that never signed it', async () => {
        const chain = await listOf(maya3, kim.entry([]));
        const row = await lockedAgain(replaced, maya3, [1, 2]);
        const reads = await read(row, maya3, chain, [maya3, replaced], [kimLink, link]);
        expect(reads).toEqual(['bad-signature', 'verified', true]);
    });

    test('of somebody gone names no writer, and keeps the mark on whoever changed its keys', async () => {
        const nothing = { served: null, links: null, gone: true };
        const [chain, before] = [
            await listOf(maya3, kim3.entry([])),
            await listOf(maya, kim3.entry([])),
        ];
        const apart = { ...nothing, pinned: { ...(await pinOf(sam)), trustedVia: null } };
        const reads = async (record: RekeyedRecord, by: Person, over: Partial<Writers[number]>) => {
            const list = by === maya || record.origin.signerId === maya.userId ? before : chain;
            const said = await read(record, by, list, [maya, kim3], [], over);
            return said.slice(0, 2);
        };
        /* What Kim wrote in either version, and with keys that nobody knows as hers. */
        const [two, one, unknown] = [
            await lockedAgain(kim3, maya, [2, 1]),
            await lockedAgain(kim3, maya, [1, 1]),
            await lockedAgain(replaced, maya, [1, 1]),
        ];
        expect(await reads(two, maya, nothing)).toEqual(['untold', 'verified']);
        expect(await reads(two, maya, apart)).toEqual(['untold', 'verified']);
        expect(await reads(two, maya, { ...nothing, kept: 'no answer' })).toEqual([
            'unchecked',
            'verified',
        ]);
        expect(await reads(one, maya, nothing)).toEqual(['verified', 'verified']);
        expect(await reads(one, maya, apart)).toEqual(['unknown-signer', 'verified']);
        expect(await reads(unknown, maya, nothing)).toEqual(['unknown-signer', 'verified']);
        expect(await reads(unknown, maya, { ...nothing, kept: 'no answer' })).toEqual([
            'unchecked',
            'verified',
        ]);
        // In version 1 under a change in version 2: what fails is no more hers than it is wrong.
        const locked = await lockedAgain(
            { ...replaced, keyVersion: kim3.keyVersion },
            maya3,
            [1, 2],
        );
        const failed = await read(locked, maya3, chain, [maya3, kim3], [], nothing);
        expect(failed).toEqual(['untold', 'verified', true]);
        // Nor a guest's, whose own pin has other keys under that version.
        const guest = {
            served: null,
            links: null,
            personal: {
                current: kim3.served.signingPublicKey,
                retired: [],
                pin: await pinOf(kim3),
            },
        };
        const alone = await listOf(maya3, sam.entry([]));
        const listedAlone = await listOf(maya, sam.entry([]));
        const byGuest = (kept?: 'nothing' | 'no answer') =>
            read(locked, maya3, alone, [maya3, kim3], [], { ...guest, kept });
        expect(await byGuest('nothing')).toEqual(['untold', 'verified', true]);
        expect(await byGuest('no answer')).toEqual(['unchecked', 'verified', true]);
        expect(await byGuest()).toEqual(['bad-signature', 'verified', true]);
        // So a copy of it waits for an answer, and is refused where there are none. In version 1 it goes on as ever.
        const inVersion1 = await lockedAgain(replaced, maya, [1, 1]);
        const goneToo = { ...guest, gone: true };
        for (const kept of ['nothing', 'no answer'] as const) {
            const copied = (record: RekeyedRecord, by: Person, over: Partial<Writers[number]>) => {
                const list = by === maya ? listedAlone : alone;
                const judges = verdictsOf(list, [by, kim3], [], { ...over, kept }, [], true);
                return judgeWith(judges)({
                    statements: () => metadataStatements(RECORD, record.envelope),
                    signed: () => nameOf(record.envelope),
                    signer: by.userId,
                    signature: null,
                    rekeyed: { record, nodeKey: key, rekeyer: by.userId },
                });
            };
            for (const over of [guest, goneToo]) {
                await expect(copied(locked, maya3, over)).rejects.toThrow('couldn’t check');
                expect(await copied(inVersion1, maya, over)).toBe('resealed');
            }
        }
        // Whoever changed its keys has the mark all the same.
        const mark = await lockedAgain(maya3, replaced, [2, 1]);
        for (const kept of [undefined, 'nothing', 'no answer'] as const) {
            const over = { ...guest, kept };
            const said = await read(mark, kim3, alone, [maya3, kim3], [], over);
            expect(said.slice(0, 2)).toEqual(['verified', 'bad-signature']);
        }
        const held = await lockedAgain(kim3, maya3, [1, 2]);
        expect(await read(held, maya3, chain, [maya3, kim3], [], nothing)).toEqual([
            'verified',
            'verified',
            true,
        ]);

        // The same Kim as the one who changed the keys, with keys nobody knows as hers: a mark, as if she were there.
        for (const inVersions of [
            [1, 1],
            [2, 1],
        ] as const) {
            const writer = inVersions[0] === 2 ? maya3 : maya;
            const list = inVersions[0] === 2 ? chain : before;
            for (const kept of [undefined, 'nothing', 'no answer'] as const) {
                const by = async (who: Person, over: Partial<Writers[number]>) => {
                    const record = await lockedAgain(writer, who, inVersions);
                    const people = [writer, kim3];
                    const said = await read(record, who, list, people, [], { ...over, kept });
                    return said.slice(0, 2);
                };
                expect(await by(replaced, nothing)).toEqual(['verified', 'bad-signature']);
                expect(await by(kim3, apart)).toEqual(['verified', 'key-conflict']);
                expect(await by(kim3, nothing)).toEqual(['verified', 'verified']);
            }
        }
        const hers = await lockedAgain(maya3, kim3);
        // Kim as both, in one listing: each as what she is there.
        const asked = { ...apart, kept: 'no answer' as const };
        const both = verdictsOf(chain, [maya3, kim3], [], asked);
        const wrote = await both.rekeyed(await lockedAgain(kim3, maya3), key, maya3.userId);
        const changed = await both.rekeyed(hers, key, kim.userId);
        expect(wrote.origin.integrity).toBe('unchecked');
        expect(changed.rekeyer.integrity).toBe('key-conflict');
        for (const kept of ['nothing', 'no answer'] as const) {
            const over = { ...apart, kept };
            const said = await read(hers, kim3, chain, [maya3, kim3], [], over);
            expect(said).toEqual(['verified', 'key-conflict', true]);
        }
    });

    test('accuses nobody where the keys or the form can’t be told', async () => {
        const chain = await listOf(maya3, kim3.entry([]));
        const people = [maya3, kim3];
        const row = await lockedAgain(kim3, maya3);
        const gone = { served: null, links: null };
        expect(await read(row, maya3, chain, people, [], gone)).toEqual([
            'unchecked',
            'verified',
            true,
        ]);
        expect(await read(row, maya3, chain, [kim3])).toEqual(['verified', 'unchecked', true]);
        const stranger = await lockedAgain(kim3, sam3);
        const others = await verdictsOf(chain, people).rekeyed(stranger, key, 'nobody');
        expect(others.rekeyer.integrity).toBe('unknown-signer');
        // Nobody's name on it, or on the change.
        for (const inVersions of [
            [2, 2],
            [1, 2],
        ] as const) {
            const one = await lockedAgain(inVersions[0] === 2 ? kim3 : kim, maya3, inVersions);
            const nameless = { ...one, origin: { ...one.origin, signerId: null } } as RekeyedRecord;
            const said = await read(nameless, maya3, chain, people);
            expect(said).toEqual(['unknown-signer', 'unchecked', null]);
        }
        expect(await read(row, null, chain, people)).toEqual(['unchecked', 'unchecked', null]);
        // A version nobody knows of the writer.
        const odd = await lockedAgain(kim, maya3, [1, 2], { named: 9 });
        expect(await read(odd, maya3, chain, people)).toEqual(['unchecked', 'verified', true]);
        // One that names another version than the record it keeps is no change anybody signed.
        const other = await lockedAgain(kim3, maya3, [2, 2], { named: 9 });
        expect(await read(other, maya3, chain, people)).toEqual([
            'unchecked',
            'bad-signature',
            null,
        ]);
        const newer = (signature: Uint8Array) =>
            Uint8Array.from(signature, (byte, at) => (at === 1 ? 9 : byte));
        const [rekeySignature, signature] = [row.rekeySignature!, row.origin.signature!].map(newer);
        const conflict = {
            pinned: {
                keyVersion: 1,
                encryptionPublicKey: sam.served.encryptionPublicKey,
                signingPublicKey: sam.served.signingPublicKey,
                mlDsaPublicKeyHash: (await servedKeyDigest(sam.served.mlDsaPublicKey))!,
                trustedVia: null,
            },
        };
        const later = [
            { ...row, rekeySignature: rekeySignature! },
            { ...row, origin: { ...row.origin, signature: signature! } },
        ] as RekeyedRecord[];
        for (const over of [{}, conflict])
            for (const one of later)
                expect(await read(one, maya3, chain, people, [], over)).toEqual([
                    'newer-app',
                    'newer-app',
                    null,
                ]);
        const hers = await lockedAgain(maya3, kim3);
        const hersLater = { ...hers, rekeySignature: newer(hers.rekeySignature!) };
        const says = await read(hersLater, kim3, chain, people, [], conflict);
        expect(says).toEqual(['newer-app', 'newer-app', null]);
        // Known to be somebody else's by this person's own pin: that is said, and not of Maya.
        const said = await read(row, maya3, chain, people, [], conflict);
        expect(said).toEqual(['key-conflict', 'verified', true]);

        // None of these is copied under a signature of one's own; what can be told is.
        const judge = async (record: RekeyedRecord, over: Partial<Writers[number]> = {}) =>
            judgeWith(verdictsOf(chain, people, [], over))({
                statements: () => metadataStatements(RECORD, record.envelope),
                signed: () => nameOf(record.envelope),
                signer: maya3.userId,
                signature: null,
                rekeyed: { record, nodeKey: key, rekeyer: maya3.userId },
            });
        expect(await judge(row)).toBe('ordinary');
        await expect(judge(row, gone)).rejects.toThrow('couldn’t check who wrote this');
        for (const one of later)
            await expect(judge(one)).rejects.toThrow('couldn’t check who wrote this');
        // Nor one whose key isn't here, in version 2. In version 1 that says as much as it ever did.
        const shut = async (record: RekeyedRecord) =>
            judgeWith(verdictsOf(chain, people))({
                statements: () => metadataStatements(RECORD, record.envelope),
                signed: () => nameOf(record.envelope),
                signer: maya3.userId,
                signature: null,
                rekeyed: { record, nodeKey: null, rekeyer: maya3.userId },
            });
        await expect(shut(row)).rejects.toThrow('couldn’t check who wrote this');
        expect(await shut(await lockedAgain(kim, maya, [1, 1]))).toBe('resealed');
        // Somebody's for certain, but of other content than what they wrote.
        const swapped = await lockedAgain(kim3, maya3, [2, 2], { envelope: await seal('x', key) });
        expect(await judge(swapped)).toBe('resealed');
    });
});

describe('a seal', () => {
    const seed = pattern(64, 91);
    const key = areaKeyAt(AREA, 1);
    const keySeal = (chain: AcceptedRosters, from: Person, to: Person): GroupKeySealContext => ({
        groupId: GROUP,
        groupKeyVersion: 1,
        holderUserId: to.userId,
        holderKeyVersion: to.keyVersion,
        sealerUserId: from.userId,
        ...atRoster(chain),
    });
    const grant = (chain: AcceptedRosters, from: Person, to: Person): AreaGrantContext => ({
        groupId: GROUP,
        workspaceId: AREA,
        workspaceKeyVersion: 1,
        granteeUserId: to.userId,
        granteeKeyVersion: to.keyVersion,
        granterUserId: from.userId,
        ...atRoster(chain),
    });
    type History_ = { served: Person['served']; links: MemberLink[] } | null;
    const seals = {
        key: {
            payload: seed,
            seal: (chain: AcceptedRosters, from: Person, to: Person) =>
                sealGroupKey(seed, keySeal(chain, from, to), {
                    chain,
                    holderKemPublicKey: to.kemPublicKey,
                    sealer: from.signer,
                }),
            open: (
                envelope: Uint8Array,
                at: { from: Person; to: Person; made: AcceptedRosters },
                chain: AcceptedRosters,
                served: Person,
                sealerHistory: History_,
            ) =>
                openGroupKey(envelope, keySeal(at.made, at.from, at.to), {
                    chain,
                    sealerMlDsaPublicKey: served.mlDsaPublicKey,
                    sealerHistory,
                    reader: at.to,
                    holder: at.to.secrets,
                }),
        },
        grant: {
            payload: key,
            seal: (chain: AcceptedRosters, from: Person, to: Person) =>
                sealAreaGrant(key, grant(chain, from, to), {
                    chain,
                    areaIdSeed: AREA_SEED,
                    granteeKemPublicKey: to.kemPublicKey,
                    granter: from.signer,
                }),
            open: (
                envelope: Uint8Array,
                at: { from: Person; to: Person; made: AcceptedRosters },
                chain: AcceptedRosters,
                served: Person,
                granterHistory: History_,
            ) =>
                openAreaGrant(envelope, grant(at.made, at.from, at.to), {
                    chain,
                    areaIdSeed: AREA_SEED,
                    granterMlDsaPublicKey: served.mlDsaPublicKey,
                    granterHistory,
                    reader: at.to,
                    grantee: at.to.secrets,
                }),
        },
    };
    // Every pair, by the list it is made on, with the length each has.
    const pairs = () =>
        [
            { list: 1, from: maya, to: sam, key: 4597, grant: 4565 },
            { list: 2, from: maya3, to: sam, key: 5915, grant: 5883 },
            { list: 4, from: maya3, to: sam3, key: 6395, grant: 6363 },
            { list: 3, from: sam, to: maya3, key: 5077, grant: 5045 },
        ] as const;

    test.each(['key', 'grant'] as const)(
        'of a %s opens for each pair of identities, on the list it was made on and the newest',
        async (kind) => {
            const newest = await upTo(4);
            for (const { list, from, to, ...lengths } of pairs()) {
                const name = `list ${list}`;
                const made = await upTo(list);
                const envelope = await seals[kind].seal(made, from, to);
                expect(envelope, name).toHaveLength(lengths[kind]);
                const at = { from, to, made };
                expect(await seals[kind].open(envelope, at, made, from, null), name).toEqual(
                    seals[kind].payload,
                );
                // The list has the signer's new keys by now: they are followed from the old ones.
                const [now, link] = from.n === 1 ? [maya3, mayaLink] : [sam3, samLink];
                const known = { served: now.served, links: [link] };
                expect(await seals[kind].open(envelope, at, newest, now, known), name).toEqual(
                    seals[kind].payload,
                );
                if (from !== now)
                    await expect(
                        seals[kind].open(envelope, at, newest, now, { ...known, links: [] }),
                        name,
                    ).rejects.toThrow(/signed by the member who made it|not sealed by a member/);
            }
        },
    );

    test.each(['key', 'grant'] as const)(
        'of a %s stays shut with a byte changed, or for the identity after',
        async (kind) => {
            const made = await upTo(2);
            const envelope = await seals[kind].seal(made, maya3, sam);
            const at = { from: maya3, to: sam, made };
            for (const byte of [0, 40, 1200, envelope.length - 1]) {
                const changed = envelope.slice();
                changed[byte]! ^= 1;
                await expect(
                    seals[kind].open(changed, at, made, maya3, null),
                    `byte ${byte}`,
                ).rejects.toThrow();
            }
            const wrong = { ...at, to: { ...sam, secrets: sam3.secrets } };
            await expect(seals[kind].open(envelope, wrong, made, maya3, null)).rejects.toThrow();
            // Cut to the length of today's form it is no such seal either.
            await expect(
                seals[kind].open(envelope.slice(0, pairs()[0][kind]), at, made, maya3, null),
            ).rejects.toThrow();
        },
    );

    test('of a folder’s earlier key opens by the list alone, once whoever gave it has left', async () => {
        const before = h.statements[3]!.members;
        const left = (gone: Person) =>
            before.map((m) => (m.userId === gone.userId ? { ...m, status: 'left' as const } : m));
        const opened = async (
            envelope: Uint8Array,
            ctx: AreaGrantContext,
            to: Person,
            chain: AcceptedRosters,
            secrets = to.secrets,
        ) =>
            openEarlierAreaGrant(envelope, ctx, {
                chain,
                areaIdSeed: AREA_SEED,
                reader: to,
                grantee: secrets,
            });
        // Each giver leaves in a list of their own, which gives the folder its second key.
        const without = async (gone: Person, signer: Person) => {
            const family = await history();
            for (const [index, by] of [maya, maya, maya3, sam].entries())
                await family.roster(by, h.statements[index]!.members);
            await family.roster(signer, left(gone));
            return acceptedOf(family, people);
        };
        const chains = { maya: await without(maya3, sam3), sam: await without(sam3, maya3) };
        for (const { list, from, to } of pairs().slice(1)) {
            const name = `list ${list}`;
            const made = await upTo(list);
            const ctx = grant(made, from, to);
            const envelope = await seals.grant.seal(made, from, to);
            const chain = from.n === 1 ? chains.maya : chains.sam;
            expect(await opened(envelope, ctx, to, chain), name).toEqual(key);
            // While it is the folder's present key, its giver is asked for.
            await expect(opened(envelope, ctx, to, made), name).rejects.toThrow('present key');
            const other = to.n === 1 ? maya : to === sam ? sam3 : sam;
            await expect(opened(envelope, ctx, to, chain, other.secrets), name).rejects.toThrow();
            // Well made and signed, but with another key than the list has.
            const context: unknown[] = [GROUP, AREA, 1, to.userId, to.keyVersion, from.userId];
            const at = [ctx.rosterVersion, ctx.rosterDigest];
            const fields = (signer: string, kem: string) =>
                (['hushos/group/area-grant', 2, signer, kem] as unknown[]).concat(context, at);
            const kind = {
                info: 'hushos/group/area-grant/v2',
                fields,
                invalid: 'x',
                unsigned: 'x',
            };
            const recipient = {
                encryptionPublicKey: decode(to.served.encryptionPublicKey),
                kemPublicKey: to.kemPublicKey,
            };
            for (const [payload, words] of [
                [key, null],
                [pattern(32, 5), 'not the one the group’s member list names'],
            ] as const) {
                const forged = await sealV3(payload, recipient, from.signer, kind);
                const reading = opened(forged, ctx, to, chain);
                if (words) await expect(reading, name).rejects.toThrow(words);
                else expect(await reading, name).toEqual(payload);
            }
        }
    });

    test('leaves nothing of an earlier key that isn’t the one listed', async () => {
        const kind = { info: 'test/v2', fields: () => ['test'], invalid: 'x', unsigned: 'x' };
        const recipient = {
            encryptionPublicKey: decode(sam3.served.encryptionPublicKey),
            kemPublicKey: sam3.kemPublicKey,
        };
        const envelope = await sealV3(key, recipient, maya3.signer, kind);
        const { privateKey, kemSecretKey } = sam3.secrets;
        for (const broken of [false, true]) {
            let seen: Uint8Array = new Uint8Array();
            const isRight = async (payload: Uint8Array) => {
                seen = payload;
                expect(payload).toEqual(key);
                if (broken) throw new Error('the check broke');
                return false;
            };
            const known = { isRight, wrong: 'wrong' };
            const opener = { privateKey, kemSecretKey: kemSecretKey! };
            await expect(openV3Known(envelope, 32, opener, kind, known)).rejects.toThrow(
                broken ? 'the check broke' : 'wrong',
            );
            expect(seen).toEqual(new Uint8Array(32));
        }
    });

    test('is made only with the keys the list has for both', async () => {
        const [first, second] = [await upTo(1), await upTo(2)];
        await expect(seals.grant.seal(first, maya3, sam)).rejects.toThrow('not the sealer’s keys');
        await expect(seals.grant.seal(second, maya, sam)).rejects.toThrow('not the sealer’s keys');
        await expect(seals.grant.seal(first, maya, sam3)).rejects.toThrow('active members');
        const renamed = { ...sam3, keyVersion: sam.keyVersion };
        await expect(seals.grant.seal(first, maya, renamed)).rejects.toThrow('member list');
    });
});

describe('the family key with ML-DSA-87', () => {
    const message = new TextEncoder().encode('statement');

    test('signs for itself alone', async () => {
        const seed = pattern(64, 92);
        const [small, large] = [
            await groupKeyPair(seed, 'ml-dsa-65'),
            await groupKeyPair(seed, 'ml-dsa-87'),
        ];
        const signature = await signGroup(message, large);
        expect(signature.mlDsa).toHaveLength(4627);
        expect(await verifyGroup(message, signature, large.publicKey)).toBe(true);
        expect(await verifyGroup(message, signature, small.publicKey)).toBe(false);
        const bySmall = await signGroup(message, small);
        expect(await verifyGroup(message, bySmall, large.publicKey)).toBe(false);
        // A person's signature with the very same key isn't the family's.
        const asPerson = await signIdentity(message, large);
        const passedOff = { ed25519: asPerson.slice(0, 64), mlDsa: asPerson.slice(64) };
        expect(await verifyGroup(message, passedOff, large.publicKey)).toBe(false);
        for (const half of ['ed25519', 'mlDsa'] as const) {
            const broken = { ...signature, [half]: signature[half].slice() };
            broken[half][3]! ^= 1;
            expect(await verifyGroup(message, broken, large.publicKey), half).toBe(false);
        }
    });

    async function replaced() {
        const family = await history();
        for (const [index, signer] of [maya, maya, maya3].entries())
            await family.roster(signer, h.statements[index]!.members);
        const [old, next] = [family.keys[0]!, await groupKeyPair(pattern(64, 92), 'ml-dsa-87')];
        const succession: GroupKeySuccession = {
            groupId: GROUP,
            oldVersion: 1,
            newVersion: 2,
            oldEd25519PublicKey: old.publicKey.ed25519PublicKey,
            oldMlDsaPublicKey: old.publicKey.mlDsaPublicKey,
            newEd25519PublicKey: next.publicKey.ed25519PublicKey,
            newMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
            lastRosterVersion: 3,
            lastRosterDigest: await rosterDigest(family.rosters[2]!.statement),
            signerUserId: maya.userId,
        };
        family.successions.push(await signGroupSuccession(succession, old, maya3.signer));
        family.keys.push(next);
        await family.roster(sam, h.statements[3]!.members);
        return { family, succession, next };
    }

    test('takes over by a statement that names both sets, and is opened by a member on version 2', async () => {
        const { family, next } = await replaced();
        const chain = await acceptedOf(family, people);
        expect(chain.groupKey).toEqual(next.publicKey);
        const kept = await acceptedTo(family, 4, people);
        const again = await acceptedOf(family, people, {
            cache: kept.cache,
            rosters: [],
            successions: [],
        });
        expect(again.groupKeys).toEqual(chain.groupKeys);
        const at = { groupId: GROUP, groupKeyVersion: 2, ...atRoster(chain) };
        const ctx = {
            ...at,
            holderUserId: sam.userId,
            holderKeyVersion: sam3.keyVersion,
            sealerUserId: maya.userId,
        };
        const envelope = await sealGroupKey(pattern(64, 92), ctx, {
            chain,
            holderKemPublicKey: sam3.kemPublicKey,
            sealer: maya3.signer,
        });
        const options = {
            chain,
            sealerMlDsaPublicKey: maya3.mlDsaPublicKey,
            reader: sam3,
            holder: sam3.secrets,
        };
        expect(await openGroupKey(envelope, ctx, options)).toEqual(pattern(64, 92));
    });

    test('is never followed by a smaller one, and its statement is read one way only', async () => {
        const { succession, next } = await replaced();
        const statement = groupSuccessionStatement(succession);
        const text = new TextDecoder().decode(statement);
        expect(text).toMatch(
            new RegExp(
                `^\\["hushos/group/key-succession",2,"${GROUP}",1,2,"ml-dsa-65","ml-dsa-87","`,
            ),
        );
        expect(parseGroupSuccession(statement)).toEqual(succession);
        const small = (await groupKeyPair(pattern(64, 93), 'ml-dsa-65')).publicKey;
        const down = {
            ...succession,
            oldEd25519PublicKey: next.publicKey.ed25519PublicKey,
            oldMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
            newEd25519PublicKey: small.ed25519PublicKey,
            newMlDsaPublicKey: small.mlDsaPublicKey,
        };
        expect(() => groupSuccessionStatement(down)).toThrow('smaller');
        const said = (from: string, to: string) => new TextEncoder().encode(text.replace(from, to));
        for (const lie of [
            said('"ml-dsa-65","ml-dsa-87",', '"ml-dsa-87","ml-dsa-87",'),
            said('"ml-dsa-65","ml-dsa-87",', '"ml-dsa-65","ml-dsa-65",'),
            said('succession",2,', 'succession",1,'),
            said('"ml-dsa-65","ml-dsa-87",', ''),
            said('succession",2,', 'succession",3,'),
        ])
            expect(() => parseGroupSuccession(lie)).toThrow();
    });
});

describe('an invitation', () => {
    const expected = { email: 'kim@example.com', invitationId: NODE, now: 1 };
    const invited = async (by: Person) =>
        signInvitation(
            {
                groupId: GROUP,
                invitationId: NODE,
                emailDigest: await invitationEmailDigest(expected.email),
                roles: ['members'],
                inviterUserId: by.userId,
                inviterKeyVersion: by.keyVersion,
                expiresAt: 10,
            },
            by.signer,
        );
    const roles = async (list: number, by: Person, served: Person, link: MemberLink | null) =>
        invitedRolesOn(
            h.statements[list - 1]!,
            await invited(by),
            served.mlDsaPublicKey,
            expected,
            link?.kind === 'upgrade' ? link : null,
        );

    test('counts by the inviter’s present key, and by the one their upgrade replaced', async () => {
        expect(await roles(1, maya, maya, null)).toEqual(['members']);
        expect(await roles(2, maya3, maya3, null)).toEqual(['members']);
        expect(await roles(2, maya, maya3, null)).toBeNull();
        expect(await roles(2, maya, maya3, mayaLink)).toEqual(['members']);
        // Only the link that leads to the very keys the list has, and only a link that holds.
        expect(await roles(2, maya, maya3, samLink)).toBeNull();
        const signature = decode(mayaLink.signature);
        signature[64 + 3309]! ^= 1;
        const changed = { ...mayaLink, signature: encode(signature) };
        expect(await roles(2, maya, maya3, changed)).toBeNull();
        // Her Ed25519 key, and an ML-DSA key the list doesn't have, served as hers.
        const half = { ...maya3.signer, mlDsaSecretKey: sam3.signer.mlDsaSecretKey };
        const mixed = { ...maya3, signer: half } as Person;
        expect(await roles(2, mixed, sam3, null)).toBeNull();
        // Signed by somebody else at the same version.
        const forged = { ...maya, signer: sam.signer } as Person;
        expect(await roles(2, forged, maya3, mayaLink)).toBeNull();
    });

    test('counts by the keys on either side of the upgrade, while the list names the ones before', async () => {
        for (const by of [maya, maya3]) {
            expect(await roles(1, by, maya3, mayaLink)).toEqual(['members']);
            // Without a link, or by one that doesn't hold, only the key on the list counts.
            expect(await roles(1, by, maya3, null)).toBeNull();
            expect(await roles(1, by, maya3, samLink)).toBeNull();
            for (const at of [0, 64, 64 + 3309]) {
                const signature = decode(mayaLink.signature);
                signature[at]! ^= 1;
                const changed = { ...mayaLink, signature: encode(signature) };
                expect(await roles(1, by, maya3, changed), `byte ${at}`).toBeNull();
            }
            const forged = { ...by, signer: sam.signer } as Person;
            expect(await roles(1, forged, maya3, mayaLink)).toBeNull();
        }
        // The list's entry is whole: with one key of somebody else's it is not hers.
        const roster = h.statements[0]!;
        const other = sam.entry([]);
        for (const name of [
            'encryptionPublicKey',
            'signingPublicKey',
            'mlDsaPublicKeyDigest',
        ] as const) {
            const members = roster.members.map((entry) =>
                entry.userId === maya.userId ? { ...entry, [name]: other[name] } : entry,
            );
            const link = mayaLink as Extract<MemberLink, { kind: 'upgrade' }>;
            const key = maya3.mlDsaPublicKey;
            expect(
                await invitedRolesOn(
                    { ...roster, members },
                    await invited(maya),
                    key,
                    expected,
                    link,
                ),
                name,
            ).toBeNull();
        }
    });

    test('gives nothing once the inviter replaced the keys of the upgrade, or stopped managing', async () => {
        const { next } = await replaceKeys(maya3);
        const link = mayaLink as Extract<MemberLink, { kind: 'upgrade' }>;
        for (const roster of h.statements.slice(0, 2)) {
            const members = roster.members.map((entry) =>
                entry.userId === maya.userId ? { ...entry, roles: [] } : entry,
            );
            const key = maya3.mlDsaPublicKey;
            for (const by of [maya, maya3]) {
                const signed = await invited(by);
                const now = next.mlDsaPublicKey;
                expect(await invitedRolesOn(roster, signed, now, expected, link)).toBeNull();
                const demoted = { ...roster, members };
                expect(await invitedRolesOn(demoted, signed, key, expected, link)).toBeNull();
            }
        }
    });

    test('counts by a replaced key only if its link has every key and version of the entry', async () => {
        const roster = h.statements[1]!;
        const from = async (changes: object, version = maya.keyVersion) => {
            const members = roster.members.map((entry) =>
                entry.userId === maya.userId ? { ...entry, ...changes } : entry,
            );
            const link = mayaLink as Extract<MemberLink, { kind: 'upgrade' }>;
            const signed = await invited({ ...maya, keyVersion: version } as Person);
            const list = { ...roster, members };
            return invitedRolesOn(list, signed, maya3.mlDsaPublicKey, expected, link);
        };
        expect(await from({})).toEqual(['members']);
        const other = sam3.entry([]);
        for (const name of [
            'encryptionPublicKey',
            'signingPublicKey',
            'mlDsaPublicKeyDigest',
            'kemPublicKeyDigest',
        ] as const)
            expect(await from({ [name]: other[name] }), name).toBeNull();
        expect(await from({ keyVersion: maya3.keyVersion + 1 })).toBeNull();
        expect(await from({}, maya3.keyVersion + 3)).toBeNull();
    });

    test('gives nothing under keys the inviter replaced on purpose', async () => {
        const { next } = await replaceKeys(maya3);
        const { next: fresh } = await succeed(maya);
        for (const now of [next, fresh]) {
            const family = await history();
            await family.roster(maya, h.statements[0]!.members);
            await family.roster(maya, [
                now.entry([...MANAGER]),
                sam.entry(['members']),
                kim.entry([]),
            ]);
            const signed = await invited(now === next ? maya3 : maya);
            const link = mayaLink as Extract<MemberLink, { kind: 'upgrade' }>;
            expect(
                await invitedRolesOn(
                    family.statements[1]!,
                    signed,
                    now.mlDsaPublicKey,
                    expected,
                    link,
                ),
            ).toBeNull();
        }
    });
});

test('a share out of a family folder is signed by a version 3 member and names version 3 keys', async () => {
    const family = await history('family', { format: 3 });
    family.policies = [{ name: 'sharing', value: 'everyone' }] as typeof family.policies;
    await family.roster(maya3, [maya3.entry([...MANAGER])]);
    const chain = await acceptedOf(family, people);
    const keys = {
        encryptionPublicKey: decode(kim3.served.encryptionPublicKey),
        kemPublicKey: kim3.kemPublicKey,
    };
    const record = {
        workspaceId: AREA,
        nodeId: NODE,
        grantee: kim.userId,
        granteeKeyDigest: await granteeKeysDigest(keys),
        role: 'viewer' as const,
        granterUserId: maya.userId,
    };
    const signed = await signShareRecord(chain, record, maya3.signer, maya3.mlDsaPublicKey);
    expect(decode(signed.signature)).toHaveLength(4691);
    await expect(signShareRecord(chain, record, maya.signer, maya.mlDsaPublicKey)).rejects.toThrow(
        'not your keys',
    );
    const wrong = { ...keys, kemPublicKey: keys.kemPublicKey.subarray(1) };
    await expect(granteeKeysDigest(wrong)).rejects.toThrow('grantee keys');
});

test('a statement signed for the family by a stranger’s larger key is refused', async () => {
    const family = await history();
    await family.roster(maya, h.statements[0]!.members);
    await family.roster(maya, h.statements[1]!.members);
    const third = h.rosters[2]!;
    family.rosters.push(await signedBy(third.statement, family.keys[0]!, sam3));
    await expect(acceptRosters(inputOf(family, people))).rejects.toThrow('member it names');
});

describe('letting Kim in, sent again after she upgraded', () => {
    const admission = async (list = 1) => {
        const admits = { userId: kim.userId, keys: await entryCommitment(kim.entry([])) };
        const entry = {
            v: 1,
            id: NODE,
            groupId: GROUP,
            route: { kind: 'admit', userId: kim.userId },
            admits,
            body: JSON.stringify({ roster: { statement: encode(h.rosters[list - 1]!.statement) } }),
            stagedEnvelope: '',
            state: 'ready',
        };
        return entry;
    };
    /* The same admission, of somebody with one key of another person. */
    const admitting = async (changes: object) => {
        const admitted = { ...kim.entry([]), ...changes };
        const roster = h.statements[0]!;
        const members = roster.members.map((entry) =>
            entry.userId === kim.userId ? admitted : entry,
        );
        const body = { roster: { statement: encode(rosterStatement({ ...roster, members })) } };
        const admits = { userId: kim.userId, keys: await entryCommitment(admitted) };
        return { ...(await admission()), admits, body: JSON.stringify(body) };
    };
    const link = () => kimLink as Extract<MemberLink, { kind: 'upgrade' }>;
    const sent = async (entry: Awaited<ReturnType<typeof admission>>, keys: string | null) =>
        readOutboxEntry(entry, GROUP, { userId: kim.userId, keys })?.status;

    test('goes out with the keys she had, and is held for any other change of keys', async () => {
        const entry = await admission();
        expect(await sent(entry, await keyCommitment(await kim3.pin()))).toBe('hold');
        const before = await commitmentBeforeUpgrade(entry, await kim3.pin(), link());
        expect(await sent(entry, before)).toBe('send');
        // The web keeps the body as an object.
        const object = { ...entry, body: JSON.parse(entry.body) as unknown };
        expect(await commitmentBeforeUpgrade(object, await kim3.pin(), link())).toBe(before);
        const later = await replaceKeys(kim3);
        const { next: fresh } = await succeed(kim);
        const flipped = decode(link().signature);
        flipped[64 + 3309]! ^= 1;
        const lies: [string, Parameters<typeof commitmentBeforeUpgrade>][] = [
            ['the pin moved on', [entry, await later.next.pin(), link()]],
            ['another change of keys', [entry, await fresh.pin(), link()]],
            ['somebody else’s link', [entry, await kim3.pin(), { ...link(), ...samLink } as never]],
            [
                'a link that doesn’t hold',
                [entry, await kim3.pin(), { ...link(), signature: encode(flipped) }],
            ],
            // The list in the body lets in other keys than the ones it says it was made with.
            ['another list', [await admission(3), await kim3.pin(), link()]],
            [
                'other keys said',
                [
                    { ...entry, admits: { ...entry.admits, keys: 'other' } },
                    await kim3.pin(),
                    link(),
                ],
            ],
            [
                'another X25519 key let in',
                [
                    await admitting({ encryptionPublicKey: sam.served.encryptionPublicKey }),
                    await kim3.pin(),
                    link(),
                ],
            ],
            [
                'another Ed25519 key let in',
                [
                    await admitting({ signingPublicKey: sam.served.signingPublicKey }),
                    await kim3.pin(),
                    link(),
                ],
            ],
            [
                'another ML-DSA key let in',
                [
                    await admitting({ mlDsaPublicKeyDigest: sam.mlDsaDigest }),
                    await kim3.pin(),
                    link(),
                ],
            ],
            ['no list', [{ ...entry, body: '{}' }, await kim3.pin(), link()]],
        ];
        for (const [name, args] of lies)
            expect(await commitmentBeforeUpgrade(...args), name).toBeNull();
    });
});
