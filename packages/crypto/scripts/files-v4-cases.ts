import { writeFile } from 'node:fs/promises';
import sodium from 'libsodium-wrappers';
import { chunkHash, contentRoot } from '../src/drive/content-root';
import {
    encryptSignedChunk,
    sealSignedVersion,
    signedContentLength,
    signedVersionContext,
} from '../src/drive/content-v4';
import {
    contentKeyContext,
    metadataContext,
    originOpeningKey,
    rekeyEnvelope,
    sealMetadata,
    sealVersion,
    wrapOriginKey,
} from '../src/drive/drive';
import { packRecordSignature, type RecordSignature } from '../src/drive/record-signature';
import {
    recordStatement,
    type KeptOrigin,
    type SignedAs,
    type SignedRecord,
} from '../src/drive/signed-records';
import { encode } from '../src/primitives/keys';
import { mlDsa87Keypair, mlDsa87Sign } from '../src/primitives/pq-v3';
import {
    batchStatement,
    signBatch,
    type BatchProof,
    type Writer,
} from '../src/primitives/signature-batch';
import {
    metadataRekeyedStatement,
    metadataStatements,
    signStatement,
    versionRekeyedStatement,
    versionResealedStatement,
    versionSavedStatement,
    versionStatement,
} from '../src/primitives/signatures';
import { IDENTITY_V3_SIGNATURE_CONTEXT } from '../src/primitives/signatures-v3';

/*
 * What a reader makes of records signed in version 2, and of a stored chunk, for both twins:
 * `src/drive/files-v4-cases.test.ts` and `crates/hushos-core/tests/files_v4_cases.rs` read the same file
 * (docs/identity-v3-design.md 4 and 5). Every expected answer is stated here by hand and never taken from the
 * code under test. An answer that differs would blame a writer on one device and clear them on another.
 * `bun run fixtures:files-v4` at the root writes it; seals use fresh randomness, so a run changes the whole file.
 */

await sodium.ready;
const id = (digit: number) => [8, 4, 4, 4, 12].map((length) => `${digit}`.repeat(length)).join('-');
const uuid = (digit: number) =>
    `${id(digit).slice(0, 14)}4${id(digit).slice(15, 19)}8${id(digit).slice(20)}`;
const [workspaceId, nodeId, versionId, objectId] = [uuid(1), uuid(2), uuid(3), uuid(4)];
const bytes = (length: number, fill: number) => new Uint8Array(length).fill(fill);

const pair = (writer: Writer, seed: number) => {
    const ed25519 = sodium.crypto_sign_seed_keypair(bytes(32, seed));
    const mlDsa = mlDsa87Keypair(bytes(32, seed));
    return {
        writer,
        signingPublicKey: ed25519.publicKey,
        signingKey: ed25519.privateKey,
        mlDsaPublicKey: mlDsa.publicKey,
        mlDsaSecretKey: mlDsa.secretKey,
    };
};
const keys = {
    sam: pair({ kind: 'account', userId: uuid(5), keyVersion: 3 }, 1),
    samBefore: pair({ kind: 'account', userId: uuid(5), keyVersion: 2 }, 2),
    maya: pair({ kind: 'account', userId: uuid(6), keyVersion: 1 }, 3),
    mayaBefore: pair({ kind: 'account', userId: uuid(6), keyVersion: 7 }, 4),
    /* The very keys Sam has. */
    link: pair({ kind: 'link', linkId: uuid(5), generation: 3 }, 1),
};
type Name = keyof typeof keys;
/* Whose keys a reader goes by: the present pair, and the replaced ones. */
type Trust = { current: Name; retired: Name[]; seen: boolean; onlyVersion2: Name[] } | null;
const sam: Trust = { current: 'sam', retired: ['samBefore'], seen: false, onlyVersion2: [] };
const maya: Trust = { current: 'maya', retired: ['mayaBefore'], seen: false, onlyVersion2: [] };
const link: Trust = { current: 'link', retired: [], seen: false, onlyVersion2: [] };
const seen = (trust: Trust): Trust => trust && { ...trust, seen: true };
/* The same, who knows that these of the writer's keys never signed version 1. */
const noted = (trust: Trust, ...onlyVersion2: Name[]): Trust => trust && { ...trust, onlyVersion2 };

type Halves = { signature: Uint8Array; proof: BatchProof };
async function sign(signed: SignedRecord, as: SignedAs, by: Name): Promise<Halves> {
    const message = await recordStatement(signed, as);
    const batch = await signBatch([message], as.writer, keys[by].mlDsaSecretKey);
    return {
        signature: await signStatement(message, keys[by].signingKey),
        proof: { ...batch.places[0]!, signature: batch.signature },
    };
}

/* Everything binary as base64url, the rest as it is. A lattice signature is long: each is written once, and named by its place. */
const LATTICE_SIGNATURE_BYTES = 4627;
const latticeSignatures: string[] = [];
const json = (value: unknown): unknown => {
    if (value instanceof Uint8Array && value.length === LATTICE_SIGNATURE_BYTES) {
        const at = latticeSignatures.indexOf(encode(value));
        return at < 0 ? latticeSignatures.push(encode(value)) - 1 : at;
    }
    if (value instanceof Uint8Array) return encode(value);
    if (Array.isArray(value)) return value.map(json);
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([key, of]) => [key, json(of)]));
    return value;
};

/* ------------------------------------------------------------------------- */
/* Records                                                                    */
/* ------------------------------------------------------------------------- */

const name: SignedRecord = {
    record: 'metadata',
    statement: { workspaceId, nodeId, kind: 'file', metadataVersion: 4 },
    envelope: bytes(100, 1),
};
const root = encode(bytes(32, 7));
const version: SignedRecord = {
    record: 'version',
    statement: { workspaceId, nodeId, versionId, objectId, contentSuite: 4 },
    envelope: bytes(120, 1),
    bytes: { root },
};
/* A file by an app newer than this one. */
const later: SignedRecord = { ...version, statement: { ...version.statement, contentSuite: 5 } };
const written = (by: Name): SignedAs => ({ form: 'written', writer: keys[by].writer });
const kept: KeptOrigin = {
    writer: keys.sam.writer,
    envelope: bytes(100, 2),
    signature: bytes(64, 3),
    keyEpoch: 7,
    keyEnvelope: bytes(72, 4),
    held: true,
};
const lockedBy = (by: Name): SignedAs => ({
    form: 'rekeyed',
    writer: keys[by].writer,
    origin: kept,
});

const records: unknown[] = [];
/* `listed` is the answer to the Ed25519 half alone, `whole` the one to both. */
function record(
    title: string,
    signed: SignedRecord,
    as: SignedAs,
    halves: { signature: Uint8Array | null; proof: BatchProof | null },
    trusted: Trust,
    listed: string,
    whole: string,
) {
    records.push({ name: title, signed, as, ...halves, trusted, listed, whole });
}
const good = await sign(name, written('sam'), 'sam');
const other = await sign(version, written('sam'), 'sam');
const before = await sign(name, written('samBefore'), 'samBefore');
record('both halves good', name, written('sam'), good, sam, 'verified', 'verified');
record('a file, both halves good', version, written('sam'), other, sam, 'verified', 'verified');
record('under keys nobody compared', name, written('sam'), good, seen(sam), 'seen', 'seen');
record(
    'under a pair since replaced',
    name,
    written('samBefore'),
    before,
    sam,
    'retired-key',
    'retired-key',
);
for (const [form, verdict] of [
    ['saved', 'saved-from-link'],
    ['resealed', 'resealed'],
] as const) {
    const as: SignedAs = { form, writer: keys.sam.writer };
    record(`signed as ${form}`, name, as, await sign(name, as, 'sam'), sam, verdict, verdict);
}
record(
    'nothing signed',
    name,
    written('sam'),
    { signature: null, proof: null },
    sam,
    'unsigned',
    'unsigned',
);
record(
    'only the lattice half',
    name,
    written('sam'),
    { ...good, signature: null },
    sam,
    'unsigned',
    'unsigned',
);
record(
    'the lattice half held back',
    name,
    written('sam'),
    { ...good, proof: null },
    sam,
    'verified',
    'unchecked',
);
record(
    'the lattice half of another record',
    name,
    written('sam'),
    { ...good, proof: other.proof },
    sam,
    'verified',
    'bad-signature',
);
record(
    'the Ed25519 half of another record, the lattice half good',
    name,
    written('sam'),
    { ...good, signature: other.signature },
    sam,
    'bad-signature',
    'bad-signature',
);
/* Sam's version 2, signed with the keys of his version 3: neither half is tried under another version than the one it names. */
const mixed = await sign(name, written('samBefore'), 'sam');
record(
    'one version of Sam’s keys, signed with another',
    name,
    written('samBefore'),
    mixed,
    sam,
    'bad-signature',
    'bad-signature',
);
record(
    'the lattice half by another version of Sam’s keys',
    name,
    written('samBefore'),
    { ...before, proof: mixed.proof },
    sam,
    'retired-key',
    'bad-signature',
);
record(
    'another envelope',
    { ...name, envelope: bytes(100, 9) },
    written('sam'),
    good,
    sam,
    'bad-signature',
    'bad-signature',
);
record(
    'by somebody the reader doesn’t know',
    name,
    written('maya'),
    await sign(name, written('maya'), 'maya'),
    sam,
    'unknown-signer',
    'unknown-signer',
);
record(
    'nobody’s keys at hand',
    name,
    written('sam'),
    good,
    null,
    'unknown-signer',
    'unknown-signer',
);
record(
    'under a version of Sam’s keys the reader doesn’t have',
    name,
    { form: 'written', writer: { kind: 'account', userId: uuid(5), keyVersion: 9 } },
    good,
    sam,
    'unknown-signer',
    'unknown-signer',
);
record(
    'by a link with Sam’s keys',
    name,
    written('link'),
    await sign(name, written('link'), 'link'),
    link,
    'by-link',
    'by-link',
);
const byLink = await sign(name, written('link'), 'link');
record(
    'a file, by a link',
    version,
    written('link'),
    await sign(version, written('link'), 'link'),
    link,
    'by-link',
    'by-link',
);
record(
    'by a link, the lattice half held back',
    name,
    written('link'),
    { ...byLink, proof: null },
    link,
    'by-link',
    'unchecked',
);
record(
    'by a link whose generation no longer counts',
    name,
    written('link'),
    byLink,
    null,
    'unknown-signer',
    'unknown-signer',
);
record(
    'by another generation of the link',
    name,
    { form: 'written', writer: { kind: 'link', linkId: uuid(5), generation: 4 } },
    byLink,
    link,
    'unknown-signer',
    'unknown-signer',
);
record(
    'by a link, said to be Sam',
    name,
    written('sam'),
    await sign(name, written('link'), 'link'),
    sam,
    'bad-signature',
    'bad-signature',
);
/* A writer who can't be named is nobody, not somebody whose signature is wrong. */
for (const [title, writer] of [
    ['a writer with key version 0', { kind: 'account', userId: uuid(5), keyVersion: 0 }],
    ['a writer without an id', { kind: 'account', userId: '', keyVersion: 3 }],
    ['a link of generation 0', { kind: 'link', linkId: uuid(5), generation: 0 }],
] as [string, Writer][])
    record(title, name, { form: 'written', writer }, good, sam, 'unknown-signer', 'unknown-signer');
/* Locked again: its signer vouches for that, and is never shown as who wrote it. */
const locked = await sign(name, lockedBy('maya'), 'maya');
record('locked again', name, lockedBy('maya'), locked, maya, 'rekeyed', 'rekeyed');
record(
    'locked again, under keys nobody compared',
    name,
    lockedBy('maya'),
    locked,
    seen(maya),
    'rekeyed',
    'rekeyed',
);
record(
    'locked again, under a pair since replaced',
    name,
    lockedBy('mayaBefore'),
    await sign(name, lockedBy('mayaBefore'), 'mayaBefore'),
    maya,
    'rekeyed',
    'rekeyed',
);
record(
    'locked again, the lattice half held back',
    name,
    lockedBy('maya'),
    { ...locked, proof: null },
    maya,
    'rekeyed',
    'unchecked',
);
record(
    'locked again, with a signature over something else',
    name,
    lockedBy('maya'),
    good,
    maya,
    'bad-signature',
    'bad-signature',
);
record(
    'locked again by somebody the reader doesn’t know',
    name,
    lockedBy('maya'),
    locked,
    sam,
    'unknown-signer',
    'unknown-signer',
);
/* A newer app's file: whatever is served with it, nobody is blamed. */
record('a suite this app doesn’t know', later, written('sam'), good, sam, 'newer-app', 'newer-app');
record(
    'a suite this app doesn’t know, nothing signed',
    later,
    written('sam'),
    { signature: null, proof: null },
    sam,
    'newer-app',
    'newer-app',
);
record(
    'a suite this app doesn’t know, by nobody the reader knows',
    later,
    written('maya'),
    good,
    sam,
    'newer-app',
    'newer-app',
);
record(
    'a suite this app doesn’t know, locked again',
    later,
    lockedBy('maya'),
    locked,
    maya,
    'newer-app',
    'newer-app',
);
record(
    'a file in suite 4 that names no bytes',
    { ...version, bytes: 'unread' },
    written('sam'),
    other,
    sam,
    'bad-signature',
    'bad-signature',
);

/*
 * What no app signs, by somebody who has the keys: put together here by hand, because the code under test
 * refuses to. Each would hold if a reader left out its one check.
 */
const sha256 = async (...parts: Uint8Array[]) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', Buffer.concat(parts)));
const text = (message: Uint8Array) => new TextDecoder().decode(message);
const leaf = async (index: number, message: Uint8Array) =>
    sha256(Uint8Array.of(0, index >> 8, index & 0xff), await sha256(message));
async function inBatchOf(count: number, index: number, path: Uint8Array) {
    const at = await leaf(index, await recordStatement(name, written('sam')));
    const signed = JSON.parse(text(batchStatement(keys.sam.writer, 1, at))) as unknown[];
    signed[3] = count;
    signed[4] = encode(path.length ? await sha256(Uint8Array.of(1), path, at) : at);
    const message = new TextEncoder().encode(JSON.stringify(signed));
    const signature = mlDsa87Sign(message, keys.sam.mlDsaSecretKey, IDENTITY_V3_SIGNATURE_CONTEXT);
    return { ...good, proof: { signature, count, index, path } };
}
for (const [title, halves] of [
    ['the last record in a batch of 257', await inBatchOf(257, 256, bytes(32, 5))],
    ['a second record in a batch of one', await inBatchOf(1, 1, bytes(0, 0))],
] as const)
    record(title, name, written('sam'), halves, sam, 'verified', 'bad-signature');
/* A link's own signature on what only a person's device says: that it took something in, or locked it again. */
async function byLinkAs(as: SignedAs, signed = name): Promise<Halves> {
    const message = new TextEncoder().encode(
        text(await recordStatement(signed, as)).replace('["account"', '["link"'),
    );
    const batch = await signBatch([message], keys.link.writer, keys.link.mlDsaSecretKey);
    return {
        signature: await signStatement(message, keys.link.signingKey),
        proof: { ...batch.places[0]!, signature: batch.signature },
    };
}
for (const as of [
    { form: 'saved', writer: keys.sam.writer },
    { form: 'resealed', writer: keys.sam.writer },
    lockedBy('sam'),
] as SignedAs[])
    record(
        `by a link, signed as ${as.form}`,
        name,
        { ...as, writer: keys.link.writer },
        await byLinkAs(as),
        link,
        'bad-signature',
        'bad-signature',
    );
/* Nor on a file whose bytes nothing covers: a person's older ones are that, and a link has none. */
const inSuite3 = {
    ...version,
    statement: { ...version.statement, contentSuite: 3 },
    bytes: 'unread',
} as SignedRecord;
record(
    'a file in suite 3, both halves good',
    inSuite3,
    written('sam'),
    await sign(inSuite3, written('sam'), 'sam'),
    sam,
    'verified',
    'verified',
);
record(
    'a file in suite 3, by a link',
    inSuite3,
    written('link'),
    await byLinkAs(written('sam'), inSuite3),
    link,
    'bad-signature',
    'bad-signature',
);
/* The link's lattice half in the context people sign in: neither may ever stand for the other. */
const linkMessage = await recordStatement(name, written('link'));
record(
    'by a link, the lattice half signed as a person signs',
    name,
    written('link'),
    {
        ...byLink,
        proof: {
            signature: mlDsa87Sign(
                batchStatement(keys.link.writer, 1, await leaf(0, linkMessage)),
                keys.link.mlDsaSecretKey,
                IDENTITY_V3_SIGNATURE_CONTEXT,
            ),
            count: 1,
            index: 0,
            path: bytes(0, 0),
        },
    },
    link,
    'by-link',
    'bad-signature',
);
const short: KeptOrigin = { ...kept, signature: bytes(63, 3) };
const [whole64, whole63] = await Promise.all([kept, short].map((of) => sha256(of.signature)));
const lockedCut = new TextEncoder().encode(
    text(await recordStatement(name, lockedBy('maya'))).replace(encode(whole64!), encode(whole63!)),
);
const cutBatch = await signBatch([lockedCut], keys.maya.writer, keys.maya.mlDsaSecretKey);
record(
    'locked again, with a first signature a byte short',
    name,
    { form: 'rekeyed', writer: keys.maya.writer, origin: short },
    {
        signature: await signStatement(lockedCut, keys.maya.signingKey),
        proof: { ...cutBatch.places[0]!, signature: cutBatch.signature },
    },
    maya,
    'bad-signature',
    'bad-signature',
);

/* ------------------------------------------------------------------------- */
/* Records a key change locked again                                          */
/* ------------------------------------------------------------------------- */

const oldKey = bytes(32, 11);
const nodeKey = bytes(32, 12);
const place = { workspaceId, nodeId, versionId, objectId };
const called = (of: string) => ({ name: of, mime: null, size: 5, modified: null });
const file = (key: number) => ({
    contentKey: bytes(32, key),
    plaintextSize: 5,
    thumbnailBytes: 0,
    thumbnailHash: null,
});
const older = (key: number) => ({
    contentKey: bytes(32, key),
    plaintextSize: 5,
    thumbnailBytes: 0,
});
const nameAt = { workspaceId, nodeId, metadataVersion: 4 };
const kinds = {
    name: {
        base: name,
        aad: metadataContext(nameAt),
        wrote: await sealMetadata(called('Plan.pdf'), oldKey, nameAt),
        else: await sealMetadata(called('Else.pdf'), nodeKey, nameAt),
        at: { kind: 'metadata', metadataVersion: 4 } as const,
    },
    file: {
        base: version,
        aad: signedVersionContext(place),
        wrote: await sealSignedVersion(file(13), oldKey, place),
        else: await sealSignedVersion(file(14), nodeKey, place),
        at: { kind: 'version', versionId } as const,
    },
    'file in suite 3': {
        base: inSuite3,
        aad: contentKeyContext({ ...place, suite: 3 }),
        wrote: await sealVersion(older(13), oldKey, { ...place, suite: 3 }),
        else: await sealVersion(older(14), nodeKey, { ...place, suite: 3 }),
        at: { kind: 'version', versionId } as const,
    },
};

type Changes = {
    writer?: Writer;
    /* Who signed the kept record, and in which form; `form` is what the server says of it. */
    by?: Name;
    form?: 'written' | 'resealed' | null;
    versionOne?: 'ordinary' | 'saved' | 'resealed';
    garbled?: boolean;
    else?: boolean;
    rekeyer?: Name;
    /* What the change says it saw: whether the kept signature was good then. */
    held?: boolean;
};
/* A row as a key change by Maya leaves it, Sam's record beside it. */
async function row(of: keyof typeof kinds, changes: Changes = {}) {
    const { base, aad, wrote, at, ...kind } = kinds[of];
    const by = changes.by ?? 'sam';
    const writer = changes.writer ?? keys[by].writer;
    const form = changes.versionOne ? null : (changes.form ?? 'written');
    const own: SignedRecord = { ...base, envelope: wrote };
    let signature: Uint8Array;
    let proof: BatchProof | null = null;
    if (changes.versionOne) {
        // One by one: together they are refused for a file in suite 4, which is what such a row is there to show.
        const versionForms = {
            ordinary: versionStatement,
            saved: versionSavedStatement,
            resealed: versionResealedStatement,
        };
        const message =
            own.record === 'version'
                ? await versionForms[changes.versionOne](own.statement, own.envelope)
                : (await metadataStatements(own.statement, own.envelope))[changes.versionOne];
        signature = await signStatement(message, keys[by].signingKey);
    } else {
        const refused = by === 'link' && own.record === 'version' && own.bytes === 'unread';
        ({ signature, proof } = refused
            ? await byLinkAs(written('sam'), own)
            : await sign(own, { form: form!, writer: keys[by].writer }, by));
    }
    const context = { workspaceId, nodeId, keyEpoch: 7, record: at, originEnvelope: wrote };
    const origin: KeptOrigin = {
        writer,
        envelope: wrote,
        signature,
        keyEpoch: 7,
        keyEnvelope: changes.garbled
            ? bytes(72, 0)
            : await wrapOriginKey(originOpeningKey(wrote, oldKey), nodeKey, context),
        held: changes.held ?? true,
    };
    const signed: SignedRecord = {
        ...base,
        envelope: changes.else ? kind.else : await rekeyEnvelope(wrote, oldKey, nodeKey, aad),
    };
    const rekeyer = changes.rekeyer ?? 'maya';
    const as: SignedAs = { form: 'rekeyed', writer: keys[rekeyer].writer, origin };
    // A change that names nobody can't be signed: its signature is over something else.
    const halves = await sign(signed, as, rekeyer).catch(() => good);
    return {
        signed,
        writer: as.writer,
        signature: halves.signature as Uint8Array | null,
        origin,
        form,
        proofs: { rekeyer: halves.proof, origin: proof } as
            | { rekeyer: BatchProof | null; origin: BatchProof | null }
            | 'not asked',
    };
}

const keptRows: unknown[] = [];
type Row = Awaited<ReturnType<typeof row>>;
const both: { rekeyer: Trust; origin: Trust } | null = { rekeyer: maya, origin: sam };
function keptRow(
    title: string,
    served: Row,
    expected: [origin: string, rekeyer: string, bound: boolean | null],
    reader: { nodeKey?: Uint8Array | null; trust?: typeof both } = {},
) {
    const [origin, rekeyer, bound] = expected;
    keptRows.push({
        name: title,
        row: served,
        nodeKey: reader.nodeKey === undefined ? nodeKey : reader.nodeKey,
        trust: reader.trust === undefined ? both : reader.trust,
        expected: { origin, rekeyer, bound },
    });
}
for (const of of ['name', 'file'] as const) {
    const whole = await row(of);
    const proofs = whole.proofs as Exclude<Row['proofs'], string>;
    const garbled = await row(of, { garbled: true });
    keptRow(`a ${of}, everything good`, whole, ['verified', 'verified', true]);
    keptRow(`a ${of}, listed`, { ...whole, proofs: 'not asked' }, ['verified', 'verified', true]);
    keptRow(
        `a ${of}, Sam’s lattice half held back`,
        { ...whole, proofs: { ...proofs, origin: null } },
        ['unchecked', 'verified', true],
    );
    keptRow(
        `a ${of}, Maya’s lattice half held back`,
        { ...whole, proofs: { ...proofs, rekeyer: null } },
        ['verified', 'unchecked', true],
    );
    keptRow(
        `a ${of}, the two lattice halves exchanged`,
        { ...whole, proofs: { rekeyer: proofs.origin, origin: proofs.rekeyer } },
        ['bad-signature', 'bad-signature', true],
    );
    keptRow(`a ${of}, the change not signed`, { ...whole, signature: null }, [
        'verified',
        'unsigned',
        true,
    ]);
    keptRow(`a ${of} that holds something else now`, await row(of, { else: true }), [
        'bad-signature',
        'verified',
        false,
    ]);
    keptRow(`a ${of} whose kept key doesn’t open, as Maya signed`, garbled, [
        'bad-signature',
        'verified',
        false,
    ]);
    keptRow(
        `a ${of} whose kept key doesn’t open, by nobody the reader knows`,
        garbled,
        ['unchecked', 'unknown-signer', null],
        { trust: { rekeyer: null, origin: sam } },
    );
    keptRow(
        `a ${of} whose kept key doesn’t open, Maya’s lattice half held back`,
        { ...garbled, proofs: { ...proofs, rekeyer: null } },
        ['unchecked', 'unchecked', null],
    );
    keptRow(
        `a ${of} whose kept key doesn’t open, by a pair Maya has replaced`,
        await row(of, { garbled: true, rekeyer: 'mayaBefore' }),
        ['unchecked', 'retired-key', null],
    );
    keptRow(`a ${of}, no key to it`, whole, ['unchecked', 'unchecked', null], { nodeKey: null });
    keptRow(`a ${of}, the key from before the change`, whole, ['unchecked', 'verified', null], {
        nodeKey: oldKey,
    });
    keptRow(`a ${of}, nobody’s keys loaded`, whole, ['unchecked', 'unchecked', null], {
        trust: null,
    });
    keptRow(`a ${of} by keys Sam has replaced`, await row(of, { by: 'samBefore' }), [
        'retired-key',
        'verified',
        true,
    ]);
    keptRow(`a ${of} by keys nobody compared`, whole, ['seen', 'verified', true], {
        trust: { rekeyer: maya, origin: seen(sam) },
    });
    keptRow(
        `a ${of} by somebody the reader doesn’t know`,
        whole,
        ['unknown-signer', 'verified', true],
        { trust: { rekeyer: maya, origin: maya } },
    );
    keptRow(
        `a ${of} the change says a link wrote`,
        await row(of, { writer: keys.link.writer }),
        ['bad-signature', 'verified', true],
        { trust: { rekeyer: maya, origin: link } },
    );
    /* A link's own record: whether it still counted is known to whoever changed the key, and to nobody after. */
    const linked = await row(of, { by: 'link' });
    const linkHalves = linked.proofs as Exclude<Row['proofs'], string>;
    const asLink = { trust: { rekeyer: maya, origin: link } };
    keptRow(`a ${of} a link wrote`, linked, ['by-link', 'verified', true], asLink);
    keptRow(
        `a ${of} a link wrote, listed`,
        { ...linked, proofs: 'not asked' },
        ['by-link', 'verified', true],
        asLink,
    );
    keptRow(
        `a ${of} a link wrote, the change by keys nobody compared`,
        linked,
        ['by-link', 'seen', true],
        { trust: { rekeyer: seen(maya), origin: link } },
    );
    keptRow(
        `a ${of} a link wrote, its lattice half held back`,
        { ...linked, proofs: { ...linkHalves, origin: null } },
        ['unchecked', 'verified', true],
        asLink,
    );
    keptRow(
        `a ${of} a link wrote, which the change says didn’t hold`,
        await row(of, { by: 'link', held: false }),
        ['unchecked', 'verified', true],
        asLink,
    );
    keptRow(
        `a ${of} a link wrote, the change by nobody the reader knows`,
        linked,
        ['unchecked', 'unknown-signer', true],
        { trust: { rekeyer: null, origin: link } },
    );
    keptRow(
        `a ${of} a link wrote, the change not signed`,
        { ...linked, signature: null },
        ['unchecked', 'unsigned', true],
        asLink,
    );
    keptRow(
        `a ${of} a link wrote, Maya’s lattice half held back`,
        { ...linked, proofs: { ...linkHalves, rekeyer: null } },
        ['unchecked', 'unchecked', true],
        asLink,
    );
    keptRow(
        `a ${of} a link wrote, the change by keys Maya has replaced`,
        await row(of, { by: 'link', rekeyer: 'mayaBefore' }),
        ['retired-key', 'retired-key', true],
        asLink,
    );
    keptRow(
        `a ${of} a link wrote, whose keys the reader doesn’t have`,
        linked,
        ['unknown-signer', 'verified', true],
        { trust: { rekeyer: maya, origin: null } },
    );
    keptRow(
        `a ${of} the change names nobody for`,
        await row(of, { writer: { kind: 'account', userId: uuid(5), keyVersion: 0 } }),
        ['unknown-signer', 'bad-signature', true],
    );
    keptRow(`a ${of} locked again before, too`, await row(of, { form: 'resealed' }), [
        'resealed',
        'verified',
        true,
    ]);
    keptRow(`a ${of} said to be signed in version 1`, { ...whole, form: null }, [
        'bad-signature',
        'verified',
        true,
    ]);
}
keptRow(
    'a file in suite 3 a link wrote, whose signature covers no bytes',
    await row('file in suite 3', { by: 'link' }),
    ['bad-signature', 'verified', true],
    { trust: { rekeyer: maya, origin: link } },
);
/* Version 1 on the kept record has no lattice half to hold back. */
for (const of of ['name', 'file in suite 3'] as const) {
    const signedOnce = await row(of, { versionOne: 'ordinary' });
    keptRow(`a ${of}, signed in version 1`, signedOnce, ['verified', 'verified', true]);
    keptRow(
        `a ${of}, signed in version 1 by keys nobody compared`,
        signedOnce,
        ['seen', 'verified', true],
        { trust: { rekeyer: maya, origin: seen(sam) } },
    );
    keptRow(
        `a ${of}, signed in version 1 by somebody the reader doesn’t know`,
        signedOnce,
        ['unknown-signer', 'verified', true],
        { trust: { rekeyer: maya, origin: null } },
    );
    keptRow(
        `a ${of}, signed in version 1 and said to be in version 2`,
        { ...signedOnce, form: 'written' },
        ['bad-signature', 'verified', true],
    );
    keptRow(`a ${of}, saved from a link in version 1`, await row(of, { versionOne: 'saved' }), [
        'saved-from-link',
        'verified',
        true,
    ]);
    keptRow(`a ${of}, locked again in version 1`, await row(of, { versionOne: 'resealed' }), [
        'resealed',
        'verified',
        true,
    ]);
    keptRow(
        `a ${of}, signed in version 1 by keys Sam has replaced`,
        await row(of, { versionOne: 'ordinary', by: 'samBefore' }),
        ['retired-key', 'verified', true],
    );
    keptRow(
        `a ${of}, signed in version 1 by other keys than the change names`,
        await row(of, { versionOne: 'ordinary', by: 'samBefore', writer: keys.sam.writer }),
        ['bad-signature', 'verified', true],
    );
}
/* Nor does anything signed in version 1 count under a key that came after it. What is signed in version 2 does. */
for (const of of ['name', 'file in suite 3'] as const) {
    const now = await row(of, { versionOne: 'ordinary' });
    const before = await row(of, { versionOne: 'ordinary', by: 'samBefore' });
    const [good, wrong, old] = (['verified', 'bad-signature', 'retired-key'] as const).map(
        (origin): Parameters<typeof keptRow>[2] => [origin, 'verified', true],
    );
    for (const [title, served, key, expected] of [
        ['by a key that never did', now, 'sam', wrong],
        ['by a replaced key that never did', before, 'samBefore', wrong],
        ['by a key that did, before one that never did', before, 'sam', old],
        ['by a key that did, after one that never did', now, 'samBefore', good],
    ] as const)
        keptRow(`a ${of}, signed in version 1 ${title}`, served, expected!, {
            trust: { rekeyer: maya, origin: noted(sam, key) },
        });
    keptRow(
        `a ${of}, signed in version 2 by a key that never signed version 1`,
        await row(of),
        good!,
        {
            trust: { rekeyer: noted(maya, 'maya'), origin: noted(sam, 'sam') },
        },
    );
}
/* A link's keys came after version 1. */
keptRow(
    'a name a link signed in version 1',
    await row('name', { versionOne: 'ordinary', by: 'link' }),
    ['bad-signature', 'verified', true],
    { trust: { rekeyer: maya, origin: link } },
);
keptRow('a file in suite 4 signed in version 1', await row('file', { versionOne: 'ordinary' }), [
    'bad-signature',
    'verified',
    true,
]);
const cut = await row('name');
keptRow(
    'a name cut short',
    {
        ...cut,
        signed: { ...cut.signed, envelope: cut.signed.envelope.subarray(1) } as SignedRecord,
    },
    ['unchecked', 'bad-signature', null],
);
const laterRow = await row('file');
keptRow(
    'a file in a suite this app doesn’t know',
    { ...laterRow, signed: { ...laterRow.signed, statement: later.statement } as SignedRecord },
    ['newer-app', 'newer-app', null],
);

/* ------------------------------------------------------------------------- */
/* Records in version 2 that a member on version 2 keys locked again          */
/* ------------------------------------------------------------------------- */

type MixedChanges = Pick<Changes, 'by' | 'form' | 'garbled' | 'else' | 'rekeyer'> & {
    /* What the row's head says, where that isn't what was signed. */
    head?: Partial<RecordSignature>;
    /* Bytes of the stored signature made something else. */
    layout?: number;
    /* The change is over the 64 bytes alone. */
    without?: boolean;
    /* The row names nobody for the record: the account is gone. */
    gone?: boolean;
};
async function mixedRow(of: keyof typeof kinds, changes: MixedChanges = {}) {
    const by = changes.by ?? 'sam';
    const { signed, origin, proofs } = await row(of, {
        by,
        form: changes.form,
        garbled: changes.garbled,
        else: changes.else,
    });
    const { writer } = keys[by];
    const signature = packRecordSignature({
        form: changes.form ?? 'written',
        writer: writer.kind,
        version: writer.kind === 'link' ? writer.generation : writer.keyVersion,
        linkId: writer.kind === 'link' ? writer.linkId : null,
        originVersion: null,
        held: false,
        signature: origin.signature,
        ...changes.head,
    });
    if (changes.layout) signature[0] = changes.layout;
    const named = {
        envelope: origin.envelope,
        signerId: writer.kind === 'link' ? uuid(5) : writer.userId,
        signature: changes.without ? origin.signature : signature,
        keyEnvelope: origin.keyEnvelope,
    };
    const statement =
        signed.record === 'metadata'
            ? await metadataRekeyedStatement(
                  { ...signed.statement, keyEpoch: 7 },
                  signed.envelope,
                  named,
              )
            : await versionRekeyedStatement(
                  { ...signed.statement, keyEpoch: 7 },
                  signed.envelope,
                  named,
              );
    return {
        signed,
        keyEpoch: 7,
        signature: (await signStatement(
            statement,
            keys[changes.rekeyer ?? 'maya'].signingKey,
        )) as Uint8Array | null,
        origin: {
            ...named,
            signature,
            signerId: writer.kind === 'link' || changes.gone ? null : named.signerId,
        },
        proof: (proofs as Exclude<Row['proofs'], string>).origin as BatchProof | null | 'not asked',
    };
}
/* Maya's keys are a version 2 pair, of which only the Ed25519 half ever signed a record. */
const mixedRows: unknown[] = [];
type Mixed = Awaited<ReturnType<typeof mixedRow>>;
function mixedCase(
    title: string,
    served: Mixed,
    expected: [origin: string, rekeyer: string, bound: boolean | null],
    reader: { nodeKey?: Uint8Array | null; trust?: typeof both } = {},
) {
    const [origin, rekeyer, bound] = expected;
    mixedRows.push({
        name: title,
        row: served,
        nodeKey: reader.nodeKey === undefined ? nodeKey : reader.nodeKey,
        trust: reader.trust === undefined ? both : reader.trust,
        expected: { origin, rekeyer, bound },
    });
}
for (const of of ['name', 'file', 'file in suite 3'] as const) {
    const whole = await mixedRow(of);
    const good = ['verified', 'verified', true] as const;
    mixedCase(`a ${of}, everything good`, whole, [...good]);
    mixedCase(`a ${of}, listed`, { ...whole, proof: 'not asked' }, [...good]);
    mixedCase(`a ${of}, Sam’s lattice half held back`, { ...whole, proof: null }, [
        'unchecked',
        'verified',
        true,
    ]);
    mixedCase(`a ${of}, somebody else’s lattice half`, { ...whole, proof: other.proof }, [
        'bad-signature',
        'verified',
        true,
    ]);
    mixedCase(
        `a ${of}, the change over the 64 bytes alone`,
        await mixedRow(of, { without: true }),
        ['verified', 'bad-signature', true],
    );
    mixedCase(`a ${of}, the change not signed`, { ...whole, signature: null }, [
        'verified',
        'unsigned',
        true,
    ]);
    mixedCase(
        `a ${of}, the change by keys Maya has replaced`,
        await mixedRow(of, { rekeyer: 'mayaBefore' }),
        ['verified', 'retired-key', true],
    );
    mixedCase(`a ${of}, the change by keys nobody compared`, whole, ['verified', 'seen', true], {
        trust: { rekeyer: seen(maya), origin: sam },
    });
    mixedCase(`a ${of} by keys nobody compared`, whole, ['seen', 'verified', true], {
        trust: { rekeyer: maya, origin: seen(sam) },
    });
    mixedCase(`a ${of} by keys Sam has replaced`, await mixedRow(of, { by: 'samBefore' }), [
        'retired-key',
        'verified',
        true,
    ]);
    mixedCase(
        `a ${of} whose head names keys that didn’t sign it, as the change found it`,
        await mixedRow(of, { head: { version: 2 } }),
        ['bad-signature', 'verified', true],
    );
    mixedCase(
        `a ${of} whose head was changed after the change`,
        {
            ...whole,
            origin: {
                ...whole.origin,
                signature: (await mixedRow(of, { head: { form: 'resealed' } })).origin.signature,
            },
        },
        ['bad-signature', 'bad-signature', true],
    );
    mixedCase(`a ${of} locked again before, too`, await mixedRow(of, { form: 'resealed' }), [
        'resealed',
        'verified',
        true,
    ]);
    mixedCase(
        `a ${of} said to be a change of keys itself`,
        await mixedRow(of, { head: { form: 'rekeyed', originVersion: 1 } }),
        ['bad-signature', 'verified', true],
    );
    mixedCase(`a ${of} in a form that came after this app`, await mixedRow(of, { layout: 3 }), [
        'newer-app',
        'verified',
        true,
    ]);
    mixedCase(`a ${of} that holds something else now`, await mixedRow(of, { else: true }), [
        'bad-signature',
        'verified',
        false,
    ]);
    const garbled = await mixedRow(of, { garbled: true });
    mixedCase(`a ${of} whose kept key doesn’t open, as Maya signed`, garbled, [
        'bad-signature',
        'verified',
        false,
    ]);
    mixedCase(
        `a ${of} whose kept key doesn’t open, by nobody the reader knows`,
        garbled,
        ['unchecked', 'unknown-signer', null],
        { trust: { rekeyer: null, origin: sam } },
    );
    mixedCase(`a ${of}, no key to it`, whole, ['unchecked', 'unchecked', null], { nodeKey: null });
    mixedCase(`a ${of}, the key from before the change`, whole, ['unchecked', 'verified', null], {
        nodeKey: oldKey,
    });
    mixedCase(`a ${of}, nobody’s keys loaded`, whole, ['unchecked', 'unchecked', null], {
        trust: null,
    });
    mixedCase(`a ${of} whose writer’s account is gone`, await mixedRow(of, { gone: true }), [
        'unknown-signer',
        'unchecked',
        true,
    ]);
}
/* No app makes one: version 1 has no words for a link. So nobody says that its signature still counted. */
mixedCase(
    'a name a link wrote',
    await mixedRow('name', { by: 'link' }),
    ['unchecked', 'unchecked', true],
    { trust: { rekeyer: maya, origin: link } },
);
mixedCase(
    'a file in a suite this app doesn’t know',
    {
        ...(await mixedRow('file')),
        signed: { ...laterRow.signed, statement: later.statement } as SignedRecord,
    },
    ['newer-app', 'newer-app', null],
);

/* ------------------------------------------------------------------------- */
/* A stored chunk                                                             */
/* ------------------------------------------------------------------------- */

const contentKey = bytes(32, 21);
const contentNonce = bytes(16, 22);
const chunk = {
    workspaceId,
    objectId,
    index: 0,
    chunkCount: 1,
    plaintextSize: 32,
    thumbnailBytes: 0,
};
/* Both sealed with the file's key at the same place, which every viewer of the file could do. */
const filled = (fill: number) => {
    const padded = new Uint8Array(signedContentLength(32, 0));
    return padded.fill(fill, 0, 32);
};
const part = await encryptSignedChunk(filled(23), contentKey, contentNonce, chunk);
const another = await encryptSignedChunk(filled(24), contentKey, contentNonce, chunk);
const object = { objectId, contentNonce, objectBytes: part.length };
const chunks = [
    { name: 'the one its writer stored', part, hashes: await chunkHash(part), opens: true },
    {
        name: 'another, sealed with the file’s key',
        part: another,
        hashes: await chunkHash(part),
        opens: false,
    },
    {
        name: 'another, with its own hash beside it',
        part: another,
        hashes: await chunkHash(another),
        opens: false,
    },
];

const fixture = json({
    keys: Object.fromEntries(
        Object.entries(keys).map(([of, { writer, signingPublicKey, mlDsaPublicKey }]) => [
            of,
            { writer, signingPublicKey, mlDsaPublicKey },
        ]),
    ),
    records,
    kept: keptRows,
    mixed: mixedRows,
    chunk: {
        contentKey,
        object,
        plaintext: bytes(32, 23),
        workspaceId,
        root: await contentRoot(object, await chunkHash(part)),
        parts: chunks,
    },
}) as object;
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/files-v4-cases.json', import.meta.url),
    `${JSON.stringify({ ...fixture, latticeSignatures }, null, 4)}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/files-v4-cases.json');
