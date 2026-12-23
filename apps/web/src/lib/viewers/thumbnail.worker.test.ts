// @vitest-environment node
import {
    BufferTarget,
    EncodedPacket,
    EncodedVideoPacketSource,
    Output,
    WebMOutputFormat,
} from 'mediabunny';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@/lib/viewers/pdf-assets', () => ({ pdfAssetOptions: () => ({}) }));
afterEach(() => vi.unstubAllGlobals());

const PACKET = 1024 * 1024;

/* A recording that doesn't say its length, which is read whole to find its frame. */
async function recording(packets: number) {
    const target = new BufferTarget();
    const output = new Output({ format: new WebMOutputFormat({ appendOnly: true }), target });
    const video = new EncodedVideoPacketSource('vp9');
    output.addVideoTrack(video);
    await output.start();
    const decoderConfig = { codec: 'vp09.00.10.08', codedWidth: 64, codedHeight: 48 };
    for (let at = 0; at < packets; at++)
        await video.add(new EncodedPacket(new Uint8Array(PACKET), 'key', at, 1), { decoderConfig });
    await output.finalize();
    return new Blob([target.buffer!]);
}

test('a video whose time is up is read no further for its picture', async () => {
    const file = await recording(60);
    let streamed = 0;
    let begun!: () => void;
    const reading = new Promise<void>((resolve) => (begun = resolve));
    const slice = file.slice.bind(file);
    file.slice = (start, end) => {
        const part = slice(start, end);
        let at = 0;
        // As a browser reads a file from disk: a piece at a time, as each is asked for.
        part.stream = () =>
            new ReadableStream<Uint8Array<ArrayBuffer>>({
                async pull(controller) {
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    const piece = await part.slice(at, at + 64 * 1024).arrayBuffer();
                    at += piece.byteLength;
                    streamed += piece.byteLength;
                    if (streamed > 2 * PACKET) begun();
                    if (piece.byteLength) controller.enqueue(new Uint8Array(piece));
                    if (at >= part.size) controller.close();
                },
            });
        return part;
    };
    const said: { id: number; blob?: Blob | null }[] = [];
    const scope = { postMessage: (message: { id: number }) => said.push(message) } as unknown as {
        onmessage: (event: { data: object }) => Promise<void>;
    };
    vi.stubGlobal('self', scope);
    vi.stubGlobal(
        'VideoDecoder',
        class {
            static isConfigSupported = async () => ({ supported: true });
        },
    );
    await import('./thumbnail.worker');
    const done = scope.onmessage({ data: { id: 1, kind: 'video', file, edge: 512, maxBytes: 1 } });
    await reading;
    await scope.onmessage({ data: { kind: 'stop', id: 1 } });
    await done;
    const then = streamed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(said.at(-1)).toMatchObject({ id: 1, blob: null });
    expect(streamed).toBeLessThan(file.size / 4);
    expect(streamed - then).toBeLessThan(PACKET);
});
