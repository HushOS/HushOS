import sodium from 'libsodium-wrappers';
import { decode, encode } from '../primitives/keys';
import { mlDsa87Keypair } from '../primitives/pq-v3';
import { signBatch, type BatchProof, type Writer } from '../primitives/signature-batch';
import { signStatement, type NodeKind } from '../primitives/signatures';
import { chunkHash, contentRoot } from './content-root';
import {
    encryptSignedChunk,
    encryptSignedThumbnail,
    sealSignedVersion,
    signedContentLength,
} from './content-v4';
import {
    recordStatement,
    type RecordForm,
    type SignedAs,
    type SignedRecord,
    type StoredBytes,
} from './signed-records';

/*
 * Records signed in version 2 and a file stored in suite 4, for both languages
 * (crates/hushos-core/fixtures/web-files-v4.json, src/__fixtures__/core-files-v4.json).
 * The web's file says what is signed, with every form and both kinds of writer;
 * the core signs and seals the same, so its own file holds what it made only.
 */
const id = (digit: number) => '00000000-0000-4000-8000-000000000000'.replaceAll('0', String(digit));
export const [WORKSPACE, NODE, VERSION, OBJECT] = [id(1), id(2), id(3), id(4)] as const;
const FILE = { workspaceId: WORKSPACE, nodeId: NODE, versionId: VERSION, objectId: OBJECT };

const WRITERS = {
    sam: { seed: 21, writer: ['account', id(5), 3] },
    maya: { seed: 22, writer: ['account', id(6), 1] },
    link: { seed: 23, writer: ['link', id(7), 2] },
} as const;
export type WriterName = keyof typeof WRITERS;
const asWriter = ([kind, by, version]: readonly ['account' | 'link', string, number]): Writer =>
    kind === 'account'
        ? { kind, userId: by, keyVersion: version }
        : { kind, linkId: by, generation: version };

type CaseInput = {
    by: WriterName;
    form: RecordForm;
    metadata?: { kind: NodeKind; metadataVersion: number };
    version?: { contentSuite: number; root?: string };
    envelope: string;
    origin?: {
        by: WriterName;
        envelope: string;
        signature: string;
        keyEpoch: number;
        keyEnvelope: string;
        held: boolean;
    };
};
export type FilesV4Case = CaseInput & { statement: string };
type FileInput = {
    nodeKey: string;
    contentKey: string;
    contentNonce: string;
    plaintext: string;
    thumbnail: string;
};
/* What each language makes of the same records and the same file. */
export type FilesV4Made = {
    /* In the order of the cases: the Ed25519 half, and the lattice half in the batch of that writer. */
    signatures: { signature: string; count: number; index: number; path: string }[];
    batches: Record<WriterName, string>;
    file: { envelope: string; part: string; hash: string; root: string };
};
export type FilesV4Fixture = {
    writers: Record<
        WriterName,
        { seed: string; writer: unknown; signingPublicKey: string; mlDsaPublicKey: string }
    >;
    cases: FilesV4Case[];
    input: FileInput;
    /* The root of an object of three chunks, from a list made up for it. */
    root: { contentNonce: string; objectBytes: number; hashes: string; root: string };
} & FilesV4Made;

const filled = (length: number, byte: number) => encode(new Uint8Array(length).fill(byte));
const INPUTS: CaseInput[] = [
    {
        by: 'sam',
        form: 'written',
        metadata: { kind: 'file', metadataVersion: 4 },
        envelope: filled(300, 1),
    },
    {
        by: 'sam',
        form: 'saved',
        metadata: { kind: 'folder', metadataVersion: 1 },
        envelope: filled(300, 2),
    },
    { by: 'sam', form: 'resealed', version: { contentSuite: 3 }, envelope: filled(84, 3) },
    {
        by: 'link',
        form: 'written',
        version: { contentSuite: 4, root: filled(32, 4) },
        envelope: filled(120, 5),
    },
    {
        by: 'maya',
        form: 'rekeyed',
        version: { contentSuite: 4, root: filled(32, 4) },
        envelope: filled(120, 6),
        origin: {
            by: 'link',
            envelope: filled(120, 5),
            signature: filled(64, 7),
            keyEpoch: 9,
            keyEnvelope: filled(72, 8),
            held: true,
        },
    },
    {
        by: 'maya',
        form: 'rekeyed',
        metadata: { kind: 'file', metadataVersion: 4 },
        envelope: filled(300, 9),
        origin: {
            by: 'sam',
            envelope: filled(300, 1),
            signature: filled(64, 10),
            keyEpoch: 9,
            keyEnvelope: filled(72, 11),
            held: false,
        },
    },
];

export async function writerKeys(name: WriterName) {
    await sodium.ready;
    const { seed, writer } = WRITERS[name];
    const bytes = new Uint8Array(32).fill(seed);
    const ed25519 = sodium.crypto_sign_seed_keypair(bytes);
    const mlDsa = mlDsa87Keypair(bytes);
    return {
        writer: asWriter(writer),
        signingKey: ed25519.privateKey,
        mlDsaSecretKey: mlDsa.secretKey,
        signingPublicKey: ed25519.publicKey,
        mlDsaPublicKey: mlDsa.publicKey,
    };
}

/* A case as the two functions of signed-records.ts take it. */
export function caseRecord(at: CaseInput): { signed: SignedRecord; as: SignedAs } {
    const envelope = decode(at.envelope);
    const writerOf = (name: WriterName): Writer => asWriter(WRITERS[name].writer);
    const bytes: StoredBytes = at.version?.root ? { root: at.version.root } : 'unread';
    const signed: SignedRecord = at.metadata
        ? {
              record: 'metadata',
              statement: { workspaceId: WORKSPACE, nodeId: NODE, ...at.metadata },
              envelope,
          }
        : {
              record: 'version',
              statement: { ...FILE, contentSuite: at.version!.contentSuite },
              envelope,
              bytes,
          };
    const writer = writerOf(at.by);
    if (at.form !== 'rekeyed') return { signed, as: { form: at.form, writer } };
    const { by, keyEpoch, held, ...sealed } = at.origin!;
    const origin = {
        writer: writerOf(by),
        envelope: decode(sealed.envelope),
        signature: decode(sealed.signature),
        keyEpoch,
        keyEnvelope: decode(sealed.keyEnvelope),
        held,
    };
    return { signed, as: { form: 'rekeyed', writer, origin } };
}

export function proofOf(made: FilesV4Made, index: number, by: WriterName): BatchProof {
    const at = made.signatures[index]!;
    return {
        count: at.count,
        index: at.index,
        path: at.path ? decode(at.path) : new Uint8Array(),
        signature: decode(made.batches[by]),
    };
}

export async function makeFilesV4(): Promise<FilesV4Fixture> {
    const signatures: FilesV4Made['signatures'] = [];
    const writers = {} as FilesV4Fixture['writers'];
    const batches = {} as FilesV4Made['batches'];
    const cases: FilesV4Case[] = [];
    for (const input of INPUTS) {
        const { signed, as } = caseRecord(input);
        cases.push({
            ...input,
            statement: new TextDecoder().decode(await recordStatement(signed, as)),
        });
    }
    for (const name of Object.keys(WRITERS) as WriterName[]) {
        const keys = await writerKeys(name);
        writers[name] = {
            seed: filled(32, WRITERS[name].seed),
            writer: WRITERS[name].writer,
            signingPublicKey: encode(keys.signingPublicKey),
            mlDsaPublicKey: encode(keys.mlDsaPublicKey),
        };
        const mine = cases.flatMap((at, index) => (at.by === name ? [index] : []));
        const messages = mine.map((index) => new TextEncoder().encode(cases[index]!.statement));
        const { signature, places } = await signBatch(messages, keys.writer, keys.mlDsaSecretKey);
        batches[name] = encode(signature);
        for (const [at, index] of mine.entries())
            signatures[index] = {
                signature: encode(await signStatement(messages[at]!, keys.signingKey)),
                ...places[at]!,
                path: encode(places[at]!.path),
            };
    }
    const file: FileInput = {
        nodeKey: filled(32, 31),
        contentKey: filled(32, 32),
        contentNonce: filled(16, 33),
        plaintext: filled(600, 34),
        thumbnail: filled(100, 35),
    };
    const hashes = new Uint8Array(96).map((_, at) => at);
    const large = {
        objectId: OBJECT,
        contentNonce: decode(file.contentNonce),
        objectBytes: 2 * 8_388_624 + 500,
    };
    return {
        writers,
        cases,
        input: file,
        file: await storeFile(file),
        root: {
            contentNonce: file.contentNonce,
            objectBytes: large.objectBytes,
            hashes: encode(hashes),
            root: await contentRoot(large, hashes),
        },
        signatures,
        batches,
    };
}

/* The file of one chunk, stored as an upload stores it. */
async function storeFile(file: FileInput): Promise<FilesV4Made['file']> {
    const contentKey = decode(file.contentKey);
    const contentNonce = decode(file.contentNonce);
    const plaintext = decode(file.plaintext);
    const webp = decode(file.thumbnail);
    const at = {
        workspaceId: WORKSPACE,
        objectId: OBJECT,
        plaintextSize: plaintext.length,
        thumbnailBytes: webp.length,
    };
    const thumbnail = await encryptSignedThumbnail(webp, contentKey, contentNonce, at);
    const padded = new Uint8Array(signedContentLength(plaintext.length, webp.length));
    padded.set(plaintext);
    const chunk = await encryptSignedChunk(padded, contentKey, contentNonce, {
        ...at,
        index: 0,
        chunkCount: 1,
    });
    const part = new Uint8Array([...chunk, ...thumbnail.sealed]);
    const hash = await chunkHash(part);
    const object = { objectId: OBJECT, contentNonce, objectBytes: part.length };
    const envelope = await sealSignedVersion(
        {
            contentKey,
            plaintextSize: plaintext.length,
            thumbnailBytes: webp.length,
            thumbnailHash: thumbnail.hash,
        },
        decode(file.nodeKey),
        FILE,
    );
    return {
        envelope: encode(envelope),
        part: encode(part),
        hash: encode(hash),
        root: await contentRoot(object, hash),
    };
}
