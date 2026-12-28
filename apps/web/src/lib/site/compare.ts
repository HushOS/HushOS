/*
 * The comparison pages, as data. Each row names one thing a person deciding between two drives
 * would ask, and answers it for both in words anybody can follow: a short answer first, a detail
 * only where there is more to know. Where the other service is the better pick, the page says so.
 *
 * Every fact about another service was read on its own public pages on the entry's `checked` day,
 * which the page shows beside links to those pages (`sources`). What couldn't be read there isn't
 * said. Every fact about HushOS is one /security or the code states today.
 */

import {
    type ComparisonSlug,
    comparisonNames,
    FAMILY_TOPIC,
    OPEN_TOPIC,
} from '@/lib/site/compare-names';
import { familyPlanPrice } from '@/lib/site/family-compare';

export type Answer = {
    /* The answer at a glance: "It can.", "Up to 15 GB.". */
    short: string;
    /* The rest of what is true, when there is more to say. */
    detail?: string;
};

type Row = { topic: string; hushos: Answer; other: Answer };

/* A reason to pick one of the two: what the reader wants, and what that service does about it. */
export type Pick = { want: string; does: string };

/*
 * One size of customer, and what the other service charges them for a year in US dollars. HushOS's
 * side comes from the live catalogue: its plan of `ours` size, for as many people.
 */
export type PriceRow = {
    who: string;
    people: number;
    /* The size to look for in HushOS's catalogue, as shown there: "500 GB". */
    ours: string;
    other: { year: string; plan: string } | { none: string; detail?: string };
};

type Contents = {
    /* Whose own pages the facts were read on: "Google". */
    maker: string;
    /* The page's title and description in search results and shared links. */
    title: string;
    description: string;
    /* The short answer to the page's question, under its title and on its social card. */
    summary: string;
    checked: string;
    /* The maker's own pages the facts were read on. */
    sources: { label: string; url: string }[];
    rows: Row[];
    /* What a year costs, side by side, where the maker's prices could be read; `note` is what else they buy. */
    prices?: { rows: PriceRow[]; note?: string };
    /* Where HushOS is the better pick, and where the other service is: as many of each. */
    ours: Pick[];
    theirs: Pick[];
    /* How to bring files across: get them out, then the same two steps for everybody. */
    getOut: string;
    questions: { q: string; a: string }[];
    /* The picture of HushOS the page shows. */
    picture: 'family' | 'share';
};

export type Comparison = Contents & { slug: ComparisonSlug; name: string };

const HUSHOS = {
    [OPEN_TOPIC]: {
        short: 'No.',
        detail: 'Files and their names are locked on your device before they’re sent. If somebody who can open a shared item reports it, we see that item.',
    },
    Sharing: {
        short: 'With people, or by link.',
        detail: 'People can view or edit. A link needs no account to open, and can have a password and an end date on every plan.',
    },
    [FAMILY_TOPIC]: {
        short: 'Up to 20 people.',
        detail: 'They share up to 4 TB. Everyone’s own files stay private, even from whoever pays.',
    },
    'Free space': {
        short: '2 GB.',
        detail: 'And more when friends you invite join.',
    },
    Apps: {
        short: 'iPhone, Android and the web.',
        detail: 'Keep files on the phone to open without a connection, and scan paper into a PDF. On a computer, HushOS runs in the browser.',
    },
    Editing: {
        short: 'Text, tables, photos and PDF pages.',
        detail: 'On the web and both phones. Word, Excel and PowerPoint files open to read.',
    },
    'If you forget your password': {
        short: 'Your 24 words get you back in.',
        detail: 'With them and a link we email you, you set a new password, and your files stay as they were.',
    },
    'Is the code open?': {
        short: 'Yes, the apps and the server.',
        detail: 'Anyone can read it, or run their own HushOS for free.',
    },
    'Where files are kept': {
        short: 'In the European Union.',
        detail: 'By HushOS, Inc., a company in Delaware in the United States.',
    },
} satisfies Record<string, Answer>;

/* The rows a page has, in the order HUSHOS names them. */
function rows(others: Partial<Record<keyof typeof HUSHOS, Answer>>): Row[] {
    return (Object.keys(HUSHOS) as (keyof typeof HUSHOS)[]).flatMap((topic) => {
        const other = others[topic];
        return other ? [{ topic, hushos: HUSHOS[topic], other }] : [];
    });
}

const MORE_THAN_SIX = {
    want: 'There are more than six of you.',
    does: 'One HushOS plan holds up to 20 people.',
};
const FAMILY_AT_ALL = {
    want: 'It’s for the family.',
    does: 'Up to 20 people share one plan. Everyone gets the family folders, and nobody gets your own files.',
};
const OPEN_SERVER = {
    want: 'You’d rather check than trust.',
    does: 'The code of the apps and the server is public, and you can run the whole thing yourself.',
};
const PRIVATE_FROM_US = {
    want: 'You want files the company can’t open.',
    does: 'HushOS locks them, names included, before they leave your device. There’s no setting to find.',
};
const LINKS = {
    want: 'You send things to people without an account.',
    does: 'Every link can have a password and an end date, on the free plan too.',
};

const FORGOTTEN = {
    q: 'What if I forget my HushOS password?',
    a: 'When you sign up you save 24 words. With them and a link we email you, you set a new password, and your files stay exactly as they were. Keep the words somewhere safe: we can’t look them up for you.',
};
const tryBoth = (name: string) => ({
    q: `Can I try HushOS and keep ${name}?`,
    a: `Yes. HushOS starts free with 2 GB and asks for no card, and it never touches what you keep in ${name}. Start with one folder that matters and see how it feels.`,
});

const contents: Record<ComparisonSlug, Contents> = {
    'google-drive': {
        maker: 'Google',
        title: 'HushOS vs Google Drive: who can open your files?',
        description:
            'Google Drive gives you up to 15 GB, and Google can open what’s in it. HushOS locks files on your device first. Sharing, families and moving, side by side.',
        summary:
            'Google Drive is roomier and better for writing together. HushOS is the one that can’t look inside.',
        checked: '2026-12-28',
        sources: [
            {
                label: 'Privacy in Drive',
                url: 'https://support.google.com/drive/answer/10375054?hl=en',
            },
            { label: 'Plans', url: 'https://one.google.com/about/plans' },
            { label: 'Docs', url: 'https://workspace.google.com/products/docs/' },
            {
                label: 'Sharing with family',
                url: 'https://support.google.com/googleone/answer/9004015?hl=en',
            },
            {
                label: 'Sharing files',
                url: 'https://support.google.com/drive/answer/2494822?hl=en',
            },
        ],
        rows: rows({
            [OPEN_TOPIC]: {
                short: 'It can.',
                detail: 'Files are encrypted on Google’s servers. Google says it opens private ones only with your permission or when the law requires it.',
            },
            Sharing: {
                short: 'With people, or by link.',
                detail: 'They can view, comment or edit. End dates are for work and school accounts.',
            },
            [FAMILY_TOPIC]: {
                short: 'Up to 6 people.',
                detail: 'On plans of 100 GB and more. The family sees only what you share with them.',
            },
            'Free space': {
                short: 'Up to 15 GB.',
                detail: 'Drive, Gmail and Photos share it.',
            },
            Apps: {
                short: 'Web, Windows, Mac, Android and iPhone.',
                detail: 'The computer app keeps your files in reach there too.',
            },
            Editing: {
                short: 'Docs, Sheets and Slides.',
                detail: 'With several people at once.',
            },
        }),
        ours: [PRIVATE_FROM_US, MORE_THAN_SIX, LINKS],
        theirs: [
            {
                want: 'You write documents together.',
                does: 'Docs, Sheets and Slides let several people type at once.',
            },
            {
                want: 'You need plenty of free space.',
                does: 'Up to 15 GB, for Drive, Gmail and Photos together.',
            },
            {
                want: 'You want photos backed up by themselves.',
                does: 'Google Photos does it on iPhone and Android.',
            },
        ],
        getOut: 'Google Takeout packs everything into zip files; open them first. Or download the folders you want.',
        questions: [
            {
                q: 'Can Google read my files in Drive?',
                a: 'It’s able to. Google encrypts files on its own servers and says it opens your private content only with your permission or when the law requires it. It also says Drive doesn’t use your information for ads. HushOS works the other way round: files are locked on your device first, so what reaches us is already shut.',
            },
            tryBoth('Google Drive'),
            FORGOTTEN,
        ],
        picture: 'share',
    },
    'proton-drive': {
        maker: 'Proton',
        title: 'HushOS vs Proton Drive: which is better for a family?',
        description:
            'Both lock files before they upload. HushOS takes up to 20 people on one plan and opens its server code; Proton adds mail, a VPN and photo backup. Prices too.',
        summary:
            'Neither company can open your files. HushOS fits bigger families and opens all of its code. Proton does more besides storage.',
        checked: '2026-12-28',
        sources: [
            { label: 'Plans and prices', url: 'https://proton.me/drive/pricing' },
            { label: 'Proton Family', url: 'https://proton.me/family' },
            { label: 'Security', url: 'https://proton.me/drive/security' },
            { label: 'Links', url: 'https://proton.me/support/drive-shareable-link' },
            { label: 'Photos', url: 'https://proton.me/drive/photo-storage' },
            { label: 'Docs', url: 'https://proton.me/drive/docs' },
            { label: 'Apps', url: 'https://proton.me/drive/download' },
        ],
        rows: rows({
            [OPEN_TOPIC]: {
                short: 'No.',
                detail: 'Files and their names are encrypted on your device.',
            },
            Sharing: {
                short: 'With people, or by link.',
                detail: 'Links can have a password and an end date, and can let somebody without an account add files.',
            },
            [FAMILY_TOPIC]: {
                short: 'Up to 6 people.',
                detail: '3 TB, split between them. Each has a separate account and shares from there.',
            },
            'Free space': {
                short: 'Up to 5 GB.',
                detail: 'It starts at 2 GB, and a few setup steps bring the rest.',
            },
            Apps: {
                short: 'Web, Windows, Mac, Android and iPhone.',
                detail: 'The computer apps sync by themselves, and the phone apps can back up your photos.',
            },
            Editing: {
                short: 'Documents and spreadsheets.',
                detail: 'Encrypted, and with several people at once.',
            },
            'Is the code open?': {
                short: 'The apps, yes.',
                detail: 'Proton publishes its apps and encryption code, and outside audits of them.',
            },
            'Where files are kept': {
                short: 'In Switzerland and Germany.',
                detail: 'By Proton, a Swiss company, on its own servers.',
            },
        }),
        prices: {
            rows: [
                {
                    who: 'One person, 200 GB',
                    people: 1,
                    ours: '200 GB',
                    other: { year: '$47.88', plan: 'Drive Plus, 200 GB' },
                },
                {
                    who: 'One person, 500 GB',
                    people: 1,
                    ours: '500 GB',
                    other: { year: '$119.88', plan: 'Proton Unlimited, 500 GB' },
                },
                {
                    who: 'Six people',
                    people: 6,
                    ours: '2 TB',
                    other: { year: familyPlanPrice('Proton Family'), plan: 'Proton Family, 3 TB' },
                },
                {
                    who: 'Ten people',
                    people: 10,
                    ours: '2 TB',
                    other: { none: 'No plan this size.', detail: 'Proton Family stops at six.' },
                },
            ],
            note: 'Proton Unlimited and Proton Family include Proton’s mail, VPN and password manager.',
        },
        ours: [
            {
                want: 'There are more than six of you.',
                does: 'One HushOS plan holds up to 20 people. Proton Family stops at six.',
            },
            {
                want: 'You want one place for the family’s papers.',
                does: 'Everyone in the family can open the family folders. Your own files stay yours.',
            },
            {
                want: 'You’d rather check than trust.',
                does: 'The server’s code is public as well as the apps’, and you can run it yourself.',
            },
            {
                want: 'You share things that must stay private for years.',
                does: 'Sharing with people is designed to resist future quantum computers too.',
            },
        ],
        theirs: [
            {
                want: 'You want photos backed up by themselves.',
                does: 'Proton Drive does it on iPhone and Android.',
            },
            {
                want: 'You want a folder that syncs with your computer.',
                does: 'Proton has apps for Windows and Mac.',
            },
            {
                want: 'You write documents together.',
                does: 'Proton Docs and Sheets are encrypted too.',
            },
            {
                want: 'You want published audits, or mail and a VPN in the same plan.',
                does: 'Proton has both.',
            },
        ],
        getOut: 'Download your folders from Proton Drive in the browser.',
        questions: [
            {
                q: 'Is HushOS safer than Proton Drive?',
                a: 'They protect your files in much the same way: both lock files and their names on your device, and neither company can open them. Proton has published outside audits of its apps. HushOS publishes the code of its server as well as its apps, so anyone can check both or run their own.',
            },
            tryBoth('Proton Drive'),
            FORGOTTEN,
        ],
        picture: 'family',
    },
    dropbox: {
        maker: 'Dropbox',
        title: 'HushOS vs Dropbox: which one can’t open your files?',
        description:
            'Dropbox keeps a folder in step on every computer, and can open what’s in it. HushOS locks files on your device first. Links, families and moving across.',
        summary:
            'Dropbox is hard to beat at syncing a folder. HushOS is the one that can’t look inside.',
        checked: '2026-12-28',
        sources: [
            { label: 'Plans', url: 'https://www.dropbox.com/plans' },
            {
                label: 'Links',
                url: 'https://help.dropbox.com/share/set-link-permissions',
            },
            {
                label: 'Who can see your files',
                url: 'https://help.dropbox.com/security/file-access',
            },
            {
                label: 'Dropbox Family',
                url: 'https://help.dropbox.com/plans/dropbox-family-plan',
            },
            {
                label: 'Encrypted team folders',
                url: 'https://help.dropbox.com/security/encrypted-team-folders',
            },
            {
                label: 'Apps',
                url: 'https://help.dropbox.com/installs/system-requirements',
            },
        ],
        rows: rows({
            [OPEN_TOPIC]: {
                short: 'It can.',
                detail: 'Dropbox says its staff do so on rare occasions, such as when the law requires it. End-to-end encryption is for team folders on business plans.',
            },
            Sharing: {
                short: 'With people, or by link.',
                detail: 'Links with a password or an end date need a dearer plan than Plus.',
            },
            [FAMILY_TOPIC]: {
                short: 'Up to 6 people.',
                detail: '2 TB between them, private accounts, and one folder everybody can open.',
            },
            'Free space': { short: '2 GB.' },
            Apps: {
                short: 'Web, Windows, Mac, Linux, Android and iPhone.',
                detail: 'The computer apps keep a folder in step by themselves.',
            },
        }),
        ours: [PRIVATE_FROM_US, MORE_THAN_SIX, LINKS],
        theirs: [
            {
                want: 'You want a folder that syncs with your computer.',
                does: 'It’s what Dropbox is known for, on Windows, Mac and Linux.',
            },
            {
                want: 'One person needs a lot of room.',
                does: 'Dropbox Plus is 2 TB for one.',
            },
            {
                want: 'Up to six of you want one simple plan.',
                does: 'Dropbox Family is 2 TB, with a folder everybody can open.',
            },
        ],
        getOut: 'Copy the Dropbox folder on your computer. Make anything that’s online only available offline first.',
        questions: [
            {
                q: 'Does Dropbox have end-to-end encryption?',
                a: 'Only for teams. Dropbox offers it for chosen team folders on business plans such as Advanced and Enterprise. On HushOS every file is locked on your device before it’s sent, on every plan, the free one too.',
            },
            tryBoth('Dropbox'),
            FORGOTTEN,
        ],
        picture: 'family',
    },
    'icloud-drive': {
        maker: 'Apple',
        title: 'HushOS vs iCloud Drive: is iCloud private enough?',
        description:
            'iCloud Drive can be private, if you turn on Advanced Data Protection. HushOS is private from the start, on iPhone and Android. Families and prices compared.',
        summary:
            'iCloud Drive is private once you change a setting, and so must everyone you share with. HushOS is private from the start, on any phone.',
        checked: '2026-12-28',
        sources: [
            {
                label: 'How iCloud data is protected',
                url: 'https://support.apple.com/en-us/102651',
            },
            { label: 'iCloud+ prices', url: 'https://support.apple.com/en-us/108047' },
            {
                label: 'Sharing files',
                url: 'https://support.apple.com/guide/icloud/share-files-and-folders-mm708256356b/icloud',
            },
        ],
        rows: rows({
            [OPEN_TOPIC]: {
                short: 'It can, unless you change a setting.',
                detail: 'Advanced Data Protection is off to begin with. With it on, iCloud Drive is end-to-end encrypted.',
            },
            Sharing: {
                short: 'With people, or by link.',
                detail: 'Shared folders are end-to-end encrypted only if everyone in them has turned that setting on. “Anyone with the link” never is.',
            },
            [FAMILY_TOPIC]: {
                short: 'Up to 6 people.',
                detail: 'You can share any iCloud+ plan with five others in your family.',
            },
            'Free space': { short: '5 GB.' },
            Apps: {
                short: 'iPhone, iPad, Mac, Windows and the web.',
                detail: 'On Apple’s own devices it’s built in.',
            },
        }),
        prices: {
            rows: [
                {
                    who: 'One person, 200 GB',
                    people: 1,
                    ours: '200 GB',
                    other: { year: '$35.88', plan: 'iCloud+ 200 GB, paid monthly' },
                },
                {
                    who: 'Six people, 2 TB',
                    people: 6,
                    ours: '2 TB',
                    other: {
                        year: familyPlanPrice('iCloud+ 2 TB'),
                        plan: 'iCloud+ 2 TB, paid monthly',
                    },
                },
                {
                    who: 'Ten people',
                    people: 10,
                    ours: '2 TB',
                    other: { none: 'No plan this size.', detail: 'iCloud+ stops at six.' },
                },
            ],
        },
        ours: [
            {
                want: 'You want it private without a setting.',
                does: 'HushOS locks every file on your device, from the first one, for everyone.',
            },
            {
                want: 'Somebody has an Android phone.',
                does: 'HushOS has an app for both, with the same folders, sharing and links.',
            },
            LINKS,
        ],
        theirs: [
            {
                want: 'Everybody you share with uses Apple.',
                does: 'iCloud Drive is already on their devices.',
            },
            {
                want: 'You want photos and phone backups in the same place.',
                does: 'iCloud keeps both.',
            },
            {
                want: 'You want to pay less.',
                does: '2 TB for the family is $9.99 a month.',
            },
        ],
        getOut: 'Open iCloud Drive in the Finder on a Mac, or in File Explorer on Windows.',
        questions: [
            {
                q: 'Is iCloud Drive end-to-end encrypted?',
                a: 'Not to begin with. Apple holds the keys until you turn on Advanced Data Protection. After that your iCloud Drive is end-to-end encrypted, and so are shared folders if everyone in them has turned it on. Files shared with anyone who has the link aren’t, either way.',
            },
            tryBoth('iCloud Drive'),
            FORGOTTEN,
        ],
        picture: 'share',
    },
    onedrive: {
        maker: 'Microsoft',
        title: 'HushOS vs OneDrive: who can open your files?',
        description:
            'OneDrive comes with Office, and Microsoft holds the keys to what’s in it. HushOS locks files on your device first. Families, sharing and prices compared.',
        summary:
            'OneDrive is the one to have if you live in Word and Excel. HushOS is the one that can’t look inside.',
        checked: '2026-12-28',
        sources: [
            {
                label: 'How OneDrive protects files',
                url: 'https://support.microsoft.com/en-us/office/how-onedrive-safeguards-your-data-in-the-cloud-23c6ea94-3608-48d7-8bf0-80e142edd1e1',
            },
            {
                label: 'Plans and prices',
                url: 'https://www.microsoft.com/en-us/microsoft-365/onedrive/onedrive-plans-and-pricing',
            },
            {
                label: 'Storage',
                url: 'https://support.microsoft.com/en-us/onedrive/microsoft-storage-quotas',
            },
            {
                label: 'Personal Vault',
                url: 'https://www.microsoft.com/en-us/microsoft-365/onedrive/personal-vault',
            },
        ],
        rows: rows({
            [OPEN_TOPIC]: {
                short: 'It can.',
                detail: 'Files are encrypted with keys Microsoft keeps. It says engineers get in only for a particular incident, and for a limited time.',
            },
            Sharing: {
                short: 'With people, or by link.',
                detail: 'Passwords and end dates on links come with a Microsoft 365 plan.',
            },
            [FAMILY_TOPIC]: {
                short: 'Up to 6 people.',
                detail: 'A new Microsoft 365 Family plan shares 2 TB. Older ones have 1 TB each until they renew.',
            },
            'Free space': {
                short: '5 GB.',
                detail: 'Email attachments count towards it.',
            },
            Apps: {
                short: 'Web, Windows, Mac, Android and iPhone.',
            },
            Editing: {
                short: 'Word, Excel and PowerPoint.',
            },
        }),
        prices: {
            rows: [
                {
                    who: 'One person, 1 TB',
                    people: 1,
                    ours: '1 TB',
                    other: { year: '$99.99', plan: 'Microsoft 365 Personal, 1 TB' },
                },
                {
                    who: 'Six people, 2 TB',
                    people: 6,
                    ours: '2 TB',
                    other: {
                        year: familyPlanPrice('Microsoft 365 Family'),
                        plan: 'Microsoft 365 Family, 2 TB',
                    },
                },
                {
                    who: 'Ten people',
                    people: 10,
                    ours: '2 TB',
                    other: {
                        none: 'No plan this size.',
                        detail: 'Microsoft 365 Family stops at six.',
                    },
                },
            ],
            note: 'Microsoft 365 plans include Word, Excel and PowerPoint. Microsoft sometimes takes something off the first year; these are the usual prices.',
        },
        ours: [PRIVATE_FROM_US, MORE_THAN_SIX, LINKS],
        theirs: [
            {
                want: 'You live in Word and Excel.',
                does: 'Office opens and saves files there directly.',
            },
            {
                want: 'You’d pay for Office anyway.',
                does: 'The storage comes with it, for one person or six.',
            },
            {
                want: 'You use Windows and nothing else.',
                does: 'OneDrive is already there.',
            },
        ],
        getOut: 'Open your OneDrive folder in File Explorer, or download it from the web.',
        questions: [
            {
                q: 'Is OneDrive’s Personal Vault enough?',
                a: 'It helps if somebody gets hold of your computer: the vault asks for a second check, such as your face, a PIN or a code, and locks itself again. It’s about who is at your device, not about what Microsoft can open. On the free plan it holds three files.',
            },
            tryBoth('OneDrive'),
            FORGOTTEN,
        ],
        picture: 'share',
    },
    mega: {
        maker: 'MEGA',
        title: 'HushOS vs MEGA: free space or a family plan?',
        description:
            'MEGA gives you 20 GB of private storage free. HushOS has one plan for up to 20 people, and its server code is open. What each does better, side by side.',
        summary:
            'Both lock files before they upload. MEGA gives you far more free space. HushOS has a plan for the whole family.',
        checked: '2026-12-01',
        sources: [
            { label: 'Plans', url: 'https://mega.io/pricing' },
            { label: 'Help', url: 'https://help.mega.io' },
        ],
        rows: rows({
            [OPEN_TOPIC]: { short: 'No.', detail: 'Files are encrypted on your device.' },
            Sharing: {
                short: 'With MEGA users, or by link.',
                detail: 'Links can have a password and an end date.',
            },
            [FAMILY_TOPIC]: {
                short: 'No family plan.',
                detail: 'Pro plans are for one person, and business plans start at three.',
            },
            'Free space': { short: '20 GB.' },
            Apps: {
                short: 'Web, Windows, Mac, Linux, Android and iPhone.',
                detail: 'With folder sync and a command line.',
            },
            'Is the code open?': {
                short: 'You can read the apps’ code.',
                detail: 'Under MEGA’s own licence, not an open-source one.',
            },
        }),
        ours: [FAMILY_AT_ALL, OPEN_SERVER],
        theirs: [
            {
                want: 'You need a lot of free space.',
                does: '20 GB, private, without paying.',
            },
            {
                want: 'You want a folder that syncs with your computer.',
                does: 'On Windows, Mac and Linux.',
            },
        ],
        getOut: 'Download your folders from MEGA.',
        questions: [
            {
                q: 'Does MEGA have a family plan?',
                a: 'No. Its Pro plans are for one person each, and its business plans start at three users. A HushOS family plan holds up to 20 people who share the storage, with family folders everyone can open and private files nobody else can.',
            },
            tryBoth('MEGA'),
            FORGOTTEN,
        ],
        picture: 'family',
    },
    'sync-com': {
        maker: 'Sync.com',
        title: 'HushOS vs Sync.com: which one suits a family?',
        description:
            'Sync.com gives one person a lot of private room, and syncs your computer. HushOS puts up to 20 people on one plan and opens its code. Compared for families.',
        summary:
            'Both lock files on your device. Sync.com is good value for one person with a lot to keep. HushOS is made for more than one.',
        checked: '2026-12-28',
        sources: [
            { label: 'Personal plans', url: 'https://www.sync.com/pricing-individual/' },
            { label: 'Free plan', url: 'https://www.sync.com/free-cloud-storage/' },
            { label: 'Privacy', url: 'https://www.sync.com/privacy/' },
            {
                label: 'What isn’t end-to-end encrypted',
                url: 'https://help.sync.com/hc/en-us/articles/49420853395603-What-is-the-Privacy-Center',
            },
        ],
        rows: rows({
            [OPEN_TOPIC]: {
                short: 'Not with the extras off.',
                detail: 'Files are encrypted on your device. Some extras you can choose, such as Office editing, handle them on Sync’s servers.',
            },
            Sharing: {
                short: 'With people, or by link.',
                detail: 'Links can have a password. With Enhanced privacy on, they’re end-to-end encrypted.',
            },
            [FAMILY_TOPIC]: {
                short: 'No family plan.',
                detail: 'Personal plans are for one person, and team plans start at three.',
            },
            'Free space': { short: '5 GB.', detail: 'With three links at a time.' },
            Apps: {
                short: 'Web, Windows, Mac, Android and iPhone.',
                detail: 'Folders sync on Windows and Mac, and the phone apps can upload your photos.',
            },
            Editing: {
                short: 'Office files, if you turn it on.',
                detail: 'In Microsoft’s editor, which gets the document while you work on it.',
            },
            'Where files are kept': {
                short: 'In Canada or the United States.',
                detail: 'By your region. The company is in Toronto.',
            },
        }),
        prices: {
            rows: [
                {
                    who: 'One person, 1 to 2 TB',
                    people: 1,
                    ours: '1 TB',
                    other: { year: '$96', plan: 'Personal, 2 TB' },
                },
                {
                    who: 'Six people, 2 TB',
                    people: 6,
                    ours: '2 TB',
                    other: { none: 'No family plan.' },
                },
            ],
            note: 'Sync.com takes something off the first year; this is the price after it.',
        },
        ours: [FAMILY_AT_ALL, OPEN_SERVER, LINKS],
        theirs: [
            {
                want: 'One person needs a lot of room.',
                does: '2 TB is $96 a year.',
            },
            {
                want: 'You want a folder that syncs with your computer.',
                does: 'On Windows and Mac.',
            },
            {
                want: 'You want photos uploaded by themselves.',
                does: 'Its phone apps do that, on the free plan too.',
            },
        ],
        getOut: 'Copy your folders out of the Sync folder on your computer, or download them.',
        questions: [
            {
                q: 'Does Sync.com have a family plan?',
                a: 'No. Its personal plans are for one person each, and its team plans start at three users. A HushOS family plan holds up to 20 people who share the storage, with family folders everyone can open and private files nobody else can.',
            },
            tryBoth('Sync.com'),
            FORGOTTEN,
        ],
        picture: 'family',
    },
    tresorit: {
        maker: 'Tresorit',
        title: 'Tresorit alternative for one person or a family: HushOS',
        description:
            'Tresorit’s personal plans hold one person each. HushOS puts up to 20 on one plan, and 24 words bring your files back if you forget your password. Prices compared.',
        summary:
            'Neither company can open your files. Tresorit sells to one person at a time. HushOS has a plan for the whole family.',
        checked: '2026-12-28',
        sources: [
            { label: 'Personal plans', url: 'https://tresorit.com/pricing/personal' },
            { label: 'Free plan', url: 'https://tresorit.com/pricing/basic' },
            { label: 'Security', url: 'https://tresorit.com/security' },
            {
                label: 'Resetting an account',
                url: 'https://support.tresorit.com/hc/en-us/articles/216114507-Reset-account',
            },
            {
                label: 'Where data is kept',
                url: 'https://support.tresorit.com/hc/en-us/articles/360017472540-Service-and-data-storage-locations',
            },
            {
                label: 'Office editing',
                url: 'https://tresorit.com/blog/introducing-encrypted-office-editing-customer-controlled-ai',
            },
        ],
        rows: rows({
            [OPEN_TOPIC]: { short: 'No.', detail: 'Files are encrypted on your device.' },
            Sharing: {
                short: 'With people, or by link.',
                detail: 'Links can have a password, an end date and a limit on opens. The free plan makes 10 a month.',
            },
            [FAMILY_TOPIC]: {
                short: 'No family plan.',
                detail: 'Each personal plan is for one person.',
            },
            'Free space': {
                short: '3 GB.',
                detail: 'On two devices, with files up to 500 MB.',
            },
            Apps: {
                short: 'Web, Windows, Mac, Linux, Android and iPhone.',
                detail: 'Folders sync on the computers, and paid plans upload your camera roll.',
            },
            Editing: {
                short: 'Office files, on business plans.',
                detail: 'Encrypted while you edit.',
            },
            'If you forget your password': {
                short: 'You need a device that’s still signed in.',
                detail: 'Without one, the account is reset and the files stored in it are erased.',
            },
            'Where files are kept': {
                short: 'In Ireland, or in Switzerland for Swiss customers.',
                detail: 'On Microsoft’s servers. Tresorit is a Swiss company.',
            },
        }),
        prices: {
            rows: [
                {
                    who: 'One person, a little',
                    people: 1,
                    ours: '200 GB',
                    other: { year: '$67.08', plan: 'Personal Lite, 50 GB' },
                },
                {
                    who: 'One person, 1 TB',
                    people: 1,
                    ours: '1 TB',
                    other: { year: '$163.08', plan: 'Personal Essential, 1 TB' },
                },
                {
                    who: 'One person, 4 TB',
                    people: 1,
                    ours: '4 TB',
                    other: { year: '$383.88', plan: 'Personal Pro, 4 TB' },
                },
                {
                    who: 'Six people, 2 TB',
                    people: 6,
                    ours: '2 TB',
                    other: { none: 'No family plan.', detail: 'Each person pays for their own.' },
                },
            ],
        },
        ours: [
            FAMILY_AT_ALL,
            {
                want: 'You might forget your password one day.',
                does: 'Your 24 words and a link we email you bring everything back.',
            },
            OPEN_SERVER,
        ],
        theirs: [
            {
                want: 'You want a folder that syncs with your computer.',
                does: 'On Windows, Mac and Linux.',
            },
            {
                want: 'You want photos uploaded by themselves.',
                does: 'Every paid personal plan does that.',
            },
            {
                want: 'You need certificates, or 4 TB for one person.',
                does: 'Tresorit is ISO 27001 certified, and writes about its outside security tests.',
            },
        ],
        getOut: 'Copy your folders out of a synced folder on your computer, or download them.',
        questions: [
            {
                q: 'Does Tresorit have a family plan?',
                a: 'No. Its personal plans are for one person each. A HushOS family plan holds up to 20 people who share the storage, with family folders everyone can open and private files nobody else can.',
            },
            tryBoth('Tresorit'),
            FORGOTTEN,
        ],
        picture: 'family',
    },
    filen: {
        maker: 'Filen',
        title: 'HushOS vs Filen: low price or a family plan?',
        description:
            'Filen is private, cheap and gives you up to 10 GB free. HushOS has a family plan today, links on the free plan and an open server. Which one fits you.',
        summary:
            'Both lock files on your device. Filen gives one person more room for less. HushOS has a family plan today.',
        checked: '2026-12-28',
        sources: [
            { label: 'Plans', url: 'https://filen.io/pricing' },
            {
                label: 'Editing',
                url: 'https://filen.io/hub/filen-web-app-4-0-whats-changed/',
            },
            { label: 'Phone apps', url: 'https://filen.io/products/mobile' },
            { label: 'Roadmap', url: 'https://filen.io/hub/roadmap/' },
            {
                label: 'Links',
                url: 'https://filen.io/hub/public-link-tool-moving-to-pro-only-access/',
            },
            {
                label: 'Free space',
                url: 'https://filen.io/hub/free-10-gb-at-signup-eligibility-check-before-creating-an-account/',
            },
            {
                label: 'Encryption',
                url: 'https://docs.filen.io/docs/api/guides/files/',
            },
        ],
        rows: rows({
            [OPEN_TOPIC]: {
                short: 'No.',
                detail: 'Files and their names are encrypted on your device.',
            },
            Sharing: {
                short: 'With Filen users, or by link.',
                detail: 'Links need a paid plan; the free one shares only with other Filen users.',
            },
            [FAMILY_TOPIC]: { short: 'Not yet.', detail: 'It’s on Filen’s roadmap.' },
            'Free space': {
                short: '10 GB.',
                detail: 'Signing up through a VPN may leave you without it.',
            },
            Apps: {
                short: 'Web, computer and phone.',
                detail: 'With folder sync and a network drive on the computer.',
            },
            Editing: {
                short: 'Office files, PDFs and photos.',
                detail: 'In the browser, on your own device. Notes too.',
            },
            'Is the code open?': {
                short: 'The apps, yes.',
                detail: 'Under the AGPL, the licence HushOS uses.',
            },
            'Where files are kept': {
                short: 'In Germany.',
                detail: 'Filen is a German company.',
            },
        }),
        ours: [FAMILY_AT_ALL, LINKS, OPEN_SERVER],
        theirs: [
            {
                want: 'You want the most room for the least money.',
                does: '2 TiB is €89.99 a year.',
            },
            {
                want: 'You want a folder that syncs with your computer.',
                does: 'Or your whole drive as a disk on it.',
            },
            {
                want: 'You want photos uploaded by themselves, or Word files edited.',
                does: 'Its phone apps do the one, its web app the other.',
            },
        ],
        getOut: 'Copy your folders out of a synced folder on your computer, or download them.',
        questions: [
            {
                q: 'Does Filen have a family plan?',
                a: 'Not yet. Filen lists family plans on its roadmap without a date. A HushOS family plan holds up to 20 people today. They share the storage, with family folders everyone can open and private files nobody else can.',
            },
            tryBoth('Filen'),
            FORGOTTEN,
        ],
        picture: 'family',
    },
    internxt: {
        maker: 'Internxt',
        title: 'HushOS vs Internxt: who can see your file names?',
        description:
            'Both lock what’s in your files. Internxt’s systems can see what the files are called; HushOS’s can’t. Family plans, sharing and apps compared, in plain words.',
        summary: 'Both lock what’s in your files. Only HushOS locks their names as well.',
        checked: '2026-12-28',
        sources: [
            { label: 'Plans', url: 'https://internxt.com/pricing' },
            { label: 'Drive', url: 'https://internxt.com/drive' },
            {
                label: 'What Internxt can see',
                url: 'https://help.internxt.com/en/articles/17094726-how-does-internxt-handle-metadata',
            },
            {
                label: 'Sharing',
                url: 'https://help.internxt.com/en/articles/8448145-how-can-i-control-who-can-access-my-shared-files',
            },
        ],
        rows: rows({
            [OPEN_TOPIC]: {
                short: 'Not what’s in them.',
                detail: 'Its systems can see what files and folders are called, how they nest, how big they are and when they changed.',
            },
            Sharing: {
                short: 'With people, or by link.',
                detail: 'People can view or edit, and links can have a password.',
            },
            [FAMILY_TOPIC]: {
                short: 'No family plan.',
                detail: 'None on its pricing page.',
            },
            'Free space': { short: '1 GB.' },
            Apps: {
                short: 'Web, Windows, Mac, Linux, Android and iPhone.',
            },
            'Is the code open?': { short: 'Yes.', detail: 'It’s on GitHub.' },
        }),
        ours: [
            {
                want: 'What a file is called says a lot.',
                does: 'HushOS locks names along with the files. A folder called “Divorce” is nobody else’s business.',
            },
            FAMILY_AT_ALL,
            LINKS,
        ],
        theirs: [
            {
                want: 'You’d rather pay once than every year.',
                does: 'Internxt sells plans for life.',
            },
            {
                want: 'You want it on your computer, or your home server.',
                does: 'It has computer apps, and works with WebDAV and Rclone.',
            },
            {
                want: 'You want an outside audit and certificates.',
                does: 'Internxt lists an audit by Securitum, and ISO 27001.',
            },
        ],
        getOut: 'Download your folders from Internxt.',
        questions: [
            {
                q: 'Can Internxt see my file names?',
                a: 'Yes, its help pages say so: file and folder names, how folders nest, sizes and dates are visible to its systems, while the contents aren’t. HushOS locks names on your device too. We do see how many files you have, how folders nest and roughly how big each file is.',
            },
            tryBoth('Internxt'),
            FORGOTTEN,
        ],
        picture: 'family',
    },
};

export const comparisons: Comparison[] = comparisonNames.map((entry) => ({
    ...entry,
    ...contents[entry.slug],
}));

export function findComparison(slug: string) {
    return comparisons.find((entry) => entry.slug === slug) ?? null;
}
