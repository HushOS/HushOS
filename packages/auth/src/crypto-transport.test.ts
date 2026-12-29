import { afterEach, expect, test, vi } from 'vitest';
import { createBrowserCryptoTransport, LOCK_DRAIN_MS } from './crypto-transport';

/*
 * A lock ends the worker: at once, or, when a request was asked for just before it (an editor's
 * last draft, `drainOnLock`), once that request has its answer, never later than LOCK_DRAIN_MS.
 * Nothing else outlives the lock, and nothing new is taken.
 */
type Posted = { id: number; operation: string; input?: unknown };
function fakeWorker() {
    const posted: Posted[] = [];
    let terminated = false;
    const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as (() => void) | null,
        // As a real worker's: the message is cloned, its transferables moved, and a buffer
        // already detached can't be sent (DataCloneError).
        postMessage(message: Posted, transfer: Transferable[] = []) {
            posted.push(structuredClone(message, { transfer }));
        },
        terminate() {
            terminated = true;
        },
    };
    return {
        worker,
        posted,
        terminated: () => terminated,
        answer(id: number, result: unknown) {
            worker.onmessage?.({ data: { id, result } } as MessageEvent);
        },
    };
}
afterEach(() => vi.useRealTimers());

test('a lock waits for a request asked for just before it, then ends the worker', async () => {
    const fake = fakeWorker();
    const transport = createBrowserCryptoTransport(() => fake.worker as unknown as Worker);
    const sealing = transport.request('driveDraftSlot' as never, {} as never, {
        drainOnLock: true,
    });
    const other = transport.request('driveDraftSlot' as never, {} as never);
    transport.lock();
    await expect(other).rejects.toThrow('locked');
    await expect(
        transport.request('driveDraftSlot' as never, {} as never, { drainOnLock: true }),
    ).rejects.toThrow('locked');
    expect(fake.terminated()).toBe(false);
    fake.answer(fake.posted[0]!.id, { slot: 'kept' });
    await expect(sealing).resolves.toEqual({ slot: 'kept' });
    await Promise.resolve();
    expect(fake.terminated()).toBe(true);
});

test('with nothing to finish the worker ends at once; a request that never answers ends it on time', async () => {
    const quiet = fakeWorker();
    createBrowserCryptoTransport(() => quiet.worker as unknown as Worker).lock();
    expect(quiet.terminated()).toBe(true);

    vi.useFakeTimers();
    const stuck = fakeWorker();
    const transport = createBrowserCryptoTransport(() => stuck.worker as unknown as Worker);
    const never = transport.request('driveDraftSlot' as never, {} as never, { drainOnLock: true });
    never.catch(() => {});
    transport.lock();
    await vi.advanceTimersByTimeAsync(LOCK_DRAIN_MS - 1);
    expect(stuck.terminated()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stuck.terminated()).toBe(true);
    await expect(never).rejects.toThrow('locked');
});

test('a request waiting its turn behind a slow PUT is not timed out: its clock starts when the worker begins it', async () => {
    vi.useFakeTimers();
    const fake = fakeWorker();
    const message = (data: Record<string, unknown>) =>
        fake.worker.onmessage?.({ data } as MessageEvent);
    const transport = createBrowserCryptoTransport(() => fake.worker as unknown as Worker);
    // A part's PUT on a slow line: progress every 30 s for three minutes, each resetting its own clock.
    const send = transport.request('driveUploadSend' as never, {} as never, {
        idleTimeoutMs: 120_000,
    });
    // A streamed file's next piece, queued behind it in the worker, with the ordinary 60 s.
    const append = transport.request('driveSourceAppend' as never, {} as never);
    const [sendId, appendId] = fake.posted.map((posted) => posted.id);
    for (let second = 30; second <= 180; second += 30) {
        await vi.advanceTimersByTimeAsync(30_000);
        message({ id: sendId, progress: { loaded: second } });
    }
    expect(fake.terminated()).toBe(false);
    message({ id: sendId, result: { ok: true } });
    await expect(send).resolves.toEqual({ ok: true });
    // Its turn: from here it has its own 60 s, and answering in time keeps the worker.
    message({ id: appendId, started: true });
    await vi.advanceTimersByTimeAsync(59_000);
    message({ id: appendId, result: { base: 0, end: 1 } });
    await expect(append).resolves.toEqual({ base: 0, end: 1 });
    expect(fake.terminated()).toBe(false);
    // One that has begun and goes silent past its time still locks.
    const stuck = transport.request('driveSourceAppend' as never, {} as never);
    stuck.catch(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.terminated()).toBe(true);
    await expect(stuck).rejects.toThrow('locked');
});

/*
 * Rule 6: helper workers check signatures and hold no keys. Only driveVerifyAs ever reaches them,
 * with public keys and public records; a re-keyed record stays with the keyed worker; a helper
 * that fails or answers for other records is dropped and its share checked by the keyed worker;
 * and every helper ends with the keyed worker.
 */
function pool(helpers: number) {
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const transport = createBrowserCryptoTransport(
        () => {
            const fake = fakeWorker();
            workers.push(fake);
            return fake.worker as unknown as Worker;
        },
        { helpers },
    );
    return { transport, workers };
}
const record = (id: number, rekeyed = false) => ({
    id: `n${id}`,
    ...(rekeyed ? { metadataRekey: { origin: { signerId: 'u' } } } : {}),
});
type Asked = Posted & {
    input: { nodes: { id: string; versions?: { id: string }[] }[]; self?: unknown };
};
/*
 * What a worker answers for each record it was asked: verdicts the contract knows, a different one
 * from a helper and from the keyed worker, so a result shows who gave it.
 */
const HELPER = 'verified';
const KEYED = 'seen';
const verdicts = (asked: Asked, by: string) => ({
    nodes: asked.input.nodes.map((node) => ({
        id: node.id,
        metadata: by,
        versions: (node.versions ?? []).map((version) => ({ id: version.id, integrity: by })),
    })),
});

test('checks are shared across helpers that hold no keys, and a failed helper costs time, never a verdict', async () => {
    const { transport, workers } = pool(3);
    // Drive opening starts the helpers.
    const opening = transport.request('driveOpenWorkspace' as never, {} as never);
    const [primary, ...helpers] = workers as [
        ReturnType<typeof fakeWorker>,
        ...ReturnType<typeof fakeWorker>[],
    ];
    expect(helpers).toHaveLength(3);
    primary.answer(primary.posted[0]!.id, {});
    await opening;
    const nodes = Array.from({ length: 150 }, (_, index) => record(index, index % 50 === 7));
    const verifying = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes,
    } as never);
    // The keyed worker is asked for this account's own public keys first, for this workspace
    // and trust set, which it checks before saying (a family folder is refused there).
    const signer = primary.posted.at(-1) as Asked;
    expect(signer.operation).toBe('driveOwnSigner');
    expect(signer.input).toEqual({ workspaceId: 'ws', signers: {} });
    primary.answer(signer.id, { userId: 'me', current: 'k', retired: [] });
    await vi.waitFor(() =>
        expect(helpers.every((helper) => helper.posted.length === 1)).toBe(true),
    );
    // Each helper got a third of the plain records with this account's keys; the re-keyed ones
    // went to the keyed worker.
    for (const helper of helpers) {
        const asked = helper.posted[0] as Asked;
        expect(asked.operation).toBe('driveVerifyAs');
        expect(asked.input.self).toEqual({ userId: 'me', current: 'k', retired: [] });
        expect(asked.input.nodes.some((node) => 'metadataRekey' in node)).toBe(false);
    }
    const keyedAsk = primary.posted.at(-1) as Asked;
    expect(keyedAsk.operation).toBe('driveVerify');
    expect(keyedAsk.input.nodes.map((node) => node.id)).toEqual(['n7', 'n57', 'n107']);
    primary.answer(keyedAsk.id, verdicts(keyedAsk, KEYED));
    // One helper answers; one dies; one answers for records it was not asked about.
    helpers[0]!.answer(helpers[0]!.posted[0]!.id, verdicts(helpers[0]!.posted[0] as Asked, HELPER));
    helpers[1]!.worker.onerror?.();
    const lying = helpers[2]!.posted[0] as Asked;
    helpers[2]!.answer(lying.id, {
        nodes: lying.input.nodes.map((_, at) => ({ id: `other${at}`, metadata: 'verified' })),
    });
    // What the failed two had goes to the keyed worker.
    await vi.waitFor(() => expect(primary.posted.length).toBe(5));
    for (const asked of primary.posted.slice(3) as Asked[]) {
        expect(asked.operation).toBe('driveVerify');
        primary.answer(asked.id, verdicts(asked, KEYED));
    }
    const { nodes: out } = (await verifying) as { nodes: { id: string; metadata: string }[] };
    // Every record answered, in the order asked, each by a worker that was asked about it.
    expect(out.map((node) => node.id)).toEqual(nodes.map((node) => node.id));
    const byHelper = new Set((helpers[0]!.posted[0] as Asked).input.nodes.map((node) => node.id));
    for (const node of out) expect(node.metadata).toBe(byHelper.has(node.id) ? HELPER : KEYED);
    expect(helpers[1]!.terminated()).toBe(true);
    // Only what checks a signature ever reached a helper.
    for (const helper of helpers)
        for (const asked of helper.posted) expect(asked.operation).toBe('driveVerifyAs');
});

test('the helpers end with the keyed worker: on a lock, and when it fails', async () => {
    for (const end of ['lock', 'failure'] as const) {
        const { transport, workers } = pool(2);
        void transport.request('driveOpenWorkspace' as never, {} as never).catch(() => {});
        expect(workers).toHaveLength(3);
        if (end === 'lock') transport.lock();
        else workers[0]!.worker.onerror?.();
        for (const worker of workers) expect(worker.terminated()).toBe(true);
        // Nothing starts them again.
        await expect(
            transport.request('driveVerify', {
                workspaceId: 'ws',
                signers: {},
                nodes: [],
            } as never),
        ).rejects.toThrow('locked');
        expect(workers).toHaveLength(3);
    }
});

test('what the keyed worker refuses before the signatures never reaches a helper', async () => {
    const { transport, workers } = pool(2);
    const opening = transport.request('driveOpenWorkspace' as never, {} as never);
    const [primary, ...helpers] = workers as ReturnType<typeof fakeWorker>[];
    primary!.answer(primary!.posted[0]!.id, {});
    await opening;
    const nodes = Array.from({ length: 100 }, (_, index) => record(index));
    const verifying = transport.request('driveVerify', {
        workspaceId: 'family-folder',
        signers: {},
        nodes,
    } as never);
    verifying.catch(() => {});
    const signer = primary!.posted.at(-1)!;
    expect(signer.operation).toBe('driveOwnSigner');
    primary!.worker.onmessage?.({
        data: {
            id: signer.id,
            error: 'A family folder is checked only with the family’s member list.',
        },
    } as MessageEvent);
    // The keyed worker is asked the whole question, and its refusal is the answer.
    await vi.waitFor(() => expect(primary!.posted.at(-1)!.operation).toBe('driveVerify'));
    const keyed = primary!.posted.at(-1)!;
    expect((keyed as Asked).input.nodes).toHaveLength(100);
    primary!.worker.onmessage?.({
        data: {
            id: keyed.id,
            error: 'A family folder is checked only with the family’s member list.',
        },
    } as MessageEvent);
    await expect(verifying).rejects.toThrow(/family’s member list/);
    for (const helper of helpers) expect(helper.posted).toEqual([]);
});

test('a helper that answered for other records is not asked again', async () => {
    const { transport, workers } = pool(2);
    const opening = transport.request('driveOpenWorkspace' as never, {} as never);
    const [primary, liar, honest] = workers as ReturnType<typeof fakeWorker>[];
    primary!.answer(primary!.posted[0]!.id, {});
    await opening;
    const nodes = Array.from({ length: 100 }, (_, index) => ({
        ...record(index),
        versions: [{ id: `v${index}` }],
    }));
    const ask = () =>
        transport.request('driveVerify', { workspaceId: 'ws', signers: {}, nodes } as never);
    const first = ask();
    primary!.answer(primary!.posted.at(-1)!.id, { userId: 'me', current: 'k', retired: [] });
    await vi.waitFor(() => expect(liar!.posted).toHaveLength(1));
    // The right records, but verdicts for versions it was not asked about.
    const asked = liar!.posted[0] as Asked;
    liar!.answer(asked.id, {
        nodes: asked.input.nodes.map((node) => ({
            id: node.id,
            metadata: 'verified',
            versions: [{ id: 'other', integrity: 'verified' }],
        })),
    });
    honest!.answer(honest!.posted[0]!.id, verdicts(honest!.posted[0] as Asked, HELPER));
    await vi.waitFor(() => expect(primary!.posted.at(-1)!.operation).toBe('driveVerify'));
    const retried = primary!.posted.at(-1) as Asked;
    primary!.answer(retried.id, verdicts(retried, KEYED));
    const { nodes: out } = (await first) as { nodes: { metadata: string; versions: unknown[] }[] };
    expect(out.slice(0, 50).every((node) => node.metadata === KEYED)).toBe(true);
    expect(liar!.terminated()).toBe(true);
    // With one helper left a check would run in one place anyway: the keyed worker takes it
    // whole, with no preflight, and the liar is never asked again.
    const second = ask();
    await vi.waitFor(() => expect(primary!.posted.at(-1)!.operation).toBe('driveVerify'));
    const all = primary!.posted.at(-1) as Asked;
    expect(all.input.nodes).toHaveLength(100);
    expect(liar!.posted).toHaveLength(1);
    expect(honest!.posted).toHaveLength(1);
    primary!.answer(all.id, verdicts(all, KEYED));
    const { nodes: again } = (await second) as { nodes: { metadata: string }[] };
    expect(again.every((node) => node.metadata === KEYED)).toBe(true);
});

test('a lock mid-check leaves no rejection unheard', async () => {
    const { transport, workers } = pool(3);
    const opening = transport.request('driveOpenWorkspace' as never, {} as never);
    const [primary, ...helpers] = workers as ReturnType<typeof fakeWorker>[];
    primary!.answer(primary!.posted[0]!.id, {});
    await opening;
    const nodes = Array.from({ length: 150 }, (_, index) => record(index));
    const second = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes,
    } as never);
    primary!.answer(primary!.posted.at(-1)!.id, { userId: 'me', current: 'k', retired: [] });
    await vi.waitFor(() =>
        expect(helpers.every((helper) => helper.posted.length === 1)).toBe(true),
    );
    // Locked mid-check: the caller hears one refusal, and nothing goes unheard.
    const unheard: unknown[] = [];
    const listen = (reason: unknown) => unheard.push(reason);
    process.on('unhandledRejection', listen);
    try {
        transport.lock();
        await expect(second).rejects.toThrow('locked');
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(unheard).toEqual([]);
    } finally {
        process.off('unhandledRejection', listen);
    }
});

test('a row signed in version 2 is checked where its writer’s keys are worked out, never by a helper', async () => {
    const { transport, workers } = pool(2);
    const opening = transport.request('driveOpenWorkspace' as never, {} as never);
    const [primary, ...helpers] = workers as [
        ReturnType<typeof fakeWorker>,
        ...ReturnType<typeof fakeWorker>[],
    ];
    primary.answer(primary.posted[0]!.id, {});
    await opening;
    // 64 bytes, and 76 or 92 with a head: a name's, and a version's.
    const [one, two, byLink] = [64, 76, 92].map((length) =>
        'A'.repeat(Math.ceil((length * 4) / 3)),
    );
    const nodes = Array.from({ length: 62 }, (_, at) => ({
        id: `n${at}`,
        metadataSignature: at === 3 ? two : one,
        versions: [{ id: `v${at}`, signature: at === 40 ? byLink : at === 41 ? null : one }],
    }));
    const writers = [{ id: 'maya', mlDsaPublicKey: 'k', links: [] }];
    const verifying = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes,
        writers,
    } as never);
    // What the keyed worker tells the helpers rests on them too.
    expect(primary.posted.at(-1)!.input).toEqual({ workspaceId: 'ws', signers: {}, writers });
    primary.answer(primary.posted.at(-1)!.id, { userId: 'me', current: 'k', retired: [] });
    await vi.waitFor(() =>
        expect(helpers.every((helper) => helper.posted.length === 1)).toBe(true),
    );
    const keyed = primary.posted.at(-1) as Asked;
    expect(keyed.input.nodes.map((node) => node.id)).toEqual(['n3', 'n40']);
    expect(keyed.input).toMatchObject({ writers });
    // There such a row may read as a later app's, or as unchecked.
    primary.answer(keyed.id, verdicts(keyed, 'newer-app'));
    for (const helper of helpers)
        helper.answer(helper.posted[0]!.id, verdicts(helper.posted[0] as Asked, HELPER));
    const { nodes: out } = (await verifying) as { nodes: { metadata: string }[] };
    expect(out.map((node) => node.metadata)).toEqual(
        nodes.map((_, at) => (at === 3 || at === 40 ? 'newer-app' : HELPER)),
    );
});

test('a helper that fails, or answers with something that isn’t verdicts, is not asked again', async () => {
    for (const fault of [
        'error',
        'malformed',
        'no such verdict',
        'version unjudged',
        'unchecked',
        'newer-app',
    ] as const) {
        const { transport, workers } = pool(2);
        const opening = transport.request('driveOpenWorkspace' as never, {} as never);
        const [primary, helper, other] = workers as ReturnType<typeof fakeWorker>[];
        primary!.answer(primary!.posted[0]!.id, {});
        await opening;
        const nodes = Array.from({ length: 60 }, (_, index) => ({
            ...record(index),
            versions: [{ id: `v${index}` }],
        }));
        const ask = () =>
            transport.request('driveVerify', { workspaceId: 'ws', signers: {}, nodes } as never);
        const first = ask();
        primary!.answer(primary!.posted.at(-1)!.id, { userId: 'me', current: 'k', retired: [] });
        await vi.waitFor(() => expect(helper!.posted).toHaveLength(1));
        await vi.waitFor(() => expect(other!.posted).toHaveLength(1));
        other!.answer(other!.posted[0]!.id, verdicts(other!.posted[0] as Asked, HELPER));
        const asked = helper!.posted[0]!;
        if (fault === 'error')
            helper!.worker.onmessage?.({
                data: { id: asked.id, error: 'Something went wrong on this device.' },
            } as MessageEvent);
        else if (fault === 'malformed') helper!.answer(asked.id, { nodes: 'verified' });
        else {
            // The right records and versions, with verdicts outside the contract.
            const answer = verdicts(asked as Asked, 'verified');
            for (const node of answer.nodes)
                if (fault === 'no such verdict') node.metadata = 'trust-me';
                // A check that could not run there, which the keyed worker may well run.
                // Nor is it handed anything a later app could have signed.
                else if (fault === 'unchecked' || fault === 'newer-app') node.metadata = fault;
                else
                    node.versions = node.versions.map((v) => ({
                        ...v,
                        integrity: undefined as never,
                    }));
            helper!.answer(asked.id, answer);
        }
        // Its records are checked by the keyed worker, and the helper goes.
        await vi.waitFor(() => expect(primary!.posted.at(-1)!.operation).toBe('driveVerify'));
        const keyed = primary!.posted.at(-1) as Asked;
        primary!.answer(keyed.id, verdicts(keyed, KEYED));
        await first;
        expect(helper!.terminated()).toBe(true);
        expect(keyed.input.nodes).toHaveLength(30);
        // With one helper left a check would run in one place: the keyed worker takes it whole.
        const second = ask();
        await vi.waitFor(() => expect(primary!.posted.at(-1)!.operation).toBe('driveVerify'));
        expect((primary!.posted.at(-1) as Asked).input.nodes).toHaveLength(60);
        expect(helper!.posted).toHaveLength(1);
        primary!.answer(
            primary!.posted.at(-1)!.id,
            verdicts(primary!.posted.at(-1) as Asked, KEYED),
        );
        await second;
    }
});

test('an answer with a place left empty is no answer, though its length and the rest are right', async () => {
    for (const hole of ['record', 'version'] as const) {
        const { transport, workers } = pool(2);
        const opening = transport.request('driveOpenWorkspace' as never, {} as never);
        const [primary, helper, other] = workers as ReturnType<typeof fakeWorker>[];
        primary!.answer(primary!.posted[0]!.id, {});
        await opening;
        const nodes = Array.from({ length: 120 }, (_, index) => ({
            ...record(index),
            versions: [{ id: `v${index}` }],
        }));
        const asking = transport.request('driveVerify', {
            workspaceId: 'ws',
            signers: {},
            nodes,
        } as never);
        primary!.answer(primary!.posted.at(-1)!.id, { userId: 'me', current: 'k', retired: [] });
        await vi.waitFor(() => expect(helper!.posted).toHaveLength(1));
        await vi.waitFor(() => expect(other!.posted).toHaveLength(1));
        other!.answer(other!.posted[0]!.id, verdicts(other!.posted[0] as Asked, HELPER));
        const asked = helper!.posted[0] as Asked;
        const answer = verdicts(asked, HELPER);
        // A sparse array: the right length, every other place filled, one place never written.
        if (hole === 'record') {
            const sparse: unknown[] = [];
            sparse.length = answer.nodes.length;
            answer.nodes.forEach((node, at) => {
                if (at !== 30) sparse[at] = node;
            });
            helper!.answer(asked.id, { nodes: sparse });
        } else {
            const holed: { id: string; integrity: string }[] = [];
            holed.length = 1;
            answer.nodes[30]!.versions = holed;
            helper!.answer(asked.id, answer);
        }
        // The helper is dropped, and the keyed worker checks every record it had.
        await vi.waitFor(() => expect(primary!.posted.at(-1)!.operation).toBe('driveVerify'));
        const keyed = primary!.posted.at(-1) as Asked;
        expect(keyed.input.nodes).toHaveLength(60);
        primary!.answer(keyed.id, verdicts(keyed, KEYED));
        const { nodes: out } = (await asking) as { nodes: { metadata: string }[] };
        expect(out.slice(0, 60).every((node) => node.metadata === KEYED)).toBe(true);
        expect(out.slice(60).every((node) => node.metadata === HELPER)).toBe(true);
        expect(helper!.terminated()).toBe(true);
    }
});

/*
 * A pooled check is one unit in the keyed worker's order, as one driveVerify is on a single worker:
 * what is asked after it reaches the keyed worker only once every part of it is back.
 */
async function opened(helpers: number) {
    const made = pool(helpers);
    const opening = made.transport.request('driveOpenWorkspace' as never, {} as never);
    const primary = made.workers[0]!;
    primary.answer(primary.posted[0]!.id, {});
    await opening;
    return { ...made, primary, helpers: made.workers.slice(1) };
}
const many = (count: number) => Array.from({ length: count }, (_, index) => record(index));
const SELF = { userId: 'me', current: 'k', retired: [] };

test('a check asked after a pooled one waits for it, so verdicts land in the order asked', async () => {
    const { transport, primary, helpers } = await opened(2);
    const landed: string[] = [];
    const first = transport
        .request('driveVerify', { workspaceId: 'ws', signers: {}, nodes: many(60) } as never)
        .then(() => landed.push('first'));
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() => expect(helpers[0]!.posted).toHaveLength(1));
    // The other helper answers at once; the first is the slow one.
    await vi.waitFor(() => expect(helpers[1]!.posted).toHaveLength(1));
    helpers[1]!.answer(helpers[1]!.posted[0]!.id, verdicts(helpers[1]!.posted[0] as Asked, HELPER));
    // A recheck under a smaller trust set, small enough for the keyed worker alone.
    const second = transport
        .request('driveVerify', { workspaceId: 'ws', signers: {}, nodes: many(1) } as never)
        .then(() => landed.push('second'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(primary.posted.map((posted) => posted.operation)).toEqual([
        'driveOpenWorkspace',
        'driveOwnSigner',
    ]);
    // The slow helper answers; only then does the recheck reach the keyed worker.
    helpers[0]!.answer(helpers[0]!.posted[0]!.id, verdicts(helpers[0]!.posted[0] as Asked, HELPER));
    await first;
    await vi.waitFor(() => expect(primary.posted.at(-1)!.operation).toBe('driveVerify'));
    primary.answer(primary.posted.at(-1)!.id, verdicts(primary.posted.at(-1) as Asked, KEYED));
    await second;
    expect(landed).toEqual(['first', 'second']);
});

test('an open asked after a pooled listing reaches the keyed worker after it, in the order asked', async () => {
    const { transport, primary, helpers } = await opened(2);
    const listing = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes: many(60),
    } as never);
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() => expect(helpers[0]!.posted).toHaveLength(1));
    // The other helper answers at once; the first is the slow one.
    await vi.waitFor(() => expect(helpers[1]!.posted).toHaveLength(1));
    helpers[1]!.answer(helpers[1]!.posted[0]!.id, verdicts(helpers[1]!.posted[0] as Asked, HELPER));
    const open = transport.request('driveOpenNodes' as never, { newer: true } as never);
    const share = transport.request('driveOpenShare' as never, { newer: true } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(primary.posted.map((posted) => posted.operation)).not.toContain('driveOpenNodes');
    helpers[0]!.answer(helpers[0]!.posted[0]!.id, verdicts(helpers[0]!.posted[0] as Asked, HELPER));
    await listing;
    await vi.waitFor(() =>
        expect(primary.posted.slice(-2).map((posted) => posted.operation)).toEqual([
            'driveOpenNodes',
            'driveOpenShare',
        ]),
    );
    primary.answer(primary.posted.at(-2)!.id, {});
    primary.answer(primary.posted.at(-1)!.id, {});
    await Promise.all([open, share]);
});

/*
 * The tree's own opens and checks, batch after batch (`build`), run beside one another; everything
 * else keeps its place among them, as one unit.
 */
async function building(checks: number) {
    const made = await opened(2);
    const { transport, primary, helpers } = made;
    const verify = (nodes: unknown[]) =>
        transport.request('driveVerify', { workspaceId: 'ws', signers: {}, nodes } as never, {
            build: true,
        });
    const open = (batch: string) =>
        transport.request('driveOpenNodes' as never, { batch } as never, { build: true });
    const asked: Promise<unknown>[] = [];
    for (let check = 0; check < checks; check++) {
        asked.push(verify(many(60)));
        primary.answer(primary.posted.at(-1)!.id, SELF);
        await vi.waitFor(() => expect(helpers[1]!.posted).toHaveLength(check + 1));
    }
    /* Both helpers answer for the check at this place. */
    const answer = (check: number) => {
        for (const helper of helpers)
            helper.answer(
                helper.posted[check]!.id,
                verdicts(helper.posted[check] as Asked, HELPER),
            );
    };
    const sent = () => primary.posted.slice(1).map((posted) => posted.operation);
    return { ...made, verify, open, asked, answer, sent };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('while the tree is built, the next batch opens and is checked beside the last one’s check', async () => {
    const { transport, open, sent, primary, asked, answer } = await building(2);
    // Two checks are out, neither back: the next batch opens all the same.
    const photos = transport.request('driveOpenPhotos' as never, {} as never, { build: true });
    const next = open('third');
    expect(sent().slice(2)).toEqual(['driveOpenPhotos', 'driveOpenNodes']);
    for (const { id } of primary.posted.slice(-2)) primary.answer(id, {});
    await Promise.all([photos, next]);
    answer(1);
    answer(0);
    await Promise.all(asked);
});

test('what is asked while the tree is built waits for every check under way, and the build waits behind it', async () => {
    const { transport, open, verify, sent, asked, answer } = await building(2);
    const forgetting = transport.request('groupForget' as never, {} as never);
    const later = open('after');
    const check = verify(many(60));
    // The newer check is back, the older is not: nothing passes it.
    answer(1);
    await asked[1];
    await settle();
    expect(sent()).toEqual(['driveOwnSigner', 'driveOwnSigner']);
    answer(0);
    await vi.waitFor(() =>
        expect(sent().slice(2)).toEqual(['groupForget', 'driveOpenNodes', 'driveOwnSigner']),
    );
    transport.lock();
    await Promise.allSettled([forgetting, later, check, ...asked]);
});

test('a re-keyed record’s check keeps its place among the tree’s opens: the key it reads is the one open then', async () => {
    const { transport, open, verify, sent, primary, helpers, asked, answer } = await building(1);
    const check = verify([...many(60), record(99, true)]);
    const later = open('after');
    await settle();
    expect(sent()).toEqual(['driveOwnSigner']);
    answer(0);
    await vi.waitFor(() => expect(sent()).toEqual(['driveOwnSigner', 'driveOwnSigner']));
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() => expect(sent().at(-1)).toBe('driveVerify'));
    await vi.waitFor(() => expect(helpers[1]!.posted).toHaveLength(2));
    answer(1);
    await settle();
    // Its re-keyed part is still out: the open that could replace that key has not gone.
    expect(sent()).not.toContain('driveOpenNodes');
    primary.answer(primary.posted.at(-1)!.id, verdicts(primary.posted.at(-1) as Asked, KEYED));
    await check;
    await vi.waitFor(() => expect(sent().at(-1)).toBe('driveOpenNodes'));
    transport.lock();
    await Promise.allSettled([later, ...asked]);
});

test('a family forgotten after a refused preflight is forgotten only after the keyed retry', async () => {
    const { transport, primary, helpers } = await opened(2);
    const checking = transport.request('driveVerify', {
        workspaceId: 'family-folder',
        signers: {},
        nodes: many(60),
    } as never);
    checking.catch(() => {});
    // Asked while the preflight is out.
    const forgetting = transport.request('groupForget' as never, {} as never);
    primary.worker.onmessage?.({
        data: {
            id: primary.posted.at(-1)!.id,
            error: 'A family folder is checked only with the family’s member list.',
        },
    } as MessageEvent);
    // The retry is the keyed worker's next, ahead of the forget.
    await vi.waitFor(() => expect(primary.posted.at(-1)!.operation).toBe('driveVerify'));
    expect(primary.posted.map((posted) => posted.operation)).not.toContain('groupForget');
    primary.worker.onmessage?.({
        data: {
            id: primary.posted.at(-1)!.id,
            error: 'A family folder is checked only with the family’s member list.',
        },
    } as MessageEvent);
    await expect(checking).rejects.toThrow(/family’s member list/);
    await vi.waitFor(() => expect(primary.posted.at(-1)!.operation).toBe('groupForget'));
    primary.answer(primary.posted.at(-1)!.id, {});
    await forgetting;
    for (const helper of helpers) expect(helper.posted).toEqual([]);
});

test('a draft sealed as the lock comes is not held behind a pooled check', async () => {
    const { transport, primary, helpers } = await opened(2);
    const checking = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes: many(60),
    } as never);
    checking.catch(() => {});
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() => expect(helpers[0]!.posted).toHaveLength(1));
    // The other helper answers at once; the first is the slow one.
    await vi.waitFor(() => expect(helpers[1]!.posted).toHaveLength(1));
    helpers[1]!.answer(helpers[1]!.posted[0]!.id, verdicts(helpers[1]!.posted[0] as Asked, HELPER));
    const sealing = transport.request('driveDraftSeal' as never, {} as never, {
        drainOnLock: true,
    });
    const seal = primary.posted.at(-1)!;
    expect(seal.operation).toBe('driveDraftSeal');
    transport.lock();
    primary.answer(seal.id, { sealed: true });
    await expect(sealing).resolves.toEqual({ sealed: true });
    await expect(checking).rejects.toThrow('locked');
});

test('the preflight keeps the caller’s idle timeout', async () => {
    const { transport, primary } = await opened(2);
    vi.useFakeTimers();
    const checking = transport.request(
        'driveVerify',
        { workspaceId: 'ws', signers: {}, nodes: many(60) } as never,
        { idleTimeoutMs: 5 },
    );
    checking.catch(() => {});
    expect(primary.posted.at(-1)!.operation).toBe('driveOwnSigner');
    await vi.advanceTimersByTimeAsync(5);
    expect(primary.terminated()).toBe(true);
    await expect(checking).rejects.toThrow('locked');
});

test('a part’s send held behind a pooled check never goes out after its cancel; a send asked after the cancel does', async () => {
    const { transport, primary, helpers } = await opened(2);
    const checking = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes: many(60),
    } as never);
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() => expect(helpers[0]!.posted).toHaveLength(1));
    // The other helper answers at once; the first is the slow one.
    await vi.waitFor(() => expect(helpers[1]!.posted).toHaveLength(1));
    helpers[1]!.answer(helpers[1]!.posted[0]!.id, verdicts(helpers[1]!.posted[0] as Asked, HELPER));
    // Uploading while the slow helper checks: the part's send waits on the page.
    const part = { objectId: 'o', index: 0, url: 'https://store/o?part=1' };
    const held = transport.request('driveUploadSend', part);
    const other = transport.request('driveUploadSend', { ...part, objectId: 'p' });
    // Paused: the cancel goes at once, and answers the held send as the worker would.
    const cancel = transport.request('driveUploadCancel', { objectId: 'o' });
    expect(primary.posted.at(-1)!.operation).toBe('driveUploadCancel');
    await expect(held).resolves.toMatchObject({ ok: false, cancelled: true, retryable: true });
    primary.answer(primary.posted.at(-1)!.id, { cancelled: 0 });
    await cancel;
    // Resumed: asked after the cancel, it waits its turn and goes.
    const resumed = transport.request('driveUploadSend', part);
    helpers[0]!.answer(helpers[0]!.posted[0]!.id, verdicts(helpers[0]!.posted[0] as Asked, HELPER));
    await checking;
    await vi.waitFor(() =>
        expect(
            primary.posted
                .filter((posted) => posted.operation === 'driveUploadSend')
                .map((posted) => (posted as Posted & { input: typeof part }).input.objectId),
        ).toEqual(['p', 'o']),
    );
    // Only one send of the paused upload reached the worker: the resume, after the cancel.
    const sends = primary.posted.filter((posted) => posted.operation === 'driveUploadSend');
    const cancelAt = primary.posted.findIndex((posted) => posted.operation === 'driveUploadCancel');
    expect(primary.posted.indexOf(sends[1]!)).toBeGreaterThan(cancelAt);
    for (const send of sends) primary.answer(send.id, { ok: true, etag: 'e' });
    await Promise.all([other, resumed]);
});

test('a buffer held behind a pooled check is the queue’s: its caller letting go of it changes nothing, and nothing locks', async () => {
    const { transport, primary, helpers } = await opened(2);
    const checking = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes: many(60),
    } as never);
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() => expect(helpers[0]!.posted).toHaveLength(1));
    // A tool streams its output into the worker while the check runs: the piece waits here.
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const appending = transport.request(
        'driveSourceAppend' as never,
        { sourceId: 's', bytes } as never,
        { transfer: [bytes.buffer] },
    );
    // Then it is cancelled, and lets go of its outputs (tools/run.ts, dropOutputs).
    try {
        structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    } catch {
        /* Already the queue's. */
    }
    for (const helper of helpers)
        if (helper.posted.length)
            helper.answer(helper.posted[0]!.id, verdicts(helper.posted[0] as Asked, HELPER));
    await checking;
    // The piece goes, whole, and the account is still open.
    await vi.waitFor(() => expect(primary.posted.at(-1)!.operation).toBe('driveSourceAppend'));
    const sent = primary.posted.at(-1) as Posted & { input: { bytes: Uint8Array } };
    expect([...sent.input.bytes]).toEqual([1, 2, 3, 4]);
    expect(primary.terminated()).toBe(false);
    primary.answer(sent.id, { base: 0, end: 4 });
    await expect(appending).resolves.toEqual({ base: 0, end: 4 });
});

test('a pooled check that fails holds its turn until every part has settled, and sends no fallback after', async () => {
    const { transport, primary, helpers } = await opened(2);
    const nodes = [...many(100), record(100, true)];
    const checking = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes,
    } as never);
    checking.catch(() => {});
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() =>
        expect(helpers.every((helper) => helper.posted.length === 1)).toBe(true),
    );
    // The re-keyed part, in the keyed worker.
    const keyed = primary.posted.at(-1)!;
    expect(keyed.operation).toBe('driveVerify');
    // Another identity is opened meanwhile: it waits its turn.
    const identity = transport.request('identityOpen' as never, {} as never);
    // The keyed part fails, without a lock; one helper answers; the other is still out.
    primary.worker.onmessage?.({
        data: { id: keyed.id, error: 'This item could not be checked.' },
    } as MessageEvent);
    helpers[0]!.answer(helpers[0]!.posted[0]!.id, verdicts(helpers[0]!.posted[0] as Asked, HELPER));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(primary.posted.map((posted) => posted.operation)).not.toContain('identityOpen');
    // The other helper fails: no fallback goes out for a check that has failed.
    helpers[1]!.worker.onerror?.();
    await expect(checking).rejects.toThrow('could not be checked');
    await vi.waitFor(() => expect(primary.posted.at(-1)!.operation).toBe('identityOpen'));
    expect(primary.posted.filter((posted) => posted.operation === 'driveVerify')).toHaveLength(1);
    primary.answer(primary.posted.at(-1)!.id, {});
    await identity;
});

test('a check that would run in one place goes to the keyed worker whole; with a re-keyed part beside it, it is shared', async () => {
    const { transport, primary, helpers } = await opened(1);
    const whole = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes: many(60),
    } as never);
    expect(primary.posted.at(-1)!.operation).toBe('driveVerify');
    expect((primary.posted.at(-1) as Asked).input.nodes).toHaveLength(60);
    primary.answer(primary.posted.at(-1)!.id, verdicts(primary.posted.at(-1) as Asked, KEYED));
    await whole;
    expect(helpers[0]!.posted).toEqual([]);
    // A re-keyed record runs in the keyed worker while the helper checks the rest.
    const shared = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes: [...many(60), record(60, true)],
    } as never);
    expect(primary.posted.at(-1)!.operation).toBe('driveOwnSigner');
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() => expect(helpers[0]!.posted).toHaveLength(1));
    await vi.waitFor(() => expect(primary.posted.at(-1)!.operation).toBe('driveVerify'));
    primary.answer(primary.posted.at(-1)!.id, verdicts(primary.posted.at(-1) as Asked, KEYED));
    helpers[0]!.answer(helpers[0]!.posted[0]!.id, verdicts(helpers[0]!.posted[0] as Asked, HELPER));
    const { nodes: out } = (await shared) as { nodes: { metadata: string }[] };
    expect(out.slice(0, 60).every((node) => node.metadata === HELPER)).toBe(true);
    expect(out[60]!.metadata).toBe(KEYED);
});

test('a request made after a lock during a pooled check is refused with its caller’s bytes left whole', async () => {
    const { transport, primary, helpers } = await opened(2);
    const checking = transport.request('driveVerify', {
        workspaceId: 'ws',
        signers: {},
        nodes: many(60),
    } as never);
    checking.catch(() => {});
    primary.answer(primary.posted.at(-1)!.id, SELF);
    await vi.waitFor(() => expect(helpers[0]!.posted).toHaveLength(1));
    transport.lock();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await expect(
        transport.request('driveSourceAppend' as never, { sourceId: 's', bytes } as never, {
            transfer: [bytes.buffer],
        }),
    ).rejects.toThrow('locked');
    // Still the caller's: not moved into a queue that will never send it.
    expect([...bytes]).toEqual([1, 2, 3, 4]);
});
