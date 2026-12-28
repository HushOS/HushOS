import { writeFile } from 'node:fs/promises';
import sodium from 'libsodium-wrappers';
import {
    linkKeysDigest,
    linkWritingKeys,
    sealFamilyLinkRecord,
    sealLinkWriterRecord,
    sealWriterName,
    signLinkTicket,
    signLinkWord,
} from '../src/drive/link-writer';
import { vouching, type LinkWriterFixture } from '../src/drive/link-writer-testkit';
import { linkKeyFrom } from '../src/drive/links';
import { recordStatement } from '../src/drive/signed-records';
import { encode } from '../src/primitives/keys';
import { mlDsa87Keypair } from '../src/primitives/pq-v3';
import { signBatch } from '../src/primitives/signature-batch';
import { signStatement } from '../src/primitives/signatures';

/*
 * The keys of a link that lets people edit as the web makes them, what its maker signed and what came
 * through it, for the Rust core to check and open (`crates/hushos-core/tests/link_writer_fixtures.rs`).
 * Writes `crates/hushos-core/fixtures/web-link-writer.json`; the core's mirror is
 * `examples/link_writer_fixtures.rs`. Regenerate both with `bun run fixtures:link-writer` at the root.
 * Every key is new each time.
 */
await sodium.ready;
const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const id = () => crypto.randomUUID().toUpperCase();

const at = { userId: id(), workspaceId: id(), nodeId: id(), linkId: id(), generation: 3 };
const record = { secret: random(32), token: random(32), fromPassword: random(32) };
const linkKey = await linkKeyFrom(record.secret, record.fromPassword);
const keys = await linkWritingKeys(linkKey, record.token, at);
const [ed25519, mlDsa] = [sodium.crypto_sign_keypair(), mlDsa87Keypair(random(32))];
const maker = { signingKey: ed25519.privateKey, mlDsaSecretKey: mlDsa.secretKey };
const said = { keyEpoch: 12, granterUserId: at.userId, granterKeyVersion: 5 };

const [settingsKey, areaKey, challenge, contentKey, envelope] = [32, 32, 32, 32, 300].map(
    random,
) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
const metadata = {
    workspaceId: at.workspaceId.toLowerCase(),
    nodeId: at.nodeId.toLowerCase(),
    kind: 'file' as const,
    metadataVersion: 7,
};
const statement = await recordStatement(
    { record: 'metadata', statement: metadata, envelope },
    { form: 'written', writer: keys.writer },
);
const batch = await signBatch([statement], keys.writer, keys.mlDsaSecretKey);
const version = { versionId: id(), objectId: id() };
const name = 'José 📁';

const area = { groupId: id(), areaKeyVersion: 6 };
const signed = {
    groupId: area.groupId.toLowerCase(),
    workspaceId: at.workspaceId.toLowerCase(),
    nodeId: at.nodeId.toLowerCase(),
    grantee: `link:${at.linkId.toLowerCase()}`,
    granteeKeyDigest: await linkKeysDigest(keys, at),
    role: 'editor' as const,
    granterUserId: at.userId.toLowerCase(),
    granterKeyVersion: 5,
    rosterVersion: 8,
};
const { record: itsOwn } = await vouching(signed);
if (!itsOwn.ok) throw new Error('A record as it was signed.');

const fixture: LinkWriterFixture = {
    at,
    linkKey: encode(linkKey),
    signingPublicKey: encode(keys.signingPublicKey),
    mlDsaPublicKey: encode(keys.mlDsaPublicKey),
    keysDigest: await linkKeysDigest(keys, at),
    word: {
        ...said,
        signature: encode(await signLinkWord({ ...at, ...said }, keys, maker)),
        signingPublicKey: encode(ed25519.publicKey),
        mlDsaPublicKey: encode(mlDsa.publicKey),
    },
    settingsKey: encode(settingsKey),
    record: {
        secret: encode(record.secret),
        token: encode(record.token),
        fromPassword: encode(record.fromPassword),
    },
    makerRecord: encode(await sealLinkWriterRecord(record, settingsKey, at)),
    family: {
        ...area,
        areaKey: encode(areaKey),
        signed,
        signedDigest: itsOwn.digest,
        record: encode(await sealFamilyLinkRecord(record, areaKey, { ...at, ...area })),
    },
    challenge: encode(challenge),
    ticket: encode(await signLinkTicket(keys, at, challenge)),
    metadata: {
        metadataVersion: metadata.metadataVersion,
        envelope: encode(envelope),
        signature: encode(await signStatement(statement, keys.signingKey)),
        latticeSignature: encode(batch.signature),
    },
    version,
    contentKey: encode(contentKey),
    name,
    nameEnvelope: encode(await sealWriterName(name, contentKey, { ...at, ...version })),
    noNameEnvelope: encode(await sealWriterName('', contentKey, { ...at, ...version })),
};
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/web-link-writer.json', import.meta.url),
    `${JSON.stringify(fixture, null, 4)}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/web-link-writer.json');
