import { expect, test } from 'vitest';
import { keptOnce } from './kept-once';

/* A question whose answers come when the test says so. */
function asked() {
    const waiting: { resolve: (value: string) => void; reject: (error: Error) => void }[] = [];
    const ask = () =>
        new Promise<string>((resolve, reject) => {
            waiting.push({ resolve, reject });
        });
    return { waiting, ask };
}

test('two readers at once make one request, and later ones none', async () => {
    const { waiting, ask } = asked();
    const kept = keptOnce(ask);
    const both = Promise.all([kept.read(), kept.read()]);
    waiting[0]!.resolve('two GB');
    expect(await both).toEqual(['two GB', 'two GB']);
    expect(await kept.read()).toBe('two GB');
    expect(waiting).toHaveLength(1);
});

test('what the document brought is never asked for', async () => {
    const { waiting, ask } = asked();
    const kept = keptOnce(ask);
    kept.keep('two GB');
    expect(await kept.read()).toBe('two GB');
    expect(waiting).toHaveLength(0);
});

test('a request the document overtook does not replace its answer', async () => {
    const { waiting, ask } = asked();
    const kept = keptOnce(ask);
    const early = kept.read();
    kept.keep('two GB');
    waiting[0]!.resolve('one GB');
    expect(await early).toBe('two GB');
    expect(await kept.read()).toBe('two GB');
});

test('a failure is told to everyone waiting and the next reader asks again', async () => {
    const { waiting, ask } = asked();
    const kept = keptOnce(ask);
    const both = Promise.allSettled([kept.read(), kept.read()]);
    waiting[0]!.reject(new Error('offline'));
    expect((await both).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    const again = kept.read();
    waiting[1]!.resolve('two GB');
    expect(await again).toBe('two GB');
});
