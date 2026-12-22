import type { AffiliateView, ReferralSummary } from '@hushos/billing/api';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { RotateCcwIcon } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Setting, SettingsGroup, SettingsPage } from '@/components/account/settings';
import { CopyRowButton, DoneSwap } from '@/components/shared/copy-button';
import { Spinner, TextSwap } from '@/components/shared/motion';
import { PageHeader } from '@/components/shared/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/hooks/use-mobile';
import { describeCommission, describeDiscount, referralsQueryOptions } from '@/lib/billing/growth';
import {
    readInvitesSeen,
    rewardProgress,
    rewardStanding,
    seatsOf,
    seeInvites,
    type InviteFigures,
} from '@/lib/billing/invite';
import { storageQueryOptions, useBillingEnabled } from '@/lib/billing/queries';
import { formatMoney, formatSpace } from '@/lib/platform/format';

export const Route = createFileRoute('/_authenticated/app/_drive/referrals')({
    head: () => ({ meta: [{ title: 'Invite friends · HushOS' }] }),
    component: Referrals,
});

/*
 * A person's invite link and what it has earned, in Settings' rows. Rewards are storage, granted
 * to both sides when someone joins through the link, up to a cap. Nothing about the people who
 * joined is shown beyond how many: who they are is their business.
 */
function Referrals() {
    const { user } = Route.useRouteContext();
    const summary = useQuery(referralsQueryOptions);
    if (summary.isPending)
        return (
            <div className="flex flex-1 items-center justify-center text-muted-foreground">
                <Spinner />
            </div>
        );
    if (!summary.data)
        return (
            <div className="flex flex-col">
                <PageHeader title="Invite friends" />
                <div className="flex flex-col items-start gap-3 px-5 sm:px-8">
                    <p role="alert" className="text-[15px]">
                        Your invite didn’t load.
                    </p>
                    <Button variant="outline" onClick={() => void summary.refetch()}>
                        <RotateCcwIcon />
                        Try again
                    </Button>
                </div>
            </div>
        );
    return (
        <Invite
            key={user.id}
            userId={user.id}
            data={summary.data}
            at={summary.dataUpdatedAt}
            stale={
                summary.isError && (
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                        <output className="text-sm text-muted-foreground">
                            This page couldn’t be updated.
                        </output>
                        <Button
                            variant="outline"
                            disabled={summary.isFetching}
                            onClick={() => void summary.refetch()}
                        >
                            <RotateCcwIcon />
                            Try again
                        </Button>
                    </div>
                )
            }
        />
    );
}

/*
 * The figures on screen. The first paint has the ones this browser showed last time, and the
 * page's own follow in the next frame, so what came in since arrives in place, once. A tab in the
 * background paints no frame, so there it waits until it is looked at. With nothing to compare
 * with, or nothing new, nothing moves.
 */
function useFigures(userId: string, data: ReferralSummary, at: number) {
    const now = useMemo<InviteFigures>(
        () => ({
            joined: data.joined,
            signupCount: data.signup.count,
            signupBytes: data.signup.bytes,
            paidCount: data.paid.count,
            paidBytes: data.paid.bytes,
            at,
        }),
        [data, at],
    );
    const [shown, setShown] = useState(() => readInvitesSeen(userId) ?? now);
    useEffect(() => {
        const frame = requestAnimationFrame(() => setShown(seeInvites(userId, now)));
        return () => cancelAnimationFrame(frame);
    }, [userId, now]);
    return shown;
}

function Invite({
    userId,
    data,
    at,
    stale,
}: {
    userId: string;
    data: ReferralSummary;
    /* When the server gave `data`. */
    at: number;
    /* Said above everything when a later answer didn't come. */
    stale: ReactNode;
}) {
    const phone = useIsMobile();
    const sells = useBillingEnabled();
    const { data: storage } = useQuery(storageQueryOptions);
    const figures = useFigures(userId, data, at);

    const signup = rewardStanding({ ...data.signup, bytes: figures.signupBytes });
    const paid = rewardStanding({ ...data.paid, bytes: figures.paidBytes });
    // A reward that is off, or a server that sells no plans, still shows what was earned before.
    const plansPay = sells && paid.given && paid.most > 0n;
    const showSignup = signup.given || signup.earned > 0n;
    const showPaid = plansPay || paid.earned > 0n;
    const bonus = formatSpace(data.signup.bonusBytes);

    const seats = seatsOf(signup, figures.signupCount);

    const joined = !showSignup && (
        <Fact label="Friends who joined" earned="signup">
            {figures.joined > 0 ? figures.joined : 'None yet'}
        </Fact>
    );
    const see = (
        <Fact label="What you see">How many joined, never who they are or their files</Fact>
    );
    const share = {
        title: 'Join me on HushOS',
        url: data.url,
        ...(signup.given && {
            text: `${signup.full ? 'You' : 'We both'} get ${bonus} more space when you join.`,
        }),
    };

    return (
        <SettingsPage className="flex-1 pb-10">
            <PageHeader title="Invite friends" />
            <div className="flex flex-col gap-8 px-5 [--setting-label:100%] sm:px-8 md:[--setting-label:12.5rem]">
                {stale}
                <div className="flex flex-col gap-4">
                    <SettingsGroup outlined>
                        <Setting
                            label="Your link"
                            data={{ 'data-invite': 'link' }}
                            action={
                                phone ? (
                                    <CopyRowButton value={data.url} label="link" />
                                ) : (
                                    <>
                                        <ShareButton share={share} text="Share" />
                                        <CopyRowButton
                                            value={data.url}
                                            label="link"
                                            text="Copy link"
                                            variant="default"
                                        />
                                    </>
                                )
                            }
                        >
                            <Mono>{data.url}</Mono>
                        </Setting>
                        <Setting
                            label="Your code"
                            data={{ 'data-invite': 'code' }}
                            action={<CopyRowButton value={data.code} label="invite code" />}
                        >
                            <Mono>{data.code}</Mono>
                        </Setting>
                    </SettingsGroup>
                    {phone && (
                        <ShareButton
                            share={share}
                            text="Share your link"
                            variant="default"
                            size="lg"
                            className="w-full"
                            otherwise={
                                <CopyRowButton
                                    value={data.url}
                                    label="link"
                                    text="Copy link"
                                    variant="default"
                                    size="lg"
                                    className="w-full"
                                />
                            }
                        />
                    )}
                </div>

                {showSignup || showPaid ? (
                    <SettingsGroup title="Space you earn" outlined>
                        {joined}
                        {showSignup && (
                            <Fact
                                label="When a friend joins"
                                earned="signup"
                                seats={seats}
                                progress={
                                    signup.given
                                        ? rewardProgress(figures.joined, 'joined', signup)
                                        : `${figures.joined} joined`
                                }
                            >
                                <TextSwap className="max-w-full">
                                    {!signup.given
                                        ? `You earned ${formatSpace(String(signup.earned))}`
                                        : signup.full
                                          ? `${bonus} for your friend`
                                          : `${bonus} for each of you`}
                                </TextSwap>
                            </Fact>
                        )}
                        {showPaid && (
                            <Fact
                                label="When they take a plan"
                                earned="paid"
                                progress={
                                    plansPay
                                        ? rewardProgress(figures.paidCount, 'took a plan', paid)
                                        : `${figures.paidCount} took a plan`
                                }
                            >
                                {!plansPay
                                    ? `You earned ${formatSpace(String(paid.earned))}`
                                    : paid.full
                                      ? 'You have the most you can earn'
                                      : `${formatSpace(data.paid.bonusBytes)} for you`}
                            </Fact>
                        )}
                        {storage?.pool && (
                            <Fact label="On your family plan">Kept in case you leave it</Fact>
                        )}
                        <Fact label="How long it lasts">As long as you have your account</Fact>
                        {see}
                    </SettingsGroup>
                ) : (
                    <SettingsGroup outlined>
                        {joined}
                        {see}
                    </SettingsGroup>
                )}

                <CreatorCodes affiliates={data.affiliates} />
            </div>
        </SettingsPage>
    );
}

/*
 * A row that only says something, and what has come of it so far. At a phone's width every label
 * has a line of its own, however wide the phone (`--setting-label`), and the progress goes beneath
 * the words; on a computer it is at the right edge, with the other rows' buttons.
 */
function Fact({
    label,
    earned,
    seats,
    progress,
    children,
}: {
    label: string;
    earned?: 'signup' | 'paid';
    seats?: { taken: number; total: number } | null;
    progress?: string;
    children: ReactNode;
}) {
    const phone = useIsMobile();
    const line = (progress || seats) && (
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted-foreground tabular-nums">
            {seats && <Seats {...seats} />}
            {progress && <TextSwap>{progress}</TextSwap>}
        </span>
    );
    return (
        <Setting label={label} data={earned && { 'data-earned': earned }} action={!phone && line}>
            <div className="flex flex-col gap-2">
                <div className="max-md:min-h-9 max-md:content-center max-md:pointer-coarse:min-h-11">
                    {children}
                </div>
                {phone && line}
            </div>
        </Setting>
    );
}

/*
 * A link or a code: one click selects the whole of it, for a browser that refuses to copy. A
 * link's https:// takes no room but is there to be selected, since a pasted address without it
 * may not open (one with a port never does).
 */
function Mono({ children }: { children: string }) {
    const secure = children.startsWith('https://');
    return (
        <span className="font-mono text-sm wrap-anywhere select-all">
            {secure && <span className="text-[0px]">https://</span>}
            {secure ? children.slice('https://'.length) : children}
        </span>
    );
}

/* The device's own share sheet, where it has one; `otherwise` where it doesn't. */
function ShareButton({
    share,
    text,
    otherwise = null,
    variant = 'outline',
    ...props
}: {
    share: ShareData;
    text: string;
    otherwise?: ReactNode;
} & Pick<React.ComponentProps<typeof Button>, 'variant' | 'size' | 'className'>) {
    const [canShare] = useState(() => typeof navigator !== 'undefined' && 'share' in navigator);
    const [shared, setShared] = useState(false);
    useEffect(() => {
        if (!shared) return;
        const timer = window.setTimeout(() => setShared(false), 1_600);
        return () => window.clearTimeout(timer);
    }, [shared]);
    if (!canShare) return otherwise;
    return (
        <Button
            type="button"
            variant={variant}
            aria-label={shared ? 'Shared' : text}
            {...props}
            onClick={() =>
                void navigator.share(share).then(
                    () => setShared(true),
                    // Closed without sending it: nothing to say.
                    () => {},
                )
            }
        >
            <DoneSwap done={shared}>{text}</DoneSwap>
        </Button>
    );
}

const SEAT_TONES = [
    'bg-avatar1 text-on-avatar1',
    'bg-avatar2 text-on-avatar2',
    'bg-avatar3 text-on-avatar3',
    'bg-avatar4 text-on-avatar4',
];

/*
 * A seat for each friend whose space still counts, and one kept for each to come. A taken one has
 * somebody in it and never says who. One taken while the page is open has them come up into it.
 */
function Seats({ taken, total }: { taken: number; total: number }) {
    const [before] = useState(taken);
    return (
        <span className="flex flex-wrap gap-1">
            <span className="sr-only">{`${taken} of ${total} seats taken`}</span>
            {Array.from({ length: total }, (_, seat) =>
                seat < taken ? (
                    <span
                        key={seat}
                        data-seat={seat < before ? 'taken' : 'new'}
                        style={{ '--i': seat - before } as React.CSSProperties}
                        className={`size-7 overflow-hidden rounded-full ${SEAT_TONES[seat % SEAT_TONES.length]}`}
                    >
                        <svg viewBox="0 0 24 24" fill="currentColor" className="size-full">
                            <circle cx="12" cy="9.3" r="4" />
                            <path d="M4 24c0-5 3.6-8.2 8-8.2s8 3.2 8 8.2z" />
                        </svg>
                    </span>
                ) : (
                    <span
                        key={seat}
                        data-seat="open"
                        className="size-7 rounded-full border-[1.5px] border-dashed border-input"
                    />
                ),
            )}
        </span>
    );
}

/* The creator codes the account runs, if any: one card each, under its own name when there are several. */
function CreatorCodes({ affiliates }: { affiliates: AffiliateView[] }) {
    if (affiliates.length === 0) return null;
    const [only] = affiliates;
    if (only && affiliates.length === 1)
        return (
            <SettingsGroup title="Your creator code" status={<CodeState of={only} />} outlined>
                <CreatorRows affiliate={only} />
            </SettingsGroup>
        );
    return (
        <section aria-labelledby="creator-title" className="flex flex-col gap-5">
            <h2 id="creator-title" className="text-lg font-bold tracking-[-0.01em]">
                Your creator codes
            </h2>
            {affiliates.map((affiliate) => (
                <section
                    key={affiliate.id}
                    aria-labelledby={`creator-${affiliate.id}`}
                    className="flex flex-col gap-2"
                >
                    <div className="flex items-center gap-2.5">
                        <h3
                            id={`creator-${affiliate.id}`}
                            className="min-w-0 text-base font-bold wrap-anywhere"
                        >
                            {affiliate.name}
                        </h3>
                        <CodeState of={affiliate} />
                    </div>
                    <SettingsGroup outlined>
                        <CreatorRows affiliate={affiliate} />
                    </SettingsGroup>
                </section>
            ))}
        </section>
    );
}

const CodeState = ({ of }: { of: AffiliateView }) => (
    <Badge variant="secondary">{of.active ? 'Active' : 'Paused'}</Badge>
);

/*
 * One creator code: its page and code to copy, what it gives and earns, and its numbers. Earnings
 * stay per code: each is owed and paid out on its own, often in different currencies.
 */
function CreatorRows({ affiliate }: { affiliate: AffiliateView }) {
    const { stats } = affiliate;
    const owed = money(stats.earnings, 'unpaid');
    return (
        <>
            <Setting
                label="Your page"
                action={<CopyRowButton value={affiliate.url} label="your page’s address" />}
            >
                <Mono>{affiliate.url}</Mono>
            </Setting>
            <Setting
                label="Code"
                action={<CopyRowButton value={affiliate.code} label="creator code" />}
            >
                <Mono>{affiliate.code}</Mono>
            </Setting>
            {/* Without a discount at Polar, checkout takes nothing off: their page names none either. */}
            {affiliate.providerDiscountId && (
                <Fact label="They get">{describeDiscount(affiliate, 'their')}</Fact>
            )}
            <Fact label="You earn">
                {describeCommission(affiliate.commissionBps)} of what they pay
            </Fact>
            <Fact label="Sign-ups">{stats.signups}</Fact>
            <Fact label="Paid orders">{stats.orders}</Fact>
            <Fact label="Owed to you">
                {owed === NOTHING
                    ? 'Nothing yet. HushOS pays it out.'
                    : `${owed}, paid out by HushOS`}
            </Fact>
            <Fact label="Paid out">{money(stats.earnings, 'paid')}</Fact>
        </>
    );
}

const NOTHING = '–';
/* Totals per currency on one line: "$12.00 · ₹900.00", or a dash when nothing. */
export function money(
    earnings: Record<string, { unpaid: number; paid: number }>,
    side: 'unpaid' | 'paid',
) {
    const parts = Object.entries(earnings)
        .filter(([, totals]) => totals[side] > 0)
        .map(([currency, totals]) => formatMoney(totals[side], currency));
    return parts.length ? parts.join(' · ') : NOTHING;
}
