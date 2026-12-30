import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';

const endpoint = z.url().refine((value) => {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.search && !url.hash;
}, 'Use an http(s) endpoint URL without a query or fragment.');
const bucket = z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'Use a valid bucket name.');
const flag = z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true');

// 8 MiB parts and S3's 10,000-part ceiling put the hard cap just under 80 GiB.
const MAX_FILE_CEILING = 10_000n * 8n * 1024n * 1024n;
/*
 * What of that a file can have. Past 64 GiB an object is padded to whole GiB, and 79 are more than
 * 10,000 parts: 78, less the room for a thumbnail (64 KiB and its tag).
 */
const LARGEST_FILE = 78n * 1024n ** 3n - 65_552n;

/*
 * The primary object store, needed by the web app and the worker. Any S3-compatible
 * store works; Garage locally, R2 for the hosted service. Nothing here is optional:
 * without a store there is no Drive.
 */
export const storageEnv = createEnv({
    server: {
        STORAGE_ENDPOINT: endpoint,
        // Where the server itself reaches the store when that differs from the URL browsers
        // use: the bundled Garage is `http://garage:3900` inside Compose. Presigned URLs keep
        // STORAGE_ENDPOINT. Unset, the server uses STORAGE_ENDPOINT for everything.
        STORAGE_INTERNAL_ENDPOINT: endpoint.optional(),
        STORAGE_REGION: z.string().min(1).max(64).default('auto'),
        STORAGE_BUCKET: bucket,
        STORAGE_ACCESS_KEY_ID: z.string().min(1).max(256),
        STORAGE_SECRET_ACCESS_KEY: z.string().min(1).max(256),
        STORAGE_FORCE_PATH_STYLE: flag,
        /*
         * How the store is made to refuse a part of an upload whose bytes aren't the ones its app gave the hash of
         * (docs/self-hosting.md, "Checking uploads at the store"). `auto` tries each way at the store and takes the
         * first that works. Only for uploads whose stored bytes are signed.
         */
        STORAGE_PART_CHECK: z
            .enum(['auto', 'sha256-checksum', 'sha256-payload', 'md5', 'off'])
            .default('auto'),
        // The provider's infrequent-access class name for the tiering job, for
        // example STANDARD_IA on R2 and AWS; unset, the job does nothing.
        STORAGE_COLD_CLASS: z
            .string()
            .regex(/^[A-Z_]{1,32}$/, 'Use the storage class name as the S3 API spells it.')
            .optional(),
        // After a database restore: the orphan sweep stays paused until this
        // moment, so objects the restored database forgot are not destroyed first.
        DRIVE_ORPHAN_SWEEP_PAUSED_UNTIL: z.iso.datetime({ offset: true }).optional(),
        // The oldest client the server still serves, per client name, as product
        // versions: "web/1.0.0,ios/1.0.0". A client below its minimum gets 426 and
        // told to update. Whole numbers ("web/3") were the minimums before 1.0.0,
        // when clients sent their protocol number: they still start the server and
        // still hold pre-1.0 clients, every product-version client passes them, and
        // the server warns that they are deprecated (packages/drive meetsMinimum).
        DRIVE_CLIENT_MINIMUMS: z
            .string()
            .regex(
                /^[a-z][a-z0-9-]{0,31}\/[0-9]+(\.[0-9]+){0,3}(,[a-z][a-z0-9-]{0,31}\/[0-9]+(\.[0-9]+){0,3})*$/,
                'Use name/version pairs separated by commas, for example web/1.0.0,ios/1.0.0.',
            )
            .optional(),
        // The oldest client the family-changing routes still serve, same format
        // (docs/optional-verification.md 7.3): the higher of this and the Drive
        // minimum, so it only ever raises the floor. Web tabs are also held to
        // the built-in family-write number (GROUP_WRITE_CHANGES), which this
        // doesn't change. Reads, invitations and joining are not floored by it.
        GROUP_WRITE_CLIENT_MINIMUMS: z
            .string()
            .regex(
                /^[a-z][a-z0-9-]{0,31}\/[0-9]+(\.[0-9]+){0,3}(,[a-z][a-z0-9-]{0,31}\/[0-9]+(\.[0-9]+){0,3})*$/,
                'Use name/version pairs separated by commas, for example web/1.2.0.',
            )
            .optional(),
        /*
         * Links that let people add files to a folder (docs/editable-links-design.md). Being
         * built: files sent through one can't be taken in yet, so leave it off. While it is off
         * their routes aren't there; a link made while it was on still ends on its date.
         */
        DRIVE_ADD_LINKS_ENABLED: flag,
        /*
         * Links that let people edit (docs/editable-links-design.md 6). Being built: none can be made
         * yet, so leave it off. While it is off an edit link is a kind this server doesn't know: it is
         * handed to no device, and none can seal or end one in a key change.
         */
        DRIVE_EDIT_LINKS_ENABLED: flag,
        /*
         * A key change leaves a file's earlier versions as they are and carries their keys
         * (docs/version-history-design.md 4). Being built: leave it off. On, a key change is only for
         * apps that say they know the past keys, and the others are told to update. Not to be turned off
         * again; if it is, the files that have past keys go on with them (docs/self-hosting.md).
         */
        DRIVE_PAST_KEYS_ENABLED: flag,
        /* The Photos page (docs/photos-design.md). Being built: while it is off no browser shows it, or keeps an index for it. */
        PHOTOS_ENABLED: flag,
        DRIVE_MAX_FILE_BYTES: z
            .string()
            .regex(/^[0-9]{1,16}$/)
            .default(String(32n * 1024n * 1024n * 1024n))
            .transform(BigInt)
            .refine((value) => value >= 1n && value <= MAX_FILE_CEILING, {
                message: 'DRIVE_MAX_FILE_BYTES must be between 1 and 83886080000.',
            })
            .transform((value) => (value > LARGEST_FILE ? LARGEST_FILE : value)),
    },
    runtimeEnv: process.env,
    emptyStringAsUndefined: true,
});

/* The replica bucket. Worker only; all-or-nothing, and without it replication is off. */
export const storageReplicaEnv = createEnv({
    server: {
        STORAGE_REPLICA_ENDPOINT: endpoint.optional(),
        STORAGE_REPLICA_REGION: z.string().min(1).max(64).optional(),
        STORAGE_REPLICA_BUCKET: bucket.optional(),
        STORAGE_REPLICA_ACCESS_KEY_ID: z.string().min(1).max(256).optional(),
        STORAGE_REPLICA_SECRET_ACCESS_KEY: z.string().min(1).max(256).optional(),
        STORAGE_REPLICA_FORCE_PATH_STYLE: flag,
    },
    runtimeEnv: process.env,
    emptyStringAsUndefined: true,
});

/*
 * The evidence bucket: where the worker keeps a copy of what was reported, so a
 * report outlives the owner's deletions and the hold. Worker only; all-or-nothing,
 * and without it the hold on the primary bucket is the only preservation.
 */
export const storageEvidenceEnv = createEnv({
    server: {
        STORAGE_EVIDENCE_ENDPOINT: endpoint.optional(),
        STORAGE_EVIDENCE_REGION: z.string().min(1).max(64).optional(),
        STORAGE_EVIDENCE_BUCKET: bucket.optional(),
        STORAGE_EVIDENCE_ACCESS_KEY_ID: z.string().min(1).max(256).optional(),
        STORAGE_EVIDENCE_SECRET_ACCESS_KEY: z.string().min(1).max(256).optional(),
        STORAGE_EVIDENCE_FORCE_PATH_STYLE: flag,
    },
    runtimeEnv: process.env,
    emptyStringAsUndefined: true,
});

export function evidenceConfigured() {
    const env = storageEvidenceEnv;
    const set = [
        env.STORAGE_EVIDENCE_ENDPOINT,
        env.STORAGE_EVIDENCE_BUCKET,
        env.STORAGE_EVIDENCE_ACCESS_KEY_ID,
        env.STORAGE_EVIDENCE_SECRET_ACCESS_KEY,
    ].filter(Boolean).length;
    if (set !== 0 && set !== 4)
        throw new Error(
            'Set all of STORAGE_EVIDENCE_ENDPOINT, STORAGE_EVIDENCE_BUCKET, STORAGE_EVIDENCE_ACCESS_KEY_ID and STORAGE_EVIDENCE_SECRET_ACCESS_KEY, or none of them.',
        );
    return set === 4;
}

export function replicaConfigured() {
    const env = storageReplicaEnv;
    const set = [
        env.STORAGE_REPLICA_ENDPOINT,
        env.STORAGE_REPLICA_BUCKET,
        env.STORAGE_REPLICA_ACCESS_KEY_ID,
        env.STORAGE_REPLICA_SECRET_ACCESS_KEY,
    ].filter(Boolean).length;
    if (set !== 0 && set !== 4)
        throw new Error(
            'Set all of STORAGE_REPLICA_ENDPOINT, STORAGE_REPLICA_BUCKET, STORAGE_REPLICA_ACCESS_KEY_ID and STORAGE_REPLICA_SECRET_ACCESS_KEY, or none of them.',
        );
    return set === 4;
}
