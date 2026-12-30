import {
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CopyObjectCommand,
    CreateMultipartUploadCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListMultipartUploadsCommand,
    ListObjectVersionsCommand,
    ListObjectsV2Command,
    ListPartsCommand,
    NoSuchUpload,
    NotFound,
    PutObjectCommand,
    S3Client,
    S3ServiceException,
    type StorageClass,
    UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash, createHmac } from 'node:crypto';
import {
    evidenceConfigured,
    replicaConfigured,
    storageEnv,
    storageEvidenceEnv,
    storageReplicaEnv,
} from '@hushos/env/storage';
import type { PartHeader } from './api';

/*
 * The object store, through the S3 API every candidate speaks: Garage locally, R2
 * hosted, B2 as the replica. Object keys carry no information ("ws/{ws}/{object}")
 * and the store only ever holds ciphertext. Nothing here knows about the tree.
 *
 * Every part URL is signed with the exact Content-Length the server derived from
 * the plaintext size, so the store refuses a part of any other length; the
 * reservation bounds what the store accepts, not only what the database admits.
 */

export type StoreConfig = {
    /* The endpoint presigned URLs name: what a browser can reach. */
    endpoint: string;
    /* Where this process reaches the store, when that is a different address (Compose's `garage`). */
    internalEndpoint?: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
};

export type ObjectStore = ReturnType<typeof createObjectStore>;
/* `checksum`: the SHA-256 the store has of it, Base64, where it was sent with one; the store wants it said at the end. */
export type StoredPart = { partNumber: number; etag: string; size: number; checksum?: string };
type StoreHandle = { client: S3Client; bucket: string };

/* A copy moves in parts of this size: held in memory one at a time, above the 5 MiB minimum and well under any single-put limit. */
export const COPY_PART_SIZE = 64 * 1024 * 1024;

export function objectKey(workspaceId: string, objectId: string) {
    return `ws/${workspaceId}/${objectId}`;
}

/*
 * The object's bytes are still at the store, though it was told to delete them. Whoever asked must not
 * write down that they are gone. It names the store's answer, and what an operator can do about it.
 */
export class NotDeleted extends Error {
    override name = 'NotDeleted';
}
const LISTS_NO_VERSIONS =
    'The store only hid the object, and does not let these credentials list its versions, so its bytes are still there. They need the right to: listFiles on Backblaze, s3:ListBucketVersions on AWS.';
const said = (error: S3ServiceException) => `${error.name}, ${error.$metadata.httpStatusCode}`;

const hashed = (text: string) => createHash('sha256').update(text).digest('hex');
const keyed = (key: string | Buffer, text: string) =>
    createHmac('sha256', key).update(text).digest();
const escaped = (text: string) =>
    encodeURIComponent(text).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
/*
 * The address of a part signed anew with `headers` among what is signed, so that a PUT without one of them, or with
 * another value, is refused. The SDK's own can't be brought to it: it moves such headers into the address, where no
 * store compares them with the bytes, and replaces a payload hash. AWS Signature Version 4, in the query.
 */
function signedWith(
    address: string,
    length: number,
    headers: readonly PartHeader[],
    { secretAccessKey, region }: StoreConfig,
) {
    const url = new URL(address);
    const all = new Map([
        ['host', url.host],
        ['content-length', String(length)],
        ...headers.map(({ name, value }) => [name, value] as const),
    ]);
    const names = [...all.keys()].sort();
    const query = url.searchParams;
    query.delete('X-Amz-Signature');
    query.set('X-Amz-SignedHeaders', names.join(';'));
    const params = [...query]
        .map(([name, value]) => `${escaped(name)}=${escaped(value)}`)
        .sort()
        .join('&');
    const request = [
        'PUT',
        url.pathname,
        params,
        ...names.map((name) => `${name}:${all.get(name)}`),
        '',
        names.join(';'),
        'UNSIGNED-PAYLOAD',
    ].join('\n');
    const date = query.get('X-Amz-Date')!;
    const scope = [date.slice(0, 8), region, 's3', 'aws4_request'];
    const key = scope.reduce<string | Buffer>(keyed, `AWS4${secretAccessKey}`);
    const text = ['AWS4-HMAC-SHA256', date, scope.join('/'), hashed(request)].join('\n');
    url.search = '';
    return `${url.href}?${params}&X-Amz-Signature=${keyed(key, text).toString('hex')}`;
}

export function createObjectStore(config: StoreConfig) {
    const clientFor = (endpoint: string) =>
        new S3Client({
            endpoint,
            region: config.region,
            forcePathStyle: config.forcePathStyle,
            credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
            },
            // R2 rejects the SDK's default CRC checksums on presigned and
            // multipart requests; the object is verified by size and by decryption.
            requestChecksumCalculation: 'WHEN_REQUIRED',
            responseChecksumValidation: 'WHEN_REQUIRED',
        });
    // The server talks to the store at the internal address; a signature names the
    // host the browser will use, so presigned URLs come from a client on the public one.
    const client = clientFor(config.internalEndpoint ?? config.endpoint);
    const signer = config.internalEndpoint ? clientFor(config.endpoint) : client;
    const Bucket = config.bucket;

    /* `onHidden`: nothing is there, as what was is hidden under a marker, which the store may say. */
    async function head(key: string, abortSignal?: AbortSignal, onHidden?: () => never) {
        try {
            const result = await client.send(new HeadObjectCommand({ Bucket, Key: key }), {
                abortSignal,
            });
            return { size: result.ContentLength ?? 0, etag: result.ETag };
        } catch (error) {
            if (error instanceof NotFound || statusOf(error) === 404) {
                if (isUnderMarker(error)) onHidden?.();
                return null;
            }
            throw error;
        }
    }

    // R2 and Garage answer 501 (not implemented): they keep no versions, and aren't asked again.
    let listsVersions = true;
    // Seen to hide what it is told to delete. That is how the bucket is, whatever these credentials may
    // list and under which prefix, so only a restart forgets it.
    let hides = false;

    /*
     * A page of the versions of what is under `prefix`, markers included. `none` at a store that knows no
     * such listing; `refused` where these credentials may not ask, and there may be versions all the same.
     */
    async function versions(prefix: string, after?: string, abortSignal?: AbortSignal) {
        if (!listsVersions) return 'none';
        try {
            const page = await client.send(
                new ListObjectVersionsCommand({
                    Bucket,
                    Prefix: prefix,
                    KeyMarker: after,
                    MaxKeys: 1000,
                }),
                { abortSignal },
            );
            const entries = (marker: boolean, list: typeof page.DeleteMarkers) =>
                (list ?? []).flatMap(({ Key, VersionId, IsLatest, LastModified }) =>
                    Key && VersionId
                        ? [
                              {
                                  key: Key,
                                  id: VersionId,
                                  marker,
                                  latest: IsLatest === true,
                                  modifiedAt: LastModified ?? null,
                              },
                          ]
                        : [],
                );
            return {
                entries: [...entries(false, page.Versions), ...entries(true, page.DeleteMarkers)],
                next: page.IsTruncated ? page.NextKeyMarker : undefined,
            };
        } catch (error) {
            const status = statusOf(error);
            if (status === 501) {
                listsVersions = false;
                return 'none';
            }
            if (status === 400 || status === 403 || status === 405) return 'refused';
            // A fault.
            throw error;
        }
    }

    /*
     * Deletes by name alone, for a store whose versions can't be listed. One that keeps them says so in
     * its answer: it put a marker over the object. That is remembered, or every try would add another.
     */
    async function deleteByName(key: string, abortSignal?: AbortSignal) {
        if (!hides) {
            const { DeleteMarker } = await client.send(
                new DeleteObjectCommand({ Bucket, Key: key }),
                { abortSignal },
            );
            if (!DeleteMarker) return;
            hides = true;
        }
        throw new NotDeleted(LISTS_NO_VERSIONS);
    }

    return {
        bucket: Bucket,
        client,

        /* `sha256`: its parts come with a SHA-256 checksum, which some stores want to know from the start. */
        async createMultipart(
            key: string,
            abortSignal?: AbortSignal,
            { sha256 = false }: { sha256?: boolean } = {},
        ) {
            const result = await client.send(
                new CreateMultipartUploadCommand({
                    Bucket,
                    Key: key,
                    ...(sha256 && { ChecksumAlgorithm: 'SHA256' as const }),
                }),
                { abortSignal },
            );
            if (!result.UploadId) throw new Error('The store returned no upload id.');
            return result.UploadId;
        },

        /*
         * A PUT URL for one part, valid only for a body of exactly `length` bytes, and only with these headers as
         * they are here. `internal`: for this process, not for a browser.
         */
        async presignPart(
            key: string,
            uploadId: string,
            partNumber: number,
            length: number,
            ttl: number,
            { headers = [], internal = false }: { headers?: PartHeader[]; internal?: boolean } = {},
        ) {
            const url = await getSignedUrl(
                internal ? client : signer,
                new UploadPartCommand({
                    Bucket,
                    Key: key,
                    UploadId: uploadId,
                    PartNumber: partNumber,
                    ContentLength: length,
                }),
                { expiresIn: ttl, signableHeaders: new Set(['content-length']) },
            );
            return headers.length ? signedWith(url, length, headers, config) : url;
        },

        async listParts(key: string, uploadId: string, abortSignal?: AbortSignal) {
            const parts: StoredPart[] = [];
            let marker: string | undefined;
            try {
                do {
                    const page = await client.send(
                        new ListPartsCommand({
                            Bucket,
                            Key: key,
                            UploadId: uploadId,
                            PartNumberMarker: marker,
                            MaxParts: 1000,
                        }),
                        { abortSignal },
                    );
                    for (const part of page.Parts ?? [])
                        if (part.PartNumber && part.ETag)
                            parts.push({
                                partNumber: part.PartNumber,
                                etag: part.ETag,
                                size: part.Size ?? 0,
                                ...(part.ChecksumSHA256 && { checksum: part.ChecksumSHA256 }),
                            });
                    // Where the store doesn't say from where on, from the last part it listed.
                    const next = page.NextPartNumberMarker ?? page.Parts?.at(-1)?.PartNumber;
                    if (page.IsTruncated && !(Number(next) > Number(marker ?? 0)))
                        throw new Error('The store’s list of an upload’s parts doesn’t go on.');
                    marker = page.IsTruncated ? String(next) : undefined;
                } while (marker);
            } catch (error) {
                if (error instanceof NoSuchUpload) return null;
                throw error;
            }
            return parts;
        },

        /*
         * Finishes the multipart upload and returns the stored size. `NoSuchUpload`
         * with the object present is a retry after an earlier success and is treated
         * as one; without the object it is reported as null.
         */
        async completeMultipart(
            key: string,
            uploadId: string,
            parts: Omit<StoredPart, 'size'>[],
            abortSignal?: AbortSignal,
        ) {
            try {
                await client.send(
                    new CompleteMultipartUploadCommand({
                        Bucket,
                        Key: key,
                        UploadId: uploadId,
                        MultipartUpload: {
                            Parts: parts.map((part) => ({
                                PartNumber: part.partNumber,
                                ETag: part.etag,
                                ChecksumSHA256: part.checksum,
                            })),
                        },
                    }),
                    { abortSignal },
                );
            } catch (error) {
                if (!(error instanceof NoSuchUpload)) throw error;
            }
            return head(key, abortSignal);
        },

        async abortMultipart(key: string, uploadId: string, abortSignal?: AbortSignal) {
            try {
                await client.send(
                    new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId: uploadId }),
                    { abortSignal },
                );
            } catch (error) {
                if (!(error instanceof NoSuchUpload)) throw error;
            }
        },

        /*
         * One page of the uploads begun under `prefix` and neither completed nor aborted, after
         * `marker`, with when each began.
         */
        async listUploads(
            prefix: string,
            marker?: { key?: string; uploadId?: string },
            abortSignal?: AbortSignal,
        ) {
            const page = await client.send(
                new ListMultipartUploadsCommand({
                    Bucket,
                    Prefix: prefix,
                    KeyMarker: marker?.key,
                    UploadIdMarker: marker?.uploadId,
                    MaxUploads: 1000,
                }),
                { abortSignal },
            );
            return {
                uploads: (page.Uploads ?? []).flatMap(({ Key, UploadId, Initiated }) =>
                    Key && UploadId
                        ? [{ key: Key, uploadId: UploadId, begunAt: Initiated ?? null }]
                        : [],
                ),
                // Garage names the key alone.
                next: page.IsTruncated
                    ? { key: page.NextKeyMarker, uploadId: page.NextUploadIdMarker }
                    : undefined,
            };
        },

        head,

        presignGet(key: string, ttl: number) {
            return getSignedUrl(signer, new GetObjectCommand({ Bucket, Key: key }), {
                expiresIn: ttl,
            });
        },

        /*
         * Deletes the object for good. A store that keeps versions (Backblaze always, AWS where it is
         * turned on) only hides what is deleted by name, so every version and marker of this very key
         * is deleted by its id. Deleting what isn't there does nothing. NotDeleted when bytes stay.
         */
        async delete(key: string, abortSignal?: AbortSignal) {
            for (let look = 0; look < 10; look++) {
                const page = await versions(key, undefined, abortSignal);
                if (typeof page === 'string') return deleteByName(key, abortSignal);
                const kept = page.entries.filter((entry) => entry.key === key);
                if (!kept.length) {
                    // Gone, unless the store ignored that versions were asked for: then the object is
                    // there all the same, or the answer says that it is hidden.
                    const there = await head(key, abortSignal, () => {
                        throw new NotDeleted(LISTS_NO_VERSIONS);
                    }).catch((error: unknown) => {
                        if (statusOf(error) === 403) return null;
                        throw error;
                    });
                    return there ? deleteByName(key, abortSignal) : undefined;
                }
                for (const { id } of kept) {
                    // All there is in a bucket that keeps no versions: deleting it by name takes no
                    // further right. If that left a marker, the next look finds it.
                    const only = kept.length === 1 && id === 'null' && look === 0;
                    try {
                        await client.send(
                            new DeleteObjectCommand({
                                Bucket,
                                Key: key,
                                VersionId: only ? undefined : id,
                            }),
                            { abortSignal },
                        );
                    } catch (error) {
                        if (!(error instanceof S3ServiceException)) throw error;
                        if (![400, 401, 403, 409].includes(statusOf(error) ?? 0)) throw error;
                        throw new NotDeleted(
                            `The store refused to delete the object for good (${said(error)}). Its credentials need the right to (deleteFiles on Backblaze, s3:DeleteObjectVersion on AWS), and Object Lock must not hold it.`,
                            { cause: error },
                        );
                    }
                }
            }
            throw new NotDeleted('The store still lists the object after it was deleted.');
        },

        /*
         * Deletes by name, and leaves a store that keeps versions what it makes of that. Only for the
         * evidence store, where Object Lock is advised and refuses more than that until it ends.
         */
        async deleteLatest(key: string) {
            await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
        },

        /*
         * A page of the keys under `prefix` after `after` that were deleted by name in a store that
         * keeps versions, so that their bytes are still there, and since when. `none` and `refused` as
         * above.
         */
        async listHidden(prefix: string, after: string | null) {
            const page = await versions(prefix, after ?? undefined);
            if (typeof page === 'string') return page;
            return {
                hidden: page.entries.filter((entry) => entry.marker && entry.latest),
                next: page.next,
            };
        },

        /*
         * One page of keys under `prefix` after `startAfter`, in key order, with
         * when the store last wrote each and its size; used by the orphan sweep and the count of what
         * is left at the replica, and nothing else.
         */
        async list(prefix: string, startAfter: string | null, max = 1000) {
            const page = await client.send(
                new ListObjectsV2Command({
                    Bucket,
                    Prefix: prefix,
                    StartAfter: startAfter ?? undefined,
                    MaxKeys: max,
                }),
            );
            return {
                objects: (page.Contents ?? []).flatMap((entry) =>
                    entry.Key
                        ? [
                              {
                                  key: entry.Key,
                                  modifiedAt: entry.LastModified ?? null,
                                  size: entry.Size ?? 0,
                              },
                          ]
                        : [],
                ),
                truncated: Boolean(page.IsTruncated),
            };
        },

        /* Rewrites an object into another storage class in place; the bytes never change. */
        async setStorageClass(key: string, storageClass: string) {
            await client.send(
                new CopyObjectCommand({
                    Bucket,
                    Key: key,
                    CopySource: `/${Bucket}/${encodeURIComponent(key).replaceAll('%2F', '/')}`,
                    StorageClass: storageClass as StorageClass,
                    MetadataDirective: 'COPY',
                }),
            );
        },

        /*
         * Copies an object from another store into this one; used by the evidence copy
         * alone (the replica's copies, both ways, are copy-object.ts's).
         * Up to one part's worth is read whole, so a
         * digest can go with it; anything larger goes over as a multipart upload,
         * one range of the source per part, each with its own digest. A verified
         * copy sends those SHA-256 digests as headers, which every store accepts
         * and a bucket under Object Lock (Backblaze) refuses to do without;
         * clients here compute no checksums of their own, since R2 rejects the
         * SDK's streamed ones.
         */
        async copyFrom(
            source: StoreHandle,
            key: string,
            targetKey = key,
            {
                verified = false,
                partSize = COPY_PART_SIZE,
                each,
            }: {
                verified?: boolean;
                partSize?: number;
                /* Told of what goes over, piece by piece in order. */
                each?: (bytes: Uint8Array) => void;
            } = {},
        ) {
            const head = await source.client.send(
                new HeadObjectCommand({ Bucket: source.bucket, Key: key }),
            );
            const size = head.ContentLength ?? 0;
            const read = async (from: number, to: number) => {
                const object = await source.client.send(
                    new GetObjectCommand({
                        Bucket: source.bucket,
                        Key: key,
                        Range: `bytes=${from}-${to}`,
                    }),
                );
                if (!object.Body) throw new Error('The source object has no body.');
                return object.Body.transformToByteArray();
            };
            const digest = (bytes: Uint8Array) =>
                verified ? createHash('sha256').update(bytes).digest('base64') : undefined;
            if (size <= partSize) {
                const bytes = await read(0, Math.max(size - 1, 0));
                each?.(bytes);
                await client.send(
                    new PutObjectCommand({
                        Bucket,
                        Key: targetKey,
                        Body: bytes,
                        ContentLength: bytes.byteLength,
                        ChecksumSHA256: digest(bytes),
                    }),
                );
                return;
            }
            const uploadId = await this.createMultipart(targetKey);
            try {
                const parts: { partNumber: number; etag: string; checksum?: string }[] = [];
                for (let from = 0, partNumber = 1; from < size; from += partSize, partNumber++) {
                    const bytes = await read(from, Math.min(from + partSize, size) - 1);
                    each?.(bytes);
                    const checksum = digest(bytes);
                    const part = await client.send(
                        new UploadPartCommand({
                            Bucket,
                            Key: targetKey,
                            UploadId: uploadId,
                            PartNumber: partNumber,
                            Body: bytes,
                            ContentLength: bytes.byteLength,
                            ChecksumSHA256: checksum,
                        }),
                    );
                    if (!part.ETag) throw new Error('The store returned no part tag.');
                    parts.push({ partNumber, etag: part.ETag, checksum });
                }
                await client.send(
                    new CompleteMultipartUploadCommand({
                        Bucket,
                        Key: targetKey,
                        UploadId: uploadId,
                        MultipartUpload: {
                            Parts: parts.map((part) => ({
                                PartNumber: part.partNumber,
                                ETag: part.etag,
                                ChecksumSHA256: part.checksum,
                            })),
                        },
                    }),
                );
            } catch (error) {
                await this.abortMultipart(targetKey, uploadId).catch(() => undefined);
                throw error;
            }
        },
    };
}

function statusOf(error: unknown) {
    return error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
}

/* A 404 of a store that keeps versions, for what was deleted by name. */
function isUnderMarker(error: unknown) {
    return (
        error instanceof S3ServiceException &&
        error.$response?.headers['x-amz-delete-marker'] === 'true'
    );
}

let primary: ObjectStore | undefined;
export function primaryStore() {
    primary ??= createObjectStore({
        endpoint: storageEnv.STORAGE_ENDPOINT,
        internalEndpoint: storageEnv.STORAGE_INTERNAL_ENDPOINT,
        region: storageEnv.STORAGE_REGION,
        bucket: storageEnv.STORAGE_BUCKET,
        accessKeyId: storageEnv.STORAGE_ACCESS_KEY_ID,
        secretAccessKey: storageEnv.STORAGE_SECRET_ACCESS_KEY,
        forcePathStyle: storageEnv.STORAGE_FORCE_PATH_STYLE,
    });
    return primary;
}

let replica: ObjectStore | null | undefined;
/* Null when no replica is configured; the worker says so once at start. */
export function replicaStore() {
    if (replica !== undefined) return replica;
    if (!replicaConfigured()) return (replica = null);
    const env = storageReplicaEnv;
    replica = createObjectStore({
        endpoint: env.STORAGE_REPLICA_ENDPOINT!,
        region: env.STORAGE_REPLICA_REGION ?? 'auto',
        bucket: env.STORAGE_REPLICA_BUCKET!,
        accessKeyId: env.STORAGE_REPLICA_ACCESS_KEY_ID!,
        secretAccessKey: env.STORAGE_REPLICA_SECRET_ACCESS_KEY!,
        forcePathStyle: env.STORAGE_REPLICA_FORCE_PATH_STYLE,
    });
    return replica;
}

let evidence: ObjectStore | null | undefined;
/* Null when no evidence bucket is configured; the worker says so once at start. */
export function evidenceStore() {
    if (evidence !== undefined) return evidence;
    if (!evidenceConfigured()) return (evidence = null);
    const env = storageEvidenceEnv;
    evidence = createObjectStore({
        endpoint: env.STORAGE_EVIDENCE_ENDPOINT!,
        region: env.STORAGE_EVIDENCE_REGION ?? 'auto',
        bucket: env.STORAGE_EVIDENCE_BUCKET!,
        accessKeyId: env.STORAGE_EVIDENCE_ACCESS_KEY_ID!,
        secretAccessKey: env.STORAGE_EVIDENCE_SECRET_ACCESS_KEY!,
        forcePathStyle: env.STORAGE_EVIDENCE_FORCE_PATH_STYLE,
    });
    return evidence;
}
