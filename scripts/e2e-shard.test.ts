import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import manifest from '../package.json';

const workflow = readFileSync('.github/workflows/webkit.yml', 'utf8');

/* The tests Playwright itself would run with these arguments, one line each. */
async function listed(...args: string[]) {
    const process = Bun.spawn(
        ['bun', '--bun', 'playwright', 'test', '--list', '--reporter=list', ...args],
        { stdout: 'pipe', stderr: 'pipe' },
    );
    const [out, error, code] = await Promise.all([
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
        process.exited,
    ]);
    if (code !== 0) throw new Error(`playwright ${args.join(' ')}\n${out}${error}`);
    return out.split('\n').filter((line) => line.startsWith('  ['));
}

/* The same for every shard of `total`, as CI's jobs ask for theirs. */
async function shards(suite: string, total: number, ...part: string[]) {
    const lists = Array.from({ length: total }, async (_, index) => {
        const ask = Bun.spawnSync(
            ['bun', 'scripts/e2e-shard.ts', suite, String(index + 1), String(total), ...part],
            { stderr: 'pipe' },
        );
        if (!ask.success) throw new Error(ask.stderr.toString());
        return listed(`--project=${suite}`, ask.stdout.toString().trim());
    });
    return (await Promise.all(lists)).flat();
}

describe('the browser suites in CI', () => {
    test('a pull request’s Macs and Linux machines run every WebKit test, each once', async () => {
        const [whole, macs, linux] = await Promise.all([
            listed('--project=webkit'),
            shards('webkit', 4, 'mac'),
            shards('webkit', 5, 'linux'),
        ]);
        expect(linux).not.toHaveLength(0);
        expect([...macs, ...linux].sort()).toEqual(whole.sort());
    }, 60_000);

    test.each([
        ['webkit', 5],
        ['chromium', 10],
    ])(
        'the shards of %s run every test, each once',
        async (suite, total) => {
            const [whole, split] = await Promise.all([
                listed(`--project=${suite}`),
                shards(suite, total),
            ]);
            expect(split.sort()).toEqual(whole.sort());
        },
        60_000,
    );

    // Another version's image has another WebKit, or none this Playwright finds.
    test('WebKit for Linux comes from the image of the Playwright installed', () => {
        const images = [
            ...workflow.matchAll(
                /mcr\.microsoft\.com\/playwright:v([\d.]+)-noble@sha256:[0-9a-f]{64}/g,
            ),
        ];
        expect(images.map(([, version]) => version)).toEqual([
            manifest.devDependencies['@playwright/test'],
        ]);
    });
});
