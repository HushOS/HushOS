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
import { describe, expect, test, vi } from 'vitest';
import { saveCopy, saveVersion } from '@/lib/editor/text-save';
import type { TextInk } from './edit-marks';
import { editedName, type EditOp } from './edit-ops';
import {
    attemptOf,
    behind,
    copyAfterStale,
    knownOpened,
    knownSaved,
    newFileName,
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
import { mayReplaceOriginal } from './clean-plan';
import { mergeAccess, type WhoCanOpen } from './who-can-open';

/*
 * How an edited image is saved, over stand-ins that keep a folder's files and each file's versions
 * as the server does: the question a save asks first, the redacted image's default (a new file
 * beside the original, which keeps every byte and version it had), and Replace and delete the
 * original, which deletes every earlier version, and only while the version it saved is current.
 */

const source = { width: 96, height: 64 };
/* A letter's six tenths of its size across. */
const textInk: TextInk = ({ text, size }) => ({
    left: 0,
    top: 0,
    right: text.length * size * 0.6,
    bottom: size,
});
const redact: EditOp = { op: 'redact', left: 10, top: 10, width: 20, height: 20, colour: 0 };
const turn: EditOp = { op: 'rotate', turns: 1 };
const own = mergeAccess([]);
const sam = mergeAccess([{ people: [{ id: 'u1', name: 'Sam Lee' }], links: 0 }]);

const shown = (location: boolean): Shown => ({ ops: [], location });
const opened = shown(true);
const ask = (
    edit: Partial<Edit>,
    whoCanOpen: WhoCanOpen | null = own,
    left: Shown = opened,
    apart = false,
) =>
    savePlan({
        apart,
        source,
        textInk,
        edit: { ops: [turn], removeDetails: false, ...edit },
        behind: [left],
        whoCanOpen,
    });

describe('the question a save asks first', () => {
    test('a redaction asks, whoever can open the file', () => {
        expect(ask({ ops: [turn, redact] }).ask).toBe('redacted');
        expect(ask({ ops: [turn, redact], removeDetails: true }, sam).ask).toBe('redacted');
        expect(ask({}).ask).toBeNull();
        expect(ask({ removeDetails: true }).ask).toBeNull();
    });

    test('a redaction asks whenever it hides what a version behind it shows: added, moved, resized or reached by an undone crop', () => {
        const after = (saved: EditOp[], now: EditOp[]) =>
            ask({ ops: now }, own, { ops: saved, location: false }).ask;
        expect(after([turn], [turn, redact])).toBe('redacted');
        expect(after([redact], [{ ...redact, left: 11 }])).toBe('redacted');
        expect(after([redact], [{ ...redact, width: 21 }])).toBe('redacted');
        // As many operations as were saved, and the same redaction, but over another image.
        const crop: EditOp = { op: 'crop', left: 8, top: 8, width: 40, height: 40 };
        expect(after([crop, redact], [redact])).toBe('redacted');
        expect(after([crop, redact], [turn, redact])).toBe('redacted');
        // Already saved, removed again before any save, or never there: an ordinary save.
        expect(after([redact], [redact, turn])).toBeNull();
        expect(after([redact], [])).toBeNull();
        expect(after([], [turn])).toBeNull();
        expect(after([redact], [{ ...redact, colour: 0x7c5cbf }])).toBeNull();
    });

    test('any version behind it counts, not the last alone', () => {
        const left = (...lists: EditOp[][]) => lists.map((ops) => ({ ops, location: false }));
        const asked = (behind: readonly Shown[]) =>
            savePlan({
                apart: false,
                source,
                textInk,
                edit: { ops: [redact, turn], removeDetails: false },
                behind,
                whoCanOpen: own,
            }).ask;
        expect(asked(left([redact]))).toBeNull();
        expect(asked(left([redact], [redact]))).toBeNull();
        expect(asked(left([redact], [turn]))).toBe('redacted');
        expect(asked(left([{ ...redact, left: 12 }], [redact]))).toBe('redacted');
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

    test('a photo that is never written over never asks: it saves a new picture beside it, whose name says why', () => {
        const apart = (edit: Partial<Edit>, who = own) => ask(edit, who, opened, true);
        expect(apart({}, sam)).toEqual({ ask: null, mark: 'none' });
        expect(apart({ removeDetails: true }, sam)).toEqual({ ask: null, mark: 'no-location' });
        expect(apart({ removeDetails: true })).toEqual({ ask: null, mark: 'none' });
        expect(apart({ ops: [redact], removeDetails: true }, sam)).toEqual({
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
 * is the same again), restoring the oldest there is (from before the opening), or Save answered one way or
 * another, on top of theirs when it comes back stale. A second set of steps changes marks already there: a
 * label added, moved under the redaction or out again, recoloured, deleted, and the redaction or another
 * put over one. The phones run the same walks. What must never happen: a save nobody was asked about leaves
 * an earlier version with what the edit hides: the location where others can open the file; what is under a
 * redaction at all; or, while a label is under one, any label as it was.
 */
describe('no save leaves behind what its edit removes with nobody asked', () => {
    const saves = ['new file', 'replace', 'replace, not all deleted', 'cancel'] as const;
    const others = ['theirs', 'theirs, restored', 'an older one restored'] as const;
    const photo = ['details', 'redact', 'undo', 'share', ...others, ...saves] as const;
    const marks = [
        'label',
        'move',
        'recolour',
        'delete',
        'redact',
        'cover',
        'undo',
        'theirs, restored',
        ...saves,
    ] as const;
    type Step = (typeof photo)[number] | (typeof marks)[number];
    const isSave = (step: Step) => (saves as readonly Step[]).includes(step);

    /* Where a label is in sight, and where the redaction is over it. */
    const [out, under] = [
        { x: 60, y: 46 },
        { x: 12, y: 14 },
    ];
    type Label = Extract<EditOp, { op: 'text' }>;
    const label = (at: typeof out): Label => ({
        op: 'text',
        ...at,
        text: 'Hi',
        colour: 1,
        size: 10,
        angle: 0,
        mirrored: false,
    });
    const cover: EditOp = { op: 'redact', left: 56, top: 42, width: 24, height: 18, colour: 0 };

    /* A change to the marks; the list itself where there is nothing to change. */
    function changed(ops: readonly EditOp[], step: Step): readonly EditOp[] {
        const at = ops.map((op) => op.op).lastIndexOf('text');
        const was = ops[at] as Label | undefined;
        const into = (next: Label | null) =>
            ops.flatMap((op, index) => (index === at ? (next ? [next] : []) : [op]));
        if (step === 'redact') return [...ops, { ...redact }];
        if (step === 'cover') return [...ops, { ...cover }];
        // The first is under where the redaction comes, as a photo's own label would be.
        if (step === 'label') return [label(was ? out : under), ...ops];
        if (!was) return ops;
        if (step === 'move') return into({ ...was, ...(was.x === out.x ? under : out) });
        if (step === 'recolour') return into({ ...was, colour: was.colour === 1 ? 2 : 1 });
        return step === 'delete' ? into(null) : ops;
    }

    /* What a version shows and hides, by hand: each redaction is over the whole of a label's place or clear of it. */
    function picture(ops: readonly EditOp[]) {
        const boxes = new Set<number>();
        const [seen, hidden] = [new Set<string>(), new Set<string>()];
        ops.forEach((op, index) => {
            if (op.op === 'redact') boxes.add(op.left);
            if (op.op !== 'text') return;
            const over = op.x === out.x ? cover : redact;
            const covered = ops.some(
                (other, at) =>
                    at > index && other.op === 'redact' && other.left === (over as Rect).left,
            );
            (covered ? hidden : seen).add(`${op.x} ${op.colour}`);
        });
        return { boxes, seen, hidden };
    }
    type Rect = { left: number };
    /* Whether `old` shows what `now` hides. */
    function shows(old: readonly EditOp[], now: readonly EditOp[]) {
        const [was, is] = [picture(old), picture(now)];
        return (
            [...is.boxes].some((box) => !was.boxes.has(box)) ||
            (is.hidden.size > 0 && [...was.seen].some((one) => !is.seen.has(one)))
        );
    }

    type Version = { id: string } & Shown;
    type State = {
        ids: number;
        /* Newest first, as the server lists them. */
        history: readonly Version[];
        current: string;
        startedFrom: string;
        known: ReturnType<typeof knownOpened>;
        edit: Edit;
        past: readonly (readonly EditOp[])[];
        shared: boolean;
    };

    /* One step; what it left behind with nobody asked, or what is true after it (the same where nothing happened). */
    function walk(now: State, step: Step, location: boolean, asked: () => void): State | string {
        const { edit, history } = now;
        if (step === 'details')
            return { ...now, edit: { ...edit, removeDetails: !edit.removeDetails } };
        if (step === 'share') return now.shared ? now : { ...now, shared: true };
        if (step === 'undo')
            return now.past.length
                ? { ...now, edit: { ...edit, ops: now.past.at(-1)! }, past: now.past.slice(0, -1) }
                : now;
        if (step === 'an older one restored') return { ...now, current: history.at(-1)!.id };
        if (step === 'theirs' || step === 'theirs, restored') {
            const id = `v${now.ids + 1}`;
            return {
                ...now,
                ids: now.ids + 1,
                history: [{ id, ...shown(true) }, ...history],
                current: step === 'theirs' ? id : now.current,
            };
        }
        if (!isSave(step)) {
            const ops = changed(edit.ops, step);
            return ops === edit.ops
                ? now
                : { ...now, edit: { ...edit, ops }, past: [...now.past, edit.ops] };
        }
        const plan = (over: string) =>
            savePlan({
                apart: false,
                source,
                textInk,
                edit,
                behind: behind(now.known, history, over),
                whoCanOpen: now.shared ? sam : own,
            });
        let next = nextStep(plan(now.startedFrom), null, true);
        if (next.do !== 'save') asked();
        if (next.do !== 'save' && step === 'cancel') return now;
        // Refused as stale where it would be a version of this file, then Save on top.
        if (now.current !== now.startedFrom && !(next.do !== 'save' && step === 'new file')) {
            const attempt =
                next.do === 'save'
                    ? ({ mode: 'version' } as const)
                    : ({
                          mode: 'replace',
                          mark: next.reason === 'location' ? 'no-location' : 'redacted',
                      } as const);
            next = nextStep(plan(now.current), attempt, true);
            if (next.do !== 'save') asked();
            if (next.do !== 'save' && step === 'cancel') return now;
        }
        if (next.do === 'save') {
            if (history.some((old) => shows(old.ops, edit.ops))) return 'what it hides';
            if (edit.removeDetails && now.shared && history.some((old) => old.location))
                return 'location';
        }
        const version = { id: `v${now.ids + 1}`, ...shownBy(edit, location) };
        const asNewFile = next.do !== 'save' && step === 'new file';
        const alone = asNewFile || (next.do !== 'save' && step === 'replace');
        return {
            ...now,
            ids: now.ids + 1,
            history: alone ? [version] : [version, ...history],
            current: version.id,
            startedFrom: version.id,
            known: asNewFile
                ? knownOpened(version.id, shownBy(edit, location))
                : knownSaved(now.known, version.id, edit, location),
        };
    }

    /* Every order of up to five of `steps`: the first few that left something behind, and how often it asked. */
    function all(
        steps: readonly Step[],
        { location, older }: { location: boolean; older: boolean },
        start: readonly EditOp[] = [],
    ) {
        const left: string[] = [];
        let asked = 0;
        const go = (now: State, path: readonly Step[]) => {
            for (const step of steps) {
                // Only a save leaves anything behind.
                if (path.length === 4 && !isSave(step)) continue;
                const next = walk(now, step, location, () => asked++);
                if (typeof next === 'string') left.push(`${next}: ${[...path, step].join(', ')}`);
                else if (next !== now && path.length < 4) go(next, [...path, step]);
            }
        };
        const history = [
            { id: 'v1', ...shown(location) },
            ...(older ? [{ id: 'older', ...shown(true) }] : []),
        ];
        go(
            {
                ids: 1,
                history,
                current: 'v1',
                startedFrom: 'v1',
                known: knownOpened('v1', shown(location)),
                edit: { ops: start, removeDetails: false },
                past: [],
                shared: false,
            },
            [],
        );
        return { left: left.slice(0, 5), asked };
    }

    test.each([
        { location: true, older: false },
        { location: false, older: false },
        { location: false, older: true },
    ])('the photo opened has a location: $location, and an older version: $older', (opening) => {
        const { left, asked } = all(photo, opening);
        expect(left).toEqual([]);
        expect(asked).toBeGreaterThan(1_000);
    });

    test.each([
        { with: 'nothing on it yet', start: [] },
        // Five steps are few to get here: a label hidden, and the same words plain.
        { with: 'a label hidden and one plain', start: [label(under), redact, label(out)] },
    ])(
        'marks moved, recoloured, deleted and covered, the photo with $with',
        ({ start }) => {
            const { left, asked } = all(marks, { location: false, older: false }, start);
            expect(left).toEqual([]);
            expect(asked).toBeGreaterThan(1_000);
        },
        30_000,
    );

    const edit: Edit = { ops: [turn, redact], removeDetails: true };
    const asks = (known: Parameters<typeof behind>[0], listed: string[] | null, over = 'mine') =>
        savePlan({
            apart: false,
            source,
            textInk,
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
type Stored = { id: string; name: string; versions: Version[]; changes: number };

/* A folder as the server keeps it, and its versions client (look, delete). */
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
            changes: 0,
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
                    changes: 0,
                });
                result.onVersion?.(minted, name);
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
                stored.changes += 1;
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
        /* How many looks at the history this account is told all of, before it may only read the file. */
        whole: number;
        /* As the request arrives, before the server decides. */
        onDelete?: () => void;
        /*
         * A server from before that delete: its 501 `unsupported` for a Drive route it doesn't define, or
         * an older one's bare 404 (not the route's own "no such file").
         */
        fromBefore?: { status: 404 | 501; code: string };
        /* It lands, but its answer is lost on the way back. */
        loseAnswer?: boolean;
        asked: string[];
    } = {
        refuse: new Set(),
        whole: Infinity,
        asked: [],
        async historyNow(node) {
            if (versions.whole-- <= 0) return null;
            const { versions: list, changes } = files.get(node.id)!;
            return {
                currentVersionId: list.at(-1)!.id,
                versionChanges: changes,
                alone: list.length === 1,
            };
        },
        admitQueued: async () => {},
        // As the server decides it, in the delete's own transaction: all of them, or none.
        async discardHistory(node, currentId, seen) {
            versions.asked.push(currentId);
            if (versions.fromBefore)
                throw Object.assign(new Error('Please try again.'), versions.fromBefore);
            versions.onDelete?.();
            const stored = files.get(node.id)!;
            if (stored.versions.at(-1)!.id !== currentId || stored.changes !== seen.versionChanges)
                throw Object.assign(new Error('moved'), { code: 'stale' });
            const beneath = stored.versions.slice(0, -1).map(({ id }) => id);
            if (beneath.some((id) => versions.refuse.has(id))) throw new Error('refused');
            stored.versions = stored.versions.slice(-1);
            deleted.push(...beneath);
            if (versions.loseAnswer) throw new Error('No answer.');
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

/* The session the save began in, still the one here. */
const here = () => true;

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
        const purged = await purgeEarlierVersions(b.versions, file, saved.versionId, 0, here);
        expect(purged).toEqual({ status: 'purged' });
        expect(b.versions.asked).toEqual([saved.versionId]);
        expect(b.files.get(id)!.versions.map((version) => version.bytes)).toEqual([[0]]);
    });

    test('news that moment doesn’t leave the original behind: the delete waits until the place takes it', async () => {
        const b = bench();
        const id = b.add('photo.jpg', [1, 2]);
        const file = b.asNode(id);
        const saved = await saveVersion(b.start, {
            file,
            folder: b.folder,
            startedFrom: file.currentVersion!.id,
            bytes: Uint8Array.from([0]),
        });
        if (saved.status !== 'saved' || !saved.versionId) throw new Error('saved');
        // As the drive client's write gate: refused until its news is in (DriveClient admitQueued).
        let behind = true;
        b.versions.admitQueued = async () => void (behind = false);
        const discard = b.versions.discardHistory.bind(b.versions);
        b.versions.discardHistory = async (...args) => {
            if (behind) throw new Error('This folder changed on another device.');
            await discard(...args);
        };
        expect(await purgeEarlierVersions(b.versions, file, saved.versionId, 0, here)).toEqual({
            status: 'purged',
        });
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
        b.files.get(id)!.changes += 1;
        expect(await purgeEarlierVersions(b.versions, file, saved.versionId, 0, here)).toEqual({
            status: 'not-current',
        });
        expect(b.deleted).toEqual([]);
        expect(b.files.get(id)!.versions).toHaveLength(3);
    });

    test('deletes nothing when one of them won’t go, and says they are left', async () => {
        const b = bench();
        const id = b.add('photo.jpg', [1]);
        const file = b.asNode(id);
        const { versions } = b.files.get(id)!;
        versions.push({ id: 'v-stuck', bytes: [2], thumbnail: null, mime: 'image/jpeg' });
        versions.push({ id: 'v-new', bytes: [3], thumbnail: null, mime: 'image/jpeg' });
        b.files.get(id)!.changes = 1;
        b.versions.refuse.add('v-stuck');
        expect(await purgeEarlierVersions(b.versions, file, 'v-new', 0, here)).toEqual({
            status: 'left',
        });
        expect(b.files.get(id)!.versions).toHaveLength(3);
    });

    test.each([
        ['someone else’s save lands', { id: 'theirs' }],
        // Put back over a save this person never saw: the same version on top, another history beneath.
        ['someone else’s save and its undoing land', null],
    ])('deletes nothing when %s after the look', async (_, on) => {
        const b = bench();
        const id = b.add('photo.jpg', [1]);
        const file = b.asNode(id);
        const stored = b.files.get(id)!;
        stored.versions.push({ id: 'v-saved', bytes: [4], thumbnail: null, mime: 'image/jpeg' });
        stored.changes = 1;
        b.versions.onDelete = () => {
            stored.changes += 1;
            if (on)
                stored.versions.push({ ...on, bytes: [9], thumbnail: null, mime: 'image/jpeg' });
        };
        expect(await purgeEarlierVersions(b.versions, file, 'v-saved', 0, here)).toEqual({
            status: 'not-current',
        });
        expect(b.deleted).toEqual([]);
    });
});

describe('Replace and delete deletes only the versions its question counted', () => {
    /* Asked about one version; `meanwhile` happens while the question is up; then the save. */
    async function asked(meanwhile: (stored: Stored, original: Version) => void) {
        const b = bench();
        const id = b.add('photo.jpg', [1]);
        const file = b.asNode(id);
        const stored = b.files.get(id)!;
        const { versionChanges } = (await b.versions.historyNow(file))!;
        meanwhile(stored, stored.versions[0]!);
        const saved = await saveVersion(b.start, {
            file,
            folder: b.folder,
            startedFrom: file.currentVersion!.id,
            bytes: Uint8Array.from([0]),
        });
        if (saved.status !== 'saved' || !saved.versionId) throw new Error('saved');
        return { b, stored, file, saved: saved.versionId, counted: versionChanges };
    }

    test('one saved and put back over while it was asked keeps them all', async () => {
        const { b, stored, file, saved, counted } = await asked((stored, original) => {
            stored.versions = [
                { id: 'theirs', bytes: [8], thumbnail: null, mime: 'image/jpeg' },
                original,
            ];
            stored.changes += 2;
        });
        expect(await purgeEarlierVersions(b.versions, file, saved, counted, here)).toEqual({
            status: 'not-current',
        });
        expect(b.versions.asked).toEqual([]);
        expect(stored.versions.map(({ bytes }) => bytes)).toEqual([[8], [1], [0]]);
    });

    test('with no answer to the count nothing is deleted', async () => {
        const { b, stored, file, saved } = await asked(() => {});
        expect(await purgeEarlierVersions(b.versions, file, saved, null, here)).toEqual({
            status: 'unknown',
        });
        expect(b.versions.asked).toEqual([]);
        expect(stored.versions).toHaveLength(2);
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
        // Two were there as the question opened; the save is the one change since.
        b.files.get(id)!.changes = 1;
        return { b, id, file };
    }

    test.each([
        { status: 501, code: 'unsupported' },
        { status: 404, code: 'unavailable' },
    ] as const)(
        'a server from before that delete ($status) deletes nothing, and nothing more is asked',
        async (answer) => {
            const { b, id, file } = threeVersions();
            b.versions.fromBefore = answer;
            expect(await purgeEarlierVersions(b.versions, file, 'v-saved', 0, here)).toEqual({
                status: 'unsupported',
            });
            expect(b.versions.asked).toHaveLength(1);
            expect(b.deleted).toEqual([]);
            expect(b.files.get(id)!.versions).toHaveLength(3);
        },
    );

    test('a sign-out part way ends it: the history isn’t read again', async () => {
        const { b, file } = threeVersions();
        let signedIn = true;
        b.versions.onDelete = () => (signedIn = false);
        // Its answer lost too, which otherwise has the history read again.
        b.versions.loseAnswer = true;
        const read = vi.spyOn(b.versions, 'historyNow');
        const purge = () => purgeEarlierVersions(b.versions, file, 'v-saved', 0, () => signedIn);
        expect(await purge()).toEqual({ status: 'over' });
        expect(read).toHaveBeenCalledTimes(1);
        // Over before it begins (the save landed as the sign-out started): nothing is asked at all.
        await purge();
        expect(read).toHaveBeenCalledTimes(1);
        expect(b.versions.asked).toHaveLength(1);
    });

    test('says so when one of them isn’t this person’s to delete', async () => {
        const { b, id, file } = threeVersions();
        b.versions.discardHistory = async () => {
            throw Object.assign(new Error('Only the owner can.'), {
                status: 403,
                code: 'forbidden',
            });
        };
        expect(await purgeEarlierVersions(b.versions, file, 'v-saved', 0, here)).toEqual({
            status: 'not-yours',
        });
        expect(b.files.get(id)!.versions).toHaveLength(3);
    });

    test('stopped while it waits for the place to take writes: nothing is asked for', async () => {
        const { b, id, file } = threeVersions();
        const stop = new AbortController();
        b.versions.admitQueued = async () => stop.abort();
        expect(
            await purgeEarlierVersions(b.versions, file, 'v-saved', 0, here, stop.signal),
        ).toEqual({
            status: 'left',
        });
        expect(b.versions.asked).toEqual([]);
        expect(b.files.get(id)!.versions).toHaveLength(3);
    });

    test('nothing is called deleted by somebody who isn’t told of every version', async () => {
        const { b, id, file } = threeVersions();
        b.versions.whole = 0;
        const purge = () => purgeEarlierVersions(b.versions, file, 'v-saved', 0, here);
        expect(await purge()).toEqual({ status: 'unknown' });
        expect(b.versions.asked).toEqual([]);
        // Nor once that is so half way: the delete has no answer, and what is left can't be told.
        b.versions.whole = 1;
        b.versions.refuse.add('v-a');
        expect(await purge()).toEqual({ status: 'left' });
        expect(b.files.get(id)!.versions).toHaveLength(3);
    });

    test('a delete that landed but lost its answer counts, once the history shows them gone', async () => {
        const { b, id, file } = threeVersions();
        b.versions.loseAnswer = true;
        expect(await purgeEarlierVersions(b.versions, file, 'v-saved', 0, here)).toEqual({
            status: 'purged',
        });
        // Asked for once: a second request could take what was saved since.
        expect(b.versions.asked).toHaveLength(1);
        expect(b.files.get(id)!.versions.map((version) => version.id)).toEqual(['v-saved']);
    });
});

describe('after someone else saved first', () => {
    test('Save on top of a Replace and delete asks its confirmation again, never saves a plain version', () => {
        for (const who of [own, sam, null]) {
            const now = ask({ removeDetails: true }, who, UNREAD);
            expect(nextStep(now, { mode: 'replace', mark: 'redacted' }, true)).toEqual({
                do: 'confirm',
                reason: 'redacted',
            });
            expect(nextStep(now, { mode: 'replace', mark: 'no-location' }, true)).toEqual({
                do: 'confirm',
                reason: 'location',
            });
        }
    });

    test('on top of a version somebody else wrote, only a new file is offered: theirs can’t be deleted', () => {
        const now = ask({ removeDetails: true }, sam, UNREAD);
        expect(nextStep(now, { mode: 'replace', mark: 'redacted' }, false)).toEqual({
            do: 'ask',
            reason: 'redacted',
        });
        expect(mayReplaceOriginal([{ mayDelete: true }, { mayDelete: false }])).toBe(false);
        expect(mayReplaceOriginal([{ mayDelete: true }, { mayDelete: true }])).toBe(true);
        // Couldn't be read, or from a server that doesn't say: never taken for theirs.
        for (const unread of [null, [], [{}]]) expect(mayReplaceOriginal(unread)).toBe(false);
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

    test('a HEIC’s first save, refused as its folder is gone, keeps its new file’s name into My files', () => {
        const photo = { name: 'IMG_0001.heic', heic: true };
        const again = (how: { mark: 'none' | 'redacted' | 'no-location'; asCopy?: boolean }) =>
            newFileName(photo, photo.name, copyAfterStale(attemptOf({ mode: 'file', ...how })));
        expect(again({ mark: 'none', asCopy: false })).toBe('IMG_0001.jpg');
        expect(again({ mark: 'redacted' })).toBe('IMG_0001 (redacted).jpg');
        expect(again({ mark: 'no-location' })).toBe('IMG_0001 (no location).jpg');
        // Once the editor writes a file of its own, a copy takes that one's name, renamed or not.
        expect(
            newFileName(photo, 'Boats.jpg', copyAfterStale(attemptOf({ mode: 'version' }))),
        ).toBe('Boats.jpg');
    });
});
