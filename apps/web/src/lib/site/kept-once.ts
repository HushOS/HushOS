/*
 * One answer that holds for as long as the page does: given (`keep`), or asked for once. Two readers
 * at the same time share a request, and a failed one is asked again by the next.
 */
export function keptOnce<T>(ask: () => Promise<T>) {
    let held: { value: T } | null = null;
    let asking: Promise<T> | null = null;
    return {
        keep(value: T) {
            held = { value };
        },
        read(): Promise<T> {
            if (held) return Promise.resolve(held.value);
            asking ??= ask()
                .then((value) => {
                    held ??= { value };
                    return held.value;
                })
                .finally(() => {
                    asking = null;
                });
            return asking;
        },
    };
}
