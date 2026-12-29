import { writeFile } from 'node:fs/promises';
import {
    addFilesKeys,
    addFilesPass,
    addFilesPin,
    addFilesSecret,
    generateAddFilesSeed,
    sealAddFilesBox,
    sealDrop,
    sealLinkTitle,
    sealMakerRecord,
    sentFileIds,
} from '../src/drive/add-files';
import type { AddFilesFixture } from '../src/drive/add-files-testkit';
import { generateLinkSalt, linkKeyFrom, passwordKey } from '../src/drive/links';
import { encode } from '../src/primitives/keys';

/*
 * A link that lets people add files as the web makes it, with two files sent through it, for the Rust
 * core to open (`crates/hushos-core/tests/add_files_fixtures.rs`). Writes
 * `crates/hushos-core/fixtures/web-add-files.json`; the core's mirror is
 * `examples/add_files_fixtures.rs`. Regenerate both with `bun run fixtures:add-files` at the root.
 * Every key is new each time.
 */
const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const id = () => crypto.randomUUID().toUpperCase();

const maker = { userId: id(), workspaceId: id(), nodeId: id(), linkId: id(), generation: 3 };
const { workspaceId, linkId } = maker;
const [settingsKey, token, salt] = [random(32), random(32), generateLinkSalt()];
const { seed, blind } = generateAddFilesSeed();
const { publicKeys } = await addFilesKeys(seed, linkId);
const family = { groupId: id(), groupKeyVersion: 7, groupKeyDigest: encode(random(32)) };
const pin = await addFilesPin(linkId, family);
const secret = await addFilesSecret({ blind, pin }, publicKeys, maker);
const password = 'Steuer für Jose\u0301';
const fromPassword = await passwordKey(password, salt);
const linkKey = await linkKeyFrom(secret, fromPassword);
const title = 'Papers for 2026 📁';

const drops: AddFilesFixture['drops'] = [];
for (const [plaintextSize, thumbnailBytes, details] of [
    [
        5_000_000_000,
        1234,
        {
            name: 'Quittung “März” 📁.pdf',
            mime: 'application/pdf',
            modified: '2026-12-01T09:00:00.000Z',
            from: 'José',
        },
    ],
    [0, 0, { name: 'a'.repeat(255), mime: null, modified: null, from: null }],
] as const) {
    const context = { workspaceId, linkId, dropId: id(), objectId: id() };
    const contentKey = random(32);
    const record = { contentKey, plaintextSize, thumbnailBytes };
    const drop = await sealDrop(record, details, publicKeys, context);
    drops.push({
        context,
        contentKey: encode(contentKey),
        plaintextSize,
        thumbnailBytes,
        details,
        ...(await sentFileIds(seed, context)),
        keyEnvelope: encode(drop.keyEnvelope),
        bodyEnvelope: encode(drop.bodyEnvelope),
    });
}

const fixture: AddFilesFixture = {
    maker,
    family,
    pin: encode(pin),
    settingsKey: encode(settingsKey),
    seed: encode(seed),
    blind: encode(blind),
    token: encode(token),
    password,
    salt: encode(salt),
    fromPassword: encode(fromPassword),
    publicKeys: encode(publicKeys),
    secret: encode(secret),
    linkKey: encode(linkKey),
    pass: encode(await addFilesPass(linkKey, linkId)),
    box: encode(await sealAddFilesBox({ blind, pin }, publicKeys, linkKey, maker)),
    title,
    titleEnvelope: encode(await sealLinkTitle(title, linkKey, maker)),
    noTitleEnvelope: encode(await sealLinkTitle('', linkKey, maker)),
    makerRecord: encode(
        await sealMakerRecord({ seed, blind, token, fromPassword, pin }, settingsKey, maker),
    ),
    drops,
};
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/web-add-files.json', import.meta.url),
    `${JSON.stringify(fixture, null, 4)}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/web-add-files.json');
