import type { DropContext, DropDetails, MakerContext } from './add-files';

/*
 * One link that lets people add files, as either language sealed it
 * (crates/hushos-core/fixtures/web-add-files.json and src/__fixtures__/core-add-files.json). Bytes are
 * base64url. What follows from the seed, the blind, the secret and the password is there as well, so
 * that the other language can make it again.
 */
export type AddFilesFixture = {
    maker: MakerContext;
    settingsKey: string;
    seed: string;
    blind: string;
    token: string;
    password: string;
    salt: string;
    fromPassword: string;
    publicKeys: string;
    secret: string;
    linkKey: string;
    pass: string;
    box: string;
    title: string;
    titleEnvelope: string;
    noTitleEnvelope: string;
    makerRecord: string;
    drops: {
        context: DropContext;
        contentKey: string;
        plaintextSize: number;
        thumbnailBytes: number;
        details: DropDetails;
        keyEnvelope: string;
        bodyEnvelope: string;
    }[];
};
