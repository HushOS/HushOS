import { uploadAudienceDigest } from '@hushos/crypto/backup-record';
import type { ReadBackFile, TakenIn, WaitingFile } from '@hushos/drive/add-links-client';
import type { WaitingFilesView } from '@hushos/drive/api';
import type { Opener } from '@hushos/drive/openers';
import { expect, test } from 'vitest';
import {
    asideAnywhere,
    asideGroups,
    asideIn,
    createTakingIn,
    deleteEach,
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

/* What the server answers of one that waits on. */
const STAYS = new Set(['refused', 'unanswered']);
function drive() {
    const server = {
        files: [] as WaitingFile[],
        trashed: [] as string[],
        openers: [] as Opener[],
        damaged: [] as string[],
        frozen: [] as string[],
        shut: [] as string[],
        lost: [] as string[],
        writable: true,
        /* What happens while the files are read. */
        meanwhile: () => {},
        /* And while they are sealed. */
        sealing: () => {},
        answer: (id: string): TakenIn => ({ id, status: 'gone' }),
        /* The next read back gives no answer. */
        silent: false,
        sent: [] as { into: string; names: string[]; audience: string }[],
        here: true,
        decides: true,
        readBack: [] as ReadBackFile[][],
        /* The folder in which the next file read back doesn't open, and how it is to be made again. */
        brokenIn: '',
        again: [] as ({ audience: string; name: string } | null)[],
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
        writable: () => server.writable,
        folder: async ({ workspaceId, folderId }) => {
            if (server.lost.includes(folderId)) throw new Error('No answer.');
            return {
                folder: {
                    id: folderId,
                    workspaceId,
                    keyEpoch: 1,
                    frozen: server.frozen.includes(folderId),
                } as never,
                opens: !server.shut.includes(folderId),
                names: new Set(['a.pdf']),
            };
        },
        openers: async () => server.openers,
        groupOf: () => null,
        decides: () => server.decides,
        readBack: async (_workspaceId, files, beforeSend, again) => {
            beforeSend();
            if (server.brokenIn) server.again.push(await again(files[0]!, server.brokenIn));
            if (server.silent) throw new TypeError('network');
            server.readBack.push(files);
            return files.map(() => 'same');
        },
        prove: async ({ file: { id } }) => {
            server.meanwhile();
            return !server.damaged.includes(id);
        },
        takeIn: async (folder, files, audience, beforeSend) => {
            server.sealing();
            beforeSend();
            server.sent.push({ into: folder.id, names: files.map(({ name }) => name), audience });
            const answers = files.map(({ file: { file: sent } }) => server.answer(sent.id));
            const left = answers.flatMap(({ id, status }) => (STAYS.has(status) ? [id] : []));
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

test('one that waits for the settings key is said nothing of, and holds up none of the others', async () => {
    const { server, now, round } = drive();
    server.files = [file('own', { opened: undefined, error: 'wait' }), file('b')];
    await round();
    expect(server.sent.map(({ names }) => names)).toEqual([['b.pdf']]);
    expect(now().aside).toEqual([]);
});

test('a question about it stands meanwhile, and a yes takes it in only once it opens again', async () => {
    const { server, takingIn, round, aside, now } = drive();
    server.files = [file('a')];
    server.openers = [opener('eve', { noted: false })];
    await round();
    server.files = [file('a', { opened: undefined, error: 'wait' })];
    await round();
    expect(aside()).toEqual([['a', 'seen']]);
    takingIn.agree(now().aside);
    await round();
    expect(server.sent).toEqual([]);
    server.files = [file('a')];
    await round();
    expect(server.sent.map(({ names }) => names)).toEqual([['2-a.pdf']]);
    expect(aside()).toEqual([]);
});

test('a damaged file stays out, one that doesn’t open too, and the rest go in', async () => {
    const { server, round, aside } = drive();
    server.files = [
        file('a'),
        file('cut'),
        file('shut', { opened: undefined, error: 'file' }),
        file('key', { opened: undefined, error: 'link' }),
        file('new', { opened: undefined, error: 'later' }),
        file('b', { opened: { name: null, mime: null, modified: null, from: null, size: 1 } }),
    ];
    server.damaged = ['cut'];
    await round();
    expect(server.sent.map(({ names }) => names)).toEqual([['2-a.pdf', 'Unnamed file']]);
    expect(aside()).toEqual([
        ['shut', 'damaged'],
        ['key', 'unopened'],
        ['new', 'later'],
        ['cut', 'damaged'],
    ]);
    // HushOS was updated meanwhile: nobody has to ask for it again.
    server.files = [file('new')];
    await round();
    expect(server.sent.at(-1)!.names).toEqual(['new.pdf']);
    expect(aside()).toEqual([]);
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

test('“Add here” means the folder that is shown, not one chosen before it', async () => {
    const { server, takingIn, round, now } = drive();
    server.files = [file('a')];
    server.openers = [opener('eve', { noted: false })];
    await round();
    server.lost = [OTHER];
    takingIn.choose(now().aside, { workspaceId: WS, folderId: OTHER });
    await round();
    expect(server.sent).toEqual([]);
    expect(now().aside.map(({ folderId }) => folderId)).toEqual([INBOX]);
    takingIn.agree(now().aside);
    server.lost = [];
    await round();
    expect(server.sent.map(({ into }) => into)).toEqual([INBOX]);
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

test('a family folder this device let go of takes what was set aside for it along, and no other’s', async () => {
    const { server, takingIn, round, aside } = drive();
    server.files = [file('a', { workspaceId: 'family' }), file('b')];
    server.frozen = [INBOX];
    await round();
    expect(aside()).toHaveLength(2);
    takingIn.left('family');
    expect(aside()).toEqual([['b', 'folder']]);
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

test('a folder that doesn’t open here, or one above it, takes nothing, and that is said', async () => {
    const { server, round, aside } = drive();
    server.files = [file('a')];
    server.shut = [INBOX];
    await round();
    expect([server.sent, aside()]).toEqual([[], [['a', 'folder']]]);
});

test('one whose name can’t be used, or that couldn’t be sealed, is set aside and the rest go in', async () => {
    const { server, round, aside } = drive();
    const named = { mime: null, modified: null, from: null, size: 1 };
    server.files = [
        file('long', { opened: { ...named, name: 'x'.repeat(256) } }),
        file('b'),
        file('c'),
    ];
    server.answer = (id) => ({ id, status: id === 'c' ? 'unsealed' : 'gone' });
    await round();
    expect(server.sent.map(({ names }) => names)).toEqual([['b.pdf', 'c.pdf']]);
    expect(aside()).toEqual([
        ['long', 'folder'],
        ['c', 'folder'],
    ]);
});

test('one no answer came for waits as it was, without a word, and goes again at the next round', async () => {
    const { server, round, aside } = drive();
    server.files = [file('a'), file('b')];
    server.answer = (id) =>
        id === 'b' ? { id, status: 'unanswered', error: new Error() } : { id, status: 'gone' };
    await round();
    expect(aside()).toEqual([]);
    await round();
    expect(server.sent.map(({ names }) => names)).toEqual([['2-a.pdf', 'b.pdf'], ['b.pdf']]);
});

test('in a family that isn’t checked, or that she can’t change, nothing is asked about', async () => {
    const { server, round, aside } = drive();
    server.files = [file('a'), file('shut', { opened: undefined, error: 'file' })];
    server.frozen = [INBOX];
    await round();
    expect(aside()).toHaveLength(2);
    server.writable = false;
    await round();
    expect([server.sent, aside()]).toEqual([[], []]);
});

test('nothing goes in once the folder can’t be changed any more, however far the files are', async () => {
    const { server, round, now } = drive();
    server.files = [file('a')];
    server.sealing = () => (server.writable = false);
    await round();
    expect(server.sent).toEqual([]);
    server.sealing = () => {};
    server.writable = true;
    await round();
    expect(server.sent).toHaveLength(1);
    expect(now()).toEqual(NO_ARRIVALS);
});

test.each(['meanwhile', 'sealing'] as const)(
    'a file sent to another folder while the first is tried again goes there alone (%s)',
    async (when) => {
        const { server, takingIn, round, now } = drive();
        server.files = [file('a'), file('b')];
        server.frozen = [INBOX];
        await round();
        const [a] = now().aside;
        // The folder takes them again by the time she has chosen.
        server.frozen = [];
        server[when] = () => takingIn.choose([a!], { workspaceId: WS, folderId: OTHER });
        await round();
        await round();
        const into = server.sent.flatMap(({ into: at, names }) => names.map((name) => [name, at]));
        expect(new Map(into as [string, string][])).toEqual(
            new Map([
                ['2-a.pdf', OTHER],
                ['b.pdf', INBOX],
            ]),
        );
        expect(into).toHaveLength(2);
    },
);

test('another folder is one of the same drive, or it is none', async () => {
    const { server, takingIn, round, now } = drive();
    server.files = [file('a')];
    server.frozen = [INBOX];
    await round();
    takingIn.choose(now().aside, { workspaceId: 'family', folderId: OTHER });
    await round();
    expect(server.sent).toEqual([]);
});

test('they are answered together only where the very same people would see them', async () => {
    const { server, round, now } = drive();
    const [eve, mallory] = ['eve', 'mallory'].map((id) => opener(id, { noted: false }));
    server.files = [file('a')];
    server.openers = [eve!];
    await round();
    const [a] = now().aside;
    server.files = [file('b'), file('c')];
    server.openers = [eve!, mallory!];
    await round();
    const [b, c] = now().aside;
    // The same two, told in another order.
    const turned = { ...c!, why: 'seen' as const, by: [mallory!, eve!] };
    const groups = asideGroups([a!, b!, turned]);
    expect(groups.map(({ files }) => files.map((one) => one.file.file.id))).toEqual([
        ['a'],
        ['b', 'c'],
    ]);
    expect(new Set(groups.map(({ key }) => key)).size).toBe(2);
});

test('deleting several stops with the session, or once their drive can’t be changed', async () => {
    const { server, round, now } = drive();
    server.files = ['a', 'b', 'c'].map((id) => file(id));
    server.frozen = [INBOX];
    await round();
    const files = now().aside;
    for (const [over, says] of [
        ['session', null],
        ['drive', 'Not checked yet.'],
    ] as const) {
        let ended = false;
        const [sent, gone]: string[][] = [[], []];
        const run = deleteEach(files, {
            stands: () => !(ended && over === 'session'),
            refused: () => (ended && over === 'drive' ? says : null),
            remove: async (one, beforeSend) => {
                // It ends while the second waits to be sent.
                if (one.file.file.id === 'b') ended = true;
                beforeSend();
                sent!.push(one.file.file.id);
            },
            gone: (one) => gone!.push(one.file.file.id),
        });
        await (says ? expect(run).rejects.toThrow(says) : run);
        expect([sent, gone]).toEqual([['a'], ['a']]);
    }
});

/* A family's folder (docs/editable-links-design.md 19): any member's device, whoever made the link. */
const made = (id: string, takenSeq = 7) =>
    ({
        id,
        status: 'taken',
        takenSeq,
        name: `${id}.pdf`,
        node: { id: `node-${id}`, currentVersion: { id: `version-${id}` } },
    }) as unknown as TakenIn;

test('what was taken in is read back, as it was made, before the round ends', async () => {
    const { server, round, aside } = drive();
    server.files = [file('a'), file('b'), file('c')];
    // Another device had been first with b: its name is that one's. c was my files', with nothing to read back.
    server.answer = (id) =>
        id === 'a'
            ? made(id)
            : ({
                  ...made(id, 5),
                  name: undefined,
                  ...(id === 'c' && { takenSeq: undefined }),
              } as TakenIn);
    await round();
    expect(server.readBack).toMatchObject([
        [
            { file: { id: 'a' }, nodeId: 'node-a', versionId: 'version-a', takenSeq: 7 },
            { file: { id: 'b' }, nodeId: 'node-b', versionId: 'version-b', takenSeq: 5 },
        ],
    ]);
    expect(server.readBack[0]!.map(({ name }) => name)).toEqual(['a.pdf', undefined]);
    expect(aside()).toEqual([]);
});

test('one that somebody’s device took in and never read back is read back here, and not taken in again', async () => {
    const { server, round, aside } = drive();
    const left = { nodeId: 'node-a', versionId: 'version-a', takenSeq: 7 };
    const one = file('a');
    server.files = [{ ...one, file: { ...one.file, taken: left } } as WaitingFile, file('b')];
    await round();
    expect(server.sent.map(({ names }) => names)).toEqual([['b.pdf']]);
    expect(server.readBack).toMatchObject([[{ file: { id: 'a' }, ...left }]]);
    expect(aside()).toEqual([]);

    // Where this device may not write, it is somebody else's to do.
    server.writable = false;
    await round();
    expect(server.readBack).toHaveLength(1);
});

test('no answer to the reading back leaves the file in the folder and the round going', async () => {
    const { server, round, aside } = drive();
    server.files = [file('a')];
    server.answer = (id) => made(id);
    server.silent = true;
    await round();
    expect([server.sent.length, aside()]).toEqual([1, []]);
});

test('nothing is let go of once the folder can’t be changed any more', async () => {
    const { server, round } = drive();
    server.files = [file('a')];
    server.answer = (id) => {
        server.writable = false;
        return made(id);
    };
    await round();
    expect([server.sent.length, server.readBack]).toEqual([1, []]);
});

test('a family’s other members are told nothing of a file that can’t be added, and answer who may see one', async () => {
    const { server, round, now } = drive();
    server.decides = false;
    server.files = [file('a', { opened: undefined, error: 'file' }), file('b')];
    server.openers = [opener('eve', { noted: false })];
    await round();
    expect(asideIn(now(), INBOX).map(({ why }) => why)).toEqual(['seen']);
    expect(asideAnywhere(now())).toEqual([]);
    server.decides = true;
    await round();
    expect(
        asideIn(now(), INBOX)
            .map(({ why }) => why)
            .sort(),
    ).toEqual(['damaged', 'seen']);
});

test('a file that is to be made again goes where it is, as its folder’s openers stand, or not at all', async () => {
    const { server, round } = drive();
    const left = { nodeId: 'node-a', versionId: 'version-a', takenSeq: 7 };
    const one = file('a');
    server.files = [{ ...one, file: { ...one.file, taken: left } } as WaitingFile];
    server.brokenIn = INBOX;
    await round();
    // By the name its sender gave it, as far as that is free: nobody here can read the one it has.
    expect(server.again).toMatchObject([{ folder: { id: INBOX }, name: '2-a.pdf' }]);

    // Somebody new can open the folder: that is asked about before anything of theirs is sealed for it.
    server.openers = [opener('eve', { noted: false })];
    await round();
    // And never one whose sizes don't hold.
    server.openers = [];
    server.damaged = ['a'];
    await round();
    expect(server.again.slice(1)).toEqual([null, null]);
});
