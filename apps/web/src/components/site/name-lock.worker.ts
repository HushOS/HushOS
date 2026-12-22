import { checkName, openMetadata, sealMetadata } from '@hushos/crypto/drive';
import type { NameLockAnswer, NameLockRequest } from '@/components/site/name-lock';

/*
 * The security page's file name, locked by the function the app locks every name with. In a worker
 * of its own, as the app's cryptography is: imported by a page, libsodium would land in the script
 * every page of the site loads.
 */

/* Made-up ids: an envelope is bound to its item, so sealing one needs an item to name. */
const ITEM = {
    workspaceId: '0192f2c7-0000-7000-8000-000000000001',
    nodeId: '0192f3a1-0000-7000-8000-000000000002',
    metadataVersion: 1,
};

const newKey = () => crypto.getRandomValues(new Uint8Array(32));
const answer = (message: NameLockAnswer) => postMessage(message);

/* The newest request: a guess stops as soon as anything newer arrives. */
let newest = 0;

/* Locks the name under a key made for it and thrown away: this page keeps none either. */
async function lock(id: number, name: string) {
    try {
        checkName(name);
    } catch (error) {
        // The app's own reason, as it would say it.
        return answer({ id, refused: (error as Error).message });
    }
    try {
        answer({
            id,
            envelope: await sealMetadata(
                { name, mime: null, size: null, modified: null },
                newKey(),
                ITEM,
            ),
        });
    } catch {
        // Nothing wrong with the name: the lock itself didn't start.
        answer({ id, failed: true });
    }
}

/*
 * Tries random keys on the envelope for five seconds, a few milliseconds at a time so a newer
 * request is heard, and says how many it tried and how long that took.
 */
async function guess(id: number, envelope: Uint8Array) {
    const start = performance.now();
    let tried = 0;
    let told = start;
    while (id === newest && performance.now() - start < 5_000) {
        const slice = performance.now();
        while (performance.now() - slice < 10) {
            try {
                await openMetadata(envelope, newKey(), ITEM);
            } catch (error) {
                // Only a key that didn't fit counts; anything else is ours to report.
                if (!(error instanceof Error && error.name === 'UnopenedError'))
                    return answer({ id, failed: true });
                tried++;
            }
        }
        if (performance.now() - told > 400) {
            told = performance.now();
            answer({ id, tried });
        }
        await new Promise((resolve) => setTimeout(resolve));
    }
    answer({ id, tried, seconds: (performance.now() - start) / 1_000 });
}

addEventListener('message', ({ data }: MessageEvent<NameLockRequest>) => {
    newest = data.id;
    if ('name' in data) void lock(data.id, data.name);
    if ('envelope' in data) void guess(data.id, data.envelope);
});
