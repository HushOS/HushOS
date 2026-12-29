// @vitest-environment node
import {
    type Draft,
    draftSlot,
    draftWorkspaceTag,
    openDraft,
    sealDraft,
} from '@hushos/crypto/drafts';
import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createDraftEnds } from '@/lib/editor/draft-ends';
import { createDraftStore, createDraftWriter, type DraftSealer } from '@/lib/editor/drafts';
import { joinStatus } from './join';
import { closedHere, familyState, mayShow } from './kept-state';
import { isFamilyRefused, type FailedSync } from './refused';
import { checkDropped, leaveFamily, syncAll, syncGroup, syncLocked, wipeGroup } from './sync';
import { AREA, GROUP, USER, harness, noAnswer, pinAt, refusal, withFolder } from './test-harness';

/*
 * The text editor's unsaved changes at the end of a family: gone from this browser, whichever tab
 * held them, once the server says this account isn't in it or its member list forks, and only then.
 * The real drafts' database and sealing, under the real sync.
 */
beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));

const root = new Uint8Array(32).fill(5);
const tagOf = (userId: string, workspaceId: string) => draftWorkspaceTag(root, userId, workspaceId);
const sealer: DraftSealer = {
    slot: (where) => draftSlot(root, where),
    seal: async (where, value) => ({
        slot: await draftSlot(root, where),
        record: await sealDraft(root, where, value),
        workspace: await tagOf(where.userId, where.workspaceId),
    }),
    workspace: tagOf,
    open: (where, record) => openDraft(root, where, record).catch(() => null),
};
const place = (workspaceId = AREA) => ({
    userId: USER,
    workspaceId,
    nodeId: 'b2b2b2b2-0000-4000-8000-000000000001',
});
const MINE = 'd4d4d4d4-0000-4000-8000-000000000004';
const draft = (text: string): Draft => ({
    frame: {
        baseVersionId: 'c3c3c3c3-0000-4000-8000-000000000003',
        encoding: 'utf-8',
        lineEnding: 'lf',
        mixed: false,
        savedAt: Date.now(),
    },
    text,
    selection: null,
    sourceVersionId: null,
});

/* A tab: its own numbers, and an editor as one opens in it now. */
function tab() {
    const ends = createDraftEnds(tagOf);
    let revision = 0;
    const editor = (sealing = sealer) => {
        const store = createDraftStore(sealing, undefined, undefined, undefined, ends);
        return {
            ...store,
            type: (text: string, workspaceId = AREA) =>
                store.write(place(workspaceId), draft(text), {
                    session: 's',
                    revision: ++revision,
                }),
        };
    };
    return { ends, editor };
}
/* What the browser holds, whoever may still show it. */
async function stored(workspaceId = AREA) {
    const db = await createDraftEnds(tagOf).open();
    const slot = await draftSlot(root, place(workspaceId));
    const row = await db.get('drafts', `${USER.toLowerCase()}:${slot}`);
    db.close();
    return row ? (await openDraft(root, place(workspaceId), row.record)).text : null;
}

const listed = [{ id: GROUP, state: 'active' }] as never;
/* A family this account is in, checked once in `here`, with a draft in its folder and one of the account's own. */
async function family() {
    const h = harness({ head: 6 });
    h.settings.doc = { version: 2, contacts: {}, groups: { [GROUP]: pinAt(5) } };
    const { accepted, rosters } = withFolder(h);
    const here = tab();
    const drafts = {
        read: () => here.ends.read(USER),
        hold: (groupId: string, ids: readonly string[], read: never) =>
            here.ends.hold(USER, groupId, ids, read),
        holds: () => here.ends.holds(USER),
        letGo: (groupId: string) => here.ends.letGo(USER, groupId),
        end: (ids: readonly string[], stay: string) => here.ends.end(USER, ids, stay),
    };
    h.ctx.drafts = { ...drafts };
    // Every turn at the lock, those nobody waits for among them.
    const taken: Promise<unknown>[] = [];
    const lock = h.ctx.lock.bind(h.ctx);
    h.ctx.lock = (groupId, work) => {
        const turn = lock(groupId, work);
        taken.push(turn.catch(() => {}));
        return turn;
    };
    const check = async () => (await syncAll(h.ctx, listed)).get(GROUP);
    expect((await check())?.status).toBe('accepted');
    const editor = here.editor();
    expect(await editor.type('typed')).toBe(true);
    expect(await editor.type('my own', MINE)).toBe(true);
    const answers = (answer: (...asked: never[]) => Promise<unknown>) =>
        Object.assign(h.ctx.api, { rosters: answer });
    return {
        ...h,
        here,
        editor,
        check,
        removed: () =>
            answers(async () => {
                throw refusal(404, 'not-member');
            }),
        answers,
        /* As served and accepted at first: also somebody let in again. */
        member: () => {
            answers(rosters);
            h.results.groupAccept = accepted;
        },
        turns: () => Promise.all(taken),
        /* What the drafts' store does for the sync, put back by `drafts.mend`. */
        breaks: (part: Partial<typeof drafts>) => Object.assign(h.ctx.drafts, part),
        mend: () => Object.assign(h.ctx.drafts, drafts),
    };
}
const FORK = { status: 'fork', fork: { status: 'fork', of: 'roster', version: 5 } };
const broken = async () => {
    throw new Error('Device storage is busy in another tab.');
};

describe('an end', () => {
    test.each<[string, string, (f: Awaited<ReturnType<typeof family>>) => Promise<unknown>]>([
        ['a removal', 'wiped', async (f) => (f.removed(), (await f.check())?.status)],
        [
            'a leave',
            'left',
            async (f) => {
                Object.assign(f.ctx.api, { leave: async () => {} });
                return (await leaveFamily(f.ctx, GROUP, {} as never)).wiped && 'left';
            },
        ],
        [
            'a removal the worker can’t let go of yet',
            'failed',
            async (f) => {
                f.removed();
                f.results.groupForget = broken;
                return (await f.check())?.status;
            },
        ],
        [
            'a removal whose uploads can’t go yet',
            'failed',
            async (f) => {
                f.removed();
                f.ctx.forgetFolders = broken;
                return (await f.check())?.status;
            },
        ],
        [
            'a forked member list',
            'fork',
            async (f) => {
                f.results.groupAccept = () => FORK;
                return (await syncGroup(f.ctx, GROUP)).status;
            },
        ],
        [
            'a member list another device’s mark says forked',
            'fork',
            async (f) => {
                const { groupAccept } = f.results;
                let asked = 0;
                f.results.groupAccept = (input) => (asked++ ? FORK : groupAccept!(input));
                f.settings.doc!.groups![GROUP] = pinAt(9);
                return (await syncGroup(f.ctx, GROUP)).status;
            },
        ],
        ...(
            ['first use', 'from a kept join', 'from a kept join that no longer holds'] as const
        ).map(
            (
                from,
            ): [string, string, (f: Awaited<ReturnType<typeof family>>) => Promise<unknown>] => [
                `a fork met while joining, ${from},`,
                'fork',
                async (f) => {
                    Object.assign(f.ctx.api, { listGroups: async () => ({ groups: listed }) });
                    await f.store.deleteChain(USER, GROUP);
                    f.results.groupJoinFirstUse = () => FORK;
                    if (from !== 'first use')
                        await f.store.putJoin({ userId: USER, groupId: GROUP, envelope: 'join' });
                    f.results.groupAccept = () =>
                        from === 'from a kept join' ? FORK : { status: 'changed' };
                    return (await joinStatus(f.ctx, GROUP)).status;
                },
            ],
        ),
    ])('%s deletes the drafts in its folders, and no others', async (_, status, end) => {
        const f = await family();
        expect(await end(f)).toBe(status);
        expect(await stored()).toBeNull();
        expect(await stored(MINE)).toBe('my own');
    });

    test('no answer, a failing server and a refused member list delete nothing, and typing is kept on', async () => {
        const f = await family();
        const refused = () => {
            throw Object.assign(new Error('This member list is not signed.'), {
                refusedChain: true,
            });
        };
        for (const answer of [noAnswer(), refusal(503, 'unavailable'), refusal(404, null)]) {
            f.answers(async () => {
                throw answer;
            });
            expect((await f.check())?.status).toBe('failed');
            expect(await stored()).toBe('typed');
        }
        f.member();
        f.results.groupAccept = refused;
        expect(isFamilyRefused(((await f.check()) as FailedSync).cause)).toBe(true);
        expect(await stored()).toBe('typed');
        expect(await f.editor.type('typed on')).toBe(true);
    });

    test('an editor closed by it writes nothing back as it closes', async () => {
        const f = await family();
        const writer = createDraftWriter({
            snapshot: () => ({ place: place(), atBaseline: false, draft: () => draft('closing') }),
            locked: () => false,
            store: f.editor,
        });
        f.results.groupAccept = () => FORK;
        await syncGroup(f.ctx, GROUP);
        await writer.flush();
        expect(await stored()).toBeNull();
    });
});

/* A family that drops off the list with the page open: asked about by the check a page load makes. */
describe('a family dropped off the list', () => {
    test('that is over goes at once, with its drafts', async () => {
        const f = await family();
        f.removed();
        expect(await checkDropped(f.ctx, GROUP)).toEqual({ status: 'wiped' });
        expect(await stored()).toBeNull();
        expect(await stored(MINE)).toBe('my own');
        expect(await f.store.chain(USER, GROUP)).toBeNull();
    });

    test('loses nothing to a list caught between answers, no answer, or a failing server', async () => {
        const f = await family();
        expect(await checkDropped(f.ctx, GROUP)).toBeNull();
        for (const answer of [noAnswer(), refusal(503, 'unavailable'), refusal(404, null)]) {
            f.answers(async () => {
                throw answer;
            });
            expect(await checkDropped(f.ctx, GROUP).catch(() => null)).toBeNull();
        }
        expect(await stored()).toBe('typed');
        expect(await f.store.chain(USER, GROUP)).not.toBeNull();
        expect(await f.editor.type('typed on')).toBe(true);
    });

    test('is not asked about once this device let go of it', async () => {
        const f = await family();
        f.removed();
        await f.check();
        let asked = 0;
        f.answers(async () => {
            asked++;
            throw refusal(404, 'not-member');
        });
        expect(await checkDropped(f.ctx, GROUP)).toBeNull();
        expect(asked).toBe(0);
    });
});

/* For a tab whose own check gets no answer: what another one was told, as this device keeps it. */
describe('how the family stands on this device', () => {
    test.each<[string, string | null, (f: Awaited<ReturnType<typeof family>>) => unknown]>([
        ['accepted', null, () => {}],
        [
            'with a check that got no answer',
            null,
            (f) =>
                f.answers(async () => {
                    throw noAnswer();
                }),
        ],
        ['a removal', 'ended', (f) => f.removed()],
        [
            'a removal not cleared up yet',
            'ended',
            (f) => {
                f.removed();
                f.ctx.forgetFolders = broken;
            },
        ],
        [
            'found out of it while leaving',
            'ended',
            async (f) => {
                Object.assign(f.ctx.api, {
                    leave: async () => {
                        throw refusal(404, 'not-member');
                    },
                });
                await leaveFamily(f.ctx, GROUP, {} as never).catch(() => {});
                f.answers(async () => {
                    throw noAnswer();
                });
            },
        ],
        ['a fork', 'refused', (f) => void (f.results.groupAccept = () => FORK)],
        [
            'a refused member list',
            'refused',
            (f) => {
                f.results.groupAccept = () => {
                    throw Object.assign(new Error('not signed'), { refusedChain: true });
                };
            },
        ],
    ])('%s: %s', async (_, stands, meets) => {
        const f = await family();
        await meets(f);
        await f.check();
        expect(await closedHere(f.ctx, GROUP)).toBe(stands);
        f.member();
        await f.check();
        expect(await closedHere(f.ctx, GROUP)).toBe(null);
    });

    test('is refused by a member list that can’t be read through, as by one that doesn’t verify', async () => {
        const f = await family();
        const page = await f.ctx.api.rosters(GROUP, 0);
        f.answers(async () => ({ ...page, next: 1 }));
        expect(isFamilyRefused(((await f.check()) as FailedSync).cause)).toBe(true);
        expect(await closedHere(f.ctx, GROUP)).toBe('refused');
        // Nobody said it is over: what was typed is kept.
        expect(await stored()).toBe('typed');
    });

    test('is not told from a leave without an answer, nor from what can’t be read', async () => {
        const f = await family();
        Object.assign(f.ctx.api, {
            leave: async () => {
                throw noAnswer();
            },
        });
        await leaveFamily(f.ctx, GROUP, {} as never).catch(() => {});
        expect(await closedHere(f.ctx, GROUP)).toBeNull();
        f.results.groupStoreOpen = broken;
        expect(await closedHere(f.ctx, GROUP).catch(() => null)).toBeNull();
    });

    test('is over once that was noted, also where its state can’t be read', async () => {
        const f = await family();
        Object.assign(f.ctx.api, {
            leave: async () => {
                throw refusal(404, 'not-member');
            },
        });
        await leaveFamily(f.ctx, GROUP, {} as never).catch(() => {});
        f.results.groupStoreOpen = broken;
        expect(await closedHere(f.ctx, GROUP)).toBe('ended');
    });
});

describe('another tab', () => {
    test('with an editor open writes nothing after the end, nor what it was sealing then', async () => {
        const f = await family();
        const other = tab();
        await other.ends.hold(USER, GROUP, [AREA], await other.ends.read(USER));
        let sealed = () => {};
        const held = new Promise<void>((resolve) => (sealed = resolve));
        const slow = other.editor({
            ...sealer,
            seal: async (...asked) => {
                await held;
                return sealer.seal(...asked);
            },
        });
        const awake = other.editor();
        const late = slow.type('late');
        f.removed();
        await f.check();
        sealed();
        expect(await late).toBe(false);
        expect(await awake.type('asleep until now')).toBe(false);
        expect(await stored()).toBeNull();
        expect(await awake.type('one’s own', MINE)).toBe(true);
    });

    test('that slept over an end and a return keeps nothing of its open editor; one opened since keeps', async () => {
        const f = await family();
        const before = f.here.editor();
        // The end, and being let in again, met in another tab alone.
        await tab().ends.end(USER, [AREA], 'elsewhere');
        // Before this tab's next check, an editor opened now is no better.
        expect(await f.here.editor().type('unchecked')).toBe(false);
        expect((await f.check())?.status).toBe('accepted');
        expect(await before.type('from before the end')).toBe(false);
        expect(await stored()).toBeNull();
        expect(await f.here.editor().type('back again')).toBe(true);
        expect(await stored()).toBe('back again');
    });

    test('that meets the end while this one’s check is under way isn’t written over by that check', async () => {
        const f = await family();
        const { rosters } = f.ctx.api;
        f.answers(async (groupId, after) => {
            await tab().ends.end(USER, [AREA], 'elsewhere');
            return rosters(groupId, after);
        });
        expect((await f.check())?.status).toBe('accepted');
        expect(await f.here.editor().type('kept under an old answer')).toBe(false);
        f.member();
        await f.check();
        expect(await f.here.editor().type('kept')).toBe(true);
    });
});

describe('an end that stopped before the drafts went', () => {
    test.each([
        ['', false],
        [', as the account locked,', true],
    ])('%s is finished by the next check, though that accepts the family', async (_, locked) => {
        const f = await family();
        const seal = f.results.groupStoreSeal!;
        f.breaks({ end: broken });
        f.removed();
        if (locked) f.results.groupStoreSeal = broken;
        expect((await f.check())?.status).toBe('failed');
        expect(await stored()).toBe('typed');

        f.results.groupStoreSeal = seal;
        f.member();
        // Still not possible: nothing is offered or kept meanwhile, and the family is shown all the same.
        expect((await f.check())?.status).toBe('accepted');
        const doubting = f.here.editor();
        await expect(doubting.read(place())).rejects.toThrow();
        expect(await doubting.type('meanwhile')).toBe(false);

        f.mend();
        expect((await f.check())?.status).toBe('accepted');
        expect(await stored()).toBeNull();
        const since = f.here.editor();
        expect(await since.type('since')).toBe(true);
        // Finished once: a later check takes nothing more.
        expect((await f.check())?.status).toBe('accepted');
        expect(await stored()).toBe('since');
    });
});

describe('the end is met', () => {
    const gone = refusal(404, 'not-member');
    test.each<[string, (f: Awaited<ReturnType<typeof family>>) => Promise<unknown>]>([
        [
            'while the folders are asked for, after the member list was served',
            (f) => {
                Object.assign(f.ctx.api, {
                    spaces: async () => ({ spaces: [] }),
                    identities: async () => {
                        throw gone;
                    },
                });
                return f.check();
            },
        ],
        [
            'by a leave that comes too late',
            (f) => {
                Object.assign(f.ctx.api, {
                    leave: async () => {
                        throw gone;
                    },
                });
                return leaveFamily(f.ctx, GROUP, {} as never).catch(() => {});
            },
        ],
        [
            'by a join gone on with',
            async (f) => {
                Object.assign(f.ctx.api, { listGroups: async () => ({ groups: listed }) });
                await f.store.deleteChain(USER, GROUP);
                f.removed();
                return joinStatus(f.ctx, GROUP).catch(() => {});
            },
        ],
        [
            'by a check that holds no lock',
            async (f) => {
                f.results.groupAccept = () => FORK;
                await syncLocked(f.ctx, GROUP, { flush: false, unheld: true });
                // Under the lock, once it is free, and not waited for.
                await f.turns();
            },
        ],
    ])('%s', async (_, meets) => {
        const f = await family();
        await meets(f);
        expect(await stored()).toBeNull();
    });
});

/* A check without the lock, once it has asked; `answer` gives it what it `sees`, and waits for all it began. */
async function slowly(f: Awaited<ReturnType<typeof family>>, sees: 'fork' | 'removal') {
    let go = () => {};
    let asks = () => {};
    const waited = new Promise<void>((resolve) => (go = resolve));
    const asked = new Promise<void>((resolve) => (asks = resolve));
    const { rosters } = f.ctx.api;
    const accept = f.results.groupAccept!;
    // Its own two calls only: another check's go through as they did.
    let own = true;
    f.answers(async (groupId, after) => {
        if (!own) return rosters(groupId, after);
        own = false;
        asks();
        await waited;
        if (sees === 'removal') throw refusal(404, 'not-member');
        f.results.groupAccept = () => {
            f.results.groupAccept = accept;
            return FORK;
        };
        return rosters(groupId, after);
    });
    const checked = syncLocked(f.ctx, GROUP, { flush: false, unheld: true }).catch(() => {});
    await asked;
    return async () => {
        go();
        await checked;
        await f.turns();
    };
}

describe('an end met without the lock', () => {
    test.each(['fork', 'removal'] as const)(
        'a %s ends the drafts though the next answer accepts the family',
        async (sees) => {
            const f = await family();
            await (
                await slowly(f, sees)
            )();
            await f.check();
            expect(await stored()).toBeNull();
            await f.check();
            expect(await f.here.editor().type('since')).toBe(true);
        },
    );

    test('a removal takes the rest of the family too, once the lock is free', async () => {
        const f = await family();
        const answer = await slowly(f, 'removal');
        f.removed();
        await answer();
        expect(await f.store.chain(USER, GROUP)).toBeNull();
    });

    test('is finished once the numbers can be read again, though they couldn’t be then', async () => {
        const f = await family();
        f.breaks({ read: broken, end: broken });
        await (
            await slowly(f, 'fork')
        )();
        expect(await stored()).toBe('typed');
        f.mend();
        expect((await f.check())?.status).toBe('accepted');
        expect(await stored()).toBeNull();
    });

    test.each([
        ['', false],
        [' while the numbers can’t be read', true],
    ])(
        'takes nothing kept since another tab ended that stay and was let in again%s',
        async (_, doubt) => {
            const f = await family();
            const answer = await slowly(f, 'fork');
            const { rosters } = f.ctx.api;
            f.removed();
            expect((await f.check())?.status).toBe('wiped');
            f.answers(rosters);
            expect((await f.check())?.status).toBe('accepted');
            expect(await f.here.editor().type('since the return')).toBe(true);
            if (doubt) f.breaks({ read: broken });
            await answer();
            f.mend();
            await f.check();
            expect(await stored()).toBe('since the return');
        },
    );

    test('is not passed over for another family’s end meanwhile', async () => {
        const f = await family();
        const answer = await slowly(f, 'fork');
        await tab().ends.end(USER, ['e5e5e5e5-0000-4000-8000-000000000005'], 'theirs');
        await answer();
        expect(await stored()).toBeNull();
    });
});

test('a wipe tried again takes no draft of a file shared from outside since', async () => {
    const f = await family();
    const { groupForget } = f.results;
    f.removed();
    f.results.groupForget = broken;
    expect((await f.check())?.status).toBe('failed');
    expect(await stored()).toBeNull();
    const shared = tab().editor();
    expect(await shared.type('shared again')).toBe(true);
    // The rest fails once more, then goes; then a tab that slept through all of it wipes too.
    expect((await f.check())?.status).toBe('failed');
    f.results.groupForget = groupForget!;
    expect((await f.check())?.status).toBe('wiped');
    await wipeGroup(f.ctx, GROUP);
    expect(await stored()).toBe('shared again');
    expect(await shared.type('and typed on')).toBe(true);
});

describe('an end the drafts’ database has, and the family’s record doesn’t', () => {
    /* From here on the record can be read and not written, until `mend`. */
    function unwritable(f: Awaited<ReturnType<typeof family>>) {
        const { store } = f.ctx;
        f.ctx.store = { ...store, putState: broken };
        return () => (f.ctx.store = store);
    }

    test.each([
        ['removes', (f: Awaited<ReturnType<typeof family>>) => f.removed()],
        ['accepts', (f: Awaited<ReturnType<typeof family>>) => f.member()],
    ])(
        'stopped between the two, leaves a draft shared from outside since to the check that %s',
        async (_, next) => {
            const f = await family();
            let mend = () => {};
            f.breaks({
                end: async (ids: readonly string[], stay: string) => {
                    await f.here.ends.end(USER, ids, stay);
                    mend = unwritable(f);
                },
            });
            f.results.groupAccept = () => FORK;
            expect((await f.check())?.status).toBe('fork');
            expect(await stored()).toBeNull();
            mend();
            f.mend();
            const shared = tab().editor();
            expect(await shared.type('shared again')).toBe(true);
            next(f);
            await f.check();
            expect(await stored()).toBe('shared again');
            expect(await shared.type('and typed on')).toBe(true);
        },
    );

    test('is told again under the lock, for a check that holds none, while it is still that stay', async () => {
        for (const again of [false, true]) {
            const f = await family();
            const answer = await slowly(f, 'fork');
            const mend = unwritable(f);
            const lock = f.ctx.lock.bind(f.ctx);
            f.ctx.lock = (groupId, work) => {
                f.ctx.lock = lock;
                mend();
                return lock(groupId, async () => {
                    // Meanwhile another tab was through the end and is in the family again.
                    if (again)
                        await f.store.putState(USER, GROUP, async (row) => ({
                            ...row!,
                            stay: 'the next',
                        }));
                    return work();
                });
            };
            await answer();
            expect(await stored()).toBe(again ? 'typed' : null);
            vi.stubGlobal('indexedDB', new IDBFactory());
        }
    });

    test('of a stay from before they had ids goes by the family, and the next stay ends too', async () => {
        const f = await family();
        await f.store.putState(USER, GROUP, async (row) => ({ ...row!, stay: undefined }));
        const mend = unwritable(f);
        f.results.groupAccept = () => FORK;
        await f.check();
        expect(await stored()).toBeNull();
        expect(await tab().editor().type('shared again')).toBe(true);
        await f.check();
        expect(await stored()).toBe('shared again');
        mend();
        f.member();
        await f.check();
        expect(await f.here.editor().type('since')).toBe(true);
        // That one has an id, so its end is another though it can't be noted either.
        unwritable(f);
        f.results.groupAccept = () => FORK;
        await f.check();
        expect(await stored()).toBeNull();
    });

    test.each([
        [
            'a fork',
            'fork',
            (f: Awaited<ReturnType<typeof family>>) => (f.results.groupAccept = () => FORK),
        ],
        ['a removal', 'failed', (f: Awaited<ReturnType<typeof family>>) => f.removed()],
    ])(
        '%s deletes the drafts though it can’t be noted, once, and the next end does too',
        async (_, status, ends) => {
            const f = await family();
            const mend = unwritable(f);
            ends(f);
            expect((await f.check())?.status).toBe(status);
            expect(await stored()).toBeNull();
            expect(await tab().editor().type('shared again')).toBe(true);
            expect((await f.check())?.status).toBe(status);
            expect(await stored()).toBe('shared again');
            mend();
            f.member();
            // In the family again: what is kept now is its next stay's.
            expect((await f.check())?.status).toBe('accepted');
            expect(await f.here.editor().type('since')).toBe(true);
            f.removed();
            await f.check();
            expect(await stored()).toBeNull();
        },
    );
});

test('the end of a stay from before they had ids is one, noted late or not, and the next stay ends too', async () => {
    const f = await family();
    const { store } = f.ctx;
    await store.putState(USER, GROUP, async (row) => ({ ...row!, stay: undefined }));
    f.ctx.store = { ...store, putState: broken };
    f.results.groupAccept = () => FORK;
    await f.check();
    expect(await stored()).toBeNull();
    f.ctx.store = store;
    expect(await tab().editor().type('shared again')).toBe(true);
    // The same end, which can be noted now.
    await f.check();
    expect(await stored()).toBe('shared again');
    f.member();
    await f.check();
    expect(await f.here.editor().type('since')).toBe(true);
    f.results.groupAccept = () => FORK;
    await f.check();
    expect(await stored()).toBeNull();
});

test('a tab that hears of an end another tab finished keeps drafts of a file shared from outside', async () => {
    const f = await family();
    const open = f.here.editor();
    await tab().ends.end(USER, [AREA], 'its stay');
    await f.store.forgetGroup(USER, GROUP);
    // Only no longer listed, with nothing else of it open here: asked about all the same.
    f.removed();
    expect((await syncAll(f.ctx, [])).get(GROUP)?.status).toBe('wiped');
    expect(await f.here.editor().type('shared again')).toBe(true);
    expect(await open.type('from before the end')).toBe(false);
    expect(await stored()).toBe('shared again');
    // Heard once: nothing asks about it again.
    expect((await syncAll(f.ctx, [])).size).toBe(0);
});

test('an end still owed outlives a leave that got no answer', async () => {
    const f = await family();
    f.breaks({ end: broken });
    f.results.groupAccept = () => FORK;
    expect((await f.check())?.status).toBe('fork');
    Object.assign(f.ctx.api, { leave: broken });
    await expect(leaveFamily(f.ctx, GROUP, {} as never)).rejects.toThrow();
    expect(await stored()).toBe('typed');
    f.mend();
    f.member();
    expect((await f.check())?.status).toBe('accepted');
    expect(await stored()).toBeNull();
});

test('the device opens the family by itself again only once an owed end is finished', async () => {
    const f = await family();
    const shows = async () => mayShow(await familyState(f.ctx, GROUP));
    expect(await shows()).toBe(true);
    f.breaks({ end: broken });
    f.results.groupAccept = () => FORK;
    await f.check();
    f.member();
    // Open now, its next end would be taken for this one, already done, and delete nothing.
    expect((await f.check())?.status).toBe('accepted');
    expect(await shows()).toBe(false);
    f.mend();
    expect((await f.check())?.status).toBe('accepted');
    expect(await shows()).toBe(true);
    expect(await f.here.editor().type('since')).toBe(true);
    f.removed();
    await f.check();
    expect(await stored()).toBeNull();
});

test('a check without the lock lets no tab keep drafts of a family that ended', async () => {
    const f = await family();
    f.results.groupAccept = () => FORK;
    await f.check();
    f.member();
    // Another tab, which has checked nothing under the lock yet.
    const other = tab();
    f.breaks({
        read: () => other.ends.read(USER),
        hold: (groupId: string, ids: readonly string[], read: never) =>
            other.ends.hold(USER, groupId, ids, read),
    });
    const unheld = { flush: false, unheld: true } as const;
    expect((await syncLocked(f.ctx, GROUP, unheld)).status).toBe('accepted');
    expect(await other.editor().type('too early')).toBe(false);
    expect((await f.check())?.status).toBe('accepted');
    expect(await other.editor().type('let in again')).toBe(true);
});

test('a folder of nobody’s, listed as the family’s, isn’t in doubt with it', async () => {
    const f = await family();
    const { spaces } = f.ctx.api;
    const { groupOpenArea } = f.results;
    Object.assign(f.ctx.api, {
        spaces: async () => {
            const served = (await spaces()) as never as { spaces: { areas: object[] }[] };
            const [space] = served.spaces;
            space!.areas.push({ ...space!.areas[0]!, workspaceId: MINE });
            return served;
        },
    });
    f.results.groupOpenArea = (input) => {
        if (input.workspaceId === MINE) throw new Error('not this family’s');
        return groupOpenArea!(input);
    };
    f.breaks({ read: broken });
    expect((await f.check())?.status).toBe('accepted');
    expect(await f.here.editor().type('in doubt')).toBe(false);
    expect(await f.here.editor().type('still my own', MINE)).toBe(true);
});

test('a folder the member list names, that never opened here, loses nothing at the end', async () => {
    const f = await family();
    const { groupAccept } = f.results;
    // One of the account's own workspaces, put on the list by whoever signs it.
    f.results.groupAccept = (input) => {
        const result = groupAccept!(input) as { view: { areas: object } };
        return { ...result, view: { ...result.view, areas: { [AREA]: 1, [MINE]: 1 } } };
    };
    await f.check();
    f.removed();
    await f.check();
    expect(await stored()).toBeNull();
    expect(await stored(MINE)).toBe('my own');
    expect(await tab().editor().type('and still kept', MINE)).toBe(true);
});

test('an end that stopped is finished while the families can’t be listed', async () => {
    const f = await family();
    f.breaks({ end: broken });
    f.removed();
    await f.check();
    f.mend();
    Object.assign(f.ctx.api, {
        listGroups: async () => {
            throw noAnswer();
        },
    });
    await expect(syncAll(f.ctx)).rejects.toThrow();
    expect(await stored()).toBeNull();
});

test('an end that stopped is finished though no answer comes, but not by a check beside another', async () => {
    const f = await family();
    f.breaks({ end: broken });
    f.removed();
    await f.check();
    f.mend();
    f.answers(async () => {
        throw noAnswer();
    });
    // The feed's own check holds no lock: another tab may be past the end, and in the family again.
    await syncLocked(f.ctx, GROUP, { flush: false, unheld: true }).catch(() => {});
    expect(await stored()).toBe('typed');
    // Nothing lists the family now, and the question about it gets no answer.
    expect((await syncAll(f.ctx, [])).get(GROUP)?.status).toBe('failed');
    expect(await stored()).toBeNull();
});

test('numbers that can’t be read keep no new draft and delete none, until they can', async () => {
    const f = await family();
    f.breaks({ read: broken });
    expect((await f.check())?.status).toBe('accepted');
    expect(await f.here.editor().type('in doubt')).toBe(false);
    expect(await stored()).toBe('typed');
    f.mend();
    await f.check();
    expect((await f.here.editor().read(place()))?.draft.text).toBe('typed');
});
