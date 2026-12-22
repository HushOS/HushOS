import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { heifExtras } from './heif';
import { heifWith } from './heif.testkit';
import { editExif } from './details';
import { hasLocation } from './location';
import { readPhotoInfo } from './photo-info';
import { deadline } from '@/lib/archives/fuzz-deadline';
import { cutJpeg, JpegRefused } from '@/lib/images-pdf/jpeg';

/*
 * The web's HEIF reader (heif.ts) against the core's (`image_exif` in
 * crates/hushos-core/src/tools/image_convert.rs), on the same bytes: the Exif each finds for the
 * primary image (the `Exif` item a `cdsc` reference ties to the `pitm` item, its extents from
 * `iloc`, from the file or `idat`). The core's side is the `heif_exif` verdict of
 * crates/hushos-core/fuzz (targets.rs), served by its `verdicts` example; the cargo-fuzz target
 * `heif_exif` fuzzes that verdict alone, with its invariants asserted.
 *
 *     bun apps/web/src/lib/images/differential.ts [--target location|details|jpeg] [--time <seconds>] [--seed <n>] [--invert]
 *
 * `--target location` compares the image editor's location check instead: the web's `hasLocation`
 * (location.ts) against the core's `image_has_location` (the `image_location` verdict), on the
 * editor's fixtures (e2e/fixtures/images/edit and its location/ folder) and edits of them.
 * `--target details` the EXIF an edit keeps: the web's `editExif` (details.ts) against the core's
 * `image_edit_exif`, and what Info says of the same photo (photo-info.ts against `photo_info`; both the
 * `image_details` verdict), on the details/ and info/ folders' photos and blocks.
 * `--target jpeg` what One PDF keeps of a JPEG: the web's `cutJpeg` (images-pdf/jpeg.ts) against the core's
 * `cut_jpeg` (the `jpeg_cut` verdict: the refusal, or the JPEG kept and its profile), on make.py's JPEGs.
 *
 * Inputs: the phone photo's HEIC and built files (collections whose Exif describes another
 * picture, extents past the end), the cargo-fuzz corpus (crates/hushos-core/fuzz/corpus/heif_exif,
 * when there is one), then edits of them (bytes flipped, fields set to edge values, cut short,
 * spliced) until the time is up. `--invert` is the runner's own check: the web's Exif is inverted,
 * and the run must fail.
 *
 * Two intentional differences are taken out before comparing: the web hands the block on as JPEG's
 * APP1 holds it ("Exif\0\0" first) and the core as the TIFF structure alone, and only a TIFF either
 * app carries counts (within one APP1 segment, starting as TIFF does). The core sets the
 * orientation upright afterwards, outside what this compares. Everything else must match.
 *
 * A divergence or a core panic is written to crates/hushos-core/fuzz/artifacts/heif-diff/<hash>.heic
 * and counted. Exits 1 if any. An input either side has not answered in 30 s is written there too,
 * and ends the run (archives/fuzz-deadline.ts).
 */

const root = join(import.meta.dirname, '../../../../..');
const fixture = join(root, 'e2e/fixtures/images/convert/quadrants.heic');
const asked = process.argv.includes('--target')
    ? process.argv[process.argv.indexOf('--target') + 1]
    : 'heif';
if (asked !== 'heif' && asked !== 'location' && asked !== 'details' && asked !== 'jpeg')
    throw new Error('The target is location, details, jpeg or left out.');
const coreTarget = {
    heif: 'heif_exif',
    location: 'image_location',
    details: 'image_details',
    jpeg: 'jpeg_cut',
}[asked];
const corpus = join(root, `crates/hushos-core/fuzz/corpus/${coreTarget}`);
const artifacts = join(root, `crates/hushos-core/fuzz/artifacts/${asked}-diff`);
const editFixtures = join(root, 'e2e/fixtures/images/edit');
const binary = join(root, 'crates/hushos-core/fuzz/target/release/examples/verdicts');
/* One APP1 segment's Exif, less its "Exif\0\0": what either app carries. */
const EXIF_MAX = 65_533 - 6;

const args = process.argv.slice(2);
const option = (name: string, fallback: number) => {
    const at = args.indexOf(name);
    return at >= 0 ? Number(args[at + 1]) : fallback;
};
const seconds = option('--time', 60);
let seed = option('--seed', Date.now() % 2 ** 31) >>> 0;
const invert = args.includes('--invert');

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/* The web's verdict: the same JSON as the core's `heif_exif` (`image_location`, `image_details`, `jpeg_cut`) verdict. */
async function web(bytes: Uint8Array) {
    if (asked === 'location') {
        const found = hasLocation(bytes);
        return { ok: true, out: { location: invert ? !found : found } };
    }
    if (asked === 'details') {
        const kept = editExif(bytes, 40, 30);
        const info = await readPhotoInfo({
            size: bytes.length,
            read: async (offset, length) => bytes.slice(offset, offset + length),
        });
        return { ok: true, out: { exif: kept && hex(invert ? kept.reverse() : kept), info } };
    }
    if (asked === 'jpeg') {
        try {
            const { bytes: kept, icc, ...said } = cutJpeg(bytes);
            const jpeg = hex(invert ? kept.slice().reverse() : kept);
            return { ok: true, out: { jpeg, ...said, icc: icc && hex(icc) } };
        } catch (error) {
            if (!(error instanceof JpegRefused)) throw error;
            return { ok: true, out: { refused: error.code } };
        }
    }
    const block = heifExtras(bytes).exif;
    let tiff = block && block.length >= 6 ? block.subarray(6) : null;
    const fits =
        tiff !== null &&
        tiff.length >= 8 &&
        tiff.length <= EXIF_MAX &&
        (hex(tiff.subarray(0, 4)) === '49492a00' || hex(tiff.subarray(0, 4)) === '4d4d002a');
    if (!fits) tiff = null;
    if (tiff && invert) tiff = tiff.map((byte) => byte ^ 0xff);
    return { ok: true, out: { exif: tiff ? hex(tiff) : null } };
}

/* The core's verdict, from one `verdicts` process for the whole run. */
if (!existsSync(binary))
    throw new Error(
        'Build the core verdicts first: cargo build --release --manifest-path crates/hushos-core/fuzz/Cargo.toml --example verdicts',
    );
const core = spawn(binary, [], { stdio: ['pipe', 'pipe', 'inherit'] });
const waiting: { resolve: (reply: unknown) => void; reject: (error: Error) => void }[] = [];
createInterface({ input: core.stdout }).on('line', (line) =>
    waiting.shift()?.resolve(JSON.parse(line)),
);
let coreGone: Error | null = null;
function lose(error: Error) {
    coreGone ??= error;
    for (const waiter of waiting.splice(0)) waiter.reject(coreGone);
}
core.on('exit', (code, signal) => lose(new Error(`the core exited (${signal ?? code}) mid-run`)));
core.on('error', lose);
core.stdin.on('error', lose);
core.stdout.on('error', lose);
const rust = (data: Uint8Array) =>
    new Promise<unknown>((resolve, reject) => {
        if (coreGone) return reject(coreGone);
        waiting.push({ resolve, reject });
        core.stdin.write(
            `${JSON.stringify({ target: coreTarget, data: Buffer.from(data).toString('base64url') })}\n`,
        );
    });

/* A small seeded generator, so a run can be repeated with its --seed. */
function random() {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}
const below = (n: number) => Math.floor(random() * n);
const EDGES = [0, 1, 2, 4, 8, 0x7f, 0x80, 0xff, 0xfffe, 0xffff, 0x10000, 0x7fffffff, 0xffffffff];

/* One edit: bytes flipped, a field set to an edge value (big-endian, or a TIFF's little), cut short, or spliced. Mostly in the boxes, where the walk is. */
function edit(seeds: Uint8Array[]) {
    const out = new Uint8Array(seeds[below(seeds.length)]!);
    if (out.length === 0) return out;
    const view = new DataView(out.buffer);
    const head = Math.min(out.length, 2_048);
    const little = asked === 'details' && below(2) === 0;
    for (let edits = 1 + below(4); edits > 0; edits--) {
        const at = below(below(4) === 0 ? out.length : head);
        switch (below(6)) {
            case 0:
                out[at] = below(256);
                break;
            case 1:
                out[at]! ^= 1 << below(8);
                break;
            case 2:
                if (at + 2 <= out.length)
                    view.setUint16(at, EDGES[below(EDGES.length)]! & 0xffff, little);
                break;
            case 3:
                if (at + 4 <= out.length)
                    view.setUint32(at, EDGES[below(EDGES.length)]! >>> 0, little);
                break;
            case 4:
                return out.subarray(0, at);
            case 5: {
                const other = seeds[below(seeds.length)]!;
                const from = below(other.length);
                const length = Math.min(below(256), other.length - from, out.length - at);
                out.set(other.subarray(from, from + length), at);
                break;
            }
        }
    }
    return out;
}

const imageFiles = (dir: string) =>
    readdirSync(dir)
        .filter((name) => /\.(jpg|png|webp|heic)$/.test(name))
        .map((name) => new Uint8Array(readFileSync(join(dir, name))));
/* The tables' blocks (details.json, info.json), each as a JPEG's EXIF: small, so an edit lands in a directory. */
function detailBlocks() {
    type Table = { blocks: { tiff: string; png?: boolean }[] };
    const blocks = ['details/details.json', '../info/info.json'].flatMap(
        (name) => (JSON.parse(readFileSync(join(editFixtures, name), 'utf8')) as Table).blocks,
    );
    return blocks
        .filter((row) => !row.png)
        .map((row) => {
            const tiff = Buffer.from(row.tiff, 'hex');
            const head = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0]);
            head.writeUInt16BE(tiff.length + 8, 4);
            return new Uint8Array(
                Buffer.concat([head, Buffer.from('Exif\0\0'), tiff, Buffer.of(0xff, 0xd9)]),
            );
        });
}
/* Small JPEGs of the parts an edit should land in: a frame, tables and a scan, a profile in chunks. */
function manySegments() {
    const segment = (marker: number, body: Uint8Array | number[]) =>
        Buffer.concat([
            Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]),
            Buffer.from(body),
        ]);
    const frame = segment(0xc0, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]);
    const quantities = segment(0xdb, [0, ...new Uint8Array(64).fill(16)]);
    const huffman = segment(0xc4, [
        0,
        0,
        1,
        ...new Uint8Array(14),
        5,
        0x10,
        0,
        1,
        ...new Uint8Array(14),
        0,
    ]);
    const scan = Buffer.concat([
        segment(0xda, [1, 1, 0, 0, 63, 0]),
        Buffer.from([0x12, 0xff, 0xd9]),
    ]);
    // A profile of 148 bytes, its directory's one tag its last four, and two bytes after it.
    const profile = Buffer.alloc(150);
    profile.writeUInt32BE(148, 0);
    profile.write('GRAY', 16);
    profile.write('acsp', 36);
    profile.writeUInt32BE(1, 128);
    profile.writeUInt32BE(144, 136);
    profile.writeUInt32BE(4, 140);
    // The same with its tag over the directory's own entry: refused, and an edit away from it.
    const overlapping = Buffer.from(profile);
    overlapping.writeUInt32BE(140, 136);
    const chunk = (seq: number, total: number, from: number, to: number, of = profile) =>
        segment(
            0xe2,
            Buffer.concat([
                Buffer.from('ICC_PROFILE\0'),
                Buffer.from([seq, total]),
                of.subarray(from, to),
            ]),
        );
    const jpeg = (...parts: Buffer[]) =>
        new Uint8Array(
            Buffer.concat([
                Buffer.from([0xff, 0xd8]),
                ...parts,
                quantities,
                frame,
                huffman,
                segment(0xdd, [0, 4]),
                scan,
            ]),
        );
    return [
        jpeg(),
        jpeg(chunk(1, 1, 0, 150)),
        jpeg(chunk(1, 1, 0, 150, overlapping)),
        jpeg(chunk(2, 2, 100, 150), chunk(1, 2, 0, 100)),
        jpeg(
            segment(0xee, [...Buffer.from('Adobe'), 0, 100, 0, 0, 0, 0, 1, 7]),
            chunk(1, 1, 0, 148),
        ),
    ];
}
/* info.json's small files of each kind, made of every part that is known and some that aren't. */
const walks = () =>
    (
        JSON.parse(readFileSync(join(editFixtures, '../info/info.json'), 'utf8')) as {
            walks: { file: string }[];
        }
    ).walks.map((row) => new Uint8Array(Buffer.from(row.file, 'hex')));
const seeds = {
    location: () => [
        ...imageFiles(editFixtures),
        ...imageFiles(join(editFixtures, 'location')),
        ...walks(),
    ],
    details: () => [
        ...imageFiles(join(editFixtures, 'details')),
        ...imageFiles(join(editFixtures, '../info')),
        new Uint8Array(readFileSync(join(editFixtures, 'photo.heic'))),
        new Uint8Array(readFileSync(fixture)),
        ...detailBlocks(),
        ...walks(),
    ],
    jpeg: () => [
        ...imageFiles(join(root, 'e2e/fixtures/images')).filter((bytes) => bytes[0] === 0xff),
        ...manySegments(),
    ],
    heif: () => [
        new Uint8Array(readFileSync(fixture)),
        // A collection: the primary's Exif second, another picture's first.
        heifWith([
            { id: 2, describes: 3, text: 'OTHER' },
            { id: 4, describes: 1, text: 'PRIMARY' },
        ]),
        heifWith([{ id: 2, describes: 1, text: 'ONLY' }]),
        // The last extent past the file's end.
        heifWith([{ id: 2, describes: 1, text: 'SHORT' }], 64),
    ],
}[asked]();
// run.ts copies the fixtures into the corpus as seeds: each is compared once, as a seed.
const known = new Set(seeds.map((bytes) => createHash('sha1').update(bytes).digest('hex')));
const replayed = (
    existsSync(corpus)
        ? readdirSync(corpus)
              .filter((name) => !name.startsWith('.'))
              .map((name) => new Uint8Array(readFileSync(join(corpus, name))))
        : []
).filter((bytes) => !known.has(createHash('sha1').update(bytes).digest('hex')));

const watch = deadline({ artifacts, extension: '.heic', core: core.pid });
let compared = 0;
let found = 0;
async function compare(bytes: Uint8Array) {
    let theirs: unknown;
    let ours: unknown;
    const name = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    try {
        watch.begin(bytes);
        theirs = await rust(bytes);
        watch.answered('core');
        ours = await web(bytes);
        watch.end();
    } catch (error) {
        mkdirSync(artifacts, { recursive: true });
        writeFileSync(join(artifacts, `${name}.heic`), bytes);
        console.log(`lost on ${name}: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
    compared++;
    if (isDeepStrictEqual(ours, theirs)) return;
    found++;
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, `${name}.heic`), bytes);
    writeFileSync(
        join(artifacts, `${name}.json`),
        JSON.stringify({ web: ours, core: theirs }, null, 1),
    );
    const panicked = typeof theirs === 'object' && theirs !== null && 'panic' in theirs;
    console.log(`divergence ${name}: ${panicked ? 'core panic' : 'outcomes differ'}`);
}

const started = Date.now();
console.log(
    `seed ${seed}: ${seeds.length} seeds, ${replayed.length} corpus inputs, then edits for ${seconds} s`,
);
for (const bytes of [...seeds, ...replayed]) await compare(bytes);
while (Date.now() - started < seconds * 1000) await compare(edit(seeds));
core.stdin.end();
console.log(`${compared} inputs compared, ${found} divergences`);
process.exit(found ? 1 : 0);
