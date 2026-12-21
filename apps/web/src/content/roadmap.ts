/*
 * The public roadmap (/roadmap), and the one place it is written: what has
 * shipped, what is being built, and what is planned. A pull request that
 * reaches hushos.com (merged and switched on), starts, drops or changes
 * something here updates this file and `updated` in the same pull request
 * (AGENTS.md).
 *
 * Every Shipped item says the month it reached hushos.com, and only what the
 * code does; Now, Next and Later never carry a date, because work ships when
 * it is ready. roadmap.test.ts holds the file to that.
 */

import type { LinkProps } from '@tanstack/react-router';

export type RoadmapArea = 'Drive' | 'Families' | 'Apps' | 'Messages' | 'Teams' | 'Platform';
export type RoadmapStatus = 'shipped' | 'now' | 'next' | 'later';

/*
 * Where an item points: a blog post (by slug), a page on this site, a document
 * in the repository's docs/ folder, a release (by tag) on GitHub, or a phone app's store listing
 * (the URL this server is configured with; left out where it has none, as a self-hosted copy may).
 */
export type RoadmapLink =
    | { kind: 'blog'; slug: string; label: string }
    /* Typed by the router: a page that doesn't exist fails the typecheck. */
    | { kind: 'page'; to: NonNullable<LinkProps['to']>; label: string }
    | { kind: 'docs'; path: string; label: string }
    | { kind: 'release'; tag: string; label: string }
    | { kind: 'store'; platform: 'ios' | 'android'; label: string };

type Base = {
    /* The item's anchor on the page (/roadmap#<id>): lowercase words and hyphens, never reused. */
    id: string;
    title: string;
    /* One or two plain sentences. */
    body: string;
    area: RoadmapArea;
    links?: RoadmapLink[];
};
export type ShippedItem = Base & { status: 'shipped'; month: string };
export type PlannedItem = Base & { status: 'now' | 'next' | 'later' };
export type RoadmapItem = ShippedItem | PlannedItem;

export type RoadmapSection = {
    status: RoadmapStatus;
    title: string;
    /* One line under the section's heading. */
    summary: string;
    items: RoadmapItem[];
};

/* The day this file last changed what the page says (YYYY-MM-DD). */
export const updated = '2026-12-22';

export const sections: RoadmapSection[] = [
    {
        status: 'shipped',
        title: 'Shipped',
        summary: 'Live at hushos.com, and in a self-hosted copy that runs the latest code.',
        items: [
            {
                id: 'two-step-sign-in',
                status: 'shipped',
                month: 'November 2026',
                area: 'Platform',
                title: 'Two-step sign-in',
                body: 'After your password, a passkey or security key, a code from an authenticator app, one of ten backup codes, or your recovery phrase. You choose which is asked for first. It’s asked for at sign-in and before you change your password or your keys, turn the step off, add or remove a way to pass it, or delete your account. Turn it on in Account → Two-step sign-in; phones need version 1.6 to sign in once it’s on, and version 1.7 to use a passkey, in the apps on hushos.com.',
                links: [
                    {
                        kind: 'blog',
                        slug: 'two-step-sign-in',
                        label: 'How it works',
                    },
                ],
            },
            {
                id: 'security-keys-and-device-approval',
                status: 'shipped',
                month: 'November 2026',
                area: 'Platform',
                title: 'Approving a sign-in on another device',
                body: 'A device you’re already signed in on can confirm a new sign-in: the new screen shows two digits and a word, and you type them on the other device, or scan the screen with your phone. It sits beside a passkey and the authenticator app as a second step, and you choose which one HushOS asks for first. On the web now, and in the iPhone and Android apps from the next version. Turn it on in Account → Two-step sign-in.',
                links: [
                    {
                        kind: 'blog',
                        slug: 'two-step-sign-in',
                        label: 'How it works',
                    },
                    {
                        kind: 'docs',
                        path: 'docs/two-step-design.md',
                        label: 'Read the two-step design',
                    },
                ],
            },
            {
                id: 'phone-notifications',
                status: 'shipped',
                month: 'November 2026',
                area: 'Apps',
                title: 'Notifications on your phone',
                body: 'The same notifications in the iPhone and Android apps from version 1.4.1. They pass through push.hushos.com, which hands Apple and Google a random event ID and nothing about what happened. Turn them on in Account → Notifications.',
                links: [{ kind: 'blog', slug: 'notifications', label: 'How they stay private' }],
            },
            {
                id: 'browser-notifications',
                status: 'shipped',
                month: 'November 2026',
                area: 'Platform',
                title: 'Notifications in your browser',
                body: 'New sign-ins, removed devices, shares and family invitations, while HushOS is closed. A notification carries only a random event ID, encrypted to your browser; HushOS writes the words on your computer. On by default on self-hosted servers too, from version 1.11.',
                links: [{ kind: 'blog', slug: 'notifications', label: 'How they stay private' }],
            },
            {
                id: 'app-sign-up',
                status: 'shipped',
                month: 'November 2026',
                area: 'Apps',
                title: 'Create your account in the app',
                body: 'Make your account on your phone, without the web: confirm your email, choose a password, save your recovery kit, and your drive opens. On iPhone and Android from version 1.2.',
            },
            {
                id: 'phone-apps',
                status: 'shipped',
                month: 'November 2026',
                area: 'Apps',
                title: 'The iPhone app on the App Store',
                body: 'The same folders, sharing, links, families, files kept on the phone and HushOS in the phone’s Files app as the Android app, with Scan document. For iPhone, on iOS 26 and later.',
                links: [
                    { kind: 'store', platform: 'ios', label: 'Get it on the App Store' },
                    { kind: 'blog', slug: 'phone-apps', label: 'Read the announcement' },
                ],
            },
            {
                id: 'families-on-phones',
                status: 'shipped',
                month: 'November 2026',
                area: 'Apps',
                title: 'Families on iPhone',
                body: 'Family folders in the iPhone app, with joining, inviting and letting people in, as in the Android app.',
            },
            {
                id: 'family-sharing',
                status: 'shipped',
                month: 'December 2026',
                area: 'Families',
                title: 'Sharing from family folders',
                body: 'A family’s managers choose whether anyone in it may share family files with people outside the family, and who: nobody, managers, or everyone. Shares stay when the person who made them leaves, managers can see and end any of them, and turning sharing off ends them all. On the web and in the iPhone and Android apps.',
            },
            {
                id: 'families',
                status: 'shipped',
                // The month families are switched on at hushos.com, set when this is merged.
                month: 'November 2026',
                area: 'Families',
                title: 'Family plans',
                body: 'One plan’s storage for up to 20 people, covering everyone’s own files and the family folders. Someone who manages the family lets each newcomer in, and anyone in it can check the others with twelve words. On the web and in the iPhone and Android apps.',
                links: [{ kind: 'blog', slug: 'family-plans', label: 'Read the announcement' }],
            },
            {
                id: 'releases',
                status: 'shipped',
                month: 'October 2026',
                area: 'Platform',
                title: 'Numbered releases',
                body: 'One version number for the whole of HushOS since its first release, 0.9.0, with release notes on GitHub and image tags to match, such as 1.4.1, 1.4 and 1, so a self-hosted server can follow releases instead of every change.',
                links: [
                    {
                        kind: 'docs',
                        path: 'docs/self-hosting.md',
                        label: 'Pin a self-hosted server to a release',
                    },
                ],
            },
            {
                id: 'android-app',
                status: 'shipped',
                month: 'October 2026',
                area: 'Apps',
                title: 'The Android app on Google Play',
                body: 'Your folders, sharing and links, files kept on the phone to open without a connection, and HushOS in the phone’s Files app. It’s on Google Play, and its APK is also on each GitHub release.',
                links: [{ kind: 'store', platform: 'android', label: 'Get it on Google Play' }],
            },
            {
                id: 'devices',
                status: 'shipped',
                month: 'October 2026',
                area: 'Platform',
                title: 'Your devices',
                body: 'See every device signed in to your account, rename it, and sign it out with your password. You get an email when a new device signs in or a device is removed.',
            },
            {
                id: 'post-quantum-signatures',
                status: 'shipped',
                month: 'October 2026',
                area: 'Platform',
                title: 'Post-quantum signatures on your identity',
                body: 'Your identity, its key changes and every share between accounts are signed with ML-DSA-65 beside Ed25519, so a future quantum computer can’t forge them to move your contacts onto someone else’s keys. File and folder signatures stay Ed25519 for now.',
                links: [
                    {
                        kind: 'docs',
                        path: 'docs/identity-pq-design.md',
                        label: 'Read the design',
                    },
                ],
            },
            {
                id: 'drive',
                status: 'shipped',
                month: 'September 2026',
                area: 'Drive',
                title: 'HushOS Drive 1.0',
                body: 'Files and folders, locked on your device before they leave it, with previews, versions and Trash. Search and tags work on your device, so nothing you look for reaches us.',
                links: [{ kind: 'blog', slug: 'hushos-1-0', label: 'Read the announcement' }],
            },
            {
                id: 'sharing',
                status: 'shipped',
                month: 'September 2026',
                area: 'Drive',
                title: 'Sharing and links',
                body: 'Share a folder or file with people who can view or edit it, or send a link that needs no account, with an optional password and end date. Stopping a share or turning off a link replaces the folder keys beneath it, so later changes are sealed to keys the removed person never had.',
            },
            {
                id: 'post-quantum-sharing',
                status: 'shipped',
                month: 'September 2026',
                area: 'Platform',
                title: 'Post-quantum sharing',
                body: 'Shares between accounts are sealed with X25519 and ML-KEM-768 together, so breaking X25519 with a quantum computer later isn’t enough to open one in a copy of our database taken today.',
                links: [{ kind: 'blog', slug: 'post-quantum-sharing', label: 'How it works' }],
            },
            {
                id: 'sign-in',
                status: 'shipped',
                month: 'September 2026',
                area: 'Platform',
                title: 'Sign-in that keeps your password',
                body: 'Your password is checked without ever leaving your device, not even as a scrambled copy.',
                links: [
                    {
                        kind: 'blog',
                        slug: 'why-your-password-never-leaves-your-device',
                        label: 'How it works',
                    },
                ],
            },
            {
                id: 'recovery-kit',
                status: 'shipped',
                month: 'September 2026',
                area: 'Platform',
                title: 'The recovery kit',
                body: 'A 24-word recovery phrase you print or write down once. It is the only way back in if you forget your password, because nobody else holds your keys.',
                links: [{ kind: 'page', to: '/security', label: 'Read about security' }],
            },
            {
                id: 'self-hosting',
                status: 'shipped',
                month: 'September 2026',
                area: 'Platform',
                title: 'Run it yourself',
                body: 'HushOS is open source. Run your own copy with Docker Compose, free; you choose how much space each account gets.',
                links: [
                    {
                        kind: 'docs',
                        path: 'docs/self-hosting.md',
                        label: 'Read the self-hosting guide',
                    },
                ],
            },
        ],
    },
    {
        status: 'now',
        title: 'Now',
        summary: 'Being built, or built and being finished.',
        items: [
            {
                id: 'companies',
                status: 'now',
                area: 'Teams',
                title: 'HushOS for companies',
                body: 'Folders that belong to the company, admins who add and remove people, with policies and an audit log, your own domain and single sign-on, and a choice of where files are kept, including your own storage bucket. Admins of a company plan will be able to open the company’s folders, through a key the company holds.',
                links: [{ kind: 'page', to: '/teams', label: 'HushOS for teams today' }],
            },
            {
                id: 'desktop-apps',
                status: 'now',
                area: 'Apps',
                title: 'Desktop apps',
                body: 'HushOS in your computer’s file manager, the way it is in the Files app on a phone. The Mac app is being built first, then Windows and Linux. There is nothing to download yet.',
                links: [{ kind: 'docs', path: 'docs/client-design.md', label: 'Read the design' }],
            },
            {
                id: 'editing',
                status: 'now',
                area: 'Drive',
                title: 'Editing in the browser',
                body: 'Text, code and Markdown files can now be edited on the web, iPhone and Android: everything happens on your device, one editing session keeps one new encrypted version however often you save (the version before it stays in history), and a file keeps its own encoding and line endings. What you type and haven’t saved is kept sealed on that device a couple of seconds after you type it, and after a closed tab, a closed app or a lock, reopening the file restores the last draft that was kept. Markdown shows a preview beside the source that follows your typing and scrolls with it, on wide phone screens too, and draws Mermaid diagrams on the web. CSV and TSV files open as a table beside their text, on all three: change a cell, add, move or remove rows and columns, and the file keeps its separators and quotes, with every cell you didn’t touch saved exactly as it was, line breaks included, unless the file mixes Windows and Unix line breaks some other way than rows one way and cells another (then a save writes them all as most of the file has them, as the text editor does). Photos and other images (JPEG, PNG, WebP and HEIC) can be cropped, turned, flipped, resized, marked with arrows, boxes, a highlighter and text in any colour, each of which can be moved, changed, turned and put over or under the others until you close the editor, and redacted with solid boxes, on all three; a save keeps the colour profile and, unless you ask to remove them, the date, camera and location the photo was taken with, never the small pictures of the original that cameras tuck beside them, and a HEIC is saved as a new JPEG beside it, and a motion photo as a new picture beside it, so its video is never lost. A redacted picture is saved as a new file by default, so the unredacted one isn’t left in the history, or replaces the original and deletes its earlier versions once you confirm. On the web, a crop alone of an ordinary (baseline, upright) JPEG, its edges moved inward to the JPEG’s own 8 or 16-pixel blocks, keeps every pixel as it was; every other save is encoded again, at high quality. When you share a photo or make a link to it, Remove location and camera details shares a copy made on your device without them (or, if you choose, replaces the photo and deletes its earlier versions after asking); a moving image or a motion photo is left as it is. Info shows when, where and with what a photo was taken, and opens the place in a map only when you ask.',
                links: [{ kind: 'docs', path: 'docs/editing-design.md', label: 'Read the design' }],
            },
            {
                id: 'file-tools',
                status: 'now',
                area: 'Drive',
                title: 'File tools',
                body: 'Open zip and tar archives without downloading them, extract them, or compress files into one. Turn photos into a PDF, merge or split PDFs, and convert images, HEIC included, all on your device. Zip, tar and tar.gz archives already open as a list you can browse, preview and download from, a selection of photos already becomes one PDF, with location and camera details left out, PDFs can have their pages turned, reordered, removed, split or merged, or be saved as images, a zip, tar or tar.gz extracts into a new folder beside it, large files inside it included, a selection of files and folders compresses into one zip saved beside them, and images convert to JPEG, PNG or WebP, made smaller if you like, keeping their colours and, unless you ask to remove them, their location and camera details, on the web, iPhone and Android. HEIC photos convert on iPhone, Android and in Safari.',
                links: [
                    { kind: 'docs', path: 'docs/file-tools-design.md', label: 'Read the design' },
                ],
            },
        ],
    },
    {
        status: 'next',
        title: 'Next',
        summary: 'What we plan to build once the work above is done.',
        items: [],
    },
    {
        status: 'later',
        title: 'Later',
        summary: 'Planned, not promised. What comes first depends on what people need.',
        items: [
            {
                id: 'passkeys',
                status: 'later',
                area: 'Platform',
                title: 'Sign in with a passkey',
                body: 'No password: a passkey on your phone, computer or security key signs you in and unlocks your account. It needs a browser or security key that supports it, and your recovery phrase stays the way back in if you lose your passkeys.',
            },
            {
                id: 'notes-documents',
                status: 'later',
                area: 'Drive',
                title: 'Notes and documents',
                body: 'Write notes and documents in HushOS itself, kept under the same keys as your files. This is new writing, apart from editing the files you already have.',
                links: [{ kind: 'blog', slug: 'hushos-1-0', label: 'Where it fits' }],
            },
            {
                id: 'editing-together',
                status: 'later',
                area: 'Drive',
                title: 'Editing together',
                body: 'Edit the same document with other people at the same time, with every change end-to-end encrypted between your devices.',
                links: [
                    {
                        kind: 'docs',
                        path: 'docs/editing-together-design.md',
                        label: 'Read the design',
                    },
                ],
            },
            {
                id: 'messages',
                status: 'later',
                area: 'Messages',
                title: 'Messages',
                body: 'Messages with the people already in your contacts, locked on your device the way your files are.',
                links: [{ kind: 'blog', slug: 'hushos-1-0', label: 'Where it fits' }],
            },
        ],
    },
];
