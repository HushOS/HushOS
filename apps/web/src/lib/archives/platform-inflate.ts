/*
 * Whether this runtime's raw deflate decoder refuses bytes after the end of a stream, as browsers
 * and Node 24 do and Node 22 doesn't: an empty final block (03 00) and one byte more. Asked once
 * per DecompressionStream, since what platformInflates decides depends on it.
 */
const strictness = new WeakMap<object, Promise<boolean>>();
function refusesTrailing(Decoder: typeof DecompressionStream) {
    let known = strictness.get(Decoder);
    if (!known) {
        known = (async () => {
            const stream = new Decoder('deflate-raw');
            const writer = stream.writable.getWriter();
            const reader = stream.readable.getReader();
            const draining = (async () => {
                while (!(await reader.read()).done);
            })();
            try {
                await writer.write(Uint8Array.of(3, 0, 0));
                await writer.close();
                await draining;
                return false;
            } catch {
                void draining.catch(() => {});
                return true;
            }
        })().catch(() => false);
        strictness.set(Decoder, known);
    }
    return known;
}

/*
 * Whether raw deflate can go through the runtime's own decoder: it has one, and it refuses bytes
 * after the end, as the core does. A zip's entries (zip-archive.ts) and a tar.gz's end check
 * (tar-archive.ts) use it only then.
 */
export async function platformInflates() {
    return (
        typeof DecompressionStream === 'function' && (await refusesTrailing(DecompressionStream))
    );
}
