#!/usr/bin/env bun
/*
 * What the workflows decide about each other's runs. The rules are the exported functions, tried
 * against GitHub's own answers in ci-runs.test.ts; the rest reads those answers and acts.
 *
 *   bun scripts/ci-runs.ts macs        after a run with Mac jobs (macs.yml): asks again for a Mac
 *   bun scripts/ci-runs.ts full-ci     after the `full-ci` label (full-ci.yml): restarts CI if its
 *                                      run didn't see the label
 *   bun scripts/ci-runs.ts supersede   on a push to main (ci.yml): stops the older runs this one
 *                                      covers, and names the commit to compare with
 *   bun scripts/ci-runs.ts kit-base    on a push to main (kit.yml): names the commit to compare with
 *   bun scripts/ci-runs.ts kit-newest  then, if HushOSKit is to run: stops the older runs that still
 *                                      wait for a Mac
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
    steps?: unknown[];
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

/* CI's first job reads the labels no sooner than 20 seconds after the pull request was opened
   (ci.yml, "Labels as they are now"). Fifteen here, for clocks that differ. */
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

/* Moving `latest` on to a commit is where its deploy begins. */
const deployBegun = ({ jobs }: Landing) =>
    jobs.some(
        ({ name, conclusion }) =>
            ['Move latest to this commit', 'Deploy production'].includes(name) &&
            conclusion !== 'skipped',
    );

/* How long main may go on without a deploy because newer pushes keep replacing older ones. */
export const DEPLOY_WITHIN = 60 * 60_000;

/* The runs a newer push makes unnecessary. `waitingSince` is when the first commit landed that no
   finished run has covered: past an hour, the oldest run is left to finish. */
export function superseded(older: Landing[], waitingSince: string | undefined, now: number) {
    const spare = older
        .filter((landing) => landing.contained && !landing.release && !deployBegun(landing))
        .map(({ run }) => run)
        .sort((a, b) => a.id - b.id);
    const overdue = waitingSince !== undefined && now - at(waitingSince) > DEPLOY_WITHIN;
    return overdue && !older.some(deployBegun) ? spare.slice(1) : spare;
}

/* The newest commit before this one that had a run of its own, not stopped: everything since is
   this run's to test. A commit that landed below another in one push had none. Undefined when
   there is none in reach. */
export const lastCovered = (before: string[], ran: Set<string>, stopped: Set<string>) =>
    before.find((sha) => ran.has(sha) && !stopped.has(sha));

const KIT = 'HushOSKit on macOS';

/* Whether a run is one that has HushOSKit's tests to do, and no Mac for them yet. */
export const waitsForMac = (run: Run, jobs: Job[]) =>
    run.status !== 'completed' &&
    jobs.every(
        ({ name, status }) => name !== KIT || !['in_progress', 'completed'].includes(status),
    );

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

/* Starts a run again. One pull request's runs share a concurrency group, in which the last to come
   stops the others: had a push landed since the caller looked, this would stop the push's run. So
   look again, and give the group back. */
async function restart(run: Run, which: 'rerun' | 'rerun-failed-jobs') {
    await api(`actions/runs/${run.id}/${which}`, 'POST');
    if (run.event !== 'pull_request') return;
    await Bun.sleep(10_000);
    const newest = await newestOf(run);
    if (!newest || newest.id <= run.id) return;
    console.log(`${newest.head_sha} was pushed meanwhile: its run ${newest.id} goes first.`);
    await stop(run.id);
    if ((await settled(newest.id, 120)).conclusion === 'cancelled') {
        await api(`actions/runs/${newest.id}/rerun`, 'POST');
    }
}

/* A pull request's run is worth a Mac while it is open and this is its latest commit, a push's
   until a later push asks for one, and a nightly or manual run always. */
async function stillWanted(run: Run) {
    if (run.event === 'push') {
        const later = (await pushes(run.workflow_id)).filter(
            ({ id, conclusion }) => id > run.id && conclusion !== 'cancelled',
        );
        const jobs = await Promise.all(later.map(jobsOf));
        return !jobs
            .flat()
            .some(({ name, conclusion }) => name === KIT && conclusion !== 'skipped');
    }
    if (run.event !== 'pull_request') return true;
    if ((await newestOf(run))?.id !== run.id) return false;
    const owner = run.head_repository?.full_name.split('/')[0];
    const open = await api<{ head: { sha: string } }[]>(
        `pulls?state=open&head=${owner}:${encodeURIComponent(run.head_branch)}`,
    );
    return open.some(({ head }) => head.sha === run.head_sha);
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
        console.log(`${which}: a newer run has its place, or the pull request closed.`);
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

async function fullCi() {
    type Pull = {
        state: string;
        created_at: string;
        head: { sha: string };
        labels: { name: string }[];
    };
    const labelled = (await runById(process.env.GITHUB_RUN_ID ?? '')).created_at;
    const pull = await api<Pull>(`pulls/${process.env.PR}`);
    if (pull.state !== 'open' || !pull.labels.some(({ name }) => name === 'full-ci')) {
        console.log('Closed, or the label is gone again. Nothing to do.');
        return;
    }
    const [run] = await runsOf('ci.yml', `event=pull_request&head_sha=${pull.head.sha}`);
    if (!run) {
        console.log(`No CI run for ${pull.head.sha} yet: it reads the label when it starts.`);
        return;
    }
    if (seesLabel(run, await jobsOf(run), pull.created_at, labelled)) {
        console.log(`${run.html_url} sees the label itself.`);
        return;
    }
    if (run.status !== 'completed') {
        await stop(run.id);
        // `CI ok` runs even in a stopped run, and may wait for a machine first.
        if ((await settled(run.id, 30)).status !== 'completed') {
            await api(`actions/runs/${run.id}/force-cancel`, 'POST').catch(() => {});
            await settled(run.id, 120);
        }
    }
    await restart(run, 'rerun');
    console.log(`${run.html_url} started before the label: started again, with every suite.`);
}

/* The pushes to main before this run's, newest first, as this workflow ran them. */
async function earlier(workflow: string) {
    const own = Number(process.env.GITHUB_RUN_ID);
    return (await pushes(workflow)).filter(({ id }) => id < own);
}

async function nameBase(before: Run[], stopped: Set<string>) {
    const { GITHUB_SHA, GITHUB_OUTPUT } = process.env;
    for (const { conclusion, run_attempt, head_sha } of before) {
        // Past the last try, the run ended without its Mac jobs.
        if (conclusion === 'cancelled' || run_attempt > MAC_TRIES) stopped.add(head_sha);
    }
    const commits = await api<{ sha: string }[]>(`commits?sha=${GITHUB_SHA}&per_page=50`);
    const base = lastCovered(
        commits.slice(1).map(({ sha }) => sha),
        new Set(before.map(({ head_sha }) => head_sha)),
        stopped,
    );
    console.log(`Last commit whose run wasn't stopped: ${base ?? 'not found'}`);
    if (GITHUB_OUTPUT && base) appendFileSync(GITHUB_OUTPUT, `base=${base}\n`);
}

const contained = async (run: Run) =>
    (await api<{ status: string }>(`compare/${run.head_sha}...${process.env.GITHUB_SHA}`))
        .status === 'ahead';

async function supersede() {
    const before = await earlier('ci.yml');
    const covered = before.find(({ conclusion }) => conclusion === 'success');
    const waitingSince = before.filter(({ id }) => id > (covered?.id ?? 0)).at(-1)?.created_at;
    const older = await Promise.all(
        before
            .filter(({ status }) => status !== 'completed')
            .map(async (run): Promise<Landing> => {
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
    const stopped = new Set<string>();
    for (const run of superseded(older, waitingSince, Date.now())) {
        await stop(run.id);
        stopped.add(run.head_sha);
        console.log(`Stopped ${run.html_url} (${run.head_sha}): this run has its changes.`);
    }
    await nameBase(before, stopped);
}

const kitBase = async () => nameBase(await earlier('kit.yml'), new Set());

async function kitNewest() {
    for (const run of await earlier('kit.yml')) {
        if (run.status === 'completed' || !waitsForMac(run, await jobsOf(run))) continue;
        if (!(await contained(run))) continue;
        await stop(run.id);
        console.log(`Stopped ${run.html_url} (${run.head_sha}): this run asks for the Mac now.`);
    }
}

if (import.meta.main) {
    const commands: Record<string, () => Promise<void>> = {
        macs,
        'full-ci': fullCi,
        supersede,
        'kit-base': kitBase,
        'kit-newest': kitNewest,
    };
    const command = commands[process.argv[2] ?? ''];
    if (!command) {
        console.error('Usage: bun scripts/ci-runs.ts <macs|full-ci|supersede|kit-base|kit-newest>');
        process.exit(1);
    }
    await command();
}
