import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decode, encode } from '../primitives/keys';
import {
    addFilesKeys,
    addFilesPass,
    addFilesPin,
    addFilesSecret,
    openAddFilesBox,
    openDrop,
    openLinkTitle,
    openMakerRecord,
    openRecordsSeed,
    sentFileIds,
} from './add-files';
import type { AddFilesBefore, AddFilesFixture } from './add-files-testkit';
import { linkKeyFrom, passwordKey } from './links';

const read = <T = AddFilesFixture>(path: string) =>
    JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as T;

/* A phone's link that a browser can't open, or a file sent from a browser that a phone can't, is a lost file. */
describe.each([
    ['core', read('../__fixtures__/core-add-files.json')],
    ['web', read('../../../../crates/hushos-core/fixtures/web-add-files.json')],
])('a link that takes files, as the %s made it', (_, link) => {
    const { maker } = link;

    it('has the keys, the address and the pass its seed, blind and password make here', async () => {
        const { publicKeys } = await addFilesKeys(decode(link.seed), maker.linkId);
        expect(encode(publicKeys)).toBe(link.publicKeys);
        const pin = await addFilesPin(maker.linkId, link.family);
        expect(encode(pin)).toBe(link.pin);
        const parts = { blind: decode(link.blind), pin };
        const secret = await addFilesSecret(parts, publicKeys, maker);
        expect(encode(secret)).toBe(link.secret);
        const fromPassword = await passwordKey(link.password, decode(link.salt));
        expect(encode(fromPassword)).toBe(link.fromPassword);
        const linkKey = await linkKeyFrom(secret, fromPassword);
        expect(encode(linkKey)).toBe(link.linkKey);
        expect(encode(await addFilesPass(linkKey, maker.linkId))).toBe(link.pass);
    });

    it('opens for a visitor', async () => {
        const linkKey = decode(link.linkKey);
        const publicKeys = await openAddFilesBox(
            decode(link.box),
            decode(link.secret),
            linkKey,
            maker,
        );
        expect(encode(publicKeys)).toBe(link.publicKeys);
        expect(await openLinkTitle(decode(link.titleEnvelope), linkKey, maker)).toBe(link.title);
        expect(await openLinkTitle(decode(link.noTitleEnvelope), linkKey, maker)).toBe('');
    });

    it('gives its maker their record and what was sent', async () => {
        const record = await openMakerRecord(
            decode(link.makerRecord),
            decode(link.settingsKey),
            maker,
        );
        expect(Object.values(record).map(encode)).toEqual([
            link.seed,
            link.blind,
            link.token,
            link.fromPassword,
            link.pin,
        ]);
        const keys = await addFilesKeys(record.seed, maker.linkId);
        expect(link.drops).toHaveLength(2);
        for (const drop of link.drops) {
            const envelopes = {
                keyEnvelope: decode(drop.keyEnvelope),
                bodyEnvelope: decode(drop.bodyEnvelope),
            };
            expect(await openDrop(envelopes, keys, drop.context)).toEqual({
                record: {
                    contentKey: decode(drop.contentKey),
                    plaintextSize: drop.plaintextSize,
                    thumbnailBytes: drop.thumbnailBytes,
                },
                details: drop.details,
            });
            const { node, version } = drop;
            expect(await sentFileIds(record.seed, drop.context)).toEqual({ node, version });
        }
    });
});

describe.each(
    read<AddFilesBefore[]>('../../../../crates/hushos-core/fixtures/add-files-before.json'),
)(
    'a maker’s record from before there were pins, as the $madeBy sealed it',
    ({ maker, settingsKey, makerRecord, seed, blind, token, drops }) => {
        it('opens the file that waits, and is no record for anything else', async () => {
            const own = [decode(makerRecord), decode(settingsKey), maker] as const;
            const opened = await openRecordsSeed(...own);
            expect(opened).toEqual({
                seed: decode(seed),
                blind: decode(blind),
                token: decode(token),
                pin: new Uint8Array(32),
            });
            const { context, details, ...drop } = drops[0]!;
            const sealed = {
                keyEnvelope: decode(drop.keyEnvelope),
                bodyEnvelope: decode(drop.bodyEnvelope),
            };
            const keys = await addFilesKeys(opened.seed, maker.linkId);
            expect((await openDrop(sealed, keys, context)).details).toEqual(details);
            await expect(openMakerRecord(...own)).rejects.toThrow('keys could not be opened');
        });
    },
);
