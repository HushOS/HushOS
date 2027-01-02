import { writeFile } from 'node:fs/promises';
import type { MemberLink } from '../src/account/identity-v3';
import {
    metadataContext,
    originOpeningKey,
    rekeyEnvelope,
    sealMetadata,
    wrapOriginKey,
} from '../src/drive/drive';
import { packRecordSignature } from '../src/drive/record-signature';
import { edHalf } from '../src/drive/row-verdict';
import { recordStatement, type KeptOrigin, type SignedRecord } from '../src/drive/signed-records';
import { signedJson } from '../src/groups/family-v3-fixture-testkit';
import { replaceKeys, upgrade } from '../src/groups/family-v3-testkit';
import {
    AREA,
    ENVELOPE,
    NODE,
    RECORD,
    history,
    pattern,
    person,
    type Person,
} from '../src/groups/group-testkit';
import type { GroupPublicKey } from '../src/groups/groups';
import { encode } from '../src/primitives/keys';
import { signBatch } from '../src/primitives/signature-batch';
import {
    metadataRekeyedStatement,
    metadataStatement,
    signStatement,
} from '../src/primitives/signatures';
import { servedKeyDigest } from '../src/trust/pins';

/*
 * Who wrote a record in a family folder where version 2 has a part in it, and what a copy of it may be signed as, for
 * both twins: `src/groups/version-two-family-cases.test.ts` and
 * `crates/hushos-core/src/groups/version_two_family_cases_tests.rs` read the same file (docs/identity-v3-design.md 4).
 * Every expected answer is stated here by hand and never taken from the code under test. An answer that differs would
 * blame a member on one device and clear them on another. Seals and signatures use fresh randomness, so a run changes
 * the whole file. `bun run fixtures:version-two` at the root writes it.
 */

/* Kim upgrades, then replaces her keys. Maya and Sam manage the family. */
const [maya, sam, kim] = [await person(1), await person(2), await person(3)];
const { next: maya3, link: mayasLink } = await upgrade(maya);
const { next: kim3, link: upgraded } = await upgrade(kim);
const { next: kim4, link: replaced } = await replaceKeys(kim3);
const people = { maya, sam, kim, maya3, kim3, kim4 };
type Name = keyof typeof people;
const links = {
    upgraded,
    replaced,
    'upgraded, unsigned': { ...upgraded, signature: mayasLink.signature },
    'replaced, unsigned': { ...replaced, signature: mayasLink.signature },
} as Record<string, MemberLink>;
const pinOf = async ({ keyVersion, served }: Person) => ({
    keyVersion,
    encryptionPublicKey: served.encryptionPublicKey,
    signingPublicKey: served.signingPublicKey,
    mlDsaPublicKeyHash: (await servedKeyDigest(served.mlDsaPublicKey))!,
});

/* ------------------------------------------------------------------------- */
/* Lists                                                                      */
/* ------------------------------------------------------------------------- */

type Entry = ReturnType<Person['entry']>;
const chains: Record<string, ReturnType<typeof signedJson>[]> = {};
let firstKeys: GroupPublicKey | undefined;
/* A list for each of `entries`, the manager's own beside it. */
async function list(name: string, manager: Person, ...entries: Entry[]) {
    const own = await history();
    for (const entry of entries)
        await own.roster(manager, [manager.entry(['billing', 'members']), entry]);
    chains[name] = own.rosters.map(signedJson);
    firstKeys = own.keys[0]!.publicKey;
}
await list('kim3', maya, kim3.entry([]));
await list('kim3 left', maya, kim3.entry([]), kim3.entry([], 2, 'left'));
await list('kim', maya, kim.entry([]));
await list('kim3, then kim4', maya, kim3.entry([]), { ...kim4.entry([]), sinceVersion: 1 });
await list('kim4', maya, kim4.entry([]));
await list(
    'kim3, then kim4, left',
    maya,
    kim3.entry([]),
    { ...kim4.entry([]), sinceVersion: 1 },
    { ...kim4.entry([], 3, 'left'), sinceVersion: 1 },
);
await list('kim3 under a version of the manager’s', maya, { ...kim3.entry([]), keyVersion: 1000 });
await list('kim4 as kim3’s version', maya, { ...kim4.entry([]), keyVersion: kim3.keyVersion });
await list('nobody', maya, sam.entry([]));
await list('kim3 by maya3', maya3, kim3.entry([]));
await list('kim3 left by maya3', maya3, kim3.entry([]), kim3.entry([], 2, 'left'));
await list('kim by maya3', maya3, kim.entry([]));
await list('kim4 as kim3’s version by maya3', maya3, {
    ...kim4.entry([]),
    keyVersion: kim3.keyVersion,
});
await list('nobody by maya3', maya3, sam.entry([]));

/* ------------------------------------------------------------------------- */
/* Rows                                                                       */
/* ------------------------------------------------------------------------- */

const nameOf = (envelope: Uint8Array): SignedRecord => ({
    record: 'metadata',
    statement: RECORD,
    envelope,
});
type Half = { signature: string; index: number; count: number; path: string };
const halves = new Map<string, Half>();
const edOf = (signature: Uint8Array) => encode(edHalf(signature));
async function sign2(
    by: Person,
    signed: SignedRecord,
    as: { form: 'written' | 'saved' | 'resealed' } | { form: 'rekeyed'; origin: KeptOrigin },
) {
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
    const { index, count } = places[0]!;
    halves.set(edOf(row), { signature: encode(signature), index, count, path: '' });
    return row;
}
const sign1 = async (by: Person, envelope = ENVELOPE) =>
    signStatement(await metadataStatement(RECORD, envelope), by.signer.signingKey);
const later = (row: Uint8Array) => Uint8Array.from(row, (byte, at) => (at === 1 ? 9 : byte));

const rows: Record<string, Uint8Array> = {
    kim3: await sign2(kim3, nameOf(ENVELOPE), { form: 'written' }),
    'kim3, saved': await sign2(kim3, nameOf(ENVELOPE), { form: 'saved' }),
    'kim3, resealed': await sign2(kim3, nameOf(ENVELOPE), { form: 'resealed' }),
    kim4: await sign2(kim4, nameOf(ENVELOPE), { form: 'written' }),
    'kim4, saved': await sign2(kim4, nameOf(ENVELOPE), { form: 'saved' }),
    'kim3 as kim4’s version': await sign2(
        { ...kim3, keyVersion: kim4.keyVersion },
        nameOf(ENVELOPE),
        { form: 'written' },
    ),
    'kim, version 1': await sign1(kim),
    'kim4, version 1': await sign1(kim4),
};
rows['kim3, later'] = later(rows.kim3!);
rows['kim3, cut short'] = rows.kim3!.slice(0, -1);

/*
 * Kim as a reader was served her. `served`: whose keys, null for none; `unsaid`: without the statement by which she says
 * them herself; `version`: under another key version. `pinned`: this person's pin; `personal`: the keys they trust for
 * her outside the family, with that pin; `noted`: it says that those never signed version 1.
 */
type Writer = {
    user: Name;
    served: Name | null;
    unsaid?: true;
    version?: number;
    links: string[] | null;
    pinned?: Name;
    personal?: Name;
    noted?: true;
    gone?: true;
    kept?: 'nothing' | 'no answer';
};
type Kim = Partial<Omit<Writer, 'user'>>;
const kimAs = (served: Name | null, over: Kim = {}): Writer => ({
    user: 'kim',
    served,
    links: served ? [] : null,
    ...over,
});
/* What a copy is signed as, going by the record: null where it is refused, and nothing said where none was asked. */
type Copy = 'ordinary' | 'saved' | 'resealed' | null;
type RowCase = {
    name: string;
    chain: string | null;
    me: Name;
    writers: Writer[];
    row: string;
    /* Whose half the server brought with it; null for none. */
    half: string | null;
    signer: Name | null;
    expected: string;
    byFamily: boolean;
    copy?: Copy;
    /* What it reads as to whatever is signed by it (a copy, a rename, a name put back), where that isn't `expected`. */
    toSign?: string;
};
const cases: RowCase[] = [];
const FAMILY = ' by the family';
function row(
    name: string,
    signed: string,
    chain: string | null,
    kimHere: Writer,
    expected: string,
    over: Partial<Pick<RowCase, 'me' | 'half' | 'signer' | 'copy' | 'toSign'>> = {},
) {
    cases.push({
        name,
        chain,
        me: 'maya',
        writers: [kimHere],
        row: signed,
        half: signed,
        signer: 'kim',
        expected: expected.replace(FAMILY, ''),
        byFamily: expected.endsWith(FAMILY),
        ...over,
    });
}
const there = kimAs('kim3');
row('a member’s', 'kim3', 'kim3', there, 'verified by the family', { copy: 'ordinary' });
row('a member’s, from a link', 'kim3, saved', 'kim3', there, 'saved-from-link by the family', {
    copy: 'saved',
});
row('a member’s, locked again', 'kim3, resealed', 'kim3', there, 'resealed', { copy: 'resealed' });
for (const [chain, expected] of [
    ['kim3', 'verified by the family'],
    ['kim3 left', 'former-member'],
] as const) {
    if (chain === 'kim3 left')
        row('somebody’s who has left', 'kim3', chain, there, expected, { copy: 'resealed' });
    row(`without its half, on “${chain}”`, 'kim3', chain, there, 'unchecked', {
        half: null,
        copy: null,
    });
    row(`with another’s half, on “${chain}”`, 'kim3', chain, there, 'bad-signature', {
        half: 'kim3, saved',
        copy: 'resealed',
    });
}
row('nobody’s name on it', 'kim3', 'kim3', there, 'unknown-signer', { signer: null });

row(
    'under new keys before the list has them, by the link',
    'kim3',
    'kim',
    kimAs('kim3', { links: ['upgraded'] }),
    'verified by the family',
);
for (const given of [[], ['upgraded, unsigned'], null])
    row(
        `under new keys before the list has them, with ${given ? (given[0] ?? 'no link') : 'no answer about links'}`,
        'kim3',
        'kim',
        kimAs('kim3', { links: given }),
        'unchecked',
    );
const moved = kimAs('kim4', { links: ['upgraded', 'replaced'] });
row('two steps on', 'kim4', 'kim', moved, 'verified by the family');
row('by the keys between', 'kim3', 'kim', moved, 'retired-key');
row('by keys the list knew her by, first', 'kim3', 'kim3', moved, 'retired-key');
row('by keys the list knew her by, later', 'kim3', 'kim3, then kim4', moved, 'retired-key');
row('by keys from before she joined', 'kim3', 'kim4', moved, 'unchecked');
row(
    'by keys the list knew her by, who left',
    'kim3',
    'kim3, then kim4, left',
    moved,
    'former-member',
);
row(
    'the same, where this person’s own pin has somebody else’s for her',
    'kim3',
    'kim3, then kim4, left',
    { ...moved, pinned: 'sam' },
    'unchecked',
);
row(
    'by the old keys, who left before the new ones came',
    'kim3',
    'kim3 left',
    moved,
    'former-member',
);
row(
    'the same with a pin of other keys',
    'kim3',
    'kim3 left',
    { ...moved, pinned: 'sam' },
    'unchecked',
);
row(
    'by the old keys in the name of the new ones',
    'kim3 as kim4’s version',
    'kim3',
    moved,
    'bad-signature',
);

const theirs = 'kim3 under a version of the manager’s';
row(
    'her own word for the version before the list’s',
    'kim3',
    theirs,
    there,
    'verified by the family',
);
row('nobody’s but the list’s', 'kim3', theirs, kimAs('kim3', { unsaid: true }), 'unchecked');
row(
    'her word by the link that led on from those keys',
    'kim3',
    theirs,
    kimAs('kim4', { unsaid: true, links: ['replaced'] }),
    'retired-key',
);
row(
    'the server’s word for a version, which nobody signed',
    'kim3',
    'kim3',
    kimAs('kim3', { unsaid: true, version: 7 }),
    'verified by the family',
);
row(
    'by her earlier keys, where the list alone gives the new ones their version',
    'kim3',
    'kim4 as kim3’s version',
    kimAs('kim4', { unsaid: true }),
    'unchecked',
    { copy: null },
);
const mixed = { half: 'kim3, saved' };
row('a wrong half where the version is her word', 'kim3', 'kim3', there, 'bad-signature', mixed);
row(
    'a wrong half where it is the list’s alone',
    'kim3',
    'kim3',
    kimAs('kim3', { unsaid: true }),
    'unchecked',
    mixed,
);
row(
    'a wrong half under keys she replaced since',
    'kim3',
    'kim3',
    kimAs('kim4', { links: ['replaced'] }),
    'bad-signature',
    mixed,
);
const joined = { half: 'kim4, saved' };
row(
    'a wrong half where the link to the keys she joined with says their version',
    'kim4',
    'kim4',
    kimAs('kim4', { unsaid: true, links: ['replaced'] }),
    'bad-signature',
    joined,
);
for (const given of [[], ['replaced, unsigned']])
    row(
        `the same with ${given[0] ?? 'no link'}`,
        'kim4',
        'kim4',
        kimAs('kim4', { unsaid: true, links: given }),
        'unchecked',
        joined,
    );
row(
    'the keys from before that link',
    'kim3',
    'kim4',
    kimAs('kim4', { unsaid: true, links: ['replaced'] }),
    'unchecked',
);

const noKeys = kimAs(null);
row('while the lists aren’t here', 'kim3', null, there, 'unchecked');
row('while her keys aren’t here', 'kim3', 'kim3', noKeys, 'unchecked', { copy: null });
const gone = { gone: true as const };
row(
    'gone, and no answer yet',
    'kim3',
    'kim3',
    { ...noKeys, ...gone, kept: 'no answer' },
    'unchecked',
    {
        copy: null,
    },
);
row('gone, and nothing kept', 'kim3', 'kim3', { ...noKeys, ...gone }, 'untold', { copy: null });
row('gone, cut short', 'kim3, cut short', 'kim3', { ...noKeys, ...gone }, 'untold');
row('cut short', 'kim3, cut short', 'kim3', there, 'bad-signature');
row('gone, by the keys kept', 'kim3', 'kim3', { ...there, ...gone }, 'verified by the family', {
    copy: 'ordinary',
});
row('where her pin has other keys', 'kim3', 'kim3', { ...there, pinned: 'sam' }, 'key-conflict');
for (const [said, chain, over] of [
    ['a later form', 'kim3', {}],
    ['a later form, without the lists', null, {}],
    ['a later form, with a pin of other keys', 'kim3', { pinned: 'sam' }],
    ['a later form, by nobody', 'kim3', {}],
] as const)
    row(said, 'kim3, later', chain, { ...there, ...over }, 'newer-app', {
        signer: said.endsWith('nobody') ? null : 'kim',
        copy: null,
    });

const pinnedGone = { ...kimAs('kim4', { links: ['replaced'], pinned: 'kim3' }), ...gone };
row(
    'gone, the link joins the pin to the list',
    'kim4',
    'kim4',
    pinnedGone,
    'verified by the family',
    {
        copy: 'ordinary',
    },
);
for (const [said, over] of [
    ['nothing kept', { served: null, links: null }],
    ['no link kept', { links: [] }],
    ['a link nobody signed', { links: ['replaced, unsigned'] }],
] as const)
    for (const by of ['kim3', 'kim4'])
        row(
            `gone, ${said}, by ${by}`,
            by,
            'kim4',
            { ...pinnedGone, ...over, links: over.links as string[] | null },
            'untold',
            { copy: null },
        );
row(
    'gone by the server’s word, with a pin of other keys',
    'kim4',
    'kim4',
    { ...pinnedGone, pinned: 'sam' },
    'untold',
    {
        copy: null,
    },
);
row(
    'there, with a pin of other keys',
    'kim4',
    'kim4',
    kimAs('kim4', { links: ['replaced'], pinned: 'sam' }),
    'key-conflict',
    { copy: 'resealed' },
);

/* In version 1: read better with the keys the server kept, and copied as before it kept any. */
const keptOne = { ...kimAs('kim3', { links: ['upgraded'], pinned: 'kim' }), ...gone };
row(
    'version 1, gone, with the keys kept',
    'kim, version 1',
    'kim3',
    keptOne,
    'verified by the family',
    {
        half: null,
        toSign: 'unknown-signer',
        copy: 'resealed',
    },
);
for (const kept of [undefined, 'no answer'] as const)
    row(
        `version 1, gone, a pin before the list, ${kept ?? 'nothing kept'}`,
        'kim, version 1',
        'kim3',
        { ...keptOne, served: null, links: null, ...(kept ? { kept } : {}) },
        kept ? 'unchecked' : 'unknown-signer',
        { half: null, copy: 'resealed' },
    );
const goneNow = { ...noKeys, ...gone };
const inOne = (name: string, of: string, who: Writer, expected: string, copy: Copy) =>
    row(name, of, 'kim3', who, expected, { half: null, copy });
inOne(
    'version 1, gone, by the key on the list',
    'kim, version 1',
    goneNow,
    'verified by the family',
    'ordinary',
);
inOne(
    'version 1, gone, by no key on the list',
    'kim4, version 1',
    goneNow,
    'unknown-signer',
    'resealed',
);
inOne(
    'version 1, gone, by no key on the list, no answer yet',
    'kim4, version 1',
    { ...goneNow, kept: 'no answer' },
    'unchecked',
    'resealed',
);
inOne(
    'version 1, gone, by none of the keys kept',
    'kim4, version 1',
    { ...there, ...gone },
    'bad-signature',
    'resealed',
);

/* The list vouches for the very keys this person's pin has a note on. */
for (const [chain, unnoted] of [
    ['kim3', 'verified by the family'],
    ['kim3 left', 'former-member'],
    ['nobody', 'verified'],
] as const) {
    const contact = kimAs('kim3', { personal: 'kim3' });
    const given = { half: null };
    row(`version 1, on “${chain}”`, 'kim, version 1', chain, contact, unnoted, given);
    row(
        `version 1 by keys a pin says never signed it, on “${chain}”`,
        'kim, version 1',
        chain,
        { ...contact, noted: true },
        'bad-signature',
        given,
    );
}

for (const chain of ['nobody', 'kim3'])
    row(`this account’s own, on “${chain}”`, 'kim3', chain, there, 'verified', { me: 'kim3' });
row('somebody’s the list doesn’t name', 'kim3', 'nobody', there, 'unknown-signer');
const guest = kimAs('kim3', { personal: 'kim3' });
row('a contact’s the list doesn’t name', 'kim3', 'nobody', guest, 'verified', { copy: 'ordinary' });
for (const [kept, expected, wrong] of [
    [undefined, 'unchecked', 'bad-signature'],
    ['nothing', 'untold', 'untold'],
    ['no answer', 'unchecked', 'unchecked'],
] as const) {
    const without: Writer = { ...guest, served: null, links: null, ...(kept ? { kept } : {}) };
    const said = kept ?? 'nothing said of them';
    row(`the same without keys, ${said}`, 'kim3', 'nobody', without, expected, { copy: null });
    row(`the same, cut short, ${said}`, 'kim3, cut short', 'nobody', without, wrong);
    row(`the same in version 1, ${said}`, 'kim4, version 1', 'nobody', without, 'bad-signature', {
        half: null,
    });
}
row(
    'nobody’s, of whom nothing is kept',
    'kim3',
    'nobody',
    { ...noKeys, kept: 'nothing' },
    'unknown-signer',
);

/* ------------------------------------------------------------------------- */
/* Locked again                                                               */
/* ------------------------------------------------------------------------- */

const [oldKey, nodeKey] = [pattern(32, 221), pattern(32, 222)];
const seal = (name: string, under: Uint8Array) =>
    sealMetadata({ name, mime: null, size: 9, modified: null }, under, RECORD);
const sealed = await seal('budget.ods', oldKey);
const other = await seal('x', nodeKey);
type Kept = {
    envelope: Uint8Array;
    origin: {
        envelope: Uint8Array;
        signerId: string | null;
        signature: Uint8Array;
        keyEnvelope: Uint8Array;
    };
    rekeySignature: Uint8Array;
};
/* What `writer` signed in version `inVersions[0]`, locked again by `by` in version `inVersions[1]`. */
async function lockedAgain(
    writer: Person,
    by: Person,
    inVersions: readonly [1 | 2, 1 | 2] = [2, 2],
    { envelope, named = writer.keyVersion }: { envelope?: Uint8Array; named?: number } = {},
): Promise<Kept> {
    const now = envelope ?? (await rekeyEnvelope(sealed, oldKey, nodeKey, metadataContext(RECORD)));
    const signature =
        inVersions[0] === 2
            ? await sign2(writer, nameOf(sealed), { form: 'written' })
            : await sign1(writer, sealed);
    const keyEnvelope = await wrapOriginKey(originOpeningKey(sealed, oldKey), nodeKey, {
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
                      held: true,
                  },
              })
            : await signStatement(
                  await metadataRekeyedStatement({ ...RECORD, keyEpoch: 2 }, now, origin),
                  by.signer.signingKey,
              );
    return { envelope: now, origin, rekeySignature };
}
const locked: Record<string, Kept> = {
    'kim3 by maya3': await lockedAgain(kim3, maya3),
    'maya3 by kim3': await lockedAgain(maya3, kim3),
    'kim3 by maya3, other content': await lockedAgain(kim3, maya3, [2, 2], { envelope: other }),
    'kim3 by maya, 2 in 1': await lockedAgain(kim3, maya, [2, 1]),
    'kim by maya3, 1 in 2': await lockedAgain(kim, maya3, [1, 2]),
    'kim3 by maya3, 1 in 2': await lockedAgain(kim3, maya3, [1, 2]),
    'kim4 by maya3, 1 in 2': await lockedAgain(kim4, maya3, [1, 2]),
    'kim4 by maya, 1 in 1': await lockedAgain(kim4, maya, [1, 1]),
    'kim3 by maya, 1 in 1': await lockedAgain(kim3, maya, [1, 1]),
    'kim4 as kim3’s version by maya3': await lockedAgain(
        { ...kim4, keyVersion: kim3.keyVersion },
        maya3,
    ),
    'kim4 as kim3’s version by maya3, 1 in 2': await lockedAgain(
        { ...kim4, keyVersion: kim3.keyVersion },
        maya3,
        [1, 2],
    ),
    'kim by maya3, 1 in 2, of a version nobody knows': await lockedAgain(kim, maya3, [1, 2], {
        named: 9,
    }),
    'kim3 by maya3, naming another version': await lockedAgain(kim3, maya3, [2, 2], { named: 9 }),
    'maya3 by kim4, 2 in 1': await lockedAgain(maya3, kim4, [2, 1]),
    'maya by kim4, 1 in 1': await lockedAgain(maya, kim4, [1, 1]),
    'maya by kim3, 1 in 1': await lockedAgain(maya, kim3, [1, 1]),
};
const first = locked['kim3 by maya3']!;
locked['kim3 by maya3, a later change'] = { ...first, rekeySignature: later(first.rekeySignature) };
locked['kim3 by maya3, a later writer'] = {
    ...first,
    origin: { ...first.origin, signature: later(first.origin.signature) },
};
locked['kim3 by maya3, nobody named'] = { ...first, origin: { ...first.origin, signerId: null } };

type KeptCase = {
    name: string;
    chain: string;
    me: Name;
    writers: Writer[];
    record: string;
    rekeyer: Name | null;
    /* Whose halves the server left out. */
    without: ('writer' | 'change')[];
    /* Of its writer, of whoever changed its keys, and whether what it holds is what was written. */
    expected: [string, string, boolean | null];
    copy?: Copy;
    /* What a name of it that goes back in a key change is signed as, which nothing refuses. */
    putBack?: Exclude<Copy, null>;
};
const keptCases: KeptCase[] = [];
function again(
    name: string,
    record: string,
    chain: string,
    kimHere: Writer,
    expected: KeptCase['expected'],
    over: Partial<Pick<KeptCase, 'rekeyer' | 'without' | 'copy' | 'putBack'>> & {
        others?: Writer[];
    } = {},
) {
    const { others, ...rest } = over;
    const by = / by (\w+)/.exec(record)![1] as Name;
    const manager = record.startsWith('maya') ? (record.split(' ')[0] as Name) : by;
    keptCases.push({
        name,
        chain,
        me: 'sam',
        writers: [...(others ?? [{ user: 'maya', served: manager, links: [] }]), kimHere],
        record,
        rekeyer: by.startsWith('kim') ? 'kim' : 'maya',
        without: [],
        expected,
        ...rest,
    });
}
const [list3, left3] = ['kim3 by maya3', 'kim3 left by maya3'];
const good: KeptCase['expected'] = ['verified', 'verified', true];
again('its writer’s, whoever locked it', 'kim3 by maya3', list3, there, good, {
    copy: 'ordinary',
    putBack: 'ordinary',
});
again(
    'of somebody who has left',
    'kim3 by maya3',
    left3,
    there,
    ['former-member', 'verified', true],
    {
        copy: 'resealed',
        putBack: 'resealed',
    },
);
again('locked by somebody who has left', 'maya3 by kim3', left3, there, [
    'verified',
    'former-member',
    true,
]);
again('without its writer’s half', 'kim3 by maya3', list3, there, ['unchecked', 'verified', true], {
    without: ['writer'],
    copy: null,
    putBack: 'resealed',
});
again('without the change’s half', 'kim3 by maya3', list3, there, ['verified', 'unchecked', true], {
    without: ['change'],
    putBack: 'resealed',
});
for (const [said, who] of [
    ['', there],
    [', her keys not here', noKeys],
] as const)
    again(
        `of other content than what was written${said}`,
        'kim3 by maya3, other content',
        list3,
        who,
        ['bad-signature', 'verified', false],
        who === there ? { copy: 'resealed' } : {},
    );
again('version 2 in version 1', 'kim3 by maya, 2 in 1', 'kim3', there, good);
again(
    'version 2 in version 1, without its half',
    'kim3 by maya, 2 in 1',
    'kim3',
    there,
    ['unchecked', 'verified', true],
    {
        without: ['writer'],
    },
);
again(
    'version 1 in version 2, by the key her upgrade kept',
    'kim by maya3, 1 in 2',
    'kim by maya3',
    kimAs('kim3', { links: ['upgraded'] }),
    good,
    { putBack: 'ordinary' },
);
/* Nothing is missing of what she signed herself, and all of it in what the change signed over that. */
again(
    'version 1 in version 2, without the change’s half',
    'kim by maya3, 1 in 2',
    'kim by maya3',
    kimAs('kim3', { links: ['upgraded'] }),
    ['verified', 'unchecked', true],
    { without: ['change'], putBack: 'resealed' },
);
again('the same after she replaced that key', 'kim by maya3, 1 in 2', 'kim by maya3', moved, [
    'retired-key',
    'verified',
    true,
]);
again(
    'version 1 under a key that never signed it',
    'kim4 by maya3, 1 in 2',
    'kim by maya3',
    moved,
    ['bad-signature', 'verified', true],
);
const listsAlone = kimAs('kim4', { unsaid: true });
const claimed: KeptCase['expected'] = ['unchecked', 'verified', true];
again(
    'whose version is the list’s alone',
    'kim3 by maya3',
    'kim4 as kim3’s version by maya3',
    listsAlone,
    claimed,
);
again(
    'the same in version 1',
    'kim3 by maya3, 1 in 2',
    'kim4 as kim3’s version by maya3',
    listsAlone,
    claimed,
);
again(
    'the same under a change in version 1',
    'kim3 by maya, 2 in 1',
    'kim4 as kim3’s version',
    listsAlone,
    claimed,
);
again(
    'other content, whose version is the list’s alone',
    'kim3 by maya3, other content',
    'kim4 as kim3’s version by maya3',
    listsAlone,
    ['bad-signature', 'verified', false],
);
again(
    'by other keys than those of the version she says',
    'kim4 as kim3’s version by maya3',
    list3,
    there,
    ['bad-signature', 'verified', true],
);

const lost = { ...noKeys, ...gone };
const untold: KeptCase['expected'] = ['untold', 'verified', true];
const waiting = { kept: 'no answer' as const };
again('gone', 'kim3 by maya, 2 in 1', 'kim3', lost, untold, { copy: null });
again(
    'gone, with a pin of other keys',
    'kim3 by maya, 2 in 1',
    'kim3',
    { ...lost, pinned: 'sam' },
    untold,
);
again('gone, no answer yet', 'kim3 by maya, 2 in 1', 'kim3', { ...lost, ...waiting }, claimed);
again('gone, version 1', 'kim3 by maya, 1 in 1', 'kim3', lost, good);
again(
    'gone, version 1, with a pin of other keys',
    'kim3 by maya, 1 in 1',
    'kim3',
    { ...lost, pinned: 'sam' },
    ['unknown-signer', 'verified', true],
);
again('gone, version 1 by no key of hers', 'kim4 by maya, 1 in 1', 'kim3', lost, [
    'unknown-signer',
    'verified',
    true,
]);
again('the same, no answer yet', 'kim4 by maya, 1 in 1', 'kim3', { ...lost, ...waiting }, claimed);
const notHers = 'kim4 as kim3’s version by maya3, 1 in 2';
again('gone, version 1 in version 2 by no key of hers', notHers, list3, lost, untold);
again('gone, version 1 in version 2 by hers', 'kim3 by maya3, 1 in 2', list3, lost, good);
for (const [kept, expected] of [
    ['nothing', 'untold'],
    ['no answer', 'unchecked'],
    [undefined, 'bad-signature'],
] as const) {
    const who: Writer = { ...noKeys, personal: 'kim3', ...(kept ? { kept } : {}) };
    const said = kept ?? 'nothing said of them';
    again(
        `a contact’s by no key of theirs, ${said}`,
        notHers,
        'nobody by maya3',
        who,
        [expected, 'verified', true],
        kept ? { copy: null } : {},
    );
    if (kept)
        again(
            `the same in version 1, ${said}`,
            'kim4 by maya, 1 in 1',
            'nobody',
            who,
            ['bad-signature', 'verified', true],
            {
                copy: 'resealed',
            },
        );
}
/* Whoever changed its keys has the mark, whatever is known of them. */
for (const kept of [undefined, 'nothing', 'no answer'] as const) {
    const said = kept ?? 'nothing said of them';
    const over = kept ? { kept } : {};
    for (const [record, chain] of [
        ['maya3 by kim4, 2 in 1', list3],
        ['maya by kim4, 1 in 1', 'kim3'],
    ] as const)
        again(
            `${record}: changed by keys nobody knows as hers, gone, ${said}`,
            record,
            chain!,
            { ...lost, ...over },
            ['verified', 'bad-signature', true],
        );
    again(
        `changed by her, gone, a pin of other keys, ${said}`,
        'maya by kim3, 1 in 1',
        'kim3',
        { ...lost, ...over, pinned: 'sam' },
        ['verified', 'key-conflict', true],
    );
    again(
        `changed by her, gone, ${said}`,
        'maya by kim3, 1 in 1',
        'kim3',
        { ...lost, ...over },
        good,
    );
}

again('while her keys aren’t here', 'kim3 by maya3', list3, noKeys, claimed, { copy: null });
again(
    'while the changer’s aren’t',
    'kim3 by maya3',
    list3,
    there,
    ['verified', 'unchecked', true],
    {
        others: [],
    },
);
again('nobody named as its writer', 'kim3 by maya3, nobody named', list3, there, [
    'unknown-signer',
    'unchecked',
    null,
]);
again(
    'nobody named as its changer',
    'kim3 by maya3',
    list3,
    there,
    ['unchecked', 'unchecked', null],
    {
        rekeyer: null,
    },
);
again(
    'of a version nobody knows of its writer',
    'kim by maya3, 1 in 2, of a version nobody knows',
    list3,
    there,
    claimed,
);
again(
    'a change that names another version than its record',
    'kim3 by maya3, naming another version',
    list3,
    there,
    ['unchecked', 'bad-signature', null],
);
for (const [said, who] of [
    ['', there],
    [', with a pin of other keys', { ...there, pinned: 'sam' as const }],
] as const)
    for (const record of ['kim3 by maya3, a later change', 'kim3 by maya3, a later writer'])
        again(`${record}${said}`, record, list3, who, ['newer-app', 'newer-app', null], {
            copy: null,
        });
again('with a pin of other keys', 'kim3 by maya3', list3, { ...there, pinned: 'sam' }, [
    'key-conflict',
    'verified',
    true,
]);

/* ------------------------------------------------------------------------- */
/* Without a half asked for                                                   */
/* ------------------------------------------------------------------------- */

/*
 * What some of them read as where nobody asked for a half, as in a list: `unasked` where that is all that is missing.
 * Of a record locked again, its writer's answer, its changer's, and whether it holds what was written.
 */
const unasked: Record<string, string> = {
    'a member’s': 'unasked',
    'a member’s, from a link': 'unasked',
    'a member’s, locked again': 'unasked',
    'somebody’s who has left': 'unasked',
    'with another’s half, on “kim3”': 'unasked',
    'nobody’s name on it': 'unknown-signer',
    'under new keys before the list has them, with no link': 'unchecked',
    'by the keys between': 'unasked',
    'by keys from before she joined': 'unchecked',
    'by the old keys in the name of the new ones': 'bad-signature',
    'while the lists aren’t here': 'unchecked',
    'while her keys aren’t here': 'unchecked',
    'gone, and no answer yet': 'unchecked',
    'gone, and nothing kept': 'untold',
    'cut short': 'bad-signature',
    'where her pin has other keys': 'key-conflict',
    'a later form': 'newer-app',
    'version 1, gone, with the keys kept': 'verified',
    'this account’s own, on “kim3”': 'unasked',
    'somebody’s the list doesn’t name': 'unknown-signer',
    'a contact’s the list doesn’t name': 'unasked',
    'the same without keys, nothing said of them': 'unchecked',
};
const keptUnasked: Record<string, KeptCase['expected']> = {
    'its writer’s, whoever locked it': ['unasked', 'unasked', true],
    'of somebody who has left': ['unasked', 'unasked', true],
    'locked by somebody who has left': ['unasked', 'unasked', true],
    'of other content than what was written': ['bad-signature', 'unasked', false],
    'version 2 in version 1': ['unasked', 'verified', true],
    'version 1 in version 2, by the key her upgrade kept': ['verified', 'unasked', true],
    'version 1 under a key that never signed it': ['bad-signature', 'unasked', true],
    'whose version is the list’s alone': ['unchecked', 'unasked', true],
    'by other keys than those of the version she says': ['bad-signature', 'unasked', true],
    gone: ['untold', 'verified', true],
    'gone, no answer yet': ['unchecked', 'verified', true],
    'while her keys aren’t here': ['unchecked', 'unasked', true],
    'while the changer’s aren’t': ['unasked', 'unchecked', true],
    'nobody named as its writer': ['unknown-signer', 'unchecked', null],
    'nobody named as its changer': ['unchecked', 'unchecked', null],
    'a change that names another version than its record': ['unchecked', 'bad-signature', null],
    'kim3 by maya3, a later change': ['newer-app', 'newer-app', null],
    'with a pin of other keys': ['key-conflict', 'unasked', true],
    'maya3 by kim4, 2 in 1: changed by keys nobody knows as hers, gone, nothing said of them': [
        'unasked',
        'bad-signature',
        true,
    ],
};
/* Each to the one case of that name. */
function withUnasked<Case extends { name: string }, Answer>(
    all: Case[],
    answers: Record<string, Answer>,
) {
    for (const said of Object.keys(answers))
        if (all.filter((one) => one.name === said).length !== 1)
            throw new Error(`Expected one case: ${said}`);
    return all.map((one) =>
        answers[one.name] === undefined ? one : { ...one, unasked: answers[one.name] },
    );
}

/* ------------------------------------------------------------------------- */

/* A lattice signature is long: each is written once, and named by its place. */
const latticeSignatures: string[] = [];
const half = (signature: Uint8Array) => {
    const at = halves.get(edOf(signature));
    if (!at) return null;
    const found = latticeSignatures.indexOf(at.signature);
    return { ...at, signature: found < 0 ? latticeSignatures.push(at.signature) - 1 : found };
};
const signed = (signature: Uint8Array) => ({
    signature: encode(signature),
    half: half(signature),
});
const out = {
    description:
        'Who wrote a record in a family folder where version 2 has a part in it, and what a copy of it may be signed as (docs/identity-v3-design.md 4), for both twins. Written by packages/crypto/scripts/version-two-family-cases.ts; every expected answer is stated there by hand.',
    people: Object.fromEntries(
        await Promise.all(
            Object.entries(people).map(
                async ([name, who]) =>
                    [
                        name,
                        { userId: who.userId, served: who.served, pin: await pinOf(who) },
                    ] as const,
            ),
        ),
    ),
    links,
    firstKeys,
    chains,
    statement: RECORD,
    envelope: encode(ENVELOPE),
    nodeKey: encode(nodeKey),
    rows: Object.fromEntries(Object.entries(rows).map(([name, one]) => [name, signed(one)])),
    locked: Object.fromEntries(
        Object.entries(locked).map(([name, { envelope, origin, rekeySignature }]) => [
            name,
            {
                envelope: encode(envelope),
                origin: {
                    envelope: encode(origin.envelope),
                    signerId: origin.signerId,
                    keyEnvelope: encode(origin.keyEnvelope),
                    ...signed(origin.signature),
                },
                change: signed(rekeySignature),
            },
        ]),
    ),
    latticeSignatures,
    cases: withUnasked(cases, unasked),
    keptCases: withUnasked(keptCases, keptUnasked),
};
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/version-two-family-cases.json', import.meta.url),
    `${JSON.stringify(out, null, 4)}\n`,
);
