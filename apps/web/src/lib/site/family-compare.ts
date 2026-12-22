import { formatMoney } from '@/lib/platform/format';

/*
 * The family price comparison, as data. Other services' plans were checked
 * against their own pricing and help pages on `familyChecked`, in US dollars;
 * prices change, and the date is on the page. HushOS's own rows come from the
 * live catalogue, so they never drift from what checkout charges. A plan is
 * listed only where its price could be confirmed on the company's own page:
 * Dropbox Family and Google One's family sharing are named without a price.
 */

export const familyChecked = '2026-12-22';

/* Can the company read the files: no, only if everyone turns a setting on, or yes. */
export type Privacy = 'no' | 'opt-in' | 'yes';

export type OtherFamilyPlan = {
    service: string;
    plan: string;
    people: number;
    storage: string;
    /* Cents a year, in US dollars. */
    perYear: number;
    /* When the year is twelve monthly payments, not one. */
    billedMonthly?: boolean;
    privacy: Privacy;
    vs?: string;
};

export const otherFamilyPlans: OtherFamilyPlan[] = [
    {
        service: 'Proton',
        plan: 'Proton Family',
        people: 6,
        storage: '3 TB',
        perYear: 29988,
        privacy: 'no',
        vs: 'proton-drive',
    },
    {
        service: 'Proton',
        plan: 'Proton Duo',
        people: 2,
        storage: '2 TB',
        perYear: 17988,
        privacy: 'no',
        vs: 'proton-drive',
    },
    {
        service: 'Apple',
        plan: 'iCloud+ 2 TB',
        people: 6,
        storage: '2 TB',
        perYear: 11988,
        billedMonthly: true,
        privacy: 'opt-in',
        vs: 'icloud-drive',
    },
    {
        service: 'Apple',
        plan: 'iCloud+ 6 TB',
        people: 6,
        storage: '6 TB',
        perYear: 35988,
        billedMonthly: true,
        privacy: 'opt-in',
        vs: 'icloud-drive',
    },
    {
        service: 'Microsoft',
        plan: 'Microsoft 365 Family',
        people: 6,
        storage: '2 TB',
        perYear: 12999,
        privacy: 'yes',
        vs: 'onedrive',
    },
];

/* A plan's yearly price as the comparison pages quote it, so it is typed once: "$299.88". */
export function familyPlanPrice(name: string) {
    const plan = otherFamilyPlans.find((entry) => entry.plan === name);
    if (!plan) throw new Error(`No family plan called ${name}.`);
    return formatMoney(plan.perYear, 'usd');
}

export const privacyAnswer: Record<Privacy, string> = {
    no: 'No.',
    'opt-in':
        'Yes, unless you turn on Advanced Data Protection. Shared folders, unless everyone in them has.',
    yes: 'Yes.',
};

/* Encrypted services with no family plan, by their comparison pages. */
export const noFamilyPlan: { name: string; vs: string }[] = [
    { name: 'Sync.com', vs: 'sync-com' },
    { name: 'Tresorit', vs: 'tresorit' },
    { name: 'Filen', vs: 'filen' },
    { name: 'Internxt', vs: 'internxt' },
    { name: 'MEGA', vs: 'mega' },
];
