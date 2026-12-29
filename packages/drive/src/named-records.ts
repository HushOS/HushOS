import type { DriveSignedNode } from '@hushos/crypto';
import type { ReplacedPage } from './api';

/*
 * One record as its keys are asked for (RecordWriters in api.ts): an item's own, or a version of a file, with everybody
 * it names. `longer`: signed in version 2, or after it.
 */
export type NamedRecord = {
    kind: 'node' | 'version';
    id: string;
    people: { id: string; longer: boolean }[];
};
/* Version 1's 64 bytes in Base64url: whatever is longer is signed in version 2, or after it. */
export const isLongerText = (signature: string | null | undefined) => (signature?.length ?? 0) > 86;

type By = {
    signer: string | null | undefined;
    signature: string | null | undefined;
    origin?: { signerId: string | null; signature: string } | null;
};
/* A change of keys and what it kept are one record: with either in version 2, both people's keys are asked of it. */
function peopleOf(records: By[]): NamedRecord['people'] {
    return records.flatMap(({ signer, signature, origin }) => {
        const longer = isLongerText(signature) || isLongerText(origin?.signature);
        return [signer, origin?.signerId].flatMap((id) => (id ? [{ id, longer }] : []));
    });
}

/* Whom a listing's records name, or a copy's source. The lists that closed a file's past keys are the item's. */
export function namedInNodes(nodes: readonly DriveSignedNode[]): NamedRecord[] {
    return nodes.flatMap((node) => {
        const versions = node.versions ?? [];
        const own = {
            signer: node.metadataSigner,
            signature: node.metadataSignature,
            origin: node.metadataRekey?.origin,
        };
        const lists = versions.flatMap(({ pastKey }) =>
            pastKey ? [{ signer: pastKey.signerId, signature: pastKey.signature }] : [],
        );
        return [
            { kind: 'node' as const, id: node.id, people: peopleOf([own, ...lists]) },
            ...versions.map(({ id, signer, signature, rekey }) => ({
                kind: 'version' as const,
                id,
                people: peopleOf([{ signer, signature, origin: rekey?.origin }]),
            })),
        ];
    });
}

/* Whom an item's records name and what a member's batch replaced of it, all of which its holder is told of the item. */
export function namedInReplaced(page: ReplacedPage): NamedRecord[] {
    return page.items.map(({ node, versions, replaced }) => ({
        kind: 'node',
        id: node.id,
        people: peopleOf(
            [
                {
                    signer: node.metadataSigner,
                    signature: node.metadataSignature,
                    rekey: node.metadataRekey,
                },
                ...versions,
                ...replaced.parts,
            ].map(({ signer, signature, rekey }) => ({
                signer: signer?.id,
                signature: rekey?.signature ?? signature,
                origin: rekey && {
                    signerId: rekey.origin.signer?.id ?? null,
                    signature: rekey.origin.signature,
                },
            })),
        ),
    }));
}
