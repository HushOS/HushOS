import { beforeEach, expect, test, vi } from 'vitest';

/*
 * What a browser says of a family's stand-in (docs/groups-design.md 3.7, "Who is told"), through the push
 * worker's own question. The event names nobody; the names are the family's list's.
 */
const ME = 'a1a1a1a1-0000-4000-8000-000000000001';
const SAM = 'b2b2b2b2-0000-4000-8000-000000000002';
const FAMILY = 'c3c3c3c3-0000-4000-8000-000000000003';
const READY = '2027-01-27T10:14:00.000Z';

// Before anything reads the clock's zone: the hour in a notice is this browser's own.
vi.hoisted(() => vi.stubEnv('TZ', 'Europe/Berlin'));
const server = vi.hoisted(() => ({
    event: {} as object,
    family: null as {
        group: { name: string };
        members: { userId: string; name: string; state?: string; roles?: string[] }[];
        takeover?: { userId: string; readyAt: string };
    } | null,
    /* What happens while the family is asked for. */
    meanwhile: null as (() => void) | null,
}));
vi.mock('@/lib/platform/api-client', () => ({
    apiClient: () => ({
        notifications: () => ({ get: async () => ({ notification: server.event }) }),
    }),
    unwrap: async (answer: Promise<unknown>) => answer,
}));
vi.mock('@/lib/groups/api', () => ({
    groupsApi: {
        group: async (id: string) => {
            await Promise.resolve();
            server.meanwhile?.();
            if (id !== FAMILY || !server.family) throw new Error('not a member');
            return server.family;
        },
    },
}));

const worker = new EventTarget();
vi.stubGlobal('PushManager', class {});
vi.stubGlobal('Notification', { permission: 'denied' });
Object.defineProperty(navigator, 'serviceWorker', { value: worker, configurable: true });
const { authClient } = await import('@/lib/auth/auth-client');
const { answerPushes, TAKEOVER_NEWS } = await import('./web-push');
answerPushes(ME, () => {});

/* The worker asks this tab for the words of a push. */
function ask(kind: string, data: object = {}) {
    server.event = {
        id: 'e',
        createdAt: new Date().toISOString(),
        kind,
        data: { groupId: FAMILY, ...data },
    };
    return new Promise<{ body: string; url: string; about: string } | null>((answer) => {
        const message = new Event('message');
        Object.assign(message, {
            data: { type: 'push-notice', id: 'e' },
            ports: [{ postMessage: answer }],
        });
        worker.dispatchEvent(message);
    });
}
const body = async (kind: string, data?: object) => (await ask(kind, data))?.body ?? null;

beforeEach(() => {
    authClient.store.setState({ unlockedUserId: ME });
    server.family = {
        group: { name: 'Walker' },
        members: [
            { userId: ME, name: 'Maya Lindqvist' },
            { userId: SAM, name: 'Sam Walker' },
        ],
    };
    server.meanwhile = null;
});
/* The family's answer: `who` is taking over, or manages it by now. */
const runs = (who: string, readyAt = READY) => {
    server.family!.takeover = { userId: who, readyAt };
};
const manages = (who: string) => {
    for (const member of server.family!.members)
        Object.assign(member, { state: 'active', roles: member.userId === who ? ['members'] : [] });
};

test('each kind has its words, to Sam and to the others', async () => {
    const sam = { standInUserId: SAM, readyAt: READY };
    const self = { standInUserId: ME, readyAt: READY };
    const asked =
        'Sam asked to take over Walker. Open HushOS to stop this. Otherwise Sam can from 27 January, 11:14.';
    const mine = 'You asked to take over Walker. You can from 27 January, 11:14.';
    const said: Record<string, string | null> = {};
    said.named = await body('stand-in-named');
    runs(SAM);
    said.asked = await body('takeover-asked', sam);
    said.askedFamily = await body('takeover-asked-family', sam);
    said.soon = await body('takeover-soon', sam);
    runs(ME);
    said.askedSelf = await body('takeover-asked', self);
    runs(ME, new Date(Date.now() - 60_000).toISOString());
    said.ready = await body('takeover-ready');
    delete server.family!.takeover;
    said.stopped = await body('takeover-stopped', sam);
    manages(SAM);
    said.done = await body('takeover-done', sam);
    said.doneFamily = await body('takeover-done-family', sam);
    manages(ME);
    said.doneSelf = await body('takeover-done', self);
    expect(said).toEqual({
        named: 'You’re the stand-in for Walker.',
        asked,
        askedSelf: mine,
        askedFamily: 'Sam asked to take over Walker.',
        soon: asked,
        stopped: 'Sam’s takeover was stopped.',
        ready: 'You can take over Walker now.',
        done: 'Sam now manages Walker.',
        doneSelf: 'You now manage Walker.',
        doneFamily: 'Sam now manages Walker.',
    });
});

test('a tap opens the family’s page, and what came of an asking takes its place on screen', async () => {
    runs(SAM);
    const asked = await ask('takeover-asked', { standInUserId: SAM, readyAt: READY });
    const stopped = await ask('takeover-stopped', { standInUserId: SAM });
    expect(asked?.url).toBe('/app/family');
    expect(stopped?.about).toBe(asked?.about);
});

test('nothing is said without both names, or by a locked tab', async () => {
    const sam = { standInUserId: SAM };
    server.family!.members.pop();
    expect(await body('takeover-stopped', sam)).toBeNull();
    server.family!.members.push({ userId: SAM, name: '\u202e\u200b' });
    expect(await body('takeover-stopped', sam)).toBeNull();
    server.family = null;
    expect(await body('stand-in-named')).toBeNull();
    server.family = { group: { name: 'Walker' }, members: [{ userId: SAM, name: 'Sam' }] };
    authClient.store.setState({ unlockedUserId: null });
    expect(await body('takeover-stopped', sam)).toBeNull();
});

test('an asking that comes late says nothing of one that was stopped since, or of another', async () => {
    const sam = { standInUserId: SAM, readyAt: READY };
    const late = async () => [
        await ask('takeover-asked', sam),
        await ask('takeover-asked-family', sam),
        await ask('takeover-soon', sam),
    ];
    // Null is the browser's general line, in a place of its own: "was stopped" stays on screen.
    expect(await late()).toEqual([null, null, null]);
    expect(await ask('takeover-ready')).toBeNull();
    runs(ME);
    expect(await late()).toEqual([null, null, null]);
    runs(SAM);
    expect(await ask('takeover-ready')).toBeNull();
    runs(SAM, '2027-01-26T10:14:00.000Z');
    expect(await late()).toEqual([null, null, null]);
    // The day can move on, and the family's own is the one that is true.
    runs(SAM, '2027-01-29T10:14:00.000Z');
    expect((await ask('takeover-asked', sam))?.body).toContain('Sam can from 29 January, 11:14.');
});

test('“you can take over now”, a day late, is not said of somebody else’s, nor of a second asking that isn’t due', async () => {
    runs(ME, new Date(Date.now() - 60_000).toISOString());
    expect(await body('takeover-ready')).toBe('You can take over Walker now.');
    // Somebody else's, and due.
    runs(SAM, new Date(Date.now() - 60_000).toISOString());
    expect(await ask('takeover-ready')).toBeNull();
    // Stopped, and asked again: thirty days from then.
    runs(ME, new Date(Date.now() + 30 * 86_400_000).toISOString());
    expect(await ask('takeover-ready')).toBeNull();
});

test('“you can take over now” is said though the clock that recorded it is behind the family’s', async () => {
    // Recorded as it was due, by a clock twenty minutes behind.
    runs(ME, new Date(Date.now() + 20 * 60_000).toISOString());
    expect(await body('takeover-ready')).toBe('You can take over Walker now.');
});

test('another account by the time the notice was read: no words, and no news for that one', async () => {
    const heard = vi.fn();
    window.addEventListener(TAKEOVER_NEWS, heard);
    runs(SAM);
    const said = ask('takeover-asked', { standInUserId: SAM, readyAt: READY });
    authClient.store.setState({ unlockedUserId: SAM });
    expect(await said).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    window.removeEventListener(TAKEOVER_NEWS, heard);
});

test('“now manages” is said only of somebody who still does', async () => {
    const sam = { standInUserId: SAM };
    manages(ME);
    expect(await body('takeover-done', sam)).toBeNull();
    expect(await body('takeover-done-family', sam)).toBeNull();
    manages(SAM);
    Object.assign(server.family!.members.at(-1)!, { state: 'removed' });
    expect(await body('takeover-done', sam)).toBeNull();
});

test('HushOS locked, or in somebody else’s hands, while the names were on their way: nothing is named', async () => {
    const others: (string | null)[] = [null, SAM];
    for (const unlockedUserId of others) {
        authClient.store.setState({ unlockedUserId: ME });
        server.meanwhile = () => authClient.store.setState({ unlockedUserId });
        expect(await ask('takeover-stopped', { standInUserId: SAM })).toBeNull();
    }
});
