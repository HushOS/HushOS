import type { NodeView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import {
    OWN_WRITING,
    RunStopped,
    type ProducedFile,
    type ProducedVersion,
    type RunPlan,
    type SaveRun,
} from '@hushos/drive/save-runs';
import { describe, expect, test } from 'vitest';
import { saveCopy, saveVersion } from '@/lib/editor/text-save';
import { editedName, type EditOp } from './edit-ops';
import {
    behind,
    copyAfterStale,
    knownOpened,
    knownSaved,
    nextStep,
    purgeEarlierVersions,
    shownBy,
    UNREAD,
    savePlan,
    whoCouldHaveIt,
    type Shown,
    type Edit,
    type VersionsClient,
} from './edit-save';
import { mergeAccess, type WhoCanOpen } from './who-can-open';

/*
 * How an edited image is saved, over stand-ins that keep a folder's files and each file's versions
 * as the server does: the question a save asks first, the redacted image's default (a new file
 * beside the original, which keeps every byte and version it had), and Replace and delete the
 * original, which deletes every earlier version, and only while the version it saved is current.
 */

const redact: EditOp = { op: 'redact', left: 0, top: 0, width: 4, height: 4, colour: 'black' };
const turn: EditOp = { op: 'rotate', turns: 1 };
const own = mergeAccess([]);
const sam = mergeAccess([{ people: [{ id: 'u1', name: 'Sam Lee' }], links: 0 }]);

const shown = (location: boolean): Shown => ({ ops: [], location });
const opened = shown(true);
const ask = (
    edit: Partial<Edit>,
    whoCanOpen: WhoCanOpen | null = own,
    left: Shown = opened,
    heic = false,
) =>
    savePlan({
        heic,
        edit: { ops: [turn], removeDetails: false, ...edit },
        behind: left,
        whoCanOpen,
    });

describe('the question a save asks first', () => {
    test('a redaction asks, whoever can open the file', () => {
        expect(ask({ ops: [turn, redact] }).ask).toBe('redacted');
        expect(ask({ ops: [turn, redact], removeDetails: true }, sam).ask).toBe('redacted');
        expect(ask({}).ask).toBeNull();
        expect(ask({ removeDetails: true }).ask).toBeNull();
    });

    test('a shared photo’s location asks only of a save that removes it', () => {
        const removing = (who: WhoCanOpen | null) => ask({ removeDetails: true }, who).ask;
        expect(removing(sam)).toBe('location');
        expect(removing(mergeAccess([{ people: [], links: 1 }]))).toBe('location');
        expect(removing({ kind: 'others' })).toBe('location');
        // Not known (no answer, folders that don't lead to the top): taken as shared.
        expect(removing(null)).toBe('location');
        expect(removing(own)).toBeNull();
        // Kept, or never there: nothing is being removed.
        expect(ask({}, sam).ask).toBeNull();
        expect(ask({ removeDetails: true }, sam, shown(false)).ask).toBeNull();
        // The checkbox alone changed asks as well.
        expect(ask({ ops: [], removeDetails: true }, sam).ask).toBe('location');
    });

    test('a HEIC never asks: it saves a new JPEG beside the original, whose name says why', () => {
        const heic = (edit: Partial<Edit>, who = own) => ask(edit, who, opened, true);
        expect(heic({}, sam)).toEqual({ ask: null, mark: 'none' });
        expect(heic({ removeDetails: true }, sam)).toEqual({ ask: null, mark: 'no-location' });
        expect(heic({ removeDetails: true })).toEqual({ ask: null, mark: 'none' });
        expect(heic({ ops: [redact], removeDetails: true }, sam)).toEqual({
            ask: null,
            mark: 'redacted',
        });
    });

    test('names who could already have it, people then the link', () => {
        expect(
            whoCouldHaveIt(
                mergeAccess([
                    { people: [{ id: 'u1', name: 'Sam' }], links: 0 },
                    // The same person on a folder above is said once.
                    {
                        people: [
                            { id: 'u1', name: 'Sam' },
                            { id: 'u2', name: 'Alex' },
                        ],
                        links: 1,
                    },
                ]),
            ),
        ).toBe('Sam, Alex and anyone with the link');
        expect(whoCouldHaveIt(mergeAccess([{ people: [], links: 2 }]))).toBe(
            'Anyone with the link',
        );
        expect(whoCouldHaveIt({ kind: 'others' })).toBe('People who can open this folder');
        expect(whoCouldHaveIt(own)).toBeNull();
    });
});

/*
 * Every way a save starts or is repeated (the table in docs/editing-design.md, "As built: the photo's
 * details"), against a file whose history knows what each version really shows: every order of five
 * steps, a step being a change to the edit, the file shared, another device saving a version with a
 * location and nothing redacted, the same and then restoring the one before it (so the current version
 * is the same again), restoring the oldest there is (from before the opening), or Save answered one way or another, on top of
 * theirs when it comes back stale. The phones run the same walk. What must never happen: a save nobody
 * was asked about leaves an earlier version with what the edit removes: the location where others can
 * open the file, the redaction at all.
 */
describe('no save leaves behind what its edit removes with nobody asked', () => {
    const steps = [
        'details',
        'redact',
        'undo',
        'share',
        'theirs',
        'theirs, restored',
        'an older one restored',
        'new file',
        'replace',
        'replace, not all deleted',
        'cancel',
    ] as const;
    type Step = (typeof steps)[number];
    const saves = new Set<Step>(steps.slice(7));

    /* What a walk left behind with nobody asked, or null; `asked` counts its questions. */
    function walk(
        path: readonly Step[],
        { location, older }: { location: boolean; older: boolean },
        seen: { asked: number },
    ) {
        let ids = 0;
        // Newest first, as the server lists them; `older` from before the opening, with a location.
        let history = [
            { id: `v${++ids}`, ...shown(location) },
            ...(older ? [{ id: 'older', ...shown(true) }] : []),
        ];
        let current = history[0]!.id;
        let known = knownOpened(current, shown(location));
        let startedFrom = current;
        let edit: Edit = { ops: [], removeDetails: false };
        let shared = false;
        for (const step of path) {
            if (step === 'details') edit = { ...edit, removeDetails: !edit.removeDetails };
            else if (step === 'redact') edit = { ...edit, ops: [...edit.ops, { ...redact }] };
            else if (step === 'undo') edit = { ...edit, ops: edit.ops.slice(0, -1) };
            else if (step === 'share') shared = true;
            else if (step === 'an older one restored') current = history.at(-1)!.id;
            else if (step.startsWith('theirs')) {
                history.unshift({ id: `v${++ids}`, ...shown(true) });
                if (step === 'theirs') current = history[0]!.id;
            }
            if (!saves.has(step)) continue;
            const plan = (over: string) =>
                savePlan({
                    heic: false,
                    edit,
                    behind: behind(known, history, over),
                    whoCanOpen: shared ? sam : own,
                });
            let next = nextStep(plan(startedFrom), null);
            if (next.do !== 'save') seen.asked++;
            if (next.do !== 'save' && step === 'cancel') continue;
            // Refused as stale where it would be a version of this file, then Save on top.
            if (current !== startedFrom && !(next.do !== 'save' && step === 'new file')) {
                const attempt =
                    next.do === 'save'
                        ? ({ mode: 'version' } as const)
                        : ({
                              mode: 'replace',
                              mark: next.reason === 'location' ? 'no-location' : 'redacted',
                          } as const);
                next = nextStep(plan(current), attempt);
                if (next.do !== 'save') seen.asked++;
                if (next.do !== 'save' && step === 'cancel') continue;
            }
            const version = { id: `v${++ids}`, ...shownBy(edit, location) };
            if (next.do === 'save') {
                const redactions = edit.ops.filter((op) => op.op === 'redact');
                if (redactions.some((op) => history.some((old) => !old.ops.includes(op))))
                    return 'redaction';
                if (edit.removeDetails && shared && history.some((old) => old.location))
                    return 'location';
            }
            const asNewFile = next.do !== 'save' && step === 'new file';
            history =
                asNewFile || (next.do !== 'save' && step === 'replace')
                    ? [version]
                    : [version, ...history];
            known = asNewFile
                ? knownOpened(version.id, shownBy(edit, location))
                : knownSaved(known, version.id, edit, location);
            current = startedFrom = version.id;
        }
        return null;
    }

    test.each([
        { location: true, older: false },
        { location: false, older: false },
        { location: false, older: true },
    ])('the photo opened has a location: $location, and an older version: $older', (opening) => {
        const seen = { asked: 0 };
        const paths = (length: number): Step[][] =>
            length === 0
                ? [[]]
                : paths(length - 1).flatMap((path) => steps.map((step) => [...path, step]));
        const left = paths(5).flatMap((path) => {
            const what = walk(path, opening, seen);
            return what ? [`${what}: ${path.join(', ')}`] : [];
        });
        expect(left.slice(0, 5)).toEqual([]);
        expect(seen.asked).toBeGreaterThan(1_000);
    });

    const edit: Edit = { ops: [turn, redact], removeDetails: true };
    const asks = (known: Parameters<typeof behind>[0], listed: string[] | null, over = 'mine') =>
        savePlan({
            heic: false,
            edit,
            behind: behind(known, listed?.map((id) => ({ id })) ?? null, over),
            whoCanOpen: sam,
        }).ask;
    const copied = knownOpened('mine', shownBy(edit, true));

    test('and it asks no more than that: once settled, the next save of the same edit doesn’t', () => {
        expect(asks(copied, ['mine'])).toBeNull();
        // Replaced and deleted: the one opened is gone, and what is left is this session's.
        const replaced = knownSaved(knownOpened('opened', opened), 'mine', edit, true);
        expect(asks(replaced, ['mine'])).toBeNull();
        expect(asks(replaced, ['mine', 'opened'])).toBe('redacted');
        // Put back into a version, then taken out again: asked again.
        const kept = knownSaved(copied, 'kept', { ...edit, removeDetails: false }, true);
        expect(asks(kept, ['kept', 'mine'], 'kept')).toBe('location');
    });

    test('a version this session doesn’t know may show anything, however old it is', () => {
        expect(asks(copied, ['theirs', 'mine'])).toBe('redacted');
        expect(asks(copied, ['mine', 'older'])).toBe('redacted');
        // No list, or one that can't be of this file as it stands.
        expect(asks(copied, null)).toBe('redacted');
        expect(asks(copied, [])).toBe('redacted');
        expect(asks(copied, ['mine'], 'theirs')).toBe('redacted');
    });
});

type Version = { id: string; bytes: number[]; thumbnail: number[] | null; mime: string | null };
type Stored = { id: string; name: string; versions: Version[] };

/* A folder as the server keeps it, and its versions client (list, delete). */
function bench() {
    const files = new Map<string, Stored>();
    const plans: RunPlan[] = [];
    const signed: unknown[] = [];
    let ids = 0;
    const folder = { id: 'folder', kind: 'folder', workspaceId: 'w' } as DriveNode;
    const add = (name: string, bytes: number[]) => {
        const id = `n${++ids}`;
        files.set(id, {
            id,
            name,
            versions: [{ id: `v${++ids}`, bytes, thumbnail: null, mime: 'image/jpeg' }],
        });
        return id;
    };
    const current = (id: string) => files.get(id)!.versions.at(-1)!.id;
    const asNode = (id: string) =>
        ({
            id,
            kind: 'file',
            name: files.get(id)!.name,
            workspaceId: 'w',
            parentId: folder.id,
            metadata: { mime: 'image/jpeg' },
            integrity: null,
            currentVersion: { id: current(id) },
        }) as unknown as DriveNode;
    const view = (id: string) => ({ id, currentVersion: { id: current(id) } }) as NodeView;
    const start = async (plan: RunPlan): Promise<SaveRun> => {
        plans.push(plan);
        return {
            id: `run${plans.length}`,
            folder: () => Promise.reject(new Error('not asked')),
            file: async (result: ProducedFile) => {
                signed.push(result.sources);
                const taken = new Set([...files.values()].map((file) => file.name));
                let name = result.name;
                for (let n = 2; taken.has(name); n++)
                    name = result.name.replace(/(\.[^.]+)?$/, ` (${n})$1`);
                const id = `n${++ids}`;
                const minted = `v${++ids}`;
                files.set(id, {
                    id,
                    name,
                    versions: [
                        {
                            id: minted,
                            bytes: [...(result.bytes as Uint8Array)],
                            thumbnail: result.thumbnail ? [...result.thumbnail] : null,
                            mime: result.mime,
                        },
                    ],
                });
                result.onVersion?.(minted);
                return view(id);
            },
            version: async (result: ProducedVersion) => {
                signed.push(result.sources);
                const stored = files.get(result.file.id)!;
                if (current(stored.id) !== result.startedFrom)
                    return { status: 'stale', currentVersionId: current(stored.id) };
                stored.versions.push({
                    id: `v${++ids}`,
                    bytes: [...(result.bytes as Uint8Array)],
                    thumbnail: result.thumbnail ? [...result.thumbnail] : null,
                    mime: result.mime ?? null,
                });
                return { status: 'saved', node: view(stored.id), versionId: current(stored.id) };
            },
            finish: async () => {},
            cancel: async () => new RunStopped('cancelled', 'Cancelled.', 'nothing', 1),
            release: () => {},
            waiting: () => 0,
        };
    };
    const deleted: string[] = [];
    const versions: VersionsClient & {
        refuse: Set<string>;
        onDelete?: () => void;
        /*
         * A server from before held deletes: its 501 `unsupported` for a Drive route it doesn't define, or
         * an older one's bare 404 (not the route's own "no such version").
         */
        fromBefore?: { status: 404 | 501; code: string };
        /* Deletes that land but whose answer is lost on the way back. */
        loseAnswer: Set<string>;
        asked: string[];
    } = {
        refuse: new Set(),
        loseAnswer: new Set(),
        asked: [],
        async versions(node) {
            const list = files.get(node.id)!.versions;
            return list
                .map((version, index) => ({ id: version.id, current: index === list.length - 1 }))
                .reverse();
        },
        async discardVersion(node, versionId, whileCurrent) {
            versions.asked.push(versionId);
            if (versions.fromBefore && whileCurrent !== undefined)
                throw Object.assign(new Error('Please try again.'), versions.fromBefore);
            if (versions.refuse.has(versionId)) throw new Error('refused');
            const stored = files.get(node.id)!;
            // As the server decides it, in the delete's own transaction.
            if (whileCurrent !== undefined && stored.versions.at(-1)!.id !== whileCurrent)
                throw Object.assign(new Error('moved'), { code: 'stale' });
            versions.onDelete?.();
            if (stored.versions.at(-1)!.id === versionId)
                throw new Error('the current version is never deleted');
            stored.versions = stored.versions.filter((version) => version.id !== versionId);
            deleted.push(versionId);
            if (versions.loseAnswer.has(versionId)) throw new Error('No answer.');
        },
    };
    return { files, plans, signed, folder, add, asNode, start, current, versions, deleted };
}

describe('saving a redacted image', () => {
    test('the default is a new file beside the original, which keeps every byte and version it had', async () => {
        const b = bench();
        const id = b.add('photo.jpg', [1, 2, 3]);
        const file = b.asNode(id);
        const name = editedName(file.name, false, 'redacted')!;
        const made = await saveCopy(b.start, {
            file,
            source: file,
            folder: b.folder,
            bytes: Uint8Array.from([9, 9]),
            name,
            mime: 'image/jpeg',
            thumbnail: Uint8Array.from([7]),
        });
        const copy = b.files.get(made.node!.id)!;
        expect(copy.name).toBe('photo (redacted).jpg');
        expect(copy.versions).toEqual([
            { id: made.versionId, bytes: [9, 9], thumbnail: [7], mime: 'image/jpeg' },
        ]);
        // The original untouched: one version, its own bytes.
        expect(b.files.get(id)!.versions).toEqual([
            { id: file.currentVersion!.id, bytes: [1, 2, 3], thumbnail: null, mime: 'image/jpeg' },
        ]);
        // Planned with its thumbnail's room, and signed as made from the original.
        expect(b.plans[0]!.results).toEqual([{ size: 2, thumbnail: true }]);
        expect(b.signed[0]).toEqual([{ node: expect.objectContaining({ id }), source: 'drive' }]);
    });

    test('a new version carries the saved image’s thumbnail and type, signed as the person’s own writing', async () => {
        const b = bench();
        const id = b.add('photo.png', [1]);
        const file = b.asNode(id);
        await saveVersion(b.start, {
            file,
            folder: b.folder,
            startedFrom: file.currentVersion!.id,
            bytes: Uint8Array.from([5, 5, 5]),
            mime: 'image/png',
            thumbnail: Uint8Array.from([4, 4]),
        });
        expect(b.files.get(id)!.versions.at(-1)).toMatchObject({
            bytes: [5, 5, 5],
            thumbnail: [4, 4],
            mime: 'image/png',
        });
        expect(b.plans[0]!.results).toEqual([{ size: 3, thumbnail: true }]);
        expect(b.signed[0]).toBe(OWN_WRITING);
    });
});

describe('Replace and delete the original', () => {
    test('deletes every earlier version once the saved one is current, and nothing else', async () => {
        const b = bench();
        const id = b.add('photo.jpg', [1]);
        const file = b.asNode(id);
        // Two versions from before the edit, then the redacted save.
        b.files
            .get(id)!
            .versions.push({ id: 'v-earlier', bytes: [2], thumbnail: null, mime: 'image/jpeg' });
        const saved = await saveVersion(b.start, {
            file,
            folder: b.folder,
            startedFrom: 'v-earlier',
            bytes: Uint8Array.from([0]),
        });
        if (saved.status !== 'saved' || !saved.versionId) throw new Error('saved');
        const purged = await purgeEarlierVersions(b.versions, file, saved.versionId);
        expect(purged).toEqual({ status: 'purged', deleted: 2 });
        expect(b.files.get(id)!.versions.map((version) => version.bytes)).toEqual([[0]]);
    });

    test('deletes nothing when someone else’s version is current', async () => {
        const b = bench();
        const id = b.add('photo.jpg', [1]);
        const file = b.asNode(id);
        const saved = await saveVersion(b.start, {
            file,
            folder: b.folder,
            startedFrom: file.currentVersion!.id,
            bytes: Uint8Array.from([0]),
        });
        if (saved.status !== 'saved' || !saved.versionId) throw new Error('saved');
        // Their save landed between ours and the purge.
        b.files
            .get(id)!
            .versions.push({ id: 'theirs', bytes: [8], thumbnail: null, mime: 'image/jpeg' });
        expect(await purgeEarlierVersions(b.versions, file, saved.versionId)).toEqual({
            status: 'not-current',
        });
        expect(b.deleted).toEqual([]);
        expect(b.files.get(id)!.versions).toHaveLength(3);
    });

    test('goes on past a version that won’t go, and says one is left', async () => {
        const b = bench();
        const id = b.add('photo.jpg', [1]);
        const file = b.asNode(id);
        b.files
            .get(id)!
            .versions.push({ id: 'v-stuck', bytes: [2], thumbnail: null, mime: 'image/jpeg' });
        b.files
            .get(id)!
            .versions.push({ id: 'v-new', bytes: [3], thumbnail: null, mime: 'image/jpeg' });
        b.versions.refuse.add('v-stuck');
        expect(await purgeEarlierVersions(b.versions, file, 'v-new')).toEqual({
            status: 'partial',
            deleted: 1,
            left: 1,
        });
        expect(b.files.get(id)!.versions.map((version) => version.id)).toEqual([
            'v-stuck',
            'v-new',
        ]);
    });

    test('stops when someone else’s save lands part way, and deletes nothing under it', async () => {
        const b = bench();
        const id = b.add('photo.jpg', [1]);
        const file = b.asNode(id);
        b.files
            .get(id)!
            .versions.push({ id: 'v-a', bytes: [2], thumbnail: null, mime: 'image/jpeg' });
        b.files
            .get(id)!
            .versions.push({ id: 'v-b', bytes: [3], thumbnail: null, mime: 'image/jpeg' });
        b.files
            .get(id)!
            .versions.push({ id: 'v-saved', bytes: [4], thumbnail: null, mime: 'image/jpeg' });
        // After the first delete, their save lands: the listing the purge read is out of date.
        let landed = false;
        b.versions.onDelete = () => {
            if (landed) return;
            landed = true;
            queueMicrotask(() =>
                b.files.get(id)!.versions.push({
                    id: 'theirs',
                    bytes: [9],
                    thumbnail: null,
                    mime: 'image/jpeg',
                }),
            );
        };
        const purged = await purgeEarlierVersions(b.versions, file, 'v-saved');
        expect(purged).toEqual({ status: 'partial', deleted: 1, left: 0, moved: true });
        // One earlier version went before their save; the other two stay, under their version.
        expect(b.deleted).toHaveLength(1);
        expect(b.files.get(id)!.versions.map((version) => version.id)).toEqual(
            [file.currentVersion!.id, 'v-a', 'v-b', 'v-saved', 'theirs'].filter(
                (v) => v !== b.deleted[0],
            ),
        );
    });
});

describe('Replace and delete against what the server does', () => {
    function threeVersions() {
        const b = bench();
        const id = b.add('photo.jpg', [1]);
        const file = b.asNode(id);
        for (const [version, byte] of [
            ['v-a', 2],
            ['v-saved', 3],
        ] as const)
            b.files
                .get(id)!
                .versions.push({ id: version, bytes: [byte], thumbnail: null, mime: 'image/jpeg' });
        return { b, id, file };
    }

    test.each([
        { status: 501, code: 'unsupported' },
        { status: 404, code: 'unavailable' },
    ] as const)(
        'a server from before held deletes ($status) deletes nothing, and nothing more is asked',
        async (answer) => {
            const { b, id, file } = threeVersions();
            b.versions.fromBefore = answer;
            expect(await purgeEarlierVersions(b.versions, file, 'v-saved')).toEqual({
                status: 'unsupported',
            });
            expect(b.versions.asked).toHaveLength(1);
            expect(b.deleted).toEqual([]);
            expect(b.files.get(id)!.versions).toHaveLength(3);
        },
    );

    test('a delete that landed but lost its answer counts, once the history shows it gone', async () => {
        const { b, id, file } = threeVersions();
        b.versions.loseAnswer.add('v-a');
        expect(await purgeEarlierVersions(b.versions, file, 'v-saved')).toEqual({
            status: 'purged',
            deleted: 2,
        });
        expect(b.files.get(id)!.versions.map((version) => version.id)).toEqual(['v-saved']);
    });
});

describe('after someone else saved first', () => {
    test('Save on top of a Replace and delete asks its confirmation again, never saves a plain version', () => {
        for (const who of [own, sam, null]) {
            const now = ask({ removeDetails: true }, who, UNREAD);
            expect(nextStep(now, { mode: 'replace', mark: 'redacted' })).toEqual({
                do: 'confirm',
                reason: 'redacted',
            });
            expect(nextStep(now, { mode: 'replace', mark: 'no-location' })).toEqual({
                do: 'confirm',
                reason: 'location',
            });
        }
    });

    test('Save as a copy of a redacted edit keeps its mark in the copy’s name', () => {
        expect(copyAfterStale({ mode: 'replace', mark: 'redacted' })).toEqual({
            mode: 'file',
            mark: 'redacted',
        });
        expect(copyAfterStale({ mode: 'version' })).toEqual({
            mode: 'file',
            mark: 'none',
            asCopy: true,
        });
    });
});
