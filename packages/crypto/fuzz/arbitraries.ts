import fc from 'fast-check';
import { takeoverInputs } from './fixtures';
import { acceptDocument, rosterDocument } from './jazzer';
import { documents } from './seeds';
import type { Target } from './verdicts';

/*
 * fast-check inputs for the differential: each target's seed documents with
 * a few edits, so most inputs stay near the valid ones (where the twins'
 * checks have the most to disagree about) and some are far off. Strings are
 * well formed (no lone surrogates), since serde_json cannot read one and
 * that is the harness's limit, not the core's.
 */

/* Values an edit puts in place of a field: the shapes the protocol uses, the edges of its rules, and noise. */
const value: fc.Arbitrary<unknown> = fc.oneof(
    fc.constantFrom(
        '',
        'A',
        'AA',
        'AAA=',
        'Il2SxfIo1S4PS06zLGBCauJ8YSWSafkxQzIRzFlKTK8',
        'Il2SxfIo1S4PS06zLGBCauJ8YSWSafkxQzIRzFlKTK9',
        '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
        '0A0A0A0A-0A0A-4A0A-8A0A-0A0A0A0A0A0A',
        '00000001-abcd-4abc-8abc-abcdefabcdef',
        // Letters whose lowercase differs between Unicode versions or by context.
        'İ',
        'ẞ',
        'ΑΣ',
        'Σ',
        'ǅ',
        'K',
        'Ⅻ',
        'Ꭰ',
        '\u{10400}',
        '\u{1E900}',
        '2026-10-15T00:00:00.000Z',
        '2026-02-31T23:59:59.999Z',
        'family',
        'org',
        'members',
        'old',
        'new',
    ),
    fc.string({ unit: 'binary', maxLength: 12 }),
    fc.string({ unit: 'grapheme-ascii', maxLength: 48 }),
    fc.constantFrom(
        0,
        1,
        2,
        3,
        2 ** 32 - 1,
        2 ** 32,
        2 ** 53 - 1,
        2 ** 53,
        2 ** 53 + 2,
        2 ** 60,
        2 ** 63,
    ),
    fc.nat(8),
    fc.constant(null),
    fc.boolean(),
);

type Path = (string | number)[];

/* Every leaf (and every list and object) of a document, by its path. */
function paths(node: unknown, at: Path = [], out: Path[] = []): Path[] {
    if (at.length) out.push(at);
    if (Array.isArray(node)) node.forEach((item, i) => paths(item, [...at, i], out));
    else if (typeof node === 'object' && node !== null)
        for (const [key, item] of Object.entries(node)) paths(item, [...at, key], out);
    return out;
}

function get(node: unknown, path: Path) {
    return path.reduce<unknown>((at, key) => (at as Record<string | number, unknown>)[key], node);
}

function set(node: unknown, path: Path, next: unknown) {
    const parent = get(node, path.slice(0, -1)) as Record<string | number, unknown>;
    const key = path.at(-1)!;
    if (next === undefined) {
        if (Array.isArray(parent)) parent.splice(key as number, 1);
        else delete parent[key];
    } else parent[key] = next;
}

/* One edit at a path: a new value, the value changed slightly, or the field gone. */
type Edit = { at: number; kind: number; value: unknown; position: number };
const edit = fc.record({
    at: fc.nat(),
    kind: fc.nat(15),
    value,
    position: fc.nat(),
});

/*
 * Most edits keep the field's type (a string stays a string, a number a
 * number), so both twins read the document and judge it; one in sixteen puts
 * any value there and one in sixteen drops the field, which both skip.
 */
function applyEdit(document: unknown, { at, kind, value: replacement, position }: Edit) {
    const all = paths(document);
    if (!all.length) return;
    const path = all[at % all.length]!;
    const current = get(document, path);
    const sameType = typeof replacement === typeof current ? replacement : undefined;
    let next: unknown;
    if (kind === 0) next = replacement;
    else if (kind === 1) next = undefined;
    else if (typeof current === 'string') {
        const i = current.length ? position % current.length : 0;
        next = [
            current.toUpperCase(),
            current.toLowerCase(),
            current.slice(0, i) + (current[i] === 'A' ? 'B' : 'A') + current.slice(i + 1),
            current.slice(0, -1),
            `${current}=`,
            '',
        ][kind % 6]!;
        if (kind >= 12 && typeof sameType === 'string') next = sameType;
    } else if (typeof current === 'number') {
        next = current + [1, -1, 2 ** 53, 0][kind % 4]!;
        if (kind >= 12 && typeof sameType === 'number') next = sameType;
        // A number only JSON can spell (1.5, a negative) is the one-in-sixteen case, not every number edit.
        if (!Number.isInteger(next) || (next as number) < 0) next = current;
    } else if (Array.isArray(current) && current.length) {
        // A list loses or repeats an item.
        next = kind % 2 ? current.slice(1) : [...current, current[0]];
    } else next = current;
    set(document, path, next);
}

const utf8 = (text: string) => new TextEncoder().encode(text);

function parsed(seed: Uint8Array) {
    try {
        return JSON.parse(new TextDecoder().decode(seed)) as unknown;
    } catch {
        return undefined;
    }
}

/* Every whole number of a JSON text spelled another way: JSON.parse reads them alike, so the twins must. */
const spelled = (text: string, as: string) =>
    text.replace(/"(?:[^"\\]|\\.)*"|(?<![\d.eE+-])\d+(?![\d.eE])/g, (token) =>
        token.startsWith('"') ? token : token + as,
    );

/* A seed document with up to three edits; JSON documents stay compact JSON, one in eight with its numbers respelled. */
function edited(target: Target, all: Uint8Array[]) {
    // Some seeds are junk on purpose (a case's planted statement): only JSON ones are edited as JSON.
    const seeds = all.filter((seed) => parsed(seed) !== undefined);
    return (
        fc
            .record({
                seed: fc.nat(seeds.length - 1),
                edits: fc.array(edit, { maxLength: 3 }),
                as: fc.oneof(
                    { weight: 7, arbitrary: fc.constant('') },
                    { weight: 1, arbitrary: fc.constantFrom('.0', 'e0') },
                ),
            })
            .map(({ seed, edits, as }) => {
                const document = parsed(seeds[seed]!);
                for (const e of edits) applyEdit(document, e);
                return utf8(spelled(JSON.stringify(document), as));
            })
            // JSON.stringify writes a lone surrogate (an edit can split a pair) as an escape serde_json refuses.
            .filter((bytes) => !/\\ud[89a-f]/i.test(new TextDecoder().decode(bytes)))
            .map((data) => ({ target, data }))
    );
}

/* Bytes near a seed: flipped, cut short, or grown. */
function flipped(target: Target, seeds: Uint8Array[]) {
    return fc
        .record({
            seed: fc.nat(seeds.length - 1),
            flips: fc.array(fc.tuple(fc.nat(), fc.integer({ min: 1, max: 255 })), { maxLength: 3 }),
            cut: fc.option(fc.nat(), { nil: undefined }),
            extra: fc.uint8Array({ maxLength: 4 }),
        })
        .map(({ seed, flips, cut, extra }) => {
            const bytes = Uint8Array.from(seeds[seed]!);
            for (const [at, mask] of flips) bytes[at % bytes.length]! ^= mask;
            const kept = cut === undefined ? bytes : bytes.subarray(0, cut % (bytes.length + 1));
            return { target, data: Uint8Array.from([...kept, ...extra]) };
        });
}

/* Statements in the grammar's neighbourhood: compact JSON of nested lists, then respelled. */
const statementPart: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
    part: fc.oneof(
        { depthSize: 'small' },
        fc.string({ unit: 'binary', maxLength: 6 }),
        fc.string({ unit: 'grapheme-ascii', maxLength: 6 }),
        fc.constantFrom(0, 1, 2 ** 53 - 1, 2 ** 53, -1, 1.5, 1e21),
        fc.array(tie('part'), { maxLength: 3 }),
    ),
})).part;

const respell = fc.constantFrom<(text: string) => string>(
    (t) => t,
    (t) => t.replace(',', ', '),
    (t) => ` ${t}`,
    (t) => `﻿${t}`,
    (t) => t.replace(/"([^"]*)"/, '"\\u0041$1"'),
    (t) => t.replace(/(\d+)/, '$1.0'),
    (t) => t.replace(/(\d+)/, '$1e0'),
    (t) => t.replace(/(\d+)/, '-0'),
    (t) => t.replace(/\]$/, ',]'),
);

const canonicalStatements = fc
    .tuple(fc.array(statementPart, { maxLength: 5 }), respell)
    .map(([parts, change]) => ({
        target: 'canonical' as Target,
        data: utf8(change(JSON.stringify(parts))),
    }));

/* The structured targets' documents from bytes, exactly as their Jazzer.js entry points build them. */
const structured = (target: 'accept' | 'roster_build') =>
    fc.uint8Array({ minLength: 1, maxLength: 96 }).map((bytes) => ({
        target,
        data: (target === 'accept' ? acceptDocument : rosterDocument)(Buffer.from(bytes)),
    }));

/* A known history as it is, its rosters and its changes of the group key served in any order. */
const shuffled = (histories: ReturnType<typeof takeoverInputs>) => {
    const anyOrder = <T>(list: T[]) =>
        fc.shuffledSubarray(list, { minLength: list.length, maxLength: list.length });
    return fc.constantFrom(...histories).chain((history) =>
        fc
            .record({
                rosters: anyOrder(history.rosters),
                successions: anyOrder(history.successions),
            })
            .map((served) => ({
                target: 'accept' as Target,
                data: utf8(JSON.stringify({ ...history, ...served })),
            })),
    );
};

/*
 * Step sequences for the family write rules, drawn from the vocabulary both
 * twins read (area-ledger-testkit.ts): chains, area keys, listings under
 * named and made keys, writes, walks and their batches, in any order.
 */
const ledgerNode = fc.constantFrom('ROOT', 'A', 'B', 'C', 'D');
const ledgerGroup = fc.constantFrom('family', 'family', 'other');
const ledgerParent = fc.constantFrom('WS', 'ROOT', 'A', 'B', 'C');
const ledgerEpoch = fc.integer({ min: 0, max: 4 });
const ledgerKey = fc.oneof(
    fc.constantFrom(
        'area:1',
        'area:2',
        'area:3',
        'root:1',
        'root:2',
        'root:3',
        'k:1',
        'k:2',
        'k:3',
    ),
    fc.tuple(ledgerNode, ledgerEpoch).map(([node, epoch]) => `made:${node}@${epoch}`),
);
const ledgerWrapped = fc.record({
    key: ledgerKey,
    under: ledgerKey,
    parentKeyEpoch: ledgerEpoch,
    keyEpoch: ledgerEpoch,
    label: fc.constantFrom('node', 'node', 'previous-root'),
});
const ledgerRow = fc
    .tuple(ledgerNode, ledgerParent, ledgerWrapped, fc.option(ledgerWrapped, { nil: undefined }))
    .map(([node, parent, envelope, prev]) => ({
        node,
        parent,
        ...envelope,
        ...(prev ? { prev } : {}),
    }));
/* Rows as an honest server lists them: random ones alone seldom open under one another. */
const ledgerTree = fc
    .record({
        area: fc.integer({ min: 1, max: 3 }),
        epoch: fc.integer({ min: 1, max: 3 }),
        behind: fc.boolean(),
        order: fc.shuffledSubarray([0, 1, 2, 3], { minLength: 1 }),
        sorted: fc.boolean(),
        damaged: fc.nat(3),
    })
    .map(({ area, epoch, behind, order, sorted, damaged }) => {
        const under = behind ? Math.max(1, epoch - 1) : epoch;
        const plain = { label: 'node', keyEpoch: 1 };
        const rows = [
            {
                ...plain,
                node: 'ROOT',
                parent: 'WS',
                key: `root:${epoch}`,
                under: `area:${area}`,
                parentKeyEpoch: area,
                keyEpoch: epoch,
                ...(epoch > 1
                    ? {
                          prev: {
                              key: `root:${epoch - 1}`,
                              under: `area:${area}`,
                              parentKeyEpoch: area,
                              keyEpoch: epoch - 1,
                              label: 'previous-root',
                          },
                      }
                    : {}),
            },
            {
                ...plain,
                node: 'A',
                parent: 'ROOT',
                key: 'k:1',
                under: `root:${under}`,
                parentKeyEpoch: under,
            },
            { ...plain, node: 'B', parent: 'A', key: 'k:2', under: 'k:1', parentKeyEpoch: 1 },
            { ...plain, node: 'C', parent: 'B', key: 'k:3', under: 'k:2', parentKeyEpoch: 1 },
        ];
        return (sorted ? [...order].sort((a, b) => a - b) : order).map((at) => ({
            ...rows[at]!,
            ...(at === damaged ? { damaged: true } : {}),
        }));
    });
const ledgerStep = fc.oneof(
    fc.record({
        op: fc.constant('commit'),
        chain: fc.constantFrom(
            'f2-v1',
            'f2-v2',
            'f2-v3',
            'f1-v1',
            'f1-v2',
            'f1-to-f2',
            'f2-retired',
            'other-f2-v1',
            'f2-v2-split',
            'other-lists-personal',
        ),
    }),
    fc.record({ op: fc.constant('forget'), group: ledgerGroup }),
    fc.record({ op: fc.constant('uncommit'), group: ledgerGroup, fork: fc.boolean() }),
    fc.record({ op: fc.constant('nodeKey'), node: ledgerNode }),
    fc.constantFrom(
        { op: 'requireWritable' },
        { op: 'state' },
        { op: 'dropAllPending' },
        { op: 'personalState' },
        { op: 'foreign' },
    ),
    fc.record({ op: fc.constant('openPersonal'), version: ledgerEpoch }),
    fc.record({
        op: fc.constant('personalCreate'),
        node: ledgerNode,
        parentKeyEpoch: ledgerEpoch,
        keyEpoch: ledgerEpoch,
    }),
    fc.record({
        op: fc.constant('openArea'),
        group: ledgerGroup,
        version: ledgerEpoch,
        served: ledgerEpoch,
    }),
    ledgerRow.map((row) => ({ op: 'list', ...row })),
    fc
        .oneof(ledgerTree, fc.array(ledgerRow, { maxLength: 6 }))
        .map((rows) => ({ op: 'openBatch', rows })),
    fc.record({
        op: fc.constantFrom('create', 'rewrap'),
        node: ledgerNode,
        parent: ledgerParent,
        parentKeyEpoch: ledgerEpoch,
        keyEpoch: ledgerEpoch,
    }),
    fc.record({ op: fc.constant('writable'), node: ledgerNode }),
    fc.record({ op: fc.constant('keyAt'), node: ledgerNode, epoch: ledgerEpoch }),
    fc.record({
        op: fc.constant('rotate'),
        node: ledgerNode,
        parent: ledgerParent,
        parentKeyEpoch: ledgerEpoch,
        target: ledgerEpoch,
        served: ledgerWrapped.map((w) => ({ ...w, label: 'node' })),
    }),
    fc.record({
        op: fc.constantFrom('commitPending', 'dropPending'),
        nodes: fc.array(ledgerNode, { maxLength: 3 }),
    }),
);
const ledgerSteps = fc
    .array(ledgerStep, { minLength: 1, maxLength: 24 })
    .map((steps) => ({ target: 'area_ledger' as Target, data: utf8(JSON.stringify({ steps })) }));

/*
 * A recovery phrase with a few words changed, swapped, added or left out, in
 * any capitals and spacing. One separator in the list is a comma, which only
 * the phones forgive: the twins skip those.
 */
const phraseEdit = fc.record({
    kind: fc.nat(5),
    at: fc.nat(23),
    to: fc.nat(23),
    letter: fc.constantFrom('a', 'e', 's', 'z', 'x'),
});
const phraseSpace = fc.constantFrom(' ', ' ', '  ', '\n', '\r\n', '\t', ', ');
const phrases = (seeds: Uint8Array[]) =>
    fc
        .record({
            seed: fc.nat(seeds.length - 1),
            edits: fc.array(phraseEdit, { maxLength: 3 }),
            space: phraseSpace,
            capitals: fc.nat(3),
        })
        .map(({ seed, edits, space, capitals }) => {
            const words = new TextDecoder().decode(seeds[seed]).trim().split(/\s+/);
            for (const { kind, at, to, letter } of edits) {
                const word = words[at % words.length]!;
                if (kind === 0) words.splice(at, 1);
                else if (kind === 1) words.splice(at, 0, words[to % words.length]!);
                else if (kind === 2) words[at % words.length] = word + letter;
                else if (kind === 3) words[at % words.length] = word.slice(0, -1);
                else if (kind === 4) words[at % words.length] = letter + word.slice(1);
                else words[at % words.length] = words[to % words.length]!;
                if (!words.length) words.push(letter);
            }
            const text = words.join(space);
            const spelt = capitals === 0 ? text.toUpperCase() : text;
            return { target: 'recovery_phrase' as Target, data: utf8(spelt) };
        });

export function inputs(target: Target): fc.Arbitrary<{ target: Target; data: Uint8Array }> {
    const seeds = documents(target);
    const takeovers = takeoverInputs();
    switch (target) {
        case 'canonical':
            return fc.oneof(
                canonicalStatements,
                flipped(target, seeds),
                fc.uint8Array().map((data) => ({ target, data })),
            );
        case 'roster':
        case 'group_succession':
        case 'group_takeover':
            // A statement is a JSON list: edit it as JSON (fields, kinds, order), or as bytes.
            return fc.oneof(edited(target, seeds), flipped(target, seeds));
        case 'share_open':
        case 'key_seal_open':
        case 'area_grant_open':
        case 'origin_open':
        case 'photo':
        case 'photo_index':
        case 'chunk':
        case 'stored_v4':
        case 'sent_box':
            return flipped(target, seeds);
        case 'accept':
            // Histories only as the entry point builds them, or known ones in another order: an edit
            // could break the shape the case readers of both twins assume (they read fixtures, not
            // hostile JSON). The take-overs have a draw of their own: the entry point starts from none.
            return fc.oneof(
                structured(target),
                shuffled(seeds.map((seed) => parsed(seed) as (typeof takeovers)[number])),
                shuffled(takeovers),
            );
        case 'roster_build':
            return fc.oneof(structured(target), edited(target, seeds));
        case 'area_ledger':
            return fc.oneof(ledgerSteps, edited(target, seeds));
        case 'recovery_phrase':
            return fc.oneof(
                { weight: 3, arbitrary: phrases(seeds) },
                { weight: 1, arbitrary: flipped(target, seeds) },
            );
        default:
            return edited(target, seeds);
    }
}
