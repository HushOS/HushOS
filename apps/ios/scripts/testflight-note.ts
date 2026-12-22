#!/usr/bin/env bun
/*
 * Writes a TestFlight build's What to Test, what a tester reads before opening it, through the App
 * Store Connect API. ios-release.yml runs it for `action=testflight-note`, which it starts itself
 * after each upload; it also runs on a Mac:
 *
 *   ASC_KEY_PATH=key.p8 ASC_KEY_ID=… ASC_ISSUER_ID=… VERSION=1.2.3 BUILD=701 \
 *       bun apps/ios/scripts/testflight-note.ts
 *
 * VERSION and BUILD are as for submit-review.ts. It waits up to an hour for that build to finish
 * processing, then writes the text in each language TestFlight has for the app: WHATS_NEW, or the release's in
 * docs/release/whats-new.txt (scripts/whats-new.sh, whose plain line stands in when there is none).
 * A note already there is replaced. It touches nothing of the App Store version. DRY_RUN=1 reads
 * everything and says what it would do, changing nothing.
 *
 * It also says which fields of the app's Test Information are filled in, never what is in them:
 * one is an address, and the log of a public repository is public. It writes none of them.
 */
import {
    build,
    call,
    findApp,
    list,
    processedBuild,
    type Resource,
    text,
    version,
    writtenWhatsNew,
    write,
} from './app-store-connect';

const note = process.env.WHATS_NEW?.trim() || writtenWhatsNew('--max', '4000');
if (note.length > 4000)
    throw new Error('WHATS_NEW is longer than TestFlight takes (4,000 characters).');

const app = await findApp();
const information = await list(`/v1/apps/${app.id}/betaAppLocalizations?limit=50`);
if (!information.length) console.log('Test Information: none in any language.');
for (const localization of information)
    console.log(
        `Test Information (${text(localization, 'locale')}): ${[
            ['feedbackEmail', 'feedback email'],
            ['description', 'description'],
            ['marketingUrl', 'marketing link'],
            ['privacyPolicyUrl', 'privacy link'],
        ]
            .map(([name, label]) => `${label} ${text(localization, name!) ? 'set' : 'EMPTY'}`)
            .join(', ')}.`,
    );

// 1.16.0 took 22 minutes, and Apple says it can take an hour.
const { id } = await processedBuild(app, 60);

// Every language the build's note or Test Information has, and the app's main one, which a new app
// has before either.
const notes = await list(`/v1/builds/${id}/betaBuildLocalizations?limit=50`);
const locales = new Set(
    [
        ...notes.map((n) => text(n, 'locale')),
        ...information.map((i) => text(i, 'locale')),
        text(app, 'primaryLocale'),
    ].filter(Boolean),
);
console.log(`What to Test for ${version} (${build}):\n${note}`);
for (const locale of locales) {
    const existing = notes.find((n) => text(n, 'locale') === locale);
    const now = text(existing, 'whatsNew').trim();
    if (now === note) {
        console.log(`${locale} already has it.`);
        continue;
    }
    const what = `write What to Test (${locale}), ${now ? `replacing ${now.length} characters` : 'empty until now'}`;
    if (existing)
        await write(what, 'PATCH', `/v1/betaBuildLocalizations/${existing.id}`, {
            data: {
                type: 'betaBuildLocalizations',
                id: existing.id,
                attributes: { whatsNew: note },
            },
        });
    else
        await write(what, 'POST', '/v1/betaBuildLocalizations', {
            data: {
                type: 'betaBuildLocalizations',
                attributes: { locale, whatsNew: note },
                relationships: { build: { data: { type: 'builds', id } } },
            },
        });
}

// Said for whoever reads the log; the note is written, whatever comes of this.
const detail = await call('GET', `/v1/builds/${id}/buildBetaDetail`).catch(() => undefined);
console.log(
    `For internal testers it is ${text(detail?.data as Resource | undefined, 'internalBuildState') || '(not known)'}.`,
);
