import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import {
    createIdentity,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    publicIdentity,
    type IdentityEnvelopeV2,
} from '../src/account/identity';
import {
    createIdentityV3,
    openIdentityV3,
    publicIdentityV3,
    replaceIdentityV3,
    upgradeToV3,
    type IdentityEnvelopeV3,
    type MemberLink,
} from '../src/account/identity-v3';
import { edHalf } from '../src/drive/row-verdict';
import { packRecordSignature, type RecordSignature } from '../src/drive/record-signature';
import { recordStatement, type SignedAs, type SignedRecord } from '../src/drive/signed-records';
import { encode } from '../src/primitives/keys';
import { mlDsa87Keypair } from '../src/primitives/pq-v3';
import { signBatch, type Writer } from '../src/primitives/signature-batch';
import { metadataStatements, signStatement } from '../src/primitives/signatures';
import { signUpgrade, upgradeStatement } from '../src/primitives/signatures-v3';
import { pinKeysOfServed } from '../src/trust/pins';

/*
 * Who wrote a row signed in version 2, for both twins: `src/drive/version-two-cases.test.ts` and
 * `crates/hushos-core/tests/version_two_cases.rs` read the same file (docs/identity-v3-design.md 4). `people`: which
 * pairs of keys a pin, the served key and the served links tell of a contact. `rows`: what a reader makes of a row by
 * those, with the ML-DSA halves as the server hands them out. Every expected answer is stated here by hand and never
 * taken from the code under test. An answer that differs would blame a writer on one device and clear them on another.
 * `bun run fixtures:version-two` at the root writes it; keys are made anew, so a run changes the whole file.
 */

const MAYA = 'a1a1a1a1-0000-4000-8000-000000000001';
const OSKAR = 'b2b2b2b2-0000-4000-8000-000000000002';
const LINK = 'c3c3c3c3-0000-4000-8000-000000000003';
const [workspaceId, nodeId] = [
    'd4d4d4d4-0000-4000-8000-000000000004',
    'e5e5e5e5-0000-4000-8000-000000000005',
];
const root = crypto.getRandomValues(new Uint8Array(32));

/* ------------------------------------------------------------------------- */
/* People                                                                     */
/* ------------------------------------------------------------------------- */

/*
 * Maya began on version 2 (`first`), upgraded (`second`), and replaced her keys twice since. Oskar began on version 3 and
 * replaced his once. `stranger` upgraded keys of their own, which the server hands out as Maya's.
 */
const upgradedOf = async (userId: string) => {
    const old = (await createIdentity(root, userId)) as IdentityEnvelopeV2;
    const { identity, link } = await upgradeToV3(root, userId, old);
    return { old, identity, link: { kind: 'upgrade' as const, ...link } };
};
const maya = await upgradedOf(MAYA);
const mayaNext = await replaceIdentityV3(root, MAYA, maya.identity);
const mayaLast = await replaceIdentityV3(root, MAYA, mayaNext.identity);
const his = await createIdentityV3(root, OSKAR);
const hisNext = await replaceIdentityV3(root, OSKAR, his);
const other = await upgradedOf(MAYA);

type Keys = Parameters<typeof pinKeysOfServed>[0];
const identities = {
    first: publicIdentity(maya.old) as Keys,
    second: publicIdentityV3(maya.identity),
    third: publicIdentityV3(mayaNext.identity),
    fourth: publicIdentityV3(mayaLast.identity),
    oskar: publicIdentityV3(his),
    oskarNow: publicIdentityV3(hisNext.identity),
    stranger: publicIdentityV3(other.identity),
};
type Name = keyof typeof identities;

/* Her first keys' word for larger keys that aren't the ones they became. */
const lattice = mlDsa87Keypair(crypto.getRandomValues(new Uint8Array(32)));
const forked = { ...maya.link, newMlDsaPublicKey: encode(lattice.publicKey) };
const replaced: MemberLink = { kind: 'replacement', ...mayaNext.link };
const links = {
    upgrade: maya.link,
    replaced,
    replacedAgain: { kind: 'replacement', ...mayaLast.link },
    oskars: { kind: 'replacement', ...hisNext.link },
    strangers: other.link,
    otherVersion: { ...maya.link, newKeyVersion: 9 },
    forked: {
        ...forked,
        signature: encode(
            await signUpgrade(await upgradeStatement({ ...forked, userId: MAYA }), {
                signingKey: await openIdentitySigningKey(root, MAYA, maya.old),
                oldMlDsaSecretKey: (await openIdentityMlDsaKey(root, MAYA, maya.old))!.secretKey,
                newMlDsaSecretKey: lattice.secretKey,
            }),
        ),
    },
    unsigned: {
        kind: 'replacement' as const,
        ...mayaLast.link,
        signature: replaced.signature,
    },
} satisfies Record<string, MemberLink>;

/* A pin of `keys`, which followed on from `earlier`. */
async function pinOf(keys: Name, ...earlier: Name[]) {
    const noted = await Promise.all(earlier.map((one) => pinKeysOfServed(identities[one], 'seen')));
    return {
        ...(await pinKeysOfServed(identities[keys], 'verified')),
        replacedKeys: noted.map(({ keyVersion, signingPublicKey, mlDsaPublicKeyHash }) => ({
            keyVersion: keyVersion!,
            signingPublicKey,
            mlDsaPublicKeyHash: mlDsaPublicKeyHash!,
        })),
    };
}
/* A pin whose note of an earlier identity has somebody else's Ed25519 key. */
const misnoted = await pinOf('third', 'second');
misnoted.replacedKeys[0]!.signingPublicKey = identities.oskar.signingPublicKey;
const { keyVersion: _version, ...unversioned } = await pinOf('second');
const { keyVersion: _his, ...hisUnversioned } = await pinOf('oskarNow', 'oskar');

/*
 * `pairs`: the present pair and the replaced ones, each as whose Ed25519 key, whose ML-DSA key, and under which version;
 * null where the present one can't be told. `never`: those that never signed version 1.
 */
type Pair = { signing: Name; mlDsa: Name | 'forked'; keyVersion: number };
const own = (name: Name): Pair => ({
    signing: name,
    mlDsa: name,
    keyVersion: identities[name].keyVersion,
});
type Person = {
    name: string;
    userId?: string;
    pin: Omit<Awaited<ReturnType<typeof pinOf>>, 'keyVersion'> & {
        keyVersion?: number | null;
        onlyVersion2?: string[];
    };
    /* Whose ML-DSA key the server brings; null for none. */
    served: Name | null;
    links: (keyof typeof links)[];
    pairs: { current: Pair | null; retired: Pair[] };
    never?: Name[];
};
const whole: Person['links'] = ['upgrade', 'replaced', 'replacedAgain'];
const people = {
    maya: {
        name: 'the pin’s own, each under the version the pin has it by',
        pin: await pinOf('third', 'second', 'first'),
        served: 'third',
        links: ['upgrade', 'replaced'],
        // The first signed version 1 alone: it has no pair.
        pairs: { current: own('third'), retired: [own('second')] },
        never: ['third'],
    },
    otherDigest: {
        name: 'never an ML-DSA key whose digest isn’t the pin’s',
        pin: await pinOf('second'),
        served: 'stranger',
        links: [],
        pairs: { current: null, retired: [] },
    },
    smaller: {
        name: 'nor one of a smaller identity, which signs no version 2',
        pin: await pinOf('first'),
        served: 'first',
        links: [],
        pairs: { current: null, retired: [] },
    },
    nothingServed: {
        name: 'none where the server brings no key',
        pin: await pinOf('second'),
        served: null,
        links: [],
        pairs: { current: null, retired: [] },
    },
    upgraded: {
        name: 'the upgraded ones before the pin has followed',
        pin: await pinOf('first'),
        served: 'second',
        links: ['upgrade'],
        pairs: { current: own('second'), retired: [] },
    },
    noLink: {
        name: 'not the upgraded ones without the link',
        pin: await pinOf('first'),
        served: 'second',
        links: [],
        pairs: { current: null, retired: [] },
    },
    otherVersion: {
        name: 'nor by a link that says another version than it signed',
        pin: await pinOf('first'),
        served: 'second',
        links: ['otherVersion'],
        pairs: { current: null, retired: [] },
    },
    strangersLink: {
        name: 'nor by somebody else’s',
        pin: await pinOf('first'),
        served: 'second',
        links: ['strangers'],
        pairs: { current: null, retired: [] },
    },
    oneFork: {
        name: 'whatever one upgrade leads to',
        pin: await pinOf('first'),
        served: 'second',
        links: ['forked'],
        pairs: { current: { signing: 'second', mlDsa: 'forked', keyVersion: 2 }, retired: [] },
    },
    twoUpgrades: {
        name: 'none where two upgrades lead to two',
        pin: await pinOf('first'),
        served: 'second',
        links: ['upgrade', 'forked'],
        pairs: { current: null, retired: [] },
    },
    sameTwice: {
        name: 'the one where two say the same',
        pin: await pinOf('first'),
        served: 'second',
        links: ['upgrade', 'upgrade'],
        pairs: { current: own('second'), retired: [] },
    },
    anotherAccount: {
        name: 'none of another account by Maya’s link',
        userId: OSKAR,
        pin: await pinOf('first'),
        served: 'second',
        links: ['upgrade'],
        pairs: { current: null, retired: [] },
    },
    earlier: {
        name: 'the earlier ones the pin never knew, along links that end in it',
        pin: await pinOf('fourth'),
        served: 'fourth',
        links: whole,
        pairs: { current: own('fourth'), retired: [own('third'), own('second')] },
        never: ['third', 'fourth'],
    },
    brokenChain: {
        name: 'none before a link nobody signed',
        pin: await pinOf('fourth'),
        served: 'fourth',
        links: ['replaced', 'unsigned'],
        pairs: { current: own('fourth'), retired: [] },
    },
    gap: {
        name: 'none before a gap',
        pin: await pinOf('fourth'),
        served: 'fourth',
        links: ['replaced'],
        pairs: { current: own('fourth'), retired: [] },
    },
    behind: {
        name: 'the pin’s where the links lead past it',
        pin: await pinOf('third', 'second'),
        served: 'fourth',
        links: whole,
        pairs: { current: own('third'), retired: [own('second')] },
        never: ['third'],
    },
    rolledBack: {
        name: 'the pin’s where the server serves the keys from before',
        pin: await pinOf('third', 'second'),
        served: 'second',
        links: ['upgrade', 'replaced'],
        pairs: { current: own('third'), retired: [own('second')] },
        never: ['third'],
    },
    unbrought: {
        name: 'without the ones whose key the server doesn’t bring',
        pin: await pinOf('third', 'second'),
        served: 'third',
        links: [],
        // The pin knows whose version 2 was, so the third keys took the place of version 3 ones only as far as is known.
        pairs: { current: own('third'), retired: [] },
    },
    noted: {
        name: 'the same of a pin that says which keys never signed version 1',
        pin: {
            ...(await pinOf('third', 'second')),
            onlyVersion2: [identities.third.signingPublicKey],
        },
        served: 'third',
        links: [],
        pairs: { current: own('third'), retired: [] },
    },
    misnoted: {
        name: 'the pin’s under a version it has, whatever a link says was there',
        pin: misnoted,
        served: 'third',
        links: ['upgrade', 'replaced'],
        pairs: {
            current: own('third'),
            retired: [{ signing: 'oskar', mlDsa: 'second', keyVersion: 2 }],
        },
        never: ['third'],
    },
    unversioned: {
        name: 'none of a pin without a key version',
        pin: { ...unversioned },
        served: 'second',
        links: [],
        pairs: { current: null, retired: [] },
    },
    oskarUnversioned: {
        name: 'the replaced ones of a pin that can’t say which its present ones are',
        userId: OSKAR,
        pin: hisUnversioned,
        served: 'oskarNow',
        links: ['oskars'],
        pairs: { current: null, retired: [own('oskar')] },
        never: ['oskar'],
    },
    oskar: {
        name: 'of somebody who began on version 3',
        userId: OSKAR,
        pin: await pinOf('oskarNow'),
        served: 'oskarNow',
        links: ['oskars'],
        pairs: { current: own('oskarNow'), retired: [own('oskar')] },
        never: ['oskar', 'oskarNow'],
    },
} satisfies Record<string, Person>;

/* ------------------------------------------------------------------------- */
/* Rows                                                                       */
/* ------------------------------------------------------------------------- */

const keysOf = async (userId: string, envelope: IdentityEnvelopeV3) =>
    openIdentityV3(root, userId, envelope);
const secrets = {
    second: await keysOf(MAYA, maya.identity),
    third: await keysOf(MAYA, mayaNext.identity),
    fourth: await keysOf(MAYA, mayaLast.identity),
    oskar: await keysOf(OSKAR, his),
};
const account = (keyVersion: number): Writer => ({ kind: 'account', userId: MAYA, keyVersion });
const name = (fill: number): SignedRecord => ({
    record: 'metadata',
    statement: { workspaceId, nodeId, kind: 'file', metadataVersion: fill },
    envelope: new Uint8Array(80).fill(fill),
});
const file = (contentSuite: number, fileRoot?: string): SignedRecord => ({
    record: 'version',
    statement: {
        workspaceId,
        nodeId,
        versionId: 'f6f6f6f6-0000-4000-8000-000000000006',
        objectId: 'f7f7f7f7-0000-4000-8000-000000000007',
        contentSuite,
    },
    envelope: new Uint8Array(100).fill(1),
    bytes: fileRoot ? { root: fileRoot } : 'unread',
});

type Served = { count: number; signature: string; index: number; path: string };
type Row = { signed: SignedRecord; signer: string | null; signature: Uint8Array; half: Served };
type By = keyof typeof secrets;
type As = { writer?: Writer; form?: 'written' | 'saved' | 'resealed'; by?: By };
const packed = (as: SignedAs, signature: Uint8Array): RecordSignature => ({
    form: as.form,
    writer: as.writer.kind,
    version: as.writer.kind === 'link' ? as.writer.generation : as.writer.keyVersion,
    linkId: as.writer.kind === 'link' ? as.writer.linkId : null,
    originVersion:
        as.form === 'rekeyed' && as.origin.writer.kind === 'account'
            ? as.origin.writer.keyVersion
            : null,
    held: as.form === 'rekeyed' && as.origin.held,
    signature,
});
/* These records signed together, as one batch. */
async function together(records: SignedRecord[], as: SignedAs, by: By): Promise<Row[]> {
    const messages = await Promise.all(records.map((record) => recordStatement(record, as)));
    const batch = await signBatch(messages, as.writer, secrets[by].mlDsaSecretKey);
    return Promise.all(
        records.map(async (signed, at) => {
            const { count, index, path } = batch.places[at]!;
            const signature = await signStatement(messages[at]!, secrets[by].signingKey);
            return {
                signed,
                signer: as.writer.kind === 'account' ? as.writer.userId : null,
                signature: packRecordSignature(packed(as, signature)),
                half: {
                    count,
                    signature: encode(batch.signature),
                    index,
                    path: path.length ? encode(path) : '',
                },
            };
        }),
    );
}
const signed = async (record: SignedRecord, { writer, form = 'written', by = 'third' }: As = {}) =>
    (await together([record], { form, writer: writer ?? account(3) }, by))[0]!;
const at = (row: Row, place: number, value: number): Row => {
    const signature = Uint8Array.from(row.signature);
    signature[place] = value;
    return { ...row, signature };
};

const one = await signed(name(1));
const another = await signed(name(2));
const written = { form: 'written' as const, writer: account(3) };
const [left, middle, right] = await together([name(3), name(4), name(5)], written, 'third');
/* The same record as `one`, in version 1. */
const inVersionOne = async (by: By) => {
    const statement = { workspaceId, nodeId, kind: 'file' as const, metadataVersion: 1 };
    const { ordinary } = await metadataStatements(statement, new Uint8Array(80).fill(1));
    return signStatement(ordinary, secrets[by].signingKey);
};
const lockedAgain: SignedAs = {
    form: 'rekeyed',
    writer: account(3),
    origin: {
        writer: account(2),
        envelope: new Uint8Array(80).fill(7),
        signature: new Uint8Array(64).fill(8),
        keyEpoch: 2,
        keyEnvelope: new Uint8Array(72).fill(9),
        held: true,
    },
};
const keyChange = (await together([name(1)], lockedAgain, 'third'))[0]!;
const link: Writer = { kind: 'link', linkId: LINK, generation: 1 };

/*
 * `half` null: the server left it out. `by`: whom the reader knows, one of `people`; null for nobody. `contentRoot`:
 * what the row says a file's root is. `unasked`: the answer where nobody asked for its half or for anybody's keys, as in
 * a list; `unaskedWithKeys`, where that is another one, with the keys here. A row in version 1 has no half to ask for.
 */
type RowCase = Omit<Row, 'half'> & {
    name: string;
    half?: Served | null;
    by: keyof typeof people | null;
    seen?: true;
    contentRoot?: string;
    expected: string;
    unasked?: string;
    unaskedWithKeys?: string;
};
const known = { by: 'maya' as const };
/* A file in suite 4, whose signature covers what its bytes are. */
const [fileRoot, otherRoot] = [11, 12].map((fill) => encode(new Uint8Array(32).fill(fill)));
const whole4 = await signed(file(4, fileRoot));
const rows: RowCase[] = [
    { name: 'good by both halves', ...one, ...known, expected: 'verified', unasked: 'unasked' },
    {
        name: 'good of a file',
        ...(await signed(file(3))),
        ...known,
        expected: 'verified',
        unasked: 'unasked',
    },
    {
        name: 'good by a first-seen contact',
        ...one,
        ...known,
        seen: true,
        expected: 'seen',
        unasked: 'unasked',
    },
    {
        name: 'taken in from a link',
        ...(await signed(name(1), { form: 'saved' })),
        ...known,
        expected: 'saved-from-link',
        unasked: 'unasked',
    },
    {
        name: 'locked again without a word on its writer',
        ...(await signed(name(1), { form: 'resealed' })),
        ...known,
        expected: 'resealed',
        unasked: 'unasked',
    },
    {
        name: 'by keys replaced since',
        ...(await signed(name(1), { by: 'second', writer: account(2) })),
        ...known,
        expected: 'retired-key',
        unasked: 'unasked',
    },
    {
        name: 'good whichever case the server names people in',
        ...one,
        signer: MAYA.toUpperCase(),
        ...known,
        expected: 'verified',
        unasked: 'unasked',
    },
    { name: 'the first of three', ...left!, ...known, expected: 'verified', unasked: 'unasked' },
    { name: 'the second of three', ...middle!, ...known, expected: 'verified', unasked: 'unasked' },
    { name: 'the odd one of three', ...right!, ...known, expected: 'verified', unasked: 'unasked' },
    {
        name: 'without its half',
        ...one,
        half: null,
        ...known,
        expected: 'unchecked',
        unasked: 'unasked',
    },
    {
        name: 'with another’s half',
        ...one,
        half: another.half,
        ...known,
        expected: 'bad-signature',
        unasked: 'unasked',
    },
    {
        name: 'with another’s place in its own batch',
        ...left!,
        half: middle!.half,
        ...known,
        expected: 'bad-signature',
        unasked: 'unasked',
    },
    {
        name: 'with a half that was garbled on its way',
        ...one,
        half: { ...one.half, signature: '%' },
        ...known,
        expected: 'unchecked',
        unasked: 'unasked',
    },
    {
        name: 'with a path of another length than its place has',
        ...one,
        half: { ...one.half, path: encode(new Uint8Array(32).fill(1)) },
        ...known,
        expected: 'unchecked',
        unasked: 'unasked',
    },
    {
        name: 'with a place its batch doesn’t have',
        ...one,
        half: { ...one.half, index: 1 },
        ...known,
        expected: 'unchecked',
        unasked: 'unasked',
    },
    {
        name: 'with another’s signature',
        ...one,
        signature: another.signature,
        ...known,
        expected: 'bad-signature',
        unasked: 'bad-signature',
    },
    {
        name: 'with another’s signature and without a half',
        ...one,
        signature: another.signature,
        half: null,
        ...known,
        expected: 'bad-signature',
        unasked: 'bad-signature',
    },
    {
        name: 'the present keys in the name of the earlier ones',
        ...(await signed(name(1), { by: 'third', writer: account(2) })),
        ...known,
        expected: 'bad-signature',
        unasked: 'bad-signature',
    },
    {
        name: 'the earlier keys in the name of the present ones',
        ...(await signed(name(1), { by: 'second', writer: account(3) })),
        ...known,
        expected: 'bad-signature',
        unasked: 'bad-signature',
    },
    {
        name: 'by a version the reader hasn’t heard of',
        ...(await signed(name(1), { by: 'fourth', writer: account(4) })),
        ...known,
        expected: 'unchecked',
        unasked: 'unasked',
        unaskedWithKeys: 'unchecked',
    },
    {
        name: 'by a contact whose pair isn’t here',
        ...one,
        by: 'nothingServed',
        expected: 'unchecked',
        unasked: 'unasked',
    },
    {
        name: 'by a contact whose pin doesn’t say its version',
        ...one,
        by: 'unversioned',
        expected: 'unchecked',
        unasked: 'unasked',
        unaskedWithKeys: 'unchecked',
    },
    {
        name: 'by nobody the reader knows',
        ...one,
        by: null,
        expected: 'unknown-signer',
        unasked: 'unknown-signer',
    },
    {
        name: 'whose signer is gone',
        ...one,
        signer: null,
        ...known,
        expected: 'unknown-signer',
        unasked: 'unknown-signer',
    },
    {
        name: 'by a link, whoever the row names',
        ...(await signed(name(1), { writer: link })),
        signer: MAYA,
        ...known,
        expected: 'unknown-signer',
        unasked: 'unknown-signer',
    },
    {
        name: 'of a later version',
        ...at(one, 0, 3),
        ...known,
        expected: 'newer-app',
        unasked: 'newer-app',
    },
    {
        name: 'in a later form',
        ...at(one, 1, 9),
        ...known,
        expected: 'newer-app',
        unasked: 'newer-app',
    },
    {
        name: 'by a later kind of writer',
        ...at(one, 2, 9),
        ...known,
        expected: 'newer-app',
        unasked: 'newer-app',
    },
    {
        name: 'of a later version by nobody known',
        ...at(one, 0, 3),
        by: null,
        expected: 'newer-app',
        unasked: 'newer-app',
    },
    {
        name: 'a file in suite 4',
        ...whole4,
        contentRoot: fileRoot,
        ...known,
        expected: 'verified',
        unasked: 'unasked',
    },
    {
        name: 'a file in suite 4 with another root on its row',
        ...whole4,
        contentRoot: otherRoot,
        ...known,
        expected: 'bad-signature',
        unasked: 'bad-signature',
    },
    {
        name: 'a file in suite 4 with something on its row that is no root',
        ...whole4,
        contentRoot: 'AAAA',
        ...known,
        expected: 'bad-signature',
        unasked: 'bad-signature',
    },
    {
        name: 'a file in suite 4 with an empty text for its root',
        ...whole4,
        contentRoot: '',
        ...known,
        expected: 'bad-signature',
        unasked: 'bad-signature',
    },
    {
        name: 'a file in suite 4 whose row brings no root',
        ...whole4,
        ...known,
        expected: 'newer-app',
        unasked: 'newer-app',
    },
    {
        name: 'a file in a later suite, whatever its row brings',
        ...one,
        signed: file(5),
        contentRoot: fileRoot,
        ...known,
        expected: 'newer-app',
        unasked: 'newer-app',
    },
    {
        name: 'a file from before suite 4, whatever its row brings',
        ...(await signed(file(3))),
        contentRoot: fileRoot,
        ...known,
        expected: 'verified',
        unasked: 'unasked',
    },
    {
        name: 'cut short',
        ...one,
        signature: one.signature.slice(0, 70),
        ...known,
        expected: 'bad-signature',
        unasked: 'bad-signature',
    },
    {
        name: 'cut short, by nobody known',
        ...one,
        signature: one.signature.slice(0, 70),
        by: null,
        expected: 'unknown-signer',
        unasked: 'unknown-signer',
    },
    {
        name: 'of a key change, which doesn’t say who wrote it',
        ...keyChange,
        ...known,
        expected: 'unchecked',
        unasked: 'unchecked',
    },
    {
        name: 'of a key change, by a contact whose pin doesn’t say its version',
        ...keyChange,
        by: 'unversioned',
        expected: 'unchecked',
        unasked: 'unchecked',
    },
    {
        name: 'in version 1 by the key an upgrade kept',
        signed: name(1),
        signer: MAYA,
        signature: await inVersionOne('second'),
        ...known,
        expected: 'retired-key',
    },
    {
        name: 'in version 1 by a key that never signed it',
        signed: name(1),
        signer: MAYA,
        signature: await inVersionOne('third'),
        ...known,
        expected: 'bad-signature',
    },
    {
        name: 'in version 1 by a key whose past the reader can’t tell',
        signed: name(1),
        signer: MAYA,
        signature: await inVersionOne('third'),
        by: 'unbrought',
        expected: 'verified',
    },
    {
        name: 'in version 1 by a key the pin says never signed it',
        signed: name(1),
        signer: MAYA,
        signature: await inVersionOne('third'),
        by: 'noted',
        expected: 'bad-signature',
    },
    {
        name: 'in version 1 by a replaced key that never signed it, with a pin that can’t say which are present',
        signed: name(1),
        signer: OSKAR,
        signature: await inVersionOne('oskar'),
        by: 'oskarUnversioned',
        expected: 'bad-signature',
    },
];

/*
 * One answer about the halves of these rows, a batch each: the last of them has these fields garbled, and null takes
 * one out. `here`: whose half is there all the same.
 */
const two = ['good by both halves', 'good of a file'];
const answers = [
    { name: 'nothing garbled', garbled: {}, here: two },
    {
        name: 'a batch without its signature',
        garbled: { batches: { signature: null } },
        here: two.slice(0, 1),
    },
    {
        name: 'a batch with a signature cut short',
        garbled: { batches: { signature: 'AAAA' } },
        here: two.slice(0, 1),
    },
    {
        name: 'a batch of less than nothing',
        garbled: { batches: { count: -1 } },
        here: two.slice(0, 1),
    },
    {
        name: 'a batch of half a record',
        garbled: { batches: { count: 1.5 } },
        here: two.slice(0, 1),
    },
    {
        name: 'a record at a place below none',
        garbled: { records: { index: -1 } },
        here: two.slice(0, 1),
    },
    {
        name: 'a record of a batch that isn’t there',
        garbled: { records: { batch: 7 } },
        here: two.slice(0, 1),
    },
    {
        name: 'a record without its path',
        garbled: { records: { path: null } },
        here: two.slice(0, 1),
    },
    { name: 'a record without its id', garbled: { records: { id: null } }, here: two.slice(0, 1) },
].map(({ name: said, garbled, here }) => ({ name: said, rows: two, garbled, here }));

/* ------------------------------------------------------------------------- */

/* A lattice signature is long: each is written once, and named by its place. */
const latticeSignatures: string[] = [];
const long = (signature: string) => {
    const found = latticeSignatures.indexOf(signature);
    return found < 0 ? latticeSignatures.push(signature) - 1 : found;
};
const idOf = (signature: Uint8Array) =>
    createHash('sha256').update(edHalf(signature)).digest('base64url');
const row = ({ name: said, signed: record, signature, half, ...rest }: RowCase) => ({
    name: said,
    record: {
        record: record.record,
        statement: record.statement,
        envelope: encode(record.envelope),
    },
    signature: encode(signature),
    id: signature.length > 64 ? idOf(signature) : null,
    half: half ? { ...half, signature: long(half.signature) } : null,
    ...rest,
});

const publicKeys = Object.fromEntries(
    Object.entries(identities).map(([key, { keyVersion, signingPublicKey, mlDsaPublicKey }]) => [
        key,
        { keyVersion, signingPublicKey, mlDsaPublicKey },
    ]),
);
const out = {
    description:
        'Who wrote a row signed in version 2 (docs/identity-v3-design.md 4), for both twins. Written by packages/crypto/scripts/version-two-cases.ts; every expected answer is stated there by hand.',
    maya: MAYA,
    identities: { ...publicKeys, forked: { mlDsaPublicKey: encode(lattice.publicKey) } },
    links,
    people: Object.fromEntries(
        Object.entries(people as Record<string, Person>).map(([key, person]) => [
            key,
            { userId: MAYA, never: [], ...person },
        ]),
    ),
    latticeSignatures,
    rows: rows.map(row),
    answers,
};
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/version-two-cases.json', import.meta.url),
    `${JSON.stringify(out, null, 4)}\n`,
);
