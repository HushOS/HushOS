import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decode } from '../primitives/keys';
import { checkedHashes, chunkHash, contentRoot } from './content-root';
import {
    decryptSignedChunk,
    decryptSignedThumbnail,
    encryptSignedChunk,
    encryptSignedThumbnail,
    openSignedVersion,
    signedContentLength,
} from './content-v4';
import { CHUNK_SIZE, chunkCount, fileBytesOf } from './drive';
import {
    caseRecord,
    NODE,
    OBJECT,
    proofOf,
    VERSION,
    WORKSPACE,
    writerKeys,
    type FilesV4Fixture,
    type FilesV4Made,
} from './files-v4-fixture';
import { recordIntegrity, recordStatement, wholeIntegrity } from './signed-records';

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const web = read('../../../../crates/hushos-core/fixtures/web-files-v4.json') as FilesV4Fixture;
const core = read('../__fixtures__/core-files-v4.json') as FilesV4Made;

it('builds the statements both languages sign, to the byte', async () => {
    for (const at of web.cases) {
        const { signed, as } = caseRecord(at);
        expect(new TextDecoder().decode(await recordStatement(signed, as))).toBe(at.statement);
    }
    const { root, hashes, ...object } = web.root;
    expect(
        await contentRoot(
            { ...object, objectId: OBJECT, contentNonce: decode(object.contentNonce) },
            decode(hashes),
        ),
    ).toBe(root);
});

/* A record or a file only the language that made it can read is lost to everybody on the other apps. */
describe.each([
    ['web', web],
    ['core', core],
])('what the %s made', (_, made) => {
    it('has both halves of every signature hold here', async () => {
        const expected = {
            written: 'verified',
            saved: 'saved-from-link',
            resealed: 'resealed',
            rekeyed: 'rekeyed',
        };
        for (const [index, at] of web.cases.entries()) {
            const { signed, as } = caseRecord(at);
            const trusted = { current: await writerKeys(at.by), retired: [] };
            const signature = decode(made.signatures[index]!.signature);
            const listed = await recordIntegrity(signed, as, signature, trusted);
            const link = as.writer.kind === 'link';
            expect(listed, at.statement).toBe(link ? 'by-link' : expected[at.form]);
            const proof = proofOf(made, index, at.by);
            expect(await wholeIntegrity(signed, as, signature, proof, trusted)).toBe(listed);
        }
    });

    it('opens here, held to the root', async () => {
        const { input } = web;
        const at = { workspaceId: WORKSPACE, nodeId: NODE, versionId: VERSION, objectId: OBJECT };
        const contentNonce = decode(input.contentNonce);
        const version = await openSignedVersion(
            decode(made.file.envelope),
            decode(input.nodeKey),
            at,
        );
        expect(version.contentKey).toEqual(decode(input.contentKey));
        const part = decode(made.file.part);
        const object = { objectId: OBJECT, contentNonce, objectBytes: part.length };
        const list = await checkedHashes(object, decode(made.file.hash), made.file.root);
        const { contentKey, plaintextSize, thumbnailBytes } = version;
        const chunk = await decryptSignedChunk(part, list, contentKey, contentNonce, {
            ...at,
            index: 0,
            chunkCount: chunkCount(signedContentLength(plaintextSize, thumbnailBytes)),
            plaintextSize,
            thumbnailBytes,
        });
        expect(fileBytesOf(chunk, plaintextSize, 0)).toEqual(decode(input.plaintext));
        expect(await decryptSignedThumbnail(part, version, contentNonce, at)).toEqual(
            decode(input.thumbnail),
        );
    });
});

/* A file of several parts, as the phones upload one: too large to keep here, so it is sealed again and has to be the same. */
it('seals the parts of an upload as the core does, and signs the same words', async () => {
    const made = read('../__fixtures__/core-upload-v4.json') as {
        size: number;
        envelope: string;
        contentNonce: string;
        parts: { sha256: string; md5: string }[];
        statement: string;
    };
    const { input } = web;
    const at = { workspaceId: WORKSPACE, nodeId: NODE, versionId: VERSION, objectId: OBJECT };
    const [envelope, contentNonce] = [decode(made.envelope), decode(made.contentNonce)];
    const version = await openSignedVersion(envelope, decode(input.nodeKey), at);
    const { contentKey, plaintextSize, thumbnailBytes } = version;
    expect(plaintextSize).toBe(made.size);
    const length = signedContentLength(plaintextSize, thumbnailBytes);
    const count = chunkCount(length);
    expect(made.parts).toHaveLength(count);

    const file = new Uint8Array(length);
    for (let byte = 0; byte < plaintextSize; byte++) file[byte] = byte % 251;
    const ctx = { ...at, plaintextSize, thumbnailBytes, chunkCount: count };
    const thumbnail = await encryptSignedThumbnail(
        decode(input.thumbnail),
        contentKey,
        contentNonce,
        ctx,
    );
    expect(version.thumbnailHash).toEqual(thumbnail.hash);
    const hashes = [];
    let objectBytes = 0;
    for (const [index, part] of made.parts.entries()) {
        const plain = file.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
        const chunk = await encryptSignedChunk(plain, contentKey, contentNonce, { ...ctx, index });
        const sent = index === count - 1 ? Buffer.concat([chunk, thumbnail.sealed]) : chunk;
        const hash = await chunkHash(sent);
        expect(Buffer.from(hash).toString('base64url')).toBe(part.sha256);
        expect(createHash('md5').update(sent).digest('base64url')).toBe(part.md5);
        hashes.push(hash);
        objectBytes += sent.length;
    }
    const object = { objectId: OBJECT, contentNonce, objectBytes };
    const root = await contentRoot(object, new Uint8Array(Buffer.concat(hashes)));
    const statement = await recordStatement(
        {
            record: 'version',
            statement: { ...at, contentSuite: 4 },
            envelope,
            bytes: { root },
        },
        { form: 'written', writer: { kind: 'account', userId: NODE, keyVersion: 1 } },
    );
    expect(new TextDecoder().decode(statement)).toBe(made.statement);
});
