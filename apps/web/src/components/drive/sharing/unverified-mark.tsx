import type { DriveNode } from '@hushos/drive/client';
import type { Signer } from '@hushos/drive/api';
import {
    integrityIssues,
    shownIntegrity,
    signersFromPins,
    type IntegrityIssue,
} from '@hushos/drive/trust';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { ShieldAlertIcon, ShieldQuestionIcon } from 'lucide-react';
import { useState } from 'react';
import { firstName } from '@/components/drive/sharing/add-someone';
import { useContactFlow } from '@/components/drive/sharing/contact-flow';
import { useFamilyArea } from '@/components/drive/family-area';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/components/ui/toast';
import { useAuthView } from '@/lib/auth/auth-view';
import { lookedAt } from '@/lib/drive/drive';
import { sentOf } from '@/lib/drive/sent-by';
import { settingsQueryOptions } from '@/lib/trust/contacts';
import { familyWord, pinName, pinOf, pinsById } from '@/lib/families/family-pin';
import {
    checkSignerAgain,
    issueLines,
    markLabel,
    retryChecks,
    savedLine,
    type SignerNames,
} from '@/lib/trust/integrity';
import { changedSince, seenLine } from '@/lib/trust/integrity-lines';
import {
    isLookedAt,
    versionIssues,
    withLook,
    type Judged,
    type Listed,
    type Look,
    type LookedAt,
    type VersionRow,
} from '@/lib/trust/looked-at';
import { useLook } from '@/lib/trust/use-looked-at';

/*
 * Who this person can name as a writer: themselves, and their contacts,
 * verified or first-seen. Read from their own pins only; the server names a
 * writer by account id and nothing more. Loaded only where a mark shows.
 * Inside a family folder, the family's members as the server names them
 * come too, each with their address: the member list vouches for keys, not
 * names, and the words say so.
 */
export function useSignerNames(userId: string | null, enabled: boolean): SignerNames {
    const area = useFamilyArea();
    const settings = useQuery({
        ...settingsQueryOptions(userId ?? ''),
        enabled: enabled && userId !== null,
    });
    const contacts = settings.data?.settings.contacts;
    const checked = useQuery({
        queryKey: ['contacts', 'checked', userId, settings.dataUpdatedAt],
        queryFn: async () => {
            // One pin per person whatever case their id is in, their own check first.
            const pins = pinsById(contacts ?? {});
            const verified = await signersFromPins(
                Object.fromEntries([...pins.values()].map((pin) => [pin.userId, pin])),
            );
            // A pin taken on a family's word is named as that: the server's name, with the
            // address and the family beside it, never as someone whose words were compared.
            return Object.fromEntries(
                Object.keys(verified).map((id) => [
                    id.toLowerCase(),
                    pinName(pins.get(id.toLowerCase())!),
                ]),
            );
        },
        enabled: enabled && contacts !== undefined,
        staleTime: Infinity,
    });
    // The families whose word this person took for someone: a record vouched for that way says so.
    const vouchers: Record<string, string> = {};
    const vouched: NonNullable<SignerNames['vouched']> = {};
    for (const pin of pinsById(contacts ?? {}).values())
        if (pin.trustedVia) {
            vouchers[pin.trustedVia] = familyWord(pin)!;
            vouched[pin.userId.toLowerCase()] = {
                name: pin.name,
                email: pin.email,
                family: familyWord(pin)!,
            };
        }
    return {
        userId,
        checked: checked.data ?? {},
        vouchers,
        vouched,
        ...(area ? { family: { name: area.family, members: area.members } } : {}),
    };
}

/*
 * The neutral line in Info and the viewer for a copy saved from a link: who
 * saved it and that the original's writer is unknown. No mark, no warning
 * colour; nothing at all when the item carries a mark or was not saved.
 */
export function SavedFromLinkLine({
    node,
    className,
}: {
    node: Pick<DriveNode, 'metadata' | 'metadataSigner' | 'currentVersion' | 'integrity'>;
    className?: string;
}) {
    const userId = useAuthView((state) => state.unlockedUserId);
    const integrity = shownIntegrity(node.integrity);
    // One that somebody sent through a link says that instead (SentLine).
    const saved =
        !sentOf(node) &&
        (integrity?.metadata === 'saved-from-link' || integrity?.version === 'saved-from-link');
    const names = useSignerNames(userId, saved);
    const text = saved ? savedLine(node, names) : null;
    if (!text) return null;
    return (
        <p
            data-integrity-saved
            className={cn('text-[13px] wrap-anywhere text-muted-foreground', className)}
        >
            {text}
        </p>
    );
}

/*
 * Info's "Added by" for an item whose writer this person's devices first saw
 * and nobody checked (docs/optional-verification.md 2.6, 6.4): their name,
 * then "Not verified" in muted text with Check it's Maya. No mark: nothing is
 * wrong, it just hasn't been checked. Null for anything else. Of a file that
 * came through a link it is "Changed by", whoever that was; of one a tool made
 * from such a file "Added by", whoever that was.
 */
export function useSeenBy(
    node: Pick<DriveNode, 'metadata' | 'metadataSigner' | 'currentVersion' | 'integrity'>,
): { name: string; email: string | null; checked: boolean } | null {
    const userId = useAuthView((state) => state.unlockedUserId);
    const area = useFamilyArea();
    const names = useSignerNames(userId, true);
    const settings = useQuery({
        ...settingsQueryOptions(userId ?? ''),
        enabled: userId !== null,
    });
    const line = seenLine(node, names);
    const sent = sentOf(node);
    const seen = sent ? changedSince(node, names, sent.made) : line && { ...line, checked: false };
    if (!seen) return null;
    const pin = pinOf(settings.data?.settings.contacts ?? {}, seen.signer.id)?.pin;
    const member = area?.members[seen.signer.id.toLowerCase()];
    return {
        name: seen.name,
        email: pin?.email ?? member?.email ?? null,
        checked: seen.checked,
    };
}
export function SeenBy({ seen }: { seen: NonNullable<ReturnType<typeof useSeenBy>> }) {
    const userId = useAuthView((state) => state.unlockedUserId);
    const openFlow = useContactFlow();
    const email = seen.email;
    if (seen.checked) return <span data-changed-by>{seen.name}</span>;
    return (
        <span data-integrity-seen className="flex flex-col">
            <span>{seen.name}</span>
            <span className="text-[13px] text-muted-foreground">
                Not verified
                {email && userId && (
                    <>
                        {' '}
                        {/* The dot goes with the way to check, so a narrow column never strands it. */}
                        <span className="whitespace-nowrap">
                            ·{' '}
                            <Button
                                variant="link"
                                className="text-[13px] font-semibold"
                                onClick={() =>
                                    openFlow({ kind: 'check', person: { email, name: seen.name } })
                                }
                            >
                                Check it’s {firstName(seen.name)}
                            </Button>
                        </span>
                    </>
                )}
            </span>
        </span>
    );
}

/*
 * The mark on an item whose name or current version can't be confirmed
 * (docs/optional-verification.md 6.12): Unverified, or Couldn't check when the
 * check itself could not run (the trust set did not load, or the check
 * threw). A first-seen writer's records carry none. One small mark per item,
 * whatever failed; hover or a click says which case it is, calmly, naming the
 * writer only from this person's own pins, with the way out where there is
 * one: "Check who wrote this" for a writer nobody can name (their email, then
 * Check it's them), "Check it's Maya" for a contact whose account looks
 * different, "Check again" for a contact whose signature does not hold, "Try
 * again" for a check that did not run. Verified items, and anything with
 * nothing to check (a link visitor's view), show nothing. It warns; it never
 * stops the item opening. In a row or on a card it is a shield beside the
 * name (`variant="icon"`), so it never takes the name's room; Info and the
 * viewer, which have room, show the word.
 */
type Marked = LookedAt & Pick<DriveNode, 'metadataSigner'>;
type MarkProps = {
    node: Marked;
    /* One version of it, as its list has it, instead of the item. */
    version?: VersionRow;
    variant?: 'badge' | 'icon';
    className?: string;
};
const issuesOf = ({ node, version }: MarkProps, look?: Look) =>
    version ? versionIssues(version, look) : integrityIssues(withLook(node, look));
export function UnverifiedMark(props: MarkProps & { node: Listed }) {
    const { node, version } = props;
    if (isLookedAt(node, version)) return <LookedAtMark {...props} />;
    // Nearly every row has nothing to say: it costs no queries or state until it does.
    const issues = issuesOf(props);
    return issues.length ? <IssuesMark {...props} issues={issues} /> : null;
}
/* Of one in version 2: with what a look at it found, and nothing of what waits for one until there was one. */
function LookedAtMark(props: MarkProps) {
    const issues = issuesOf(props, useLook(props.node, props.version));
    return issues.length ? <IssuesMark {...props} issues={issues} /> : null;
}

/* The same mark for an item whose look is in it already, by what it says and nothing found since. */
export function JudgedMark({ node }: { node: Judged<Marked> }) {
    const issues = integrityIssues(node);
    return issues.length ? <IssuesMark node={node} issues={issues} /> : null;
}

function IssuesMark({
    node,
    version,
    issues,
    variant = 'badge',
    className,
}: MarkProps & { issues: IntegrityIssue[] }) {
    const queryClient = useQueryClient();
    const userId = useAuthView((state) => state.unlockedUserId);
    const names = useSignerNames(userId, issues.length > 0);
    const settings = useQuery({
        ...settingsQueryOptions(userId ?? ''),
        enabled: issues.length > 0 && userId !== null,
    });
    const [open, setOpen] = useState(false);
    // Who wrote it, Check it's them, an account changed: one flow, where this mark sits.
    const openFlow = useContactFlow();
    const [busy, setBusy] = useState(false);
    const lines = issueLines(issues, names);
    const action = lines.find((entry) => entry.action)?.action ?? null;
    const worst = issues[0]!.integrity;
    const label = markLabel(issues);
    // A writer already in contacts is checked by their address; anyone else is found first.
    const contact =
        action?.kind === 'check'
            ? (pinOf(settings.data?.settings.contacts ?? {}, action.signer.id)?.pin ?? null)
            : null;

    async function again(signer: Signer, name: string) {
        if (!userId) return;
        setBusy(true);
        try {
            const outcome = await checkSignerAgain(queryClient, userId, signer);
            const first = firstName(name);
            if (outcome === 'followed')
                toast.add({ type: 'success', title: `${first} updated their account` });
            else if (outcome === 'changed') {
                const pin = pinOf(settings.data?.settings.contacts ?? {}, signer.id)?.pin;
                if (pin)
                    openFlow({
                        kind: 'changed',
                        change: { contactId: pin.userId, name: pin.name, email: pin.email },
                    });
            } else if (outcome === 'recheck')
                toast.add({
                    type: 'error',
                    title: `${first} needs to sign in to HushOS again first`,
                });
            else
                toast.add({
                    type: 'error',
                    title: `Nothing changed for ${first}`,
                    description: `HushOS still couldn’t confirm this was written by ${first}.`,
                });
        } catch (cause) {
            toast.add({
                type: 'error',
                title: 'Couldn’t check again',
                description: cause instanceof Error ? cause.message : undefined,
            });
        } finally {
            setBusy(false);
        }
    }

    return (
        <>
            <Popover open={open} onOpenChange={setOpen}>
                <PopoverTrigger
                    openOnHover
                    delay={150}
                    data-integrity={worst}
                    aria-label={`${label}: ${lines.map((entry) => entry.text).join(' ')}`}
                    onClick={(event) => {
                        // A click keeps it open; hover already opened it, so the default would shut it.
                        event.stopPropagation();
                        event.preventBaseUIHandler();
                        setOpen(true);
                    }}
                    onDoubleClick={(event) => event.stopPropagation()}
                    className={cn(
                        variant === 'icon'
                            ? 'relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-warning outline-none transition-colors after:absolute after:-inset-2.5 hover:bg-warning-soft focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring data-popup-open:bg-warning-soft'
                            : 'label inline-flex h-5 shrink-0 cursor-pointer items-center rounded-xs border border-transparent bg-warning-soft px-1.5 whitespace-nowrap text-warning outline-none transition-colors hover:border-warning/40 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring data-popup-open:border-warning/40',
                        className,
                    )}
                >
                    {variant === 'icon' ? (
                        worst === 'unchecked' || worst === 'newer-app' ? (
                            <ShieldQuestionIcon aria-hidden="true" className="size-4" />
                        ) : (
                            <ShieldAlertIcon aria-hidden="true" className="size-4" />
                        )
                    ) : (
                        label
                    )}
                </PopoverTrigger>
                <PopoverContent
                    className="flex w-72 flex-col gap-2 p-3"
                    data-integrity-details
                    onClick={(event) => event.stopPropagation()}
                >
                    <p className="text-sm font-semibold">{label}</p>
                    {lines.map((entry) => (
                        <p key={entry.text} className="text-[13px] leading-snug wrap-anywhere">
                            {entry.text}
                        </p>
                    ))}
                    {action && userId && (
                        <Button
                            variant="outline"
                            className="mt-1 self-start"
                            disabled={busy}
                            onClick={(event) => {
                                event.stopPropagation();
                                setOpen(false);
                                if (action.kind === 'check') {
                                    if (contact)
                                        openFlow({
                                            kind: 'check',
                                            person: { email: contact.email, name: contact.name },
                                        });
                                    else openFlow({ kind: 'find', writer: action.signer.id });
                                } else if (action.kind === 'again')
                                    void again(action.signer, action.name);
                                else
                                    void retryChecks(queryClient, userId).then(() =>
                                        lookedAt.again(node, version),
                                    );
                            }}
                        >
                            {action.kind === 'check'
                                ? contact
                                    ? `Check it’s ${firstName(contact.name)}`
                                    : 'Check who wrote this'
                                : action.kind === 'again'
                                  ? busy
                                      ? 'Checking…'
                                      : 'Check again'
                                  : 'Try again'}
                        </Button>
                    )}
                </PopoverContent>
            </Popover>
        </>
    );
}
