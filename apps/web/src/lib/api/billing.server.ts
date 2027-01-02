import '@/lib/server-only';
import { Elysia, t } from 'elysia';
import * as billing from '@hushos/billing/server';
import * as growth from '@hushos/billing/growth';
import * as own from '@hushos/billing/affiliate-own';
import * as invitations from '@hushos/billing/affiliate-invitations';
import { chargeableCurrency } from '@/lib/billing/currency';
import {
    affiliateEmail,
    cancellationSchema,
    guards,
    requestIp,
    requestCountry,
    uuidSchema,
} from '@/lib/api/shared.server';
import {
    affiliateChangesResponse,
    affiliateInviteAcceptedResponse,
    affiliateInvitedResponse,
    affiliateInviteResponse,
    affiliateInviteTerms,
    affiliateOrdersResponse,
    affiliatePaidResponse,
    affiliateRemovedResponse,
    affiliateResponse,
    affiliatesResponse,
    catalogueResponse,
    checkoutResponse,
    couponResponse,
    forgottenResponse,
    groupBillingChangedResponse,
    groupBillingResponse,
    groupPlanResponse,
    groupUnitsResponse,
    handleResponse,
    isAffiliateResponse,
    myAffiliateResponse,
    doneResponse,
    referralsResponse,
    summaryResponse,
    urlResponse,
} from '@/lib/api/billing-responses.server';

/* Where a page of a list begins: a whole number, as the database takes no other. */
const pageOffset = t.Numeric({ minimum: 0, maximum: 1_000_000, multipleOf: 1 });

/* The one-time part of an invitation's link: 32 bytes in Base64url. */
const inviteToken = t.String({ minLength: 1, maxLength: 128 });

/* Plans, checkout, families' billing, referrals and affiliates (/api/billing). */
export const billingApi = new Elysia()
    .use(guards)
    .get('/billing/catalogue', { response: { 200: catalogueResponse } }, ({ set }) => {
        set.headers['Cache-Control'] = 'public, max-age=60';
        return billing.listCatalogue();
    })
    // The no to an affiliate's invitation needs the link and nothing else, and always gets one answer.
    .post(
        '/billing/affiliate-invite/decline',
        {
            mutation: true,
            body: t.Object({ token: inviteToken }),
            response: { 200: doneResponse },
        },
        async ({ body }) => {
            await invitations.declineAffiliateInvite(body.token);
            return { success: true as const };
        },
    )
    .guard({ mutation: true, session: 'billing' }, (app) =>
        app
            .get('/billing', { response: { 200: summaryResponse } }, async ({ user }) =>
                billing.getSummary(user),
            )
            .post(
                '/billing/checkout',
                {
                    body: t.Object({
                        productId: t.String({ minLength: 1, maxLength: 100 }),
                        currency: t.Optional(t.String({ pattern: '^[a-z]{3}$' })),
                    }),
                    response: { 200: checkoutResponse },
                },
                async ({ user, request, body }) =>
                    billing.startCheckout(
                        user,
                        body.productId,
                        requestIp(request),
                        // The page's currency is a display choice; Polar is told it only when
                        // the visitor's country pays in it, else Polar decides from the address.
                        chargeableCurrency(body.currency, requestCountry(request)) ?? undefined,
                    ),
            )
            // Referrals and affiliates: a person's own invite, and the operator's creators.
            .get(
                '/billing/referrals',
                { response: { 200: referralsResponse } },
                async ({ user, set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    return growth.getReferralSummary(user.id);
                },
            )
            // An affiliate's own page. No route here takes whose it is: that is whoever is signed in.
            .get(
                '/billing/my-affiliate',
                { response: { 200: myAffiliateResponse } },
                async ({ user, set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    const page = await own.ownAffiliate(user.id);
                    if (!page.places.length)
                        throw new billing.BillingError('You’re not an affiliate.', 404);
                    return page;
                },
            )
            .get(
                '/billing/my-affiliate/here',
                { response: { 200: isAffiliateResponse } },
                async ({ user, set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    return { affiliate: await own.isAffiliate(user.id) };
                },
            )
            // Somebody directly below them, and these four things alone.
            .patch(
                '/billing/my-affiliate/people/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        commissionBps: t.Optional(t.Integer({ minimum: 0, maximum: 10_000 })),
                        code: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
                        mayBringIn: t.Optional(t.Boolean()),
                        active: t.Optional(t.Boolean()),
                    }),
                    response: { 200: doneResponse },
                },
                async ({ user, params, body }) => {
                    await own.changePerson(user.id, params.id, body);
                    return { success: true as const };
                },
            )
            .delete(
                '/billing/my-affiliate/people/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({}),
                    response: { 200: doneResponse },
                },
                async ({ user, params }) => {
                    await own.removePerson(user.id, params.id);
                    return { success: true as const };
                },
            )
            // Somebody new below them, who says yes themselves.
            .post(
                '/billing/my-affiliate/invitations',
                {
                    body: t.Object({
                        placeId: uuidSchema,
                        email: t.String({ minLength: 1, maxLength: 320 }),
                        code: t.String({ minLength: 1, maxLength: 64 }),
                        commissionBps: t.Integer({ minimum: 0, maximum: 10_000 }),
                        mayBringIn: t.Boolean(),
                    }),
                    response: { 200: affiliateInvitedResponse },
                },
                async ({ user, body: { placeId, ...input } }) =>
                    invitations.invitePerson(user.id, placeId, input),
            )
            .delete(
                '/billing/my-affiliate/invitations/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({}),
                    response: { 200: doneResponse },
                },
                async ({ user, params }) => {
                    await invitations.takeBackInvitation(user.id, params.id);
                    return { success: true as const };
                },
            )
            // The link's one-time part comes in the body, so no log has it.
            .post(
                '/billing/affiliate-invite/open',
                {
                    body: t.Object({ token: inviteToken }),
                    response: { 200: affiliateInviteResponse },
                },
                async ({ user, body, set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    return invitations.openAffiliateInvite(user.id, body.token);
                },
            )
            .post(
                '/billing/affiliate-invite/accept',
                {
                    body: t.Object({
                        token: inviteToken,
                        name: t.String({ maxLength: 200 }),
                        shown: affiliateInviteTerms,
                    }),
                    response: { 200: affiliateInviteAcceptedResponse },
                },
                async ({ user, body }) => invitations.acceptAffiliateInvite(user.id, body),
            )
            .post(
                '/billing/coupon',
                {
                    body: t.Object({ code: t.String({ minLength: 3, maxLength: 32 }) }),
                    response: { 200: couponResponse },
                },
                async ({ user, body }) => {
                    return growth.rememberCoupon(user.id, body.code);
                },
            )
            .post(
                '/billing/portal',
                { body: t.Object({}), response: { 200: urlResponse } },
                async ({ user }) => billing.createPortalSession(user),
            )
            .post(
                '/billing/sync',
                { body: t.Object({}), response: { 200: summaryResponse } },
                async ({ user }) => billing.sync(user),
            )
            .post(
                '/billing/cancel',
                { body: cancellationSchema, response: { 200: summaryResponse } },
                async ({ user, body }) => billing.cancelAtPeriodEnd(user, body),
            )
            .post(
                '/billing/resume',
                { body: t.Object({}), response: { 200: summaryResponse } },
                async ({ user }) => billing.resume(user),
            )
            // The family tier chosen at signup, once the app has opened Create a family with it.
            .post(
                '/billing/intended-family/forget',
                { body: t.Object({}), response: { 200: forgottenResponse } },
                async ({ user }) => {
                    await billing.forgetIntendedFamily(user);
                    return { success: true as const };
                },
            )
            // A family's plan (docs/groups-design.md 3.5): only with GROUPS_ENABLED and billing on,
            // which the billing functions check; managers see it, the payer changes it.
            .get(
                '/billing/groups/:id',
                { params: t.Object({ id: uuidSchema }), response: { 200: groupBillingResponse } },
                async ({ user, params, set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    return billing.getGroupBilling(user, params.id);
                },
            )
            .post(
                '/billing/groups/:id/checkout',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        productId: t.String({ minLength: 1, maxLength: 100 }),
                        currency: t.Optional(t.String({ pattern: '^[a-z]{3}$' })),
                        units: t.Optional(t.Integer({ minimum: 1, maximum: 10_000 })),
                        // Confirmed: these lapsed plans of the family end now (refusal code `ends-lapsed`).
                        endLapsed: t.Optional(
                            t.Array(t.String({ minLength: 1, maxLength: 100 }), { maxItems: 20 }),
                        ),
                    }),
                    response: { 200: urlResponse },
                },
                async ({ user, request, params, body }) =>
                    billing.startGroupCheckout(user, params.id, {
                        productId: body.productId,
                        units: body.units,
                        endLapsed: body.endLapsed,
                        address: requestIp(request),
                        currency:
                            chargeableCurrency(body.currency, requestCountry(request)) ?? undefined,
                    }),
            )
            .post(
                '/billing/groups/:id/units',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        units: t.Integer({ minimum: 1, maximum: 10_000 }),
                        from: t.Optional(t.Integer({ minimum: 1, maximum: 10_000 })),
                    }),
                    response: { 200: groupUnitsResponse },
                },
                async ({ user, params, body }) =>
                    billing.setGroupUnits(user, params.id, body.units, body.from),
            )
            .post(
                '/billing/groups/:id/plan',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ productId: t.String({ minLength: 1, maxLength: 100 }) }),
                    response: { 200: groupPlanResponse },
                },
                async ({ user, params, body }) =>
                    billing.changeGroupPlan(user, params.id, body.productId),
            )
            .post(
                '/billing/groups/:id/portal',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({}),
                    response: { 200: urlResponse },
                },
                async ({ user, params }) => billing.createGroupPortalSession(user, params.id),
            )
            .post(
                '/billing/groups/:id/cancel',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: cancellationSchema,
                    response: { 200: groupBillingChangedResponse },
                },
                async ({ user, params, body }) => billing.cancelGroupPlan(user, params.id, body),
            )
            .post(
                '/billing/groups/:id/resume',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({}),
                    response: { 200: groupBillingChangedResponse },
                },
                async ({ user, params }) => billing.resumeGroupPlan(user, params.id),
            )
            .post(
                '/billing/groups/:id/sync',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({}),
                    response: { 200: groupBillingResponse },
                },
                async ({ user, params }) => billing.syncGroup(user, params.id),
            ),
    )
    .guard({ mutation: true, admin: true }, (app) =>
        app
            .get(
                '/billing/affiliates',
                { response: { 200: affiliatesResponse } },
                async ({ set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    return growth.listAffiliates();
                },
            )
            .delete(
                '/billing/affiliates/invitations/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({}),
                    response: { 200: doneResponse },
                },
                async ({ params }) => {
                    await invitations.takeBackForOperator(params.id);
                    return { success: true as const };
                },
            )
            // Whether a slug or code is free, as the admin form types it. A convenience only:
            // create and update check the same rule again, and their answer is the one that counts.
            .get(
                '/billing/affiliates/handle',
                {
                    query: t.Object({
                        value: t.String({ minLength: 1, maxLength: 64 }),
                        except: t.Optional(uuidSchema),
                    }),
                    response: { 200: handleResponse },
                },
                async ({ query, set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    return { free: await growth.isHandleFree(query.value, query.except) };
                },
            )
            .post(
                '/billing/affiliates',
                {
                    body: t.Object({
                        name: t.String({ minLength: 1, maxLength: 100 }),
                        slug: t.String({ minLength: 1, maxLength: 40 }),
                        code: t.String({ minLength: 3, maxLength: 32 }),
                        // Left out below somebody: as the one at the top there has it.
                        percentOff: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
                        duration: t.Optional(
                            t.Union([
                                t.Literal('once'),
                                t.Literal('forever'),
                                t.Literal('repeating'),
                            ]),
                        ),
                        durationMonths: t.Optional(
                            t.Nullable(t.Integer({ minimum: 1, maximum: 36 })),
                        ),
                        commissionBps: t.Integer({ minimum: 0, maximum: 10000 }),
                        userEmail: t.Optional(t.Nullable(t.String({ maxLength: 254 }))),
                        notes: t.Optional(t.Nullable(t.String({ maxLength: 2000 }))),
                        parentId: t.Optional(t.Nullable(uuidSchema)),
                        mayBringIn: t.Optional(t.Boolean()),
                    }),
                    response: { 200: affiliateResponse },
                },
                async ({ body, operator }) => {
                    return growth.createAffiliate(
                        { ...body, userEmail: affiliateEmail(body.userEmail) },
                        { role: 'operator', userId: operator.id },
                    );
                },
            )
            .patch(
                '/billing/affiliates/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({
                        name: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
                        slug: t.Optional(t.String({ minLength: 1, maxLength: 40 })),
                        code: t.Optional(t.String({ minLength: 3, maxLength: 32 })),
                        percentOff: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
                        duration: t.Optional(
                            t.Union([
                                t.Literal('once'),
                                t.Literal('forever'),
                                t.Literal('repeating'),
                            ]),
                        ),
                        durationMonths: t.Optional(
                            t.Nullable(t.Integer({ minimum: 1, maximum: 36 })),
                        ),
                        commissionBps: t.Optional(t.Integer({ minimum: 0, maximum: 10000 })),
                        notes: t.Optional(t.Nullable(t.String({ maxLength: 2000 }))),
                        userEmail: t.Optional(t.Nullable(t.String({ maxLength: 254 }))),
                        active: t.Optional(t.Boolean()),
                        mayBringIn: t.Optional(t.Boolean()),
                    }),
                    response: { 200: affiliateResponse },
                },
                async ({ params, body, operator }) => {
                    return growth.updateAffiliate(
                        params.id,
                        {
                            ...body,
                            ...(body.userEmail !== undefined
                                ? { userEmail: affiliateEmail(body.userEmail) }
                                : {}),
                        },
                        { role: 'operator', userId: operator.id },
                    );
                },
            )
            .post(
                '/billing/affiliates/:id/move',
                {
                    params: t.Object({ id: uuidSchema }),
                    // Null: to the top, directly under HushOS.
                    body: t.Object({ parentId: t.Nullable(uuidSchema) }),
                    response: { 200: affiliateResponse },
                },
                async ({ params, body, operator }) => {
                    return growth.moveAffiliate(params.id, body.parentId, {
                        role: 'operator',
                        userId: operator.id,
                    });
                },
            )
            .delete(
                '/billing/affiliates/:id',
                {
                    params: t.Object({ id: uuidSchema }),
                    body: t.Object({ stopEarning: t.Optional(t.Boolean()) }),
                    response: { 200: affiliateRemovedResponse },
                },
                async ({ params, body, operator }) => {
                    return growth.removeAffiliate(
                        params.id,
                        { role: 'operator', userId: operator.id },
                        body,
                    );
                },
            )
            .post(
                '/billing/affiliates/:id/paid',
                {
                    params: t.Object({ id: uuidSchema }),
                    // What the operator was shown as ready, and when: that is marked, or nothing.
                    body: t.Object({
                        asOf: t.String({ format: 'date-time' }),
                        ready: t.Record(
                            t.String({ minLength: 1, maxLength: 10 }),
                            t.Integer({ minimum: 0 }),
                        ),
                        digest: t.String({ pattern: '^[0-9a-f]{64}$' }),
                    }),
                    response: { 200: affiliatePaidResponse },
                },
                async ({ params, body, operator }) => {
                    return growth.markAffiliatePaid(params.id, body, {
                        role: 'operator',
                        userId: operator.id,
                    });
                },
            )
            .get(
                '/billing/affiliates/:id/orders',
                {
                    params: t.Object({ id: uuidSchema }),
                    query: t.Object({
                        offset: t.Optional(pageOffset),
                    }),
                    response: { 200: affiliateOrdersResponse },
                },
                async ({ params, query, set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    return growth.listAffiliateOrders(params.id, query.offset);
                },
            )
            .get(
                '/billing/affiliates/changes',
                {
                    query: t.Object({
                        affiliate: t.Optional(uuidSchema),
                        offset: t.Optional(pageOffset),
                    }),
                    response: { 200: affiliateChangesResponse },
                },
                async ({ query, set }) => {
                    set.headers['Cache-Control'] = 'no-store';
                    return growth.listAffiliateChanges(query.affiliate, query.offset);
                },
            ),
    );
