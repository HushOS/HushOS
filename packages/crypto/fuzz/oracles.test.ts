import { describe, expect, it } from 'vitest';
import {
    core,
    coreJoin,
    entryUpgradeCases,
    filesV4Cases,
    historyCases,
    versionTwoRows,
} from './fixtures';
import { sessionHoldsMark, sessionRules, verdict } from './verdicts';

/*
 * The oracles the fuzz kinds hold both twins to, against the fixtures: an
 * oracle that judges a correct acceptance wrong fails every run, one that
 * judges a wrong one right finds nothing. The core's twin is the test in
 * crates/hushos-core/fuzz/src/targets.rs.
 */
describe('the recovery phrase oracle', () => {
    const judge = (typed: string) => verdict('recovery_phrase', new TextEncoder().encode(typed));

    it("opens the fixture's account with its phrase, and tells another account's from no phrase", async () => {
        const { phrase, accountKey } = core().recovery;
        const words: string[] = phrase.split(' ');
        expect(await judge(phrase.toUpperCase())).toEqual({ ok: true, out: { accountKey } });
        expect(await judge(core().signup.phrase)).toEqual({ ok: true, out: { accountKey: null } });
        expect(await judge(words.slice(1).join(' '))).toEqual({ ok: false });
        expect(await judge(words.join(','))).toEqual({ skip: true });
    });
});

describe('an entry and a pin around an upgrade', () => {
    it('are told apart as every case states', async () => {
        for (const { name, input, expected } of entryUpgradeCases()) {
            const got: any = await verdict('pins', new TextEncoder().encode(JSON.stringify(input)));
            const said = got.ok
                ? { from: got.out.from !== null, before: got.out.before, after: got.out.after }
                : null;
            expect([name, said]).toEqual([name, expected]);
            if (!expected) expect(got).toEqual({ ok: false });
        }
    });
});

describe('what is signed in version 2 around a key change', () => {
    it('is judged as every case states', async () => {
        const judge = async (op: string, input: object) =>
            verdict('signed_v2', new TextEncoder().encode(JSON.stringify({ ...input, op })));
        const { listsV2, listSignatures, versions } = historyCases();
        for (const { name, expected, ...each } of listsV2)
            expect([name, await judge('list', each)]).toEqual([name, { ok: true, out: expected }]);
        for (const { name, is, signature, stored } of listSignatures)
            expect([name, await judge('stored', { stored, keyVersion: 4 })]).toEqual([
                name,
                { ok: true, out: is && [is, signature] },
            ]);
        for (const { name, refused, listed, ...each } of versions)
            expect([name, await judge('line', each)]).toEqual([
                name,
                refused ? { ok: false } : { ok: true, out: listed },
            ]);
        for (const { name, expected, ...each } of filesV4Cases().mixed)
            expect([name, await judge('mixed', each)]).toEqual([name, { ok: true, out: expected }]);
        for (const { name, expected, row } of versionTwoRows())
            expect([name, await judge('row', row)]).toEqual([name, { ok: true, out: expected }]);
    });
});

describe('the join session oracle', () => {
    const base = coreJoin().joinPreviews;
    const chain = (history: string, through: number) => ({ history, through, cut: null });
    const holds = (
        served: ReturnType<typeof chain>,
        from: ReturnType<typeof chain>,
        version: number,
    ) => sessionHoldsMark(base, served, { served: from, version });

    it('holds a mark by its statements and the successions below it, never their signatures', () => {
        // removalFork re-signs removal's first three rosters (ML-DSA signs at random): the same chain through 3.
        expect(holds(chain('removalFork', 4), chain('removal', 3), 3)).toBe(true);
        // succOther has succ's rosters through 3 but another succession below 3: not that chain.
        expect(holds(chain('succOther', 3), chain('succ', 3), 3)).toBe(false);
        // Made-up first keys, and a chain short of the mark, never hold it.
        expect(holds(chain('madeUp', 3), chain('main', 2), 2)).toBe(false);
        expect(holds(chain('main', 1), chain('main', 2), 2)).toBe(false);
        expect(holds(chain('main', 5), chain('main', 2), 2)).toBe(true);
    });

    it('holds a mark only with every group key its roster is under, a later one allowed', () => {
        // A copy of a history with its successions taken out: the same rosters under fewer keys.
        const bare = (history: string) => ({ ...base.histories[history], successions: [] });
        const withBare = {
            ...base,
            histories: { ...base.histories, removalBare: bare('removal'), succBare: bare('succ') },
        };
        const holdsIn = (
            served: ReturnType<typeof chain>,
            from: ReturnType<typeof chain>,
            version: number,
        ) => sessionHoldsMark(withBare, served, { served: from, version });
        // removal's succession is tied at roster 5 (the roster that drops p3), so its pin at 5 is
        // under key 2: a chain without that succession does not hold it.
        expect(holdsIn(chain('removalBare', 5), chain('removal', 5), 5)).toBe(false);
        // The reverse: a mark under key 1 at 5, and a chain that adds the succession after it.
        expect(holdsIn(chain('removal', 5), chain('removalBare', 5), 5)).toBe(true);
        // succ's succession is tied at roster 2: the same at a mark there.
        expect(holdsIn(chain('succBare', 3), chain('succ', 2), 2)).toBe(false);
        expect(holdsIn(chain('succ', 3), chain('succBare', 2), 2)).toBe(true);
        // Below the roster a succession is tied at, it is not the mark's to hold.
        expect(holdsIn(chain('removalBare', 5), chain('removal', 4), 4)).toBe(true);
    });

    // Hand-built outcomes, as a twin that accepted with no mark would return them.
    it('fails a sync with no pin or guard handed unless this unlock committed a chain', () => {
        const chain = (through: number) => ({ history: 'removal', through, cut: null });
        const guard = (rosterVersion: number, keyVersion: number) => ({
            rosterVersion,
            keyVersion,
            areas: {},
        });
        const run = (reset: 'forget' | 'relaunch', guarded: boolean) => () => {
            const steps = [
                { op: 'first-use', served: chain(3) },
                { op: 'accept', matched: 0, served: chain(3) },
                { op: reset },
                ...(guarded ? [{ op: 'sync', served: chain(3), guard: 'held' }] : []),
                { op: 'sync', served: chain(5) },
            ];
            const outcomes = [
                { status: 'first-use', rosterVersion: 3 },
                { status: 'accepted', rosterVersion: 3, guard: guard(3, 1) },
                reset === 'forget'
                    ? { status: 'forgotten', guard: null, unreadable: false }
                    : { status: 'relaunched' },
                ...(guarded ? [{ status: 'accepted', rosterVersion: 3, guard: null }] : []),
                { status: 'accepted', rosterVersion: 5, guard: guard(5, 2) },
            ];
            sessionRules(base, 'none', steps, outcomes);
        };
        for (const reset of ['forget', 'relaunch'] as const) {
            // The floor went with the reset and nothing was committed since: no mark at all.
            expect(run(reset, false)).toThrow('step 3: a family accepted with no mark');
            // The held guard let a sync in again, and the chain it committed is the floor.
            expect(run(reset, true)).not.toThrow();
        }
    });
});
