import { decode, encode } from '../primitives/keys';
import {
    replacementStatement,
    signHybridV3,
    signUpgrade,
    upgradeStatement,
} from '../primitives/signatures-v3';
import {
    upgradeSeeds,
    type IdentityLink,
    type ReplacementLink,
    type UpgradeLink,
} from '../account/identity-v3';
import { pattern, personOf, type Person } from './group-testkit';

/*
 * People who moved to identity version 3 (docs/identity-v3-design.md 2, 3), from
 * the fixed seeds of group-testkit.ts, for the tests of a family half upgraded.
 */

const seedsOf = (who: Person) => ({
    encryption: decode(who.seeds.x25519),
    signing: decode(who.seeds.ed25519),
    mlDsa: decode(who.seeds.mlDsa),
    kem: decode(who.seeds.kem),
});

/* What `who`'s device makes at the upgrade: the version 3 identity and the link both identities sign. */
export async function upgrade(who: Person) {
    const seeds = await upgradeSeeds(who.userId, seedsOf(who));
    const next = await personOf(who.n, who.userId, who.keyVersion + 1, 3, seeds);
    const fields = {
        oldKeyVersion: who.keyVersion,
        newKeyVersion: next.keyVersion,
        signingPublicKey: who.served.signingPublicKey,
        oldEncryptionPublicKey: who.served.encryptionPublicKey,
        oldMlDsaPublicKey: who.served.mlDsaPublicKey,
        newEncryptionPublicKey: next.served.encryptionPublicKey,
        newMlDsaPublicKey: next.served.mlDsaPublicKey,
        newKemPublicKey: next.served.kemPublicKey,
    };
    const signature = await signUpgrade(await upgradeStatement({ ...fields, userId: who.userId }), {
        signingKey: who.signer.signingKey,
        oldMlDsaSecretKey: who.signer.mlDsaSecretKey,
        newMlDsaSecretKey: next.signer.mlDsaSecretKey,
    });
    const link = { ...fields, signature: encode(signature) } satisfies UpgradeLink;
    return { next, link: { kind: 'upgrade', ...link } satisfies IdentityLink };
}

/* Keys a version 3 person made anew, others for each `made`, and the link both sign. `oldKeyVersion` may lie. */
export async function replaceKeys(who: Person, oldKeyVersion = who.keyVersion, made = 0) {
    const at = who.n * 4 + 151 + made * 40;
    const seeds = {
        encryption: pattern(32, at),
        signing: pattern(32, at + 1),
        mlDsa: pattern(32, at + 2),
        kem: pattern(64, at + 3),
    };
    const next = await personOf(who.n, who.userId, oldKeyVersion + 1, 3, seeds);
    const fields = {
        oldKeyVersion,
        newKeyVersion: next.keyVersion,
        oldEncryptionPublicKey: who.served.encryptionPublicKey,
        oldSigningPublicKey: who.served.signingPublicKey,
        oldMlDsaPublicKey: who.served.mlDsaPublicKey,
        newEncryptionPublicKey: next.served.encryptionPublicKey,
        newSigningPublicKey: next.served.signingPublicKey,
        newMlDsaPublicKey: next.served.mlDsaPublicKey,
        newKemPublicKey: next.served.kemPublicKey,
    };
    const message = await replacementStatement({ ...fields, userId: who.userId });
    const [old, own] = [
        await signHybridV3(message, who.signer),
        await signHybridV3(message, next.signer),
    ];
    const signature = new Uint8Array(old.length + own.length);
    signature.set(old);
    signature.set(own, old.length);
    const link = { ...fields, signature: encode(signature) } satisfies ReplacementLink;
    return { next, link: { kind: 'replacement', ...link } satisfies IdentityLink };
}
