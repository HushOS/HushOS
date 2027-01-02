import { mkdir, writeFile } from 'node:fs/promises';
import {
    createIdentity,
    createSuccessor,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    publicIdentity,
    type IdentityEnvelopeV1,
    type IdentityEnvelopeV2,
} from '../src/account/identity';
import {
    completeIdentity,
    createIdentityV3,
    publicIdentityV3,
    replaceIdentityV3,
    upgradeToV3,
} from '../src/account/identity-v3';
import { encode } from '../src/primitives/keys';

/*
 * A person's way from version 2 of their identity to version 3 and on, as the
 * web makes it, for the Rust core to open and follow
 * (`crates/hushos-core/tests/identity_v3_fixtures.rs`): two version 2
 * identities, the upgrade from two devices, a replacement after it, somebody
 * else's upgrade, somebody who began on version 3, and two version 1 identities
 * completed. Writes
 * `crates/hushos-core/fixtures/web-identity-v3.json`; the core's mirror is
 * `examples/identity_v3_fixtures.rs`. Regenerate both with
 * `bun run fixtures:identity-v3` at the root. Every key is new each time.
 */
const userId = crypto.randomUUID().toUpperCase();
const root = crypto.getRandomValues(new Uint8Array(32));

async function succeed(current: IdentityEnvelopeV2) {
    const { identity, signature, consent } = await createSuccessor(root, userId, current, {
        signingKey: await openIdentitySigningKey(root, userId, current),
        mlDsaSecretKey: (await openIdentityMlDsaKey(root, userId, current))!.secretKey,
    });
    const link = {
        kind: 'succession',
        oldKeyVersion: current.keyVersion,
        newKeyVersion: identity.keyVersion,
        oldEncryptionPublicKey: current.encryptionPublicKey,
        oldSigningPublicKey: current.signingPublicKey,
        oldMlDsaPublicKey: current.mlDsa.publicKey,
        newEncryptionPublicKey: identity.encryptionPublicKey,
        newSigningPublicKey: identity.signingPublicKey,
        newMlDsaPublicKey: identity.mlDsa.publicKey,
        newKemPublicKey: identity.kem.publicKey,
        signature,
        consent,
    };
    return { identity, link };
}

/* The version 1 form of a version 2 identity's keys, with its ML-KEM key or, as the oldest, without. */
function before(identity: IdentityEnvelopeV2, withKem: boolean): IdentityEnvelopeV1 {
    const { kem, mlDsa: _mlDsa, keysSignature: _keysSignature, ...common } = identity;
    return { ...common, version: 1, kem: withKem ? kem : null };
}

const first = await createIdentity(root, userId);
const succession = await succeed(first);
const second = succession.identity;
const upgrade = await upgradeToV3(root, userId, second);
const again = await upgradeToV3(root, userId, second);
const replacement = await replaceIdentityV3(root, userId, upgrade.identity);
const stranger = await upgradeToV3(root, userId, (await succeed(first)).identity);
const newcomer = await createIdentityV3(root, userId);
const versionOne = [];
for (const withKem of [true, false]) {
    const envelope = before(first, withKem);
    versionOne.push({ envelope, completed: await completeIdentity(root, userId, envelope) });
}

const directory = new URL('../../../crates/hushos-core/fixtures/', import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(
    new URL('web-identity-v3.json', directory),
    `${JSON.stringify(
        {
            userId,
            accountKey: encode(root),
            envelopes: {
                first,
                second,
                third: upgrade.identity,
                fourth: replacement.identity,
                newcomer,
            },
            identities: {
                first: publicIdentity(first),
                second: publicIdentity(second),
                third: publicIdentityV3(upgrade.identity),
                fourth: publicIdentityV3(replacement.identity),
                stranger: publicIdentityV3(stranger.identity),
                newcomer: publicIdentityV3(newcomer),
            },
            links: {
                succession: succession.link,
                upgrade: { kind: 'upgrade', ...upgrade.link },
                upgradeAgain: { kind: 'upgrade', ...again.link },
                strangerUpgrade: { kind: 'upgrade', ...stranger.link },
                replacement: { kind: 'replacement', ...replacement.link },
            },
            versionOne,
        },
        null,
        4,
    )}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/web-identity-v3.json');
