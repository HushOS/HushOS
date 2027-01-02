import { beforeEach, describe, expect, test, vi } from 'vitest';
import { openOwnIdentity, type OpenedIdentity, type OwnIdentitySteps } from './own-identity';
import { IDENTITY_ROLLED_BACK } from './rollback-marks';
import cases from '../../../../../crates/hushos-core/fixtures/own-identity-cases.json';

/*
 * The order a device opens its own identity in decides whether it ever signs
 * with a version 1 identity, mints a second ML-DSA key, or adopts an older
 * identity a server serves after another device won the upgrade. Each case
 * here is a server answer that would make one of those happen.
 */

type Envelope = Parameters<OwnIdentitySteps['open']>[0];
const envelope = (version: number, keyVersion: number, whose: string) =>
    ({
        version,
        keyVersion,
        encryptionPublicKey: 'x',
        signingPublicKey: 'ed',
        kem: { publicKey: 'kem' },
        mlDsa: version > 1 ? { publicKey: `ml-dsa of ${whose}` } : undefined,
    }) as unknown as Envelope;
const v1 = envelope(1, 3, 'mine');
const v2 = envelope(2, 3, 'mine');
const theirs = envelope(2, 3, 'other device');
const v3 = envelope(3, 4, 'larger');

const openedFrom = (from: Envelope): OpenedIdentity => ({
    keyVersion: from.keyVersion,
    identityVersion: from.version,
    encryptionPublicKey: from.encryptionPublicKey,
    signingPublicKey: from.signingPublicKey,
    mlDsaPublicKey: from.mlDsa?.publicKey ?? null,
    kemPublicKey: from.kem?.publicKey ?? null,
});

/* `served` first, then `after` on every later read: what the server holds once another device won. */
function steps(
    served: Envelope,
    overrides: Partial<OwnIdentitySteps> = {},
    after: { identity: Envelope; history: Envelope[] } = { identity: theirs, history: [] },
) {
    const calls: string[] = [];
    let marks = { keyVersion: 0, identityVersion: 0 };
    const value: OwnIdentitySteps = {
        fetch: async () => {
            calls.push('fetch');
            return calls.filter((c) => c === 'fetch').length === 1
                ? { identity: served, history: [] }
                : after;
        },
        open: async (identity) => {
            calls.push(`open v${identity.version}`);
            return openedFrom(identity);
        },
        upgrade: async () => {
            calls.push('upgrade');
            return v2;
        },
        store: async (identity) => {
            calls.push('store');
            return identity;
        },
        larger: {
            wanted: async () => false,
            make: async () => {
                calls.push('make larger');
                return { identity: v3, signature: 'link' } as never;
            },
            store: async () => void calls.push('store larger'),
        },
        seen: async () => marks,
        remember: async (keyVersion, identityVersion) => {
            marks = {
                keyVersion: Math.max(marks.keyVersion, keyVersion),
                identityVersion: Math.max(marks.identityVersion, identityVersion),
            };
        },
        ...overrides,
    };
    return { value, calls, marks: () => marks, setMarks: (m: typeof marks) => (marks = m) };
}

describe('opening this account’s identity', () => {
    let s: ReturnType<typeof steps>;
    beforeEach(() => {
        s = steps(v1);
    });

    test('a version 3 identity made on another device opens, and version 2 never again', async () => {
        const other = steps(v3);
        const own = await openOwnIdentity(other.value);
        expect(other.calls).toEqual(['fetch', 'open v3']);
        expect(own).toMatchObject({ identityVersion: 3, keyVersion: 4, envelope: v3 });
        expect(other.marks()).toEqual({ keyVersion: 4, identityVersion: 3 });
        s = steps(envelope(2, 5, 'later'));
        s.setMarks(other.marks());
        await expect(openOwnIdentity(s.value)).rejects.toThrow(IDENTITY_ROLLED_BACK);
        expect(s.calls).toEqual(['fetch']);
    });

    test('a version 1 identity is upgraded, stored and reopened before it is used', async () => {
        const own = await openOwnIdentity(s.value);
        expect(s.calls).toEqual(['fetch', 'open v1', 'upgrade', 'store', 'open v2']);
        expect(own.identityVersion).toBe(2);
        expect(own.mlDsaPublicKey).toBe('ml-dsa of mine');
        expect(own.envelope).toBe(v2);
        expect(s.marks()).toEqual({ keyVersion: 3, identityVersion: 2 });
    });

    test('losing the race adopts the identity another device stored, never a second ML-DSA key', async () => {
        const lost = steps(v1, {
            store: async () => {
                throw Object.assign(new Error('upgraded elsewhere'), { status: 409 });
            },
        });
        const own = await openOwnIdentity(lost.value);
        expect(lost.calls).toEqual(['fetch', 'open v1', 'upgrade', 'fetch', 'open v2']);
        expect(own.mlDsaPublicKey).toBe('ml-dsa of other device');
    });

    test('the identity adopted after the race opens with the history read beside it', async () => {
        // The winner also replaced its keys since: the adopted identity is at the next key
        // version, and shares sealed to the one it replaced open only with that one.
        const replaced = { ...theirs, keyVersion: 3 } as Envelope;
        const opened: number[] = [];
        const lost = steps(
            v1,
            {
                store: async () => {
                    throw Object.assign(new Error('upgraded elsewhere'), { status: 409 });
                },
                open: async (identity, history) => {
                    opened.push(history.length);
                    return openedFrom(identity);
                },
            },
            { identity: { ...theirs, keyVersion: 4 } as Envelope, history: [replaced] },
        );
        const own = await openOwnIdentity(lost.value);
        expect(own.keyVersion).toBe(4);
        expect(opened).toEqual([0, 1]);
    });

    test('any other failure to store the upgrade stops without adopting anything', async () => {
        const failed = steps(v1, {
            store: async () => {
                throw Object.assign(new Error('server error'), { status: 500 });
            },
        });
        await expect(openOwnIdentity(failed.value)).rejects.toThrow('server error');
        expect(failed.calls.filter((c) => c === 'fetch')).toHaveLength(1);
        expect(failed.calls).not.toContain('open v2');
        expect(failed.marks()).toEqual({ keyVersion: 0, identityVersion: 0 });
    });

    test('once version 2 was seen, the version 1 form is refused and not upgraded again', async () => {
        s.setMarks({ keyVersion: 3, identityVersion: 2 });
        await expect(openOwnIdentity(s.value)).rejects.toThrow(IDENTITY_ROLLED_BACK);
        expect(s.calls).not.toContain('upgrade');
    });

    test('an identity the account replaced is never opened, so the worker never signs with it', async () => {
        // Still sealed under this account's root, it would open, and opening it makes it the
        // worker's identity whatever is thrown afterwards.
        const replaced = steps({ ...v2, keyVersion: 2 } as Envelope);
        replaced.setMarks({ keyVersion: 3, identityVersion: 2 });
        await expect(openOwnIdentity(replaced.value)).rejects.toThrow(IDENTITY_ROLLED_BACK);
        expect(replaced.calls).toEqual(['fetch']);
    });

    test('the identity adopted after the race is checked against the marks too', async () => {
        // This device had already seen version 2 at a later key version; the server then
        // serves the version 1 form as current and, after the 409, an older identity.
        const raced = steps(
            { ...v1, keyVersion: 4 } as Envelope,
            {
                store: async () => {
                    throw Object.assign(new Error('upgraded elsewhere'), { status: 409 });
                },
            },
            { identity: { ...theirs, keyVersion: 2 } as Envelope, history: [] },
        );
        raced.setMarks({ keyVersion: 3, identityVersion: 1 });
        await expect(openOwnIdentity(raced.value)).rejects.toThrow(IDENTITY_ROLLED_BACK);
        expect(raced.marks().identityVersion).toBe(1);
        // Refused before the worker opened it.
        expect(raced.calls).not.toContain('open v2');
    });

    test('a version 2 identity is opened as it is, with nothing upgraded', async () => {
        const already = steps(v2);
        const own = await openOwnIdentity(already.value);
        expect(already.calls).toEqual(['fetch', 'open v2']);
        expect(own.keyVersion).toBe(3);
    });

    test('a server that answers the upgrade with a version 1 identity gets no identity used', async () => {
        const stubborn = steps(v1, { store: async () => v1 });
        await expect(openOwnIdentity(stubborn.value)).rejects.toThrow(/could not be upgraded/);
        expect(stubborn.marks().identityVersion).toBe(0);
    });
});

describe('the upgrade to version 3', () => {
    const upgrading = (
        over: Partial<OwnIdentitySteps['larger']>,
        after: { identity: Envelope; history: Envelope[] },
        served = v2,
    ) => {
        const made = steps(served, {}, after);
        made.value.larger = { ...made.value.larger, wanted: async () => true, ...over };
        return made;
    };
    const refused = (status: number) => ({
        store: () => Promise.reject(Object.assign(new Error('refused'), { status })),
    });
    const larger = { identity: v3, history: [v2] };

    test('opens the keys stored, with the ones before in the history', async () => {
        const account = upgrading({}, larger);
        const histories: Envelope[][] = [];
        account.value.open = async (identity, history) => {
            histories.push(history);
            account.calls.push(`open v${identity.version}`);
            return openedFrom(identity);
        };
        const own = await openOwnIdentity(account.value);
        expect(own).toMatchObject({ identityVersion: 3, keyVersion: 4, envelope: v3 });
        expect(account.calls.slice(-4)).toEqual([
            'make larger',
            'store larger',
            'fetch',
            'open v3',
        ]);
        expect(histories).toEqual([[], [v2]]);
        expect(account.marks()).toEqual({ keyVersion: 4, identityVersion: 3 });
    });

    // Lost on its way back (0), or refused (409): what the server serves decides, never the answer.
    test.each([0, 409])('opens them too where the answer was %s', async (status) => {
        const own = await openOwnIdentity(upgrading(refused(status), larger).value);
        expect(own).toMatchObject({ identityVersion: 3, envelope: v3 });
    });

    test('opens the keys another device replaced these with meanwhile', async () => {
        const replaced = envelope(2, 4, 'replaced');
        const account = upgrading(refused(409), { identity: replaced, history: [v2] });
        expect(await openOwnIdentity(account.value)).toMatchObject({
            identityVersion: 2,
            keyVersion: 4,
            envelope: replaced,
        });
    });

    test.each([
        ['the server doesn’t take it', { wanted: async () => false }],
        ['the server can’t be asked', { wanted: () => Promise.reject(new Error('offline')) }],
        ['the keys can’t be made', { make: () => Promise.reject(new Error('no memory')) }],
        ['it is refused', refused(400)],
    ])('leaves the account on the keys it has where %s', async (_, over) => {
        const account = upgrading(over, { identity: v2, history: [] });
        const own = await openOwnIdentity(account.value);
        expect(own).toMatchObject({ identityVersion: 2, keyVersion: 3, envelope: v2 });
        expect(account.marks()).toEqual({ keyVersion: 3, identityVersion: 2 });
        expect(account.calls.filter((call) => call.startsWith('open'))).toEqual(['open v2']);
    });

    test('leaves it on them where what was stored can’t be read', async () => {
        const account = upgrading({}, larger);
        let reads = 0;
        account.value.fetch = async () => {
            if (reads++) throw new Error('offline');
            return { identity: v2, history: [] };
        };
        expect((await openOwnIdentity(account.value)).envelope).toBe(v2);
    });

    test('never goes on with the keys it has where newer ones were opened while it asked', async () => {
        const account = upgrading({}, larger);
        account.value.larger.wanted = async () => {
            await vi.waitFor(() => expect(account.calls).toContain('open v2'));
            await account.value.remember(v3.keyVersion, v3.version);
            return false;
        };
        expect((await openOwnIdentity(account.value)).envelope).toBe(v3);
        expect(account.calls).not.toContain('make larger');
    });

    /* Another tab of this browser opened newer ones while this one waited. */
    test.each([
        ['served again', async () => ({ identity: v2, history: [] })],
        ['or nothing is', () => Promise.reject(new Error('offline'))],
    ])('never goes on with keys that are older by now, %s', async (_, again) => {
        const account = upgrading({}, larger);
        account.value.larger.make = async () => {
            account.setMarks({ keyVersion: 4, identityVersion: 3 });
            account.value.fetch = again;
            throw new Error('no memory');
        };
        await expect(openOwnIdentity(account.value)).rejects.toThrow();
    });

    test('never opens older keys served after it', async () => {
        const older = envelope(2, 2, 'older');
        const account = upgrading({}, { identity: older, history: [] });
        account.setMarks({ keyVersion: 3, identityVersion: 2 });
        await expect(openOwnIdentity(account.value)).rejects.toThrow(IDENTITY_ROLLED_BACK);
        expect(account.calls.filter((call) => call.startsWith('open'))).toEqual(['open v2']);
    });
});

describe('the mark an opened identity leaves', () => {
    test('is part of opening it: when it cannot be kept, the identity is not taken', async () => {
        const s = steps(v1, {
            remember: async () => {
                throw new Error(
                    'HushOS couldn’t record what this browser has seen of your account.',
                );
            },
        });
        await expect(openOwnIdentity(s.value)).rejects.toThrow('couldn’t record');
    });
});

/* The cases the phones' tests read too (crates/hushos-core/fixtures/own-identity-cases.json). */
describe('opens what the phones open', () => {
    type Name = keyof typeof cases.identities;
    type Case = {
        name: string;
        marks: { keyVersion: number; identityVersion: number };
        reads: (Name | null)[];
        takes?: boolean | null;
        makes?: boolean;
        completed?: Name | number;
        upgraded?: number | null;
        seenMeanwhile?: { keyVersion: number; identityVersion: number };
        sends: string[];
        asks: boolean;
        opens: Name | null;
        marksAfter: { keyVersion: number; identityVersion: number };
    };
    const of = (name: Name) =>
        envelope(cases.identities[name].version, cases.identities[name].keyVersion, name);
    const failed = (status: number | null | undefined) =>
        Object.assign(new Error('refused'), status ? { status } : {});

    test.each(cases.openings as Case[])('$name', async (row) => {
        const sent: string[] = [];
        let [reads, asked] = [0, false];
        const account = steps(v1, {
            fetch: async () => {
                const name = row.reads[reads++];
                if (!name) throw failed(null);
                return { identity: of(name), history: [] };
            },
            upgrade: async () => of('completed'),
            store: async () => {
                sent.push('completed');
                if (typeof row.completed !== 'string') throw failed(row.completed);
                return of(row.completed);
            },
            larger: {
                wanted: async () => {
                    asked = true;
                    if (row.takes === null) throw failed(null);
                    return row.takes ?? false;
                },
                make: async () => {
                    if (row.seenMeanwhile) account.setMarks(row.seenMeanwhile);
                    if (row.makes === false) throw failed(null);
                    return {} as never;
                },
                store: async () => {
                    sent.push('larger');
                    if (row.upgraded !== 200) throw failed(row.upgraded);
                },
            },
        });
        account.setMarks(row.marks);
        const own = await openOwnIdentity(account.value).catch(() => null);
        expect(own?.envelope ?? null).toEqual(row.opens && of(row.opens));
        expect({ sent, asked, reads }).toEqual({
            sent: row.sends,
            asked: row.asks,
            reads: row.reads.length,
        });
        expect(account.marks()).toEqual(row.marksAfter);
    });
});
