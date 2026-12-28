import type { Catalogue } from '@hushos/billing/api';
import { familyCost } from '@/components/site/pricing/fit-answer';
import { familyTierName, priceOf, tiersOf, yearlyFamilies } from '@/lib/billing/plans';
import { formatMoney, formatQuota } from '@/lib/platform/format';
import type { Answer, PriceRow } from '@/lib/site/compare';

const yearly = (cents: number, plan: string, size: string): Answer => ({
    short: `${formatMoney(cents, 'usd')} a year.`,
    detail: `${plan}, ${size}`,
});

/* It names the size: a server may sell others that would fit. */
const noPlan = (size: string, people: number): Answer => ({
    short: people > 1 ? `No ${size} plan for ${people} people.` : `No ${size} plan.`,
});

/*
 * HushOS's side of a row, from the catalogue: the year's price, "no plan" only when nothing of
 * that size is sold for so many people, and null when one is but not by the year in dollars.
 */
function ours({ ours: size, people }: PriceRow, { plans, families }: Catalogue): Answer | null {
    if (people > 1) {
        const fits = families.filter(
            (plan) => formatQuota(plan.quotaBytes) === size && plan.maxMembers >= people,
        );
        if (!fits.length) return noPlan(size, people);
        const [family] = yearlyFamilies(fits);
        if (!family) return null;
        const { plan, price } = family;
        const cost = familyCost({ ...price, includedMembers: plan.includedMembers }, people);
        return yearly(cost, familyTierName(plan), size);
    }
    const tier = tiersOf(plans).find(({ quotaBytes }) => formatQuota(quotaBytes) === size);
    if (!tier) return noPlan(size, people);
    const price = tier.year && priceOf(tier.year, 'usd');
    return price?.currency === 'usd' ? yearly(price.amount, tier.name, size) : null;
}

/*
 * The price rows with HushOS's side from the live catalogue, so it never drifts from what checkout
 * charges. A row it can't price is left out, and with no price of ours at all there's no table.
 */
export function priceRows(rows: PriceRow[], catalogue: Catalogue) {
    const answered = rows.flatMap((row) => {
        const hushos = ours(row, catalogue);
        if (!hushos) return [];
        const other: Answer =
            'none' in row.other
                ? { short: row.other.none, detail: row.other.detail }
                : { short: `${row.other.year} a year.`, detail: row.other.plan };
        return [{ topic: row.who, hushos, other }];
    });
    return answered.some(({ hushos }) => hushos.detail) ? answered : [];
}
