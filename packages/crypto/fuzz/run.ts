import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { freemem, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { repository } from './fixtures';
import { writeSeeds } from './seeds';
import { TARGETS, type Target } from './verdicts';

/*
 * Runs the fuzzers, one process at a time:
 *
 *     bun run fuzz [rust|js|all] [target|all] [--time <seconds>] [--merge | --replay]
 *
 * Rust targets run under cargo-fuzz (the nightly pinned in
 * crates/hushos-core/fuzz/rust-toolchain.toml, `-jobs=1 -workers=1`,
 * CARGO_BUILD_JOBS=8); the TypeScript ones under Jazzer.js on Node, from an
 * esbuild bundle of jazzer.ts (under Bun, Jazzer.js starts but its
 * instrumentation never loads, so it would fuzz blind). Every run is capped
 * by -max_total_time (120 s locally, more only with CI set) and
 * -rss_limit_mb=2048, and waits for the machine to have memory to spare.
 * Seeds come from the shared fixtures (seeds.ts); crashes land in
 * crates/hushos-core/fuzz/artifacts/<target> and packages/crypto/fuzz/artifacts/<target>.
 * With --merge it fuzzes nothing and minimises the corpora instead
 * (`-merge=1`: the fewest inputs with the same coverage), as CI does before
 * it caches them. With --replay it fuzzes nothing either: each target builds and runs its seeds
 * and corpus once (`-runs=0`; the web readers with no edits), which is what pull requests run.
 *
 * `archive` has no twin here: its other side is the web's zip reader. Its
 * Rust run is cargo-fuzz as for the rest, seeded with the zips of
 * e2e/fixtures/archives; its "js" run is the web against the core on the
 * same bytes (apps/web/src/lib/archives/differential.ts) for the same time,
 * replaying the Rust corpus first. `tar` is the same for tar and tar.gz: the
 * web's TarArchive against the core, seeded with e2e/fixtures/archives/tar.
 * `heif_exif` is the same for HEIF's Exif: the web's HEIF reader against the
 * core (apps/web/src/lib/images/differential.ts), seeded with the phone photo's HEIC.
 * `image_location` is the image editor's location check (location.ts against the core's
 * `image_has_location`, differential.ts --target location), seeded with the editor's fixtures, and
 * `image_details` the EXIF an edit keeps (details.ts against the core's `image_edit_exif`, --target
 * details), seeded with the photos that hide a picture of themselves everywhere one can be. `jpeg_cut` is
 * what One PDF keeps of a JPEG (images-pdf/jpeg.ts against the core's `cut_jpeg`, --target jpeg).
 * `video_info`, what a video's header says, is the core's alone: the web reads videos with a library.
 */

const root = repository();
const args = process.argv.slice(2);
const option = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args.splice(at, 2)[1] : undefined;
};
const flag = (name: string) => {
    const at = args.indexOf(name);
    if (at >= 0) args.splice(at, 1);
    return at >= 0;
};
const merge = flag('--merge');
const replay = flag('--replay');
if (merge && replay) throw new Error('--merge and --replay are separate runs.');
const seconds = Number(option('--time') ?? 60);
const cap = process.env.CI ? 3600 : 120;
if (!Number.isInteger(seconds) || seconds < 1 || seconds > cap)
    throw new Error(`--time is 1 to ${cap} seconds${process.env.CI ? '' : ' locally'}.`);
const [engine = 'all', which = 'all'] = args;
if (!['rust', 'js', 'all'].includes(engine)) throw new Error('The engine is rust, js or all.');
/* Every target: the twins', and `archive`, `tar`, `heif_exif`, `image_location`, `image_details` and `jpeg_cut`, whose other side is a web reader, and `video_info`, which has none. */
const WEB_TARGETS = [
    'archive',
    'tar',
    'heif_exif',
    'image_location',
    'image_details',
    'jpeg_cut',
    'video_info',
] as const;
type RunTarget = Target | (typeof WEB_TARGETS)[number];
const RUN_TARGETS: RunTarget[] = [...TARGETS, ...WEB_TARGETS];
const isWeb = (target: RunTarget): target is (typeof WEB_TARGETS)[number] =>
    (WEB_TARGETS as readonly string[]).includes(target);
if (which !== 'all' && !RUN_TARGETS.includes(which as RunTarget))
    throw new Error(`The target is one of ${RUN_TARGETS.join(', ')} or all.`);
const targets = which === 'all' ? RUN_TARGETS : [which as RunTarget];

/* The largest input each target reads: open targets take whole envelopes, JSON targets whole links. */
const MAX_LEN: Record<RunTarget, number> = {
    canonical: 16384,
    roster: 16384,
    group_succession: 16384,
    group_takeover: 16384,
    roster_build: 4096,
    statements: 16384,
    identity: 32768,
    succession: 65536,
    share_open: 8192,
    key_seal_open: 8192,
    area_grant_open: 8192,
    key_seal_context: 8192,
    // Chain records ride in join_preview and device_record inputs: whole, with room to grow.
    pins: 32768,
    accept: 4096,
    record_integrity: 32768,
    origin_open: 8192,
    area_ledger: 16384,
    // A folder's line with a few kept keys; the longer cases (a hundred keys, sixty-four deep) are cut.
    kept: 32768,
    // 24 words are about 200 bytes: room for one per line, numbered, and too many.
    recovery_phrase: 1024,
    // Its body is 131 bytes and its text 230.
    photo: 256,
    // A head and a dozen photos; the zeros up to 64 KiB are the target's own.
    photo_index: 1024,
    // Two or three links; the size a folder's may have is add-links-document.test.ts's.
    add_links_document: 1024,
    // Every field at its longest is 832.
    drop_details: 1024,
    // The longest box is 4,352: room for a step too many.
    sent_box: 4864,
    // A head of four bytes and sixteen changes.
    chunk: 64,
    // The same with what the items hold beside them.
    look: 32768,
    // With what was replaced of each, and what the item's versions are now.
    replaced: 32768,
    // A file's past keys, a few of each kind.
    ring: 16384,
    past: 16384,
    // Keys and one statement's fields.
    link_writer: 8192,
    // One lattice key and one lattice signature.
    signed_v2: 16384,
    // A record of 80 bytes, or a head of four and sixteen changes.
    stored_v4: 96,
    // A file's pieces and a few questions.
    stored_pieces: 4096,
    // A zip with a few entries; the fixtures larger than this are cut, which is itself a test.
    archive: 65536,
    // A tar's headers are 512 bytes and its records 10 KiB: a few entries, or a tar.gz of a few.
    tar: 65536,
    // A phone photo's HEIC is a few KB here; a real one's boxes come well inside this.
    heif_exif: 65536,
    // The editor's fixtures are small images with their metadata up front.
    image_location: 65536,
    image_details: 65536,
    jpeg_cut: 65536,
    // The fixtures are 10 KB; a header alone is under one.
    video_info: 32768,
};

/* Waits (up to two minutes) until at least a fifth of memory is free: a heavy run beside another once took the machine down. */
function waitForMemory() {
    // A CI runner runs one job at a time; the rule is for a workstation shared with other work.
    if (process.env.CI) return;
    for (let tries = 0; tries < 24; tries++) {
        const free =
            platform() === 'darwin'
                ? Number(
                      /free percentage: (\d+)%/.exec(
                          spawnSync('memory_pressure', { encoding: 'utf8' }).stdout ?? '',
                      )?.[1] ?? 100,
                  )
                : (freemem() / totalmem()) * 100;
        if (free >= 20) return;
        console.log(`Only ${Math.round(free)}% of memory is free; waiting.`);
        spawnSync('sleep', ['5']);
    }
    throw new Error('Memory stayed short for two minutes; not starting another fuzzer.');
}

function run(command: string, argv: string[], cwd: string, env: Record<string, string> = {}) {
    waitForMemory();
    console.log(`\n$ ${command} ${argv.join(' ')}`);
    return spawnSync(command, argv, {
        cwd,
        stdio: 'inherit',
        env: { ...process.env, ...env },
    }).status;
}

/* The largest file in a corpus directory, so a replay can be given room for all of it. */
const largest = (dir: string) =>
    existsSync(dir)
        ? Math.max(0, ...readdirSync(dir).map((name) => statSync(join(dir, name)).size))
        : 0;

const libFuzzer = (target: RunTarget, artifacts: string, corpus: string) => [
    // -runs=0 executes the corpus it was given, then stops. It still cuts each input to -max_len
    // (and, unset, to at most 1 MiB), and some seeds are longer than the cap the mutations keep
    // to: a replay's cap is its largest input.
    ...(replay
        ? ['-runs=0', `-max_len=${Math.max(MAX_LEN[target], largest(corpus))}`]
        : [`-max_total_time=${seconds}`, `-max_len=${MAX_LEN[target]}`]),
    '-rss_limit_mb=2048',
    '-timeout=30',
    '-print_final_stats=1',
    `-artifact_prefix=${artifacts}/`,
];

function rust(target: RunTarget) {
    const fuzz = join(root, 'crates/hushos-core/fuzz');
    const artifacts = join(fuzz, 'artifacts', target);
    mkdirSync(artifacts, { recursive: true });
    const status = run(
        'cargo',
        merge
            ? [
                  'fuzz',
                  'cmin',
                  '--fuzz-dir',
                  '.',
                  target,
                  join(fuzz, 'corpus', target),
                  '--',
                  '-rss_limit_mb=2048',
                  `-max_len=${MAX_LEN[target]}`,
              ]
            : [
                  'fuzz',
                  'run',
                  '--fuzz-dir',
                  '.',
                  target,
                  join(fuzz, 'corpus', target),
                  '--',
                  '-jobs=1',
                  '-workers=1',
                  ...libFuzzer(target, artifacts, join(fuzz, 'corpus', target)),
              ],
        fuzz,
        { CARGO_BUILD_JOBS: '8' },
    );
    // With -jobs, libFuzzer also writes the run's output (already shown) to fuzz-0.log.
    rmSync(join(fuzz, 'fuzz-0.log'), { force: true });
    return status;
}

let bundled: string | undefined;
async function bundle() {
    if (bundled) return bundled;
    const outfile = join(root, 'packages/crypto/fuzz/.build/jazzer.cjs');
    await build({
        entryPoints: [join(root, 'packages/crypto/fuzz/jazzer.ts')],
        outfile,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node22',
        // Libraries stay outside the bundle, so Jazzer.js instruments HushOS's code only.
        packages: 'external',
        sourcemap: 'inline',
        logLevel: 'warning',
    });
    return (bundled = outfile);
}

async function js(target: Target) {
    const crypto = join(root, 'packages/crypto');
    const artifacts = join(crypto, 'fuzz/artifacts', target);
    const corpus = join(crypto, 'fuzz/corpus', target);
    mkdirSync(artifacts, { recursive: true });
    const jazzer = (dirs: string[], flags: string[]) =>
        run(
            'node',
            [
                join(crypto, 'node_modules/@jazzer.js/core/dist/cli.js'),
                bundled!,
                ...dirs,
                '-f',
                target,
                '--disable_bug_detectors=.*',
                '--timeout=30000',
                '--',
                ...flags,
            ],
            crypto,
        );
    await bundle();
    if (!merge) return jazzer([corpus], libFuzzer(target, artifacts, corpus));
    // -merge=1 copies into the first directory the fewest inputs that keep the others' coverage.
    const smaller = `${corpus}.merged`;
    rmSync(smaller, { recursive: true, force: true });
    mkdirSync(smaller);
    const status = jazzer(
        [smaller, corpus],
        ['-merge=1', '-rss_limit_mb=2048', `-max_len=${MAX_LEN[target]}`],
    );
    if (status === 0) {
        rmSync(corpus, { recursive: true });
        renameSync(smaller, corpus);
    }
    return status;
}

/* The archive fixtures, as the `archive` (zips) or `tar` target's seeds (named by their hash, as the rest). */
function seedArchive(target: (typeof WEB_TARGETS)[number]) {
    const fixtures = join(
        root,
        target === 'tar'
            ? 'e2e/fixtures/archives/tar'
            : target === 'heif_exif'
              ? 'e2e/fixtures/images/convert'
              : target === 'image_location'
                ? 'e2e/fixtures/images/edit/location'
                : target === 'image_details'
                  ? 'e2e/fixtures/images/edit/details'
                  : target === 'jpeg_cut'
                    ? 'e2e/fixtures/images'
                    : target === 'video_info'
                      ? 'e2e/fixtures/media'
                      : 'e2e/fixtures/archives',
    );
    const corpus = join(root, `crates/hushos-core/fuzz/corpus/${target}`);
    const seed = (file: string) =>
        target === 'tar'
            ? /\.(tar|tar\.gz|tgz)$/.test(file)
            : target === 'heif_exif'
              ? file.endsWith('.heic')
              : target === 'image_location' || target === 'image_details'
                ? /\.(jpg|png|webp|heic)$/.test(file)
                : target === 'video_info'
                  ? /\.(mov|mp4)$/.test(file)
                  : file.endsWith(target === 'jpeg_cut' ? '.jpg' : '.zip');
    mkdirSync(corpus, { recursive: true });
    for (const name of readdirSync(fixtures).filter(seed)) {
        const seed = readFileSync(join(fixtures, name));
        writeFileSync(join(corpus, createHash('sha1').update(seed).digest('hex')), seed);
    }
}

/* The web's zip, tar or HEIF reader against the core's on the same bytes, for `seconds`: the target's other side. */
function webArchive(target: (typeof WEB_TARGETS)[number]) {
    if (merge || target === 'video_info') return 0;
    // From the fuzz crate's own folder, so its pinned nightly (rust-toolchain.toml) builds it, as cargo-fuzz does.
    const built = run(
        'cargo',
        ['build', '-q', '--locked', '--release', '--example', 'verdicts'],
        join(root, 'crates/hushos-core/fuzz'),
        { CARGO_BUILD_JOBS: '8' },
    );
    if (built !== 0) return built;
    const differential =
        target === 'heif_exif'
            ? ['apps/web/src/lib/images/differential.ts']
            : target === 'image_location'
              ? ['apps/web/src/lib/images/differential.ts', '--target', 'location']
              : target === 'image_details'
                ? ['apps/web/src/lib/images/differential.ts', '--target', 'details']
                : target === 'jpeg_cut'
                  ? ['apps/web/src/lib/images/differential.ts', '--target', 'jpeg']
                  : ['apps/web/src/lib/archives/differential.ts', '--target', target];
    return run('bun', [...differential, '--time', String(replay ? 0 : seconds)], root);
}

const failed: string[] = [];
for (const target of targets) {
    // Seeds are named by their hash: writing them again adds what changed in the fixtures, nothing twice.
    if (!merge) {
        if (isWeb(target)) seedArchive(target);
        else writeSeeds(target);
    }
    if (engine !== 'js' && rust(target) !== 0) failed.push(`rust ${target}`);
    if (engine !== 'rust') {
        const status = isWeb(target) ? webArchive(target) : await js(target);
        if (status !== 0) failed.push(`js ${target}`);
    }
}
/* Every file under the artifact directories: crash inputs by target, and diverging inputs. */
const found = ['crates/hushos-core/fuzz/artifacts', 'packages/crypto/fuzz/artifacts'].flatMap(
    (dir) =>
        existsSync(join(root, dir))
            ? readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
                  .filter((entry) => entry.isFile())
                  .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
            : [],
);
if (found.length) console.log(`\nCrash inputs:\n${found.join('\n')}`);
if (failed.length) {
    console.error(
        `\nFound something: ${failed.join(', ')}. See CONTRIBUTING.md (Fuzzing) to triage.`,
    );
    process.exit(1);
}
