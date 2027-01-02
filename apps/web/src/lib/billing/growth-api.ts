import type { GrowthApi } from '@hushos/billing/api';
import { apiClient, unwrap } from '@/lib/platform/api-client';

const api = () => apiClient().billing;

export const growthApi: GrowthApi = {
    referrals: () => unwrap(api().referrals.get()),
    rememberCoupon: (code) => unwrap(api().coupon.post({ code })),
    ownAffiliate: () => unwrap(api()['my-affiliate'].get()),
    isAffiliate: () => unwrap(api()['my-affiliate'].here.get()),
    changePerson: (id, patch) => unwrap(api()['my-affiliate'].people({ id }).patch(patch)),
    removePerson: (id) => unwrap(api()['my-affiliate'].people({ id }).delete({})),
    invitePerson: (placeId, input) =>
        unwrap(api()['my-affiliate'].invitations.post({ placeId, ...input })),
    takeBackInvitation: (id) => unwrap(api()['my-affiliate'].invitations({ id }).delete({})),
    openInvite: (token) => unwrap(api()['affiliate-invite'].open.post({ token })),
    acceptInvite: (input) => unwrap(api()['affiliate-invite'].accept.post(input)),
    declineInvite: (token) => unwrap(api()['affiliate-invite'].decline.post({ token })),
    listAffiliates: () => unwrap(api().affiliates.get()),
    createAffiliate: (input) => unwrap(api().affiliates.post(input)),
    updateAffiliate: (id, patch) => unwrap(api().affiliates({ id }).patch(patch)),
    moveAffiliate: (id, parentId) => unwrap(api().affiliates({ id }).move.post({ parentId })),
    removeAffiliate: (id, options = {}) => unwrap(api().affiliates({ id }).delete(options)),
    takeBackAnyInvitation: (id) => unwrap(api().affiliates.invitations({ id }).delete({})),
    markAffiliatePaid: (id, shown) => unwrap(api().affiliates({ id }).paid.post(shown)),
    affiliateOrders: (id, offset) =>
        unwrap(
            api()
                .affiliates({ id })
                .orders.get({ query: offset ? { offset } : {} }),
        ),
    affiliateChanges: ({ affiliate, offset } = {}) =>
        unwrap(
            api().affiliates.changes.get({
                query: { ...(affiliate ? { affiliate } : {}), ...(offset ? { offset } : {}) },
            }),
        ),
    affiliateHandle: (value, except, signal) =>
        unwrap(
            api().affiliates.handle.get({
                query: { value, ...(except ? { except } : {}) },
                fetch: { signal },
            }),
        ),
};
