import { S3ServiceException } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
    digests,
    fakeStore,
    type Behaviour,
    type Refusal,
    type SentPart,
} from '../test/fake-store';
import {
    browsersMaySend,
    sweepTrials,
    TRIAL_PREFIX,
    tryForms,
    Unanswered,
    type StoreForm,
} from './part-check';
import type { ObjectStore } from './storage';

/*
 * What is made of a store's answers, by one that gives each of them on demand. What Garage does is asked of it in
 * part-check.store.test.ts.
 */
const wrong = { status: 400, code: 'BadDigest' };
/* Whether a part comes with this header, and it isn't what its bytes are. */
const differs = (name: keyof ReturnType<typeof digests>, { headers, body }: SentPart) =>
    headers[name] !== undefined && headers[name] !== digests(body)[name];
const checks =
    (...names: (keyof ReturnType<typeof digests>)[]) =>
    (part: SentPart) =>
        names.some((name) => differs(name, part)) ? wrong : undefined;

let fake: Awaited<ReturnType<typeof fakeStore>> | undefined;
afterEach(async () => {
    await fake?.close();
    fake = undefined;
});
async function asked(behaviour: Behaviour, set: StoreForm | 'auto' = 'auto') {
    fake = await fakeStore(behaviour);
    return tryForms(fake.store, set, new AbortController().signal);
}

/* Says this to the first part whose bytes aren't those of its checksum, and refuses each after it. */
function once(refusal: Refusal): Behaviour {
    let said = false;
    return {
        part: (part) => {
            if (!differs('x-amz-checksum-sha256', part)) return undefined;
            if (said) return wrong;
            said = true;
            return refusal;
        },
    };
}

describe('the form that is taken', () => {
    test.each<[string, Behaviour, string]>([
        [
            'all three are held to: the first',
            { part: checks('x-amz-checksum-sha256', 'x-amz-content-sha256', 'content-md5') },
            'sha256-checksum',
        ],
        [
            'as AWS: the algorithm named when the upload opens, and each checksum said again at the end',
            {
                part: (part) =>
                    part.headers['x-amz-checksum-sha256'] && !part.sha256
                        ? { status: 400, code: 'InvalidRequest' }
                        : checks('x-amz-checksum-sha256')(part),
                complete: ({ xml, sha256 }) =>
                    sha256 && !xml.includes('<ChecksumSHA256>')
                        ? { status: 400, code: 'InvalidPart' }
                        : undefined,
            },
            'sha256-checksum',
        ],
        [
            'as R2: 501 for the first',
            {
                part: (part) =>
                    part.headers['x-amz-checksum-sha256']
                        ? { status: 501, code: 'NotImplemented' }
                        : checks('x-amz-content-sha256', 'content-md5')(part),
            },
            'sha256-payload',
        ],
        [
            'an algorithm it won’t open an upload with',
            {
                create: ({ sha256 }) => (sha256 ? { status: 501 } : undefined),
                part: checks('x-amz-content-sha256'),
            },
            'sha256-payload',
        ],
        ['only MD5 is looked at', { part: checks('content-md5') }, 'md5'],
        [
            'the first is held to, but no such upload can be finished',
            {
                part: checks('x-amz-checksum-sha256', 'content-md5'),
                complete: ({ sha256 }) => (sha256 ? { status: 400 } : undefined),
            },
            'md5',
        ],
        ['whatever is sent is taken', {}, 'none'],
        ['wrong bytes are refused, but not every time', once(undefined), 'none'],
        [
            'the bytes are looked at, but an address is good without its header',
            {
                loose: 'missing',
                part: checks('x-amz-checksum-sha256', 'x-amz-content-sha256', 'content-md5'),
            },
            'none',
        ],
        [
            'the bytes are looked at, but an address is good with another header',
            {
                loose: 'changed',
                part: checks('x-amz-checksum-sha256', 'x-amz-content-sha256', 'content-md5'),
            },
            'none',
        ],
        [
            'as an address that ran out, whenever the bytes are wrong: no app could tell',
            {
                part: (part) =>
                    differs('x-amz-checksum-sha256', part)
                        ? { status: 403, code: 'AccessDenied' }
                        : checks('x-amz-content-sha256')(part),
            },
            'sha256-payload',
        ],
        [
            'a header it knows is refused whatever the bytes are',
            {
                part: ({ headers }) =>
                    Object.keys(headers).some((name) => name in digests(Buffer.of()))
                        ? { status: 400 }
                        : undefined,
            },
            'none',
        ],
    ])('%s', async (_store, behaviour, form) => {
        expect(await asked(behaviour)).toBe(form);
        expect(fake!.left()).toBe(0);
        expect(fake!.seen.every((key) => key.startsWith(TRIAL_PREFIX))).toBe(true);
    });

    test('set by hand, it is tried as well, and no other in its place', async () => {
        const md5 = { part: checks('content-md5') };
        expect(await asked(md5, 'md5')).toBe('md5');
        await fake!.close();
        expect(await asked(md5, 'sha256-payload')).toBe('none');
    });
});

test('a store that lets nobody list unfinished uploads: the objects are looked at all the same', async () => {
    const deleted: string[] = [];
    const answers = (httpStatusCode: number) =>
        ({
            listUploads: async () => {
                throw new S3ServiceException({
                    name: 'Refused',
                    $fault: 'client',
                    $metadata: { httpStatusCode },
                });
            },
            list: async () => ({ objects: [{ key: 'part-check/old', modifiedAt: new Date(0) }] }),
            listHidden: async () => 'none',
            delete: async (key: string) => deleted.push(key),
        }) as unknown as ObjectStore;
    expect(await sweepTrials({ primary: answers(403) })).toEqual({
        ended: 0,
        deleted: 1,
        failed: 0,
    });
    expect(deleted).toEqual(['part-check/old']);
    await expect(sweepTrials({ primary: answers(500) })).rejects.toThrow();
});

test.each([
    [
        'all of it',
        { origin: 'https://drive.test', methods: 'GET, PUT', headers: 'content-md5' },
        true,
    ],
    ['everything', { origin: '*', methods: '*', headers: '*' }, true],
    ['another origin', { origin: 'https://other.test', methods: 'PUT', headers: '*' }, false],
    ['no origin', { methods: 'PUT', headers: '*' }, false],
    ['reading only', { origin: '*', methods: 'GET, HEAD', headers: '*' }, false],
    ['another header', { origin: '*', methods: 'PUT', headers: 'range' }, false],
])('a store that allows browsers %s', async (_what, allows: Record<string, string>, may) => {
    vi.stubGlobal('fetch', async () => {
        const headers = Object.entries(allows).map(([what, value]): [string, string] => [
            `access-control-allow-${what}`,
            value,
        ]);
        return new Response(null, { headers });
    });
    const store = { presignPart: async () => 'https://store.test' } as unknown as ObjectStore;
    const { signal } = new AbortController();
    expect(await browsersMaySend(store, 'md5', 'https://drive.test', signal)).toBe(may);
    vi.unstubAllGlobals();
});

describe('no answer is never taken for one, nor for a weaker form', () => {
    /* Good in every form, but for how it once refuses the wrong bytes. */
    const says = (refusal: Refusal): Behaviour => ({
        part: (part) => (differs('x-amz-checksum-sha256', part) ? refusal : undefined),
    });
    test.each<[string, Behaviour]>([
        ['503 to the wrong bytes', says({ status: 503, code: 'SlowDown' })],
        ['429 to the wrong bytes', says({ status: 429 })],
        ['403 to the wrong bytes, but only once', once({ status: 403, code: 'AccessDenied' })],
        ['they didn’t arrive in time', says({ status: 400, code: 'RequestTimeout' })],
        ['it never answers', says('never')],
        ['no part is taken at all just now', { part: () => ({ status: 403 }) }],
        ['no upload can be opened', { create: () => ({ status: 403 }) }],
        ['no upload can be finished', { complete: () => ({ status: 500 }) }],
        ['what it finished isn’t there', { loses: true }],
    ])(
        '%s',
        async (_what, behaviour) => {
            expect(await asked(behaviour)).toBeInstanceOf(Unanswered);
            expect(fake!.left()).toBe(0);
        },
        20_000,
    );

    test('and what the store said is known, as that its bucket isn’t there', async () => {
        const create = () => ({ status: 404, code: 'NoSuchBucket' });
        expect(await asked({ create })).toMatchObject({ code: 'NoSuchBucket' });
    });

    test('it is away, or the process stops', async () => {
        const { store, close } = await fakeStore({});
        await close();
        expect(await tryForms(store, 'auto', new AbortController().signal)).toBeInstanceOf(
            Unanswered,
        );
        const here = await fakeStore({});
        fake = here;
        expect(await tryForms(here.store, 'auto', AbortSignal.abort())).toBeInstanceOf(Unanswered);
    });
});
