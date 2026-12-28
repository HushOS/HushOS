import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decode } from '../primitives/keys';
import { checkedHashes, contentRoot } from './content-root';
import {
    decryptSignedChunk,
    decryptSignedThumbnail,
    openSignedVersion,
    signedContentLength,
} from './content-v4';
import { chunkCount, fileBytesOf } from './drive';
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
