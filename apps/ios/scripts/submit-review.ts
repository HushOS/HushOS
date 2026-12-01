#!/usr/bin/env bun
/*
 * Sends a release's iPhone build to App Review, through the App Store Connect API: the step done
 * by hand in App Store Connect until now (Distribution, + version, What's New, Add Build, Add for
 * Review, Submit). ios-release.yml runs it for `action=submit`; it also runs on a Mac:
 *
 *   ASC_KEY_PATH=key.p8 ASC_KEY_ID=… ASC_ISSUER_ID=… VERSION=1.2.3 BUILD=701 \
 *       WHATS_NEW="…" bun apps/ios/scripts/submit-review.ts
 *
 * VERSION is the release's version and BUILD its build number (scripts/build-number.sh --store at
 * the tag, the number archive.sh uploaded). It waits for that build to finish processing, makes
 * the App Store version if there isn't one (released automatically once approved, as every
 * release so far), puts What's New on each of its languages, attaches the build and submits.
 * WHATS_NEW may be left out only when the version already carries it. DRY_RUN=1 reads everything
 * and says what it would do, changing nothing.
 *
 * It stops, changing nothing, when the version is already released or another is in review: App
 * Store Connect takes one submission at a time. SUPERSEDE=1 (ios-release.yml's supersede input)
 * replaces a version that is still only waiting for review, never one App Review has started:
 * it withdraws that version's submission and makes it this release's version by changing its
 * number, since App Store Connect makes no new version beside an unreleased one. The same goes for
 * a version withdrawn or rejected earlier. That version never reached the App Store, so its What's
 * New is kept after WHATS_NEW (its lines not already there), and WHATS_NEW is then required.
 * Without SUPERSEDE it stops in both cases and says so. It never supersedes this version itself or
 * a later one, and reads the waiting submission again just before withdrawing it; a review that
 * starts in the instant between that read and the withdrawal would still be withdrawn (Apple has
 * no conditional withdrawal).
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
const version = need('VERSION');
const build = need('BUILD');
const whatsNew = process.env.WHATS_NEW?.trim() ?? '';
const dryRun = process.env.DRY_RUN === '1';
const supersede = process.env.SUPERSEDE === '1';
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`VERSION ${version} is not X.Y.Z.`);
if (!/^\d+$/.test(build)) throw new Error(`BUILD ${build} is not a number.`);
// SUPERSEDE keeps an earlier version's What's New after this release's, which must be given.
if (supersede && !whatsNew)
    throw new Error(
        `SUPERSEDE needs WHATS_NEW: ${version}'s changes, put before the earlier lines.`,
    );
if (whatsNew.length > 4000)
    throw new Error('WHATS_NEW is longer than App Store Connect takes (4,000 characters).');

/* A token for the next twenty minutes (Apple's limit), signed with the team key: ES256, the signature as r‖s. */
function token(): string {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${part({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${part({ iss: issuerId, iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' })}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
    return `${unsigned}.${signature.toString('base64url')}`;
}

type Resource = {
    id: string;
    type: string;
    attributes?: Record<string, unknown>;
    relationships?: Record<string, { data?: { id: string; type: string } | null }>;
};
/* An attribute as text, or '' when it is missing or not text. */
const text = (resource: Resource | undefined, name: string): string => {
    const value = resource?.attributes?.[name];
    return typeof value === 'string' ? value : '';
};

async function call(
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

const list = async (path: string) => (await call('GET', path)).data as Resource[];
/* A write, or what it would be under DRY_RUN. */
async function write(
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

const [app] = await list(`/v1/apps?filter[bundleId]=${BUNDLE_ID}&limit=1`);
if (!app) throw new Error(`No app ${BUNDLE_ID} in this team.`);

// The build, once Apple has processed it (usually 5-30 minutes after the upload).
let uploaded: Resource | undefined;
for (let attempt = 0; attempt < 40; attempt++) {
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
        `Build ${version} (${build}) didn't finish processing in 20 minutes; run this again later.`,
    );
const buildId = uploaded.id;
console.log(`Build ${version} (${build}) is ready.`);

// One submission at a time. A version still waiting for review is replaced only under SUPERSEDE;
// one App Review has started on, or that is approved, is for a person to wait for.
const versions = await list(`/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=200`);
// appVersionState, or the older appStoreState where Apple sends only that; their names differ.
const state = (v: Resource) => text(v, 'appVersionState') || text(v, 'appStoreState');
const named = (v: Resource) => text(v, 'versionString');
// X.Y.Z compared by number: below 0 when a is earlier than b.
const compare = (a: string, b: string) => {
    const [x, y] = [a, b].map((v) => v.split('.').map(Number));
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
};
const IN_REVIEW = [
    'WAITING_FOR_REVIEW',
    'IN_REVIEW',
    'ACCEPTED',
    'PENDING_APPLE_RELEASE',
    'PENDING_DEVELOPER_RELEASE',
    'PROCESSING_FOR_DISTRIBUTION',
    'PROCESSING_FOR_APP_STORE',
];
// Versions that can still be changed and were never released: a new one can't be made beside them.
const EDITABLE = [
    'PREPARE_FOR_SUBMISSION',
    'DEVELOPER_REJECTED',
    'REJECTED',
    'METADATA_REJECTED',
    'INVALID_BINARY',
];
const busy = versions.find((v) => IN_REVIEW.includes(state(v)));
// Never this release itself (a second run would only lose its place in the queue), nor a later one.
if (busy && compare(named(busy), version) === 0)
    throw new Error(
        `Version ${version} is already ${state(busy)}; nothing changed. To send it another build, remove it from review in App Store Connect first.`,
    );
if (busy && compare(named(busy), version) > 0)
    throw new Error(
        `Version ${named(busy)}, later than ${version}, is ${state(busy)}; ${version} is not submitted.`,
    );
if (busy && !(supersede && state(busy) === 'WAITING_FOR_REVIEW'))
    throw new Error(
        state(busy) === 'WAITING_FOR_REVIEW'
            ? `Version ${named(busy)} is WAITING_FOR_REVIEW; wait for it, or run with SUPERSEDE=1 (-f supersede=true) to withdraw it and submit ${version} in its place.`
            : `Version ${named(busy)} is ${state(busy)}; wait for it before submitting ${version} (only a version still waiting for review can be superseded).`,
    );

// The waiting version's submission, withdrawn below. It must hold that version and nothing else:
// withdrawing it withdraws everything in it.
let waiting: Resource | undefined;
if (busy) {
    const submissions = await list(
        `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=WAITING_FOR_REVIEW&limit=20`,
    );
    for (const submission of submissions) {
        const items = await list(
            `/v1/reviewSubmissions/${submission.id}/items?include=appStoreVersion`,
        );
        if (!items.some((item) => item.relationships?.appStoreVersion?.data?.id === busy.id))
            continue;
        if (items.length !== 1)
            throw new Error(
                `Version ${named(busy)}'s review submission holds ${items.length - 1} other item(s); withdraw it in App Store Connect.`,
            );
        waiting = submission;
    }
    if (!waiting)
        throw new Error(
            `No waiting review submission holds version ${named(busy)}; withdraw it in App Store Connect.`,
        );
}

let target = versions.find((v) => named(v) === version);
if (target && ['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION'].includes(state(target)))
    throw new Error(`Version ${version} is already released.`);
// Another unreleased version (the one superseded, or one withdrawn or rejected earlier) becomes
// this release's: App Store Connect refuses a new version beside it.
const stale = target ? undefined : (busy ?? versions.find((v) => EDITABLE.includes(state(v))));
// A version never submitted may be a draft someone is still writing: it is never taken over.
if (stale && state(stale) === 'PREPARE_FOR_SUBMISSION')
    throw new Error(
        `Version ${named(stale)} is a draft (PREPARE_FOR_SUBMISSION), and App Store Connect makes no new version beside it; submit, rename or remove it in App Store Connect first.`,
    );
if (stale && compare(named(stale), version) >= 0)
    throw new Error(
        `Version ${named(stale)}, later than ${version}, is ${state(stale)}; ${version} is not submitted.`,
    );
if (stale && !supersede)
    throw new Error(
        `Version ${named(stale)} is ${state(stale)}, and App Store Connect makes no new version beside it; run with SUPERSEDE=1 (-f supersede=true) to make it ${version}, or remove it in App Store Connect.`,
    );
if (stale && !whatsNew)
    throw new Error(
        `Version ${named(stale)} becomes ${version}: set WHATS_NEW to ${version}'s changes (${named(stale)}'s are kept after them).`,
    );
const planned = target ?? stale;

// A draft submission of this app's (one left from App Store Connect, say), or the one App Review
// sent back (UNRESOLVED_ISSUES, resubmitted with the new build), is reused. It may already
// hold other things (a product page, an event, another version), and submitting it would send those
// too, so it may hold this version and nothing else. Checked before anything is changed.
const [draft] = await list(
    `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES&limit=1`,
);
const draftItems = draft
    ? await list(`/v1/reviewSubmissions/${draft.id}/items?include=appStoreVersion`)
    : [];
const others = draftItems.filter(
    (item) => !planned || item.relationships?.appStoreVersion?.data?.id !== planned.id,
);
if (others.length)
    throw new Error(
        `The draft review submission holds ${others.length} other item(s); remove them in App Store Connect or submit it there.`,
    );
// A new version has no What's New to keep, so it must be given one: refused here, before any change.
if (!planned && !whatsNew) throw new Error(`Version ${version} is new: set WHATS_NEW.`);

// What's New for every language the version has (en-US today). Under SUPERSEDE the version's own
// lines follow WHATS_NEW, those not already in it, as they were written: people never got that
// release. That holds on this release's version too, so a run again after one that renumbered it
// and failed merges again to the same text, or to the right one if the notes write was what failed.
// WHATS_NEW is required with it (checked at the start), so no retry submits the earlier release's
// notes alone. Without SUPERSEDE, WHATS_NEW replaces the text: that is how it is corrected.
const localizations = planned
    ? await list(`/v1/appStoreVersions/${planned.id}/appStoreVersionLocalizations`)
    : [];
if (!whatsNew && localizations.some((l) => !text(l, 'whatsNew').trim()))
    throw new Error(`Version ${version} has no What's New yet: set WHATS_NEW.`);
const given = new Set(whatsNew.split('\n').map((line) => line.trim()));
const notes = (localization: Resource) => {
    if (!(supersede && planned)) return whatsNew;
    // Compared trimmed, kept as written (an indented sub-point stays indented).
    const kept = text(localization, 'whatsNew')
        .split('\n')
        .filter((line) => line.trim() && !given.has(line.trim()));
    return [whatsNew, ...kept].join('\n');
};
let pending = whatsNew
    ? (localizations.length
          ? localizations
          : [{ id: '(new)', type: 'appStoreVersionLocalizations', attributes: { locale: 'en-US' } }]
      ).map((localization) => ({ localization, notes: notes(localization) }))
    : [];
for (const { localization, notes } of pending)
    if (notes.length > 4000)
        throw new Error(
            `What's New (${text(localization, 'locale') || 'en-US'}) with the earlier lines kept is ${notes.length} characters, over App Store Connect's 4,000: shorten WHATS_NEW.`,
        );

// Everything is checked; the changes start here.
if (busy && waiting) {
    // Read again just before: App Review may have started since the checks above. Apple offers no
    // withdrawal on condition, so a review starting in the moment between this read and the next
    // request would still be withdrawn.
    if (!dryRun) {
        const submissionNow = (await call('GET', `/v1/reviewSubmissions/${waiting.id}`))
            .data as Resource;
        const versionNow = (await call('GET', `/v1/appStoreVersions/${busy.id}`)).data as Resource;
        if (
            text(submissionNow, 'state') !== 'WAITING_FOR_REVIEW' ||
            state(versionNow) !== 'WAITING_FOR_REVIEW'
        )
            throw new Error(
                `Version ${named(busy)} is now ${state(versionNow)} (its submission ${text(submissionNow, 'state')}); nothing changed.`,
            );
    }
    await write(
        `withdraw version ${named(busy)} from App Review`,
        'PATCH',
        `/v1/reviewSubmissions/${waiting.id}`,
        { data: { type: 'reviewSubmissions', id: waiting.id, attributes: { canceled: true } } },
    );
    // The version leaves WAITING_FOR_REVIEW (for DEVELOPER_REJECTED) a moment after the withdrawal.
    for (let attempt = 1; !dryRun; attempt++) {
        const now = (await call('GET', `/v1/appStoreVersions/${busy.id}`)).data as Resource;
        if (state(now) !== 'WAITING_FOR_REVIEW') break;
        if (attempt >= 24)
            throw new Error(
                `Version ${named(busy)} is still WAITING_FOR_REVIEW two minutes after its withdrawal; check App Store Connect and run this again.`,
            );
        await Bun.sleep(5_000);
    }
}
if (stale)
    target =
        (await write(
            `make version ${named(stale)} into ${version}`,
            'PATCH',
            `/v1/appStoreVersions/${stale.id}`,
            {
                data: {
                    type: 'appStoreVersions',
                    id: stale.id,
                    // Released once approved, as a version made here would be.
                    attributes: { versionString: version, releaseType: 'AFTER_APPROVAL' },
                },
            },
        )) ?? stale;
target ??= await write(`make version ${version}`, 'POST', '/v1/appStoreVersions', {
    data: {
        type: 'appStoreVersions',
        attributes: { platform: 'IOS', versionString: version, releaseType: 'AFTER_APPROVAL' },
        relationships: { app: { data: { type: 'apps', id: app.id } } },
    },
});
// A version made just now has its languages only from now on (under DRY_RUN there is none).
if (!planned && target)
    pending = (await list(`/v1/appStoreVersions/${target.id}/appStoreVersionLocalizations`)).map(
        (localization) => ({ localization, notes: whatsNew }),
    );

for (const { localization, notes } of pending) {
    if (dryRun && stale)
        console.log(`What's New (${text(localization, 'locale') || 'en-US'}):\n${notes}`);
    await write(
        `write What's New (${text(localization, 'locale') || 'en-US'})`,
        'PATCH',
        `/v1/appStoreVersionLocalizations/${localization.id}`,
        {
            data: {
                type: 'appStoreVersionLocalizations',
                id: localization.id,
                attributes: { whatsNew: notes },
            },
        },
    );
}

if (target)
    await write(
        `attach build ${build}`,
        'PATCH',
        `/v1/appStoreVersions/${target.id}/relationships/build`,
        { data: { type: 'builds', id: buildId } },
    );
else console.log(`would attach build ${build}`);

// A submission App Review sent back holds the rejected item: it is marked resolved, or the
// submission can't be sent again.
if (draft && text(draft, 'state') === 'UNRESOLVED_ISSUES')
    for (const item of draftItems.filter((item) => text(item, 'state') === 'REJECTED'))
        await write(
            `mark the rejected item resolved`,
            'PATCH',
            `/v1/reviewSubmissionItems/${item.id}`,
            {
                data: {
                    type: 'reviewSubmissionItems',
                    id: item.id,
                    attributes: { resolved: true },
                },
            },
        );

// The draft, or a new submission; the version in it; then sent.
const submission =
    draft ??
    (await write('open a review submission', 'POST', '/v1/reviewSubmissions', {
        data: {
            type: 'reviewSubmissions',
            attributes: { platform: 'IOS' },
            relationships: { app: { data: { type: 'apps', id: app.id } } },
        },
    }));
if (submission && target) {
    if (!draftItems.length)
        await write(`add version ${version} to it`, 'POST', '/v1/reviewSubmissionItems', {
            data: {
                type: 'reviewSubmissionItems',
                relationships: {
                    reviewSubmission: { data: { type: 'reviewSubmissions', id: submission.id } },
                    appStoreVersion: { data: { type: 'appStoreVersions', id: target.id } },
                },
            },
        });
    // A version just added becomes ready for review a moment later, and until then the submit is
    // refused with 409: asked again, for up to two minutes.
    for (let attempt = 1; ; attempt++) {
        try {
            await write(
                `submit ${version} (${build}) for App Review`,
                'PATCH',
                `/v1/reviewSubmissions/${submission.id}`,
                {
                    data: {
                        type: 'reviewSubmissions',
                        id: submission.id,
                        attributes: { submitted: true },
                    },
                },
            );
            break;
        } catch (error) {
            if (attempt >= 12 || !String(error).includes(': 409 ')) throw error;
            console.log("The submission isn't ready yet; asking again in 10 seconds.");
            await Bun.sleep(10_000);
        }
    }
} else console.log(`would submit ${version} (${build}) for App Review`);
