import type { AddLinkView } from '@hushos/drive/api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
    CheckIcon,
    CopyIcon,
    EllipsisIcon,
    Link2Icon,
    Link2OffIcon,
    RefreshCwIcon,
} from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { refreshLinks } from '@/components/drive/sharing/add-link';
import { TurnOffAddLink, useTurnOffAddLink } from '@/components/drive/sharing/add-link-off';
import { capital, takesNothing, tellApart } from '@/components/drive/sharing/add-link-words';
import { useKeepLink } from '@/components/drive/sharing/keep-link';
import { Segments } from '@/components/drive/sharing/link-row';
import {
    askedFor,
    missingIn,
    NewAddressFields,
    NewAddressForm,
    typedFor,
} from '@/components/drive/sharing/new-address';
import { Button } from '@/components/ui/button';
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
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/components/ui/toast';
import { driveError, formatDay, onSpacesChanged, refusedIn } from '@/lib/drive/drive';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import {
    familyLinksQueryOptions,
    foldersOf,
    keepLink,
    linkNow,
    type Chosen,
    type FamilyLink,
    type LinkChoice,
    type NewAddress,
    type settleChosen,
} from '@/lib/families/family-links';
import { copySecret } from '@/lib/platform/clipboard';
import { cue } from '@/lib/platform/sounds';

/*
 * What a family's managers decide about links for adding files whose maker has gone
 * (docs/editable-links-design.md 19): before somebody is removed, and on the family page while any waits. The
 * same for one folder is in its share sheet. Nothing is asked for where the server has no such links.
 */

/* The links of every folder of the family that is open here; undefined while they aren't asked for. */
function useFamilyLinks(
    userId: string,
    groupId: string,
    { asks, often = false }: { asks: boolean; often?: boolean },
) {
    const { data: offered } = useQuery({
        ...capabilitiesQueryOptions,
        select: ({ addLinks }) => addLinks === true,
    });
    const list = () => foldersOf(groupId).join();
    const open = useSyncExternalStore(onSpacesChanged, list, list);
    const enabled = asks && offered === true;
    const links = useQuery({
        ...familyLinksQueryOptions(userId, groupId, open ? open.split(',') : []),
        enabled,
        placeholderData: (before) => before,
        refetchOnMount: 'always',
        // Somebody may leave, or another manager choose, while the page is open.
        refetchInterval: often ? 60_000 : false,
    });
    return { offered: enabled, links: enabled ? links.data : undefined, asking: links.isFetching };
}

/* "From school", or its folder's name where it has no title here. */
const nameOf = ({ title, folder }: FamilyLink) => title || folder || 'Link';
/*
 * "School trip · ends 22 Jan · password", with whose it is where the list has several people's (`names`), and
 * when it was made where another there reads the same.
 */
function factsOf(entry: FamilyLink, among: readonly FamilyLink[], names?: Record<string, string>) {
    const { link, title, folder } = entry;
    // By the name that is read, which two people may share and somebody whose account is gone has not.
    const as = (one: FamilyLink) => {
        const madeById = names ? (names[one.link.madeById] ?? '') : one.link.madeById;
        return { title: one.title, link: { ...one.link, madeById } };
    };
    const there = among.filter((other) => other.folder === folder).map(as);
    const { made, number } = tellApart(as(entry), there);
    const makers = new Set(among.map((one) => as(one).link.madeById));
    const by = names && makers.size > 1 && names[link.madeById];
    return capital(
        [
            number && `link ${number}`,
            title && folder,
            by && `by ${by}`,
            made && `made ${made}`,
            `ends ${formatDay(link.expiresAt)}`,
            link.hasPassword && 'password',
        ]
            .filter(Boolean)
            .join(' · '),
    );
}
const count = (links: number) => (links === 1 ? '1 link' : `${links} links`);

function CopyAddress({ address }: { address: string }) {
    const [copied, setCopied] = useState(false);
    async function copy() {
        try {
            await copySecret(address);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
            cue('success', { volume: 0.4 });
            toast.add({ type: 'success', title: 'Link copied' });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t copy the link',
                description: driveError(cause),
            });
        }
    }
    return (
        <Button
            variant="outline"
            size="sm"
            data-url={address}
            title={copied ? 'Copied' : 'Copy link'}
            onClick={() => void copy()}
        >
            {copied ? <CheckIcon /> : <CopyIcon />}
            <span className="max-sm:sr-only">{copied ? 'Copied' : 'Copy link'}</span>
        </Button>
    );
}
function LinkLine({
    entry,
    among,
    names,
    children,
}: {
    entry: FamilyLink;
    among: readonly FamilyLink[];
    names?: Record<string, string>;
    children: React.ReactNode;
}) {
    return (
        <li data-link={entry.link.id} className="flex items-center gap-3 px-3 py-2.5">
            <Link2Icon
                className="size-[18px] shrink-0 text-primary"
                strokeWidth={2.2}
                aria-hidden="true"
            />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-semibold wrap-anywhere">{nameOf(entry)}</span>
                <span className="text-[13px] text-muted-foreground">
                    {factsOf(entry, among, names)}
                </span>
            </span>
            {children}
        </li>
    );
}
const ROWS = 'flex flex-col divide-y divide-rule rounded-xl border border-rule';

/* ------------------------------------------------------------------------- */
/* The family page                                                            */
/* ------------------------------------------------------------------------- */

/* "Maya left.", "Maya and Sam left.", "3 people left." Somebody whose account is gone has no name. */
export function leftWords(madeBy: readonly string[], names: Record<string, string>) {
    const known = [...new Set(madeBy)].filter((id) => names[id]);
    const unnamed = madeBy.some((id) => !names[id]);
    const [first, second] = known.map((id) => names[id]!);
    if (!first) return 'Someone left.';
    if (known.length === 1) return unnamed ? `${first} and someone else left.` : `${first} left.`;
    if (unnamed) return 'Several people left.';
    return known.length === 2 ? `${first} and ${second} left.` : `${known.length} people left.`;
}

type Reviewed = { kind: 'waiting' | 'going-on'; links: FamilyLink[] };

/* What waits for whoever manages the family, a line each, and the sheet where it is settled. */
export function FamilyLinkLines({
    userId,
    groupId,
    manager,
    names,
}: {
    userId: string;
    groupId: string;
    manager: boolean;
    /* First names by user id, of those who have left too. */
    names: Record<string, string>;
}) {
    const { links = [] } = useFamilyLinks(userId, groupId, { asks: manager, often: true });
    const [reviewing, setReviewing] = useState<Reviewed | null>(null);
    const waiting = links.filter(({ link }) => takesNothing(link));
    const goingOn = links.filter(({ link }) => link.choice?.after === 'left');
    const left = leftWords(
        goingOn.map(({ link }) => link.madeById),
        names,
    );
    const lines: (Reviewed & { words: string })[] = [
        {
            kind: 'waiting',
            links: waiting,
            words: `${count(waiting.length)} ${waiting.length === 1 ? 'is' : 'are'} waiting for you`,
        },
        {
            kind: 'going-on',
            links: goingOn,
            words: `${left} ${count(goingOn.length)} for adding files ${goingOn.length === 1 ? 'goes' : 'go'} on.`,
        },
    ];
    return (
        <>
            {lines.map(
                ({ words, ...line }) =>
                    line.links.length > 0 && (
                        <div
                            key={line.kind}
                            data-family-links={line.kind}
                            className="flex items-center justify-between gap-3"
                        >
                            <p className="text-[15px]">{words}</p>
                            <Button variant="outline" size="sm" onClick={() => setReviewing(line)}>
                                Review
                            </Button>
                        </div>
                    ),
            )}
            {reviewing && (
                <ReviewLinks {...reviewing} names={names} onClose={() => setReviewing(null)} />
            )}
        </>
    );
}

/*
 * The links as they were when it was opened: each goes as it is settled. Done on those that go on keeps what is
 * left of them, for every manager; closed any other way, they are asked about again.
 */
function ReviewLinks({
    kind,
    links,
    names,
    onClose,
}: Reviewed & { names: Record<string, string>; onClose: () => void }) {
    const queryClient = useQueryClient();
    const [rows, setRows] = useState<(FamilyLink & { address?: string })[]>(links);
    const [over, setOver] = useState<{ step: 'address' | 'off'; entry: FamilyLink } | null>(null);
    const [finishing, setFinishing] = useState(false);
    const [error, setError] = useState('');
    const settled = (id: string) => setRows((now) => now.filter(({ link }) => link.id !== id));
    // One that another manager has settled, or that asks for something else by now, isn't in this sheet.
    const became = (id: string, link: AddLinkView | null) =>
        link?.choice && takesNothing(link) === (kind === 'waiting')
            ? setRows((now) => now.map((row) => (row.link.id === id ? { ...row, link } : row)))
            : settled(id);

    // Nothing left to look at.
    useEffect(() => {
        if (!rows.length) onClose();
    }, [rows.length, onClose]);

    async function done() {
        const open = kind === 'going-on' ? rows.filter(({ address }) => !address) : [];
        if (!open.length) return onClose();
        setError('');
        setFinishing(true);
        // By the choice each was shown with: one that is another by now is asked about again.
        const answers = await Promise.allSettled(
            open.map(({ workspaceId, link }) => keepLink(workspaceId, link)),
        );
        void refreshLinks(queryClient, ...open.map(({ link }) => ({ id: link.nodeId })));
        setFinishing(false);
        const failed = answers.find((answer) => answer.status === 'rejected');
        if (!failed) return onClose();
        cue('error');
        setError(driveError(failed.reason));
        setRows((now) =>
            now.filter(({ link }) =>
                open.every(
                    (at, index) => at.link.id !== link.id || answers[index]!.status === 'rejected',
                ),
            ),
        );
    }

    return (
        <Dialog open onOpenChange={(open) => !open && (over ? setOver(null) : onClose())}>
            <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-[560px]">
                {over?.step === 'address' ? (
                    <NewAddressForm
                        workspaceId={over.entry.workspaceId}
                        entry={over.entry}
                        onCancel={() => setOver(null)}
                        onMade={(_, address) =>
                            setRows((now) =>
                                now.map((row) =>
                                    row.link.id === over.entry.link.id ? { ...row, address } : row,
                                ),
                            )
                        }
                    />
                ) : over ? (
                    <TurnOff
                        entry={over.entry}
                        onCancel={() => setOver(null)}
                        onOff={(off) => {
                            const { workspaceId, link } = over.entry;
                            setOver(null);
                            // Not turned off: another manager may have settled it meanwhile.
                            void off.then(async (is) => {
                                if (is) return settled(link.id);
                                const now = await linkNow(workspaceId, link).catch(
                                    () => over.entry,
                                );
                                became(link.id, now && now.link);
                            });
                        }}
                    />
                ) : (
                    <>
                        <DialogHeader>
                            <DialogTitle>
                                {kind === 'waiting' ? 'Links waiting for you' : 'Links that go on'}
                            </DialogTitle>
                        </DialogHeader>
                        <ul className={ROWS}>
                            {rows.map((entry) =>
                                entry.address ? (
                                    <LinkLine
                                        key={entry.link.id}
                                        entry={entry}
                                        among={links}
                                        names={names}
                                    >
                                        <CopyAddress address={entry.address} />
                                    </LinkLine>
                                ) : (
                                    <GoneLink
                                        key={entry.link.id}
                                        entry={entry}
                                        among={links}
                                        names={names}
                                        onKept={(link) => became(entry.link.id, link)}
                                        onNewAddress={() => setOver({ step: 'address', entry })}
                                        onTurnOff={() => setOver({ step: 'off', entry })}
                                    />
                                ),
                            )}
                        </ul>
                        {error && (
                            <p role="alert" className="text-[13px] text-destructive">
                                {error}
                            </p>
                        )}
                        <DialogFooter>
                            <Button
                                variant={kind === 'going-on' ? 'default' : 'outline'}
                                disabled={finishing}
                                onClick={() => void done()}
                            >
                                Done
                            </Button>
                        </DialogFooter>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}
function TurnOff({
    entry: { link, workspaceId },
    onCancel,
    onOff,
}: {
    entry: FamilyLink;
    onCancel: () => void;
    onOff: (off: Promise<boolean>) => void;
}) {
    const node = { id: link.nodeId, workspaceId };
    const turnOff = useTurnOffAddLink(node);
    return (
        <TurnOffAddLink
            node={node}
            shown={link}
            onCancel={onCancel}
            onOff={(undo) => onOff(turnOff(link, undo))}
        />
    );
}
/* Keep is the one button; one nobody can open any more has New address there. The rest is in its menu. */
function GoneLink({
    entry,
    among,
    names,
    onKept,
    onNewAddress,
    onTurnOff,
}: {
    entry: FamilyLink;
    /* All the sheet was opened with: what tells two apart stays as one of them goes. */
    among: readonly FamilyLink[];
    names: Record<string, string>;
    onKept: (link: AddLinkView | null) => void;
    onNewAddress: () => void;
    onTurnOff: () => void;
}) {
    const { link, workspaceId, trashed } = entry;
    const { keep, working } = useKeepLink(workspaceId);
    const refusal = () => refusedIn(workspaceId);
    const refused = useSyncExternalStore(onSpacesChanged, refusal, refusal) !== null;
    const renews = !refused && !trashed;
    const keeps = !refused && link.choice?.after !== 'lost';
    return (
        <LinkLine entry={entry} among={among} names={names}>
            {(keeps || renews) && (
                <Button
                    variant="outline"
                    size="sm"
                    disabled={working}
                    onClick={keeps ? () => void keep(link).then(onKept) : onNewAddress}
                >
                    {keeps ? 'Keep' : 'New address'}
                </Button>
            )}
            <DropdownMenu>
                <DropdownMenuTrigger
                    render={
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label="More for this link"
                            title="More for this link"
                            disabled={working}
                        />
                    }
                >
                    <EllipsisIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-auto min-w-52">
                    {keeps && renews && (
                        <>
                            <DropdownMenuItem onClick={onNewAddress}>
                                <RefreshCwIcon aria-hidden="true" />
                                New address
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                        </>
                    )}
                    <DropdownMenuItem variant="destructive" onClick={onTurnOff}>
                        <Link2OffIcon aria-hidden="true" />
                        Turn off link
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </LinkLine>
    );
}

/* ------------------------------------------------------------------------- */
/* Before somebody is removed                                                 */
/* ------------------------------------------------------------------------- */

const LIST_WAIT_MS = 5_000;
/* `entry`: the link as it was when it was chosen, which another device may change before the removal. */
type Picked = Record<string, { choice: LinkChoice; entry: FamilyLink; typed?: NewAddress }>;

/*
 * The links of somebody about to be removed, and what the manager chose for each so far, kept for a second try.
 * `waits`: the list is on its way, which holds a removal up for a few seconds and never longer.
 */
export function useLinkChoices(userId: string, groupId: string, member: string, asks: boolean) {
    const { offered, links, asking } = useFamilyLinks(userId, groupId, { asks });
    const [picked, setPicked] = useState<Picked>({});
    const [late, setLate] = useState(false);
    useEffect(() => {
        if (!offered) return;
        const timer = setTimeout(() => setLate(true), LIST_WAIT_MS);
        return () => clearTimeout(timer);
    }, [offered]);
    const theirs = (links ?? []).filter(({ link }) => link.madeById === member);
    const chosen = theirs.flatMap((entry): Chosen[] => {
        const pick = picked[entry.link.id];
        if (!pick || !choicesFor(entry).includes(pick.choice)) return [];
        const address = askedFor(pick.entry, pick.typed ?? typedFor(pick.entry));
        return [{ entry: pick.entry, choice: pick.choice, address }];
    });
    /* What one of them lacks; null where all may go. */
    const missing =
        chosen
            .filter(({ choice }) => choice === 'address')
            .map(({ entry, address }) => missingIn(entry, address))
            .find(Boolean) ?? null;
    return {
        theirs,
        chosen,
        missing,
        picked,
        setPicked,
        waits: offered && asking && !links && !late,
    };
}
const choicesFor = ({ link, trashed }: FamilyLink): LinkChoice[] => [
    ...(link.choice?.after === 'lost' ? [] : (['keep'] as const)),
    ...(trashed ? [] : (['address'] as const)),
    'stop',
];
const CHOICES: Record<LinkChoice, string> = {
    keep: 'Keep',
    address: 'New address',
    stop: 'Turn off',
};

export function RemovalLinks({
    who,
    choices: { theirs, picked, setPicked },
    error,
}: {
    who: string;
    choices: ReturnType<typeof useLinkChoices>;
    error: string | null;
}) {
    if (!theirs.length) return null;
    return (
        <section aria-label={`${who}’s links`} className="flex flex-col gap-4" data-remove-links>
            <div className="flex flex-col gap-0.5">
                <h3 className="text-[15px] font-bold">{who}’s links</h3>
                <p className="text-sm text-muted-foreground">
                    Links you skip take no files until you choose.
                </p>
            </div>
            <div className="flex flex-col gap-5">
                {theirs.map((entry) => {
                    const { id } = entry.link;
                    const pick = picked[id];
                    return (
                        <div key={id} data-link={id} className="flex flex-col gap-3">
                            <Segments<LinkChoice | ''>
                                legend={
                                    <>
                                        <span className="block text-sm wrap-anywhere">
                                            {nameOf(entry)}
                                        </span>
                                        <span className="block font-normal text-muted-foreground">
                                            {factsOf(entry, theirs)}
                                        </span>
                                    </>
                                }
                                options={choicesFor(entry).map((value) => ({
                                    value,
                                    label: CHOICES[value],
                                }))}
                                value={pick?.choice ?? ''}
                                onChange={(choice) => {
                                    const { [id]: was, ...others } = picked;
                                    // Pressed again, it is taken back.
                                    setPicked(
                                        !choice || was?.choice === choice
                                            ? others
                                            : { ...others, [id]: { ...was, choice, entry } },
                                    );
                                }}
                            />
                            {pick?.choice === 'address' && (
                                <>
                                    <p className="text-[13px] text-muted-foreground">
                                        The old address stops working.
                                    </p>
                                    <NewAddressFields
                                        entry={pick.entry}
                                        typed={pick.typed ?? typedFor(pick.entry)}
                                        onChange={(typed) =>
                                            setPicked({ ...picked, [id]: { ...pick, typed } })
                                        }
                                    />
                                </>
                            )}
                        </div>
                    );
                })}
            </div>
            {error && (
                <p role="alert" className="text-[13px] text-destructive">
                    {error}
                </p>
            )}
        </section>
    );
}

export type Settled = Awaited<ReturnType<typeof settleChosen>>;
const COULDNT: Record<LinkChoice, string> = {
    keep: 'keep',
    address: 'make a new address for',
    stop: 'turn off',
};
/* What became of it once they were out. */
export function SettledLinks({ made, failed, chosen }: Settled & { chosen: readonly Chosen[] }) {
    const among = chosen.map(({ entry }) => entry);
    return (
        <>
            {made.length > 0 && (
                <section aria-label="New addresses" className="flex flex-col gap-2">
                    <h3 className="text-[15px] font-bold">New addresses</h3>
                    <ul className={ROWS}>
                        {made.map(({ entry, address }) => (
                            <LinkLine key={entry.link.id} entry={entry} among={among}>
                                <CopyAddress address={address} />
                            </LinkLine>
                        ))}
                    </ul>
                </section>
            )}
            {failed.map(({ entry, choice }) => (
                <p key={entry.link.id} role="alert" className="text-sm text-destructive">
                    Couldn’t {COULDNT[choice]} “{nameOf(entry)}”. It’s on the family page.
                </p>
            ))}
        </>
    );
}
