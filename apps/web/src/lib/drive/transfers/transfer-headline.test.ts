import { describe, expect, test } from 'vitest';
import { doneLine, transferHeadline, waitsForKeyChange } from './transfer-headline';

const up = (status: string, waitingFor: string | null = null) =>
    ({ status, waitingFor }) as Parameters<typeof waitsForKeyChange>[0];
const KEYS = 'Updating this folder…';

describe('the transfers headline', () => {
    test('an upload waiting for a key change is never said as uploading', () => {
        // Between its pauses the engine counts it as working; the headline must not.
        for (const status of ['preparing', 'completing'])
            expect(
                transferHeadline({
                    uploads: [up(status, KEYS)],
                    downloads: [],
                    downloadsActive: 0,
                    offline: false,
                }),
            ).toMatchObject({
                title: '1 file waiting for a folder update',
                mode: 'waiting',
                moving: 0,
            });
        expect(
            transferHeadline({
                uploads: [up('preparing', KEYS), up('completing', KEYS)],
                downloads: [],
                downloadsActive: 0,
                offline: true,
            }).title,
        ).toBe('2 files waiting for a folder update');
    });

    test('copies that only wait for others to be read are said to wait, not to be finished', () => {
        const title = (uploads: ReturnType<typeof up>[]) =>
            transferHeadline({ uploads, downloads: [], downloadsActive: 0, offline: false }).title;
        expect(title([up('queued'), up('queued'), up('done')])).toBe('2 files waiting');
        expect(title([up('queued'), up('paused')])).toBe('1 paused');
        // Its bytes being opened, it isn't paused: there is nothing to resume.
        const opening = { ...up('paused'), opening: true };
        expect(title([opening, up('queued')])).toBe('2 files waiting');
        expect(title([opening, up('paused')])).toBe('1 paused');
    });

    test('what moves beside a waiting upload leads, counted without it', () => {
        expect(
            transferHeadline({
                uploads: [up('preparing', KEYS), up('uploading')],
                downloads: [],
                downloadsActive: 0,
                offline: false,
            }),
        ).toMatchObject({ title: 'Uploading 1 file', mode: 'moving', uploading: 1, waiting: 1 });
        expect(
            transferHeadline({
                uploads: [up('preparing', KEYS)],
                downloads: [{ status: 'downloading' }],
                downloadsActive: 1,
                offline: false,
            }),
        ).toMatchObject({ title: 'Downloading 1 file', moving: 1 });
    });

    test('a key change that has finished leaves an upload like any other', () => {
        // Sending or settled, a left-over reason no longer holds it back.
        expect(waitsForKeyChange(up('uploading', KEYS))).toBe(false);
        expect(waitsForKeyChange(up('done', KEYS))).toBe(false);
        expect(waitsForKeyChange(up('preparing'))).toBe(false);
        expect(
            transferHeadline({
                uploads: [up('preparing')],
                downloads: [],
                downloadsActive: 0,
                offline: true,
            }).title,
        ).toBe('Waiting for a connection');
    });

    test('what was cancelled is neither finished nor still to come', () => {
        const settled = (...uploads: string[]) => ({
            ...transferHeadline({
                uploads: uploads.map((status) => up(status)),
                downloads: [],
                downloadsActive: 0,
                offline: false,
            }),
            line: doneLine(uploads.map((status) => ({ status }))),
        });
        expect(settled('cancelled')).toMatchObject({
            title: '1 transfer cancelled',
            mode: 'cancelled',
            line: null,
        });
        expect(settled('cancelled', 'cancelled', 'cancelled').title).toBe('3 transfers cancelled');
        expect(settled('done', 'cancelled', 'done')).toMatchObject({
            title: '2 files uploaded',
            mode: 'done',
            line: null,
        });
        // One that failed is what to look at, whatever was cancelled beside it, and how many made it still says something.
        expect(settled('failed', 'cancelled')).toMatchObject({
            title: '1 transfer didn’t finish',
            mode: 'failed',
            line: '0 of 1 file',
        });
        expect(settled('failed', 'cancelled', 'done').line).toBe('1 of 2 files');
    });
});
