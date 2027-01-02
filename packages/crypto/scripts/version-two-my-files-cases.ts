import { writeFile } from 'node:fs/promises';
import type { MemberLink } from '../src/account/identity-v3';
import {
    metadataContext,
    originOpeningKey,
    rekeyEnvelope,
    sealMetadata,
    wrapOriginKey,
} from '../src/drive/drive';
import { packRecordSignature, readRecordSignature } from '../src/drive/record-signature';
import { edHalf } from '../src/drive/row-verdict';
import { recordStatement, type KeptOrigin, type SignedRecord } from '../src/drive/signed-records';
import { replaceKeys, upgrade } from '../src/groups/family-v3-testkit';
import { pattern, person, type Person } from '../src/groups/group-testkit';
import { encode } from '../src/primitives/keys';
import { signBatch } from '../src/primitives/signature-batch';
import {
    metadataRekeyedStatement,
    metadataStatement,
    signStatement,
} from '../src/primitives/signatures';
import { servedKeyDigest } from '../src/trust/pins';

/*
 * Who wrote a name in a drive of somebody's own that a key change kept, where version 2 has a part in it, and what a
 * copy of it may be signed as (docs/identity-v3-design.md 4). No member list speaks for anybody there: each is who the
 * reader has them for. It has the form of the family's cases (version-two-family-cases.ts), for another client to read
 * the same file. Every expected answer is stated here by hand and never taken from the code under test. Seals and
 * signatures use fresh randomness, so a run changes the whole file. `bun run fixtures:version-two` at the root writes it.
 */

/* Sam reads. Kim upgrades, then replaces her keys; Maya upgrades. */
const [maya, sam, kim] = [await person(1), await person(2), await person(3)];
const { next: maya3, link: mayasLink } = await upgrade(maya);
const { next: kim3, link: upgraded } = await upgrade(kim);
const { next: kim4, link: replaced } = await replaceKeys(kim3);
const people = { maya, sam, kim, maya3, kim3, kim4 };
type Name = keyof typeof people;
const links = { upgraded, replaced, mayas: mayasLink } as Record<string, MemberLink>;
const pinOf = async ({ keyVersion, served }: Person) => ({
    keyVersion,
    encryptionPublicKey: served.encryptionPublicKey,
    signingPublicKey: served.signingPublicKey,
    mlDsaPublicKeyHash: (await servedKeyDigest(served.mlDsaPublicKey))!,
});

const RECORD = {
    workspaceId: '6f6f6f6f-0000-4000-8000-000000000006',
    nodeId: '7a7a7a7a-0000-4000-8000-000000000007',
    kind: 'file' as const,
    metadataVersion: 1,
};
const nameOf = (envelope: Uint8Array): SignedRecord => ({
    record: 'metadata',
    statement: RECORD,
    envelope,
});
const halves = new Map<string, { signature: string; index: number; count: number; path: string }>();
async function sign2(
    by: Person,
    envelope: Uint8Array,
    as: { form: 'written' | 'saved' | 'resealed' } | { form: 'rekeyed'; origin: KeptOrigin },
) {
    const writer = { kind: 'account' as const, userId: by.userId, keyVersion: by.keyVersion };
    const message = await recordStatement(nameOf(envelope), { ...as, writer });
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
    halves.set(encode(edHalf(row)), { signature: encode(signature), index, count, path: '' });
    return row;
}
/* As if it were said of a change of keys. */
function asKeyChange(row: Uint8Array) {
    const by = readRecordSignature(row);
    if (by.is !== 'v2') throw new Error('Not this case.');
    return packRecordSignature({ ...by, form: 'rekeyed', originVersion: by.version });
}
const later = (row: Uint8Array) => Uint8Array.from(row, (byte, at) => (at === 1 ? 9 : byte));

/* ------------------------------------------------------------------------- */
/* Names locked again                                                         */
/* ------------------------------------------------------------------------- */

const [oldKey, nodeKey] = [pattern(32, 9), pattern(32, 11)];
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
    {
        envelope,
        named = writer.keyVersion,
        form = 'written',
    }: { envelope?: Uint8Array; named?: number; form?: 'written' | 'saved' | 'resealed' } = {},
): Promise<Kept> {
    const now = envelope ?? (await rekeyEnvelope(sealed, oldKey, nodeKey, metadataContext(RECORD)));
    const signature =
        inVersions[0] === 2
            ? await sign2(writer, sealed, { form })
            : await signStatement(
                  await metadataStatement(RECORD, sealed),
                  writer.signer.signingKey,
              );
    const keyEnvelope = await wrapOriginKey(originOpeningKey(sealed, oldKey), nodeKey, {
        workspaceId: RECORD.workspaceId,
        nodeId: RECORD.nodeId,
        keyEpoch: 2,
        record: { kind: 'metadata', metadataVersion: 1 },
        originEnvelope: sealed,
    });
    const origin = { envelope: sealed, signerId: writer.userId, signature, keyEnvelope };
    const rekeySignature =
        inVersions[1] === 2
            ? await sign2(by, now, {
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
    'kim3 by maya3, saved from a link': await lockedAgain(kim3, maya3, [2, 2], { form: 'saved' }),
    'kim3 by maya3, resealed': await lockedAgain(kim3, maya3, [2, 2], { form: 'resealed' }),
    'kim3 by maya3, other content': await lockedAgain(kim3, maya3, [2, 2], { envelope: other }),
    'kim3 by maya, 2 in 1': await lockedAgain(kim3, maya, [2, 1]),
    'kim by maya3, 1 in 2': await lockedAgain(kim, maya3, [1, 2]),
    'kim4 by maya3, 1 in 2': await lockedAgain(kim4, maya3, [1, 2]),
    'kim4 as kim3’s version by maya3': await lockedAgain(
        { ...kim4, keyVersion: kim3.keyVersion },
        maya3,
    ),
    'kim by maya3, 1 in 2, of a version nobody knows': await lockedAgain(kim, maya3, [1, 2], {
        named: 9,
    }),
    'kim3 by maya3, naming another version': await lockedAgain(kim3, maya3, [2, 2], { named: 9 }),
};
const first = locked['kim3 by maya3']!;
locked['kim3 by maya3, a later change'] = { ...first, rekeySignature: later(first.rekeySignature) };
locked['kim3 by maya3, a later writer'] = {
    ...first,
    origin: { ...first.origin, signature: later(first.origin.signature) },
};
locked['kim3 by maya3, a key change kept'] = {
    ...first,
    origin: { ...first.origin, signature: asKeyChange(first.origin.signature) },
};
locked['kim3 by maya3, nobody named'] = { ...first, origin: { ...first.origin, signerId: null } };

/* ------------------------------------------------------------------------- */
/* Cases                                                                      */
/* ------------------------------------------------------------------------- */

/*
 * Somebody the row names, as the reader has them. `personal`: whose keys they trust for them, with the pin of those, and
 * `earlier` the keys that pin noted before; null where they know nobody of it. `seen`: pinned on first use, and not
 * checked since. `served`, `links`: whose ML-DSA key the server brought, and what links.
 */
type Writer = {
    user: Name;
    personal: Name | null;
    earlier?: Name[];
    seen?: true;
    served: Name | null;
    links: string[];
};
type KeptCase = {
    name: string;
    me: Name;
    writers: Writer[];
    record: string;
    rekeyer: Name | null;
    /* Whose halves the server left out. */
    without: ('writer' | 'change')[];
    /* Of its writer, of whoever changed its keys, and whether what it holds is what was written. */
    expected: [string, string, boolean | null];
    /* Which of the two waits for something the server may still bring. */
    waits: [boolean, boolean];
    /* What a copy is signed as; null where it is refused. */
    copy: 'ordinary' | 'saved' | 'resealed' | null;
};
const knownAs = (user: Name, personal: Name, over: Partial<Writer> = {}): Writer => ({
    user,
    personal,
    served: personal,
    links: [],
    ...over,
});
const [hers, his] = [knownAs('kim', 'kim3'), knownAs('maya', 'maya3')];
const keptCases: KeptCase[] = [];
function again(
    name: string,
    record: string,
    expected: KeptCase['expected'],
    copy: KeptCase['copy'],
    over: Partial<Pick<KeptCase, 'writers' | 'rekeyer' | 'without' | 'waits'>> = {},
) {
    keptCases.push({
        name,
        me: 'sam',
        writers: [hers, his],
        record,
        rekeyer: 'maya',
        without: [],
        expected,
        waits: [false, false],
        copy,
        ...over,
    });
}
const good: KeptCase['expected'] = ['verified', 'verified', true];
const only = (...writers: Writer[]) => ({ writers });

again('its writer’s, whoever locked it', 'kim3 by maya3', good, 'ordinary');
again(
    'saved from a link',
    'kim3 by maya3, saved from a link',
    ['saved-from-link', 'verified', true],
    'saved',
);
again(
    'of one its writer couldn’t tell',
    'kim3 by maya3, resealed',
    ['resealed', 'verified', true],
    'resealed',
);
again(
    'of somebody known on first use alone',
    'kim3 by maya3',
    ['seen', 'verified', true],
    'ordinary',
    only({ ...hers, seen: true }, his),
);
again('without its writer’s half', 'kim3 by maya3', ['unchecked', 'verified', true], null, {
    without: ['writer'],
    waits: [true, false],
});
again('without the change’s half', 'kim3 by maya3', ['verified', 'unchecked', true], 'ordinary', {
    without: ['change'],
    waits: [false, true],
});
again(
    'of other content than what was written',
    'kim3 by maya3, other content',
    ['bad-signature', 'verified', false],
    'resealed',
);
again(
    'of somebody the reader doesn’t know',
    'kim3 by maya3',
    ['unknown-signer', 'verified', true],
    'resealed',
    only(his),
);
again(
    'locked by somebody the reader doesn’t know',
    'kim3 by maya3',
    ['verified', 'unknown-signer', true],
    'ordinary',
    only(hers),
);
/* Their key for a lattice half didn't come with it: that is no wrong signature. */
again(
    'while the writer’s larger key isn’t here',
    'kim3 by maya3',
    ['unchecked', 'verified', true],
    null,
    { ...only({ ...hers, served: null }, his), waits: [true, false] },
);
/* Nor is that the Ed25519 half fails under it one that waits. */
again(
    'by other keys than hers, while her larger key isn’t here',
    'kim4 as kim3’s version by maya3',
    ['bad-signature', 'verified', true],
    null,
    only({ ...hers, served: null }, his),
);
again(
    'by the keys an upgrade gave her that the reader hasn’t heard of',
    'kim3 by maya3',
    ['unchecked', 'verified', true],
    null,
    { ...only(knownAs('kim', 'kim', { served: null }), his), waits: [true, false] },
);
again(
    'a change of keys kept as what she wrote, by keys the reader hasn’t heard of',
    'kim3 by maya3, a key change kept',
    ['unchecked', 'unchecked', null],
    null,
    only(knownAs('kim', 'kim', { served: null }), his),
);
again(
    'by the keys an upgrade gave her, while the pin has those before it',
    'kim3 by maya3',
    good,
    'ordinary',
    only(knownAs('kim', 'kim', { served: 'kim3', links: ['upgraded'] }), his),
);
again('version 2 in version 1', 'kim3 by maya, 2 in 1', good, 'ordinary', {
    ...only(hers, knownAs('maya', 'maya')),
});
again(
    'version 2 in version 1, without its half',
    'kim3 by maya, 2 in 1',
    ['unchecked', 'verified', true],
    null,
    { ...only(hers, knownAs('maya', 'maya')), without: ['writer'], waits: [true, false] },
);
again(
    'version 1 in version 2, by the key her upgrade kept',
    'kim by maya3, 1 in 2',
    good,
    'ordinary',
    only(knownAs('kim', 'kim3', { earlier: ['kim'], links: ['upgraded'] }), his),
);
again(
    'version 1 under a key that never signed it',
    'kim4 by maya3, 1 in 2',
    ['bad-signature', 'verified', true],
    'resealed',
    only(
        knownAs('kim', 'kim4', { earlier: ['kim3', 'kim'], links: ['upgraded', 'replaced'] }),
        his,
    ),
);
again(
    'by other keys than those of the version she says',
    'kim4 as kim3’s version by maya3',
    ['bad-signature', 'verified', true],
    'resealed',
);
again(
    'of a version nobody knows of its writer',
    'kim by maya3, 1 in 2, of a version nobody knows',
    ['unchecked', 'verified', true],
    null,
);
again(
    'a change that names another version than its record',
    'kim3 by maya3, naming another version',
    ['unchecked', 'bad-signature', null],
    null,
);
again(
    'nobody named as its writer',
    'kim3 by maya3, nobody named',
    ['unknown-signer', 'unchecked', null],
    'resealed',
);
again('nobody named as its changer', 'kim3 by maya3', ['unchecked', 'unchecked', null], null, {
    rekeyer: null,
});
for (const record of ['kim3 by maya3, a later change', 'kim3 by maya3, a later writer'])
    again(record, record, ['newer-app', 'newer-app', null], null);

/* ------------------------------------------------------------------------- */

/* A lattice signature is long: each is written once, and named by its place. */
const latticeSignatures: string[] = [];
const half = (signature: Uint8Array) => {
    const at = halves.get(encode(edHalf(signature)));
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
        'Who wrote a name in a drive of somebody’s own that a key change kept, where version 2 has a part in it, and what a copy of it may be signed as (docs/identity-v3-design.md 4). Written by packages/crypto/scripts/version-two-my-files-cases.ts; every expected answer is stated there by hand.',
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
    statement: RECORD,
    nodeKey: encode(nodeKey),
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
    keptCases,
};
await writeFile(
    new URL('../src/drive/version-two-my-files-cases.json', import.meta.url),
    `${JSON.stringify(out, null, 4)}\n`,
);
