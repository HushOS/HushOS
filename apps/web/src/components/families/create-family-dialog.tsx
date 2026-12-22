import type { FamilyPlan } from '@hushos/billing/api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { groupBillingApi } from '@/lib/billing/billing-api';
import { authError } from '@/lib/platform/form';
import { usePageRestored } from '@/lib/platform/page-restore';
import { familyTierName } from '@/lib/billing/plans';
import { tierTooSmall } from '@/lib/families/family-billing';
import { catalogueQueryOptions, formatQuota, storageQueryOptions } from '@/lib/billing/queries';
import { afterFamilyChange, familiesQueryOptions, familyContext } from '@/lib/families/families';
import {
    checkoutNotOpening,
    checkoutOpening,
    leftForCheckout,
} from '@/lib/families/family-checkout';
import { createInFamilyCopy, errorCopy, outcomeCopy } from '@/lib/groups/copy';
import { createFamily } from '@/lib/groups/outbox';
import { cue } from '@/lib/platform/sounds';

/*
 * "Create a family": one name, then the worker makes the family's keys, its
 * member list with you as organizer and the first shared folder ("Family"),
 * and the outbox sends it. A creation that could not reach the server stays
 * on this device and is sent again on the next visit: said, not hidden.
 * Someone already in a family is told to leave it first, before any keys are
 * made (one family per account); the server refuses it too.
 *
 * From Plans, the pricing page or sign-up, with a tier chosen (`plan`, its name filled
 * in from `defaultName` so one click goes on), the family is made the same way and then
 * goes straight to Polar's checkout for that tier (docs/families-shared-pool.md 7.4). A
 * checkout that can't start leaves the family made, on its page, where Choose a plan
 * offers the tiers again.
 * `personalPlan` says what happens to a personal plan of theirs (personalPlanEnding): it
 * ends when the family's plan starts, and that is said before they go on (3.3).
 */
export function CreateFamilyDialog({
    userId,
    open,
    onOpenChange,
    plan,
    defaultName,
    personalPlan,
}: {
    userId: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /* `places`: how many to buy; without them, the plan's included ones. */
    plan?: { plan: FamilyPlan; currency: string; places?: number };
    /* The name filled in until they type their own (defaultFamilyName). */
    defaultName?: string;
    personalPlan?: string | null;
}) {
    const id = useId();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    // Where plans are sold, a family chooses one before anyone can join (docs/groups-design.md 3.5).
    // Null until they type: until then the field shows `defaultName`, which may arrive later.
    const [typed, setName] = useState<string | null>(null);
    const name = typed ?? defaultName ?? '';
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const yours = useQuery(familiesQueryOptions(userId)).data?.find(
        (at) => at.kind === 'family' && at.state === 'active',
    );
    // A tier smaller than their own files can't be the new family's first plan (the server
    // refuses it at checkout): said, and nothing is made, before the family exists.
    // Read again as the dialog opens (they're kept 30 s), and nothing is made until they answer.
    const storage = useQuery({ ...storageQueryOptions, enabled: Boolean(plan) });
    const { refetch } = storage;
    useEffect(() => {
        if (open && plan) void refetch();
    }, [open, plan, refetch]);
    const checking = Boolean(plan) && storage.isFetching;
    const tiers = useQuery({ ...catalogueQueryOptions, enabled: Boolean(plan) }).data?.families;
    const tooSmall = plan ? tierTooSmall(storage.data, plan.plan, tiers ?? [plan.plan]) : null;
    // Once submitted, the family being made is about to be "yours": it refuses nothing then.
    const refusal = yours && !pending ? createInFamilyCopy(yours.name) : tooSmall || '';
    // Back from Polar's checkout restored from the browser's cache: busy no longer. Where it
    // goes on (the family's page) is the page's to say (useBackFromCheckout).
    usePageRestored(() => setPending(false));
    // A submit still running when the dialog has gone (the person went Back meanwhile) or the
    // address has moved on never sends the browser anywhere.
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    async function submit(event: FormEvent) {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed || refusal || checking) return;
        // Checked before anything is made: a family made for a checkout that can't open.
        if (plan && !Object.hasOwn(plan.plan.prices, plan.currency)) {
            setError(
                `${familyTierName(plan.plan)} isn’t sold in ${plan.currency.toUpperCase()}. Choose it again from Plans.`,
            );
            return;
        }
        setPending(true);
        setError('');
        // Where the dialog is: the page, and the tier and number of people chosen by address (the
        // Family page's `create` and `people`): Back to the same tier for another number must not
        // open the checkout for this one. Other parameters may go meanwhile (Plans drops a
        // personal checkout's `checkout_id`) without the person having gone anywhere.
        const place = () => {
            const search = new URLSearchParams(window.location.search);
            return `${window.location.pathname}?create=${search.get('create') ?? ''}&people=${search.get('people') ?? ''}`;
        };
        const from = place();
        const stillHere = () => mounted.current && place() === from;
        // From here until the browser leaves for the checkout, the page under this dialog stays
        // as it is whatever reads the families again (lib/families/family-checkout.ts).
        if (plan) checkoutOpening(userId);
        let left = false;
        try {
            const { groupId, outcome } = await createFamily(familyContext(userId), trimmed);
            if (outcome.status === 'landed') {
                void afterFamilyChange(queryClient, userId);
                if (plan) {
                    try {
                        const { url } = await groupBillingApi.checkout(
                            groupId,
                            plan.plan.id,
                            plan.currency,
                            undefined,
                            plan.places,
                        );
                        if (!stillHere()) {
                            // They went elsewhere meanwhile: the family is made, and its plan is
                            // chosen on its page. Their page isn't changed under them.
                            toast.add({
                                type: 'info',
                                title: `${trimmed} created`,
                                description: 'Choose its plan on the family’s page, under People.',
                            });
                            if (mounted.current) {
                                setPending(false);
                                onOpenChange(false);
                            }
                            return;
                        }
                        // Back from it goes on to the family's page (useBackFromCheckout).
                        leftForCheckout(userId);
                        left = true;
                        window.location.assign(url);
                        // Busy until the browser has left for the checkout.
                        return;
                    } catch (cause) {
                        cue('error');
                        toast.add({
                            type: 'error',
                            title: `${trimmed} created, but the checkout didn’t open`,
                            description: `${authError(cause)} Choose a plan on its page.`,
                        });
                        if (!stillHere()) {
                            if (mounted.current) {
                                setPending(false);
                                onOpenChange(false);
                            }
                            return;
                        }
                        onOpenChange(false);
                        setName(null);
                        setPending(false);
                        checkoutNotOpening();
                        await afterFamilyChange(queryClient, userId);
                        await navigate({ to: '/app/family' });
                        return;
                    }
                }
                cue('success');
                toast.add({ type: 'success', title: `${trimmed} created` });
                onOpenChange(false);
                setName(null);
                setPending(false);
                await navigate({ to: '/app/family' });
                return;
            }
            void afterFamilyChange(queryClient, userId);
            if (outcome.status === 'pending') {
                toast.add({
                    type: 'info',
                    title: 'Saved on this device',
                    description:
                        'HushOS couldn’t reach the server. It creates the family when it can.',
                });
                onOpenChange(false);
                setPending(false);
                return;
            }
            cue('error');
            setError(outcomeCopy(outcome, { family: trimmed }) ?? '');
        } catch (cause) {
            cue('error');
            setError(errorCopy(cause, { family: trimmed }));
        } finally {
            if (!left) checkoutNotOpening();
        }
        setPending(false);
    }

    return (
        <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
            <DialogContent className="sm:max-w-[440px]">
                <DialogHeader>
                    <DialogTitle>Create a family</DialogTitle>
                    {/* Said only when there is a refusal, or money: what choosing this tier will charge. */}
                    {(refusal || plan) && (
                        <DialogDescription>
                            {refusal ||
                                (plan
                                    ? `You pay for ${familyTierName(plan.plan)}${(plan.places ?? 0) > plan.plan.includedMembers ? ` with ${plan.places} places` : ''}, ${formatQuota(plan.plan.quotaBytes)} for the whole family.`
                                    : null)}
                        </DialogDescription>
                    )}
                    {!refusal && plan && personalPlan && (
                        <p className="text-sm" data-personal-plan-ends>
                            {personalPlan} From then on your files use the family’s storage.
                        </p>
                    )}
                </DialogHeader>
                <form
                    noValidate
                    onSubmit={(event) => void submit(event)}
                    className="flex flex-col gap-4"
                >
                    <div className="flex flex-col gap-1.5">
                        <label htmlFor={id} className="text-[13px] font-semibold">
                            Name
                        </label>
                        <Input
                            id={id}
                            autoComplete="off"
                            maxLength={100}
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                            placeholder="Lindqvist family"
                            disabled={Boolean(refusal) || pending}
                            aria-invalid={Boolean(error) || undefined}
                            aria-describedby={`${id}-hint`}
                        />
                        <p
                            id={`${id}-hint`}
                            role={error ? 'alert' : undefined}
                            className={`text-[13px] ${error ? 'text-destructive' : 'text-muted-foreground'}`}
                        >
                            {error || 'The people you invite and the server see this name.'}
                        </p>
                    </div>
                    <div className="flex justify-end gap-2">
                        <Button
                            type="button"
                            variant="outline"
                            disabled={pending}
                            onClick={() => onOpenChange(false)}
                        >
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            disabled={pending || checking || !name.trim() || Boolean(refusal)}
                        >
                            {pending ? 'Creating…' : plan ? 'Create and pay' : 'Create family'}
                        </Button>
                    </div>
                </form>
            </DialogContent>
        </Dialog>
    );
}
