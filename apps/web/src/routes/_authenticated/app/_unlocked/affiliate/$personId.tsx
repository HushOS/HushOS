import type { AffiliatePerson, AffiliatePlace } from '@hushos/billing/api';
import { createFileRoute, Link, Navigate } from '@tanstack/react-router';
import { cn } from 'cn';
import { ArrowLeftIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Setting, SettingsGroup, SettingsPage } from '@/components/account/settings';
import { AffiliateCode } from '@/components/affiliates/affiliate-code';
import { ResultsTable } from '@/components/affiliates/affiliate-figures';
import { AffiliatePeople } from '@/components/affiliates/affiliate-people';
import { OwnAffiliatePage, pageBody } from '@/components/affiliates/own-page';
import {
    PersonMenu,
    PersonQuestions,
    usePersonActions,
} from '@/components/affiliates/person-actions';
import { CopyRowButton } from '@/components/shared/copy-button';
import { LinkText } from '@/components/shared/link-text';
import { PageHeader } from '@/components/shared/page-header';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { allBelow } from '@/lib/billing/affiliate-tree';
import { describeCommission } from '@/lib/billing/percent';
import { findPerson, linesOf, personName, personState } from '@/lib/billing/affiliate-people';

/* Somebody below an affiliate: their terms, and what they bring whoever is looking. */
export const Route = createFileRoute('/_authenticated/app/_unlocked/affiliate/$personId')({
    head: () => ({ meta: [{ title: 'Affiliate · HushOS' }] }),
    component: () => (
        <OwnAffiliatePage title="Affiliate">
            {({ places }, stale) => <FoundPerson places={places} stale={stale} />}
        </OwnAffiliatePage>
    ),
});

function FoundPerson({ places, stale }: { places: AffiliatePlace[]; stale: ReactNode }) {
    const { personId } = Route.useParams();
    const found = findPerson(places, personId);
    // Moved away, or deleted.
    if (!found) return <Navigate to="/app/affiliate" replace />;
    return <Person {...found} several={places.length > 1} stale={stale} />;
}

function Person({
    place,
    person,
    several,
    stale,
}: {
    place: AffiliatePlace;
    person: AffiliatePerson;
    several: boolean;
    stale: ReactNode;
}) {
    const name = personName(person);
    const state = personState(person, place);
    const works = person.state === 'working';
    const actions = usePersonActions(place);
    const { canChange } = person;
    // The switch goes at once, and back if it is refused.
    const [adds, setAdds] = useState<boolean | null>(null);
    const theirs = [person, ...allBelow(person, place.people)].map(({ id }) => id);
    return (
        <SettingsPage className="flex-1 pb-10">
            <PageHeader
                title={name}
                back={
                    <Link
                        to="/app/affiliate"
                        search={several ? { place: place.id } : {}}
                        aria-label="Affiliate"
                        className={cn(
                            buttonVariants({ variant: 'ghost', size: 'icon' }),
                            '-ml-2.5',
                        )}
                    >
                        <ArrowLeftIcon />
                    </Link>
                }
                titleAction={state && <Badge variant="secondary">{state}</Badge>}
            >
                <PersonMenu person={person} actions={actions} short />
            </PageHeader>
            <div className={pageBody}>
                {stale}
                <SettingsGroup outlined>
                    <Setting
                        label="Commission"
                        action={
                            canChange && (
                                <Button
                                    variant="outline"
                                    className="min-w-20"
                                    aria-label="Change commission"
                                    onClick={() => actions.ask('commission', person)}
                                >
                                    Change
                                </Button>
                            )
                        }
                    >
                        {person.earns
                            ? `${describeCommission(person.commissionBps)}, you keep ${describeCommission(person.keepBps)}`
                            : 'No commission'}
                    </Setting>
                    {person.code && person.url && (
                        <Setting
                            label="Code"
                            action={
                                canChange && (
                                    <Button
                                        variant="outline"
                                        className="min-w-20"
                                        aria-label="Change code"
                                        onClick={() => actions.ask('code', person)}
                                    >
                                        Change
                                    </Button>
                                )
                            }
                        >
                            <span className="text-sm">
                                <AffiliateCode
                                    affiliate={{
                                        code: person.code,
                                        url: person.url,
                                        live: works,
                                        whose: `${name}’s`,
                                    }}
                                />
                            </span>
                        </Setting>
                    )}
                    {person.url && person.state !== 'removed' && (
                        <Setting
                            label="Link"
                            action={
                                works && (
                                    <CopyRowButton value={person.url} label={`${name}’s link`} />
                                )
                            }
                        >
                            <LinkText>{person.url}</LinkText>
                        </Setting>
                    )}
                    {person.canLetAdd && (
                        <Setting
                            label={<label htmlFor="can-add">Can add people</label>}
                            action={
                                <Switch
                                    id="can-add"
                                    checked={adds ?? person.mayBringIn}
                                    disabled={actions.busy === person.id}
                                    onCheckedChange={(on) => {
                                        setAdds(on);
                                        void actions.letAdd(person, on).then(() => setAdds(null));
                                    }}
                                />
                            }
                        />
                    )}
                    {!person.canLetAdd && person.state !== 'removed' && (
                        <Setting label="Can add people">{person.mayBringIn ? 'Yes' : 'No'}</Setting>
                    )}
                </SettingsGroup>
                <SettingsGroup
                    title={person.name ? `What ${name} brings you` : 'What they bring you'}
                    outlined
                >
                    <ResultsTable figures={person.figures} />
                </SettingsGroup>
                {theirs.length > 1 && (
                    <AffiliatePeople
                        key={person.id}
                        title={`${name}’s people`}
                        people={linesOf(place).filter(({ id }) => theirs.includes(id))}
                        root={person.id}
                    />
                )}
            </div>
            <PersonQuestions actions={actions} />
        </SettingsPage>
    );
}
