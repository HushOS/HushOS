import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createObjectStore } from '../src/storage';

/*
 * A store that keeps versions, as Backblaze always does and AWS where it is turned on, which the local
 * Garage can't: as far as a deletion goes, from the providers' own pages. Deleting by name puts a marker
 * over the object, deleting by id takes that version away, and a request it refuses is answered as they
 * answer. In memory, for one test at a time, and with no check of who asks.
 */
export type Entry = { id: string; marker: boolean; body: Buffer; at: Date };

export async function versionedStore() {
    // The newest first.
    const kept = new Map<string, Entry[]>();
    const rules = {
        /* `null` is what AWS calls the one version in a bucket that keeps none. */
        keeps: true,
        /* No store is known that answers `as a plain listing`, as one that ignores the question would. */
        lists: 'yes' as 'yes' | 'refused' | 'unknown' | 'as a plain listing',
        /* Where the right to list versions differs by prefix, as a policy at AWS can make it. */
        refuses: (_prefix: string) => false,
        /* Whether a version may be deleted by its id: a right of its own, or Object Lock. */
        locked: (_key: string) => false,
    };
    let last = 0;
    const deletions: { key: string; id: string | null }[] = [];

    const xml = (to: ServerResponse, status: number, body: string) =>
        to.writeHead(status, { 'content-type': 'application/xml' }).end(body);
    const refuse = (to: ServerResponse, status: number, code: string) =>
        xml(to, status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);

    const server = createServer((request, response) => {
        const url = new URL(request.url!, 'http://store');
        const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const entries = kept.get(key) ?? [];
            const add = (marker: boolean, body: Buffer) => {
                const id = rules.keeps ? `v${++last}` : 'null';
                const rest = rules.keeps ? entries : [];
                kept.set(key, [{ id, marker, body, at: new Date() }, ...rest]);
                return id;
            };
            if (!key) return list(url, response);
            switch (request.method) {
                case 'PUT':
                    add(false, Buffer.concat(chunks));
                    return response.writeHead(200, { etag: '"x"' }).end();
                case 'DELETE': {
                    const id = url.searchParams.get('versionId');
                    deletions.push({ key, id });
                    if (id !== null) {
                        if (rules.locked(key)) return refuse(response, 403, 'AccessDenied');
                        const rest = entries.filter((entry) => entry.id !== id);
                        if (rest.length) kept.set(key, rest);
                        else kept.delete(key);
                        return response.writeHead(204).end();
                    }
                    if (!rules.keeps) {
                        kept.delete(key);
                        return response.writeHead(204).end();
                    }
                    const marker = add(true, Buffer.alloc(0));
                    return response
                        .writeHead(204, {
                            'x-amz-delete-marker': 'true',
                            'x-amz-version-id': marker,
                        })
                        .end();
                }
                default: {
                    const [current] = entries;
                    if (!current) return response.writeHead(404).end();
                    if (current.marker)
                        return response.writeHead(404, { 'x-amz-delete-marker': 'true' }).end();
                    const etag = `"${createHash('md5').update(current.body).digest('hex')}"`;
                    response.writeHead(200, { etag, 'content-length': current.body.length });
                    return response.end(request.method === 'HEAD' ? undefined : current.body);
                }
            }
        });
    });

    function list(url: URL, response: ServerResponse) {
        if (!url.searchParams.has('versions')) return refuse(response, 501, 'NotImplemented');
        const prefix = url.searchParams.get('prefix') ?? '';
        if (rules.lists === 'refused' || rules.refuses(prefix))
            return refuse(response, 403, 'AccessDenied');
        if (rules.lists === 'unknown') return refuse(response, 501, 'NotImplemented');
        const after = url.searchParams.get('key-marker') ?? '';
        const keys = [...kept.keys()].filter((key) => key.startsWith(prefix) && key > after).sort();
        if (rules.lists === 'as a plain listing')
            return xml(
                response,
                200,
                `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join('')}</ListBucketResult>`,
            );
        // A key at a time, so that a caller has to turn the page.
        const [key] = keys;
        const entries = (key === undefined ? [] : kept.get(key)!).map(
            ({ id, marker, at }, index) => {
                const name = marker ? 'DeleteMarker' : 'Version';
                return `<${name}><Key>${key}</Key><VersionId>${id}</VersionId><IsLatest>${index === 0}</IsLatest><LastModified>${at.toISOString()}</LastModified></${name}>`;
            },
        );
        const more = keys.length > 1;
        xml(
            response,
            200,
            `<ListVersionsResult><IsTruncated>${more}</IsTruncated>${more ? `<NextKeyMarker>${key}</NextKeyMarker>` : ''}${entries.join('')}</ListVersionsResult>`,
        );
    }

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const connect = () =>
        createObjectStore({
            endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
            region: 'us-east-1',
            bucket: 'kept',
            accessKeyId: 'test',
            secretAccessKey: 'test',
            forcePathStyle: true,
        });
    let store = connect();
    return {
        get store() {
            return store;
        },
        /* The same store to a worker that was started again, and remembers nothing. */
        restarted() {
            store.client.destroy();
            store = connect();
        },
        kept,
        rules,
        deletions,
        close() {
            store.client.destroy();
            server.closeAllConnections();
            return new Promise((resolve) => server.close(resolve));
        },
    };
}
