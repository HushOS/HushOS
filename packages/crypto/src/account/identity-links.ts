import type { MemberLink } from './identity-v3';

/*
 * Each kind of link read as the same thing: the keys before it, and the keys after.
 * On its own because the main thread reads links too, and must not load libsodium for it.
 */
export function linkEnds(link: MemberLink) {
    const upgrade = link.kind === 'upgrade';
    return {
        old: {
            keyVersion: link.oldKeyVersion,
            encryptionPublicKey: link.oldEncryptionPublicKey,
            signingPublicKey: upgrade ? link.signingPublicKey : link.oldSigningPublicKey,
            mlDsaPublicKey: link.oldMlDsaPublicKey,
        },
        next: {
            keyVersion: link.newKeyVersion,
            encryptionPublicKey: link.newEncryptionPublicKey,
            signingPublicKey: upgrade ? link.signingPublicKey : link.newSigningPublicKey,
            mlDsaPublicKey: link.newMlDsaPublicKey,
            kemPublicKey: link.newKemPublicKey,
        },
    };
}
