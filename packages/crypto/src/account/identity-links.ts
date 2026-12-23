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

const VERSIONS = ['oldKeyVersion', 'newKeyVersion'];
const NEW_KEYS = ['newEncryptionPublicKey', 'newMlDsaPublicKey', 'newKemPublicKey', 'signature'];
const OLD_KEYS = ['oldEncryptionPublicKey', 'oldMlDsaPublicKey'];
const TWO_SIGNERS = [...OLD_KEYS, ...NEW_KEYS, 'oldSigningPublicKey', 'newSigningPublicKey'];
const FIELDS = new Map([
    ['succession', TWO_SIGNERS],
    ['upgrade', [...OLD_KEYS, ...NEW_KEYS, 'signingPublicKey']],
    ['replacement', TWO_SIGNERS],
]);

/*
 * Whether every link in a reply of the server's can be read (the core's
 * identity_links_read). One without a `kind` is the succession it has always
 * been. A kind this app doesn't know, or a link with a field missing, refuses
 * them all: a chain is never followed around a link that can't be read.
 */
export function readableLinks(links: unknown): links is MemberLink[] {
    return (
        Array.isArray(links) &&
        links.every((link: Record<string, unknown> | null) => {
            const fields = FIELDS.get(
                (link?.kind === undefined ? 'succession' : link.kind) as string,
            );
            return (
                !!link &&
                !!fields &&
                fields.every((field) => typeof link[field] === 'string') &&
                VERSIONS.every(
                    (field) => Number.isSafeInteger(link[field]) && (link[field] as number) >= 0,
                )
            );
        })
    );
}
