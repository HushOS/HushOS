#!/usr/bin/env bun
/*
 * The checks a change needs before a push, in the order they fail fastest. It stops at the first
 * failure and prints the end of that step's log.
 *
 *   bun run verify                  everything this branch and the working tree can have broken
 *   bun run verify --list           what it would run, and why, without running it
 *   bun run verify --all            every suite, whatever changed
 *   bun run verify --specs tar,csp  these browser specs as well
 *   bun run verify --base <ref>     compare with this instead of origin/main
 *   bun run verify --workers 2      this many browser specs at once, not playwright.config.ts's
 *
 * Lint, format and typecheck always run. The rest depends on the files changed:
 * - unit tests: those that import a changed source file, and the few that read the source itself.
 *   After a change imports don't show (a migration, a fixture, test setup), `bun run test`;
 * - the build, the generated files and the Rust core, when something in them changed;
 * - the browser specs e2e/areas.ts names for the files, against the production build on a database
 *   and a bucket of its own (verify-server.ts).
 * It is a choice of what most likely breaks, to be quick. CI runs every suite on main before a
 * deploy, WebKit's aside.
 *
 * One run at a time in a checkout: a second would replace the build the first is testing.
 */
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Subprocess } from 'bun';
import { areaProblems, ON_DEMAND, SPECS, specsFor } from '../e2e/areas';
import { startServer, stopServer } from './verify-server';

const ROOT = join(import.meta.dir, '..');
const RUNS = join(ROOT, 'scratchpad', 'verify-command');
const LOGS = join(RUNS, String(process.pid));
/* How many runs' logs and traces to keep. */
const KEPT = 10;
const { values: options } = parseArgs({
    options: {
        all: { type: 'boolean', default: false },
        base: { type: 'string', default: 'origin/main' },
        list: { type: 'boolean', default: false },
        specs: { type: 'string', default: '' },
        workers: { type: 'string' },
    },
});

function fail(message: string): never {
    console.error(message);
    process.exit(1);
}

function git(...args: string[]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: ROOT });
    if (!result.success) fail(`git ${args.join(' ')} failed:\n${result.stderr.toString().trim()}`);
    return result.stdout.toString();
}

if (options.workers !== undefined && !/^[1-9]\d*$/.test(options.workers))
    fail(`--workers takes a number from 1 up, not "${options.workers}".`);

/* What differs from where this branch left the base: commits, the working tree and new files. */
const from = git('merge-base', options.base, 'HEAD').trim();
function changedFiles() {
    // Both sides of a rename, as the file's old home may have an area too.
    const tracked = git('diff', '--name-only', '--no-renames', '-z', from);
    const untracked = git('ls-files', '--others', '--exclude-standard', '-z');
    return [...new Set((tracked + untracked).split('\0').filter(Boolean))].sort();
}

/*
 * Unit tests that read the source tree rather than import it, so no import leads to them. Each is
 * over in a few seconds.
 */
const SOURCE_READERS = [
    'apps/web/src/components/site/screenshot.test.ts',
    'apps/web/src/content/roadmap.test.ts',
    'apps/web/src/lib/account/device-data.test.ts',
    'apps/web/src/lib/api/auth-responses.test.ts',
    'apps/web/src/lib/groups/join-only.test.ts',
    'apps/web/src/lib/groups/parsed-brands.test.ts',
    'apps/web/src/lib/platform/states.test.ts',
    'apps/web/src/lib/server-imports.test.ts',
    'apps/web/src/lib/viewers/markdown/mermaid-bundle.test.ts',
];

/* Files no unit test reads, SOURCE_READERS aside. */
const NO_UNIT_TEST = [
    /^(docs|scripts|apps\/ios|apps\/android|apps\/macos|\.[^/]+)\//,
    /^crates\/(?![^/]+\/fixtures\/|.+\.txt$)/,
    /^e2e\/(?!fixtures\/.+\/)/,
    /\.md$/,
    /(^|\/)(Dockerfile|docker-entrypoint\.sh|compose[^/]*\.yaml|components\.json|\.[^/]+)$/,
    /^(Cargo\.(toml|lock)|LICENSE|(oxfmt|playwright)\.config\.ts|release-please-config\.json|rust[^/]*)$/,
];
/* Source, which Vitest follows by import. Not test setup, which it loads around the tests. */
const IMPORTED =
    /^(apps\/web\/(src|server|scripts)|packages\/[^/]+\/(src|scripts|test))\/.*\.(tsx?|css|mdx)$/;
const TEST_SETUP = /\/test\/([a-z]+-)?setup(-[a-z]+)?\.ts$/;

/* The tracked and new files among `paths` with any of `texts` in them. */
function filesWith(texts: string[], ...paths: string[]) {
    const patterns = texts.flatMap((text) => ['-e', text]);
    const found = Bun.spawnSync(
        ['git', 'grep', '--untracked', '-lF', ...patterns, '--', ...paths],
        {
            cwd: ROOT,
        },
    );
    // 1 is git grep's answer for no match.
    if (found.exitCode !== 0 && found.exitCode !== 1) fail(found.stderr.toString());
    return found.stdout.toString().split('\n').filter(Boolean);
}

/* The browser suite's fixtures are read as sets, so by their folder; anything else by its path. */
const fixtureFolder = (file: string) => /^(e2e\/fixtures\/[^/]+)\//.exec(file)?.[1];

/*
 * The unit tests that name a fixture, or import a testkit that does: the crates' and packages' by
 * the file's own name. Undefined for a file that is no fixture.
 */
function testsNaming(file: string) {
    const name =
        fixtureFolder(file) ??
        /^(?:crates\/.+|packages\/.+\/__fixtures__)\/([^/]+)$/.exec(file)?.[1];
    if (!name) return undefined;
    const kits = filesWith([name], '*testkit.ts', 'packages/*/test/*.ts', 'apps/web/src/test/*.ts');
    const modules = kits.map((kit) => `/${kit.slice(kit.lastIndexOf('/') + 1, -'.ts'.length)}'`);
    return filesWith([name, ...modules], '*.test.ts', '*.test.tsx');
}

/* Whether the Rust tests read any of the files, which are other languages' too. */
const rustReads = (files: string[]) =>
    files.length > 0 &&
    filesWith(
        files.map((file) => fixtureFolder(file) ?? file),
        'crates/*.rs',
    ).length > 0;

/* The lists above and the browser specs' table against the repository, so they can't fall behind it unseen. */
function checkLists() {
    const deleted = new Set(git('ls-files', '--deleted').split('\n'));
    const files = git('ls-files', '--cached', '--others', '--exclude-standard')
        .split('\n')
        .filter((file) => !deleted.has(file));
    const problems = [
        ...areaProblems(files),
        ...SOURCE_READERS.filter((path) => !files.includes(path)).map(
            (path) => `There is no ${path} any more (SOURCE_READERS in scripts/verify.ts).`,
        ),
    ];
    if (problems.length > 0) fail(`Bring these up to date first:\n  ${problems.join('\n  ')}`);
}

type Step = { name: string; why?: string; run: () => Promise<string | void> };

/* What is running now, for an interrupt to end. */
let running: Subprocess | undefined;

class StepFailed extends Error {}

/* One command, its output to a log of its own; a failure carries the log's end. */
async function command(
    log: string,
    args: string[],
    { env = {}, cwd = ROOT }: { env?: Record<string, string>; cwd?: string } = {},
) {
    const path = join(LOGS, `${log}.log`);
    const out = openSync(path, 'a');
    running = Bun.spawn(args, {
        cwd,
        env: { ...process.env, ...env },
        stdin: 'ignore',
        stdout: out,
        stderr: out,
    });
    const code = await running.exited;
    running = undefined;
    closeSync(out);
    const text = readFileSync(path, 'utf8');
    if (code !== 0)
        throw new StepFailed(`${text.trimEnd().split('\n').slice(-60).join('\n')}\n\n${path}`);
    return text;
}

/* Runs a generator; what it changes was stale. It leaves the new version in place to commit. */
async function upToDate(log: string, args: string[], path: string) {
    const state = () => {
        const all = statSync(join(ROOT, path)).isDirectory()
            ? readdirSync(join(ROOT, path)).map((name) => join(path, name))
            : [path];
        return all.map((file) => `${file}\n${readFileSync(join(ROOT, file), 'utf8')}`).join('\n');
    };
    const before = state();
    await command(log, args);
    if (state() !== before)
        throw new StepFailed(`${path} was out of date, and is now up to date: commit it.`);
}

/* A `test.only` left in a changed file, which would skip the tests beside it and pass. */
function focusedTests(files: string[]) {
    const focused = files.filter(
        (file) =>
            /\.(test|spec)\.tsx?$/.test(file) &&
            existsSync(join(ROOT, file)) &&
            /^\s*(test|it|describe)(\.\w+)*\.only\b/m.test(readFileSync(join(ROOT, file), 'utf8')),
    );
    if (focused.length > 0) fail(`Take out the \`.only\` in ${focused.join(', ')} first.`);
}

async function schemaHasMigration() {
    const folder = join(ROOT, 'packages/db/drizzle');
    const before = new Set(readdirSync(folder));
    await command('schema', ['bun', 'run', '--cwd', 'packages/db', 'db:generate']);
    const made = readdirSync(folder).filter((name) => !before.has(name));
    if (made.length > 0)
        throw new StepFailed(
            `The schema had changes without a migration. One is now in packages/db/drizzle/${made.join(', ')}: read it, then run this again.`,
        );
}

function plan(files: string[]) {
    const touches = (pattern: RegExp) => files.some((file) => pattern.test(file));
    const specs = new Set(options.all ? SPECS : files.flatMap(specsFor));
    for (const spec of options.specs.split(',').filter(Boolean)) {
        if (!SPECS.includes(spec)) fail(`There is no e2e/${spec}.spec.ts.`);
        if (ON_DEMAND.includes(spec)) fail(`${spec} is not a check: run it with \`bun run e2e\`.`);
        specs.add(spec);
    }
    for (const spec of ON_DEMAND) specs.delete(spec);
    const browser = [...specs].sort();

    const steps: Step[] = [
        {
            name: 'Lint, format, typecheck',
            run: async () => {
                await command('check', ['bun', 'run', 'check']);
            },
        },
    ];
    if (options.all || touches(/^packages\/db\/(src\/schema|drizzle)\//))
        steps.push({ name: 'Schema has its migration', run: schemaHasMigration });
    if (options.all || touches(/^packages\/emails\//))
        steps.push({
            name: 'Rendered emails',
            run: () =>
                upToDate('emails', ['bun', 'run', 'email:render'], 'packages/emails/src/rendered'),
        });
    // Also for what no browser spec reads but the build does: the pages' prose, its own checks.
    if (browser.length > 0 || touches(/^apps\/web\/(?!.*\.test\.tsx?$)/))
        steps.push({
            name: 'Build',
            run: () =>
                upToDate(
                    'build',
                    // Turborepo's cache has the build, and not the route tree it writes on the way.
                    touches(/^apps\/web\/src\/route/)
                        ? ['bun', 'run', 'build', '--force']
                        : ['bun', 'run', 'build'],
                    'apps/web/src/routeTree.gen.ts',
                ),
        });
    const tested = files.filter((file) => !NO_UNIT_TEST.some((pattern) => pattern.test(file)));
    const named = new Map(tested.map((file) => [file, testsNaming(file)]));
    const all = options.all
        ? '--all'
        : tested.find(
              (file) => !named.get(file) && (!IMPORTED.test(file) || TEST_SETUP.test(file)),
          );
    steps.push({
        name: 'Unit tests',
        why: all ? `all, for ${all}` : 'those that import or read what changed',
        run: async () => {
            if (all) {
                const text = await command('unit', ['bun', 'run', 'test']);
                const [, cached, total] = /Cached:\s+(\d+) cached, (\d+) total/.exec(text) ?? [];
                return `${Number(total) - Number(cached)} of ${total} packages, the rest cached`;
            }
            let text = '';
            // Each package's from its own folder, as they expect.
            const tests = [
                ...SOURCE_READERS,
                ...[...named.values()].flatMap((t) => t ?? []),
                // A test that names a source file's path reads it, or loads it past the import graph.
                ...(tested.length > 0 ? filesWith(tested, '*.test.ts', '*.test.tsx') : []),
            ];
            const packages = new Map<string, Set<string>>();
            for (const test of tests) {
                const folder = test.split('/').slice(0, 2).join('/');
                const own = packages.get(folder) ?? new Set();
                packages.set(folder, own.add(test.slice(folder.length + 1)));
            }
            for (const [folder, own] of packages)
                text += await command(
                    `unit-${folder.split('/')[1]}`,
                    ['bunx', 'vitest', 'run', ...own],
                    { cwd: join(ROOT, folder) },
                );
            // These two have Bun's test runner, which picks nothing by import, and next to no tests.
            const bunTested = ['--filter=@hushos/shared', '--filter=@hushos/utils'];
            text += await command('unit-bun', ['bunx', 'turbo', 'run', 'test', ...bunTested]);
            if (tested.some((file) => IMPORTED.test(file)))
                text += await command('unit', [
                    'bunx',
                    'turbo',
                    'run',
                    'test',
                    '--continue',
                    '--filter=!@hushos/shared',
                    '--filter=!@hushos/utils',
                    '--',
                    `--changed=${from}`,
                ]);
            const passed = Bun.stripANSI(text).matchAll(/ Tests .*?(\d+) passed/g);
            return `${[...passed].reduce((sum, [, count]) => sum + Number(count), 0)} passed`;
        },
    });
    if (
        options.all ||
        touches(/^(crates\/|Cargo\.|\.cargo\/|rust|packages\/crypto\/)/) ||
        rustReads(files.filter((file) => /^(apps\/web|e2e|packages)\//.test(file)))
    )
        steps.push({
            name: 'Rust core',
            run: async () => {
                await command('rust', ['bun', 'run', 'core:check']);
                // The fuzz crate's own tests, as CI runs them: a workspace apart from the others.
                const fuzz = 'crates/hushos-core/fuzz/Cargo.toml';
                await command('rust', [
                    'cargo',
                    'test',
                    '--manifest-path',
                    fuzz,
                    '--lib',
                    '--locked',
                ]);
            },
        });
    if (browser.length > 0)
        steps.push({
            name: 'Browser tests',
            why: browser.join(', '),
            run: async () => {
                const server = await startServer(join(LOGS, 'server.log'));
                const text = await command(
                    'browser',
                    [
                        'bun',
                        '--bun',
                        'playwright',
                        'test',
                        '--project=chromium',
                        '--project=mobile',
                        '--retries=1',
                        ...(options.workers ? [`--workers=${options.workers}`] : []),
                        // A `test.only` left in would skip the rest.
                        '--forbid-only',
                        // Not the shared test-results/, which every run empties as it starts.
                        `--output=${join(LOGS, 'test-results')}`,
                        ...browser.map((spec) => `e2e/${spec}.spec.ts`),
                    ],
                    { env: server.env },
                );
                server.checkRunning();
                const passed = /^\s+(\d+) passed/m.exec(text)?.[1] ?? 0;
                // Named, not only counted: a test that passed on its second try has found something.
                const flaky = /^\s+\d+ flaky\n((?:\s+\[.+\n)+)/m.exec(text)?.[1];
                return `${passed} passed${flaky ? `; only on a second try:\n${flaky.trimEnd()}\n  ` : ''}`;
            },
        });
    return steps;
}

async function stopAll() {
    running?.kill('SIGTERM');
    await stopServer().catch((error: unknown) =>
        console.error(
            `Not everything was cleared up, and the next run will try again: ${String(error)}`,
        ),
    );
}

/* Takes this checkout for one run; whoever died with it no longer has it. */
function takeCheckout() {
    const lock = join(RUNS, 'running');
    mkdirSync(RUNS, { recursive: true });
    for (;;) {
        try {
            writeFileSync(lock, String(process.pid), { flag: 'wx' });
            process.on('exit', () => rmSync(lock, { force: true }));
            return;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        const holder = Number(readFileSync(lock, 'utf8'));
        const command = Bun.spawnSync(['ps', '-o', 'command=', '-p', String(holder)]);
        if (command.stdout.toString().includes('verify.ts'))
            fail(`Process ${holder} is already verifying this checkout.`);
        rmSync(lock, { force: true });
    }
}

checkLists();
const files = changedFiles();
if (files.length === 0 && !options.all && !options.specs)
    fail(`Nothing differs from ${options.base}.`);
focusedTests(files);
const steps = plan(files);

if (options.list) {
    console.log(`${files.length} files differ from ${options.base}.`);
    for (const { name, why } of steps) console.log(`- ${name}${why ? `: ${why}` : ''}`);
    process.exit(0);
}

takeCheckout();
// A process number seen before starts over.
rmSync(LOGS, { recursive: true, force: true });
mkdirSync(LOGS, { recursive: true });
const runs = readdirSync(RUNS)
    .filter((name) => /^\d+$/.test(name))
    .map((name) => ({ path: join(RUNS, name), at: statSync(join(RUNS, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
for (const { path } of runs.slice(KEPT)) rmSync(path, { recursive: true, force: true });
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
        if (interrupted) return;
        interrupted = true;
        console.error('\nStopping.');
        void stopAll().finally(() => process.exit(130));
    });

const seconds = (since: number) => `${Math.round((performance.now() - since) / 1000)} s`;
const started = performance.now();
let failed = false;
for (const { name, why, run } of steps) {
    const from = performance.now();
    if (why) console.log(`  ${name}: ${why}`);
    try {
        const note = await run();
        console.log(`✓ ${name} (${seconds(from)}${note ? `; ${note}` : ''})`);
    } catch (error) {
        // The interrupt ends the process once everything is stopped.
        if (interrupted) await new Promise(() => {});
        console.error(`\n${error instanceof StepFailed ? error.message : String(error)}\n`);
        console.error(`✗ ${name} (${seconds(from)})`);
        failed = true;
        break;
    }
}
await stopAll();
if (!failed) {
    console.log(`\nVerified in ${seconds(started)}.`);
    if (files.some((file) => /^(apps\/(ios|android)|crates)\//.test(file)))
        console.log('Not the iPhone and Android apps: build and test those in their own tools.');
}
process.exit(failed ? 1 : 0);
