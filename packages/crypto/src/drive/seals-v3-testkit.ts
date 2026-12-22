import {
    openIdentityEncryptionKey,
    openIdentityKemKey,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    type IdentityEnvelopeV2,
} from '../account/identity';
import { openIdentityV3, type IdentityEnvelopeV3 } from '../account/identity-v3';
import { decode } from '../primitives/keys';
import type { ShareContextV5 } from './shares-v3';

/*
 * The people of the version 3 seals both languages made
 * (crates/hushos-core/fixtures/web-seals-v3.json and src/__fixtures__/core-seals-v3.json): each has the
 * identity they had on version 2 and the one it was upgraded to.
 */
export type SealPerson = {
    userId: string;
    accountKey: string;
    v2: IdentityEnvelopeV2;
    v3: IdentityEnvelopeV3;
};
export type SealsV3Fixture = {
    nodeKey: string;
    people: { jamie: SealPerson; maya: SealPerson };
    /* Jamie's shares with Maya, one for every pair of versions but two people on version 2. */
    shares: {
        from: 2 | 3;
        to: 2 | 3;
        context: ShareContextV5 & { granterKeyVersion: number };
        envelope: string;
    }[];
};

/* The four keys of one of a person's identities, private and public. */
export async function openPerson(person: SealPerson, version: 2 | 3) {
    const root = decode(person.accountKey, 32);
    const { userId, v2 } = person;
    const envelope = version === 3 ? person.v3 : v2;
    const mine =
        version === 3
            ? await openIdentityV3(root, userId, person.v3)
            : {
                  encryptionPrivateKey: await openIdentityEncryptionKey(root, userId, v2),
                  kemSecretKey: (await openIdentityKemKey(root, userId, v2))!.secretKey,
                  signingKey: await openIdentitySigningKey(root, userId, v2),
                  mlDsaSecretKey: (await openIdentityMlDsaKey(root, userId, v2))!.secretKey,
              };
    return {
        keyVersion: envelope.keyVersion,
        signer: {
            keyVersion: envelope.keyVersion,
            signingKey: mine.signingKey,
            mlDsaSecretKey: mine.mlDsaSecretKey,
        },
        opener: {
            keyVersion: envelope.keyVersion,
            privateKey: mine.encryptionPrivateKey,
            kemSecretKey: mine.kemSecretKey,
        },
        pinned: {
            keyVersion: envelope.keyVersion,
            signingPublicKey: decode(envelope.signingPublicKey, 32),
            mlDsaPublicKey: decode(envelope.mlDsa.publicKey),
        },
        recipient: {
            encryptionPublicKey: decode(envelope.encryptionPublicKey, 32),
            kemPublicKey: decode(envelope.kem.publicKey),
        },
    };
}
