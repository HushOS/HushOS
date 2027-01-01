import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import recorded from './ci-runs.fixtures.json';
import {
    afterMacs,
    inTurn,
    LABELS_STEP,
    lastTested,
    MAC_JOBS,
    MAC_TRIES,
    seesLabel,
    superseded,
    waitsForMac,
    type Job,
    type Landing,
    type Run,
    type Tried,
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
            const limits = [
                ...text.matchAll(/github\.run_attempt > (\d+) && github\.triggering_actor/g),
            ];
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
    const landing = (id: number, values: Partial<Landing> = {}): Landing => ({
        run: run({ id, event: 'push' }),
        jobs: [job({ name: 'Build' })],
        contained: true,
        release: false,
        ...values,
    });
    const ids = (...older: Landing[]) => superseded(older).map(({ id }) => id);
    const latest = (values: Partial<Job>) => ({
        jobs: [job({ name: 'Move latest to this commit', ...values })],
    });

    test('the oldest still testing goes on, those between it and the new one stop', () => {
        expect(ids(landing(4), landing(3), landing(2))).toEqual([3, 4]);
        expect(ids(landing(2))).toEqual([]);
    });

    test('one that moves latest, or has, is left alone and holds no other up', () => {
        for (const values of [{ status: 'in_progress' }, { conclusion: 'success' }]) {
            const moving = landing(4, latest({ status: 'completed', conclusion: null, ...values }));
            expect(ids(moving, landing(3), landing(2))).toEqual([3]);
            expect(ids(landing(5), moving)).toEqual([]);
        }
    });

    test('one that waits to move latest, or never will, counts as testing', () => {
        const waiting = landing(3, latest({ status: 'queued', conclusion: null }));
        expect(ids(waiting, landing(2))).toEqual([3]);
        const failed = landing(3, latest({ status: 'completed', conclusion: 'skipped' }));
        expect(ids(failed, landing(2))).toEqual([3]);
    });

    test('a release goes on: its images come from its own run', () => {
        expect(ids(landing(4), landing(3, { release: true }), landing(2))).toEqual([4]);
    });

    test('nor does one stop whose commit the new one lacks, as the newest of two at once', () => {
        expect(ids(landing(4, { contained: false }), landing(3), landing(2))).toEqual([3]);
    });
});

describe('what a suite has seen of main', () => {
    const tried = (sha: string, conclusion: string | null, stopped = false) => ({
        sha,
        stopped,
        jobs: [job({ name: 'Android', conclusion })],
    });

    test('is where it last passed: after a failure the next push tries again', () => {
        const passed = tried('a', 'success');
        expect(lastTested([tried('b', 'success'), passed], 'Android').tested).toBe('b');
        const failed = [tried('b', 'failure'), passed];
        expect(lastTested(failed, 'Android')).toEqual({ tested: 'a', waiting: undefined });
    });

    // a changed the app and was stopped, b changed a guide: the next must still test a's change.
    test('not a run that skipped it, behind which a stopped one hides', () => {
        const before = [
            tried('b', 'skipped'),
            tried('a', 'cancelled', true),
            tried('0', 'success'),
        ];
        expect(lastTested(before, 'Android')).toEqual({ tested: '0', waiting: undefined });
    });

    test('one still at it, or that no Mac took yet, only waits', () => {
        const before = [tried('c', 'skipped'), tried('b', null), tried('a', 'success')];
        expect(lastTested(before, 'Android')).toEqual({ tested: 'a', waiting: 'b' });
        const noMac = [tried('b', 'cancelled'), tried('a', 'success')];
        expect(lastTested(noMac, 'Android')).toEqual({ tested: 'a', waiting: 'b' });
    });

    // Android is one job in parts. A skipped matrix is one job, under a name that is no part's.
    test('one in two parts only where both passed', () => {
        const parts = ['Android (app)', 'Android (unit tests, others)'] as const;
        const run = (sha: string, app: string | null, tests: string | null, stopped = false) => ({
            sha,
            stopped,
            jobs: [
                job({ name: parts[0], conclusion: app }),
                job({ name: parts[1], conclusion: tests }),
            ],
        });
        const after = (newer: Tried) =>
            lastTested([newer, run('a', 'success', 'success')], ...parts);
        expect(after(run('b', 'success', 'success')).tested).toBe('b');
        expect(after(run('b', 'failure', 'success')).tested).toBe('a');
        expect(after(run('b', 'success', 'failure')).tested).toBe('a');
        expect(after(run('b', 'success', 'cancelled', true)).tested).toBe('a');
        expect(after(run('b', 'success', null))).toEqual({ tested: 'a', waiting: 'b' });
        const skipped = job({ name: 'Android (${{ matrix.part }})', conclusion: 'skipped' });
        expect(after({ sha: 'b', stopped: false, jobs: [skipped] }).tested).toBe('a');
    });

    // Such a run may yet stop the waiting one, and test other code than it would have.
    test('nothing waits while a run is still finding out whether it needs the suite', () => {
        const undecided = { sha: 'c', stopped: false, jobs: [job({ name: 'Changed paths' })] };
        const before = [undecided, tried('b', null), tried('a', 'success')];
        expect(lastTested(before, 'Android')).toEqual({ tested: 'a', waiting: undefined });
        expect(lastTested([], 'Android')).toEqual({ tested: undefined, waiting: undefined });
    });
});

// Runs are asked for together: one that can't be read must not hide the newer one that settles it,
// nor be passed over when it comes first.
test('an older answer that fails counts only when its turn comes', async () => {
    const ask = async (item: number) => {
        // The failure is there first.
        if (item === 3) throw new Error('502');
        await Bun.sleep(5);
        return item * 2;
    };
    const upTo = async (last: number) => {
        const seen: number[] = [];
        for await (const [item, answer] of inTurn([1, 2, 3, 4], ask)) {
            seen.push(answer);
            if (item === last) break;
        }
        return seen;
    };
    expect(await upTo(2)).toEqual([2, 4]);
    expect(await upTo(4).catch((error: Error) => error.message)).toBe('502');
});

// A part the question leaves out could fail on main, and the next push would still not test it again.
test('main asks after every part of the Android job', async () => {
    const text = await Bun.file(new URL('../.github/workflows/ci.yml', import.meta.url)).text();
    const { jobs } = Bun.YAML.parse(text) as {
        jobs: {
            changes: { steps: { id?: string; run?: string }[] };
            android: { strategy: { matrix: { part: string[] } } };
        };
    };
    const asked = jobs.changes.steps.find(({ id }) => id === 'tested')?.run ?? '';
    const parts = jobs.android.strategy.matrix.part.map((part) => `Android (${part})`);
    expect([...asked.matchAll(/'([^']+)'/g)].map((name) => name[1])).toEqual(parts);
});

test('CI has the step that reads the labels, by the name again.yml looks for', async () => {
    const text = await Bun.file(new URL('../.github/workflows/ci.yml', import.meta.url)).text();
    expect(text).toContain(`- name: ${LABELS_STEP}\n`);
});

describe('The Mac jobs on main', () => {
    const [one, two, iPhone, mac] = MAC_JOBS as [string, string, string, string];
    const kit = [one, two];
    const apps = [iPhone, mac];
    const named = (name: string, status: string) =>
        ['success', 'skipped', 'failure'].includes(status)
            ? job({ name, status: 'completed', conclusion: status })
            : job({ name, status, conclusion: null });
    // A matrix left out is one job, its name as kit.yml spells it.
    const noKit = named('HushOSKit on macOS (${{ matrix.mac }})', 'skipped');
    const noApps = named('Apps on macOS (${{ matrix.app }})', 'skipped');
    const macs = (...status: [string, string, string, string]) => [
        job({}),
        ...status.map((its, index) => named(MAC_JOBS[index]!, its)),
    ];

    test('an older run gives way while it waits for a Mac, never once it has one', () => {
        expect(waitsForMac(run({}), macs('queued', 'queued', 'queued', 'queued'), MAC_JOBS)).toBe(
            true,
        );
        expect(waitsForMac(run({}), [job({}), named(one, 'queued'), noApps], MAC_JOBS)).toBe(true);
        expect(
            waitsForMac(run({}), macs('success', 'queued', 'success', 'success'), MAC_JOBS),
        ).toBe(true);
        expect(
            waitsForMac(run({}), macs('queued', 'in_progress', 'queued', 'queued'), MAC_JOBS),
        ).toBe(false);
        expect(
            waitsForMac(run({}), macs('success', 'success', 'success', 'success'), MAC_JOBS),
        ).toBe(false);
        const ended = run({ status: 'completed' });
        expect(waitsForMac(ended, macs('queued', 'queued', 'queued', 'queued'), MAC_JOBS)).toBe(
            false,
        );
    });

    // Stopped, it would report no failure, and nothing would do the job the newer run leaves out.
    test('nor with a failure to report, or a job the newer run leaves out', () => {
        const failed = macs('failure', 'queued', 'success', 'success');
        expect(waitsForMac(run({}), failed, MAC_JOBS)).toBe(false);
        expect(waitsForMac(run({}), macs('queued', 'queued', 'queued', 'queued'), apps)).toBe(
            false,
        );
        expect(waitsForMac(run({}), macs('success', 'success', 'queued', 'queued'), apps)).toBe(
            true,
        );
    });

    test('and before its Mac jobs are there at all, but not when it needs none', () => {
        expect(waitsForMac(run({}), [job({ status: 'in_progress' })], apps)).toBe(true);
        expect(waitsForMac(run({}), [job({}), noKit, noApps], MAC_JOBS)).toBe(false);
    });

    // Taken for undecided, a push that changed a guide had the next one test on four Macs what an
    // older run was already testing.
    test('a push that left the kit out hides no older run that is at it', () => {
        const guide = { sha: 'c', stopped: false, jobs: [job({}), noKit, noApps] };
        const atIt = { sha: 'b', stopped: false, jobs: kit.map((name) => named(name, 'queued')) };
        const passed = {
            sha: 'a',
            stopped: false,
            jobs: kit.map((name) => named(name, 'success')),
        };
        expect(lastTested([guide, atIt, passed], ...kit)).toEqual({ tested: 'a', waiting: 'b' });
        expect(lastTested([guide, passed], ...kit).tested).toBe('a');
    });

    // What people install is compiled from nothing: a kept build is for kit.yml's tests alone.
    test('no other workflow or action reads a kept build of the kit', async () => {
        const named: string[] = [];
        for await (const path of new Bun.Glob('{workflows,actions}/**/*.yml').scan(
            new URL('../.github', import.meta.url).pathname,
        )) {
            const text = await Bun.file(new URL(`../.github/${path}`, import.meta.url)).text();
            if (/kit-build-|HushOSKit\/\.build/.test(text)) named.push(path);
        }
        expect(named).toEqual(['workflows/kit.yml']);
    });

    // A Mac the question leaves out could fail on main, and the next push would not test it again.
    test('main asks after each of them, by the names kit.yml gives them', async () => {
        const text = await Bun.file(
            new URL('../.github/workflows/kit.yml', import.meta.url),
        ).text();
        const { jobs } = Bun.YAML.parse(text) as {
            jobs: {
                changes: { steps: { id?: string; run?: string }[] };
                kit: { name: string; strategy: { matrix: { mac: number[] } } };
                apps: { name: string; strategy: { matrix: { include: { app: string }[] } } };
            };
        };
        const names = {
            kit: jobs.kit.strategy.matrix.mac.map((its) =>
                jobs.kit.name.replace('${{ matrix.mac }}', String(its)),
            ),
            apps: jobs.apps.strategy.matrix.include.map(({ app }) =>
                jobs.apps.name.replace('${{ matrix.app }}', app),
            ),
        };
        expect([...names.kit, ...names.apps]).toEqual(MAC_JOBS);
        const steps = jobs.changes.steps;
        const quoted = (line = '') =>
            [...line.matchAll(/'([^']+ on macOS[^']*)'/g)].map((it) => it[1]!);
        const asked = (id: string) => quoted(steps.find((step) => step.id === id)?.run);
        expect(asked('kit')).toEqual(names.kit);
        expect(asked('apps')).toEqual(names.apps);
        expect(quoted(steps.find(({ run }) => run?.includes('kit-newest'))?.run)).toEqual(MAC_JOBS);
    });
});
