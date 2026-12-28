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

/*
 * `run` with its own copy of `inputs`, every byte, number, word and flag of which is changed as soon as it
 * first waits. What it gives has to be what it was asked, or a caller could have one thing checked and be
 * told about another.
 */
export async function changedWhileAsked<Inputs extends unknown[], T>(
    inputs: Inputs,
    run: (...inputs: Inputs) => Promise<T>,
) {
    const own = structuredClone(inputs);
    const pending = run(...own);
    change(own);
    return pending;
}
function change(value: object) {
    if (value instanceof Uint8Array) {
        for (const [at, byte] of value.entries()) value[at] = byte ^ 0xff;
        return;
    }
    const fields = value as Record<string, unknown>;
    for (const [name, field] of Object.entries(fields)) {
        if (typeof field === 'object' && field) change(field);
        else if (typeof field === 'number') fields[name] = field + 1;
        else if (typeof field === 'string') fields[name] = 'changed';
        else if (typeof field === 'boolean') fields[name] = !field;
    }
}
