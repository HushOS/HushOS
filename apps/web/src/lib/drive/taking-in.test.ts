import { uploadAudienceDigest } from '@hushos/crypto/backup-record';
import type { TakenIn, WaitingFile } from '@hushos/drive/add-links-client';
import type { WaitingFilesView } from '@hushos/drive/api';
import type { Opener } from '@hushos/drive/openers';
import { expect, test } from 'vitest';
import {
    createTakingIn,
    NO_ARRIVALS,
    type Arrivals,
    type TakingInParts,
} from '@/lib/drive/taking-in';

/*
 * What strangers sent through Maya's links, on its way into her folders: nobody she wasn't told of sees
 * it there, a damaged file never goes in, and none is dropped without a word.
 */

const [WS, INBOX, OTHER, LINK] = ['ws', 'inbox', 'other', 'link'];
const file = (id: string, over: object = {}) =>
    ({
        file: { id, linkId: LINK, objectId: `object-${id}` },
        workspaceId: WS,
        opened: { name: `${id}.pdf`, mime: null, modified: null, from: 'Erik', size: 1 },
        ...over,
    }) as unknown as WaitingFile;
const opener = (id: string, over: Partial<Opener> = {}): Opener => ({
    kind: 'person',
    id,
    email: `${id}@example.com`,
    shares: ['s'],
    served: true,
    noted: true,
    ...over,
});

function drive() {
    const server = {
        files: [] as WaitingFile[],
        trashed: [] as string[],
        openers: [] as Opener[],
        damaged: [] as string[],
        frozen: [] as string[],
        answer: (id: string): TakenIn => ({ id, status: 'gone' }),
        sent: [] as { into: string; names: string[]; audience: string }[],
        here: true,
    };
    let shown: Arrivals = NO_ARRIVALS;
    const takingIn = createTakingIn((now) => (shown = now));
    const parts: TakingInParts = {
        stands: () => server.here,
        waiting: async () => ({
            files: server.files,
            links: [
                { id: LINK, workspaceId: WS, nodeId: INBOX, trashed: server.trashed },
            ] as WaitingFilesView['links'],
            after: null,
        }),
        writable: () => true,
        folder: async ({ workspaceId, folderId }) => ({
            folder: {
                id: folderId,
                workspaceId,
                keyEpoch: 1,
                frozen: server.frozen.includes(folderId),
            } as never,
            names: new Set(['a.pdf']),
        }),
        openers: async () => server.openers,
        groupOf: () => null,
        prove: async ({ file: { id } }) => !server.damaged.includes(id),
        takeIn: async (folder, files, audience) => {
            server.sent.push({ into: folder.id, names: files.map(({ name }) => name), audience });
            const answers = files.map(({ file: { file: sent } }) => server.answer(sent.id));
            const left = answers.flatMap(({ id, status }) => (status === 'refused' ? [id] : []));
            server.files = server.files.filter(
                (one) =>
                    left.includes(one.file.id) ||
                    !files.some((sent) => sent.file.file.id === one.file.id),
            );
            return answers;
        },
        freeName: (name, taken) => (taken.has(name) ? `2-${name}` : name),
        landed: () => {},
    };
    const aside = () => shown.aside.map(({ file: { file: it }, why }) => [it.id, why]);
    return { server, takingIn, round: () => takingIn.round(parts), aside, now: () => shown };
}

test('somebody she wasn’t told of can open the folder: nothing goes in until she says so', async () => {
    const { server, takingIn, round, aside, now } = drive();
    server.files = [file('a'), file('b')];
    server.openers = [opener('sam'), opener('eve', { noted: false })];
    await round();
    expect(server.sent).toEqual([]);
    expect(aside()).toEqual([
        ['a', 'seen'],
        ['b', 'seen'],
    ]);
    const [first] = now().aside;
    expect(first?.why === 'seen' && first.by.map(({ id }) => id)).toEqual(['eve']);
    takingIn.agree(now().aside);
    // Somebody else again by the time she said yes: that was no yes to them.
    server.openers.push(opener('mallory', { noted: false }));
    await round();
    expect(server.sent).toEqual([]);
    takingIn.agree(now().aside);
    await round();
    expect(server.sent).toEqual([
        {
            into: INBOX,
            names: ['2-a.pdf', 'b.pdf'],
            audience: uploadAudienceDigest(['person:sam', 'person:eve', 'person:mallory']),
        },
    ]);
    expect(now().aside).toEqual([]);
});

test('a damaged file stays out, one that doesn’t open too, and the rest go in', async () => {
    const { server, round, aside } = drive();
    server.files = [
        file('a'),
        file('cut'),
        file('shut', { opened: undefined, error: 'file' }),
        file('key', { opened: undefined, error: 'link' }),
        file('b', { opened: { name: null, mime: null, modified: null, from: null, size: 1 } }),
    ];
    server.damaged = ['cut'];
    await round();
    expect(server.sent.map(({ names }) => names)).toEqual([['2-a.pdf', 'Unnamed file']]);
    expect(aside()).toEqual([
        ['shut', 'damaged'],
        ['key', 'unopened'],
        ['cut', 'damaged'],
    ]);
});

test('a folder that can’t take them: said, tried again, and another one takes them', async () => {
    const { server, takingIn, round, aside, now } = drive();
    server.files = [file('a')];
    server.frozen = [INBOX];
    await round();
    expect([server.sent, aside()]).toEqual([[], [['a', 'folder']]]);
    takingIn.choose(now().aside, { workspaceId: WS, folderId: OTHER });
    await round();
    expect(server.sent.map(({ into }) => into)).toEqual([OTHER]);
    expect(now()).toEqual({ adding: new Map(), aside: [] });
});

test('refused for the moment it waits unsaid; refused for good it is said', async () => {
    const { server, round, aside } = drive();
    server.files = [file('a'), file('b')];
    server.answer = (id) => ({
        id,
        status: 'refused',
        code: id === 'a' ? 'rotating' : 'too-deep',
        message: '',
    });
    await round();
    expect(aside()).toEqual([['b', 'folder']]);
    server.answer = (id) => ({ id, status: 'gone' });
    await round();
    expect([server.files, aside()]).toEqual([[], []]);
});

test('for a folder in the Trash nothing is tried, and after a lock nothing is sent', async () => {
    const { server, round, aside } = drive();
    server.files = [file('a')];
    server.trashed = [INBOX];
    await round();
    server.trashed = [];
    server.here = false;
    await round();
    expect([server.sent, aside()]).toEqual([[], []]);
});
