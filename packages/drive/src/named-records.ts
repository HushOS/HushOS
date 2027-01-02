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

/* Whether any of an item's records, or of the versions given with it, is that, or was before a change of keys. */
export const signsLonger = (node: DriveSignedNode) =>
    [
        { signature: node.metadataSignature, rekey: node.metadataRekey },
        ...(node.versions ?? []),
    ].some(isLongerRecord);
export const isLongerRecord = ({ signature, rekey }: Pick<By, 'signature' | 'rekey'>) =>
    [signature, rekey?.signature, rekey?.origin.signature].some(isLongerText);

/*
 * A record as a row has it. After a change of keys `rekey` has that one's signature, `signature` at most the one older
 * apps read, and the origin's own is another still.
 */
type By = {
    signer: string | null | undefined;
    signature: string | null | undefined;
    rekey?: {
        signature: string | null;
        origin: {
            signature: string | null;
            signerId?: string | null;
            signer?: { id: string } | null;
        };
    } | null;
};
/* A change of keys and what it kept are one record: with either in version 2, both people's keys are asked of it. */
function peopleOf(records: By[]): NamedRecord['people'] {
    return records.flatMap(({ signer, signature, rekey }) => {
        const { origin } = rekey ?? {};
        const longer = isLongerRecord({ signature, rekey });
        const writer = origin?.signerId ?? origin?.signer?.id;
        return [signer, writer].flatMap((id) => (id ? [{ id, longer }] : []));
    });
}

/* Whom a listing's records name, or a copy's source. The lists that closed a file's past keys are the item's. */
export function namedInNodes(nodes: readonly DriveSignedNode[]): NamedRecord[] {
    return nodes.flatMap((node) => {
        const versions = node.versions ?? [];
        const own = {
            signer: node.metadataSigner,
            signature: node.metadataSignature,
            rekey: node.metadataRekey,
        };
        const lists = versions.flatMap(({ pastKey }) =>
            pastKey ? [{ signer: pastKey.signerId, signature: pastKey.signature }] : [],
        );
        return [
            { kind: 'node' as const, id: node.id, people: peopleOf([own, ...lists]) },
            ...versions.map(({ id, signer, signature, rekey }) => ({
                kind: 'version' as const,
                id,
                people: peopleOf([{ signer, signature, rekey }]),
            })),
        ];
    });
}

/* Every signature of an item's records, of the lists of its past keys and of what a member's batch replaced of it. */
export const signaturesInReplaced = (page: ReplacedPage) =>
    page.items.flatMap(({ node, versions, replaced, past }) =>
        [
            ...(past?.entries ?? []).map(({ signature }) => ({ signature, rekey: null })),
            { signature: node.metadataSignature, rekey: node.metadataRekey },
            ...versions,
            ...replaced.parts,
        ].flatMap(({ signature, rekey }) => [signature, rekey?.signature, rekey?.origin.signature]),
    );
/* Whom an item's records name and what a member's batch replaced of it, all of which its holder is told of the item. */
export function namedInReplaced(page: ReplacedPage): NamedRecord[] {
    return page.items.map(({ node, versions, replaced, past }) => ({
        kind: 'node',
        id: node.id,
        people: peopleOf([
            ...[
                {
                    signer: node.metadataSigner,
                    signature: node.metadataSignature,
                    rekey: node.metadataRekey,
                },
                ...versions,
                ...replaced.parts,
            ].map(({ signer, signature, rekey }) => ({ signer: signer?.id, signature, rekey })),
            ...(past?.entries ?? []).map(({ signerId: signer, signature }) => ({
                signer,
                signature,
            })),
        ]),
    }));
}
