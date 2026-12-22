import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import recorded from './ci-runs.fixtures.json';
import {
    afterMacs,
    lastCovered,
    MAC_TRIES,
    seesLabel,
    superseded,
    waitsForMac,
    type Job,
    type Landing,
    type Run,
} from './ci-runs';

/* What GitHub answered on 22 December 2026 for runs of this repository: their jobs, trimmed, and
   the annotations of the cancelled ones. */
const recordedJobs = (name: keyof typeof recorded): { job: Job; annotations: string[] }[] =>
    recorded[name].jobs;

describe('after a run with Mac jobs', () => {
    test.each(['noMac', 'webkitNoMac'] as const)('%s is started again', (name) => {
        expect(afterMacs(recordedJobs(name), 1)).toBe('again');
        expect(afterMacs(recordedJobs(name), MAC_TRIES - 1)).toBe('again');
    });

    test('the last try ends it, and so does one a person adds after it', () => {
        expect(afterMacs(recordedJobs('noMac'), MAC_TRIES)).toBe('stop');
        expect(afterMacs(recordedJobs('noMac'), MAC_TRIES + 2)).toBe('stop');
    });

    // None of these had a machine either, and all but the first two look like `noMac` but for the annotation.
    test.each([
        'beganAndFailed',
        'noMacAndRealFailure',
        'replacedByPush',
        'webkitStoppedByHand',
        'webkitReplacedByPush',
    ] as const)('%s is left alone', (name) => {
        expect(afterMacs(recordedJobs(name), 1)).toBe('leave');
    });

    test('a run that passed is left alone', () => {
        const passed = recordedJobs('noMac').filter(({ job }) => job.conclusion === 'success');
        expect(passed).not.toHaveLength(0);
        expect(afterMacs(passed, 1)).toBe('leave');
    });

    test('a Mac lost after it began is not one that never came', () => {
        const [first] = recordedJobs('noMac').filter(({ job }) => job.conclusion === 'cancelled');
        const began = { ...first!, job: { ...first!.job, runner_name: 'GitHub Actions 1' } };
        expect(afterMacs([began], 1)).toBe('leave');
    });

    test('the workflows stop asking after the same number of tries', () => {
        for (const workflow of ['kit', 'webkit']) {
            const text = readFileSync(`.github/workflows/${workflow}.yml`, 'utf8');
            const limits = [...text.matchAll(/github\.run_attempt > (\d+)/g)];
            expect(limits.map(([, tries]) => Number(tries))).toContain(MAC_TRIES);
            expect(new Set(limits.map(([, tries]) => tries)).size).toBe(1);
        }
    });
});

const run = (values: Partial<Run>): Run => ({
    id: 1,
    name: 'CI',
    event: 'pull_request',
    status: 'in_progress',
    conclusion: null,
    run_attempt: 1,
    workflow_id: 1,
    head_sha: 'a',
    head_branch: 'feat/a',
    head_repository: { full_name: 'HushOS/HushOS' },
    created_at: '2026-12-22T15:00:00Z',
    html_url: '',
    ...values,
});

const job = (values: Partial<Job>): Job => ({
    id: 1,
    name: 'Changed paths',
    status: 'completed',
    conclusion: 'success',
    started_at: null,
    runner_name: 'GitHub Actions 1',
    ...values,
});

describe('whether CI sees full-ci itself', () => {
    const opened = '2026-12-22T15:00:00Z';
    const reading = (started_at: string, status = 'completed') => [job({ started_at, status })];

    test('a label set while the pull request is being opened is seen', () => {
        const jobs = reading('2026-12-22T15:00:01Z', 'in_progress');
        expect(seesLabel(run({}), jobs, opened, '2026-12-22T15:00:03Z')).toBe(true);
    });

    test('so is one set while the first job waits for a machine, or is not there yet', () => {
        // GitHub gives a waiting job its creation as its start.
        const waiting = reading('2026-12-22T15:00:01Z', 'queued');
        expect(seesLabel(run({}), waiting, opened, '2026-12-22T15:04:00Z')).toBe(true);
        expect(seesLabel(run({ status: 'queued' }), [], opened, '2026-12-22T15:04:00Z')).toBe(true);
    });

    test('a label set after the labels were read is not', () => {
        const jobs = reading('2026-12-22T15:00:01Z');
        expect(seesLabel(run({}), jobs, opened, '2026-12-22T15:00:51Z')).toBe(false);
        const done = run({ status: 'completed', conclusion: 'success' });
        expect(seesLabel(done, jobs, opened, '2026-12-22T16:00:00Z')).toBe(false);
    });

    test('a push just before the label gets no benefit of the doubt', () => {
        const pushed = reading('2026-12-22T15:30:05Z');
        expect(seesLabel(run({}), pushed, opened, '2026-12-22T15:30:05Z')).toBe(false);
        expect(seesLabel(run({}), pushed, opened, '2026-12-22T15:30:04Z')).toBe(true);
    });

    test('a stopped run sees nothing', () => {
        const stopped = run({ status: 'completed', conclusion: 'cancelled' });
        const jobs = reading('2026-12-22T15:00:01Z');
        expect(seesLabel(stopped, jobs, opened, '2026-12-22T15:00:03Z')).toBe(false);
    });
});

describe('older runs on main', () => {
    const now = new Date('2026-12-22T15:30:00Z').getTime();
    const recent = '2026-12-22T15:05:00Z';
    const landing = (id: number, values: Partial<Landing> = {}): Landing => ({
        run: run({ id, event: 'push' }),
        jobs: [job({ name: 'Build' })],
        contained: true,
        release: false,
        ...values,
    });
    const ids = (older: Landing[], since: string | undefined = recent) =>
        superseded(older, since, now).map(({ id }) => id);
    const latest = (values: Partial<Job>) => ({
        jobs: [job({ name: 'Move latest to this commit', ...values })],
    });

    test('those the new commit contains are stopped', () => {
        expect(ids([landing(3), landing(2)])).toEqual([2, 3]);
        expect(ids([landing(3), landing(2, { contained: false })])).toEqual([3]);
    });

    test('a release is not: its images come from its own run', () => {
        expect(ids([landing(2, { release: true })])).toEqual([]);
    });

    test('nor is one on its way to production, from the moment latest waits to move', () => {
        for (const status of ['queued', 'in_progress', 'completed']) {
            expect(ids([landing(2, latest({ status, conclusion: null }))])).toEqual([]);
        }
        expect(ids([landing(2, latest({ conclusion: 'skipped' }))])).toEqual([2]);
    });

    test('after an hour without a deploy the oldest goes on, unless one is deploying', () => {
        const old = '2026-12-22T14:29:00Z';
        expect(ids([landing(4), landing(3)], old)).toEqual([4]);
        const deploying = landing(2, latest({ status: 'in_progress', conclusion: null }));
        expect(ids([landing(4), landing(3), deploying], old)).toEqual([3, 4]);
    });
});

test('a push answers for every commit since the last run that was not stopped', () => {
    const ran = new Set(['d', 'c', 'a']);
    expect(lastCovered(['d', 'c', 'b', 'a'], ran, new Set())).toBe('d');
    // `b` landed under `c` in one push, and had no run.
    expect(lastCovered(['d', 'c', 'b', 'a'], ran, new Set(['d', 'c']))).toBe('a');
    expect(lastCovered(['d', 'c'], ran, new Set(['d', 'c']))).toBeUndefined();
});

describe('HushOSKit on main', () => {
    const mac = (status: string) => [job({}), job({ name: 'HushOSKit on macOS', status })];

    test('an older run gives way while it waits for a Mac, never once it has one', () => {
        expect(waitsForMac(run({}), mac('queued'))).toBe(true);
        expect(waitsForMac(run({}), mac('in_progress'))).toBe(false);
        expect(waitsForMac(run({}), mac('completed'))).toBe(false);
        expect(waitsForMac(run({ status: 'completed' }), mac('completed'))).toBe(false);
    });

    test('and before its Mac job is there at all', () => {
        expect(waitsForMac(run({}), [job({ status: 'in_progress' })])).toBe(true);
    });
});
