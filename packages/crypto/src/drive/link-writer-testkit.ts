import type {
    LinkRecordPlace,
    LinkStanding,
    LinkWriterRecordContext,
    WriterNameContext,
} from './link-writer';

/*
 * One generation of a link that lets people edit, as either language made it
 * (crates/hushos-core/fixtures/web-link-writer.json and src/__fixtures__/core-link-writer.json), with
 * what its maker signed and what came through it. Bytes are base64url. What follows from the link key
 * is there as well, so that the other language can make it again.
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
