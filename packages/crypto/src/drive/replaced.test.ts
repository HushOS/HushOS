import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { decode, encode } from '../primitives/keys';
import {
    judgeReplaced,
    settleReplaced,
    type ReplacedAnswers,
    type ReplacedAsk,
    type ReplacedInput,
    type ReplacedVerdict,
} from './replaced';

type Case = {
    name: string;
    workspaceId: string;
    workspaceKeys: { version: number; key: string }[];
    family: { version: number; topKey: string } | null;
    page: ReplacedInput['page'];
    changing?: boolean;
    tries?: number;
    expected: (
        | { verdict: ReplacedVerdict }
        | {
              ask: ReplacedAsk;
              keys: { key: string | null; name: string | null; versions: Record<string, string> };
              settles: { answers: ReplacedAnswers; verdict: ReplacedVerdict }[];
          }
    )[];
};
/* The same cases the core's twin reads; what each expects is stated by hand in scripts/replaced-cases.ts. */
const { cases } = JSON.parse(
    readFileSync(
        new URL('../../../../crates/hushos-core/fixtures/replaced-cases.json', import.meta.url),
        'utf8',
    ),
) as { cases: Case[] };

test.each(cases)('$name', async ({ expected, ...input }) => {
    const { verdicts, asks, held } = await judgeReplaced({
        ...input,
        workspaceKeys: input.workspaceKeys.map(({ version, key }) => ({
            version,
            key: decode(key),
        })),
        family: input.family && {
            version: input.family.version,
            topKey: decode(input.family.topKey),
        },
    });
    expect(verdicts).toEqual(expected.flatMap((each) => ('verdict' in each ? [each.verdict] : [])));
    const questions = expected.flatMap((each) => ('ask' in each ? [each] : []));
    expect(asks).toEqual(questions.map(({ ask }) => ask));
    for (const { ask, keys, settles } of questions) {
        const has = held.get(ask.id)!;
        expect({
            key: has.key && encode(has.key),
            name: has.name && encode(has.name.key),
            versions: Object.fromEntries(
                [...has.versions].map(([id, { key }]) => [id, encode(key)]),
            ),
        }).toEqual(keys);
        for (const { answers, verdict } of settles)
            expect(settleReplaced(ask, answers)).toEqual(verdict);
    }
});
