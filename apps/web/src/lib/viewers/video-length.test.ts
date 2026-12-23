// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    BufferTarget,
    EncodedAudioPacketSource,
    EncodedPacket,
    EncodedVideoPacketSource,
    MkvOutputFormat,
    Mp4OutputFormat,
    Output,
    WebMOutputFormat,
    type OutputFormat,
} from 'mediabunny';
import { expect, test } from 'vitest';
import { LENGTH_READ_MAX, videoLength } from './video-length';

const FRAME = 0.5;

/* A clip of a picture track and a longer sound track, in seconds, each packet `bytes` long. */
async function clip(
    format: OutputFormat,
    {
        picture,
        sound,
        from = 0,
        bytes = 40,
    }: Record<'picture' | 'sound', number> & {
        from?: number;
        bytes?: number;
    },
) {
    const target = new BufferTarget();
    const output = new Output({ format, target });
    const video = new EncodedVideoPacketSource('vp9');
    const audio = new EncodedAudioPacketSource('opus');
    output.addVideoTrack(video);
    output.addAudioTrack(audio);
    await output.start();
    const packet = (at: number) =>
        new EncodedPacket(new Uint8Array(bytes).fill(7), 'key', at, FRAME);
    const videoConfig = { codec: 'vp09.00.10.08', codedWidth: 64, codedHeight: 48 };
    const audioConfig = { codec: 'opus', sampleRate: 48_000, numberOfChannels: 1 };
    for (let at = 0; at < sound; at += FRAME) {
        if (at >= from && at < from + picture)
            await video.add(packet(at), { decoderConfig: videoConfig });
        await audio.add(packet(at), { decoderConfig: audioConfig });
    }
    await output.finalize();
    return new Blob([target.buffer!]);
}

/* The same file, counting what is read of it. */
function counted(file: Blob) {
    const read = { bytes: 0 };
    const slice = file.slice.bind(file);
    file.slice = (start = 0, end = file.size) => {
        read.bytes += end - start;
        return slice(start, end);
    };
    return { file, read };
}

test('a video plays to the end of its last track, not only as long as its picture', async () => {
    const formats = [new Mp4OutputFormat(), new MkvOutputFormat()];
    for (const format of formats) {
        const ends = await clip(format, { picture: 1, sound: 6 });
        expect(await videoLength(ends)).toBeCloseTo(6, 1);
        const starts = await clip(format, { picture: 1, sound: 6, from: 5 });
        expect(await videoLength(starts)).toBeCloseTo(6, 1);
    }
});

test('a transport stream plays from where its clock starts', async () => {
    const at = join(import.meta.dirname, '../../../../../e2e/fixtures/media/clip.m2ts');
    const length = await videoLength(new Blob([readFileSync(at)]));
    // Its last moment is at 3.6 seconds.
    expect(length).toBeGreaterThan(1.9);
    expect(length).toBeLessThan(2.2);
});

test('a recording that doesn’t say its length is read for it, but never for more than a few MB', async () => {
    const unindexed = () => new WebMOutputFormat({ appendOnly: true });
    expect(await videoLength(await clip(unindexed(), { picture: 3, sound: 4 }))).toBeCloseTo(4, 1);
    const { file, read } = counted(
        await clip(unindexed(), { picture: 12, sound: 12, bytes: 1024 * 1024 }),
    );
    expect(file.size).toBeGreaterThan(2 * LENGTH_READ_MAX);
    expect(await videoLength(file)).toBe(null);
    expect(read.bytes).toBeGreaterThan(0);
    expect(read.bytes).toBeLessThanOrEqual(LENGTH_READ_MAX);
});

test('a long video that says its length is read at its header only', async () => {
    const { file, read } = counted(
        await clip(new Mp4OutputFormat(), { picture: 12, sound: 12, bytes: 1024 * 1024 }),
    );
    expect(await videoLength(file)).toBeCloseTo(12, 1);
    expect(read.bytes).toBeLessThan(1024 * 1024);
});

test('nothing is read once nobody waits, and what is no video has no length', async () => {
    const { file, read } = counted(await clip(new Mp4OutputFormat(), { picture: 1, sound: 1 }));
    const stop = new AbortController();
    stop.abort();
    expect(await videoLength(file, stop.signal)).toBe(null);
    expect(read.bytes).toBe(0);
    expect(await videoLength(new Blob(['export type A = 1;\n'.repeat(400)]))).toBe(null);
});
