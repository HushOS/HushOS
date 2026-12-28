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
 * `run` with its own copy of `inputs`, everything in which is changed as soon as it first waits. What it
 * gives has to be what it was asked, or a caller could have one thing checked and be told about another.
 * Bytes are handed as Node Buffers, whose `slice` is no copy. What is frozen stays as it is, and is handed
 * itself: nobody can change it, and an accepted member list is only that very object (trust/accepted.ts).
 */
export async function changedWhileAsked<Inputs extends unknown[], T>(
    inputs: Inputs,
    run: (...inputs: Inputs) => Promise<T>,
) {
    const own = inputs.map(copied) as Inputs;
    const pending = run(...own);
    own.forEach(change);
    return pending;
}
const isFixed = (value: unknown) =>
    typeof value !== 'object' ||
    value === null ||
    (!ArrayBuffer.isView(value) && Object.isFrozen(value));
function copied(value: unknown): unknown {
    if (isFixed(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (value instanceof Map) return new Map([...value].map(([key, of]) => [key, copied(of)]));
    if (value instanceof Set) return new Set(value);
    if (Array.isArray(value)) return value.map(copied);
    return Object.fromEntries(
        Object.entries(value as object).map(([key, of]) => [key, copied(of)]),
    );
}
function change(value: unknown): void {
    if (isFixed(value)) return;
    if (value instanceof Uint8Array) {
        for (const [at, byte] of value.entries()) value[at] = byte ^ 0xff;
        return;
    }
    if (value instanceof Map || value instanceof Set) {
        value.forEach(change);
        value.clear();
        return;
    }
    const fields = value as Record<string, unknown>;
    for (const [name, field] of Object.entries(fields)) {
        change(field);
        if (typeof field === 'number') fields[name] = field + 1;
        else if (typeof field === 'boolean') fields[name] = !field;
        else if (typeof field !== 'object') fields[name] = 'changed';
        // Another in its place, for who kept the one it was in alone.
        else fields[name] = field === null ? 'changed' : null;
    }
    if (Array.isArray(value)) value.length = 0;
}
