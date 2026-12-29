import { expect, test } from 'vitest';
import { decode } from '../primitives/keys';
import { changedWhileAsked } from '../primitives/reused-buffer-testkit';
import { checkedHashes } from './content-root';
import { decryptSignedChunk } from './content-v4';
import {
    asOf,
    bytes,
    cases,
    keptOf,
    mixedOf,
    named,
    proofOf,
    recordOf,
    trusted,
} from './files-v4-testkit';
import { keptIntegrity, mixedIntegrity, recordIntegrity, wholeIntegrity } from './signed-records';

/*
 * The cases both languages are held to (scripts/files-v4-cases.ts writes them, with every answer stated by
 * hand; `crates/hushos-core/tests/files_v4_cases.rs` reads the same file). An answer that differs between the
 * two would blame a writer on one device and clear them on another.
 */
test.each(named(cases.records))('a record: %s', async (_, at) => {
    const [signed, as, signature] = [recordOf(at.signed), asOf(at.as), bytes(at.signature)];
    const by = trusted(at.trusted);
    expect(await recordIntegrity(signed, as, signature, by)).toBe(at.listed);
    const proof = proofOf(at.proof);
    expect(await wholeIntegrity(signed, as, signature, proof, by)).toBe(at.whole);
    // Whatever becomes of what was handed over while it is checked.
    expect(await changedWhileAsked([signed, as, signature, by], recordIntegrity)).toBe(at.listed);
    expect(await changedWhileAsked([signed, as, signature, proof, by], wholeIntegrity)).toBe(
        at.whole,
    );
});

test.each(named(cases.kept))('locked again: %s', async (_, at) => {
    const [served, key, by] = keptOf(at);
    expect(await keptIntegrity(served, key, by)).toEqual(at.expected);
    expect(await changedWhileAsked([served, key, by], keptIntegrity)).toEqual(at.expected);
});

test.each(named(cases.mixed))('locked again in version 1: %s', async (_, at) => {
    const [served, key, by] = mixedOf(at);
    expect(await mixedIntegrity(served, key, by)).toEqual(at.expected);
    expect(await changedWhileAsked([served, key, by], mixedIntegrity)).toEqual(at.expected);
});

test.each(named(cases.chunk.parts))('a chunk: %s', async (_, { part, hashes, opens }) => {
    const { contentKey, plaintext, workspaceId, root } = cases.chunk;
    const object = {
        ...cases.chunk.object,
        contentNonce: decode(cases.chunk.object.contentNonce),
    };
    const content = decode(plaintext);
    const open = async () => {
        const list = await checkedHashes(object, decode(hashes), root);
        const chunk = await decryptSignedChunk(
            decode(part),
            list,
            decode(contentKey),
            object.contentNonce,
            {
                workspaceId,
                objectId: object.objectId,
                index: 0,
                chunkCount: 1,
                plaintextSize: content.length,
                thumbnailBytes: 0,
            },
        );
        return chunk.subarray(0, content.length);
    };
    if (opens) expect(await open()).toEqual(content);
    else await expect(open()).rejects.toThrow('may be damaged');
});
