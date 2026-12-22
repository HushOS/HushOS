import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

/*
 * A deadline for each input the differential runners compare (differential.ts here and in images/).
 * An input a side doesn't answer is a finding like any other: it is saved, the run says which side
 * had it, and ends as failed, rather than waiting for the job's own limit with nothing to show.
 *
 * The clock runs in a thread of its own, on memory the two share, because a reader stuck in a loop
 * never lets a timer of its own thread fire. A stuck thread can't be asked to leave either, so the
 * whole process is killed, the core's first.
 */

/* As long as run.ts gives an input under libFuzzer and Jazzer.js. */
const SECONDS = 30;
/* The longest input kept whole: past every fixture, and the largest the fuzzers write is 64 KiB. */
const ROOM = 16 << 20;

/* The counters: inputs begun, the input's length plus one (0 between inputs), and which sides have answered. */
const BEGUN = 0;
const LENGTH = 1;
const WEB = 2;
const CORE = 3;

type Shared = {
    counters: Int32Array;
    bytes: Uint8Array;
    artifacts: string;
    extension: string;
    seconds: number;
    core?: number;
};

/* Watches a run. `begin` as an input is handed to both sides, `answered` as each is back, `end` after. */
export function deadline(given: {
    artifacts: string;
    extension: string;
    core?: number;
    seconds?: number;
}) {
    const counters = new Int32Array(new SharedArrayBuffer(16));
    const bytes = new Uint8Array(new SharedArrayBuffer(ROOM));
    const shared: Shared = { seconds: SECONDS, ...given, counters, bytes };
    new Worker(new URL(import.meta.url), { workerData: shared }).unref();
    return {
        begin(input: Uint8Array) {
            if (input.length > ROOM) throw new Error('An input is larger than the watch can keep.');
            bytes.set(input);
            Atomics.store(counters, WEB, 0);
            Atomics.store(counters, CORE, 0);
            Atomics.add(counters, BEGUN, 1);
            // Last, as the watch reads the rest only once this is set. One more than the length, so an empty input counts.
            Atomics.store(counters, LENGTH, input.length + 1);
        },
        answered: (side: 'web' | 'core') =>
            void Atomics.store(counters, side === 'web' ? WEB : CORE, 1),
        end: () => void Atomics.store(counters, LENGTH, 0),
    };
}

function watch({ counters, bytes, artifacts, extension, seconds, core }: Shared) {
    let seen = 0;
    let since = Date.now();
    setInterval(() => {
        const begun = Atomics.load(counters, BEGUN);
        const length = Atomics.load(counters, LENGTH);
        if (length === 0 || begun !== seen) {
            seen = begun;
            since = Date.now();
            return;
        }
        if (Date.now() - since < seconds * 1000) return;
        const input = bytes.slice(0, length - 1);
        const name = createHash('sha256').update(input).digest('hex').slice(0, 16);
        mkdirSync(artifacts, { recursive: true });
        writeFileSync(join(artifacts, `${name}${extension}`), input);
        const late = [
            Atomics.load(counters, WEB) ? [] : ['the web'],
            Atomics.load(counters, CORE) ? [] : ['the core'],
        ].flat();
        writeSync(1, `no answer on ${name} in ${seconds} s from ${late.join(' and ')}\n`);
        if (core) process.kill(core, 'SIGKILL');
        process.kill(process.pid, 'SIGKILL');
    }, 500);
}

if (!isMainThread && (workerData as Shared | null)?.counters) watch(workerData as Shared);
