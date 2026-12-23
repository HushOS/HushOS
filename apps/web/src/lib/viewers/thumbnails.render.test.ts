import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/* What is asked of the worker for a file about to be uploaded, and what becomes of its answers. */

vi.mock('@/lib/auth/auth-client', () => ({ authClient: {} }));
vi.mock('@/lib/drive/drive-api', () => ({ driveApi: {} }));
vi.mock('@/lib/drive/transfers/downloads', () => ({ downloads: {} }));
vi.mock('@/lib/drive/transfers/download-sinks', () => ({ downloadWorker: {} }));

type Asked = { id: number; kind: string };
const asked: Asked[] = [];
let answer: (data: object) => void;
class FakeWorker {
    onmessage: ((event: { data: object }) => void) | null = null;
    constructor() {
        answer = (data) => this.onmessage!({ data });
    }
    postMessage(message: Asked) {
        asked.push(message);
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    asked.length = 0;
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

async function render(name: string, type: string) {
    const { renderThumbnail } = await import('./thumbnails');
    const made = renderThumbnail(new File(['x'], name, { type }), type || null);
    await vi.advanceTimersByTimeAsync(0);
    return made;
}

test('a video the viewer doesn’t show is asked for its length alone', async () => {
    for (const [name, type] of [
        ['CLIP.MTS', 'video/mp2t'],
        ['film.mkv', ''],
    ] as const) {
        const made = render(name, type);
        await vi.waitFor(() => expect(asked.at(-1)?.kind).toBe('length'));
        const { id } = asked.at(-1)!;
        answer({ id, length: 83.4 });
        answer({ id, blob: null });
        expect(await made).toEqual({ picture: null, lengthMs: 83_400 });
        asked.length = 0;
    }
    expect(await render('notes.txt', 'text/plain')).toBe(null);
    expect(asked).toEqual([]);
});

test('out of time, the worker is told to stop, and the length it had read is kept', async () => {
    const made = render('film.mkv', '');
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    const { id } = asked[0]!;
    answer({ id, length: 5 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(asked.at(-1)).toEqual({ kind: 'stop', id });
    expect(await made).toEqual({ picture: null, lengthMs: 5000 });
});
