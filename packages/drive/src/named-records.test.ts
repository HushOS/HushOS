import { expect, test } from 'vitest';
import type { DriveSignedNode } from '@hushos/crypto';
import type { ReplacedPage } from './api';
import { namedInNodes, namedInReplaced, signaturesInReplaced } from './named-records';

/*
 * Somebody left out here is never asked about, and what they wrote reads as unchecked for good: every
 * place a record names anybody in, and both people of a change of keys asked about for either's version 2.
 */
const [V1, V2] = ['A'.repeat(86), 'A'.repeat(102)];

test('a listing’s records name whoever wrote them, locked them again, or closed a past key', () => {
    const rekey = (signerId: string, origin: string, signature: string) => ({
        origin: { envelope: 'e', keyEnvelope: 'k', signerId, signature: origin },
        signature,
    });
    const nodes = [
        {
            id: 'plans',
            metadataSigner: 'mover',
            metadataSignature: V1,
            metadataRekey: rekey('writer', V2, V1),
            versions: [
                { id: 'one', signer: 'uploader', signature: V1 },
                {
                    id: 'two',
                    signer: 'walker',
                    signature: V1,
                    rekey: rekey('author', V1, V1),
                    pastKey: { signerId: 'closer', signature: V2 },
                },
            ],
        },
        // Changed by an app that leaves no signature of its own for older ones.
        {
            id: 'moved',
            metadataSigner: 'mover',
            metadataSignature: null,
            metadataRekey: rekey('writer', V1, V2),
            versions: [
                { id: 'three', signer: 'walker', signature: null, rekey: rekey('author', V1, V2) },
            ],
        },
        { id: 'bare', metadataSigner: null, metadataSignature: null },
    ] as unknown as DriveSignedNode[];
    const people = (longer: boolean, ...ids: string[]) => ids.map((id) => ({ id, longer }));
    expect(namedInNodes(nodes)).toEqual([
        {
            kind: 'node',
            id: 'plans',
            people: [...people(true, 'mover', 'writer', 'closer')],
        },
        { kind: 'version', id: 'one', people: people(false, 'uploader') },
        { kind: 'version', id: 'two', people: people(false, 'walker', 'author') },
        { kind: 'node', id: 'moved', people: people(true, 'mover', 'writer') },
        { kind: 'version', id: 'three', people: people(true, 'walker', 'author') },
        { kind: 'node', id: 'bare', people: [] },
    ]);
});

test('so do those a member’s batch replaced, which are asked for by their item', () => {
    const by = (id: string, signature: string) => ({ signer: { id }, signature, rekey: null });
    const page = {
        items: [
            {
                node: {
                    id: 'file',
                    metadataSigner: { id: 'now' },
                    metadataSignature: V1,
                    metadataRekey: null,
                },
                versions: [
                    {
                        id: 'version',
                        signer: { id: 'walker' },
                        // What a change of keys leaves there is no signature of the record's writer.
                        signature: null,
                        rekey: {
                            origin: { signer: { id: 'author' }, signature: V1 },
                            signature: V2,
                        },
                    },
                ],
                replaced: { parts: [by('before', V2)] },
                past: { entries: [{ signerId: 'closer', signature: V2 }] },
            },
        ],
    } as unknown as ReplacedPage;
    expect(namedInReplaced(page)).toEqual([
        {
            kind: 'node',
            id: 'file',
            people: [
                { id: 'now', longer: false },
                { id: 'walker', longer: true },
                { id: 'author', longer: true },
                { id: 'before', longer: true },
                { id: 'closer', longer: true },
            ],
        },
    ]);
    // Each signature's half is asked for, the lists' as well.
    expect(signaturesInReplaced(page).filter((each) => each === V2)).toHaveLength(3);
});
