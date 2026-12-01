/*
 * The comparison pages, as data. Each row names one thing a person deciding
 * between two drives would ask about, and answers it for both, in words a
 * person who does not know what encryption is can follow. Where the other
 * service is better, the page says so; a comparison that only flatters is
 * an advertisement, and people can tell. Facts about other services were
 * checked against their own pages in September 2026 and can change; the
 * `checked` date is shown on the page.
 *
 * Every answer starts with a short answer that can be read at a glance, and
 * keeps the detail under it. The short answer only ever restates what the
 * detail (or the answer as it was first written) already says.
 */

export type Answer = {
    /* The answer at a glance: "Yes.", "Up to 15 GB.". */
    short: string;
    /* The rest of what is true, when there is more to say. */
    detail?: string;
};

export type Comparison = {
    slug: string;
    name: string;
    /* Whose own pages the facts were checked against: "Google". */
    maker: string;
    /* One line under the title. */
    summary: string;
    checked: string;
    rows: { topic: string; hushos: Answer; other: Answer }[];
    /* Where the other service is the better choice, plainly. */
    theirs: string[];
    /* Where HushOS is different, plainly. */
    ours: string[];
    /* How to bring files across, in three steps. */
    switching: string[];
};

const HUSHOS = {
    locked: {
        short: 'No, never.',
        detail: 'Every file and its name is locked on your device before upload. We cannot read either.',
    },
    password: {
        short: 'Never sent to us.',
        detail: 'Not even in a scrambled form. It is checked on your device.',
    },
    sharing: {
        short: 'With people, or by link.',
        detail: 'Locked on your device for each person you choose, in a way built to hold up against the computers of the future. Links can have a password and an end date. Stopping a share refuses them at once and changes the keys, so what is added under the new keys never opens for them.',
    },
    open: {
        short: 'Yes, all of it.',
        detail: 'The app and the server. Anyone can read it or run it.',
    },
    selfHost: {
        short: 'Yes, for free.',
        detail: 'With a Docker Compose guide.',
    },
    free: {
        short: '2 GB.',
        detail: 'And more for every friend you invite.',
    },
    apps: {
        short: 'iPhone, Android and web.',
        detail: 'The phone apps keep files on the phone to open offline, put HushOS in the phone’s Files app and scan documents. No desktop app yet: on a computer, HushOS runs in the browser.',
    },
    family: {
        short: 'Up to 20 people.',
        detail: 'One plan’s storage, up to 4 TB, covers everyone’s own files and the family’s folders. Everyone’s own files stay private to them.',
    },
    editing: {
        short: 'Text, code and Markdown.',
        detail: 'Edited on your device, on the web, iPhone and Android, and saved as a new locked version. Word, Excel and PowerPoint files preview but don’t edit.',
    },
    twoStep: {
        short: 'Yes, five ways.',
        detail: 'A passkey or security key, an authenticator app, approving on another device you’re signed in on, backup codes, or your recovery phrase. A passkey can’t replace the password yet.',
    },
    company: {
        short: 'HushOS, United States.',
        detail: 'Incorporated in Delaware. The hosted service keeps its servers and storage in the European Union.',
    },
    ads: {
        short: 'Storage plans, nothing else.',
        detail: 'No advertising. Paid for by people who buy more storage.',
    },
} satisfies Record<string, Answer>;

export const comparisons: Comparison[] = [
    {
        slug: 'google-drive',
        name: 'Google Drive',
        maker: 'Google',
        summary:
            'Google Drive is the drive most people already have. It is generous and everywhere, and on personal accounts Google can read everything in it.',
        checked: '2026-12-01',
        rows: [
            {
                topic: 'Can the company read your files?',
                hushos: HUSHOS.locked,
                other: {
                    short: 'Yes.',
                    detail: 'Files are encrypted on Google’s servers with Google’s keys. Client-side encryption exists only on some Workspace business plans, set up by an administrator.',
                },
            },
            {
                topic: 'Your password',
                hushos: HUSHOS.password,
                other: {
                    short: 'Sent to Google.',
                    detail: 'To sign in, as with any Google account.',
                },
            },
            {
                topic: 'Two-step sign-in',
                hushos: HUSHOS.twoStep,
                other: {
                    short: 'Yes.',
                    detail: 'Prompts on your phone, authenticator apps, passkeys, security keys, text messages and backup codes. A passkey can replace the password.',
                },
            },
            {
                topic: 'Sharing',
                hushos: HUSHOS.sharing,
                other: {
                    short: 'With people, or by link.',
                    detail: 'With viewer, commenter and editor roles. Google can read what you share.',
                },
            },
            {
                topic: 'Free storage',
                hushos: HUSHOS.free,
                other: {
                    short: 'Up to 15 GB.',
                    detail: 'Shared across Drive, Gmail and Photos.',
                },
            },
            {
                topic: 'Family plans',
                hushos: HUSHOS.family,
                other: {
                    short: 'Up to 6 people.',
                    detail: 'On Google One plans of 100 GB and up, shared across Drive, Gmail and Photos.',
                },
            },
            {
                topic: 'Open source',
                hushos: HUSHOS.open,
                other: { short: 'No.' },
            },
            {
                topic: 'Run it yourself',
                hushos: HUSHOS.selfHost,
                other: { short: 'No.' },
            },
            {
                topic: 'Apps',
                hushos: HUSHOS.apps,
                other: {
                    short: 'Web, Windows, Mac, Android and iOS.',
                    detail: 'With Docs, Sheets and Slides built in.',
                },
            },
            {
                topic: 'Editing',
                hushos: HUSHOS.editing,
                other: {
                    short: 'Docs, Sheets and Slides.',
                    detail: 'Built in, for writing together at the same time. Google can read them, except files made with client-side encryption, which some Workspace plans offer.',
                },
            },
            {
                topic: 'How it is paid for',
                hushos: HUSHOS.ads,
                other: {
                    short: 'Storage plans.',
                    detail: 'And Google’s advertising business more broadly.',
                },
            },
        ],
        theirs: [
            'You want to write documents and spreadsheets together with other people, in the browser, at the same time. Google Docs is very good at that and HushOS does not do it.',
            'You need a lot of free space today. 15 GB is far more than the 2 GB HushOS starts you with.',
            'You live inside Gmail, Android or Chromebooks, where Drive is already there.',
        ],
        ours: [
            'Nobody but you can read your files or their names. Not Google, not us, not a system training on them.',
            'Your password is never sent anywhere.',
            'A family plan holds up to 20 people, not 6, and everyone’s own files stay private to them.',
            'The code is public, and you can run the whole thing on a machine you own.',
            'Stopping a share actually stops it: they are refused at once and the keys change, so what is added under the new keys never opens for them.',
        ],
        switching: [
            'Download the folders you want from Google Drive. Google Takeout gives you everything at once.',
            'Drag them onto your HushOS Drive. Folders come across with their structure.',
            'Close the tab if you need to. Uploads pick up where they left off.',
        ],
    },
    {
        slug: 'proton-drive',
        name: 'Proton Drive',
        maker: 'Proton',
        summary:
            'Proton Drive is the closest thing to HushOS: encrypted on your device by default, made by people who mean it. The differences are about openness and where it runs.',
        checked: '2026-12-01',
        rows: [
            {
                topic: 'Can the company read your files?',
                hushos: HUSHOS.locked,
                other: {
                    short: 'No.',
                    detail: 'Files, names and folder structure are encrypted on your device by default.',
                },
            },
            {
                topic: 'Your password',
                hushos: HUSHOS.password,
                other: {
                    short: 'Never sent.',
                    detail: 'Proton uses SRP, a different protocol with the same result.',
                },
            },
            {
                topic: 'Two-step sign-in',
                hushos: HUSHOS.twoStep,
                other: {
                    short: 'Yes.',
                    detail: 'An authenticator app, security keys and recovery codes. No text messages.',
                },
            },
            {
                topic: 'Sharing',
                hushos: HUSHOS.sharing,
                other: {
                    short: 'With Proton users, or by link.',
                    detail: 'Encrypted end to end. Links can have a password and an expiry date.',
                },
            },
            {
                topic: 'Free storage',
                hushos: HUSHOS.free,
                other: {
                    short: 'Up to 5 GB.',
                    detail: '2 GB to start, rising to 5 GB after a few setup steps.',
                },
            },
            {
                topic: 'Family plans',
                hushos: HUSHOS.family,
                other: {
                    short: 'Up to 6 people.',
                    detail: 'Proton Family shares 3 TB among them.',
                },
            },
            {
                topic: 'Open source',
                hushos: HUSHOS.open,
                other: {
                    short: 'The apps only.',
                    detail: 'The apps are open source under the GPL and independently audited. The server is not.',
                },
            },
            {
                topic: 'Run it yourself',
                hushos: HUSHOS.selfHost,
                other: { short: 'No.' },
            },
            {
                topic: 'Apps',
                hushos: HUSHOS.apps,
                other: {
                    short: 'Web, Windows, Mac, Android and iOS.',
                    detail: 'With file sync on desktop.',
                },
            },
            {
                topic: 'Editing',
                hushos: HUSHOS.editing,
                other: {
                    short: 'Docs and Sheets.',
                    detail: 'Encrypted end to end, Proton says. Sheets can’t yet be edited in the phone apps.',
                },
            },
            {
                topic: 'Company',
                hushos: HUSHOS.company,
                other: {
                    short: 'Proton AG, Switzerland.',
                    detail: 'Servers in Switzerland and the European Union.',
                },
            },
        ],
        theirs: [
            'You want a folder on your computer that stays in sync. Proton has desktop apps; HushOS has iPhone and Android apps and the web, and no desktop app yet.',
            'You want to write documents and spreadsheets inside your encrypted drive. Proton Docs and Sheets do that; HushOS edits text, code and Markdown only.',
            'You already use Proton Mail, Calendar or Pass and want one account for all of it.',
            'You want a service with a long track record and published audits. HushOS 1.0 is new.',
        ],
        ours: [
            'The server is open too, not just the apps. You can run a complete HushOS for your family or team on a machine you own, for free.',
            'Sharing with people is sealed to keys your device remembers and you can check by comparing twelve words, so a swapped key is caught, and it is post-quantum: a copy of our database taken today stays shut to a quantum computer later.',
            'There is nothing to learn. One phrase to keep safe at sign-up, and then it is just a drive.',
            'A family plan holds up to 20 people, not 6, with one pool of storage for everyone.',
        ],
        switching: [
            'Download your folders from Proton Drive.',
            'Drag them onto your HushOS Drive.',
            'That is the whole move. Both services keep your files readable only by you, so it is a plain download and upload; nothing has to be unlocked on a server in between.',
        ],
    },
    {
        slug: 'dropbox',
        name: 'Dropbox',
        maker: 'Dropbox',
        summary:
            'Dropbox made syncing folders feel normal. Its personal plans are still readable by Dropbox, and its encrypted option is for businesses only.',
        checked: '2026-12-01',
        rows: [
            {
                topic: 'Can the company read your files?',
                hushos: HUSHOS.locked,
                other: {
                    short: 'Yes, on personal plans.',
                    detail: 'End-to-end encryption exists only for chosen team folders on business plans such as Advanced and Enterprise.',
                },
            },
            {
                topic: 'Your password',
                hushos: HUSHOS.password,
                other: {
                    short: 'Sent to Dropbox.',
                    detail: 'To sign in.',
                },
            },
            {
                topic: 'Two-step sign-in',
                hushos: HUSHOS.twoStep,
                other: {
                    short: 'Yes.',
                    detail: 'Text messages, authenticator apps, security keys, passkeys and backup codes. A passkey can replace the password.',
                },
            },
            {
                topic: 'Sharing',
                hushos: HUSHOS.sharing,
                other: {
                    short: 'With people, or by link.',
                    detail: 'Passwords and expiry on Professional, Essentials and team plans, not on Plus or Family. Dropbox can read what you share.',
                },
            },
            {
                topic: 'Free storage',
                hushos: HUSHOS.free,
                other: { short: '2 GB.' },
            },
            {
                topic: 'Family plans',
                hushos: HUSHOS.family,
                other: {
                    short: 'Up to 6 people.',
                    detail: 'Dropbox Family shares 2 TB among them.',
                },
            },
            {
                topic: 'Open source',
                hushos: HUSHOS.open,
                other: { short: 'No.' },
            },
            {
                topic: 'Run it yourself',
                hushos: HUSHOS.selfHost,
                other: { short: 'No.' },
            },
            {
                topic: 'Apps',
                hushos: HUSHOS.apps,
                other: {
                    short: 'Web, Windows, Mac, Linux, Android and iOS.',
                    detail: 'With the folder sync it is known for.',
                },
            },
            {
                topic: 'Editing',
                hushos: HUSHOS.editing,
                other: {
                    short: 'Office files, through Microsoft.',
                    detail: 'Word, Excel and PowerPoint files open in Office for the web, and Dropbox has its own Paper documents. Dropbox can read them.',
                },
            },
            {
                topic: 'How it is paid for',
                hushos: HUSHOS.ads,
                other: { short: 'Storage and team plans.' },
            },
        ],
        theirs: [
            'You want a folder on your computer that just stays in sync. That is what Dropbox is, and HushOS has no desktop app yet.',
            'Your team already runs on Dropbox integrations with other tools.',
        ],
        ours: [
            'Private on every plan, including the free one, not only for business team folders.',
            'Your password never leaves your device.',
            'Open source and yours to run.',
            'A family plan holds up to 20 people, not 6.',
            'Password-protected links, expiry, and real revocation are included, not a paid extra.',
        ],
        switching: [
            'Find your Dropbox folder. It is already on your computer.',
            'Drag it, or the parts you want, onto your HushOS Drive in the browser.',
            'Large folders upload in the background and resume if interrupted.',
        ],
    },
    {
        slug: 'icloud-drive',
        name: 'iCloud Drive',
        maker: 'Apple',
        summary:
            'iCloud Drive is built into every Apple device. It can be made private, but only if you find the switch, and only for people who use Apple.',
        checked: '2026-12-01',
        rows: [
            {
                topic: 'Can the company read your files?',
                hushos: HUSHOS.locked,
                other: {
                    short: 'Yes, by default.',
                    detail: 'Unless you turn on Advanced Data Protection, which is off by default. With it on, iCloud Drive is end-to-end encrypted.',
                },
            },
            {
                topic: 'Your password',
                hushos: HUSHOS.password,
                other: {
                    short: 'Sent to Apple.',
                    detail: 'Your Apple Account password, to sign in.',
                },
            },
            {
                topic: 'Two-step sign-in',
                hushos: HUSHOS.twoStep,
                other: {
                    short: 'Yes.',
                    detail: 'Codes on your other Apple devices or by text message, and security keys if you add them. No authenticator apps.',
                },
            },
            {
                topic: 'Sharing',
                hushos: HUSHOS.sharing,
                other: {
                    short: 'With people, or by link.',
                    detail: 'Shared content stays end-to-end encrypted only if everyone involved has Advanced Data Protection on.',
                },
            },
            {
                topic: 'Free storage',
                hushos: HUSHOS.free,
                other: {
                    short: '5 GB.',
                    detail: 'Shared with backups and photos.',
                },
            },
            {
                topic: 'Family plans',
                hushos: HUSHOS.family,
                other: {
                    short: 'Up to 6 people.',
                    detail: 'Every iCloud+ plan can be shared with them, up to 12 TB.',
                },
            },
            {
                topic: 'Open source',
                hushos: HUSHOS.open,
                other: { short: 'No.' },
            },
            {
                topic: 'Run it yourself',
                hushos: HUSHOS.selfHost,
                other: { short: 'No.' },
            },
            {
                topic: 'Apps',
                hushos: HUSHOS.apps,
                other: {
                    short: 'iPhone, iPad, Mac, Windows and web.',
                    detail: 'Built into iPhone, iPad and Mac; a Windows app; a web app. Nothing for Android.',
                },
            },
            {
                topic: 'Editing',
                hushos: HUSHOS.editing,
                other: {
                    short: 'Pages, Numbers and Keynote.',
                    detail: 'On iCloud.com from a computer, and in Apple’s apps on iPhone, iPad and Mac.',
                },
            },
            {
                topic: 'How it is paid for',
                hushos: HUSHOS.ads,
                other: { short: 'Storage plans and Apple hardware.' },
            },
        ],
        theirs: [
            'Everyone you share with uses Apple devices and you are all willing to turn on Advanced Data Protection.',
            'You want your iPhone backed up and your photos synced in the same place, with nothing to install.',
        ],
        ours: [
            'Private by default. There is no switch to find, and it works the same on Android, and in the browser on Windows and Linux.',
            'Sharing is private with anyone, including people with no account, through a link.',
            'Open source and yours to run.',
        ],
        switching: [
            'Find your iCloud Drive folder: in the Finder on a Mac, in File Explorer on Windows.',
            'Drag what you want onto your HushOS Drive in the browser.',
            'On an iPhone, install HushOS and move files across in the Files app, or send them with Save to HushOS from the share menu.',
        ],
    },
    {
        slug: 'onedrive',
        name: 'OneDrive',
        maker: 'Microsoft',
        summary:
            'OneDrive comes with Windows and Office. Microsoft can read what is in it; the Personal Vault adds a lock screen, not encryption you hold.',
        checked: '2026-12-01',
        rows: [
            {
                topic: 'Can the company read your files?',
                hushos: HUSHOS.locked,
                other: {
                    short: 'Yes.',
                    detail: 'Files are encrypted on Microsoft’s servers with Microsoft’s keys. Personal Vault asks you to verify your identity again; it does not change who holds the keys.',
                },
            },
            {
                topic: 'Your password',
                hushos: HUSHOS.password,
                other: {
                    short: 'Sent to Microsoft.',
                    detail: 'Your Microsoft account password, to sign in.',
                },
            },
            {
                topic: 'Two-step sign-in',
                hushos: HUSHOS.twoStep,
                other: {
                    short: 'Yes.',
                    detail: 'The Authenticator app, email codes, passkeys and security keys. An account can go without a password altogether.',
                },
            },
            {
                topic: 'Sharing',
                hushos: HUSHOS.sharing,
                other: {
                    short: 'With people, or by link.',
                    detail: 'Passwords and expiry on Microsoft 365 plans. Microsoft can read what you share.',
                },
            },
            {
                topic: 'Free storage',
                hushos: HUSHOS.free,
                other: {
                    short: '5 GB.',
                    detail: 'Personal Vault holds three files on the free plan.',
                },
            },
            {
                topic: 'Family plans',
                hushos: HUSHOS.family,
                other: {
                    short: 'Up to 6 people.',
                    detail: 'Microsoft 365 Family bought from 8 October 2026 shares 2 TB among them.',
                },
            },
            {
                topic: 'Open source',
                hushos: HUSHOS.open,
                other: { short: 'No.' },
            },
            {
                topic: 'Run it yourself',
                hushos: HUSHOS.selfHost,
                other: { short: 'No.' },
            },
            {
                topic: 'Apps',
                hushos: HUSHOS.apps,
                other: {
                    short: 'Windows, Mac, Android and iOS.',
                    detail: 'Built into Windows. Office opens files in place.',
                },
            },
            {
                topic: 'Editing',
                hushos: HUSHOS.editing,
                other: {
                    short: 'Word, Excel and PowerPoint.',
                    detail: 'Office for the web, built in. Microsoft can read them.',
                },
            },
            {
                topic: 'How it is paid for',
                hushos: HUSHOS.ads,
                other: { short: 'Microsoft 365 subscriptions and storage plans.' },
            },
        ],
        theirs: [
            'You live in Word, Excel and Outlook and want files to open and save there without thinking about it.',
            'Your files are already in the OneDrive folder on every Windows machine you own.',
        ],
        ours: [
            'Nobody but you can read your files or their names.',
            'Word and Excel files preview in HushOS too, without leaving your device.',
            'Your password never leaves your device, and there is no vault to remember to lock.',
            'Open source and yours to run.',
        ],
        switching: [
            'Find your OneDrive folder in File Explorer.',
            'Drag what you want onto your HushOS Drive in the browser.',
            'Close the tab if you need to. Large uploads run in the background and resume.',
        ],
    },
    {
        slug: 'mega',
        name: 'MEGA',
        maker: 'MEGA',
        summary:
            'MEGA gives away more encrypted storage than anyone. The service is closed, and the encryption is something you take on trust in the apps.',
        checked: '2026-12-01',
        rows: [
            {
                topic: 'Can the company read your files?',
                hushos: HUSHOS.locked,
                other: {
                    short: 'No.',
                    detail: 'Files are encrypted on your device by default.',
                },
            },
            {
                topic: 'Your password',
                hushos: HUSHOS.password,
                other: {
                    short: 'Not sent, but a key made from it is.',
                    detail: 'A key derived from your password is sent to sign in; the password itself is not.',
                },
            },
            {
                topic: 'Two-step sign-in',
                hushos: HUSHOS.twoStep,
                other: {
                    short: 'Yes, one way.',
                    detail: 'Codes from an authenticator app, with your recovery key if you lose it. No text messages.',
                },
            },
            {
                topic: 'Sharing',
                hushos: HUSHOS.sharing,
                other: {
                    short: 'With MEGA users, or by link.',
                    detail: 'The key travels in the link. Links can have a password and an expiry date.',
                },
            },
            {
                topic: 'Free storage',
                hushos: HUSHOS.free,
                other: { short: '20 GB.' },
            },
            {
                topic: 'Family plans',
                hushos: HUSHOS.family,
                other: {
                    short: 'No family plan.',
                    detail: 'Pro plans are for one person, and business plans start at three.',
                },
            },
            {
                topic: 'Open source',
                hushos: HUSHOS.open,
                other: {
                    short: 'No.',
                    detail: 'The apps’ source is published to read under MEGA’s own licence, not an open-source one. The server’s is not published.',
                },
            },
            {
                topic: 'Run it yourself',
                hushos: HUSHOS.selfHost,
                other: { short: 'No.' },
            },
            {
                topic: 'Apps',
                hushos: HUSHOS.apps,
                other: {
                    short: 'Web, Windows, Mac, Linux, Android and iOS.',
                    detail: 'With sync and a command line.',
                },
            },
            {
                topic: 'Editing',
                hushos: HUSHOS.editing,
                other: { short: 'Text files.' },
            },
            {
                topic: 'Company',
                hushos: HUSHOS.company,
                other: {
                    short: 'MEGA Privacy Kft, Hungary.',
                    detail: 'The company its storage plans are contracted with, by its terms.',
                },
            },
        ],
        theirs: [
            'You need a lot of encrypted space for free, right now. 20 GB is ten times our free plan.',
            'You want desktop apps that sync a folder, or a command line. HushOS has neither yet.',
        ],
        ours: [
            'The whole thing is open source, server included, and you can run it yourself.',
            'A family plan for up to 20 people. MEGA has none.',
            'Stopping a share rotates the keys beneath it, so what is added under the new keys never opens for a former recipient.',
            'Shares are sealed with a post-quantum key beside the classical one, and the security page says exactly how.',
            'A design written down and tested before it was built, with the security page explaining every claim.',
        ],
        switching: [
            'Download your folders from MEGA.',
            'Drag them onto your HushOS Drive.',
            'That is the whole move. Both keep your files readable only by you, so nothing is exposed along the way.',
        ],
    },
];

export function findComparison(slug: string) {
    return comparisons.find((entry) => entry.slug === slug) ?? null;
}
