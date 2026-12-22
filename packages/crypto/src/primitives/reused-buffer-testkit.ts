import { vi } from 'vitest';

/*
 * A caller that uses its buffer again while a hash is awaited: `buffer`, which holds `first`, holds `next`
 * as soon as anything was hashed. It is a Node Buffer, whose `slice` is no copy.
 */
export async function reusedWhileHashing<T>(
    first: Uint8Array,
    next: Uint8Array,
    run: (buffer: Uint8Array) => Promise<T>,
) {
    if (first.length !== next.length) throw new Error('The buffer holds one after the other.');
    const buffer = Buffer.from(first);
    const real = crypto.subtle.digest.bind(crypto.subtle);
    let swapped = false;
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (name, data) => {
        const hash = await real(name, data);
        buffer.set(next);
        swapped = true;
        return hash;
    });
    try {
        const result = await run(buffer);
        if (!swapped) throw new Error('Nothing was hashed.');
        return result;
    } finally {
        spy.mockRestore();
    }
}
