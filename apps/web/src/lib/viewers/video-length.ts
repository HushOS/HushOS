/*
 * How long a video plays, in seconds, as a player shows it: to the end of whichever of its tracks ends
 * last. From what the container says of itself where it does, else from the packets at its end. An
 * unindexed recording has to be read whole for that, so this stops after LENGTH_READ_MAX bytes and
 * then the length isn't known: null.
 */
export const LENGTH_READ_MAX = 8 * 1024 * 1024;

export async function videoLength(file: Blob, stop?: AbortSignal): Promise<number | null> {
    const { ALL_FORMATS, CustomSource, Input, MPEG_TS } = await import('mediabunny');
    let left = LENGTH_READ_MAX;
    const input = new Input({
        formats: ALL_FORMATS,
        source: new CustomSource({
            getSize: () => file.size,
            prefetchProfile: 'fileSystem',
            read: async (start, end) => {
                left -= end - start;
                if (left < 0 || stop?.aborted) throw new Error('Read enough.');
                return new Uint8Array(await file.slice(start, end).arrayBuffer());
            },
            handleUnhandledError: () => {},
        }),
    });
    try {
        const said = await input.getDurationFromMetadata();
        if (said !== null) return said;
        const end = await input.computeDuration();
        // A transport stream's clock starts anywhere; every other container's starts with its first moment.
        if ((await input.getFormat()) !== MPEG_TS) return end;
        return end - (await input.getFirstTimestamp());
    } catch {
        return null;
    } finally {
        input.dispose();
    }
}
