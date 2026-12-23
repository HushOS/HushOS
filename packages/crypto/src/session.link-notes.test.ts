import { describe, expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from './session';

/*
 * The private notes on one's links, in the worker: under the settings key of the account unlocked
 * there and no other, and one that doesn't open takes none of the others with it.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [USER, OTHER, WORKSPACE, NODE, LINK, SECOND, THIRD] = [1, 2, 3, 4, 5, 6, 7].map(uuid) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
];

/* An account unlocked on one device, its settings key open. */
async function unlocked(userId: string) {
    const deviceKey = await createDeviceKey();
    const root = crypto.getRandomValues(new Uint8Array(32));
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    const session = createCryptoSession();
    let id = 0;
    const call = <K extends keyof CryptoRequests>(operation: K, input: CryptoRequests[K]) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<CryptoResults[K]>;
    await call('restore', { deviceKey, bundle });
    const { settingsKey } = await call('settingsKeyCreate', { userId });
    await call('settingsKeyOpen', { userId, settingsKey });
    const seal = async (linkId: string, note: string, as = userId) =>
        (
            await call('driveLinkNoteSeal', {
                userId: as,
                workspaceId: WORKSPACE,
                nodeId: NODE,
                linkId,
                note,
            })
        ).envelope;
    const open = async (links: Record<string, string>, as = userId) =>
        (
            await call('driveLinkNotesOpen', {
                userId: as,
                links: Object.entries(links).map(([linkId, envelope]) => ({
                    workspaceId: WORKSPACE,
                    nodeId: NODE,
                    linkId,
                    envelope,
                })),
            })
        ).notes;
    return { seal, open };
}

describe('a link’s private note, in the worker', () => {
    test('a note that doesn’t open is null in its place, and the others are read', async () => {
        const { seal, open } = await unlocked(USER);
        const [first, third] = [await seal(LINK, ' Erik '), await seal(THIRD, 'Tax papers')];
        for (const second of [first, 'AA', '%', await seal(OTHER, 'another link’s')])
            expect(await open({ [LINK]: first, [SECOND]: second, [THIRD]: third })).toEqual([
                'Erik',
                null,
                'Tax papers',
            ]);
        // One the server put on a link with an id that is none.
        expect(await open({ [LINK]: first, link: third })).toEqual(['Erik', null]);
    });

    test('nobody else’s are sealed or read here, and an account reads only its own', async () => {
        const [mine, theirs] = [await unlocked(USER), await unlocked(OTHER)];
        const note = await mine.seal(LINK, 'Erik');
        await expect(mine.seal(LINK, 'Erik', OTHER)).rejects.toThrow('Unlock your account');
        await expect(mine.open({ [LINK]: note }, OTHER)).rejects.toThrow('Unlock your account');
        expect(await theirs.open({ [LINK]: note })).toEqual([null]);
    });
});
