import '@/lib/server-only';
import { groupsEnv } from '@hushos/env/groups';
import { billingEnabled, listCatalogue } from '@hushos/billing/server';
import { rememberAnswer } from '@/lib/billing/remember-answer';
import { yearlyFamilies } from '@/lib/billing/plans';

/* How long the first page after a start may wait for Polar's product list. */
const FIRST_WAIT_MS = 1_500;

const listed = rememberAnswer(
    async () => yearlyFamilies((await listCatalogue()).families).length > 0,
    FIRST_WAIT_MS,
);

/* Whether /family-cloud-storage exists here: families are sold, and one by the year in dollars. */
export const familyPageExists = async () =>
    billingEnabled() && groupsEnv.GROUPS_ENABLED && (await listed());
