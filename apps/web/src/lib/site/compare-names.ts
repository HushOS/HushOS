/*
 * The services HushOS is compared with, by their pages' addresses. Apart from what the pages say
 * (compare.ts), because the footer names them all on every public page.
 */
export const comparisonNames = [
    { slug: 'google-drive', name: 'Google Drive' },
    { slug: 'proton-drive', name: 'Proton Drive' },
    { slug: 'dropbox', name: 'Dropbox' },
    { slug: 'icloud-drive', name: 'iCloud Drive' },
    { slug: 'onedrive', name: 'OneDrive' },
    { slug: 'mega', name: 'MEGA' },
    { slug: 'sync-com', name: 'Sync.com' },
    { slug: 'tresorit', name: 'Tresorit' },
    { slug: 'filen', name: 'Filen' },
    { slug: 'internxt', name: 'Internxt' },
] as const;

export type ComparisonSlug = (typeof comparisonNames)[number]['slug'];

/* Two of the pages' questions, which link further. Here so the page needn't load every comparison. */
export const OPEN_TOPIC = 'Can the company open your files?';
export const FAMILY_TOPIC = 'A plan for the family';
