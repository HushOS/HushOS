import { describe, expect, test } from 'vitest';
import type { NodeIntegrity, RecordIntegrity, RekeyNote, Waits } from './trust';
import { eachVerdict, joined } from './verdicts';

/* One verdict as the table names it, and what each comes to, whichever of an item's four it is. */
type Said = { integrity: RecordIntegrity; waits?: Waits };
const SAYS = {
    good: { integrity: 'verified' },
    bad: { integrity: 'bad-signature' },
    'left out': { integrity: 'unchecked' },
    unanswered: { integrity: 'unchecked', waits: 'unanswered' },
    unasked: { integrity: 'unchecked', waits: 'unasked' },
} satisfies Record<string, Said>;
type Says = keyof typeof SAYS;
/* By what was known before, what it is after each. */
const AFTER: Record<Says, Record<Says, Says>> = {
    good: { good: 'good', bad: 'bad', 'left out': 'good', unanswered: 'good', unasked: 'good' },
    bad: { good: 'good', bad: 'bad', 'left out': 'bad', unanswered: 'bad', unasked: 'bad' },
    'left out': {
        good: 'good',
        bad: 'bad',
        'left out': 'left out',
        unanswered: 'unanswered',
        unasked: 'left out',
    },
    unanswered: {
        good: 'good',
        bad: 'bad',
        'left out': 'left out',
        unanswered: 'unanswered',
        unasked: 'unanswered',
    },
    unasked: {
        good: 'good',
        bad: 'bad',
        'left out': 'left out',
        unanswered: 'unanswered',
        unasked: 'unasked',
    },
};
const PLACES = ['name', 'name’s keys', 'content', 'content’s keys'] as const;
type Item = Record<(typeof PLACES)[number], Says>;
/* `check`: which it was, so that whose word a verdict goes with shows. */
function checks(item: Item, check: string): NodeIntegrity {
    const [name, content]: Said[] = [SAYS[item.name], SAYS[item.content]];
    const note = (says: Says): RekeyNote => ({
        writer: null,
        by: null,
        bound: true,
        via: check,
        ...SAYS[says],
    });
    return {
        metadata: name!.integrity,
        version: content!.integrity,
        via: { metadata: check, version: check },
        waits: { metadata: name!.waits ?? null, version: content!.waits ?? null },
        rekeyed: { metadata: note(item['name’s keys']), version: note(item['content’s keys']) },
    };
}
const said = (integrity: NodeIntegrity) => {
    const out: { says: Says; via: string | null }[] = [];
    eachVerdict(integrity, (one) => {
        const [says] = Object.entries(SAYS).find(
            ([, each]: [string, Said]) =>
                each.integrity === one.integrity && (each.waits ?? null) === one.waits,
        )!;
        out.push({ says: says as Says, via: one.via });
        return one;
    });
    return Object.fromEntries(
        (['name', 'name’s keys', 'content', 'content’s keys'] as const).map((at, index) => [
            at,
            out[index],
        ]),
    );
};

describe('two checks of the same signatures', () => {
    const CASES = Object.keys(SAYS).flatMap((before) =>
        Object.keys(SAYS).map((after) => [before, after] as [Says, Says]),
    );
    test.each(CASES)('what was %s, and then %s, is so of that one alone', (before, after) => {
        for (const place of PLACES)
            // The other three say something else both times: nothing of them goes by this one.
            for (const [others, then, stays] of [
                ['bad', 'unanswered', 'bad'],
                ['unanswered', 'good', 'good'],
                ['good', 'bad', 'bad'],
            ] as const) {
                const item = (says: Says, rest: Says) =>
                    ({
                        ...Object.fromEntries(PLACES.map((at) => [at, rest])),
                        [place]: says,
                    }) as Item;
                const both = said(
                    joined(checks(item(before, others), 'one'), checks(item(after, then), 'two')),
                );
                for (const at of PLACES)
                    expect(both[at]!.says).toBe(at === place ? AFTER[before][after] : stays);
                // By whom a verdict was vouched for goes with it.
                const definite = after === 'good' || after === 'bad';
                if (definite || before === 'good' || before === 'bad')
                    expect(both[place]!.via).toBe(definite ? 'two' : 'one');
            }
    });

    test('whether the keys’ change kept what was written is said with who wrote it', () => {
        const note = (bound: boolean | null, integrity: RecordIntegrity) => ({
            metadata: { writer: null, by: null, integrity, via: null, bound },
            version: null,
        });
        const row: NodeIntegrity = {
            metadata: 'unchecked',
            version: null,
            waits: { metadata: 'unasked', version: null },
            rekeyed: note(null, 'unchecked'),
        };
        const found: NodeIntegrity = {
            metadata: 'bad-signature',
            version: null,
            rekeyed: note(false, 'verified'),
        };
        for (const both of [joined(found, row), joined(row, found)])
            expect(both).toEqual({ ...found, via: undefined });
        // One that couldn't be read at all names nobody: whoever is known stays.
        expect(joined(found, { metadata: 'unchecked', version: null })).toMatchObject(found);
    });
});
