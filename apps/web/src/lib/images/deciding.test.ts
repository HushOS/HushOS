import { expect, test } from 'vitest';
import { Deciding } from './deciding';

/*
 * A save that asks the server first must not go ahead once the person did something else: closed the
 * editor, locked, or saved again. Whatever the late answer is, it does nothing.
 */

const answers = <T>() => Promise.withResolvers<T>();

test('an answer that comes after a close does nothing', async () => {
    const deciding = new Deciding();
    const late = answers<string>();
    const saving = deciding.ask(() => late.promise);
    expect(deciding.pending).toBe(true);
    expect(deciding.letGo()).toBe(true);
    late.resolve('only you');
    expect(await saving).toBeUndefined();
    // Nothing is waited for any more, so a close has a save to wait for or nothing.
    expect(deciding.letGo()).toBe(false);
});

test('a second save’s answer counts, not the first’s, whichever comes last', async () => {
    const deciding = new Deciding();
    const [first, second] = [answers<string>(), answers<string>()];
    const one = deciding.ask(() => first.promise);
    const two = deciding.ask(() => second.promise);
    second.resolve('shared');
    expect(await two).toBe('shared');
    first.resolve('only you');
    expect(await one).toBeUndefined();
});

test('no answer is null, not a save', async () => {
    const deciding = new Deciding();
    expect(await deciding.ask(() => Promise.reject(new Error('offline')))).toBeNull();
    expect(deciding.pending).toBe(false);
});
