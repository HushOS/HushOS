import { DriveApiError } from '@hushos/drive/api';
import { expect, test } from 'vitest';
import { Deciding, orUnknown } from './deciding';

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

const refused = () => new DriveApiError('Sign in again.', 'forbidden', 401);

test('a refused session is thrown on: it is not an answer that can’t be had', async () => {
    const deciding = new Deciding();
    // Either of the two lookups, whatever the other says.
    for (const lookups of [
        () => [orUnknown(Promise.reject(refused())), orUnknown(Promise.resolve('only you'))],
        () => [
            orUnknown(Promise.reject(new Error('offline'))),
            orUnknown(Promise.reject(refused())),
        ],
    ]) {
        await expect(deciding.ask(() => Promise.all(lookups()))).rejects.toThrow('Sign in again.');
        expect(deciding.pending).toBe(false);
    }
    // Any other refusal of one lookup leaves the other's answer.
    const gone = new DriveApiError('Not found.', 'not-found', 404);
    expect(
        await deciding.ask(() =>
            Promise.all([orUnknown(Promise.reject(gone)), orUnknown(Promise.resolve('listed'))]),
        ),
    ).toEqual([null, 'listed']);
});

test('a refusal that comes after a close does nothing, and the next question’s stands', async () => {
    const deciding = new Deciding();
    const late = answers<string>();
    const saving = deciding.ask(() => late.promise);
    deciding.letGo();
    const next = answers<string>();
    const again = deciding.ask(() => next.promise);
    late.reject(refused());
    expect(await saving).toBeUndefined();
    expect(deciding.pending).toBe(true);
    next.resolve('shared');
    expect(await again).toBe('shared');
});
