import { openMetadata, sealMetadata } from '@hushos/crypto/drive';

/*
 * The security page's file name, locked by the function the app locks every name with. Loaded only
 * when someone touches the demo: it brings the cryptography with it.
 */

/* Made-up ids: an envelope is bound to its item, so sealing one needs an item to name. */
const ITEM = {
    workspaceId: '0192f2c7-0000-7000-8000-000000000001',
    nodeId: '0192f3a1-0000-7000-8000-000000000002',
    metadataVersion: 1,
};

const newKey = () => crypto.getRandomValues(new Uint8Array(32));

/* Locks the name under a key made for it and thrown away: this page keeps none either. */
export function lockName(name: string) {
    return sealMetadata({ name, mime: null, size: null, modified: null }, newKey(), ITEM);
}

/*
 * Tries random keys on the envelope for five seconds, a few milliseconds at a time so the page
 * stays usable, and says how many it tried and how long that took.
 */
export async function guessKeys(
    envelope: Uint8Array,
    { signal, onCount }: { signal: AbortSignal; onCount: (tried: number) => void },
) {
    const start = performance.now();
    let tried = 0;
    let told = start;
    while (!signal.aborted && performance.now() - start < 5_000) {
        const slice = performance.now();
        while (performance.now() - slice < 10) {
            try {
                await openMetadata(envelope, newKey(), ITEM);
            } catch (error) {
                // Only a key that didn't fit counts; anything else is ours to report.
                if (!(error instanceof Error && error.name === 'UnopenedError')) throw error;
                tried++;
            }
        }
        if (performance.now() - told > 400) {
            told = performance.now();
            onCount(tried);
        }
        await new Promise((resolve) => setTimeout(resolve));
    }
    return { tried, seconds: (performance.now() - start) / 1_000 };
}
