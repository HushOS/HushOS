import type { AffiliatePage, AffiliatePlace } from '@hushos/billing/api';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Segmented, Setting, SettingsGroup, SettingsPage } from '@/components/account/settings';
import { AddSomeone } from '@/components/affiliates/add-someone';
import { AffiliateCode } from '@/components/affiliates/affiliate-code';
import { EarningsStrip, ResultsTable } from '@/components/affiliates/affiliate-figures';
import { AffiliatePeople } from '@/components/affiliates/affiliate-people';
import { OwnAffiliatePage, pageBody } from '@/components/affiliates/own-page';
import { PersonQuestions, usePersonActions } from '@/components/affiliates/person-actions';
import { CopyRowButton } from '@/components/shared/copy-button';
import { LinkText } from '@/components/shared/link-text';
import { PageHeader } from '@/components/shared/page-header';
import { Badge } from '@/components/ui/badge';
import { describeDiscount } from '@/lib/billing/growth';
import { describeCommission } from '@/lib/billing/percent';
import { linesOf } from '@/lib/billing/affiliate-people';

/*
 * What an affiliate earns, by themselves and by whoever is below them. Nothing here says who their
 * customers are, or what anybody else is paid.
 */
export const Route = createFileRoute('/_authenticated/app/_unlocked/affiliate/')({
    validateSearch: (search: Record<string, unknown>): { place?: string } =>
        typeof search.place === 'string' ? { place: search.place } : {},
    head: () => ({ meta: [{ title: 'Affiliate · HushOS' }] }),
    component: () => (
        <OwnAffiliatePage title="Affiliate">
            {({ places }, stale) => <Affiliate places={places} stale={stale} />}
        </OwnAffiliatePage>
    ),
});

function Affiliate({ places, stale }: { places: AffiliatePage['places']; stale: ReactNode }) {
    const { place: chosen } = Route.useSearch();
    const navigate = useNavigate({ from: Route.fullPath });
    // Somebody can have places in two trees; one that works comes first.
    const place =
        places.find(({ id }) => id === chosen) ??
        places.find(({ state }) => state === 'working') ??
        places[0]!;
    const { state } = place;
    const actions = usePersonActions(place);
    return (
        <SettingsPage className="flex-1 pb-10">
            <PageHeader
                title="Affiliate"
                titleAction={
                    state !== 'working' && (
                        <Badge variant="secondary">
                            {state === 'removed' ? 'Removed' : 'Paused'}
                        </Badge>
                    )
                }
            >
                {place.canAdd && <AddSomeone key={place.id} place={place} />}
            </PageHeader>
            <div className={pageBody}>
                {stale}
                {places.length > 1 && (
                    <Segmented
                        label="Code"
                        options={places.map(({ id, code }) => ({ value: id, label: code }))}
                        value={place.id}
                        onChange={(id) => void navigate({ search: { place: id }, replace: true })}
                    />
                )}
                <EarningsStrip earnings={place.earnings} />
                <SettingsGroup title="Your results" outlined>
                    <ResultsTable figures={place.total} />
                </SettingsGroup>
                {(place.people.length > 0 || place.invitations.length > 0 || place.elsewhere) && (
                    <AffiliatePeople
                        key={place.id}
                        title="Your people"
                        people={linesOf(place)}
                        root={place.id}
                        total={place.total}
                        actions={actions}
                    />
                )}
                <YourLink place={place} />
            </div>
            <PersonQuestions actions={actions} />
        </SettingsPage>
    );
}

function YourLink({ place }: { place: AffiliatePlace }) {
    const { code, url, state, commissionBps, addedBy } = place;
    const works = state === 'working';
    const rate = describeCommission(commissionBps);
    return (
        <SettingsGroup title="Your link" outlined>
            {state !== 'removed' && (
                <Setting
                    label="Your link"
                    action={works && <CopyRowButton value={url} label="your link" />}
                >
                    <LinkText>{url}</LinkText>
                </Setting>
            )}
            <Setting label="Your code">
                <span className="text-sm">
                    <AffiliateCode affiliate={{ code, url, live: works, whose: 'your' }} />
                </span>
            </Setting>
            {/* Without a discount at Polar, checkout takes nothing off. */}
            {place.hasDiscount && (
                <Setting label="They get">{describeDiscount(place, 'their')}</Setting>
            )}
            {place.earns && (
                <Setting label="You earn">
                    {state === 'removed'
                        ? `${rate} of what people you brought pay`
                        : `${rate} of what they pay`}
                </Setting>
            )}
            {addedBy && <Setting label="Added by">{addedBy}</Setting>}
        </SettingsGroup>
    );
}
