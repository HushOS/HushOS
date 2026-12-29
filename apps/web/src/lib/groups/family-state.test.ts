import type { GroupPin } from '@hushos/crypto';
import { describe, expect, test } from 'vitest';
import { drawable, familyState, keepAreas } from './kept-state';
import { closesFamily, type FailedSync } from './refused';
import type { AreaState } from './sync';
import { leaveFamily, syncAll, syncGroup, syncLocked, wipeGroup } from './sync';
import { AREA, AREA_2, GROUP, USER, harness, noAnswer, pinAt, refusal } from './test-harness';

/*
 * What this device remembers of where the account stands with a family (store.ts FamilyState):
 * nothing of the family may be shown from the device alone while it says otherwise, so a refusal,
 * a leave or a removal has to be written down before a crash or a restart can forget it.
 */

const listed = [{ id: GROUP, state: 'active' }] as never;

/* A family synced once: this account active in it, the folders of `list` on its member list and served with a key that opens. */
async function synced(list: Record<string, number> = { [AREA]: 1 }, options = {}) {
    const h = harness({ head: 6, ...options });
    h.settings.doc = { version: 2, contacts: {}, groups: { [GROUP]: pinAt(5) } };
    const family = { areas: list, selfGrants: false };
    // Every folder its lists ever had: one that a later list leaves out was deleted.
    const ever = new Set<string>();
    const accept = h.results.groupAccept!;
    h.results.groupAccept = (input) => {
        const result = accept(input) as { view: object };
        const members = [{ userId: USER, status: 'active', roles: [] }];
        const areas = { ...family.areas };
        for (const id of Object.keys(areas)) ever.add(id);
        const retiredAreas = [...ever].filter((id) => !(id in areas));
        return { ...result, view: { ...result.view, areas, retiredAreas, members } };
    };
    h.results.groupOpenArea = ({ workspaceId }) => ({
        version: 1,
        writable: false,
        reason: 'root-unknown',
        selfGrantToStore: family.selfGrants
            ? ({ for: workspaceId, roster: h.server.head } as never)
            : null,
        pinArea: { groupId: GROUP, workspaceId, version: 1 },
    });
    Object.assign(h.ctx.api, {
        spaces: async () => ({
            spaces: [
                {
                    space: { kind: 'group', groupId: GROUP },
                    areas: Object.keys(family.areas).map((workspaceId) => ({
                        workspaceId,
                        idSeed: 'seed',
                        workspaceKeyVersion: 1,
                        changeSeq: 1,
                        root: null,
                        rotation: null,
                        grant: null,
                        selfGrant: null,
                    })),
                },
            ],
        }),
    });
    expect((await syncGroup(h.ctx, GROUP)).status).toBe('accepted');
    return { ...h, family, state: () => familyState(h.ctx, GROUP) };
}

const offline = async () => {
    throw noAnswer();
};

/* A check without the family's lock, held up as it seals its state until `end`. */
async function heldUp(h: Awaited<ReturnType<typeof synced>>) {
    const seal = h.results.groupStoreSeal!;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached = () => {};
    const sealing = new Promise<void>((resolve) => (reached = resolve));
    h.results.groupStoreSeal = async (input) => {
        h.results.groupStoreSeal = seal;
        reached();
        await gate;
        return seal(input);
    };
    const check = syncLocked(h.ctx, GROUP, { flush: false, unheld: true });
    await sealing;
    return async () => {
        release();
        await check;
    };
}

/* As the worker marks a refusal of what was served, across its boundary (packages/auth). */
const refused = (words: string) => Object.assign(new Error(words), { refusedChain: true });

describe('a family whose history is refused', () => {
    test.each([
        ['a member list that doesn’t verify', () => refused('This member list is not signed.')],
        ['another one at the version checked', () => refused('shown differently')],
    ])(
        '%s suspends it until one is accepted, whatever fails to answer between',
        async (_, error) => {
            const h = await synced();
            expect(await h.state()).toMatchObject({ membership: 'member', trust: 'ok' });
            const accept = h.results.groupAccept!;
            h.results.groupAccept = () => {
                throw error();
            };
            // Told apart from a check that got no answer: what is on screen goes.
            const checked = async () => (await syncAll(h.ctx, listed)).get(GROUP) as FailedSync;
            expect(closesFamily(await checked())).toBe(true);
            expect(await h.state()).toMatchObject({ trust: 'suspended', membership: 'member' });
            h.results.groupAccept = accept;
            const { rosters } = h.ctx.api;
            Object.assign(h.ctx.api, { rosters: offline });
            expect(closesFamily(await checked())).toBe(false);
            expect((await h.state())?.trust).toBe('suspended');
            Object.assign(h.ctx.api, { rosters });
            expect((await syncAll(h.ctx, listed)).get(GROUP)?.status).toBe('accepted');
            expect((await h.state())?.trust).toBe('ok');
        },
    );

    test('a fork suspends it, one the settings pin brings after the acceptance too', async () => {
        const fork = { status: 'fork', fork: { status: 'fork', of: 'roster', version: 5 } };
        const h = await synced();
        const accept = h.results.groupAccept!;
        h.results.groupAccept = () => fork;
        expect((await syncGroup(h.ctx, GROUP)).status).toBe('fork');
        expect((await h.state())?.trust).toBe('suspended');

        h.results.groupAccept = accept;
        expect((await syncGroup(h.ctx, GROUP)).status).toBe('accepted');
        // Another device saved a later pin: accepted again against it, and it is another history.
        h.settings.doc.groups![GROUP] = pinAt(9);
        let runs = 0;
        h.results.groupAccept = (input) => (runs++ ? fork : accept(input));
        expect((await syncGroup(h.ctx, GROUP)).status).toBe('fork');
        expect((await h.state())?.trust).toBe('suspended');
    });

    test('no answer, a locked account, a failing worker and a guard that can’t be read suspend nothing', async () => {
        for (const break_ of [
            (h: Awaited<ReturnType<typeof synced>>) =>
                Object.assign(h.ctx.api, { rosters: offline }),
            (h: Awaited<ReturnType<typeof synced>>) =>
                h.failNext.set('groupAccept', new Error('Unlock your account first.')),
            // The worker failing at anything but what was served, said as it says one it doesn't know.
            (h: Awaited<ReturnType<typeof synced>>) => {
                h.results.groupAccept = () => {
                    throw new Error('Something went wrong on this device. Please try again.');
                };
            },
            (h: Awaited<ReturnType<typeof synced>>) => {
                h.ctx.guard.read = async () => {
                    throw new Error('The disk failed.');
                };
                h.results.groupAccept = ({ guard }) => {
                    if (guard === 'unreadable')
                        throw new Error('HushOS couldn’t check this right now.');
                };
            },
        ]) {
            const h = await synced();
            break_(h);
            const result = (await syncAll(h.ctx, listed)).get(GROUP);
            expect(result?.status).toBe('failed');
            expect(result).not.toHaveProperty('refused');
            expect((await h.state())?.trust).toBe('ok');
        }
    });
});

describe('the state as it is kept', () => {
    test('is sealed: only its folders’ ids are readable, and one put in its place says nothing until the next check', async () => {
        const h = await synced();
        const row = (await h.store.state(USER, GROUP))!;
        expect(row).toEqual({
            userId: USER,
            groupId: GROUP,
            folders: [AREA],
            envelope: expect.stringMatching(/^sealed:/),
            keys: [],
            // Made up here: it says nothing of the family.
            stay: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f-]{21}$/),
        });
        const open = h.results.groupStoreOpen!;
        h.results.groupStoreOpen = (input) =>
            input.store === 'states' && input.envelope.startsWith('sealed:')
                ? open(input)
                : { unreadable: true as const };
        await h.store.putState(USER, GROUP, async () => ({ ...row, envelope: 'put there' }));
        expect(await h.state()).toBeNull();
        expect((await syncGroup(h.ctx, GROUP)).status).toBe('accepted');
        expect(await h.state()).toMatchObject({ trust: 'ok', folders: { [AREA]: 'open' } });
    });

    test('a removal, a leave or a refusal heard as the account locks closes it, with its folders still known', async () => {
        for (const close of [
            (h: Awaited<ReturnType<typeof synced>>) => wipeGroup(h.ctx, GROUP),
            (h: Awaited<ReturnType<typeof synced>>) => {
                Object.assign(h.ctx.api, { leave: offline });
                return leaveFamily(h.ctx, GROUP, {});
            },
            (h: Awaited<ReturnType<typeof synced>>) => {
                h.results.groupAccept = () => {
                    throw refused('This member list is not signed.');
                };
                return syncGroup(h.ctx, GROUP);
            },
        ]) {
            const h = await synced();
            h.ctx.forgetFolders = offline;
            const { groupStoreOpen } = h.results;
            h.results.groupStoreOpen = () => {
                throw new Error('Unlock your account first.');
            };
            await expect(close(h)).rejects.toThrow();
            h.results.groupStoreOpen = groupStoreOpen;
            expect(await h.state()).toBeNull();
            expect((await h.store.state(USER, GROUP))?.folders).toEqual([AREA]);
        }
    });
});

/*
 * The folders' keys kept for the next launch (docs/family-fast-open-design.md 3.1): what a launch
 * draws before the server is asked, so every change that ends a family here has to take them.
 */
describe('what a launch may draw', () => {
    async function kept(list?: Record<string, number>) {
        const h = await synced(list);
        h.results.groupKeepArea = ({ workspaceId }) => ({
            envelope: `key of ${workspaceId}`,
            keyVersion: 1,
        });
        const keep = async () => {
            const result = await syncGroup(h.ctx, GROUP);
            if (result.status !== 'accepted') throw new Error(result.status);
            await keepAreas(h.ctx, GROUP, 'Lindqvist', result.areas);
        };
        await keep();
        const folders = async () =>
            (await drawable(h.ctx)).flatMap(({ areas }) => areas.map((area) => area.workspaceId));
        return { ...h, keep, folders };
    }

    test('is the folders a check opened, with the record beside them', async () => {
        const h = await kept({ [AREA]: 1, [AREA_2]: 1 });
        expect(await drawable(h.ctx)).toEqual([
            {
                groupId: GROUP,
                record: (await h.store.chain(USER, GROUP))!.envelope,
                areas: [
                    { workspaceId: AREA, keyVersion: 1, envelope: `key of ${AREA}` },
                    { workspaceId: AREA_2, keyVersion: 1, envelope: `key of ${AREA_2}` },
                ],
            },
        ]);
    });

    test('is nothing once the family is refused, left or let go of, and the keys are gone, not only unread', async () => {
        for (const end of [
            (h: Awaited<ReturnType<typeof kept>>) => {
                h.results.groupAccept = () => {
                    throw refused('This member list is not signed.');
                };
                return syncGroup(h.ctx, GROUP);
            },
            (h: Awaited<ReturnType<typeof kept>>) => {
                Object.assign(h.ctx.api, { leave: offline });
                return leaveFamily(h.ctx, GROUP, {});
            },
            (h: Awaited<ReturnType<typeof kept>>) => {
                h.ctx.forgetFolders = offline;
                return wipeGroup(h.ctx, GROUP);
            },
        ]) {
            const h = await kept();
            await expect(end(h)).rejects.toThrow();
            expect(await h.folders()).toEqual([]);
            expect((await h.store.state(USER, GROUP))?.keys).toEqual([]);
        }
    });

    test('is nothing where the state can’t be read: a locked account draws no family', async () => {
        const h = await kept();
        const { groupStoreOpen } = h.results;
        h.results.groupStoreOpen = () => {
            throw new Error('Unlock your account first.');
        };
        expect(await drawable(h.ctx)).toEqual([]);
        h.results.groupStoreOpen = groupStoreOpen;
        expect(await h.folders()).toEqual([AREA]);
    });

    test('loses a folder deleted from the family, and one whose key the check opened at another version', async () => {
        const h = await kept({ [AREA]: 1, [AREA_2]: 1 });
        h.family.areas = { [AREA_2]: 1 };
        await syncGroup(h.ctx, GROUP);
        expect(await h.folders()).toEqual([AREA_2]);
        const open = h.results.groupOpenArea!;
        h.results.groupOpenArea = (input) => ({ ...(open(input) as object), version: 2 }) as never;
        await syncGroup(h.ctx, GROUP);
        expect(await h.folders()).toEqual([]);
    });

    test('keeps a key over an earlier one, which another tab’s check hands in late', async () => {
        const h = await kept();
        const open = h.results.groupOpenArea!;
        const early = await syncGroup(h.ctx, GROUP);
        h.results.groupOpenArea = (input) => ({ ...(open(input) as object), version: 2 }) as never;
        h.results.groupKeepArea = () => ({ envelope: 'the later key', keyVersion: 2 });
        await h.keep();
        h.results.groupKeepArea = () => ({ envelope: 'the earlier key', keyVersion: 1 });
        await keepAreas(h.ctx, GROUP, 'Lindqvist', (early as { areas: AreaState[] }).areas);
        expect((await h.store.state(USER, GROUP))?.keys).toEqual([
            { workspaceId: AREA, keyVersion: 2, envelope: 'the later key' },
        ]);
    });

    test('takes no key from a check that ended after the family was refused', async () => {
        const h = await synced();
        h.results.groupKeepArea = () => ({ envelope: 'late', keyVersion: 1 });
        const result = await syncGroup(h.ctx, GROUP);
        const { areas } = result as { areas: AreaState[] };
        h.results.groupAccept = () => {
            throw refused('This member list is not signed.');
        };
        await expect(syncGroup(h.ctx, GROUP)).rejects.toThrow();
        await keepAreas(h.ctx, GROUP, 'Lindqvist', areas);
        expect((await h.store.state(USER, GROUP))?.keys).toEqual([]);
    });
});

describe('a check that ends after another', () => {
    test('writes nothing over a later member list, so a deleted folder’s copy still goes', async () => {
        const h = await synced();
        const end = await heldUp(h);
        h.server.head = 7;
        h.family.areas = { [AREA]: 1, [AREA_2]: 1 };
        await syncGroup(h.ctx, GROUP);
        const before = { ...h.ctx };
        h.ctx.forgetCopies = offline;
        h.server.head = 8;
        h.family.areas = { [AREA]: 1 };
        await syncGroup(h.ctx, GROUP);
        await end();
        expect((await h.state())?.folders).toEqual({ [AREA]: 'open', [AREA_2]: 'retired' });
        h.ctx.forgetCopies = (areas) => before.forgetCopies(areas);
        await syncGroup(h.ctx, GROUP);
        expect(h.copiesDeleted).toEqual([[AREA_2]]);
    });

    test('writes nothing where the record it wrote was set aside meanwhile', async () => {
        const h = await synced();
        const end = await heldUp(h);
        h.server.head = 7;
        h.family.areas = { [AREA]: 1, [AREA_2]: 1 };
        await syncGroup(h.ctx, GROUP);
        // As a check does with a record that doesn't open, before it starts again without one.
        await h.store.deleteChain(USER, GROUP);
        await end();
        expect((await h.state())?.folders).toEqual({ [AREA]: 'open', [AREA_2]: 'open' });
    });

    test('makes no member again of an account whose removal is being cleaned up', async () => {
        const h = await synced();
        const end = await heldUp(h);
        h.ctx.forgetFolders = offline;
        await expect(wipeGroup(h.ctx, GROUP)).rejects.toThrow();
        await end();
        expect((await h.state())?.membership).toBe('removed');
    });

    test('keeps nothing anew of a family let go of meanwhile', async () => {
        const h = await synced();
        const end = await heldUp(h);
        await wipeGroup(h.ctx, GROUP);
        await end();
        expect(await h.store.state(USER, GROUP)).toBeNull();
    });

    test('lifts no refusal it didn’t see', async () => {
        const h = await synced();
        const end = await heldUp(h);
        const accept = h.results.groupAccept!;
        h.results.groupAccept = () => {
            throw refused('This member list is not signed.');
        };
        await expect(syncGroup(h.ctx, GROUP)).rejects.toThrow();
        h.results.groupAccept = accept;
        await end();
        expect((await h.state())?.trust).toBe('suspended');
    });
});

describe('leaving a family', () => {
    test('is noted before it is asked, under the family’s lock, and then nothing of it is left', async () => {
        const h = await synced();
        let asked: unknown;
        Object.assign(h.ctx.api, {
            leave: async () => {
                asked = await h.state();
                await expect(h.ctx.lock(GROUP, async () => {})).rejects.toThrow('taken twice');
            },
        });
        expect(await leaveFamily(h.ctx, GROUP, {})).toEqual({ wiped: true });
        expect(asked).toMatchObject({ leaving: true, membership: 'member' });
        expect(await h.state()).toBeNull();
        expect(h.mirrorsDeleted).toEqual([[AREA]]);
    });

    test('a check beside it, without the family’s lock, leaves the note and draws nothing', async () => {
        const h = await synced();
        let beside: unknown;
        Object.assign(h.ctx.api, {
            leave: async () => {
                await syncLocked(h.ctx, GROUP, { flush: false, unheld: true });
                beside = await h.state();
                throw noAnswer();
            },
        });
        await expect(leaveFamily(h.ctx, GROUP, {})).rejects.toThrow();
        expect(beside).toMatchObject({ leaving: true, membership: 'member' });
        expect((await h.state())?.leaving).toBe(true);
    });

    test('a refusal takes the note back; no answer leaves it, until a check says this account is still in', async () => {
        const h = await synced();
        const leave = (error: Error) => {
            Object.assign(h.ctx.api, {
                leave: async () => {
                    throw error;
                },
            });
            return expect(leaveFamily(h.ctx, GROUP, {})).rejects.toBe(error);
        };
        await leave(refusal(409, 'ends-lapsed'));
        expect((await h.state())?.leaving).toBe(false);
        for (const lost of [noAnswer(), refusal(503, 'unavailable'), refusal(404, 'not-member')]) {
            await leave(lost);
            expect((await h.state())?.leaving).toBe(true);
        }
        const { rosters } = h.ctx.api;
        Object.assign(h.ctx.api, { rosters: offline });
        await syncAll(h.ctx, listed);
        expect((await h.state())?.leaving).toBe(true);
        Object.assign(h.ctx.api, { rosters });
        await syncAll(h.ctx, listed);
        expect((await h.state())?.leaving).toBe(false);
    });
});

test('a removal is written down before anything is deleted, and its folders are named by what opened here', async () => {
    const h = await synced({ [AREA]: 1, [AREA_2]: 1 });
    // The record went in another tab, and the pin was never saved: only the state still names them.
    await h.store.deleteChain(USER, GROUP);
    h.settings.doc.groups = {};
    Object.assign(h.ctx.api, {
        rosters: async () => {
            throw refusal(404, 'not-member');
        },
    });
    const before = { ...h.ctx };
    h.ctx.forgetFolders = async () => {
        throw new Error('Device storage is busy in another tab.');
    };
    expect((await syncAll(h.ctx, [])).get(GROUP)?.status).toBe('failed');
    expect((await h.state())?.membership).toBe('removed');
    // Held here until all of it is gone, so the next pass asks again and finishes.
    h.ctx.forgetFolders = (areas) => before.forgetFolders(areas);
    expect((await syncAll(h.ctx, [])).get(GROUP)).toEqual({ status: 'wiped' });
    expect(h.mirrorsDeleted).toEqual([[AREA, AREA_2]]);
    expect(await h.state()).toBeNull();
});

describe('the folders kept of a family', () => {
    test('one deleted from the family leaves the device, and stays known until its copy has gone', async () => {
        const h = await synced({ [AREA]: 1, [AREA_2]: 1 });
        const before = { ...h.ctx };
        h.ctx.forgetCopies = async () => {
            throw new Error('Device storage is busy in another tab.');
        };
        h.family.areas = { [AREA_2]: 1 };
        expect((await syncGroup(h.ctx, GROUP)).status).toBe('accepted');
        expect((await h.state())?.folders).toEqual({ [AREA]: 'retired', [AREA_2]: 'open' });
        h.ctx.forgetCopies = (areas) => before.forgetCopies(areas);
        expect((await syncGroup(h.ctx, GROUP)).status).toBe('accepted');
        expect(h.copiesDeleted).toEqual([[AREA]]);
        expect((await h.state())?.folders).toEqual({ [AREA_2]: 'open' });
    });

    test('one named by a row whose state doesn’t open loses its copy only if this family deleted it', async () => {
        const h = await synced({ [AREA]: 1, [AREA_2]: 1 });
        const elsewhere = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
        const row = (await h.store.state(USER, GROUP))!;
        const folders = [...row.folders, elsewhere];
        await h.store.putState(USER, GROUP, async () => ({ ...row, folders, envelope: null }));
        h.family.areas = { [AREA_2]: 1 };
        expect((await syncGroup(h.ctx, GROUP)).status).toBe('accepted');
        expect(h.copiesDeleted).toEqual([[AREA]]);
        expect((await h.state())?.folders).toEqual({ [AREA_2]: 'open' });
    });

    test('one whose key never opened here isn’t one of them, and one the server only leaves out stays', async () => {
        const h = await synced({ [AREA]: 1 });
        h.family.areas = { [AREA]: 1, [AREA_2]: 1 };
        const open = h.results.groupOpenArea!;
        h.results.groupOpenArea = (input) => {
            if (input.workspaceId === AREA_2) throw new Error('This folder isn’t the family’s.');
            return open(input);
        };
        await syncGroup(h.ctx, GROUP);
        expect((await h.state())?.folders).toEqual({ [AREA]: 'open' });
        Object.assign(h.ctx.api, { spaces: async () => ({ spaces: [] }) });
        await syncGroup(h.ctx, GROUP);
        expect((await h.state())?.folders).toEqual({ [AREA]: 'open' });
        expect(h.copiesDeleted).toEqual([]);
    });
});

test('a self-grant is stored once the settings pin is settled, and only the settled acceptance’s', async () => {
    const h = await synced();
    h.family.selfGrants = true;
    h.server.head = 7;
    const stored: { grant: unknown; pinned: GroupPin | undefined }[] = [];
    Object.assign(h.ctx.api, {
        putSelfGrant: async (_group: string, _workspace: string, grant: unknown) => {
            stored.push({ grant, pinned: h.settings.doc.groups?.[GROUP] });
        },
    });
    // Another device saves while the folders are opened: what was opened under the first acceptance
    // is opened again under the second, which reached a later member list.
    const open = h.results.groupOpenArea!;
    let first = true;
    h.results.groupOpenArea = (input) => {
        const opened = open(input);
        if (first) {
            first = false;
            h.server.head = 8;
            h.settings.doc.groups![GROUP] = pinAt(8);
        }
        return opened;
    };
    expect((await syncGroup(h.ctx, GROUP)).status).toBe('accepted');
    expect(stored).toMatchObject([
        { grant: { for: AREA, roster: 8 }, pinned: { rosterVersion: 8, areas: { [AREA]: 1 } } },
    ]);
});
