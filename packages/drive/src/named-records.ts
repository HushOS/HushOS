import type { DriveSignedNode } from '@hushos/crypto';
import type { ReplacedPage } from './api';

/*
 * One record as its keys are asked for (RecordWriters in api.ts): an item's own, or a version of a file, with everybody
 * it names. `longer`: signed in version 2, or after it, or about to be kept in it (namedToKeep).
 */
export type NamedRecord = {
    kind: 'node' | 'version';
    id: string;
    people: { id: string; longer: boolean }[];
};
/* Version 1's 64 bytes in Base64url: whatever is longer is signed in version 2, or after it. */
export const isLongerText = (signature: string | null | undefined) => (signature?.length ?? 0) > 86;

/*
 * A record's signatures: its own, a key change's over it, and the one its writer gave it before that. And an item's
 * records: its own, the versions given with it, and the lists that closed the keys of those, which are signed too.
 * Whatever goes by what is signed of an item asks here, so that none of them is forgotten in one place.
 */
export const signaturesOf = ({ signature, rekey }: Pick<By, 'signature' | 'rekey'>) => [
    signature,
    rekey?.signature,
    rekey?.origin.signature,
];
const nameOf = (node: DriveSignedNode) => ({
    signer: node.metadataSigner,
    signature: node.metadataSignature,
    rekey: node.metadataRekey,
});
const listsOf = ({ versions = [] }: DriveSignedNode) =>
    versions.flatMap(({ pastKey }) =>
        pastKey ? [{ signer: pastKey.signerId, signature: pastKey.signature, rekey: null }] : [],
    );
export const recordsOf = (node: DriveSignedNode) => [
    nameOf(node),
    ...(node.versions ?? []),
    ...listsOf(node),
];
/* Whether any of an item's records is signed in version 2, or was before a change of keys. */
export const signsLonger = (node: DriveSignedNode) => recordsOf(node).some(isLongerRecord);
const isLongerRecord = (record: Pick<By, 'signature' | 'rekey'>) =>
    signaturesOf(record).some(isLongerText);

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
        const own = [nameOf(node), ...listsOf(node)];
        return [
            { kind: 'node' as const, id: node.id, people: peopleOf(own) },
            ...(node.versions ?? []).map(({ id, signer, signature, rekey }) => ({
                kind: 'version' as const,
                id,
                people: peopleOf([{ signer, signature, rekey }]),
            })),
        ];
    });
}
/*
 * The same for a key change signed in version 2. It says under which of their keys everybody signed, which a record in
 * version 1 doesn't by itself: of whoever wrote one, they are asked for as well.
 */
export const namedToKeep = (nodes: readonly DriveSignedNode[]): NamedRecord[] =>
    namedInNodes(nodes).map((record) => ({
        ...record,
        people: record.people.map(({ id }) => ({ id, longer: true })),
    }));

/* Every signature of an item's records, of the lists of its past keys and of what a member's batch replaced of it. */
export const signaturesInReplaced = (page: ReplacedPage) =>
    page.items.flatMap(({ node, versions, replaced, past }) =>
        [
            ...(past?.entries ?? []).map(({ signature }) => ({ signature, rekey: null })),
            { signature: node.metadataSignature, rekey: node.metadataRekey },
            ...versions,
            ...replaced.parts,
        ].flatMap(signaturesOf),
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
