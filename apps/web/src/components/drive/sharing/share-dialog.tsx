import type { LinkView, ShareRole, ShareView } from '@hushos/drive/api';
import { GrantUnrecordedError, type DriveNode } from '@hushos/drive/client';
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
    UserPlusIcon,
    XIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { useEffect, useId, useRef, useState } from 'react';
import { ContactFlow, type FlowStart } from '@/components/drive/sharing/contact-flow';
import { useDrive } from '@/components/drive/drive-shell';
import { describeLink, LinkOptionsForm } from '@/components/drive/sharing/link-row';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { QrCode, shareQrImage } from '@/components/marks/qr-code';
import { safeFileName, saveBlob } from '@/lib/platform/save-file';
import { Button } from '@/components/ui/button';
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
import { afterContactAdded } from '@/lib/trust/integrity';
import {
    displayName,
    driveClient,
    driveError,
    driveKeys,
    folderQueryOptions,
    formatDay,
    mySharingQueryOptions,
    formatWhen,
} from '@/lib/drive/drive';
import { useAccessIndex } from '@/components/drive/sharing/access';
import { currentNode, rotateAfterRevoke } from '@/lib/drive/rotation';
import { sessionQueryOptions } from '@/lib/auth/session';
import { cue } from '@/lib/platform/sounds';
import { copySecret } from '@/lib/platform/clipboard';
import { cleanedName, cleanPlan, type CleanMode } from '@/lib/images/clean-plan';
import type { Cleaned } from '@/lib/images/clean-copy';
import { mergeAccess } from '@/lib/images/who-can-open';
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
type ReplaceAct = Exclude<Interrupted, { kind: 'role' }> | { kind: 'link'; choice: CleanChoice };
/* Addresses of links made here, known without asking the server to rebuild them. */
type Made = Record<string, string>;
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
    | { kind: 'replace'; act: ReplaceAct };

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
    const { userId } = useDrive();
    const queryClient = useQueryClient();
    const me = useQuery(sessionQueryOptions).data;
    const settings = useQuery(settingsQueryOptions(userId));
    const sharesKey = [...driveKeys.all, 'shares', node.id];
    const shares = useQuery({
        queryKey: sharesKey,
        queryFn: () => driveClient.nodeShares(node),
        staleTime: 0,
    });
    useAccountChanges();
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
    const plan = cleanPlan(node);
    const [clean, setClean] = useState(false);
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
    useEffect(() => {
        const running = operations.current;
        return () => {
            for (const operation of running) operation.abort(new ToolCancelled());
        };
    }, []);
    function begin(choice: CleanChoice) {
        const operation = new AbortController();
        if (choice !== 'off') operations.current.add(operation);
        return {
            signal: operation.signal,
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
    const choiceNow = (): CleanChoice =>
        plan === null || !clean
            ? 'off'
            : plan.replaceable && cleanMode === 'replace'
              ? 'replace'
              : 'copy';
    const busy = pending !== null || creating || cleaning;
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
    const refresh = () => queryClient.invalidateQueries({ queryKey: sharesKey });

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
     * replacement only once "Replace and delete the original?" was answered.
     */
    function submit(act: ReplaceAct, confirmed = false) {
        if (busy && !confirmed) return;
        if (act.choice === 'replace' && !confirmed) {
            setOver({ kind: 'replace', act });
            return;
        }
        if (act.kind === 'share') void share(act.pin, act.role, act.choice);
        else if (act.kind === 'new') void shareWithNew(act.email, act.role, act.choice);
        else void createLink(act.choice);
    }

    /*
     * What a share or a new link goes to: the item itself, or, as `choice` says, its cleaned copy or
     * the original replaced. `grant` runs on it with the cleaned version, which the server holds the
     * grant to; when it fails the copy is deleted again, and a copy that may still be there is said.
     * Resolves with what was shared; throws ToolCancelled once the sheet closed, at any step.
     */
    async function onTarget(
        choice: CleanChoice,
        operation: Operation,
        grant: (target: DriveNode, versionId: string | undefined) => Promise<void>,
    ) {
        operation.check();
        if (choice === 'off') {
            await grant(node, undefined);
            return node;
        }
        if (!openedVersion) throw new Error('This file has no content yet.');
        setCleaning(true);
        let cleaned: Cleaned;
        try {
            const { cleanForSharing } = await import('@/lib/images/clean-copy');
            operation.check();
            cleaned = await cleanForSharing(queryClient, {
                node,
                mode: choice,
                startedFrom: openedVersion,
                signal: operation.signal,
            });
        } finally {
            setCleaning(false);
        }
        try {
            if (choice === 'replace')
                await Promise.all([
                    queryClient.invalidateQueries({ queryKey: driveKeys.versions(node.id) }),
                    queryClient.invalidateQueries({ queryKey: driveKeys.folder(node.parentId!) }),
                ]);
            operation.check();
            await grant(cleaned.node, cleaned.versionId);
        } catch (cause) {
            const stopped = await cleaned.drop();
            // A copy its clean-up couldn't remove is said, with what to do, never left unmentioned.
            if (stopped?.cleanup === 'left' && !(cause instanceof ToolCancelled))
                throw new Error(`${driveError(cause)} ${stopped.message}`);
            throw cause;
        }
        await cleaned.keep();
        // Done once: the next share from this sheet is of the item as it is now, unless asked again.
        setClean(false);
        await queryClient.invalidateQueries({ queryKey: driveKeys.folder(node.parentId!) });
        return cleaned.node;
    }
    function replaceConfirmed(act: ReplaceAct) {
        setOver(null);
        submit(act, true);
    }
    /* A clean stopped by the sheet closing says nothing; any other failure is the sheet's error. */
    const quiet = (cause: unknown) => cause instanceof ToolCancelled;
    /*
     * A grant the server made counts as made, also when noting it in the settings failed after: what
     * it went to (a cleaned copy) is kept, and the failure is said once the share is.
     */
    async function granted(grant: Promise<unknown>) {
        try {
            await grant;
            return null;
        } catch (cause) {
            if (cause instanceof GrantUnrecordedError) return cause;
            throw cause;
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

    async function share(pin: Pin, as: ShareRole, choice: CleanChoice) {
        const operation = begin(choice);
        setPending('share');
        setError('');
        try {
            // Fresh keys, also when this runs again after Review; looked up before anything is cleaned.
            const keys = await granteeKeys(userId, pin);
            operation.check();
            // A fresh node, also when this runs again after Review.
            let note: GrantUnrecordedError | null = null;
            const target = await onTarget(choice, operation, async (item, versionId) => {
                const current = await currentNode(queryClient, item);
                operation.check();
                note = await granted(
                    driveClient.share(current, keys, as, { versionId, signal: operation.signal }),
                );
            });
            await refresh();
            await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
            // The check moved trust (a legacy pin made first-seen, a succession followed): judged again.
            if (keys.trustChanged) afterContactAdded(queryClient, pin);
            cue('success');
            toast.add({
                type: 'success',
                title: `“${target.name}” shared with ${pin.name}`,
                description:
                    as === 'editor'
                        ? `${firstName(pin.name)} can open, add and change what’s inside.`
                        : `${firstName(pin.name)} can open and download it.`,
            });
            unrecordedSaid(note);
            setChosen(null);
            setRole('viewer');
            if (target.id !== node.id) onCopy(target, made);
        } catch (cause) {
            if (reviewChange(cause, pin, { kind: 'share', pin, role: as, choice })) return;
            if (quiet(cause)) return;
            cue('error');
            setError(driveError(cause));
        } finally {
            operation.end();
            setPending(null);
        }
    }
    /* Someone new by their email (6.3): added as 6.2 adds them, and shared with, in one step. */
    async function shareWithNew(email: string, as: ShareRole, choice: CleanChoice) {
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
            let note: GrantUnrecordedError | null = null;
            const target = await onTarget(choice, operation, async (item, versionId) => {
                const current = await currentNode(queryClient, item);
                operation.check();
                note = await granted(
                    driveClient.share(current, keys, as, { versionId, signal: operation.signal }),
                );
            });
            await refresh();
            await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
            // What they wrote now reads as theirs (and, for someone already there whose pin the add
            // moved, what was shared with them is sealed to the keys it holds now).
            if (added.outcome === 'added' || added.trustChanged || keys.trustChanged)
                afterContactAdded(queryClient, pin);
            cue('success');
            toast.add({ type: 'success', title: `Shared with ${firstName(pin.name)}` });
            unrecordedSaid(note);
            setRole('viewer');
            if (target.id !== node.id) onCopy(target, made);
        } catch (cause) {
            if (
                cause instanceof AccountChangedError &&
                reviewChange(cause, { userId: cause.contactId, name: cause.person, email }, act)
            )
                return;
            if (quiet(cause)) return;
            cue('error');
            setError(driveError(cause));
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
            const current = await currentNode(queryClient, node);
            const keys = await granteeKeys(userId, pin);
            await driveClient.share(current, keys, next);
            await refresh();
            if (keys.trustChanged) afterContactAdded(queryClient, pin);
            cue('success', { volume: 0.4 });
            toast.add({
                type: 'success',
                title: `${firstName(target.grantee.name)} ${next === 'editor' ? 'can edit' : 'can view'} “${node.name}” now`,
            });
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
            await driveClient.revokeShare(node, target.id);
            await refresh();
            await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
            cue('close');
            toast.add({
                type: 'success',
                title: `${target.grantee.name} can’t open “${node.name}” any more`,
            });
            void rotateAfterRevoke(queryClient, node);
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
    const linksChanged = async () => {
        await queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'links', node.id] });
        await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
    };
    /* A link with no password and no end date, to the item or, as asked, its cleaned copy. */
    async function createLink(choice: CleanChoice) {
        const operation = begin(choice);
        setCreating(true);
        setError('');
        try {
            let address: Made = {};
            let note: GrantUnrecordedError | null = null;
            const target = await onTarget(choice, operation, async (item, versionId) => {
                const current = await currentNode(queryClient, item);
                operation.check();
                let made: Awaited<ReturnType<typeof driveClient.createLink>>;
                try {
                    made = await driveClient.createLink(
                        current,
                        { password: null, expiresAt: null },
                        { versionId, signal: operation.signal },
                    );
                } catch (cause) {
                    if (!(cause instanceof GrantUnrecordedError)) throw cause;
                    note = cause;
                    made = cause.granted as typeof made;
                }
                address = {
                    [made.link.id]: `${window.location.origin}/s/${made.token}#${made.secret}`,
                };
            });
            cue('success');
            unrecordedSaid(note);
            if (target.id !== node.id) {
                await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
                onCopy(target, address);
                return;
            }
            setMade((all) => ({ ...all, ...address }));
            await linksChanged();
        } catch (cause) {
            if (quiet(cause)) return;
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
            await driveClient.revokeLink(node, link.id);
            await linksChanged();
            cue('close');
            toast.add({
                type: 'success',
                title: 'Link turned off',
                description: `Anyone who has it can’t open “${node.name}” any more.`,
            });
            void rotateAfterRevoke(queryClient, node);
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
                        Anyone who has it can’t open “{node.name}” any more.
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
        const { act } = over;
        return (
            <ReplaceQuestion
                node={node}
                people={shares.isError ? 'unknown' : (shares.data ?? null)}
                onCancel={() => setOver(null)}
                onReplace={() => replaceConfirmed(act)}
            />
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
                        They can’t open “{node.name}” in HushOS any more, but copies they downloaded
                        stay with them.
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
            {plan && (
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
                    {clean && plan.replaceable && (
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
                    {clean && (!plan.replaceable || cleanMode === 'copy') && (
                        <p className="pl-7 text-[13px] text-muted-foreground wrap-anywhere">
                            {`What you share is a copy, “${cleanedName(node.name, plan.format)}”, beside the original.`}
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
                <div className="flex flex-col gap-2">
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
                    {error && (
                        <p role="alert" className="text-[13px] text-destructive">
                            {error}
                        </p>
                    )}
                    <div className="flex justify-end">
                        <Button
                            disabled={pending !== null || creating}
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
                    <span className="pr-3 text-sm text-muted-foreground">Owner</span>
                </div>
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
                busy={pending === 'share' || cleaning}
                onCreate={() => submit({ kind: 'link', choice: choiceNow() })}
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
    onRole,
    onCheck,
    onStop,
    onReview,
}: {
    userId: string;
    entry: ShareView;
    pin: Pin | null;
    disabled: boolean;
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
                    {ROLES.map((option) => (
                        <SelectItem
                            key={option.value}
                            value={option.value}
                            disabled={(!pin || change !== null) && option.value !== entry.role}
                        >
                            {option.label}
                        </SelectItem>
                    ))}
                    <SelectSeparator />
                    {pin && <SelectItem value="check">Check it’s {first}</SelectItem>}
                    <SelectItem
                        value="stop"
                        className="text-destructive data-highlighted:text-destructive"
                    >
                        Stop sharing
                    </SelectItem>
                </SelectContent>
            </Select>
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
    contacts,
    anyContacts,
    role,
    onRole,
    onPick,
    onAdd,
}: {
    loading: boolean;
    busy: boolean;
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
                                        ? 'No one by that name yet. Type their full email to add them.'
                                        : 'Everyone in your contacts already has this.'}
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
 * "Replace “IMG_0001.jpg” and delete the original?" (docs/editing-design.md, section 2,
 * "Redaction", which Remove location and camera details shares): what is lost, and who could
 * already have opened or kept it. Those are the people and links on the file itself and on every
 * folder above it, as far as this person's own sharing says.
 */
function ReplaceQuestion({
    node,
    people,
    onCancel,
    onReplace,
}: {
    node: DriveNode;
    /* The file's own shares: null while they load, 'unknown' when they couldn't be read. */
    people: ShareView[] | null | 'unknown';
    onCancel: () => void;
    onReplace: () => void;
}) {
    const mine = useQuery(mySharingQueryOptions);
    const index = useAccessIndex(true);
    const links = useQuery({
        queryKey: [...driveKeys.all, 'links', node.id],
        queryFn: () => driveClient.nodeLinks(node),
        staleTime: 0,
    });
    const listing = useQuery(folderQueryOptions(node.parentId!, node.workspaceId));
    // Every answer it needs, or what is still to come: an unanswered lookup is never "nobody".
    const loading =
        people === null ||
        mine.isPending ||
        links.isPending ||
        (listing.isPending && !listing.data);
    const unknown = people === 'unknown' || mine.isError || links.isError || listing.isError;
    const above = listing.data ? [listing.data.folder, ...listing.data.ancestors] : [];
    // The file's own people and links, then every folder above's, once each (the image editor's
    // own merge, who-can-open.ts).
    const merged = mergeAccess([
        {
            people: (Array.isArray(people) ? people : []).map((share) => share.grantee),
            links: links.data?.length ?? 0,
        },
        ...above.map((folder) => index.get(folder.id)),
    ]);
    const names = merged.kind === 'known' ? merged.people.map((person) => person.name) : [];
    const linked = merged.kind === 'known' && merged.links > 0;
    const who = loading
        ? 'Checking who could already have it.'
        : unknown
          ? `HushOS couldn’t check who else could already have it.${names.length || linked ? ` ${alreadyOpened(names, linked)}` : ''}`
          : alreadyOpened(names, linked);
    return (
        <>
            <DialogHeader>
                <DialogTitle className="wrap-anywhere">
                    Replace “{node.name}” and delete the original?
                </DialogTitle>
                <DialogDescription>
                    The original, with its location and camera details, and its earlier versions are
                    deleted for good.
                    {who ? ` ${who}` : ''}
                </DialogDescription>
            </DialogHeader>
            <DialogFooter>
                <Button variant="outline" onClick={onCancel}>
                    Cancel
                </Button>
                <Button variant="destructive" disabled={loading} onClick={onReplace}>
                    Replace and delete
                </Button>
            </DialogFooter>
        </>
    );
}

/* "Maya Lee, Sam Park and anyone with a link could already have opened or kept it." */
export function alreadyOpened(names: readonly string[], linked: boolean) {
    const shown =
        names.length <= 3 ? [...names] : [...names.slice(0, 2), `${names.length - 2} others`];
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
    onCreate,
    turningOff,
    onOptions,
    onTurnOff,
}: {
    node: DriveNode;
    /* Addresses of links made here, known without asking the server to rebuild them. */
    made: Made;
    creating: boolean;
    /* Something else is being shared or cleaned: no new link meanwhile. */
    busy: boolean;
    onCreate: () => void;
    /* The id of the link being turned off, while it is. */
    turningOff: string | null;
    /* Password and end date, and "Turn off this link?": each in the sheet's own place. */
    onOptions: (link: LinkView) => void;
    onTurnOff: (link: LinkView) => void;
}) {
    const linksKey = [...driveKeys.all, 'links', node.id];
    const links = useQuery({
        queryKey: linksKey,
        queryFn: () => driveClient.nodeLinks(node),
        staleTime: 0,
    });
    // In the order they were made, so a new link lands at the foot and nothing above it moves.
    const list = links.data ?? [];

    return (
        <section aria-label="Links" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
                <h3 className="text-[15px] font-bold">Links</h3>
                <Button
                    variant="outline"
                    size="sm"
                    disabled={creating || busy || links.isPending}
                    onClick={onCreate}
                >
                    <Link2Icon />
                    {creating ? 'Making…' : 'New link'}
                </Button>
            </div>
            {links.isError && (
                <p role="alert" className="text-[13px] text-destructive">
                    {driveError(links.error)}
                </p>
            )}
            {links.data && list.length === 0 && (
                <div className="rounded-xl bg-muted p-4">
                    <p className="text-sm text-muted-foreground">
                        No links. A link lets anyone who has it view “{node.name}”, with a password
                        or an end date if you like.
                    </p>
                </div>
            )}
            {list.length > 0 && (
                <ul className="flex flex-col divide-y divide-rule rounded-xl border border-rule">
                    {list.map((link) => (
                        <LinkCard
                            key={link.id}
                            node={node}
                            link={link}
                            url={made[link.id] ?? null}
                            several={list.length > 1}
                            turningOff={turningOff === link.id}
                            onOptions={() => onOptions(link)}
                            onTurnOff={() => onTurnOff(link)}
                        />
                    ))}
                </ul>
            )}
        </section>
    );
}

/* One link as a row: what it does, how it's been used, Copy link, and the rest in a menu. */
function LinkCard({
    node,
    link,
    url,
    several,
    turningOff,
    onOptions,
    onTurnOff,
}: {
    node: DriveNode;
    link: LinkView;
    /* Its address, when it was made here and so is already known. */
    url: string | null;
    /* More than one link: each says when it was made, so they can be told apart. */
    several: boolean;
    turningOff: boolean;
    onOptions: () => void;
    onTurnOff: () => void;
}) {
    const [working, setWorking] = useState(false);
    const busy = working || turningOff;
    const [copied, setCopied] = useState(false);
    const [qr, setQr] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const qrNote = useId();

    async function address() {
        if (url) return url;
        const value = await driveClient.linkUrl(node, link, window.location.origin);
        if (!value)
            throw new Error(
                'This link was made before links could be shown again. Turn it off and make a new one.',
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
                    ? `Anyone with it can view “${node.name}” until ${formatDay(link.expiresAt)}.`
                    : `Anyone with it can view “${node.name}”.`,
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
                    <span className="text-sm font-semibold">Anyone with the link can view</span>
                    <span className="truncate text-[13px] text-muted-foreground">
                        {several ? `Made ${formatWhen(link.createdAt, { lower: true })} · ` : ''}
                        {describeLink(link)}
                    </span>
                </span>
                <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    data-url={url ?? undefined}
                    onClick={() => void copy()}
                >
                    {copied ? <CheckIcon /> : <CopyIcon />}
                    {copied ? 'Copied' : 'Copy link'}
                </Button>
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
                        <DropdownMenuItem onClick={onOptions}>
                            <KeyRoundIcon aria-hidden="true" />
                            Password and end date
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => void toggleQr()}>
                            <QrCodeIcon aria-hidden="true" />
                            {qr ? 'Hide QR code' : 'Show as QR code'}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={onTurnOff}>
                            <Link2OffIcon aria-hidden="true" />
                            Turn off link
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
            {qr && (
                <div className="flex flex-col items-center gap-2 rounded-xl bg-muted p-4">
                    <QrCode value={qr} kind="share" title={`Link to ${node.name}`} />
                    <p id={qrNote} className="text-center text-[13px] text-muted-foreground">
                        Whoever scans it can open “{node.name}”
                        {link.hasPassword ? ' with the password' : ''}. A downloaded copy works the
                        same way until you turn the link off or it ends, and photo apps may back it
                        up like any other picture.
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
