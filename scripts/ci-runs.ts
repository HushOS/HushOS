#!/usr/bin/env bun
/*
 * What the workflows decide about each other's runs. The rules are the exported functions, tried
 * against GitHub's own answers in ci-runs.test.ts; the rest reads those answers and acts.
 *
 *   bun scripts/ci-runs.ts macs        after a run with Mac jobs (again.yml): asks again for a Mac
 *   bun scripts/ci-runs.ts full-ci     after the `full-ci` label (again.yml): starts CI again if its
 *                                      run didn't see the label
 *   bun scripts/ci-runs.ts supersede   on a push to main (ci.yml): stops older runs that this one
 *                                      makes unnecessary
 *   bun scripts/ci-runs.ts tested <workflow> <job...>
 *                                      on a push to main (ci.yml, kit.yml): names the last commit
 *                                      that job tested, and one it is still to test
 *   bun scripts/ci-runs.ts kit-newest <job...>
 *                                      then, for the Mac jobs this run will do: stops the older runs
 *                                      that still wait for a Mac for no other
 */
import { appendFileSync } from 'node:fs';

export type Run = {
    id: number;
    name: string;
    event: string;
    status: string;
    conclusion: string | null;
    run_attempt: number;
    workflow_id: number;
    head_sha: string;
    head_branch: string;
    head_repository: { full_name: string } | null;
    /* Empty for a fork's. */
    pull_requests?: { number: number }[];
    created_at: string;
    html_url: string;
};

export type Job = {
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    started_at: string | null;
    runner_name: string | null;
    steps?: { name: string }[];
};

const at = (time: string) => new Date(time).getTime();

/* How often one run asks for a Mac. GitHub gives up on a job after a quarter of an hour, so twelve
   hours in all, and starts a run again fifty times at most. The next attempt, started here, skips
   the Mac jobs (the same number is in kit.yml and webkit.yml), which leaves the run neither failed
   nor cancelled. */
export const MAC_TRIES = 48;

/* GitHub gave up looking for a machine. A job stopped by a person or by a newer push has no runner
   and no steps either, but another annotation or none. */
export const neverStarted = (job: Job, annotations: string[]) =>
    job.conclusion === 'cancelled' &&
    !job.runner_name &&
    (job.steps ?? []).length === 0 &&
    annotations.some((message) => message.includes('was not acquired by Runner'));

/* `again` and `stop` only when every job that didn't pass never started: a job that began has
   said something about the code, and starting the run again would start that job again too. */
export function afterMacs(
    jobs: { job: Job; annotations: string[] }[],
    attempt: number,
): 'leave' | 'again' | 'stop' {
    const unfinished = jobs.filter(
        ({ job }) => !['success', 'skipped', 'neutral'].includes(job.conclusion ?? ''),
    );
    if (unfinished.length === 0) return 'leave';
    if (!unfinished.every(({ job, annotations }) => neverStarted(job, annotations))) return 'leave';
    return attempt < MAC_TRIES ? 'again' : 'stop';
}

/* The step in which CI's first job reads the labels (ci.yml), no sooner than 20 seconds after the
   pull request was opened. Fifteen here, for clocks that differ. */
export const LABELS_STEP = 'Labels as they are now';
export const LABELS_READ_AFTER = 15_000;

/* Whether a CI run read the pull request's labels, or will, after the label was there. */
export function seesLabel(run: Run, jobs: Job[], opened: string, labelled: string) {
    if (run.conclusion === 'cancelled') return false;
    const first = jobs.find(({ name }) => name === 'Changed paths');
    if (!first) return run.status !== 'completed';
    if (!['in_progress', 'completed'].includes(first.status) || !first.started_at) return true;
    return Math.max(at(first.started_at), at(opened) + LABELS_READ_AFTER) > at(labelled);
}

export type Landing = {
    run: Run;
    jobs: Job[];
    /* Its commit is behind the new one, which therefore has everything it has. */
    contained: boolean;
    /* The release's own commit: release.yml takes the version's images from this run. */
    release: boolean;
};

/* The runs a newer push to main makes unnecessary: those still testing, but for the oldest, which
   goes on to deploy however fast the merges come. One that has begun to move `latest`, or has
   moved it, is left alone. The job that asks holds the `latest` group, so none begins meanwhile. */
export function superseded(older: Landing[]) {
    const testing = older
        .filter(
            ({ jobs }) =>
                !jobs.some(
                    ({ name, status, conclusion }) =>
                        name === 'Move latest to this commit' &&
                        (status === 'in_progress' ||
                            (status === 'completed' && conclusion !== 'skipped')),
                ),
        )
        .sort((a, b) => a.run.id - b.run.id);
    return testing
        .slice(1)
        .filter(({ contained, release }) => contained && !release)
        .map(({ run }) => run);
}

/* Whether the run left out the whole matrix this job (`suite`) is one of: GitHub then lists a single
   skipped job, its name as the workflow spells it, `Android (${{ matrix.part }})`. */
export const leftOut = (jobs: Job[], suite: string) =>
    jobs.some(({ name, conclusion }) => {
        const [matrix, rest] = name.split('${{');
        return conclusion === 'skipped' && rest !== undefined && suite.startsWith(matrix!);
    });

export type Tried = { sha: string; jobs: Job[]; stopped: boolean };

/* What a suite has seen of main before this push, newest run first. `tested`: the last commit it
   passed on. A run that skipped, failed or stopped it leaves its changes still to test. `waiting`:
   a newer commit whose suite is running, or waits for a machine; none while a run is still finding
   out whether it needs the suite, since it may take that one's place. A suite can be several jobs. */
export function lastTested(before: Tried[], ...suite: string[]) {
    let waiting: string | undefined;
    let undecided = false;
    for (const { sha, jobs, stopped } of before) {
        const parts = jobs.filter(({ name }) => suite.includes(name));
        const ended = (conclusion: string) => (part: Job) => part.conclusion === conclusion;
        if (parts.length === suite.length && parts.every(ended('success'))) {
            return { tested: sha, waiting: undecided ? undefined : waiting };
        }
        if (stopped) continue;
        if (parts.some(ended('failure')) || parts.some(ended('skipped'))) continue;
        if (suite.some((name) => leftOut(jobs, name))) continue;
        if (parts.length < suite.length) undecided = true;
        else waiting ??= sha;
    }
    return { tested: undefined, waiting: undecided ? undefined : waiting };
}

/* kit.yml's jobs on a Mac. */
export const MAC_JOBS = [
    'HushOSKit on macOS (1)',
    'HushOSKit on macOS (2)',
    'Apps on macOS (iPhone)',
    'Apps on macOS (Mac)',
];

/* Whether a run still waits for a Mac, and for none of its Mac jobs but those named (`taken`, what a
   newer run will do). Not one with a Mac at work, or with a failure to report. One that hasn't made
   its Mac jobs yet waits too: the newer run has counted its changes (`lastTested`, `undecided`). */
export function waitsForMac(run: Run, jobs: Job[], taken: string[]) {
    if (run.status === 'completed') return false;
    const macs = jobs.filter(({ name }) => MAC_JOBS.includes(name));
    if (macs.length === 0) return !MAC_JOBS.some((name) => leftOut(jobs, name));
    const waiting = macs.filter(({ status }) => !['in_progress', 'completed'].includes(status));
    const settled = macs.every(
        (job) => waiting.includes(job) || ['success', 'skipped'].includes(job.conclusion ?? ''),
    );
    return settled && waiting.length > 0 && waiting.every(({ name }) => taken.includes(name));
}

/* From here on: reading GitHub, and acting. */

const repository = process.env.GITHUB_REPOSITORY ?? '';

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
        const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
            method,
            headers: {
                accept: 'application/vnd.github+json',
                authorization: `Bearer ${process.env.GH_TOKEN}`,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        if (response.ok) return (text ? JSON.parse(text) : undefined) as T;
        if (response.status < 500 || attempt === 4) {
            throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
        }
        await Bun.sleep(attempt * 2000);
    }
}

const jobsOf = async (run: Run) =>
    (await api<{ jobs: Job[] }>(`actions/runs/${run.id}/jobs?per_page=100`)).jobs;

const runById = (id: number | string) => api<Run>(`actions/runs/${id}`);

const runsOf = async (workflow: number | string, query: string) =>
    (
        await api<{ workflow_runs: Run[] }>(
            `actions/workflows/${workflow}/runs?per_page=100&${query}`,
        )
    ).workflow_runs;

const pushes = (workflow: number | string) => runsOf(workflow, 'event=push&branch=main');

/* The newest run of a pull request's branch that tested anything (another label's is skipped). */
const newestOf = async ({ workflow_id, head_branch, head_repository }: Run) =>
    (
        await runsOf(workflow_id, `event=pull_request&branch=${encodeURIComponent(head_branch)}`)
    ).find(
        (run) =>
            run.conclusion !== 'skipped' &&
            run.head_repository?.full_name === head_repository?.full_name,
    );

async function settled(id: number, seconds: number) {
    for (let waited = 0; ; waited += 5) {
        const run = await runById(id);
        if (run.status === 'completed' || waited >= seconds) return run;
        await Bun.sleep(5000);
    }
}

/* A run that has just ended refuses (409), which is as good. */
async function stop(id: number) {
    await api(`actions/runs/${id}/cancel`, 'POST').catch((error: Error) => {
        if (!error.message.includes(': 409 ')) throw error;
    });
}

/* Starts a run again, in a concurrency group of its own (`concurrency` in ci.yml, kit.yml and
   webkit.yml), so it stops no newer push's run. */
const restart = (run: Run, which: 'rerun' | 'rerun-failed-jobs') =>
    api(`actions/runs/${run.id}/${which}`, 'POST');

/* A pull request's run is worth a Mac while it is open and no draft and this is its latest commit, a push's
   until later pushes ask for one for the same jobs, and a nightly or manual run always. */
async function stillWanted(run: Run) {
    if (run.event === 'push') {
        const later = (await pushes(run.workflow_id)).filter(
            ({ id, conclusion }) => id > run.id && conclusion !== 'cancelled',
        );
        const asked = (await Promise.all(later.map(jobsOf)))
            .flat()
            .filter(({ conclusion }) => conclusion !== 'skipped')
            .map(({ name }) => name);
        const left = (await jobsOf(run)).filter(
            ({ name, conclusion }) =>
                MAC_JOBS.includes(name) && !['success', 'skipped'].includes(conclusion ?? ''),
        );
        return left.length === 0 || !left.every(({ name }) => asked.includes(name));
    }
    if (run.event !== 'pull_request') return true;
    if ((await newestOf(run))?.id !== run.id) return false;
    const owner = run.head_repository?.full_name.split('/')[0];
    const open = await api<{ draft: boolean; head: { sha: string } }[]>(
        `pulls?state=open&head=${owner}:${encodeURIComponent(run.head_branch)}`,
    );
    return open.some(({ draft, head }) => !draft && head.sha === run.head_sha);
}

async function macs() {
    const run = await runById(process.env.RUN_ID ?? '');
    const jobs = await Promise.all(
        (await jobsOf(run)).map(async (job) => ({
            job,
            annotations:
                job.conclusion === 'cancelled'
                    ? (await api<{ message: string }[]>(`check-runs/${job.id}/annotations`)).map(
                          ({ message }) => message,
                      )
                    : [],
        })),
    );
    const next = afterMacs(jobs, run.run_attempt);
    const which = `${run.name} ${run.html_url}, attempt ${run.run_attempt}`;
    if (next === 'leave') {
        console.log(`${which}: not (only) for want of a Mac. Left alone.`);
        return;
    }
    if (!(await stillWanted(run))) {
        console.log(
            `${which}: a newer run has its place, or the pull request closed or is a draft.`,
        );
        // On main, not left as failed: started and stopped again, it ends as cancelled.
        if (run.event === 'push') {
            await api(`actions/runs/${run.id}/rerun-failed-jobs`, 'POST');
            await stop(run.id);
        }
        return;
    }
    if (next === 'stop') {
        const waiting = jobs
            .filter(({ job, annotations }) => neverStarted(job, annotations))
            .map(({ job }) => job.name)
            .join(', ');
        await api('check-runs', 'POST', {
            name: `${run.name} not run`,
            head_sha: run.head_sha,
            status: 'completed',
            conclusion: 'neutral',
            details_url: run.html_url,
            output: {
                title: 'No Mac was free',
                summary: `GitHub had no Mac for ${waiting} in ${run.run_attempt} tries, so nothing is known about this commit there. To try again: "Re-run all jobs" in ${run.html_url}.`,
            },
        });
        console.log(`::warning title=${run.name} not run::No Mac was free. ${which}`);
    }
    await restart(run, 'rerun-failed-jobs');
    console.log(`${which}: started again${next === 'stop' ? ', without the Mac jobs' : ''}.`);
}

type Pull = {
    number: number;
    created_at: string;
    head: { sha: string; ref: string; repo: { full_name: string } | null };
    labels: { name: string }[];
};

async function labelledAt(pull: Pull) {
    let last: string | undefined;
    for (let page = 1; ; page += 1) {
        const events = await api<{ event: string; created_at: string; label?: { name: string } }[]>(
            `issues/${pull.number}/events?per_page=100&page=${page}`,
        );
        for (const { event, label, created_at } of events) {
            if (event === 'labeled' && label?.name === 'full-ci') last = created_at;
        }
        if (events.length < 100) return last;
    }
}

async function startFullCi(pull: Pull) {
    // By branch and repository too: two pull requests can have the same commit at their heads.
    const query = `event=pull_request&head_sha=${pull.head.sha}&branch=${encodeURIComponent(pull.head.ref)}`;
    let run: Run | undefined;
    for (let waited = 0; !run && waited <= 60; waited += 10) {
        if (waited > 0) await Bun.sleep(10_000);
        run = (await runsOf('ci.yml', query)).find(
            ({ head_repository, pull_requests = [] }) =>
                head_repository?.full_name === pull.head.repo?.full_name &&
                (pull_requests.length === 0 ||
                    pull_requests.some(({ number }) => number === pull.number)),
        );
    }
    if (!run) throw new Error(`CI has no run for ${pull.head.sha}`);
    const labelled = (await labelledAt(pull)) ?? new Date().toISOString();
    const jobs = await jobsOf(run);
    if (seesLabel(run, jobs, pull.created_at, labelled)) {
        console.log(`${run.html_url} sees the label itself.`);
        return;
    }
    // A run from before CI read the labels itself would read the old ones again.
    const [first] = jobs.filter(({ name }) => name === 'Changed paths');
    if (first?.steps?.length && !first.steps.some(({ name }) => name === LABELS_STEP)) {
        throw new Error(`${run.html_url} can't read the label`);
    }
    if (run.status !== 'completed') {
        await stop(run.id);
        // `CI ok` runs even in a stopped run, and may wait for a machine first.
        if ((await settled(run.id, 30)).status !== 'completed') {
            await api(`actions/runs/${run.id}/force-cancel`, 'POST').catch(() => {});
            await settled(run.id, 330);
        }
    }
    await restart(run, 'rerun');
    console.log(`${run.html_url} started before the label: started again, with every suite.`);
}

async function fullCi() {
    const { head_sha, head_branch, head_repository } = await runById(process.env.RUN_ID ?? '');
    const owner = head_repository?.full_name.split('/')[0];
    const open = await api<Pull[]>(
        `pulls?state=open&head=${owner}:${encodeURIComponent(head_branch)}`,
    );
    for (const pull of open) {
        // A later push's run reads the label itself.
        if (pull.head.sha !== head_sha) continue;
        if (!pull.labels.some(({ name }) => name === 'full-ci')) continue;
        try {
            await startFullCi(pull);
        } catch (error) {
            // The pass from before the label must not stand for suites that never ran.
            await api('check-runs', 'POST', {
                name: 'CI ok',
                head_sha,
                status: 'completed',
                conclusion: 'action_required',
                output: {
                    title: 'Labelled full-ci, but not every suite has run',
                    summary:
                        'The CI run from before the label could not be started again (GitHub allows it for 30 days, and it must be one that reads the labels). Push a commit, or update the branch.',
                },
            });
            console.log(`::warning title=CI not started again::#${pull.number}: ${String(error)}`);
        }
    }
}

/* Each item with its answer, in the items' order, ten asked at a time: one after the other, sixty
   runs took two minutes. An error counts when its turn comes, so none from an item past the one the
   caller stops at. */
export async function* inTurn<Item, Answer>(items: Item[], ask: (item: Item) => Promise<Answer>) {
    for (let from = 0; from < items.length; from += 10) {
        const asked = items.slice(from, from + 10).map((item) => [item, ask(item)] as const);
        for (const [, answer] of asked) answer.catch(() => {});
        for (const [item, answer] of asked) yield [item, await answer] as const;
    }
}

/* The pushes to main before this run's, newest first, as this workflow ran them. */
async function earlier(workflow: string) {
    const own = Number(process.env.GITHUB_RUN_ID);
    return (await pushes(workflow)).filter(({ id }) => id < own);
}

async function tested() {
    const [workflow = '', ...suite] = process.argv.slice(3);
    const { GITHUB_SHA, GITHUB_OUTPUT } = process.env;
    const before: Tried[] = [];
    // As far back as needed: the suite's last run is usually a few pushes away.
    for await (const [run, jobs] of inTurn((await earlier(workflow)).slice(0, 60), jobsOf)) {
        // Past the last try, a run ended without its Mac jobs.
        const stopped = run.conclusion === 'cancelled' || run.run_attempt > MAC_TRIES;
        before.push({ sha: run.head_sha, jobs, stopped });
        if (lastTested(before, ...suite).tested) break;
    }
    const found = lastTested(before, ...suite);
    console.log(`${suite.join(' and ')}, before ${GITHUB_SHA}: ${JSON.stringify(found)}`);
    for (const [name, sha] of Object.entries(found)) {
        if (GITHUB_OUTPUT && sha) appendFileSync(GITHUB_OUTPUT, `${name}=${sha}\n`);
    }
}

const contained = async (run: Run) =>
    (await api<{ status: string }>(`compare/${run.head_sha}...${process.env.GITHUB_SHA}`))
        .status === 'ahead';

async function supersede() {
    const unfinished = (await earlier('ci.yml')).filter(({ status }) => status !== 'completed');
    const older = await Promise.all(
        unfinished.map(async (run): Promise<Landing> => {
            const [jobs, behind, commit] = await Promise.all([
                jobsOf(run),
                contained(run),
                api<{ files?: { filename: string }[] }>(`commits/${run.head_sha}`),
            ]);
            const release =
                commit.files?.some(
                    ({ filename }) => filename === '.release-please-manifest.json',
                ) ?? true;
            return { run, jobs, contained: behind, release };
        }),
    );
    for (const run of superseded(older)) {
        await stop(run.id);
        console.log(`Stopped ${run.html_url} (${run.head_sha}): a newer run has its changes.`);
    }
}

async function kitNewest() {
    const taken = process.argv.slice(3);
    for (const run of await earlier('kit.yml')) {
        if (run.status === 'completed' || !(await contained(run))) continue;
        // Read last: a Mac may come at any moment.
        if (!waitsForMac(run, await jobsOf(run), taken)) continue;
        await stop(run.id);
        console.log(`Stopped ${run.html_url} (${run.head_sha}): this run asks for the Mac now.`);
    }
}

if (import.meta.main) {
    const commands: Record<string, () => Promise<void>> = {
        macs,
        'full-ci': fullCi,
        supersede,
        tested,
        'kit-newest': kitNewest,
    };
    const command = commands[process.argv[2] ?? ''];
    if (!command) {
        console.error('Usage: bun scripts/ci-runs.ts <macs|full-ci|supersede|tested|kit-newest>');
        process.exit(1);
    }
    await command();
}
