// @vitest-environment node
import { describe, expect, test, vi } from 'vitest';
import { onThisDevice } from '@/lib/platform/no-answer';
import { GUARD_UNREADABLE } from '@/lib/trust/contact-guard';
import { groupWriteLock } from './context';
import { joinStatus } from './join';
import { closesFamily } from './refused';
import {
    checkDropped,
    checkGroup,
    hearOtherTabs,
    leaveFamily,
    syncAll,
    syncGroup,
    syncLocked,
    type SyncResult,
} from './sync';
import { GROUP, harness, noAnswer, pinAt, refusal, withFolder } from './test-harness';

/*
 * What this tab hears of a family's checks, and when. The last thing told is what stands for the
 * family everywhere in it: told late, twice over or not at all, a family that ended stays on screen, or
 * one that didn't is gone from it.
 */
const listed = [{ id: GROUP, state: 'active' }] as never;
const FORK = { status: 'fork', fork: { status: 'fork', of: 'roster', version: 5 } };
const broken = async () => {
    throw new Error('Device storage is busy in another tab.');
};
const says = (error: unknown) => async () => {
    throw error;
};

async function family() {
    const h = harness({ head: 6 });
    h.settings.doc = { version: 2, contacts: {}, groups: { [GROUP]: pinAt(5) } };
    const { accepted, rosters } = withFolder(h);
    // The app's own turns, one after another.
    h.ctx.lock = groupWriteLock;
    let session = 1;
    h.ctx.session = () => session;
    const told: string[] = [];
    h.ctx.heard = (_groupId, result) => {
        const open = result.status === 'failed' && !closesFamily(result);
        told.push(open ? 'no answer' : result.status);
    };
    await syncAll(h.ctx, listed);
    expect(told).toEqual(['accepted']);
    told.length = 0;
    const answers = (answer: (...asked: never[]) => Promise<unknown>) =>
        Object.assign(h.ctx.api, { rosters: answer });
    return {
        ...h,
        told,
        rosters,
        answers,
        accepted,
        removed: () => answers(says(refusal(404, 'not-member'))),
        locks: () => {
            session++;
        },
    };
}
type Family = Awaited<ReturnType<typeof family>>;
const gate = () => {
    let open = () => {};
    const shut = new Promise<void>((resolve) => (open = resolve));
    return { open, shut };
};
const status = (check: Promise<SyncResult | null>) =>
    check.then(
        (result) => result?.status ?? 'nothing',
        () => 'failed',
    );

describe('one lock, one order', () => {
    test('a check asked for while another waits for its answer is told after it, whatever the answers', async () => {
        const f = await family();
        const slow = gate();
        const asked = gate();
        f.answers(async (...at: Parameters<typeof f.rosters>) => {
            asked.open();
            await slow.shut;
            return f.rosters(...at);
        });
        const first = checkGroup(f.ctx, GROUP);
        await asked.shut;
        const second = checkGroup(f.ctx, GROUP);
        f.removed();
        slow.open();
        await Promise.all([first, second]);
        expect(f.told[0]).toBe('accepted');
        expect(f.told.at(-1)).toBe('wiped');
    });

    /* Let go of first, the next check, another tab's too, may be through before it is told. */
    test.each<[string, (f: Family) => void]>([
        ['accepted', () => {}],
        ['wiped', (f) => void f.removed()],
        ['fork', (f) => void (f.results.groupAccept = () => FORK)],
        ['no answer', (f) => void f.answers(says(noAnswer()))],
    ])('is told while the lock is still held: %s', async (word, answers) => {
        const f = await family();
        const { heard } = f.ctx;
        let held = false;
        f.ctx.lock = (groupId, work) =>
            groupWriteLock(groupId, async () => {
                held = true;
                return work().finally(() => (held = false));
            });
        f.ctx.heard = (...at) => {
            expect(held).toBe(true);
            heard!(...at);
        };
        answers(f);
        await status(checkGroup(f.ctx, GROUP));
        expect(f.told.at(-1)).toBe(word);
    });

    test('one who hears it may ask for a check of the same family, which is told next', async () => {
        const f = await family();
        const { heard } = f.ctx;
        const asked: Promise<unknown>[] = [];
        f.ctx.heard = (...at) => {
            heard!(...at);
            if (asked.length > 0) return;
            f.answers(f.rosters);
            asked.push(checkGroup(f.ctx, GROUP));
        };
        f.removed();
        expect((await checkGroup(f.ctx, GROUP)).status).toBe('wiped');
        // Its own turn comes once that check is through, and nothing waited for it.
        expect(f.told).not.toContain('accepted');
        await asked[0];
        expect(f.told.at(-1)).toBe('accepted');
    });

    test('a pass tells of each family as it is judged, not once it is through with them all', async () => {
        const f = await family();
        const other = 'e5e5e5e5-0000-4000-8000-000000000005';
        const slow = gate();
        const asked = gate();
        f.answers(async (...at: Parameters<typeof f.rosters>) => {
            if (at[0] !== other) return f.rosters(...at);
            asked.open();
            await slow.shut;
            throw noAnswer();
        });
        f.settings.doc.groups![other] = pinAt(5);
        const after: string[] = [];
        const pass = syncAll(
            f.ctx,
            [...(listed as { id: string }[]), { id: other, state: 'active' }] as never,
            (groupId) => after.push(groupId),
        );
        await asked.shut;
        expect(f.told).toEqual(['accepted']);
        expect(after).toEqual([GROUP]);
        slow.open();
        await pass;
        expect(f.told).toEqual(['accepted', 'no answer']);
        expect(after).toEqual([GROUP, other]);
    });
});

describe('an answer that ends it', () => {
    test.each<[string, string, (f: Family) => void]>([
        ['a removal', 'wiped', (f) => f.removed()],
        ['a fork', 'fork', (f) => void (f.results.groupAccept = () => FORK)],
        [
            'a refused member list',
            'failed',
            (f) => {
                f.results.groupAccept = () => {
                    throw Object.assign(new Error('not signed'), { refusedChain: true });
                };
            },
        ],
    ])('%s is told before anything is waited for', async (_, word, meets) => {
        const f = await family();
        meets(f);
        // This device's storage hangs from here on.
        const stuck = gate();
        const putState = f.store.putState.bind(f.store);
        const hangs = (...at: Parameters<typeof putState>) =>
            stuck.shut.then(() => putState(...at));
        f.ctx.store = { ...f.store, putState: hangs };
        const check = status(checkGroup(f.ctx, GROUP));
        try {
            await vi.waitFor(() => expect(f.told).toEqual([word]));
        } finally {
            stuck.open();
            await check;
        }
    });

    test.each<[string, (f: Family) => void]>([
        ['noted', (f) => void (f.ctx.store = onThisDevice({ ...f.store, putState: broken }))],
        ['wiped', (f) => void (f.ctx.store = onThisDevice({ ...f.store, forgetGroup: broken }))],
        [
            'taken from its drafts',
            (f) => void (f.ctx.drafts = onThisDevice({ ...f.ctx.drafts, end: broken })),
        ],
    ])('is an end all the same where it can’t be %s here', async (_, breaks) => {
        const f = await family();
        f.removed();
        breaks(f);
        const result = await checkGroup(f.ctx, GROUP).catch(() => null);
        expect(result === null || result.status === 'wiped').toBe(true);
        expect(f.told).not.toContain('no answer');
        expect(f.told.at(-1)).toMatch(/^(wiped|failed)$/);
    });

    test.each<[string, (f: Family) => Promise<unknown>]>([
        ['a change being sent', (f) => syncGroup(f.ctx, GROUP)],
        ['a leave that comes too late', (f) => leaving(f, says(refusal(404, 'not-member')))],
        ['a leave', (f) => leaving(f, async () => ({}))],
        ['a question about one off the list', (f) => checkDropped(f.ctx, GROUP)],
        [
            'a check that holds no lock, once it is asked again under it',
            async (f) => {
                await syncLocked(f.ctx, GROUP, { flush: false, unheld: true }).catch(() => {});
                await groupWriteLock(GROUP, async () => {});
            },
        ],
    ])('is told by whoever meets it: %s', async (_, meets) => {
        const f = await family();
        f.removed();
        await meets(f).catch(() => {});
        expect(new Set(f.told)).toEqual(new Set(['wiped']));
    });

    test('a refusal met without the lock is not told: it may be older than what is', async () => {
        const f = await family();
        f.results.groupAccept = () => {
            throw Object.assign(new Error('This member list is not signed.'), {
                refusedChain: true,
            });
        };
        await syncLocked(f.ctx, GROUP, { flush: false, unheld: true }).catch(() => {});
        await groupWriteLock(GROUP, async () => {});
        expect(f.told).toEqual([]);
    });

    test('is over again with a join, which tells that this person is in', async () => {
        const f = await family();
        Object.assign(f.ctx.api, { listGroups: async () => ({ groups: listed }) });
        await f.store.putJoin({ userId: f.ctx.userId, groupId: GROUP, envelope: 'joins' });
        expect((await joinStatus(f.ctx, GROUP)).status).toBe('joined');
        expect(f.told).toEqual(['accepted']);
    });

    test('is told by a fork a join meets', async () => {
        const f = await family();
        Object.assign(f.ctx.api, { listGroups: async () => ({ groups: listed }) });
        await f.store.deleteChain(f.ctx.userId, GROUP);
        f.results.groupJoinFirstUse = () => FORK;
        expect((await joinStatus(f.ctx, GROUP)).status).toBe('fork');
        expect(f.told).toEqual(['fork']);
    });
});
const leaving = (f: Family, leave: () => Promise<unknown>) => {
    Object.assign(f.ctx.api, { leave });
    return leaveFamily(f.ctx, GROUP, {} as never);
};

describe('what says nothing of the family', () => {
    test.each<[string, (f: Family) => void]>([
        ['no connection', (f) => void f.answers(says(noAnswer()))],
        ['a server in trouble', (f) => void f.answers(says(refusal(503, 'unavailable')))],
        ['a proxy’s refusal', (f) => void f.answers(says(refusal(403, null)))],
        [
            'this browser’s storage, before anything was answered',
            (f) => void (f.ctx.store = onThisDevice({ ...f.store, chain: broken })),
        ],
        [
            'a guard that can’t be read, which the worker takes nothing without',
            (f) => {
                f.ctx.guard = onThisDevice({ ...f.ctx.guard, read: broken });
                f.results.groupAccept = ({ guard }) => {
                    if (guard === 'unreadable') throw new Error(GUARD_UNREADABLE);
                    return f.accepted({} as never);
                };
            },
        ],
        ['a turn at the lock that never came', (f) => void (f.ctx.lock = broken)],
    ])('%s', async (_, breaks) => {
        const f = await family();
        breaks(f);
        expect(await status(checkGroup(f.ctx, GROUP))).toBe('failed');
        expect(new Set(f.told)).toEqual(new Set(['no answer']));
    });

    test('but a failure nobody can place closes it', async () => {
        const f = await family();
        f.results.groupAccept = broken;
        expect(await status(checkGroup(f.ctx, GROUP))).toBe('failed');
        expect(f.told).toEqual(['failed']);
    });

    test('a leave nobody answered is told to nobody', async () => {
        const f = await family();
        await leaving(f, says(noAnswer())).catch(() => {});
        expect(f.told).toEqual([]);
    });
});

test('a check from before a lock says nothing to whoever unlocked since', async () => {
    for (const answer of ['accepted', 'wiped', 'failed']) {
        const f = await family();
        const slow = gate();
        const asked = gate();
        f.answers(async (...at: Parameters<typeof f.rosters>) => {
            asked.open();
            await slow.shut;
            if (answer === 'accepted') return f.rosters(...at);
            throw answer === 'wiped' ? refusal(404, 'not-member') : new Error('not understood');
        });
        const check = status(checkGroup(f.ctx, GROUP));
        // One that still waits for its turn is as old.
        const waiting = status(checkGroup(f.ctx, GROUP));
        await asked.shut;
        f.locks();
        slow.open();
        await Promise.all([check, waiting]);
        expect(f.told, answer).toEqual([]);
    }
});

test('what another tab closed is closed here, in this tab’s own order', async () => {
    for (const [ends, word] of [
        [(f: Family) => f.removed(), 'wiped'],
        [(f: Family) => void (f.results.groupAccept = () => FORK), 'failed'],
    ] as const) {
        const f = await family();
        await hearOtherTabs(f.ctx, GROUP);
        expect(f.told).toEqual([]);
        const { heard: _, ...elsewhere } = f.ctx;
        ends(f);
        await syncGroup(elsewhere, GROUP).catch(() => {});
        await hearOtherTabs(f.ctx, GROUP);
        expect(f.told).toEqual([word]);
        // Let in again there meanwhile: this tab's check under way is asked first, and heard first.
        f.answers(f.rosters);
        f.results.groupAccept = f.accepted;
        const check = checkGroup(f.ctx, GROUP);
        const hearing = hearOtherTabs(f.ctx, GROUP);
        await Promise.all([check, hearing]);
        expect(f.told.at(-1)).toBe('accepted');
    }
});
