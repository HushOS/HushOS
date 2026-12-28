import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { hushosAnswers } from './reach';

/* What counts as HushOS answering: only that ends an outage, and anything else that says so would end uploads for good. */

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const health = { service: 'hushos-api', status: 'ok' };
const answers = (response: () => Response | Promise<Response>) =>
    hushosAnswers(async () => response());

describe('it is there', () => {
    test('by its own word', async () => {
        expect(await answers(() => Response.json(health))).toBe(true);
    });
    test.each([403, 429, 500, 502, 503])(
        'in trouble, or behind what refuses (%i)',
        async (status) => {
            expect(await answers(() => new Response('<h1>No</h1>', { status }))).toBe(true);
        },
    );
});

describe('it is not', () => {
    test('a Wi-Fi’s sign-in page in its place', async () => {
        const page = '<!doctype html><title>Welcome to the café</title>';
        await expect(answers(() => new Response(page))).rejects.toThrow();
        expect(await answers(() => Response.json({ status: 'ok' }))).toBe(false);
        expect(await answers(() => new Response(page, { status: 511 }))).toBe(false);
    });
    test('sent elsewhere: not followed there', async () => {
        const elsewhere = { type: 'opaqueredirect', status: 0, ok: false } as Response;
        expect(await answers(() => elsewhere)).toBe(false);
    });
});

test('it is asked afresh, sends nothing of the account, and gives up in time', async () => {
    let init: RequestInit | undefined;
    vi.useRealTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    void hushosAnswers(async (_url, options) => {
        init = options;
        return Response.json(health);
    });
    expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'manual' });
    expect(timeout.mock.calls[0]![0]).toBeLessThanOrEqual(10_000);
    expect(init!.signal).toBe(timeout.mock.results[0]!.value);
});
