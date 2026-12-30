import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createObjectStore } from '../src/storage';

/*
 * A store over HTTP that answers as a test says, for what no real one does on demand: enough of S3 for one small
 * upload in parts, with the address of a part held to the headers it was signed with. It checks no signature.
 */
export type SentPart = { headers: IncomingHttpHeaders; body: Buffer; sha256: boolean };
export type Refusal = { status: number; code?: string } | undefined | 'never';
export type Behaviour = {
    /* What it says to a part whose address allows its headers; nothing: it takes it. */
    part?: (part: SentPart) => Refusal;
    complete?: (asked: { xml: string; sha256: boolean }) => Refusal;
    create?: (asked: { sha256: boolean }) => Refusal;
    /* Which of these is let through: no header, or another than was signed. */
    loose?: 'missing' | 'changed';
    /* Says that it finished an upload, and has nothing. */
    loses?: boolean;
};
export const digests = (body: Buffer) => ({
    'x-amz-checksum-sha256': createHash('sha256').update(body).digest('base64'),
    'x-amz-content-sha256': createHash('sha256').update(body).digest('hex'),
    'content-md5': createHash('md5').update(body).digest('base64'),
});

export async function fakeStore(behaviour: Behaviour) {
    const uploads = new Map<string, { key: string; sha256: boolean; size: number; hash: string }>();
    const objects = new Map<string, number>();
    const seen: string[] = [];
    /* The headers each part's address was first used with: nothing else says here what was signed. */
    const signed = new Map<string, string>();
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const url = new URL(request.url!, 'http://store');
            const { searchParams: query } = url;
            const key = decodeURIComponent(url.pathname).replace(/^\/bucket\/?/, '');
            const body = Buffer.concat(chunks);
            const id = query.get('uploadId') ?? '';
            const upload = uploads.get(id);
            const say = (status: number, xml = '', headers = {}) =>
                response
                    .writeHead(status, { 'content-type': 'application/xml', ...headers })
                    .end(xml);
            const refuse = (refusal: Refusal) => {
                if (!refusal || refusal === 'never') return refusal === 'never';
                const { status, code = 'Refused' } = refusal;
                say(status, `<Error><Code>${code}</Code><Message>no</Message></Error>`);
                return true;
            };
            if (key) seen.push(key);
            switch (request.method) {
                case 'POST': {
                    if (query.has('uploads')) {
                        const sha256 = request.headers['x-amz-checksum-algorithm'] === 'SHA256';
                        if (refuse(behaviour.create?.({ sha256 }))) return;
                        const name = `u${uploads.size + objects.size + seen.length}`;
                        uploads.set(name, { key, sha256, size: 0, hash: '' });
                        return say(
                            200,
                            `<InitiateMultipartUploadResult><UploadId>${name}</UploadId></InitiateMultipartUploadResult>`,
                        );
                    }
                    if (!upload) return refuse({ status: 404, code: 'NoSuchUpload' });
                    const { sha256 } = upload;
                    if (refuse(behaviour.complete?.({ xml: body.toString(), sha256 }))) return;
                    uploads.delete(id);
                    if (!behaviour.loses) objects.set(key, upload.size);
                    return say(
                        200,
                        '<CompleteMultipartUploadResult><ETag>"e"</ETag></CompleteMultipartUploadResult>',
                    );
                }
                case 'PUT': {
                    if (!upload) return refuse({ status: 404, code: 'NoSuchUpload' });
                    const its = digests(body);
                    const names = (query.get('X-Amz-SignedHeaders') ?? '').split(';');
                    const own = names.filter((name) => name in its);
                    const said = own.map((name) => String(request.headers[name] ?? '')).join();
                    if (own.length) {
                        if (!signed.has(id)) signed.set(id, said);
                        const through = said.replaceAll(',', '') ? 'changed' : 'missing';
                        if (signed.get(id) !== said && behaviour.loose !== through)
                            return refuse({ status: 403, code: 'AccessDenied' });
                    }
                    const { sha256 } = upload;
                    if (refuse(behaviour.part?.({ headers: request.headers, body, sha256 })))
                        return;
                    Object.assign(upload, {
                        size: body.length,
                        hash: String(request.headers['x-amz-checksum-sha256'] ?? ''),
                    });
                    return say(200, '', { etag: '"e"' });
                }
                case 'GET': {
                    if (query.has('versions'))
                        return refuse({ status: 501, code: 'NotImplemented' });
                    if (!upload) return refuse({ status: 404, code: 'NoSuchUpload' });
                    const { size, hash } = upload;
                    return say(
                        200,
                        `<ListPartsResult><Part><PartNumber>1</PartNumber><ETag>"e"</ETag><Size>${size}</Size>${hash && `<ChecksumSHA256>${hash}</ChecksumSHA256>`}</Part></ListPartsResult>`,
                    );
                }
                case 'HEAD': {
                    const size = objects.get(key);
                    return size === undefined ? say(404) : say(200, '', { 'content-length': size });
                }
                case 'DELETE':
                    if (id) uploads.delete(id);
                    else objects.delete(key);
                    return say(204);
                default:
                    return refuse({ status: 501, code: 'NotImplemented' });
            }
        });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const store = createObjectStore({
        endpoint,
        region: 'auto',
        bucket: 'bucket',
        accessKeyId: 'id',
        secretAccessKey: 'secret',
        forcePathStyle: true,
    });
    return {
        store,
        seen,
        left: () => uploads.size + objects.size,
        close: async () => {
            server.closeAllConnections();
            await new Promise((done) => server.close(done));
        },
    };
}
