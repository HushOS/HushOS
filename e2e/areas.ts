/*
 * Which browser specs a change can break, for `bun run verify` (scripts/verify.ts). CI runs them
 * all on main before a deploy; this picks the few worth a couple of minutes before a push.
 *
 * A changed file takes the specs of every area it is in. `CORE` runs with any change to the app;
 * `BROAD`, one spec for each part of the app, is for what reaches all of it (the crypto, the shared
 * components, the build) and for a file no area names. Specs are named without `.spec.ts`.
 * `verify` refuses to start when a spec is in no list here, or a list names one, or a path, that
 * is gone. What takes minutes alone (two-step sign-in, families) runs only for its own code.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const CORE = ['csp', 'drive', 'mobile', 'sharing', 'sign-in-out'];

const BROAD = [
    ...CORE,
    'account',
    'archives',
    'contacts',
    'devices',
    'editing-files',
    'editing-images',
    'editing-preview',
    'images-convert',
    'links',
    'media-preview',
    'office',
    'palette',
    'pdf-tools',
    'preview',
    'reports',
];

const SESSION = ['devices', 'drafts', 'recover', 'return', 'saved-unlock', 'sign-in-out'];
const TWO_STEP = ['two-step', 'two-step-device', 'two-step-passkeys'];
const FAMILIES = [
    'families',
    'family-end',
    'family-fast-open',
    'family-share-list',
    'family-sharing',
    'family-stand-in',
];
const TRUST = ['contacts', 'first-use', 'integrity', 'links', 'sealed-copy', 'sharing'];
const TABLES = ['editing-tables', 'editing-tables-move'];
const EDITOR = [
    'drafts',
    'editing-access',
    'editing-conflicts',
    'editing-files',
    'editing-preview',
    ...TABLES,
];
const IMAGE_EDITOR = [
    'editing-image-crop',
    'editing-image-marks',
    'editing-image-motion',
    'editing-image-redactions',
    'editing-image-sharing',
    'editing-images',
];
const IMAGES = [...IMAGE_EDITOR, 'clean-copies', 'images-convert', 'images-pdf', 'photo-info'];
const ARCHIVES = ['archives', 'compress', 'extract', 'tar'];
const VIEWERS = ['archives', 'links', 'media-preview', 'mobile', 'office', 'preview'];
const LISTS = [
    'catalogue',
    'create-flicker',
    'create-folder',
    'drive',
    'folder-open',
    'list-keyboard',
    'long-list',
    'mobile',
    'palette',
];

const DRIVE = 'apps/web/src/components/drive';
const LIB = 'apps/web/src/lib';
const APP = 'apps/web/src/routes/_authenticated/app';

/* A path is a folder (ending in `/`) or the start of a file's path. */
const AREAS: { paths: string[]; specs: string[] }[] = [
    {
        paths: [
            `${DRIVE}/viewers/text-editor`,
            `${DRIVE}/viewers/editor-preview`,
            `${LIB}/editor/`,
            `${LIB}/drive/save-copy`,
        ],
        specs: EDITOR,
    },
    { paths: [`${LIB}/editor/draft`, `${DRIVE}/viewers/text-editor`], specs: ['family-end'] },
    { paths: [`${DRIVE}/viewers/table-`], specs: [...TABLES, 'editing-files'] },
    {
        paths: [
            'packages/drive/src/connection',
            'packages/drive/src/mirror',
            `${LIB}/account/account-database`,
            `${LIB}/groups/store`,
        ],
        specs: ['device-databases'],
    },
    {
        paths: [
            `${DRIVE}/viewers/rich-text`,
            `${DRIVE}/viewers/highlight`,
            `${LIB}/viewers/markdown/`,
            `${LIB}/viewers/highlight`,
        ],
        specs: ['editing-preview', 'preview'],
    },
    { paths: [`${DRIVE}/viewers/image-`], specs: IMAGE_EDITOR },
    {
        paths: [`${LIB}/images/`, 'e2e/fixtures/images/', 'vendor/wasm-vips'],
        specs: IMAGES,
    },
    { paths: [`${DRIVE}/photo-details`], specs: ['photo-info'] },
    {
        paths: [
            'apps/web/src/components/photos/',
            'crates/hushos-core/fixtures/photo-index-cases',
            'e2e/fixtures/photos/',
            'e2e/photo-files.ts',
            'packages/crypto/src/drive/photo-index',
            'packages/drive/src/album',
            'packages/drive/src/photos',
            `${APP}/_drive/photos`,
            `${DRIVE}/virtual-list`,
            `${LIB}/photos/`,
            `${LIB}/viewers/thumbnails`,
        ],
        specs: ['photos'],
    },
    { paths: [`${DRIVE}/dialogs/convert-images-dialog`], specs: ['images-convert'] },
    { paths: [`${DRIVE}/dialogs/images-pdf-dialog`, `${LIB}/images-pdf/`], specs: ['images-pdf'] },
    {
        paths: [`${DRIVE}/dialogs/pdf-pages-dialog`, `${LIB}/pdf-tools/`, 'e2e/fixtures/pdfs/'],
        specs: ['pdf-tools'],
    },
    {
        paths: [`${DRIVE}/viewers/archive-view`, `${LIB}/archives/`, 'e2e/fixtures/archives/'],
        specs: ARCHIVES,
    },
    { paths: [`${DRIVE}/dialogs/compress-dialog`, `${LIB}/compress/`], specs: ['compress'] },
    { paths: [`${DRIVE}/dialogs/extract-dialog`, `${LIB}/extract/`], specs: ['extract', 'tar'] },
    {
        paths: [`${LIB}/tools/`],
        specs: [
            ...ARCHIVES,
            'clean-copies',
            'images-convert',
            'images-pdf',
            'pdf-tools',
            'tools-harness',
        ],
    },
    { paths: ['e2e/fixtures/tools/'], specs: ['tools-harness'] },
    { paths: [`${DRIVE}/viewers/`, `${LIB}/viewers/`], specs: VIEWERS },
    { paths: ['e2e/fixtures/documents/', 'vendor/xlsx'], specs: ['office'] },
    { paths: ['e2e/fixtures/media/'], specs: ['media-preview'] },
    // The pages' words, which no spec reads.
    { paths: ['apps/web/src/content/'], specs: [] },
    {
        paths: [
            `${LIB}/drive/runs/`,
            `${LIB}/drive/transfers/`,
            `${DRIVE}/transfers-panel`,
            `${DRIVE}/upload-controls`,
            `${DRIVE}/interrupted-runs`,
            `${DRIVE}/dialogs/collision-dialog`,
            `${DRIVE}/dialogs/storage-full-dialog`,
        ],
        specs: [
            'account',
            'compress',
            'create-flicker',
            'create-folder',
            'drive',
            'extract',
            'links',
            'media-preview',
            'tar',
            'upload-tabs',
            'writes-beside-uploads',
        ],
    },
    {
        paths: [
            `${DRIVE}/file-`,
            `${DRIVE}/folder-view`,
            `${DRIVE}/from-others`,
            `${DRIVE}/home-view`,
            `${DRIVE}/list-actions`,
            `${DRIVE}/node-actions`,
            `${DRIVE}/recent-tiles`,
            `${DRIVE}/search-view`,
            `${DRIVE}/shortcuts`,
            `${DRIVE}/trash-view`,
            `${DRIVE}/virtual-list`,
            `${DRIVE}/dialogs/`,
            `${LIB}/drive/`,
            `${APP}/_drive`,
        ],
        specs: LISTS,
    },
    {
        paths: [`${DRIVE}/command-palette`, `${DRIVE}/kbd`, `${LIB}/drive/palette`],
        specs: ['palette'],
    },
    { paths: [`${DRIVE}/tags/`, `${LIB}/drive/tag`], specs: ['catalogue', 'palette'] },
    {
        paths: [
            `${DRIVE}/sharing/`,
            `${LIB}/trust/`,
            `${LIB}/drive/sealed-copy`,
            `${LIB}/drive/share-ended`,
        ],
        specs: [...TRUST, 'clean-copies', 'editing-access'],
    },
    {
        paths: [`${LIB}/drive/rotation`, `${LIB}/drive/move-across`],
        specs: [...TRUST, 'family-sharing'],
    },
    {
        paths: [`${DRIVE}/dialogs/report-dialog`, `${LIB}/admin/`, `${APP}/admin/`],
        specs: ['admin-storage', 'reports'],
    },
    { paths: [`${APP}/_drive/admin.`], specs: ['reports'] },
    // The locked screen of the drive and of the pages beside it.
    {
        paths: ['apps/web/src/components/auth/lock-gate'],
        specs: ['drive', 'palette', 'referrals', 'reports'],
    },
    { paths: ['apps/web/src/routes/s/'], specs: ['links', 'reports'] },
    { paths: ['apps/web/src/routes/__root', 'apps/web/src/routes/api/'], specs: BROAD },
    {
        paths: [
            'apps/web/src/routes/login/',
            'apps/web/src/routes/recover/',
            'apps/web/src/routes/register/',
        ],
        specs: [...SESSION, ...TWO_STEP, 'signup', 'typed-early'],
    },
    { paths: ['apps/web/src/routes/join/'], specs: FAMILIES },
    { paths: [`${LIB}/auth/mailed-token`], specs: ['affiliate-invite', ...FAMILIES] },
    {
        paths: ['apps/web/src/components/auth/', `${LIB}/auth/`, 'packages/auth/src/signup-code'],
        specs: [...SESSION, ...TWO_STEP, 'account', 'signup', 'typed-early'],
    },
    {
        paths: [
            'apps/web/src/components/account/',
            `${LIB}/account/`,
            `${APP}/account`,
            `${APP}/settings/`,
        ],
        specs: [...SESSION, ...TWO_STEP, 'account'],
    },
    {
        paths: ['apps/web/src/components/account/recovery-phrase'],
        specs: ['recover', 'signup'],
    },
    {
        paths: [
            `${APP}/recovery-key`,
            `${APP}/settings/security/recovery-phrase`,
            'apps/web/src/routes/_authenticated/setup/',
        ],
        specs: ['recover', 'signup'],
    },
    {
        paths: [
            'apps/web/src/components/account/account-family',
            'apps/web/src/components/families/',
            `${DRIVE}/family-`,
            `${DRIVE}/area-notice`,
            `${LIB}/families/`,
            `${LIB}/groups/`,
            `${APP}/_drive/families/`,
            `${APP}/_drive/family/`,
            'packages/groups/src/',
        ],
        specs: FAMILIES,
    },
    { paths: ['e2e/fixtures/start-over.ts'], specs: ['first-use', 'families'] },
    { paths: [`${APP}/_drive/contacts`], specs: ['contacts'] },
    {
        paths: [
            `${APP}/_unlocked`,
            'apps/web/src/components/affiliates/',
            'apps/web/src/routes/r/',
        ],
        specs: ['affiliate-invite', 'referrals'],
    },
    {
        paths: ['apps/web/src/routes/affiliate-invite/', 'packages/emails/src/affiliates'],
        specs: ['affiliate-invite'],
    },
    {
        paths: [
            `${LIB}/billing/`,
            `${APP}/billing`,
            `${APP}/settings/storage`,
            'packages/billing/src/',
        ],
        specs: ['account', 'affiliate-invite', 'referrals'],
    },
    // The public site: no spec reads its words, and CORE has the headers and sign-in.
    {
        paths: [
            'DESIGN.md',
            'apps/web/public/',
            'apps/web/src/components/dither-kit/',
            'apps/web/src/components/family-scenes/',
            'apps/web/src/components/marks/',
            'apps/web/src/components/site/',
            'apps/web/src/components/stageshow/',
            'apps/web/src/routes/',
            `${LIB}/site/`,
        ],
        specs: ['return'],
    },
    {
        paths: [`${LIB}/api/auth`, 'packages/auth/src/'],
        specs: [...SESSION, ...TWO_STEP, 'account'],
    },
    {
        paths: [`${LIB}/api/drive`, 'packages/drive/src/'],
        specs: [
            ...LISTS,
            ...TRUST,
            'editing-access',
            'editing-conflicts',
            'editing-files',
            'reports',
            'upload-tabs',
            'writes-beside-uploads',
        ],
    },
    // What lets a write go, and what waits for it: a family's key change and the question before an
    // editor's save wait there too, and only these specs hold one of them open.
    {
        paths: [
            'packages/drive/src/client.ts',
            'packages/drive/src/save-runs.ts',
            'packages/drive/src/transfers.ts',
            'packages/drive/src/write-gate.ts',
            `${LIB}/drive/transfers/transfers.ts`,
        ],
        specs: ['families', 'editing-image-sharing'],
    },
    // What someone else's move or rename replaced, checked and put right by the owner's browser.
    {
        paths: [
            'crates/hushos-core/fixtures/kept-cases',
            'packages/crypto/src/drive/kept',
            'packages/crypto/src/groups/area-ledger',
            'packages/crypto/src/groups/rotation-records',
            'packages/db/src/kept',
            'packages/drive/src/client.ts',
            'packages/drive/src/kept',
            `${DRIVE}/restored-line`,
            `${LIB}/drive/kept-items`,
            `${LIB}/drive/restored`,
            `${LIB}/drive/rotation`,
        ],
        specs: ['families', 'kept-items', 'sharing'],
    },
    { paths: [`${LIB}/api/groups`], specs: FAMILIES },
    { paths: [`${LIB}/api/admin`], specs: ['admin-storage', 'reports'] },
    { paths: [`${LIB}/api/billing`], specs: ['account', 'referrals'] },
    {
        paths: ['packages/db/src/drive'],
        specs: [...LISTS, ...TRUST, 'editing-access', 'editing-conflicts', 'reports'],
    },
    { paths: ['packages/db/src/groups'], specs: FAMILIES },
    {
        paths: ['packages/db/src/auth', 'packages/db/src/two-step'],
        specs: [...SESSION, ...TWO_STEP],
    },
    { paths: ['packages/db/src/billing'], specs: ['account', 'referrals'] },
    { paths: ['packages/crypto/src/groups/'], specs: [...FAMILIES, ...TRUST] },
    { paths: ['packages/crypto/src/trust/'], specs: TRUST },
    { paths: ['packages/crypto/src/drive/'], specs: [...BROAD, ...TRUST, 'tar'] },
    { paths: ['packages/crypto/src/account/'], specs: [...SESSION, ...TWO_STEP, ...TRUST] },
];

/*
 * Taken on demand: the pictures for the site and the stores, and what needs DRIVE_ADD_LINKS_ENABLED. CI runs them
 * only to skip them.
 */
export const ON_DEMAND = ['screenshots', 'screenshots-two-step', 'add-links-family'];

export const SPECS = readdirSync(import.meta.dir)
    .filter((name) => name.endsWith('.spec.ts'))
    .map((name) => basename(name, '.spec.ts'));

/* What in the table no longer matches the repository's files. */
export function areaProblems(files: string[]) {
    const listed = new Set([...CORE, ...BROAD, ...ON_DEMAND, ...AREAS.flatMap((a) => a.specs)]);
    return [
        ...SPECS.filter((spec) => !listed.has(spec)).map(
            (spec) =>
                `e2e/${spec}.spec.ts is in no area of e2e/areas.ts: add it to the code it tests.`,
        ),
        ...files
            .filter((file) => /^e2e\/.+\/.+\.spec\.ts$/.test(file))
            .map((file) => `${file} is in a folder, where nothing looks for it: put it in e2e/.`),
        ...[...listed]
            .filter((spec) => !SPECS.includes(spec))
            .map((spec) => `e2e/areas.ts names e2e/${spec}.spec.ts, which is gone.`),
        ...AREAS.flatMap((area) => area.paths)
            .filter((path) => !files.some((file) => file.startsWith(path)))
            .map((path) => `e2e/areas.ts names ${path}, where nothing is.`),
    ];
}

/* A helper more specs than this import is not run by way of all of them. */
const MANY = 10;

/* The specs that import a helper of theirs, directly or through another. */
function specsImporting(helper: string) {
    const sources = new Map(
        readdirSync(import.meta.dir)
            .filter((name) => name.endsWith('.ts'))
            .map((name) => [
                basename(name, '.ts'),
                readFileSync(join(import.meta.dir, name), 'utf8'),
            ]),
    );
    const found = new Set<string>();
    const visit = (module: string) => {
        for (const [name, source] of sources) {
            if (found.has(name) || !source.includes(`'./${module}'`)) continue;
            found.add(name);
            visit(name);
        }
    };
    visit(helper);
    return [...found]
        .filter((name) => name.endsWith('.spec'))
        .map((name) => name.slice(0, -'.spec'.length));
}

/* What no browser spec can tell apart: prose, tests, other apps, and what only developers run. */
const NOT_THE_APP = [
    /^(docs|crates|scripts|apps\/ios|apps\/android|\.[^/]+)\//,
    /^(packages\/[^/]+|apps\/web)\/scripts\//,
    /^packages\/config\//,
    /(^|\/)(test|fuzz|__fixtures__)\//,
    /\.md$|\.test\.tsx?$|vitest\.config\.ts$/,
    /(^|\/)(Dockerfile|docker-entrypoint\.sh|compose[^/]*\.yaml|components\.json|\.[^/]+)$/,
    /^(Cargo\.(toml|lock)|LICENSE|oxfmt\.config\.ts|release-please-config\.json|rust[^/]*|turbo\.json)$/,
    /^e2e\/(areas|timing-reporter|global-setup)\.ts$|^e2e\/durations\.json$/,
];

/* The browser specs one changed file asks for. */
export function specsFor(file: string): string[] {
    const spec = /^e2e\/(.+)\.spec\.ts$/.exec(file)?.[1];
    if (spec) return SPECS.includes(spec) ? [spec] : [];
    const areas = AREAS.filter((area) => area.paths.some((path) => file.startsWith(path)));
    if (areas.length > 0 && !/\.test\.tsx?$/.test(file)) {
        const specs = areas.flatMap((area) => area.specs);
        return specs.length > 0 ? [...CORE, ...specs] : [];
    }
    if (NOT_THE_APP.some((pattern) => pattern.test(file))) return [];
    const helper = /^e2e\/([^/]+)\.ts$/.exec(file)?.[1];
    if (helper) {
        const importing = specsImporting(helper);
        return importing.length > MANY ? BROAD : importing;
    }
    return BROAD;
}
