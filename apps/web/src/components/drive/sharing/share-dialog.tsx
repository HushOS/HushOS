import type { LinkView, ShareRole, ShareView } from '@hushos/drive/api';
import {
    GrantUnrecordedError,
    grantRefused,
    type DriveClient,
    type DriveNode,
    type GrantOptions,
} from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Command as CommandPrimitive } from 'cmdk';
import {
    CheckIcon,
    CopyIcon,
    EllipsisIcon,
    KeyRoundIcon,
    Link2Icon,
    Link2OffIcon,
    DownloadIcon,
    QrCodeIcon,
    RefreshCwIcon,
    UserPlusIcon,
    XIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { useEffect, useId, useRef, useState } from 'react';
import { ContactFlow, type FlowStart } from '@/components/drive/sharing/contact-flow';
import { useDrive } from '@/components/drive/drive-shell';
import { useFamilyArea } from '@/components/drive/family-area';
import {
    EndedAddLinkRow,
    TurnOffAddLink,
    useEndedRows,
    useTurnOffAddLink,
    type ShownAddLink,
} from '@/components/drive/sharing/add-link-off';
import {
    AddLinkOptionsForm,
    NewLinkForm,
    refreshLinks,
    useAddLinksOffered,
    useFolderAddLinks,
    requireChangeable,
    useLinkFamily,
    type ViewLinkChoices,
} from '@/components/drive/sharing/add-link';
import {
    type AddLinkUndo,
    describeAddLink,
    takesNothing,
    endedOf,
    tellApart,
    type TitledAddLink,
} from '@/components/drive/sharing/add-link-words';
import { useKeepLink } from '@/components/drive/sharing/keep-link';
import { NewAddressForm } from '@/components/drive/sharing/new-address';
import { describeLink, LinkOptionsForm } from '@/components/drive/sharing/link-row';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { QrCode, shareQrImage } from '@/components/marks/qr-code';
import { safeFileName, saveBlob } from '@/lib/platform/save-file';
import { Button } from '@/components/ui/button';
import { backsUp, backupRecord, calledBy, soon } from '@/lib/drive/backup-here';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup, RadioItem } from '@/components/ui/radio-group';
import { CommandGroup, CommandItem, CommandList } from '@/components/ui/command';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectSeparator,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/components/ui/toast';
import {
    accountChangeOf,
    addContact,
    AccountChangedError,
    granteeKeys,
    settingsQueryOptions,
    shareeStanding,
    useAccountChanges,
    type AccountChange,
    type Pin,
} from '@/lib/trust/contacts';
import { familyWord, pinOf, vouchLine } from '@/lib/families/family-pin';
import { MAY_NOT_SHARE, NOT_LISTED, NOT_UNLISTED } from '@/lib/families/family-share-words';
import { sessionNow } from '@/lib/account/device-session';
import { afterContactAdded } from '@/lib/trust/integrity';
import {
    clientFor,
    displayName,
    driveError,
    driveKeys,
    familyAccessOf,
    familySpaceOf,
    folderQueryOptions,
    formatDay,
    mySharingQueryOptions,
    formatWhen,
    groupOfSpace,
    mayShareNow,
} from '@/lib/drive/drive';
import { answerSince, ASK_AGAIN, dataSince } from '@/components/drive/sharing/fresh';
import { useFamilyGrants } from '@/components/drive/family-access';
import { folderCapabilities } from '@/lib/drive/folder-capabilities';
import { currentNode, rotateAfterRevoke } from '@/lib/drive/rotation';
import { sessionQueryOptions } from '@/lib/auth/session';
import { cue } from '@/lib/platform/sounds';
import { copySecret } from '@/lib/platform/clipboard';
import {
    CLEAN_GONE,
    cleanedName,
    cleanPlan,
    COPY_CHANGED,
    COPY_LEFT,
    COPY_UNKNOWN,
    CopyKept,
    mayReplaceOriginal,
    type CleanMode,
} from '@/lib/images/clean-plan';
import type { Cleaned } from '@/lib/images/clean-copy';
import { accessIndex, mergeAccess } from '@/lib/images/who-can-open';
import { ToolCancelled } from '@/lib/tools/run';

const ROLES: { value: ShareRole; label: string }[] = [
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can edit' },
];
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/*
 * Who can open an item: the people it is shared with, each with what they can
 * do, and the one link anyone can use. Sharing seals the item's key on this
 * device to the keys remembered for a contact, so only contacts can be chosen;
 * someone new is added by their email right here and shared with in the same
 * step, with no words (docs/optional-verification.md 6.3). Someone whose
 * account changed waits for Review before anything new is shared with them.
 */
export function ShareDialog({
    node,
    open,
    onOpenChange,
}: {
    node: DriveNode | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    // While a step of its own fills the sheet (a notice, a check, a stop), closing comes back here.
    const [over, setOver] = useState<Over | null>(null);
    /*
     * A cleaned copy shared or linked from this sheet: the sheet goes on as the copy's (it is what
     * was shared), until it closes or opens for another item.
     */
    const [copy, setCopy] = useState<{ of: string; node: DriveNode; made: Made } | null>(null);
    const shown = node && copy && copy.of === node.id ? copy.node : node;
    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                if (!next && over) setOver(null);
                else {
                    if (!next) setCopy(null);
                    onOpenChange(next);
                }
            }}
        >
            <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-[560px]">
                {node && shown && (
                    <ShareForm
                        key={shown.id}
                        node={shown}
                        made={copy && copy.node.id === shown.id ? copy.made : {}}
                        onOpenChange={(next) => {
                            if (!next) setCopy(null);
                            onOpenChange(next);
                        }}
                        onCopy={(made, links) => setCopy({ of: node.id, node: made, made: links })}
                        over={over}
                        setOver={setOver}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

/* What a share sheet was doing when someone's changed account stopped it: run again after Review. */
type Interrupted =
    | { kind: 'share'; pin: Pin; role: ShareRole; choice: CleanChoice }
    | { kind: 'new'; email: string; role: ShareRole; choice: CleanChoice }
    | { kind: 'role'; share: ShareView; role: ShareRole };
/*
 * Remove location and camera details as it stood when Share or New link was pressed: frozen then,
 * so a choice changed while the act waits (a contact looked up, a Review) never changes it.
 */
type CleanChoice = 'off' | 'copy' | 'replace';
/* What waits for "Replace and delete the original?": a share, someone new, or a new link. */
type ReplaceAct =
    | Exclude<Interrupted, { kind: 'role' }>
    | { kind: 'link'; choice: CleanChoice; asked?: ViewLinkChoices };
/* Addresses of links made here, known without asking the server to rebuild them. */
type Made = Record<string, string>;
/*
 * A share or link the server made: what couldn't be noted in this person's settings (My files),
 * and whether a family folder's list of shares took it (NOT_LISTED says what that means).
 */
type Granted = { note: GrantUnrecordedError | null; listed: boolean };
/*
 * What fills the sheet in place of its own content, one at a time: the
 * contact flow (Review, Check it's Maya), "Stop sharing with Maya?", a link's
 * password and end date, or "Turn off this link?". Closing any of them comes
 * back to the sheet; Cancel on "Turn off this link?" comes back to where it
 * was asked from.
 */
type Over =
    | { kind: 'flow'; start: FlowStart }
    | { kind: 'stop'; share: ShareView }
    | { kind: 'link-options'; link: LinkView }
    | { kind: 'link-off'; link: LinkView; from: 'sheet' | 'options' }
    /* Links that let people add files (add-link.tsx); `ended` for one that is off already. */
    | { kind: 'new-link' }
    | { kind: 'add-link-options'; entry: TitledAddLink }
    | { kind: 'new-address'; entry: TitledAddLink }
    | {
          kind: 'add-link-off';
          shown: ShownAddLink;
          /* Asked from its options, where Cancel goes back to. */
          from?: TitledAddLink;
      }
    /* `opening`: asked again, it is another question, with answers of its own. */
    | { kind: 'replace'; act: ReplaceAct; opening: number }
    /* A phone backs up here, and this lets somebody see what arrives: asked where no name was picked. */
    | { kind: 'backup'; act: Extract<ReplaceAct, { kind: 'new' | 'link' }> };

/* The steps there are only while the server offers links that let people add files. */
const ADDING: readonly Over['kind'][] = [
    'new-link',
    'add-link-options',
    'new-address',
    'add-link-off',
];

/* Counts the openings of the sheet and of its Replace question, each with its own answers (ShareForm, ReplaceQuestion). */
let openings = 0;

function ShareForm({
    node,
    made: madeBefore,
    onOpenChange,
    onCopy,
    over,
    setOver: show,
}: {
    node: DriveNode;
    made: Made;
    onOpenChange: (open: boolean) => void;
    /* A cleaned copy was shared or linked: the sheet becomes the copy's. */
    onCopy: (copy: DriveNode, made: Made) => void;
    over: Over | null;
    setOver: (over: Over | null) => void;
}) {
    const { userId, workspaceId } = useDrive();
    const area = useFamilyArea();
    const queryClient = useQueryClient();
    const me = useQuery(sessionQueryOptions).data;
    const settings = useQuery(settingsQueryOptions(userId));
    const sharesKey = [...driveKeys.all, 'shares', node.id];
    const shares = useQuery({
        queryKey: sharesKey,
        queryFn: () => clientFor(node.workspaceId).nodeShares(node),
        staleTime: 0,
    });
    useAccountChanges();
    const addLinks = useAddLinksOffered(node);
    const turnOffAddLink = useTurnOffAddLink(node);
    // Switched off meanwhile, a step of theirs gives way to the sheet.
    const gone = addLinks.offered === false && over !== null && ADDING.includes(over.kind);
    useEffect(() => {
        if (gone) show(null);
    }, [gone, show]);
    const [chosen, setChosen] = useState<Pin | null>(null);
    const [role, setRole] = useState<ShareRole>('viewer');
    /* 'share' while sealing, else the id of the share whose role is changing. */
    const [pending, setPending] = useState<string | null>(null);
    const [error, setError] = useState('');
    /* The act a changed account stopped, and whether Review settled it so it may run again. */
    const interrupted = useRef<Interrupted | null>(null);
    const resolved = useRef(false);
    /*
     * Remove location and camera details (docs/editing-design.md, "As built: cleaned share
     * copies"): offered for the images the image module cleans; a new file beside the original by
     * default, or the original replaced and its earlier versions deleted once confirmed.
     */
    const inFamily = groupOfSpace(node.workspaceId) !== null;
    const sharers = useLinkFamily(node);
    // In a family folder only where this device may save beside the photo and save and delete its
    // versions: the copy lands in the same folder, and a replacement changes the file.
    const access = inFamily ? familyAccessOf(node) : null;
    const may = access
        ? folderCapabilities({ kind: 'family', ...access, mayShare: area?.mayShare ?? false })
        : null;
    const offered = cleanPlan(node);
    const [clean, setClean] = useState(false);
    // Replacing deletes the original, so it is offered once the server says all of it is theirs to delete,
    // in answer to this opening: what an earlier one was told may no longer hold (versions-dialog.tsx).
    const [opening] = useState(() => ++openings);
    const versions = useQuery({
        queryKey: [...driveKeys.versions(node.id), 'mine', opening],
        queryFn: () => clientFor(node.workspaceId).versionsNow(node),
        enabled: inFamily && clean && offered?.replaceable === true,
        staleTime: 0,
        gcTime: 0,
    });
    const plan =
        !offered || (inFamily && !may?.tools)
            ? null
            : inFamily
              ? {
                    ...offered,
                    replaceable:
                        offered.replaceable &&
                        !!may?.edit &&
                        !!may.change &&
                        !!may.versions &&
                        versions.isSuccess &&
                        mayReplaceOriginal(versions.data),
                }
              : offered;
    // Stays in sight while it is on, so what Share will do is never hidden.
    const shownPlan =
        plan ?? (clean ? { format: offered?.format ?? null, replaceable: false } : null);
    const [cleanMode, setCleanMode] = useState<CleanMode>('copy');
    const [cleaning, setCleaning] = useState(false);
    const cleanId = useId();
    /* The version this sheet opened: what a replacement saves on top of, never one seen since. */
    const [openedVersion] = useState(() => node.currentVersion?.id ?? null);
    /*
     * Every share or link that cleans, each with its own stop: closing the sheet stops them all,
     * whatever step they are at (a contact looked up, the clean, the purge, the grant), so nothing
     * goes on unattended after it. A share or link of the item as it is, once pressed, goes ahead
     * as it always has: its stop is never pulled.
     */
    const operations = useRef(new Set<AbortController>());
    const closed = useRef(false);
    useEffect(() => {
        const running = operations.current;
        closed.current = false;
        return () => {
            closed.current = true;
            for (const operation of running) operation.abort(new ToolCancelled());
        };
    }, []);
    function begin(choice: CleanChoice) {
        const operation = new AbortController();
        if (choice !== 'off') operations.current.add(operation);
        return {
            signal: operation.signal,
            // Signed out or locked since: nothing of what came of it is said to whoever is here.
            stands: sessionNow(),
            // Asked after every wait: a sheet closed meanwhile ends the act there.
            check: () => {
                if (operation.signal.aborted) throw new ToolCancelled();
            },
            end: () => operations.current.delete(operation),
        };
    }
    type Operation = ReturnType<typeof begin>;
    const [made, setMade] = useState<Made>(madeBefore);
    const [creating, setCreating] = useState(false);
    // Only switching it off leads to the photo as it is. Asked for, then withdrawn while the sheet is
    // open (a key change reached the folder, or a rename took away what said it is a photo): the copy
    // is asked for, and refused in words (submit, and the save).
    const choiceNow = (): CleanChoice =>
        !clean ? 'off' : plan?.replaceable && cleanMode === 'replace' ? 'replace' : 'copy';
    const busy = pending !== null || creating || cleaning;
    /*
     * The folders a phone backs photos up to that this opens to somebody: said before anybody is let in,
     * and the yes noted for the phone after. Read once for this opening, and Share, New link and Share with
     * an address wait for it (`reading`), so that no sentence appears under the press. Not readable, or not
     * in time: nothing is said or noted, and the phone asks.
     */
    const { data: backup, isLoading: reading } = useQuery({
        queryKey: ['backup-said', node.id, opening],
        queryFn: () => soon(backupRecord(userId).said(node)),
        enabled: node.kind === 'folder',
        staleTime: Infinity,
        gcTime: 0,
        retry: false,
    });
    /* In the background: the share stands without it, and the phone asks about whom it doesn't find. */
    const agreed = (kind: 'person' | 'link', id: string, share?: string) => {
        if (backup) void backupRecord(userId).agreed(backup, kind, id, share);
    };
    /* Something in this sheet's place; only a Review started by an act carries that act. */
    function setOver(next: Over | null, act: Interrupted | null = null) {
        interrupted.current = act;
        resolved.current = false;
        show(next);
    }

    const contacts = Object.values(settings.data?.settings.contacts ?? {}).sort((a, b) =>
        a.name.localeCompare(b.name),
    );
    const already = new Set(shares.data?.map((share) => share.grantee.id) ?? []);
    const choices = contacts.filter((contact) => !already.has(contact.userId));
    // The item's shares, and a family folder's Who can open column (access.tsx familyGrantsKey).
    const refresh = async () => {
        await queryClient.invalidateQueries({ queryKey: sharesKey });
        await queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'grants'] });
    };
    /* Granted, but the family folder's list of shares didn't take it: said, with what fixes it. */
    function notListed(title: string) {
        cue('error');
        toast.add({ type: 'warning', title, description: NOT_LISTED });
    }

    /*
     * An account that changed is the notice, in this sheet's place, not an error: nothing was
     * shared. The act waits, and runs again once Continue or a check settles it.
     */
    function reviewChange(
        cause: unknown,
        pin: Pick<Pin, 'userId' | 'name' | 'email'>,
        act: Interrupted,
    ) {
        if (!(cause instanceof AccountChangedError)) return false;
        setOver(
            {
                kind: 'flow',
                start: {
                    kind: 'changed',
                    change: accountChangeOf(userId, pin.userId) ?? {
                        contactId: pin.userId,
                        name: pin.name,
                        email: pin.email,
                    },
                },
            },
            act,
        );
        return true;
    }
    /* The flow ended: back to the sheet, and the act it interrupted again if trust was settled. */
    function flowDone() {
        const act = resolved.current ? interrupted.current : null;
        setOver(null);
        // A Continue or a check changes where each row stands.
        void queryClient.invalidateQueries({ queryKey: ['contacts', 'sharee'] });
        if (!act) return;
        // The choice made when it was first pressed; a replacement asks again before it runs.
        if (act.kind === 'share') submit(act);
        else if (act.kind === 'new') submit(act);
        else void changeRole(act.share, act.role);
    }

    /*
     * Share, Share with someone new and New link: the cleaning choice frozen as pressed, and a
     * replacement only once "Replace and delete the original?" was answered, which brings `counted`: another
     * question's yes isn't that one's.
     */
    function submit(act: ReplaceAct, confirmed?: { counted?: number }) {
        if (busy && !confirmed) return;
        if (backup && act.kind !== 'share' && !confirmed) {
            setOver({ kind: 'backup', act });
            return;
        }
        if (act.choice !== 'off' && offered === null) {
            cue('error');
            setError(CLEAN_GONE(node.name));
            return;
        }
        const counted = confirmed?.counted;
        if (act.choice === 'replace' && counted === undefined) {
            setOver({ kind: 'replace', act, opening: ++openings });
            return;
        }
        if (act.kind === 'share') void share(act.pin, act.role, act.choice, counted);
        else if (act.kind === 'new') void shareWithNew(act.email, act.role, act.choice, counted);
        else void createLink(act.choice, act.asked, counted);
    }

    /*
     * What a share or a new link goes to: the item itself, or, as `choice` says, its cleaned copy or
     * the original replaced. `grant` runs on it with the cleaned version, which the server holds the
     * grant to; when it fails the copy is deleted again, and a copy that may still be there is said.
     * Resolves with what was shared; throws ToolCancelled once the sheet closed, at any step.
     */
    async function onTarget(
        choice: CleanChoice,
        counted: number | null,
        operation: Operation,
        grant: (
            target: DriveNode,
            /* What it is bound to, and who hears that its request went out. */
            bound: Pick<GrantOptions, 'versionId' | 'onSend'>,
        ) => Promise<void>,
    ) {
        operation.check();
        requireChangeable(node.workspaceId, workspaceId);
        if (choice === 'off') {
            await grant(node, {});
            return node;
        }
        if (!openedVersion) throw new Error('This file has no content yet.');
        // Asked afresh: the setting or this person's role may have changed since the sheet opened, and
        // nothing is made, replaced or deleted for a share that will be refused.
        const allowed = async () => {
            if (!(await mayShareNow(node))) throw new Error(MAY_NOT_SHARE);
        };
        await allowed();
        operation.check();
        setCleaning(true);
        let cleaned: Cleaned;
        try {
            const { cleanForSharing } = await import('@/lib/images/clean-copy');
            operation.check();
            cleaned = await cleanForSharing(queryClient, {
                node,
                mode: choice,
                startedFrom: openedVersion,
                counted,
                signal: operation.signal,
                allowed,
            });
        } finally {
            setCleaning(false);
        }
        // From the moment its request goes out, its answer decides what becomes of the copy, whatever
        // became of this sheet: a share that was made never loses its file.
        let sent = false;
        try {
            if (choice === 'replace')
                await Promise.all([
                    queryClient.invalidateQueries({ queryKey: driveKeys.versions(node.id) }),
                    queryClient.invalidateQueries({ queryKey: driveKeys.folder(node.parentId!) }),
                ]);
            operation.check();
            await grant(cleaned.node, {
                versionId: cleaned.versionId,
                onSend: () => {
                    sent = true;
                },
            });
        } catch (cause) {
            if (choice === 'replace') throw cause;
            if (sent && !grantRefused(cause)) {
                await queryClient.invalidateQueries({ queryKey: driveKeys.folder(node.parentId!) });
                throw new CopyKept(COPY_UNKNOWN(cleaned.node.name));
            }
            const removed = await cleaned.remove();
            await queryClient.invalidateQueries({ queryKey: driveKeys.folder(node.parentId!) });
            if (removed === 'gone') throw cause;
            // A copy that is still there is said, with why, never left unmentioned.
            const words = (removed === 'changed' ? COPY_CHANGED : COPY_LEFT)(cleaned.node.name);
            throw new CopyKept(
                cause instanceof ToolCancelled ? words : `${driveError(cause)} ${words}`,
            );
        }
        // Done once: the next share from this sheet is of the item as it is now, unless asked again.
        setClean(false);
        await queryClient.invalidateQueries({ queryKey: driveKeys.folder(node.parentId!) });
        return cleaned.node;
    }
    function replaceConfirmed(act: ReplaceAct, counted: number) {
        setOver(null);
        submit(act, { counted });
    }
    /* A clean stopped by the sheet closing says nothing; any other failure is the sheet's error. */
    const quiet = (cause: unknown) => cause instanceof ToolCancelled;
    /*
     * Why a share wasn't made, in the sheet. Once it is closed, only that a copy was left behind is
     * said (a link's too), as a notice that stays until it is read (the phones' too).
     */
    function shareFailed(cause: unknown, operation: Operation) {
        if (!closed.current) {
            cue('error');
            setError(driveError(cause));
        } else if (cause instanceof CopyKept && operation.stands()) {
            cue('error');
            toast.add({ type: 'warning', title: cause.message, timeout: 0 });
        }
    }
    /*
     * A grant the server made counts as made, also when noting it in the settings failed after: what
     * it went to (a cleaned copy) is kept, and the failure is said once the share is.
     */
    async function granted(grant: ReturnType<DriveClient['share']>) {
        try {
            const { share, listed } = await grant;
            return { note: null, listed, share };
        } catch (cause) {
            if (!(cause instanceof GrantUnrecordedError)) throw cause;
            const { share } = cause.granted as Awaited<typeof grant>;
            return { note: cause, listed: true, share };
        }
    }
    function unrecordedSaid(note: GrantUnrecordedError | null) {
        if (!note) return;
        toast.add({
            type: 'error',
            title: 'Couldn’t note it in your settings',
            description: note.message,
        });
    }

    /* Someone's keys once more, for a share the server found out of date: what it moved in their pin counts too. */
    async function keysAgain(pin: Pin, keys: Awaited<ReturnType<typeof granteeKeys>>) {
        const now = await granteeKeys(userId, pin);
        keys.trustChanged ||= now.trustChanged;
        return now;
    }
    async function share(
        pin: Pin,
        as: ShareRole,
        choice: CleanChoice,
        counted: number | null = null,
    ) {
        const operation = begin(choice);
        setPending('share');
        setError('');
        try {
            // Fresh keys, also when this runs again after Review; looked up before anything is cleaned.
            const keys = await granteeKeys(userId, pin);
            operation.check();
            // A fresh node, also when this runs again after Review.
            let result: Granted = { note: null, listed: true };
            const target = await onTarget(choice, counted, operation, async (item, bound) => {
                const current = await currentNode(queryClient, item);
                operation.check();
                const done = await granted(
                    clientFor(current.workspaceId).share(current, keys, as, {
                        ...bound,
                        signal: operation.signal,
                        keysAgain: () => keysAgain(pin, keys),
                    }),
                );
                agreed('person', pin.userId, done.share.id);
                result = done;
            });
            await refresh();
            await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
            // The check moved trust (a legacy pin made first-seen, a succession followed): judged again.
            if (keys.trustChanged) afterContactAdded(queryClient, pin);
            if (!result.listed) notListed(`“${target.name}” shared with ${pin.name}`);
            else {
                cue('success');
                toast.add({
                    type: 'success',
                    title: `“${target.name}” shared with ${pin.name}`,
                });
            }
            unrecordedSaid(result.note);
            setChosen(null);
            setRole('viewer');
            if (target.id !== node.id) onCopy(target, made);
        } catch (cause) {
            if (reviewChange(cause, pin, { kind: 'share', pin, role: as, choice })) return;
            if (quiet(cause)) return;
            shareFailed(cause, operation);
        } finally {
            operation.end();
            setPending(null);
        }
    }
    /* Someone new by their email (6.3): added as 6.2 adds them, and shared with, in one step. */
    async function shareWithNew(
        email: string,
        as: ShareRole,
        choice: CleanChoice,
        counted: number | null = null,
    ) {
        const operation = begin(choice);
        setPending('share');
        setError('');
        const act: Interrupted = { kind: 'new', email, role: as, choice };
        try {
            const added = await addContact(queryClient, userId, email);
            operation.check();
            if (added.outcome === 'changed') {
                reviewChange(
                    new AccountChangedError(added.change.contactId, added.change.name),
                    { userId: added.change.contactId, ...added.change },
                    act,
                );
                return;
            }
            const pin = added.pin;
            const keys = await granteeKeys(userId, pin);
            operation.check();
            let result: Granted = { note: null, listed: true };
            const target = await onTarget(choice, counted, operation, async (item, bound) => {
                const current = await currentNode(queryClient, item);
                operation.check();
                const done = await granted(
                    clientFor(current.workspaceId).share(current, keys, as, {
                        ...bound,
                        signal: operation.signal,
                        keysAgain: () => keysAgain(pin, keys),
                    }),
                );
                agreed('person', pin.userId, done.share.id);
                result = done;
            });
            await refresh();
            await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
            // What they wrote now reads as theirs (and, for someone already there whose pin the add
            // moved, what was shared with them is sealed to the keys it holds now).
            if (added.outcome === 'added' || added.trustChanged || keys.trustChanged)
                afterContactAdded(queryClient, pin);
            if (!result.listed) notListed(`Shared with ${firstName(pin.name)}`);
            else {
                cue('success');
                toast.add({ type: 'success', title: `Shared with ${firstName(pin.name)}` });
            }
            unrecordedSaid(result.note);
            setRole('viewer');
            if (target.id !== node.id) onCopy(target, made);
        } catch (cause) {
            if (
                cause instanceof AccountChangedError &&
                reviewChange(cause, { userId: cause.contactId, name: cause.person, email }, act)
            )
                return;
            if (quiet(cause)) return;
            shareFailed(cause, operation);
        } finally {
            operation.end();
            setPending(null);
        }
    }
    /* A new role is the same share sealed again with it; the server replaces the old one. */
    async function changeRole(target: ShareView, next: ShareRole) {
        // The settings as they are now: this may run again after Review moved the pin.
        const loaded = await queryClient.fetchQuery(settingsQueryOptions(userId)).catch(() => null);
        const pin = loaded
            ? (pinOf(loaded.settings.contacts, target.grantee.id)?.pin ?? null)
            : null;
        if (!pin || next === target.role) return;
        setPending(target.id);
        try {
            requireChangeable(node.workspaceId, workspaceId);
            const current = await currentNode(queryClient, node);
            const keys = await granteeKeys(userId, pin);
            const made = await clientFor(current.workspaceId).share(current, keys, next, {
                keysAgain: () => keysAgain(pin, keys),
            });
            await refresh();
            if (keys.trustChanged) afterContactAdded(queryClient, pin);
            const title = `${firstName(target.grantee.name)} ${next === 'editor' ? 'can edit' : 'can view'} “${node.name}” now`;
            if (!made.listed) notListed(title);
            else {
                cue('success', { volume: 0.4 });
                toast.add({ type: 'success', title });
            }
        } catch (cause) {
            if (reviewChange(cause, pin, { kind: 'role', share: target, role: next })) return;
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t change what they can do',
                description: driveError(cause),
            });
        } finally {
            setPending(null);
        }
    }
    async function stop(target: ShareView) {
        setPending(target.id);
        try {
            const client = clientFor(node.workspaceId);
            await client.awaitFeed(node.workspaceId);
            const ended = await client.revokeShare(node, target);
            await refresh();
            await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
            cue('close');
            toast.add({
                type: ended.listed ? 'success' : 'warning',
                title: `${target.grantee.name} can’t open “${node.name}” any more`,
                ...(ended.listed ? {} : { description: NOT_UNLISTED }),
            });
            // New keys either way; in a family folder through its own client, which carries the
            // family's other shares (family sharing, 4).
            if (!groupOfSpace(node.workspaceId)) void rotateAfterRevoke(queryClient, node);
            else
                void clientFor(node.workspaceId)
                    .rekeyItem(node.workspaceId, node.id)
                    .catch(() => {});
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t stop sharing',
                description: driveError(cause),
            });
        } finally {
            setPending(null);
        }
    }

    /* The links' own list, and the By me page's, after a link changed. */
    const linksChanged = () => refreshLinks(queryClient, node);
    /* A link, with no password and no end date unless asked for, to the item or, as asked, its cleaned copy. */
    async function createLink(
        choice: CleanChoice,
        asked: ViewLinkChoices = { password: null, expiresAt: null },
        counted: number | null = null,
    ) {
        const operation = begin(choice);
        setCreating(true);
        setError('');
        try {
            let address: Made = {};
            let note: GrantUnrecordedError | null = null;
            let listed = true;
            const target = await onTarget(choice, counted, operation, async (item, bound) => {
                const current = await currentNode(queryClient, item);
                operation.check();
                let made: Awaited<ReturnType<DriveClient['createLink']>>;
                try {
                    made = await clientFor(current.workspaceId).createLink(current, asked, {
                        ...bound,
                        signal: operation.signal,
                    });
                } catch (cause) {
                    if (!(cause instanceof GrantUnrecordedError)) throw cause;
                    note = cause;
                    made = cause.granted as typeof made;
                }
                agreed('link', made.link.id);
                listed = made.listed;
                address = {
                    [made.link.id]: `${window.location.origin}/s/${made.token}#${made.secret}`,
                };
            });
            if (listed) cue('success');
            else notListed('Link made');
            unrecordedSaid(note);
            if (target.id !== node.id) {
                await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
                await queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'grants'] });
                onCopy(target, address);
                return;
            }
            setMade((all) => ({ ...all, ...address }));
            await linksChanged();
        } catch (cause) {
            if (quiet(cause) || !operation.stands()) return;
            if (closed.current && cause instanceof CopyKept) return shareFailed(cause, operation);
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t make a link',
                description: driveError(cause),
            });
        } finally {
            operation.end();
            setCreating(false);
        }
    }
    async function turnOff(link: LinkView) {
        setPending(link.id);
        try {
            const client = clientFor(node.workspaceId);
            await client.awaitFeed(node.workspaceId);
            const ended = await client.revokeLink(node, link);
            await linksChanged();
            cue('close');
            toast.add({
                type: ended.listed ? 'success' : 'warning',
                title: 'Link turned off',
                description: ended.listed ? undefined : NOT_UNLISTED,
            });
            // New keys either way; in a family folder through its own client, which carries the
            // family's other shares (family sharing, 4).
            if (!groupOfSpace(node.workspaceId)) void rotateAfterRevoke(queryClient, node);
            else
                void clientFor(node.workspaceId)
                    .rekeyItem(node.workspaceId, node.id)
                    .catch(() => {});
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t turn the link off',
                description: driveError(cause),
            });
        } finally {
            setPending(null);
        }
    }

    /* One that lets people add files. Nothing it did opens anything, so no key changes with it. */
    async function addLinkOff(shown: ShownAddLink, undo: AddLinkUndo | null) {
        const linkId = 'linkId' in shown ? shown.linkId : shown.id;
        setPending(linkId);
        await turnOffAddLink(shown, undo);
        setPending((now) => (now === linkId ? null : now));
    }

    if (over?.kind === 'new-link')
        return (
            <NewLinkForm
                node={node}
                onCancel={() => setOver(null)}
                onView={(asked) => {
                    setOver(null);
                    submit({ kind: 'link', choice: choiceNow(), asked });
                }}
                onMade={async (linkId, address) => {
                    setMade((all) => ({ ...all, [linkId]: address }));
                    await linksChanged();
                }}
            />
        );
    if (over?.kind === 'new-address')
        return (
            <NewAddressForm
                workspaceId={node.workspaceId}
                entry={over.entry}
                onCancel={() => setOver(null)}
                onMade={(linkId, address) => setMade((all) => ({ ...all, [linkId]: address }))}
            />
        );
    if (over?.kind === 'add-link-options') {
        const { entry } = over;
        return (
            <AddLinkOptionsForm
                node={node}
                entry={entry}
                onDone={() => setOver(null)}
                onTurnOff={(now) =>
                    setOver({
                        kind: 'add-link-off',
                        shown: now.link,
                        from: now,
                    })
                }
            />
        );
    }
    if (over?.kind === 'add-link-off') {
        const { shown, from } = over;
        return (
            <TurnOffAddLink
                node={node}
                shown={shown}
                onCancel={() => setOver(from ? { kind: 'add-link-options', entry: from } : null)}
                onOff={(undo) => {
                    setOver(null);
                    void addLinkOff(shown, undo);
                }}
            />
        );
    }
    if (over?.kind === 'link-options') {
        const link = over.link;
        return (
            <LinkOptionsForm
                node={node}
                link={link}
                onDone={() => setOver(null)}
                onChanged={linksChanged}
                onTurnOff={() => setOver({ kind: 'link-off', link, from: 'options' })}
            />
        );
    }
    if (over?.kind === 'link-off') {
        const { link, from } = over;
        return (
            <>
                <DialogHeader>
                    <DialogTitle>Turn off this link?</DialogTitle>
                    <DialogDescription>
                        “{node.name}” stops opening for everyone who has this link.
                    </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <Button
                        variant="outline"
                        onClick={() =>
                            setOver(from === 'options' ? { kind: 'link-options', link } : null)
                        }
                    >
                        Cancel
                    </Button>
                    <Button
                        variant="destructive"
                        onClick={() => {
                            setOver(null);
                            void turnOff(link);
                        }}
                    >
                        Turn off link
                    </Button>
                </DialogFooter>
            </>
        );
    }
    if (over?.kind === 'replace') {
        const { act, opening } = over;
        const again = () => setOver({ kind: 'replace', act, opening: ++openings });
        return inFamily ? (
            <FamilyReplaceQuestion
                key={opening}
                node={node}
                family={area?.family ?? familySpaceOf(node)?.family ?? null}
                onCancel={() => setOver(null)}
                onAgain={again}
                onReplace={(counted) => replaceConfirmed(act, counted)}
            />
        ) : (
            <MyReplaceQuestion
                key={opening}
                node={node}
                onCancel={() => setOver(null)}
                onAgain={again}
                onReplace={(counted) => replaceConfirmed(act, counted)}
            />
        );
    }
    if (over?.kind === 'backup' && backup) {
        const { act } = over;
        const link = act.kind === 'link';
        return (
            <>
                <DialogHeader>
                    <DialogTitle className="wrap-anywhere">
                        {link ? `Make a link to “${node.name}”?` : `Share “${node.name}”?`}
                    </DialogTitle>
                    <DialogDescription className="wrap-anywhere">
                        {backsUp(backup.folders)}{' '}
                        {link
                            ? 'Anyone with the link will see new photos.'
                            : `${calledBy({ contact: null, email: act.email }, firstName)} will see new photos too.`}
                    </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <Button variant="outline" onClick={() => setOver(null)}>
                        Cancel
                    </Button>
                    <Button
                        onClick={() => {
                            setOver(null);
                            submit(act, {});
                        }}
                    >
                        {link ? 'Make link' : 'Share'}
                    </Button>
                </DialogFooter>
            </>
        );
    }
    if (over?.kind === 'flow')
        return (
            <ContactFlow
                userId={userId}
                start={over.start}
                onDone={flowDone}
                onResolved={() => {
                    resolved.current = true;
                }}
            />
        );
    if (over?.kind === 'stop')
        return (
            <>
                <DialogHeader>
                    <DialogTitle>
                        Stop sharing with {firstName(over.share.grantee.name)}?
                    </DialogTitle>
                    <DialogDescription>
                        {over.share.grantee.name} can’t open “{node.name}” any more. Copies they
                        saved stay with them.
                    </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <Button variant="outline" onClick={() => setOver(null)}>
                        Cancel
                    </Button>
                    <Button
                        variant="destructive"
                        onClick={() => {
                            const target = over.share;
                            setOver(null);
                            void stop(target);
                        }}
                    >
                        Stop sharing
                    </Button>
                </DialogFooter>
            </>
        );

    return (
        <>
            <DialogHeader>
                <DialogTitle>Who can open this?</DialogTitle>
                <DialogDescription className="wrap-anywhere">{displayName(node)}</DialogDescription>
            </DialogHeader>
            {/* In a family folder a share belongs to the family: its managers see every one. */}
            {inFamily && (
                <p className="text-[13px] text-muted-foreground">
                    Your family can see what you share.
                </p>
            )}
            {shownPlan && (
                <div className="flex flex-col gap-1" aria-busy={cleaning}>
                    <div className="flex min-h-11 items-center gap-2.5">
                        <Checkbox
                            id={cleanId}
                            checked={clean}
                            disabled={busy}
                            onCheckedChange={(value) => setClean(value === true)}
                        />
                        <label htmlFor={cleanId} className="text-sm select-none">
                            Remove location and camera details
                        </label>
                    </div>
                    {clean && shownPlan.replaceable && (
                        <RadioGroup
                            value={cleanMode}
                            onValueChange={(value) => setCleanMode(value as CleanMode)}
                            aria-label="How to share it without them"
                            disabled={busy}
                            className="flex-col items-start gap-0 pl-7"
                        >
                            <RadioItem value="copy">Save as a new file</RadioItem>
                            <RadioItem value="replace">Replace and delete the original</RadioItem>
                        </RadioGroup>
                    )}
                    {clean &&
                        shownPlan.format &&
                        (!shownPlan.replaceable || cleanMode === 'copy') && (
                            <p className="pl-7 text-[13px] text-muted-foreground wrap-anywhere">
                                {`You share a copy, “${cleanedName(node.name, shownPlan.format)}”, saved beside the original.`}
                            </p>
                        )}
                    {cleaning && (
                        <output className="block pl-7 text-[13px] text-muted-foreground">
                            Removing location and camera details
                        </output>
                    )}
                </div>
            )}
            {chosen ? (
                <div className="flex flex-col gap-5">
                    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-rule p-3">
                        <PersonAvatar name={chosen.name} seed={chosen.userId} />
                        <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate text-[15px] font-medium">{chosen.name}</span>
                            <span className="truncate text-[13px] text-muted-foreground">
                                {chosen.email}
                            </span>
                            {vouchLine(chosen) && (
                                <span
                                    data-vouched
                                    className="truncate text-[13px] text-muted-foreground"
                                >
                                    {vouchLine(chosen)}
                                </span>
                            )}
                        </span>
                        <RoleSelect
                            value={role}
                            onChange={setRole}
                            label={`What ${chosen.name} can do`}
                            className="max-sm:order-last max-sm:w-full"
                        />
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label="Choose someone else"
                            title="Choose someone else"
                            onClick={() => setChosen(null)}
                        >
                            <XIcon />
                        </Button>
                    </div>
                    {backup && (
                        <p className="text-sm">
                            {backsUp(backup.folders)}{' '}
                            {calledBy({ contact: chosen.name, email: chosen.email }, firstName)}{' '}
                            will see new photos too.
                        </p>
                    )}
                    {error && (
                        <p role="alert" className="text-[13px] text-destructive">
                            {error}
                        </p>
                    )}
                    <div className="flex justify-end">
                        <Button
                            disabled={pending !== null || creating || reading}
                            onClick={() =>
                                submit({ kind: 'share', pin: chosen, role, choice: choiceNow() })
                            }
                        >
                            {pending === 'share' ? 'Sharing…' : 'Share'}
                        </Button>
                    </div>
                </div>
            ) : (
                <>
                    <PeopleField
                        loading={settings.isPending}
                        busy={pending === 'share' || creating}
                        held={reading}
                        contacts={choices}
                        anyContacts={contacts.length > 0}
                        role={role}
                        onRole={setRole}
                        onPick={setChosen}
                        onAdd={(email) => submit({ kind: 'new', email, role, choice: choiceNow() })}
                    />
                    {error && (
                        <p role="alert" className="text-[13px] text-destructive">
                            {error}
                        </p>
                    )}
                </>
            )}

            <div className="flex flex-col">
                <div className="flex h-16 items-center gap-3 border-b border-rule last:border-0">
                    <PersonAvatar name={me?.name ?? 'You'} seed={userId} />
                    <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[15px] font-medium">
                            {me?.name ? `${me.name} (you)` : 'You'}
                        </span>
                        {me?.email && (
                            <span className="truncate text-[13px] text-muted-foreground">
                                {me.email}
                            </span>
                        )}
                    </span>
                    {/* A family item is the family's, not the sharer's (family sharing, decision 3). */}
                    <span className="pr-3 text-sm text-muted-foreground">
                        {area ? 'Family member' : 'Owner'}
                    </span>
                </div>
                {area && (
                    <div
                        className="flex h-16 items-center gap-3 border-b border-rule last:border-0"
                        data-family-row
                    >
                        <PersonAvatar name={area.family} seed={area.groupId} />
                        <span className="min-w-0 flex-1 truncate text-[15px] font-medium">
                            Everyone in {area.family}
                        </span>
                        <span className="pr-3 text-sm text-muted-foreground">Family</span>
                    </div>
                )}
                {shares.isError && (
                    <p role="alert" className="py-3 text-[13px] text-destructive">
                        {driveError(shares.error)}
                    </p>
                )}
                {shares.data?.map((entry) => (
                    <PersonRow
                        key={entry.id}
                        userId={userId}
                        entry={entry}
                        pin={settings.data?.settings.contacts[entry.grantee.id] ?? null}
                        disabled={pending !== null}
                        mayChange={sharers.mayChange(entry.sharedById)}
                        mayEnd={sharers.mayEnd(entry.sharedById)}
                        onRole={(next) => void changeRole(entry, next)}
                        onCheck={() =>
                            setOver({
                                kind: 'flow',
                                start: {
                                    kind: 'check',
                                    person: {
                                        email: entry.grantee.email,
                                        name: entry.grantee.name,
                                    },
                                },
                            })
                        }
                        onStop={() => setOver({ kind: 'stop', share: entry })}
                        onReview={(change) =>
                            setOver({ kind: 'flow', start: { kind: 'changed', change } })
                        }
                    />
                ))}
            </div>

            <LinksSection
                node={node}
                made={made}
                creating={creating}
                busy={pending !== null || cleaning}
                held={reading}
                onCreate={() =>
                    addLinks.offered
                        ? setOver({ kind: 'new-link' })
                        : submit({ kind: 'link', choice: choiceNow() })
                }
                addLinks={addLinks}
                setOver={setOver}
                turningOff={pending}
                onOptions={(link) => setOver({ kind: 'link-options', link })}
                onTurnOff={(link) => setOver({ kind: 'link-off', link, from: 'sheet' })}
            />

            <DialogFooter>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                    Done
                </Button>
            </DialogFooter>
        </>
    );
}

/*
 * Someone the item is shared with: what they can do, Check it's Maya, Stop
 * sharing. The keys HushOS serves for them now are looked up as the sheet
 * opens (the share sheet is one of the places a change is met, 2.4): an
 * account that changed reads so on its second line, with Review, and its role
 * waits until then. No verification text otherwise.
 */
function PersonRow({
    userId,
    entry,
    pin,
    disabled,
    mayChange,
    mayEnd,
    onRole,
    onCheck,
    onStop,
    onReview,
}: {
    userId: string;
    entry: ShareView;
    pin: Pin | null;
    disabled: boolean;
    /* What they can do is this person's to change, and to stop (useLinkFamily). */
    mayChange: boolean;
    mayEnd: boolean;
    onRole: (role: ShareRole) => void;
    onCheck: () => void;
    onStop: () => void;
    onReview: (change: AccountChange) => void;
}) {
    const standing = useQuery({
        queryKey: ['contacts', 'sharee', userId, entry.grantee.id],
        queryFn: () => shareeStanding(userId, pin!),
        enabled: pin !== null,
        staleTime: 60_000,
        retry: false,
    });
    const change =
        accountChangeOf(userId, entry.grantee.id) ??
        (standing.data === 'changed' && pin
            ? { contactId: pin.userId, name: pin.name, email: pin.email }
            : null);
    const first = firstName(entry.grantee.name);
    // Somebody who may not change it is shown only what it is.
    const roles = mayChange ? ROLES : ROLES.filter((role) => role.value === entry.role);
    return (
        <div
            data-share={entry.grantee.email}
            data-suite={entry.suite}
            data-standing={change ? 'changed' : undefined}
            className="flex h-16 items-center gap-3 border-b border-rule last:border-0"
        >
            <PersonAvatar name={entry.grantee.name} seed={entry.grantee.id} />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[15px] font-medium">{entry.grantee.name}</span>
                {change ? (
                    <span className="truncate text-[13px] text-muted-foreground">
                        {first}’s account changed ·{' '}
                        <Button
                            variant="link"
                            className="text-[13px] font-semibold"
                            onClick={() => onReview(change)}
                        >
                            Review
                        </Button>
                    </span>
                ) : (
                    <span className="truncate text-[13px] text-muted-foreground">
                        {entry.grantee.email}
                    </span>
                )}
            </span>
            {!pin && !mayChange && !mayEnd ? (
                <span className="pr-3 text-sm text-muted-foreground">{roles[0]?.label}</span>
            ) : (
                <Select<string>
                    value={entry.role}
                    disabled={disabled}
                    onValueChange={(value) => {
                        if (value === 'stop') onStop();
                        else if (value === 'check') onCheck();
                        else if (value) onRole(value as ShareRole);
                    }}
                    items={[
                        ...ROLES,
                        { value: 'check', label: `Check it’s ${first}` },
                        { value: 'stop', label: 'Stop sharing' },
                    ]}
                >
                    <SelectTrigger
                        className="h-9 w-[128px] pointer-coarse:h-11"
                        aria-label={`What ${entry.grantee.name} can do`}
                    >
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {roles.map((option) => (
                            <SelectItem
                                key={option.value}
                                value={option.value}
                                disabled={(!pin || change !== null) && option.value !== entry.role}
                            >
                                {option.label}
                            </SelectItem>
                        ))}
                        {(pin || mayEnd) && <SelectSeparator />}
                        {pin && <SelectItem value="check">Check it’s {first}</SelectItem>}
                        {mayEnd && (
                            <SelectItem
                                value="stop"
                                className="text-destructive data-highlighted:text-destructive"
                            >
                                Stop sharing
                            </SelectItem>
                        )}
                    </SelectContent>
                </Select>
            )}
        </div>
    );
}

function RoleSelect({
    value,
    onChange,
    label,
    className,
}: {
    value: ShareRole;
    onChange: (role: ShareRole) => void;
    label: string;
    className?: string;
}) {
    return (
        <Select
            value={value}
            onValueChange={(next) => next && onChange(next as ShareRole)}
            items={ROLES}
        >
            <SelectTrigger
                className={cn('h-9 w-[128px] pointer-coarse:h-11', className)}
                aria-label={label}
            >
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                {ROLES.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                        {option.label}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

/*
 * The field to add someone: type a name or an email, pick from your contacts as you
 * type, or add someone new by their email without leaving. Arrows and Enter work.
 */
function PeopleField({
    loading,
    busy,
    held,
    contacts,
    anyContacts,
    role,
    onRole,
    onPick,
    onAdd,
}: {
    loading: boolean;
    busy: boolean;
    /* What letting somebody in means isn't known yet: nobody is added meanwhile. */
    held: boolean;
    contacts: Pin[];
    anyContacts: boolean;
    /* What whoever is chosen here can do, picked beside the field before anything is shared. */
    role: ShareRole;
    onRole: (role: ShareRole) => void;
    onPick: (contact: Pin) => void;
    onAdd: (email: string) => void;
}) {
    const id = useId();
    const [query, setQuery] = useState('');
    const [open, setOpen] = useState(false);
    const typed = query.trim();
    const isEmail = EMAIL.test(typed);
    // A pin taken on a family's word never matches a typed address: its name and address are the
    // server's, so someone typed by email is always added as their own (decision D10).
    const known = contacts.some(
        (contact) => !familyWord(contact) && contact.email.toLowerCase() === typed.toLowerCase(),
    );
    const matches = contacts.filter((contact) =>
        `${contact.name} ${contact.email}`.toLowerCase().includes(typed.toLowerCase()),
    );
    // On a phone the picker has a line of its own under the field, so the field's placeholder
    // fits; the list of matches then opens under the field. Wider, the picker sits beside the
    // field and the list opens under both, so a long address fits.
    return (
        <div className="flex flex-col gap-2 sm:relative sm:flex-row sm:items-center">
            <CommandPrimitive
                label="Add people"
                shouldFilter={false}
                className="relative min-w-0 flex-1 sm:static"
                onKeyDown={(event) => {
                    if (event.key === 'Escape' && open) {
                        // Closes the list, not the dialog.
                        event.stopPropagation();
                        setOpen(false);
                    }
                }}
            >
                <div className="flex h-11 items-center gap-2.5 rounded-md border border-input bg-card px-3 focus-within:outline-2 focus-within:outline-solid focus-within:-outline-offset-1 focus-within:outline-ring">
                    <UserPlusIcon
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                    />
                    <CommandPrimitive.Input
                        id={id}
                        value={query}
                        onValueChange={(value) => {
                            setQuery(value);
                            setOpen(true);
                        }}
                        // Opens when asked for: a click, typing, or the down arrow, never on the
                        // focus the dialog gives it when it opens.
                        onPointerDown={() => setOpen(true)}
                        onKeyDown={(event) => {
                            if (event.key === 'ArrowDown' && !open) setOpen(true);
                        }}
                        onBlur={() => setOpen(false)}
                        disabled={busy}
                        placeholder="Add a name or email"
                        aria-label="Add people"
                        className="h-full min-w-0 flex-1 bg-transparent text-base outline-none sm:text-[15px] placeholder:text-muted-foreground"
                    />
                </div>
                {open && (
                    <CommandList
                        // Pressing an item must not blur the field first, or the list would close under it.
                        onMouseDown={(event) => event.preventDefault()}
                        className="absolute inset-x-0 top-full z-20 mt-1.5 max-h-72 rounded-xl border border-border bg-popover p-1.5 shadow-overlay"
                    >
                        {loading && (
                            <p className="px-2 py-3 text-sm text-muted-foreground">
                                Opening your contacts…
                            </p>
                        )}
                        {!loading && matches.length > 0 && (
                            <CommandGroup heading={typed ? undefined : 'Your contacts'}>
                                {matches.map((contact) => (
                                    <CommandItem
                                        key={contact.userId}
                                        value={contact.userId}
                                        onSelect={() => {
                                            onPick(contact);
                                            setQuery('');
                                            setOpen(false);
                                        }}
                                        className="gap-3 py-2"
                                    >
                                        <PersonAvatar
                                            name={contact.name}
                                            seed={contact.userId}
                                            size={32}
                                        />
                                        <span className="flex min-w-0 flex-col">
                                            <span className="truncate text-sm font-medium">
                                                {contact.name}
                                            </span>
                                            <span className="truncate text-[13px] text-muted-foreground">
                                                {contact.email}
                                            </span>
                                            {vouchLine(contact) && (
                                                <span
                                                    data-vouched
                                                    className="truncate text-[13px] text-muted-foreground"
                                                >
                                                    {vouchLine(contact)}
                                                </span>
                                            )}
                                        </span>
                                    </CommandItem>
                                ))}
                            </CommandGroup>
                        )}
                        {!loading && isEmail && !known && (
                            <CommandItem
                                value={`add:${typed}`}
                                disabled={held}
                                onSelect={() => {
                                    onAdd(typed);
                                    setQuery('');
                                    setOpen(false);
                                }}
                                className="gap-3 py-2"
                            >
                                <span className="grid size-8 shrink-0 place-items-center rounded-full bg-accent text-accent-foreground">
                                    <UserPlusIcon className="size-4" aria-hidden="true" />
                                </span>
                                <span className="truncate text-sm font-medium">
                                    Share with {typed}
                                </span>
                            </CommandItem>
                        )}
                        {!loading && matches.length === 0 && !(isEmail && !known) && (
                            <p className="px-2 py-3 text-sm text-muted-foreground">
                                {!anyContacts && !typed
                                    ? 'Type their email to share with someone new.'
                                    : known
                                      ? 'They already have this.'
                                      : typed
                                        ? 'Nobody by that name yet. Type their full email.'
                                        : 'Everyone in Contacts already has this'}
                            </p>
                        )}
                    </CommandList>
                )}
            </CommandPrimitive>
            <RoleSelect
                value={role}
                onChange={onRole}
                label="What they can do"
                className="max-sm:w-full"
            />
        </div>
    );
}

/*
 * Who could already have a file of My files: the people and links on the file itself and on every
 * folder above it, as this person's own sharing says.
 */
function MyReplaceQuestion({
    node,
    onCancel,
    onAgain,
    onReplace,
}: {
    node: DriveNode;
    onCancel: () => void;
    onAgain: () => void;
    onReplace: (counted: number) => void;
}) {
    // As of when Replace was asked for: another of this person's devices may have shared it since the
    // sheet, or the list behind it, last read who has it.
    const [asked] = useState(() => Date.now());
    const mine = useQuery({ ...mySharingQueryOptions, ...ASK_AGAIN });
    const shares = useQuery({
        queryKey: [...driveKeys.all, 'shares', node.id],
        queryFn: () => clientFor(node.workspaceId).nodeShares(node),
        ...ASK_AGAIN,
    });
    const links = useQuery({
        queryKey: [...driveKeys.all, 'links', node.id],
        queryFn: () => clientFor(node.workspaceId).nodeLinks(node),
        ...ASK_AGAIN,
    });
    const listing = useQuery({
        ...folderQueryOptions(node.parentId!, node.workspaceId),
        ...ASK_AGAIN,
    });
    // Every answer it needs, or what is still to come: an unanswered lookup is never "nobody".
    const answers = [mine, shares, links, listing].map((query) => answerSince(query, asked));
    const loading = answers.includes('loading');
    const unknown = answers.includes('missing');
    // One that failed names nobody from an older answer: they may not have had it since.
    const listed = dataSince(listing, asked);
    const above = listed ? [listed.folder, ...listed.ancestors] : [];
    const index = accessIndex(dataSince(mine, asked) ?? { shares: [], links: [] });
    // The file's own people and links, then every folder above's, once each (the image editor's
    // own merge, who-can-open.ts).
    const merged = mergeAccess([
        {
            people: (dataSince(shares, asked) ?? []).map((share) => share.grantee),
            links: dataSince(links, asked)?.length ?? 0,
        },
        ...above.map((folder) => index.get(folder.id)),
    ]);
    const names = merged.kind === 'known' ? merged.people.map((person) => person.name) : [];
    const linked = merged.kind === 'known' && merged.links > 0;
    return (
        <ReplaceQuestion
            node={node}
            loading={loading}
            unknown={unknown}
            already={alreadyOpened(names, linked)}
            onCancel={onCancel}
            onAgain={onAgain}
            onReplace={onReplace}
        />
    );
}

/*
 * Who could already have a family folder's file: everyone in the family, and whoever it or a folder
 * above it is shared with, by any member, with the links on them (one past its end date too: it
 * opened until then). This person's own sharing knows none of the others' (useFamilyGrants does).
 */
function FamilyReplaceQuestion({
    node,
    family,
    onCancel,
    onAgain,
    onReplace,
}: {
    node: DriveNode;
    /* The family's name; null where the page doesn't know it (a share opened from Shared by me). */
    family: string | null;
    onCancel: () => void;
    onAgain: () => void;
    onReplace: (counted: number) => void;
}) {
    // As of when Replace was asked for, never what Info or the sheet read before.
    const [asked] = useState(() => Date.now());
    const grants = useFamilyGrants(node, asked);
    const merged = mergeAccess(
        grants.path.map((at) => ({
            people: at.shares.map((share) => share.grantee),
            links: at.links.length,
        })),
    );
    const names = merged.kind === 'known' ? merged.people.map((person) => person.name) : [];
    const everyone = family ? `Everyone in ${family}` : 'Everyone in your family';
    return (
        <ReplaceQuestion
            node={node}
            loading={grants.loading}
            unknown={grants.missing}
            already={alreadyOpened(names, merged.kind === 'known' && merged.links > 0, everyone)}
            onCancel={onCancel}
            onAgain={onAgain}
            onReplace={onReplace}
        />
    );
}

/*
 * "Replace “IMG_0001.jpg” and delete the original?" (docs/editing-design.md, section 2,
 * "Redaction", which Remove location and camera details shares): what is lost, and who could
 * already have opened or kept it.
 */
function ReplaceQuestion({
    node,
    loading,
    unknown,
    already,
    onCancel,
    onAgain,
    onReplace,
}: {
    node: DriveNode;
    /* An answer it needs is still to come: an unanswered lookup is never "nobody". */
    loading: boolean;
    /* Some of who has it couldn't be read. */
    unknown: boolean;
    /* Those it knows of, in a sentence (alreadyOpened); empty for nobody. */
    already: string;
    onCancel: () => void;
    onAgain: () => void;
    onReplace: (counted: number) => void;
}) {
    // What may be deleted is what is there as this opens: read once, and never again while it is up. Without an
    // answer nothing could be deleted, so nothing is replaced either.
    const [opening] = useState(() => ++openings);
    const history = useQuery({
        queryKey: ['replace-counted', node.id, opening],
        queryFn: () => clientFor(node.workspaceId).historyNow(node),
        staleTime: 'static',
        gcTime: 0,
        retry: false,
        networkMode: 'always',
    });
    const counted = history.data?.versionChanges;
    const who = loading
        ? 'Checking who could already have it.'
        : unknown
          ? `HushOS couldn’t check who else could already have it.${already ? ` ${already}` : ''}`
          : already;
    return (
        <>
            <DialogHeader>
                <DialogTitle className="wrap-anywhere">
                    Replace “{node.name}” and delete the original?
                </DialogTitle>
                <DialogDescription>
                    The original and its earlier versions are deleted for good.
                    {who ? ` ${who}` : ''}
                </DialogDescription>
            </DialogHeader>
            {!history.isPending && counted === undefined && (
                <div className="flex flex-wrap items-center gap-3" role="alert">
                    <p className="text-[13px] text-destructive">
                        Couldn’t check its earlier versions.
                    </p>
                    <Button variant="outline" size="sm" onClick={onAgain}>
                        Try again
                    </Button>
                </div>
            )}
            <DialogFooter>
                <Button variant="outline" onClick={onCancel}>
                    Cancel
                </Button>
                <Button
                    variant="destructive"
                    disabled={loading || counted === undefined}
                    onClick={() => counted !== undefined && onReplace(counted)}
                >
                    Replace and delete
                </Button>
            </DialogFooter>
        </>
    );
}

/*
 * "Maya Lee, Sam Park and anyone with a link could already have opened or kept it." A family counts
 * as one name, first, and is never among the "others".
 */
export function alreadyOpened(names: readonly string[], linked: boolean, family?: string) {
    const all = family ? [family, ...names] : names;
    const shown = all.length <= 3 ? [...all] : [...all.slice(0, 2), `${all.length - 2} others`];
    const parts = [...shown, ...(linked ? ['anyone with a link'] : [])];
    if (parts.length === 0) return '';
    const subject =
        parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
    return `${subject} could already have opened or kept it.`;
}

/*
 * Links anyone can open. An item can have several, each with its own password,
 * end date and count of opens, so one can be turned off without breaking the
 * others. Each is a row: copy it, show it as a QR code, change its password and
 * end date, or turn it off.
 */
function LinksSection({
    node,
    made,
    creating,
    busy,
    held,
    onCreate,
    turningOff,
    onOptions,
    onTurnOff,
    addLinks,
    setOver,
}: {
    node: DriveNode;
    /* Addresses of links made here, known without asking the server to rebuild them. */
    made: Made;
    creating: boolean;
    /*
     * Something else is under way (a share, a role, a share or link being stopped) or being
     * cleaned: no new link meanwhile, as submit would drop the press.
     */
    busy: boolean;
    /* What a link means isn't known yet: none is made meanwhile. */
    held: boolean;
    onCreate: () => void;
    /* The id of the link being turned off, while it is. */
    turningOff: string | null;
    /* Password and end date, and "Turn off this link?": each in the sheet's own place. */
    onOptions: (link: LinkView) => void;
    onTurnOff: (link: LinkView) => void;
    /*
     * Whether links that let people add files are offered here (add-link.tsx), each with steps of its
     * own. No link is made before that is known: it would be one to view, unasked.
     */
    addLinks: ReturnType<typeof useAddLinksOffered>;
    setOver: (over: Over) => void;
}) {
    const { offered } = addLinks;
    const { mayEnd } = useLinkFamily(node);
    const linksKey = [...driveKeys.all, 'links', node.id];
    const links = useQuery({
        queryKey: linksKey,
        queryFn: () => clientFor(node.workspaceId).nodeLinks(node),
        staleTime: 0,
    });
    // In the order they were made, so a new link lands at the foot and nothing above it moves.
    const list = links.data ?? [];
    const adding = useFolderAddLinks(node, offered);
    const ended = useEndedRows(node, adding.data ? endedOf(adding.data) : []);
    const rows = list.length + (adding.data?.links.length ?? 0) + ended.length;
    const failed = links.error ?? adding.error;

    return (
        <section aria-label="Links" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
                <h3 className="text-[15px] font-bold">Links</h3>
                <Button
                    variant="outline"
                    size="sm"
                    disabled={
                        creating ||
                        busy ||
                        held ||
                        offered === undefined ||
                        links.isPending ||
                        adding.isLoading
                    }
                    onClick={onCreate}
                >
                    <Link2Icon />
                    {creating ? 'Making…' : 'New link'}
                </Button>
            </div>
            {failed && (
                <p role="alert" className="text-[13px] text-destructive">
                    {driveError(failed)}
                </p>
            )}
            {addLinks.failed && (
                <div className="flex flex-wrap items-center gap-3" role="alert">
                    <p className="text-[13px] text-destructive">
                        Couldn’t check which links this folder can have.
                    </p>
                    <Button variant="outline" size="sm" onClick={addLinks.retry}>
                        Try again
                    </Button>
                </div>
            )}
            {links.data && (offered === false || adding.data) && rows === 0 && (
                <div className="rounded-xl bg-muted p-4">
                    <p className="text-sm text-muted-foreground">
                        No links yet.
                        {offered ? '' : ` Anyone with a link can view “${node.name}”.`}
                    </p>
                </div>
            )}
            {rows > 0 && (
                <ul className="flex flex-col divide-y divide-rule rounded-xl border border-rule">
                    {list.map((link) => (
                        <LinkCard
                            key={link.id}
                            node={node}
                            link={link}
                            url={made[link.id] ?? null}
                            address={() =>
                                clientFor(node.workspaceId).linkUrl(
                                    node,
                                    link,
                                    window.location.origin,
                                )
                            }
                            heading="Anyone with the link can view"
                            detail={`${list.length > 1 ? `Made ${formatWhen(link.createdAt, { lower: true })} · ` : ''}${describeLink(link)}`}
                            does="view"
                            optionsLabel="Password and end date"
                            turningOff={turningOff === link.id}
                            onOptions={mayEnd(link.sharedById) ? () => onOptions(link) : null}
                            onTurnOff={mayEnd(link.sharedById) ? () => onTurnOff(link) : null}
                        />
                    ))}
                    {adding.data?.links.map((entry) => (
                        <AddLinkCard
                            key={entry.link.id}
                            node={node}
                            entry={entry}
                            among={adding.data!.links}
                            url={made[entry.link.id] ?? null}
                            turningOff={turningOff === entry.link.id}
                            onOptions={() => setOver({ kind: 'add-link-options', entry })}
                            onNewAddress={() => setOver({ kind: 'new-address', entry })}
                            onTurnOff={() =>
                                setOver({
                                    kind: 'add-link-off',
                                    shown: entry.link,
                                })
                            }
                        />
                    ))}
                    {ended.map((row) => (
                        <EndedAddLinkRow
                            key={row.undo.linkId}
                            row={row}
                            working={turningOff === row.undo.linkId}
                            onUndo={() =>
                                setOver({
                                    kind: 'add-link-off',
                                    shown: row.undo,
                                })
                            }
                        />
                    ))}
                </ul>
            )}
        </section>
    );
}

/*
 * One that lets people add files. In a family folder another member's is only named, and a manager may hand out
 * its address and turn it off.
 */
function AddLinkCard({
    node,
    entry,
    among,
    url,
    turningOff,
    onOptions,
    onNewAddress,
    onTurnOff,
}: {
    node: DriveNode;
    entry: TitledAddLink;
    /* All the folder has, itself included: what it is told apart from. */
    among: readonly TitledAddLink[];
    url: string | null;
    turningOff: boolean;
    onOptions: () => void;
    onNewAddress: () => void;
    onTurnOff: () => void;
}) {
    const { link, title } = entry;
    const { inFamily, manager, nameOf } = useLinkFamily(node);
    const keeping = useKeepLink(node.workspaceId);
    const decides = inFamily && Boolean(manager);
    const shut = takesNothing(link);
    return (
        <LinkCard
            node={node}
            link={link}
            url={url}
            address={() =>
                clientFor(node.workspaceId).addLinkUrl(
                    node.workspaceId,
                    link,
                    window.location.origin,
                )
            }
            heading={title || 'Anyone with the link can add files'}
            detail={describeAddLink(link, Boolean(title), {
                by: link.maker ? null : nameOf(link.madeById),
                decides,
                ...tellApart(entry, among),
            })}
            does="add files to"
            optionsLabel="Change link"
            turningOff={turningOff}
            onOptions={link.maker || link.manage ? onOptions : null}
            onTurnOff={link.maker || manager ? onTurnOff : null}
            onNewAddress={decides ? onNewAddress : null}
            // One nobody can open any more can only have a new address.
            onKeep={
                decides && shut && link.choice?.after !== 'lost'
                    ? () => void keeping.keep(link)
                    : null
            }
            shut={decides && shut}
            working={keeping.working}
            shown={(link.maker !== null || Boolean(manager)) && !shut}
        />
    );
}

/* One link as a row: what it does, how it's been used, Copy link, and the rest in a menu. */
function LinkCard({
    node,
    link,
    url,
    address: rebuild,
    heading,
    detail,
    does,
    optionsLabel,
    turningOff,
    onOptions,
    onTurnOff,
    onNewAddress = null,
    onKeep = null,
    shut = false,
    working: answering = false,
    shown = true,
}: {
    node: DriveNode;
    link: { id: string; expiresAt: string | null; hasPassword: boolean };
    /* Its address, when it was made here and so is already known. */
    url: string | null;
    /* Rebuilds it on this device; null for a link too old to show. */
    address: () => Promise<string | null>;
    heading: string;
    detail: string;
    /* What whoever has it can do, before the item's name. */
    does: 'view' | 'add files to';
    optionsLabel: string;
    turningOff: boolean;
    /* Each null where this person may not. */
    onOptions: (() => void) | null;
    onTurnOff: (() => void) | null;
    onNewAddress?: (() => void) | null;
    /* It takes nothing until this person has chosen: Keep, or where that can't be a new address, in Copy link's place. */
    shut?: boolean;
    onKeep?: (() => void) | null;
    working?: boolean;
    /* Its address can be shown. */
    shown?: boolean;
}) {
    const [working, setWorking] = useState(false);
    const busy = working || turningOff || answering;
    const first = onKeep
        ? { label: 'Keep', act: onKeep }
        : onNewAddress && { label: 'New address', act: onNewAddress };
    const [copied, setCopied] = useState(false);
    const [qr, setQr] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const qrNote = useId();

    async function address() {
        if (url) return url;
        const value = await rebuild();
        if (!value)
            throw new Error(
                'This link is too old to show. Turn it off and make a new one to copy it.',
            );
        return value;
    }
    async function copy() {
        setWorking(true);
        try {
            await copySecret(await address());
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
            cue('success', { volume: 0.4 });
            toast.add({
                type: 'success',
                title: 'Link copied',
                description: link.expiresAt
                    ? `Anyone with it can ${does} “${node.name}” until ${formatDay(link.expiresAt)}.`
                    : `Anyone with it can ${does} “${node.name}”.`,
            });
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t copy the link',
                description: driveError(cause),
            });
        } finally {
            setWorking(false);
        }
    }
    async function toggleQr() {
        if (qr) {
            setQr(null);
            return;
        }
        setWorking(true);
        try {
            setQr(await address());
        } catch (cause) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t show the code',
                description: driveError(cause),
            });
        } finally {
            setWorking(false);
        }
    }
    /*
     * The code as a PNG, to print or put on a slide. The image is the link, key and
     * all, so the note beside the button says so; the file is named after the item,
     * on the person's own device. (The phones show the code but offer no file.)
     */
    async function saveQr() {
        if (!qr || saving) return;
        setSaving(true);
        // Async, so a canvas the browser cannot draw (no roundRect) rejects instead of throwing,
        // and the button is free again whatever happened.
        const image = await shareQrImage(qr)
            .catch(() => null)
            .finally(() => setSaving(false));
        if (!image) {
            cue('error');
            toast.add({
                type: 'error',
                title: 'Couldn’t download the QR code',
                description: 'Try again, or use Copy link instead.',
            });
            return;
        }
        saveBlob(image, `${safeFileName(node.name)} QR code.png`);
        cue('success', { volume: 0.4 });
    }
    return (
        <li data-link={link.id} className="flex flex-col gap-3 px-3 py-2.5">
            <div className="flex items-center gap-3">
                {/* The blue link icon marks "anyone with the link"; the colour stays on the icon, not the whole row. */}
                <Link2Icon
                    className="size-[18px] shrink-0 text-primary"
                    strokeWidth={2.2}
                    aria-hidden="true"
                />
                <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm font-semibold wrap-anywhere max-sm:line-clamp-2 sm:truncate">
                        {heading}
                    </span>
                    <span
                        className={cn(
                            'text-[13px] text-muted-foreground',
                            does === 'view' ? 'sm:truncate' : 'sm:line-clamp-2',
                        )}
                    >
                        {detail}
                    </span>
                </span>
                {shown && (
                    <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        data-url={url ?? undefined}
                        title={copied ? 'Copied' : 'Copy link'}
                        onClick={() => void copy()}
                    >
                        {copied ? <CheckIcon /> : <CopyIcon />}
                        <span className="max-sm:sr-only">{copied ? 'Copied' : 'Copy link'}</span>
                    </Button>
                )}
                {shut && first && (
                    <Button variant="outline" size="sm" disabled={busy} onClick={first.act}>
                        {first.label}
                    </Button>
                )}
                {(shown || onOptions || onTurnOff) && (
                    <DropdownMenu>
                        <DropdownMenuTrigger
                            render={
                                <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label="More for this link"
                                    title="More for this link"
                                    disabled={busy}
                                />
                            }
                        >
                            <EllipsisIcon />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-auto min-w-52">
                            {onOptions && (
                                <DropdownMenuItem onClick={onOptions}>
                                    <KeyRoundIcon aria-hidden="true" />
                                    {optionsLabel}
                                </DropdownMenuItem>
                            )}
                            {shown && (
                                <DropdownMenuItem onClick={() => void toggleQr()}>
                                    <QrCodeIcon aria-hidden="true" />
                                    {qr ? 'Hide QR code' : 'Show as QR code'}
                                </DropdownMenuItem>
                            )}
                            {onNewAddress && !(shut && !onKeep) && (
                                <DropdownMenuItem onClick={onNewAddress}>
                                    <RefreshCwIcon aria-hidden="true" />
                                    New address
                                </DropdownMenuItem>
                            )}
                            {(shown || onOptions) && onTurnOff && <DropdownMenuSeparator />}
                            {onTurnOff && (
                                <DropdownMenuItem variant="destructive" onClick={onTurnOff}>
                                    <Link2OffIcon aria-hidden="true" />
                                    Turn off link
                                </DropdownMenuItem>
                            )}
                        </DropdownMenuContent>
                    </DropdownMenu>
                )}
            </div>
            {qr && (
                <div className="flex flex-col items-center gap-2 rounded-xl bg-muted p-4">
                    <QrCode value={qr} kind="share" title={`Link to ${node.name}`} />
                    <p id={qrNote} className="text-center text-[13px] text-muted-foreground">
                        Whoever scans it, or a saved copy, can {does === 'view' ? 'open' : does} “
                        {node.name}”{link.hasPassword ? ' with the password' : ''} until the link
                        ends.
                    </p>
                    <Button
                        variant="outline"
                        disabled={saving}
                        aria-describedby={qrNote}
                        onClick={() => void saveQr()}
                    >
                        <DownloadIcon aria-hidden="true" />
                        Download QR code
                    </Button>
                </div>
            )}
        </li>
    );
}
