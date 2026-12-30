import type { NewId } from '../primitives/ids';
import { encryptKey } from '../primitives/aead';
import type { DropContext, DropDetails, FamilyKey, MakerContext, MakerRecord } from './add-files';

/*
 * One link that lets people add files, as either language sealed it
 * (crates/hushos-core/fixtures/web-add-files.json and src/__fixtures__/core-add-files.json). Bytes are
 * base64url. What follows from the seed, the blind, the secret and the password is there as well, so
 * that the other language can make it again.
 */
export type AddFilesFixture = {
    maker: MakerContext;
    /* The family whose folder it is on, by which its address has the pin. */
    family: FamilyKey;
    pin: string;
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
        contentSuite: number;
        /* Suite 4's: null in suite 3. */
        thumbnailHash: string | null;
        root: string | null;
        details: DropDetails;
        /* The ids it has in the drive. */
        node: NewId;
        version: NewId;
        keyEnvelope: string;
        bodyEnvelope: string;
    }[];
};

/*
 * What a link's maker had of it before addresses had a pin, with a file sent through it, as each
 * language sealed it then (crates/hushos-core/fixtures/add-files-before.json). Nothing seals that form
 * any more, so these are never made again.
 */
export type AddFilesBefore = Pick<
    AddFilesFixture,
    'maker' | 'settingsKey' | 'seed' | 'blind' | 'token' | 'makerRecord'
> & {
    madeBy: string;
    /* In the box of then, which nothing reads any more. */
    drops: Pick<AddFilesFixture['drops'][number], 'context' | 'keyEnvelope' | 'bodyEnvelope'>[];
};

/* The same made here, without the code under test: the key and context of now, and four fields. */
export async function sealRecordBefore(
    { seed, blind, token, fromPassword }: Omit<MakerRecord, 'pin'>,
    settingsKey: Uint8Array<ArrayBuffer>,
    { userId, workspaceId, nodeId, linkId, generation }: MakerContext,
) {
    const statement = (...parts: (string | number)[]) =>
        new TextEncoder().encode(JSON.stringify(parts));
    const material = await crypto.subtle.importKey('raw', settingsKey, 'HKDF', false, [
        'deriveBits',
    ]);
    const info = statement('hushos/drive/request', 1, 'maker', linkId);
    const salt = new TextEncoder().encode('hushos/drive/request/v1');
    const key = new Uint8Array(
        await crypto.subtle.deriveBits(
            { name: 'HKDF', hash: 'SHA-256', salt, info },
            material,
            256,
        ),
    );
    const body = new Uint8Array([...seed, ...blind, ...token, ...fromPassword]);
    const place = [userId, workspaceId, nodeId, linkId, generation] as const;
    const bound = statement('hushos/drive/request/maker', 1, ...place);
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    return new Uint8Array([...nonce, ...(await encryptKey(body, key, nonce, bound))]);
}
