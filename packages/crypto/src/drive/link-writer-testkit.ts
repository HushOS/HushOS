import {
    linkGrantee,
    shareRecordDigest,
    shareRecordStatement,
    type RecordVerdict,
    type ShareRecord,
    type VerifiedFamilyShares,
} from '../groups/family-shares';
import type {
    FamilyLinkRecordContext,
    LinkRecordPlace,
    LinkStanding,
    LinkWriterRecordContext,
    WriterNameContext,
} from './link-writer';
import { linkKeysDigest, linkWritingKeys } from './link-writer';
import { linkKeyFrom } from './links';

/*
 * One generation of a link that lets people edit, as either language made it
 * (crates/hushos-core/fixtures/web-link-writer.json and src/__fixtures__/core-link-writer.json), with
 * what its maker signed and what came through it. Bytes are base64url. What follows from the record's
 * secret, token and password is there as well, so that the other language can make it again.
 */
export type LinkWriterFixture = {
    at: LinkWriterRecordContext;
    linkKey: string;
    signingPublicKey: string;
    mlDsaPublicKey: string;
    keysDigest: string;
    word: {
        keyEpoch: number;
        granterUserId: string;
        granterKeyVersion: number;
        signature: string;
        /* The maker's identity on version 3. */
        signingPublicKey: string;
        mlDsaPublicKey: string;
    };
    settingsKey: string;
    record: { secret: string; token: string; fromPassword: string };
    makerRecord: string;
    /* The same link in a family folder: what somebody signed of it, and the family's record. */
    family: Pick<FamilyLinkRecordContext, 'groupId' | 'areaKeyVersion'> & {
        areaKey: string;
        signed: ShareRecord;
        signedDigest: string;
        record: string;
    };
    challenge: string;
    ticket: string;
    /* A new name for the item, through the link. */
    metadata: {
        metadataVersion: number;
        envelope: string;
        signature: string;
        latticeSignature: string;
    };
    version: Pick<WriterNameContext, 'versionId' | 'objectId'>;
    contentKey: string;
    name: string;
    nameEnvelope: string;
    noNameEnvelope: string;
};

/*
 * A standing and a place as crates/hushos-core/fixtures/link-writer-cases.json has them, which names no
 * kind: a standing has either `listed` or the word's epoch, a place either `onClosedList` or `linked`.
 */
type Row = Record<string, unknown>;
export const standingOf = (row: Row) =>
    ({ by: 'listed' in row ? 'family' : 'maker', ...row }) as LinkStanding;
export const placeOf = (row: Row) =>
    ({ under: 'onClosedList' in row ? 'past' : 'present', ...row }) as LinkRecordPlace;

/*
 * A record as verifyShareRecord took it, and a list with it, or with what `entry` says in place of its own;
 * the list of its own folder, or of `folder`.
 */
export async function vouching(
    record: ShareRecord,
    entry: Partial<ListEntry> | null = {},
    folder: Partial<Record<'groupId' | 'workspaceId', string>> = {},
) {
    const digest = await shareRecordDigest(shareRecordStatement(record));
    const { groupId, workspaceId, nodeId, grantee } = record;
    const list: VerifiedFamilyShares = {
        list: {
            groupId,
            workspaceId,
            listVersion: 1,
            previousDigest: '',
            writerUserId: record.granterUserId,
            writerKeyVersion: 1,
            rosterVersion: record.rosterVersion,
            entries: [{ digest, addedAt: 1, nodeId, grantee, ...entry }],
            ...folder,
        },
        digest: 'a list’s digest',
    };
    const verdict: RecordVerdict = { ok: true, record, digest };
    return { record: verdict, list: entry && list };
}
type ListEntry = VerifiedFamilyShares['list']['entries'][number];

/*
 * One of the family's records in link-writer-cases.json: `base`, with what it changes in what was sealed,
 * in where it is opened and in what was signed. A key, a secret, a token and a password are 32 of one byte.
 */
type FamilyBase = Required<FamilyLinkRecordContext> &
    Record<'areaKey' | 'secret' | 'token' | 'fromPassword', number>;
export type FamilyCase = {
    name: string;
    sealed?: Partial<FamilyBase> & { as?: string };
    opened?: Partial<FamilyBase>;
    signed?: Partial<FamilyBase> & { granter?: string; grantee?: string; role?: string };
    entry?: Partial<ListEntry> | null;
    /* Whose list it is, if not the record's own folder's. */
    list?: Partial<Record<'groupId' | 'workspaceId', string>>;
    opens: boolean;
};
export const filled = (byte: number) => new Uint8Array(32).fill(byte);
export async function familyCase(base: FamilyBase, row: FamilyCase) {
    const [sealed, opened] = [
        { ...base, ...row.sealed },
        { ...base, ...row.opened },
    ];
    const signed = { ...base, ...row.signed };
    const linkKey = await linkKeyFrom(filled(signed.secret), filled(signed.fromPassword));
    const keys = await linkWritingKeys(linkKey, filled(signed.token), signed);
    const role = signed.role === 'viewer' ? 'viewer' : 'editor';
    const made = await vouching(
        {
            groupId: signed.groupId,
            workspaceId: signed.workspaceId,
            nodeId: signed.nodeId,
            grantee: signed.grantee ?? linkGrantee(signed.linkId),
            granteeKeyDigest: role === 'editor' ? await linkKeysDigest(keys, signed) : '',
            role,
            granterUserId: signed.granter ?? base.workspaceId,
            granterKeyVersion: 1,
            rosterVersion: 4,
        },
        row.entry,
        row.list,
    );
    return {
        sealed,
        contents: {
            secret: filled(sealed.secret),
            token: filled(sealed.token),
            fromPassword: filled(sealed.fromPassword),
        },
        opened,
        vouching: made,
    };
}
