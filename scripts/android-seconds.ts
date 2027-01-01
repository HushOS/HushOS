#!/usr/bin/env bun
/*
 * Measured seconds per class of the Android unit tests, from the reports of one CI run, in the
 * shape of apps/android/app/test-seconds.json, by which app/build.gradle.kts shares each part's
 * classes between its JVMs (`testPart`). The run must have tested the tree as it is now:
 *
 *   gh run download <ci run> -R HushOS/HushOS -p 'android-tests-*' -D <empty folder>
 *   bun scripts/android-seconds.ts <folder> > apps/android/app/test-seconds.json
 *
 * Only what takes half a second or more: the others hardly make a difference, and all run without
 * being listed. A time is the class's own, without what its JVM takes to start.
 */
import { Glob } from 'bun';

const [folder = ''] = process.argv.slice(2);
const seconds = new Map<string, number>();
for await (const path of new Glob('**/TEST-*.xml').scan({ cwd: folder, absolute: true })) {
    const suite = /<testsuite name="([^"]+)".*? time="([\d.]+)"/.exec(await Bun.file(path).text());
    if (!suite) throw new Error(`${path} is no test report`);
    seconds.set(suite[1]!, Math.round(Number(suite[2]) * 10) / 10);
}
if (seconds.size === 0) throw new Error(`No test reports in ${folder || 'no folder named'}`);
const listed = [...seconds].filter(([, time]) => time >= 0.5).sort(([a], [b]) => (a < b ? -1 : 1));
console.log(JSON.stringify(Object.fromEntries(listed), null, 4));
