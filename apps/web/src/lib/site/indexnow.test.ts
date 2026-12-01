import { describe, expect, test } from 'vitest';
import { indexnowKeyFile } from './indexnow';

// A made-up key in the shape `openssl rand -hex 16` gives.
const KEY = '5f1c0b9e7a2d4c8e93b6a1f0d7e24c58';

describe('IndexNow key file', () => {
    test('the configured name answers with the key, uncached', async () => {
        const response = indexnowKeyFile(KEY, KEY);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(KEY);
        expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
        expect(response.headers.get('cache-control')).toBe('no-store');
    });

    test('any other name is a 404 that never carries the key', async () => {
        for (const name of [
            'indexnow',
            'robots',
            KEY.toUpperCase(),
            KEY.slice(0, -1),
            `${KEY}0`,
            ` ${KEY}`,
            '',
        ]) {
            const response = indexnowKeyFile(name, KEY);
            expect(response.status, name).toBe(404);
            expect(response.headers.get('cache-control'), name).toBe('no-store');
            expect(await response.text(), name).not.toContain(KEY);
        }
    });

    test('with no key set, no name answers, the empty one included', () => {
        expect(indexnowKeyFile('', undefined).status).toBe(404);
        expect(indexnowKeyFile(KEY, undefined).headers.get('cache-control')).toBe('no-store');
        expect(indexnowKeyFile(KEY, undefined).status).toBe(404);
        expect(indexnowKeyFile('undefined', undefined).status).toBe(404);
    });
});
