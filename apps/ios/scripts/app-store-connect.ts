/*
 * What submit-review.ts and testflight-note.ts share: the App Store Connect API, called with the
 * key and the release given in the environment (ASC_KEY_PATH, ASC_KEY_ID, ASC_ISSUER_ID, VERSION,
 * BUILD, and DRY_RUN=1 to change nothing).
 */
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const BUNDLE_ID = 'com.hushos.app';
const API = 'https://api.appstoreconnect.apple.com';

function need(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Set ${name}.`);
    return value;
}

const keyId = need('ASC_KEY_ID');
const issuerId = need('ASC_ISSUER_ID');
const key = createPrivateKey(readFileSync(need('ASC_KEY_PATH'), 'utf8'));
export const version = need('VERSION');
export const build = need('BUILD');
export const dryRun = process.env.DRY_RUN === '1';
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`VERSION ${version} is not X.Y.Z.`);
if (!/^\d+$/.test(build)) throw new Error(`BUILD ${build} is not a number.`);

/* A token for the next twenty minutes (Apple's limit), signed with the team key: ES256, the signature as r‖s. */
function token(): string {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${part({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${part({ iss: issuerId, iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' })}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
    return `${unsigned}.${signature.toString('base64url')}`;
}

export type Resource = {
    id: string;
    type: string;
    attributes?: Record<string, unknown>;
    relationships?: Record<string, { data?: { id: string; type: string } | null }>;
};
/* An attribute as text, or '' when it is missing or not text. */
export const text = (resource: Resource | undefined, name: string): string => {
    const value = resource?.attributes?.[name];
    return typeof value === 'string' ? value : '';
};

export async function call(
    method: string,
    path: string,
    body?: object,
): Promise<{ data: Resource | Resource[] }> {
    const response = await fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : { data: [] };
}

export const list = async (path: string) => (await call('GET', path)).data as Resource[];
/* A write, or what it would be under DRY_RUN. */
export async function write(
    what: string,
    method: string,
    path: string,
    body: object,
): Promise<Resource | undefined> {
    if (dryRun) {
        console.log(`would ${what}`);
        return undefined;
    }
    const result = (await call(method, path, body)).data as Resource;
    console.log(what);
    return result;
}

export async function findApp(): Promise<Resource> {
    const [app] = await list(`/v1/apps?filter[bundleId]=${BUNDLE_ID}&limit=1`);
    if (!app) throw new Error(`No app ${BUNDLE_ID} in this team.`);
    return app;
}

/*
 * BUILD of VERSION, once Apple has processed it (usually 5-30 minutes after the upload), waiting for
 * it that many minutes at most.
 */
export async function processedBuild(app: Resource, minutes: number): Promise<Resource> {
    let uploaded: Resource | undefined;
    for (let attempt = 0; attempt < minutes * 2; attempt++) {
        [uploaded] = await list(
            `/v1/builds?filter[app]=${app.id}&filter[version]=${build}&filter[preReleaseVersion.version]=${version}&limit=1`,
        );
        const state = text(uploaded, 'processingState');
        if (state === 'VALID') break;
        if (state === 'FAILED' || state === 'INVALID')
            throw new Error(`Build ${version} (${build}) is ${state} in App Store Connect.`);
        console.log(
            uploaded
                ? `Build ${build} is ${state}; waiting.`
                : `Build ${version} (${build}) isn't in App Store Connect yet; waiting.`,
        );
        await Bun.sleep(30_000);
    }
    if (!uploaded || text(uploaded, 'processingState') !== 'VALID')
        throw new Error(
            `Build ${version} (${build}) didn't finish processing in ${minutes} minutes; run this again later.`,
        );
    console.log(`Build ${version} (${build}) is ready.`);
    return uploaded;
}

/* VERSION's text in docs/release/whats-new.txt, as scripts/whats-new.sh gives it with these options. */
export function writtenWhatsNew(...options: string[]): string {
    const script = `${import.meta.dir}/../../../scripts/whats-new.sh`;
    const run = Bun.spawnSync([script, ...options, version], { stderr: 'inherit' });
    if (!run.success) throw new Error(`scripts/whats-new.sh failed (${run.exitCode}).`);
    return run.stdout.toString().trim();
}
