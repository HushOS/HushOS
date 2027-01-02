import { lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { S3Client, SQL } from 'bun';
import { expect, type Page } from '@playwright/test';
import { e2eDatabase } from './helpers';

/*
 * The search for plaintext that the specs of the file tools, the archives and the image editor end with: the
 * canaries their files carry are in no stored object of the account's workspace, and in no IndexedDB, Cache
 * Storage, private file system or file of the browser's.
 */

/* The bucket the server under test stores into. */
export function storage() {
    return new S3Client({
        endpoint: process.env.STORAGE_ENDPOINT || 'http://127.0.0.1:9000',
        region: process.env.STORAGE_REGION || 'us-east-1',
        accessKeyId: process.env.STORAGE_ACCESS_KEY_ID || 'hushos-drive',
        secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
        bucket: process.env.E2E_STORAGE_BUCKET ?? process.env.STORAGE_BUCKET,
    });
}

/* The workspace of the file or folder `name`, from its row in the list `page` shows. */
export async function workspaceOf(page: Page, name: string) {
    const row = page
        .locator('[data-node-id]')
        .filter({ has: page.getByText(name, { exact: true }) });
    const id = await row.getAttribute('data-node-id');
    const database = new SQL(e2eDatabase().url);
    try {
        const [node] = await database`select workspace_id from drive_nodes where id = ${id}`;
        return node.workspace_id as string;
    } finally {
        await database.close();
    }
}

const PROBE = 'hushos-canary-probe';

/* Where the page's own storage holds any of `canaries`, byte for byte. */
function inBrowser(page: Page, canaries: Buffer[]) {
    return page.evaluate(
        async (needles) => {
            const hits: string[] = [];
            const holds = (data: ArrayBuffer | ArrayBufferView) => {
                const bytes =
                    data instanceof ArrayBuffer
                        ? new Uint8Array(data)
                        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                return needles.some((needle) => {
                    outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
                        for (let j = 0; j < needle.length; j++)
                            if (bytes[i + j] !== needle[j]) continue outer;
                        return true;
                    }
                    return false;
                });
            };
            // A string holds bytes as code points 0 to 255, as a page that kept them in one would.
            const asText = needles.map((needle) => String.fromCharCode(...needle));
            const visit = async (value: unknown, where: string, depth = 0): Promise<void> => {
                if (depth > 8 || value === null || value === undefined) return;
                if (typeof value === 'string') {
                    if (asText.some((needle) => value.includes(needle))) hits.push(where);
                } else if (value instanceof Blob) {
                    if (holds(await value.arrayBuffer())) hits.push(where);
                } else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
                    if (holds(value)) hits.push(where);
                } else if (typeof value === 'object')
                    for (const inner of Object.values(value as Record<string, unknown>))
                        await visit(inner, where, depth + 1);
            };
            for (const info of await indexedDB.databases()) {
                if (!info.name) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(info.name!);
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                for (const store of db.objectStoreNames) {
                    const values = await new Promise<unknown[]>((resolve, reject) => {
                        const request = db.transaction(store).objectStore(store).getAll();
                        request.onsuccess = () => resolve(request.result);
                        request.onerror = () => reject(request.error);
                    });
                    for (const value of values) await visit(value, `idb ${info.name}/${store}`);
                }
                db.close();
            }
            for (const name of await caches.keys()) {
                const cache = await caches.open(name);
                for (const request of await cache.keys()) {
                    const response = await cache.match(request);
                    if (response && holds(await response.arrayBuffer()))
                        hits.push(`cache ${name} ${request.url}`);
                }
            }
            const walk = async (dir: FileSystemDirectoryHandle, path: string) => {
                for await (const [name, handle] of (
                    dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }
                ).entries()) {
                    if (handle.kind === 'directory')
                        await walk(handle as FileSystemDirectoryHandle, `${path}/${name}`);
                    else if (
                        holds(
                            await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer(),
                        )
                    )
                        hits.push(`opfs ${path}/${name}`);
                }
            };
            // WebKit in an automated, ephemeral profile has no private file system to open: nothing to scan there.
            const root = await navigator.storage.getDirectory().catch(() => null);
            if (root) await walk(root, '');
            return hits;
        },
        canaries.map((canary) => [...canary]),
    );
}

/* `canary` put where inBrowser() looks; where it was put, as inBrowser() names it. */
function plant(page: Page, canary: Buffer) {
    return page.evaluate(
        async ({ bytes, name }) => {
            const planted = new Uint8Array(bytes);
            await new Promise<void>((resolve, reject) => {
                const request = indexedDB.open(name);
                request.onupgradeneeded = () => request.result.createObjectStore('probe');
                request.onsuccess = () => {
                    const tx = request.result.transaction('probe', 'readwrite');
                    tx.objectStore('probe').put({ bytes: planted }, 'one');
                    tx.oncomplete = () => (request.result.close(), resolve());
                    tx.onerror = () => reject(tx.error);
                };
                request.onerror = () => reject(request.error);
            });
            const url = new URL(`/${name}`, location.origin).href;
            await (await caches.open(name)).put(url, new Response(planted));
            const places = [`idb ${name}/probe`, `cache ${name} ${url}`];
            const root = await navigator.storage.getDirectory().catch(() => null);
            if (root) {
                const file = await root.getFileHandle(name, { create: true });
                const writable = await file.createWritable();
                await writable.write(planted);
                await writable.close();
                places.push(`opfs /${name}`);
            }
            return places;
        },
        { bytes: [...canary], name: PROBE },
    );
}

function unplant(page: Page) {
    return page.evaluate(async (name) => {
        await new Promise((resolve) => {
            const request = indexedDB.deleteDatabase(name);
            request.onsuccess = request.onerror = request.onblocked = resolve;
        });
        await caches.delete(name);
        const root = await navigator.storage.getDirectory().catch(() => null);
        await root?.removeEntry(name).catch(() => {});
    }, PROBE);
}

/* The files under `dir` that hold any of `canaries`. */
function onDisk(dir: string, canaries: Buffer[]) {
    const hits: string[] = [];
    const scan = (dir: string) => {
        let names: string[] = [];
        try {
            names = readdirSync(dir);
        } catch {
            return;
        }
        for (const name of names) {
            const path = join(dir, name);
            try {
                const info = lstatSync(path);
                if (info.isDirectory()) scan(path);
                else if (info.isFile()) {
                    const bytes = readFileSync(path);
                    if (canaries.some((canary) => bytes.includes(canary))) hits.push(path);
                }
            } catch {
                // Gone meanwhile (the browser's own temporary files).
            }
        }
    };
    scan(dir);
    return hits;
}

/*
 * `canaries` are nowhere they may not be, after what a spec did with files that carry them: read every object of
 * `workspace` in the store, `page`'s own storage, and the browser's files in `profile` (a Blob paged out would
 * land there; a spec keeps its downloads elsewhere). `objects`: how many versions the workspace has at least, so
 * an empty store never passes for a clean one.
 */
export async function noPlaintext({
    page,
    workspace,
    profile,
    canaries,
    objects,
}: {
    page: Page;
    workspace: string;
    profile: string;
    canaries: Buffer[];
    objects: number;
}) {
    expect(await inBrowser(page, canaries)).toEqual([]);

    const database = new SQL(e2eDatabase().url);
    let keys: string[];
    try {
        const rows = await database`
            select o.object_key from drive_nodes n
            join file_versions v on v.node_id = n.id
            join drive_objects o on o.id = v.object_id
            where n.workspace_id = ${workspace} and n.purged_at is null`;
        keys = rows.map((object: { object_key: string }) => object.object_key);
        expect(keys.length).toBeGreaterThanOrEqual(objects);
    } finally {
        await database.close();
    }
    // Only this workspace's: other files' accounts upload into the same bucket meanwhile.
    const client = storage();
    const inspected = new Set<string>();
    let startAfter: string | undefined;
    for (;;) {
        const listing = await client.list({
            prefix: `ws/${workspace}/`,
            startAfter,
            maxKeys: 1000,
        });
        const contents = listing.contents ?? [];
        for (const item of contents) {
            const object = client.file(item.key);
            let bytes: Buffer;
            try {
                bytes = Buffer.from(await object.bytes());
            } catch (error) {
                // A cancelled upload's object, deleted by the server since it was listed, holds
                // nothing any more. A version's own, gone, is missing from `inspected` below.
                if (await object.exists()) throw error;
                continue;
            }
            for (const canary of canaries) expect(bytes.includes(canary), item.key).toBe(false);
            inspected.add(item.key);
        }
        if (!listing.isTruncated || contents.length === 0) break;
        startAfter = contents.at(-1)!.key;
    }
    // Every version was read, not merely enough objects.
    expect(keys.filter((key) => !inspected.has(key))).toEqual([]);

    expect(onDisk(profile, canaries)).toEqual([]);

    // Last, as the browser writes what is planted to the disk too: the search finds each canary in every place.
    for (const canary of canaries) {
        const planted = await plant(page, canary);
        try {
            expect(await inBrowser(page, canaries)).toEqual(expect.arrayContaining(planted));
        } finally {
            await unplant(page);
        }
        const probe = join(profile, `${PROBE}.bin`);
        writeFileSync(probe, canary);
        try {
            expect(onDisk(profile, canaries)).toContain(probe);
        } finally {
            rmSync(probe);
        }
    }
}
