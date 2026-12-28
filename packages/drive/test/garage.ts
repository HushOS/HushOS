import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createObjectStore } from '../src/storage';

/*
 * Buckets of a test's own on the local Garage (`bun run infra:up`), for what only a real store can
 * answer. Their names are random, nothing else is ever emptied, and a store that isn't local is
 * refused.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function setting(name: string) {
    const line = readFileSync(`${ROOT}.env`, 'utf8')
        .split(/\r?\n/)
        .find((entry) => entry.startsWith(`${name}=`));
    return line?.slice(name.length + 1).replace(/^["']|["']$/g, '');
}

function garage(...args: string[]) {
    try {
        return execFileSync(
            'docker',
            // prettier-ignore
            ['compose', '-f', 'compose.yaml', '-f', 'compose.dev.yaml', 'exec', '-T', 'garage', '/garage', 'bucket', ...args],
            { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
    } catch (error) {
        const said = String((error as { stderr?: unknown }).stderr ?? error).slice(-500);
        throw new Error(`These tests need the local Garage: bun run infra:up.\n${said}`, {
            cause: error,
        });
    }
}

export function makeBucket() {
    const endpoint = setting('STORAGE_ENDPOINT') || 'http://127.0.0.1:9000';
    if (!['localhost', '127.0.0.1'].includes(new URL(endpoint).hostname))
        throw new Error('The store tests need a local store: STORAGE_ENDPOINT names another.');
    const bucket = `hushos-test-${randomBytes(8).toString('hex')}`;
    const accessKeyId = setting('STORAGE_ACCESS_KEY_ID') || 'hushos-drive';
    garage('create', bucket);
    garage('allow', '--read', '--write', '--owner', bucket, '--key', accessKeyId);
    const config = {
        region: setting('STORAGE_REGION') || 'us-east-1',
        bucket,
        accessKeyId,
        secretAccessKey: setting('STORAGE_SECRET_ACCESS_KEY') ?? '',
        forcePathStyle: true,
    };
    const store = createObjectStore({ ...config, endpoint });
    return {
        store,
        endpoint,
        /* The same bucket through another address, such as a proxy of the test's. */
        through: (address: string) => createObjectStore({ ...config, endpoint: address }),
        /* Garage refuses to delete a bucket that holds objects or unfinished uploads. */
        async remove() {
            garage('cleanup-incomplete-uploads', '--older-than', '0s', bucket);
            for (;;) {
                const { objects } = await store.list('', null, 100);
                if (!objects.length) break;
                for (const { key } of objects) await store.delete(key);
            }
            garage('delete', '--yes', bucket);
        },
    };
}
