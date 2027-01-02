import type {
    AffiliateList,
    AffiliateListedInvitation,
    AffiliateView,
    ShownReady,
} from '@hushos/billing/api';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { cn } from 'cn';
import { EllipsisIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { AffiliateDialog, failure } from '@/components/admin/affiliate-dialog';
import { TreeLines } from '@/components/affiliates/affiliate-lines';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { toast } from '@/components/ui/toast';
import { moveWords, placesFor } from '@/lib/admin/affiliate-tree';
import { allBelow, chainAbove } from '@/lib/billing/affiliate-tree';
import { affiliatesQueryOptions } from '@/lib/billing/growth';
import { growthApi } from '@/lib/billing/growth-api';
import { NOTHING, owed, ready as readyLine, readyAmounts } from '@/lib/billing/earnings';
import { noAnswer } from '@/lib/platform/no-answer';

/*
 * What an operator can do with an affiliate, from their row or their page: the menu, "Mark as paid",
 * and the one question or form that is open. It keeps the affiliate and the list it was opened with:
 * the list is read again meanwhile, and an operator answers what they were asked.
 */

type Asked = {
    what: 'edit' | 'add' | 'move' | 'remove' | 'stop' | 'paid';
    /* None: somebody new at the top. */
    affiliate?: AffiliateView;
    list: AffiliateList;
};

const PAYING = ['growth', 'affiliates', 'paid'];

const refused = (error: unknown, unknown: string) =>
    toast.add(
        noAnswer(error)
            ? { type: 'error', title: 'No answer', description: unknown }
            : { type: 'error', title: 'That didn’t work', description: failure(error) },
    );

export function useAffiliateActions() {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const list = useQuery(affiliatesQueryOptions);
    const [asked, setAsked] = useState<Asked | null>(null);
    const [open, setOpen] = useState(false);
    // Which one is being changed: its menu waits.
    const [busy, setBusy] = useState<string | null>(null);
    const readAgain = () =>
        queryClient.invalidateQueries({ queryKey: affiliatesQueryOptions.queryKey });
    async function act<T>(id: string, run: () => Promise<T>, done: (answer: T) => void) {
        setBusy(id);
        try {
            done(await run());
        } catch (error) {
            refused(error, 'It may be done. Check the list before you try again.');
        } finally {
            // Also when it was refused: what the page shows may be why.
            await readAgain();
            setBusy(null);
        }
    }
    // Runs on when the page is left, and until the list has been read again; never kept for later,
    // as a request made offline otherwise would be.
    const pay = useMutation({
        mutationKey: PAYING,
        networkMode: 'always',
        mutationFn: ({ id, shown }: { id: string; shown: ShownReady; done: string }) =>
            growthApi.markAffiliatePaid(id, shown),
        onSuccess: (_, { done }) => toast.add({ type: 'success', title: done }),
        onError: (error) =>
            refused(error, 'It may be marked. Check the list before you pay again.'),
        onSettled: readAgain,
    });
    /*
     * Only amounts read since the last payout, by a read that went through, can be asked about: older
     * ones may be paid already, and the operator sends the money before the server can refuse.
     */
    const unread = list.isError || list.isPaused;
    const payable =
        useIsMutating({ mutationKey: PAYING }) === 0 &&
        !unread &&
        !queryClient.getQueryState(affiliatesQueryOptions.queryKey)?.isInvalidated;
    const ask = (what: Asked['what'], affiliate?: AffiliateView) => {
        if (!list.data) return;
        setAsked({ what, affiliate, list: list.data });
        setOpen(true);
    };
    const resume = (one: AffiliateView) =>
        act(
            one.id,
            () => growthApi.updateAffiliate(one.id, { active: true }),
            () => toast.add({ type: 'success', title: `${one.name} resumed` }),
        );
    // Only ever their own pause: whoever below is paused by themselves stays so when this one ends.
    const pause = (one: AffiliateView) => {
        const stopped = allBelow(one, list.data?.affiliates ?? []).filter(({ live }) => live);
        return act(
            one.id,
            () => growthApi.updateAffiliate(one.id, { active: false }),
            () =>
                toast.add({
                    type: 'success',
                    title: stopped.length
                        ? `${one.name} paused, with ${stopped.length} below`
                        : `${one.name} paused`,
                    timeout: 8_000,
                    actionProps: { children: 'Undo', onClick: () => void resume(one) },
                }),
        );
    };
    const takeBack = (invitation: AffiliateListedInvitation) =>
        act(
            invitation.id,
            () => growthApi.takeBackAnyInvitation(invitation.id),
            () => toast.add({ type: 'success', title: 'Invitation taken back' }),
        );
    return {
        list,
        unread,
        payable,
        busy,
        ask,
        pause,
        resume,
        takeBack,
        readAgain,
        question: asked && {
            ...asked,
            open,
            onOpenChange: setOpen,
            readAgain,
            pay: pay.mutate,
            act,
            openPage: (id: string) =>
                void navigate({
                    to: '/app/admin/affiliates/$affiliateId',
                    params: { affiliateId: id },
                }),
            // Unlinking an account happens inside the open form, which then has to say so.
            now: list.data?.affiliates.find(({ id }) => id === asked.affiliate?.id),
        },
    };
}
export type AffiliateActions = ReturnType<typeof useAffiliateActions>;

/* A row's menu. Of a deleted account only the notes are left to change, while money is owed. */
export function AffiliateMenu({
    affiliate,
    actions,
}: {
    affiliate: AffiliateView;
    actions: AffiliateActions;
}) {
    if (affiliate.accountDeleted && owed(affiliate.stats.earnings) === NOTHING) return null;
    const { ask, pause, resume, busy } = actions;
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="ghost"
                        size="icon"
                        disabled={busy === affiliate.id}
                        aria-label={`More for ${affiliate.name}`}
                        className="text-muted-foreground hover:text-foreground"
                    />
                }
            >
                <EllipsisIcon className="size-5" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuGroup>
                    <DropdownMenuItem onClick={() => ask('edit', affiliate)}>Edit</DropdownMenuItem>
                    {!affiliate.endedAt && (
                        <>
                            {affiliate.level < 3 && (
                                <DropdownMenuItem onClick={() => ask('add', affiliate)}>
                                    Add below
                                </DropdownMenuItem>
                            )}
                            <DropdownMenuItem onClick={() => ask('move', affiliate)}>
                                Move
                            </DropdownMenuItem>
                            <DropdownMenuItem
                                onClick={() =>
                                    void (affiliate.active ? pause(affiliate) : resume(affiliate))
                                }
                            >
                                {affiliate.active ? 'Pause' : 'Resume'}
                            </DropdownMenuItem>
                        </>
                    )}
                </DropdownMenuGroup>
                {!affiliate.earningEndedAt && (
                    <>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup>
                            <DropdownMenuItem
                                variant="destructive"
                                onClick={() =>
                                    ask(affiliate.endedAt ? 'stop' : 'remove', affiliate)
                                }
                            >
                                {affiliate.endedAt ? 'Stop commission' : 'Remove'}
                            </DropdownMenuItem>
                        </DropdownMenuGroup>
                    </>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/* Beside the menu, only where something is ready. */
export function MarkAsPaid({
    affiliate,
    actions,
    large = false,
}: {
    affiliate: AffiliateView;
    actions: AffiliateActions;
    /* As the page's own button, not a row's. */
    large?: boolean;
}) {
    const ready = readyLine(affiliate.stats.earnings);
    if (ready === NOTHING) return null;
    return (
        <Button
            variant="outline"
            size={large ? 'default' : 'sm'}
            className="pointer-coarse:h-11"
            aria-label={`Mark ${ready} as paid to ${affiliate.name}`}
            disabled={actions.busy === affiliate.id || !actions.payable}
            onClick={() => actions.ask('paid', affiliate)}
        >
            Mark as paid
        </Button>
    );
}

/* The one question or form that is open. */
export function AffiliateQuestions({ actions }: { actions: AffiliateActions }) {
    const { question } = actions;
    // Kept while it closes, so its words don't change on the way out; a new one starts afresh.
    const [asks, setAsks] = useState({ turn: 0, open: false });
    if (question && question.open !== asks.open)
        setAsks({ turn: asks.turn + (question.open ? 1 : 0), open: question.open });
    if (!question) return null;
    const { what, affiliate, list, now, open, onOpenChange, readAgain, pay, act, openPage } =
        question;
    const all = list.affiliates;
    const shared = { open, onOpenChange };
    const key = asks.turn;
    if (what === 'edit' || what === 'add' || !affiliate)
        return (
            <AffiliateDialog
                key={key}
                {...shared}
                all={all}
                affiliate={what === 'edit' ? (now ?? affiliate) : undefined}
                above={what === 'add' ? affiliate : undefined}
                onSaved={readAgain}
            />
        );
    if (what === 'move')
        return (
            <MoveDialog key={key} {...shared} affiliate={affiliate} all={all} onMoved={readAgain} />
        );
    if (what === 'paid')
        return (
            <PaidQuestion
                {...shared}
                affiliate={affiliate}
                asOf={list.asOf}
                onPaid={(shown, done) => pay({ id: affiliate.id, shown, done })}
            />
        );
    if (what === 'stop')
        return (
            <Question
                {...shared}
                title={`Stop ${affiliate.name}’s commission?`}
                words="For somebody who broke the terms. Later payments earn them nothing. What is owed stays. This can’t be undone."
                keep="Keep it"
                action="Stop"
                onAction={() =>
                    void act(
                        affiliate.id,
                        () => growthApi.removeAffiliate(affiliate.id, { stopEarning: true }),
                        () =>
                            toast.add({
                                type: 'success',
                                title: `${affiliate.name}’s commission stopped`,
                            }),
                    )
                }
            />
        );
    return (
        <RemoveQuestion
            key={key}
            {...shared}
            affiliate={affiliate}
            all={all}
            onRemove={(stopEarning) =>
                void act(
                    affiliate.id,
                    () => growthApi.removeAffiliate(affiliate.id, { stopEarning }),
                    ({ removed }) =>
                        toast.add(
                            removed === 'ended' && !affiliate.used
                                ? {
                                      // Polar knew of a use that nothing here did, or didn't answer.
                                      type: 'warning',
                                      title: `${affiliate.name} is removed, not deleted: their code may have been used.`,
                                      timeout: 8_000,
                                      actionProps: {
                                          children: 'Open',
                                          onClick: () => openPage(affiliate.id),
                                      },
                                  }
                                : {
                                      type: 'success',
                                      title: `${affiliate.name} ${removed === 'deleted' ? 'deleted' : 'removed'}`,
                                  },
                        ),
                )
            }
        />
    );
}

type Shown = { open: boolean; onOpenChange: (open: boolean) => void };

/* A question before something that can't be taken back. */
function Question({
    open,
    onOpenChange,
    title,
    words,
    keep,
    action,
    onAction,
    children,
}: Shown & {
    title: string;
    words: string;
    keep: string;
    action: string;
    onAction: () => void;
    children?: React.ReactNode;
}) {
    return (
        <AlertDialog open={open} onOpenChange={onOpenChange}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>{title}</AlertDialogTitle>
                    <AlertDialogDescription>{words}</AlertDialogDescription>
                </AlertDialogHeader>
                {children}
                <AlertDialogFooter>
                    <AlertDialogCancel>{keep}</AlertDialogCancel>
                    <AlertDialogAction
                        variant="destructive"
                        onClick={() => {
                            onOpenChange(false);
                            onAction();
                        }}
                    >
                        {action}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}

function RemoveQuestion({
    affiliate,
    all,
    onRemove,
    ...shared
}: Shown & {
    affiliate: AffiliateView;
    all: AffiliateView[];
    onRemove: (stopEarning: boolean) => void;
}) {
    const id = useId();
    const [stop, setStop] = useState(false);
    const { name, used, stats } = affiliate;
    const above = chainAbove(affiliate, all)[0];
    const below = all.filter((one) => one.parentId === affiliate.id && !one.endedAt);
    const where = above ? `under ${above.name}` : 'directly under HushOS';
    const still = owed(stats.earnings);
    const words = used
        ? [
              'Their page and code stop for good.',
              below.length === 1 && `${below[0]!.name} comes ${where}.`,
              below.length > 1 && `${below.length} below come ${where}.`,
              still !== NOTHING && `${name} is still owed ${still}.`,
          ]
        : [`${name} is deleted, and their code is free again.`];
    return (
        <Question
            {...shared}
            title={`Remove ${name}?`}
            words={words.filter(Boolean).join(' ')}
            keep="Keep them"
            action="Remove"
            onAction={() => onRemove(stop)}
        >
            {used && (
                <label
                    htmlFor={id}
                    className="flex min-h-9 items-center gap-2.5 text-left text-sm pointer-coarse:min-h-11"
                >
                    <Checkbox
                        id={id}
                        checked={stop}
                        onCheckedChange={(value) => setStop(value === true)}
                    />
                    They broke the terms: stop their commission on customers they brought
                </label>
            )}
        </Question>
    );
}

/*
 * Asks before a payout is marked, about the affiliate and amounts it was opened with, and hands on
 * exactly those. With what tells whom to pay: the account, and the operator's own notes.
 */
function PaidQuestion({
    affiliate,
    asOf,
    open,
    onOpenChange,
    onPaid,
}: Shown & {
    affiliate: AffiliateView;
    asOf: string;
    onPaid: (shown: ShownReady, done: string) => void;
}) {
    const ready = readyLine(affiliate.stats.earnings);
    const facts = [
        { label: 'Account', value: affiliate.accountEmail ?? affiliate.pendingEmail },
        { label: 'Notes', value: affiliate.notes },
    ].filter(({ value }) => value);
    return (
        <AlertDialog open={open} onOpenChange={onOpenChange}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>
                        Mark {ready} as paid to {affiliate.name}?
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                        Send the money first. This can’t be undone.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                {facts.length > 0 && (
                    <dl className="flex max-h-60 flex-col gap-3 overflow-y-auto text-left text-sm whitespace-normal">
                        {facts.map(({ label, value }) => (
                            <div key={label}>
                                <dt className="font-semibold">{label}</dt>
                                <dd className="break-words whitespace-pre-line">{value}</dd>
                            </div>
                        ))}
                    </dl>
                )}
                <AlertDialogFooter>
                    <AlertDialogCancel>Not yet</AlertDialogCancel>
                    <AlertDialogAction
                        onClick={() => {
                            onOpenChange(false);
                            onPaid(
                                {
                                    asOf,
                                    ready: readyAmounts(affiliate.stats.earnings),
                                    digest: affiliate.readyDigest ?? '',
                                },
                                `${ready} marked as paid to ${affiliate.name}`,
                            );
                        }}
                    >
                        Mark as paid
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}

const TOP = 'top';

/* Every place there is, as the tree has them; one that can't be says why. */
function MoveDialog({
    affiliate,
    all,
    open,
    onOpenChange,
    onMoved,
}: Shown & {
    affiliate: AffiliateView;
    all: AffiliateView[];
    onMoved: () => Promise<unknown>;
}) {
    const id = useId();
    const [chosen, setChosen] = useState<string | null>(null);
    const [moving, setMoving] = useState(false);
    const [error, setError] = useState('');
    const places = placesFor(affiliate, all);
    const place = places.find(({ above }) => (above?.affiliate.id ?? TOP) === chosen);
    const target = place?.above?.affiliate ?? null;
    async function move() {
        if (!place) return;
        setMoving(true);
        setError('');
        try {
            await growthApi.moveAffiliate(affiliate.id, target?.id ?? null);
            toast.add({
                type: 'success',
                title: target
                    ? `${affiliate.name} is below ${target.name}`
                    : `${affiliate.name} is directly under HushOS`,
            });
            await onMoved();
            onOpenChange(false);
        } catch (cause) {
            setError(
                noAnswer(cause)
                    ? 'No answer. They may be moved: close this and check the list.'
                    : failure(cause),
            );
            await onMoved();
        } finally {
            setMoving(false);
        }
    }
    return (
        <Dialog open={open} onOpenChange={(next) => !moving && onOpenChange(next)}>
            <DialogContent className="sm:max-w-[480px]">
                <DialogHeader>
                    <DialogTitle>Move {affiliate.name}</DialogTitle>
                </DialogHeader>
                <RadioGroup
                    aria-label="Place"
                    value={chosen}
                    onValueChange={(value) => setChosen(value as string)}
                    className="-mx-2 flex max-h-[45vh] flex-col items-stretch gap-0 overflow-y-auto"
                >
                    {places.map(({ above, refused: why }) => {
                        const value = above?.affiliate.id ?? TOP;
                        const over = above?.depth ? chainAbove(above.affiliate, all)[0] : undefined;
                        return (
                            <label
                                key={value}
                                htmlFor={`${id}-${value}`}
                                style={{ '--depth': above?.depth ?? 0 } as React.CSSProperties}
                                className={cn(
                                    'relative flex min-h-11 items-center gap-3 rounded-md py-1.5 pr-2 [--base:8px] [--mark:9px] [--mid:50%] [--step:26px]',
                                    'ps-[calc(var(--base)+var(--depth)*var(--step))]',
                                    why ? 'cursor-default' : 'cursor-pointer hover:bg-hover',
                                )}
                            >
                                {above && <TreeLines row={above} marked />}
                                <RadioGroupItem
                                    id={`${id}-${value}`}
                                    value={value}
                                    disabled={why !== null || moving}
                                    className="data-disabled:cursor-default data-disabled:opacity-50"
                                />
                                <span className="flex min-w-0 flex-col">
                                    <span
                                        className={cn(
                                            'truncate text-sm font-semibold',
                                            why && 'text-muted-foreground',
                                        )}
                                    >
                                        {above?.affiliate.name ?? 'Directly under HushOS'}
                                    </span>
                                    {over && <span className="sr-only">below {over.name}</span>}
                                    {why && (
                                        <span className="text-[13px] text-muted-foreground">
                                            {why}
                                        </span>
                                    )}
                                </span>
                            </label>
                        );
                    })}
                </RadioGroup>
                {place && (
                    <p className="text-sm" aria-live="polite">
                        {moveWords(affiliate, target, all)}
                    </p>
                )}
                {error && (
                    <p role="alert" className="text-[13px] text-destructive">
                        {error}
                    </p>
                )}
                <DialogFooter>
                    <Button variant="outline" disabled={moving} onClick={() => onOpenChange(false)}>
                        Cancel
                    </Button>
                    <Button disabled={!place || moving} onClick={() => void move()}>
                        {moving ? 'Moving' : 'Move'}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
