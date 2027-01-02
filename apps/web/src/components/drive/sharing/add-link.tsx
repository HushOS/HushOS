import { addPageUrl } from '@hushos/drive/add-links-client';
import type { DriveNode } from '@hushos/drive/client';
import { LINK_PASSWORD_MIN_LENGTH } from '@hushos/drive/protocol';
import { type QueryClient, queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { useFamilyArea } from '@/components/drive/family-area';
import { type TitledAddLink, titleUnknown } from '@/components/drive/sharing/add-link-words';
import { type Expiry, expiryDate, EXPIRIES, Segments } from '@/components/drive/sharing/link-row';
import { PasswordInput } from '@/components/auth/password-input';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioItem } from '@/components/ui/radio-group';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { storageQueryOptions } from '@/lib/billing/queries';
import {
    clientFor,
    driveError,
    driveKeys,
    formatDay,
    groupOfSpace,
    myAddLinksQueryOptions,
    onSpacesChanged,
    refusedIn,
} from '@/lib/drive/drive';
import {
    canManage,
    capabilitiesQueryOptions,
    familyQueryOptions,
} from '@/lib/families/families-shell';
import { cue } from '@/lib/platform/sounds';

/*
 * Links that let whoever has them add files to a folder and see nothing of it, as their maker makes
 * and manages them (docs/editable-links-design.md 7, 8 and 10): steps of the share sheet, in its own
 * place, and what a link's row says. Shown only where the server offers them.
 */

/*
 * Whether they are offered for this item. Undefined until the server has said so: a new link would
 * otherwise be one to view, to somebody who wants to be sent files.
 */
export function useAddLinksOffered(node: DriveNode) {
    const { data, isError, refetch } = useQuery({
        ...capabilitiesQueryOptions,
        select: (c) => c.addLinks === true,
    });
    const offered = node.kind === 'folder' ? data : false;
    return { offered, failed: offered === undefined && isError, retry: () => void refetch() };
}

export const addLinksQueryOptions = (node: Pick<DriveNode, 'id' | 'workspaceId'>) =>
    queryOptions({
        // Under the item's other links, so that whatever refreshes those refreshes these.
        queryKey: [...driveKeys.all, 'links', node.id, 'add'],
        queryFn: async () => {
            const client = clientFor(node.workspaceId);
            const { links, undo } = await client.addLinks(node);
            const titles = await client
                .addLinkTitles(links.map((link) => ({ workspaceId: node.workspaceId, link })))
                .catch(() => links.map(() => null));
            const titled = links.map((link, at): TitledAddLink => ({
                link,
                title: titles[at] ?? null,
            }));
            return { links: titled, undo };
        },
        staleTime: 0,
    });

/*
 * What a folder has of them, and all this person made: only while the server offers them. With them
 * switched off, what was read before is left out, and an old failure stands in nothing's way.
 */
const NONE = { data: undefined, error: null, isError: false, isLoading: false };
export function useFolderAddLinks(node: DriveNode, offered: boolean | undefined) {
    const list = useQuery({ ...addLinksQueryOptions(node), enabled: offered === true });
    return offered ? list : NONE;
}
export function useMyAddLinks(offered: boolean) {
    const list = useQuery({
        ...myAddLinksQueryOptions,
        enabled: offered,
        refetchOnMount: 'always',
    });
    return offered ? list : { ...NONE, refetch: list.refetch };
}

/* After a link of this item was made, changed or ended: its lists, By me and Who can open. */
export async function refreshLinks(
    queryClient: QueryClient,
    ...nodes: readonly Pick<DriveNode, 'id'>[]
) {
    for (const id of new Set(nodes.map((node) => node.id)))
        await queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'links', id] });
    await queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'links', 'family'] });
    await queryClient.invalidateQueries({ queryKey: driveKeys.mine });
    await queryClient.invalidateQueries({ queryKey: [...driveKeys.all, 'grants'] });
}

/* ------------------------------------------------------------------------- */
/* What a link asks for                                                       */
/* ------------------------------------------------------------------------- */

const GB = 1024n ** 3n;
const AMOUNTS = [1, 5, 20, 100].map((gb) => ({ value: `${gb}`, bytes: BigInt(gb) * GB }));
/* The least the server takes (MIN_LINK_SPACE). */
const LEAST = 100n * 1024n * 1024n;

type SpaceChoice = { value: string; custom: string };
/* 5 GB, or 1 GB where that is more than a tenth of the storage, as on the free plan, or that isn't known. */
export function firstSpace(quotaBytes: string | undefined): SpaceChoice {
    const five = 5n * GB;
    const roomy = quotaBytes !== undefined && BigInt(quotaBytes) >= 10n * five;
    return { value: roomy ? '5' : '1', custom: '' };
}
export function spaceChoice(bytes: string | null): SpaceChoice {
    if (bytes === null) return { value: 'none', custom: '' };
    const listed = AMOUNTS.find((amount) => amount.bytes === BigInt(bytes));
    // To the megabyte, which every amount made here is.
    return listed
        ? { value: listed.value, custom: '' }
        : { value: 'custom', custom: `${Math.round((Number(bytes) / Number(GB)) * 1000) / 1000}` };
}
/* What was chosen, in bytes, null for no limit; undefined where what was typed is no amount. */
export function spaceBytes({ value, custom }: SpaceChoice) {
    if (value === 'none') return null;
    const listed = AMOUNTS.find((amount) => amount.value === value);
    if (listed) return listed.bytes;
    // "2,5" where a comma is the decimal sign.
    const typed = custom.trim().replace(',', '.');
    if (!/^\d{1,6}(\.\d{1,3})?$/.test(typed)) return undefined;
    const bytes = (BigInt(Math.round(Number(typed) * 1000)) * GB) / 1000n;
    return bytes < LEAST ? undefined : bytes;
}

function SpaceField({
    node,
    choice,
    onChange,
    wrong,
}: {
    node: DriveNode;
    choice: SpaceChoice;
    onChange: (choice: SpaceChoice) => void;
    wrong: boolean;
}) {
    const id = useId();
    const { workspaceId } = useDrive();
    const { data: storage } = useQuery(storageQueryOptions);
    // Whose storage it takes: somebody's own files draw from their family's too, on its plan.
    const whose =
        node.workspaceId !== workspaceId || storage?.pool
            ? 'the family’s'
            : storage
              ? 'your'
              : 'the';
    const labels = {
        ...Object.fromEntries(AMOUNTS.map(({ value }) => [value, `${value} GB`])),
        custom: 'Custom',
        none: 'No limit',
    };
    return (
        <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-space`} className="text-[13px] font-semibold">
                Space it may use
            </label>
            <div className="flex gap-2">
                <Select
                    items={labels}
                    value={choice.value}
                    onValueChange={(value) => onChange({ ...choice, value: value ?? '5' })}
                >
                    <SelectTrigger id={`${id}-space`} className="flex-1">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {Object.entries(labels).map(([value, label]) => (
                            <SelectItem key={value} value={value}>
                                {label}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
                {choice.value === 'custom' && (
                    <span className="flex flex-1 items-center gap-2 text-sm">
                        <Input
                            aria-label="Amount in GB"
                            inputMode="decimal"
                            aria-invalid={wrong}
                            value={choice.custom}
                            onChange={(event) =>
                                onChange({ ...choice, custom: event.target.value })
                            }
                        />
                        GB
                    </span>
                )}
            </div>
            {choice.value === 'none' && (
                <p className="text-[13px] text-muted-foreground">
                    It can use {whose} storage until that is nearly full.
                </p>
            )}
        </div>
    );
}

/* `hint` stands in for what the title is, where there is more to say: NO_TITLE, where it isn't known here. */
export const NO_TITLE = 'Type the title again, or the link has none.';
export function TitleField({
    value,
    onChange,
    hint = 'Shown to whoever opens the link.',
}: {
    value: string;
    onChange: (value: string) => void;
    hint?: string;
}) {
    const id = useId();
    return (
        <div className="flex flex-col gap-1.5">
            <label htmlFor={id} className="text-[13px] font-semibold">
                Title (optional)
            </label>
            <Input
                id={id}
                autoComplete="off"
                aria-describedby={`${id}-hint`}
                value={value}
                onChange={(event) => onChange(event.target.value)}
            />
            <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
                {hint}
            </p>
        </div>
    );
}

/* Whoever holds the address can try passwords offline, so a short one is refused before sealing. */
export function passwordTooShort(password: string) {
    return Boolean(
        password.trim() && Array.from(password.normalize('NFC')).length < LINK_PASSWORD_MIN_LENGTH,
    );
}
export const SHORT = `Use at least ${LINK_PASSWORD_MIN_LENGTH} characters for the password.`;
const NO_AMOUNT = 'Type an amount of at least 0.1 GB.';
/* One that writes always ends. */
const ENDS = EXPIRIES.filter(({ value }) => value);

/* ------------------------------------------------------------------------- */
/* New link                                                                   */
/* ------------------------------------------------------------------------- */

/*
 * Whether a step is still open. What it sent goes on after it was closed, but closes no other step then,
 * and a failure is said apart.
 */
export function useStillOpen() {
    const open = useRef(true);
    useEffect(() => {
        open.current = true;
        return () => {
            open.current = false;
        };
    }, []);
    return open;
}

export type ViewLinkChoices = { password: string | null; expiresAt: string | null };
/*
 * What a new link is for, asked where a folder can have more than one kind. A view link is made by the
 * sheet as ever (`onView`); one that lets people add files here.
 */
export function NewLinkForm({
    node,
    onCancel,
    onView,
    onMade,
}: {
    node: DriveNode;
    onCancel: () => void;
    onView: (choices: ViewLinkChoices) => void;
    onMade: (linkId: string, address: string) => Promise<unknown>;
}) {
    const id = useId();
    const { workspaceId } = useDrive();
    const family = node.workspaceId !== workspaceId;
    const { data: storage } = useQuery({ ...storageQueryOptions, enabled: !family });
    const [kind, setKind] = useState<'view' | 'add'>('view');
    const [title, setTitle] = useState('');
    const [password, setPassword] = useState('');
    /* As chosen for each kind: a view link needs no end, one that writes has one. */
    const [ends, setEnds] = useState<{ view: Expiry; add: Expiry }>({ view: '', add: '30' });
    const [space, setSpace] = useState<SpaceChoice>({ value: '', custom: '' });
    const [making, setMaking] = useState(false);
    const [error, setError] = useState('');
    const stillOpen = useStillOpen();
    // The amount it starts at is settled as the field appears: storage read later doesn't move it.
    function choose(next: 'view' | 'add') {
        setKind(next);
        if (next === 'add' && !space.value)
            setSpace(family ? { value: '5', custom: '' } : firstSpace(storage?.quotaBytes));
    }

    async function make(event: FormEvent) {
        event.preventDefault();
        if (making) return;
        setError('');
        if (passwordTooShort(password)) return setError(SHORT);
        const choices = {
            password: password.trim() ? password : null,
            expiresAt: expiryDate(ends[kind]),
        };
        if (kind === 'view') return onView(choices);
        const spaceLimit = spaceBytes(space);
        if (spaceLimit === undefined) return setError(NO_AMOUNT);
        setMaking(true);
        try {
            const check = () => requireChangeable(node.workspaceId, workspaceId);
            check();
            const { link, token, secret } = await clientFor(node.workspaceId).createAddLink(
                node,
                {
                    title,
                    password: choices.password,
                    spaceLimit,
                    expiresAt: choices.expiresAt!,
                },
                check,
            );
            await onMade(link.id, addPageUrl(window.location.origin, token, secret));
            cue('success');
            if (stillOpen.current) onCancel();
        } catch (cause) {
            cue('error');
            if (stillOpen.current) setError(driveError(cause));
            else
                toast.add({
                    type: 'error',
                    title: 'Couldn’t make a link',
                    description: driveError(cause),
                });
        } finally {
            setMaking(false);
        }
    }

    return (
        <form noValidate className="contents" onSubmit={(event) => void make(event)}>
            <DialogHeader>
                <DialogTitle>New link</DialogTitle>
                <DialogDescription className="wrap-anywhere">{node.name}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col">
                <RadioGroup
                    aria-label="What the link is for"
                    value={kind}
                    onValueChange={(value) => choose(value as 'view' | 'add')}
                >
                    <RadioItem value="view">Can view</RadioItem>
                    <RadioItem value="add">Can add files</RadioItem>
                </RadioGroup>
                <p className="text-[13px] text-muted-foreground">
                    {kind === 'view'
                        ? 'Anyone with the link can view what’s here.'
                        : 'Anyone with the link can add files. They can’t see what’s here.'}
                </p>
            </div>
            {kind === 'add' && <TitleField value={title} onChange={setTitle} />}
            <Segments
                legend="Ends"
                options={kind === 'add' ? ENDS : EXPIRIES}
                value={ends[kind]}
                onChange={(value) => setEnds({ ...ends, [kind]: value })}
            />
            <div className="flex flex-col gap-1.5">
                <label htmlFor={`${id}-password`} className="text-[13px] font-semibold">
                    Password (optional)
                </label>
                <PasswordInput
                    id={`${id}-password`}
                    autoComplete="new-password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    className="text-[15px]"
                />
            </div>
            {kind === 'add' && (
                <SpaceField
                    node={node}
                    choice={space}
                    onChange={setSpace}
                    wrong={error === NO_AMOUNT}
                />
            )}
            {error && (
                <p role="alert" className="text-[13px] text-destructive">
                    {error}
                </p>
            )}
            <DialogFooter>
                <Button type="button" variant="outline" disabled={making} onClick={onCancel}>
                    Cancel
                </Button>
                <Button type="submit" disabled={making}>
                    {making ? 'Making…' : 'Make link'}
                </Button>
            </DialogFooter>
        </form>
    );
}

/* ------------------------------------------------------------------------- */
/* Changing one                                                               */
/* ------------------------------------------------------------------------- */

export function AddLinkOptionsForm({
    node,
    entry: opened,
    onDone,
    onTurnOff,
}: {
    node: DriveNode;
    entry: TitledAddLink;
    onDone: () => void;
    onTurnOff: (entry: TitledAddLink) => void;
}) {
    const queryClient = useQueryClient();
    const id = useId();
    /* The link as it is now: read again after a refusal, with what was typed left as it is. */
    const [entry, setEntry] = useState(opened);
    const { link } = entry;
    const titleNow = entry.title ?? '';
    /* It has a title only its password opens, which nobody here knows. */
    const unknown = titleUnknown(entry);
    /* Null until something is typed. */
    const [typed, setTyped] = useState<string | null>(null);
    const title = typed ?? titleNow;
    const [password, setPassword] = useState('');
    const [removing, setRemoving] = useState(false);
    const removePassword = removing && link.hasPassword;
    /* 'keep' leaves the end date as it is; the rest set a new one from today. */
    const [ends, setEnds] = useState<Expiry | 'keep'>('keep');
    const [chosen, setChosen] = useState<SpaceChoice | null>(null);
    const space = chosen ?? spaceChoice(link.spaceLimit);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const stillOpen = useStillOpen();

    const bytes = chosen ? spaceBytes(chosen) : undefined;
    const spaceChanged = chosen !== null && (bytes?.toString() ?? bytes) !== link.spaceLimit;
    const changed =
        title !== titleNow ||
        removePassword ||
        password.trim() !== '' ||
        ends !== 'keep' ||
        spaceChanged;
    const newPassword = removePassword || password.trim() !== '';

    async function save(event: FormEvent) {
        event.preventDefault();
        if (saving || !changed) return;
        setError('');
        if (!removePassword && passwordTooShort(password)) return setError(SHORT);
        if (spaceChanged && bytes === undefined) return setError(NO_AMOUNT);
        if (unknown && title && !newPassword) return setError('Type a password too.');
        setSaving(true);
        try {
            await clientFor(node.workspaceId).updateAddLink(node.workspaceId, link, {
                title: title === titleNow && !(unknown && newPassword) ? undefined : title,
                password: removePassword ? null : password.trim() ? password : undefined,
                expiresAt: ends === 'keep' ? undefined : expiryDate(ends)!,
                spaceLimit: spaceChanged ? bytes : undefined,
            });
            await refreshLinks(queryClient, node);
            cue('success');
            toast.add({ type: 'success', title: 'Link updated' });
            if (stillOpen.current) onDone();
        } catch (cause) {
            cue('error');
            if (!stillOpen.current)
                return void toast.add({
                    type: 'error',
                    title: 'Couldn’t change the link',
                    description: driveError(cause),
                });
            setError(driveError(cause));
            // Changed on another device since, it may be: the next try is held to what it is now.
            const now = await queryClient.fetchQuery(addLinksQueryOptions(node)).catch(() => null);
            const again = now?.links.find((at) => at.link.id === link.id);
            if (again) setEntry(again);
        } finally {
            setSaving(false);
        }
    }

    return (
        <form noValidate className="contents" onSubmit={(event) => void save(event)}>
            <DialogHeader>
                <DialogTitle>Change link</DialogTitle>
                <DialogDescription className="wrap-anywhere">{node.name}</DialogDescription>
            </DialogHeader>
            <TitleField
                value={title}
                onChange={setTyped}
                hint={unknown && newPassword && !title ? NO_TITLE : undefined}
            />
            <Segments
                legend="Ends"
                options={[{ value: 'keep' as const, label: formatDay(link.expiresAt) }, ...ENDS]}
                value={ends}
                onChange={setEnds}
            />
            <div className="flex flex-col gap-1.5">
                <label htmlFor={`${id}-password`} className="text-[13px] font-semibold">
                    Password
                </label>
                <PasswordInput
                    id={`${id}-password`}
                    autoComplete="new-password"
                    placeholder={link.hasPassword ? 'Keep the current password' : 'None'}
                    value={password}
                    disabled={removePassword}
                    onChange={(event) => setPassword(event.target.value)}
                    className="text-[15px]"
                />
                {link.hasPassword && (
                    <label
                        htmlFor={`${id}-remove`}
                        className="flex items-center gap-2.5 pt-1 text-sm"
                    >
                        <Checkbox
                            id={`${id}-remove`}
                            checked={removePassword}
                            onCheckedChange={(value) => setRemoving(value === true)}
                        />
                        Remove the password
                    </label>
                )}
            </div>
            <SpaceField
                node={node}
                choice={space}
                onChange={setChosen}
                wrong={error === NO_AMOUNT}
            />
            {error && (
                <p role="alert" className="text-[13px] text-destructive">
                    {error}
                </p>
            )}
            <DialogFooter>
                <button
                    type="button"
                    onClick={() => onTurnOff(entry)}
                    className="mr-auto cursor-pointer text-sm font-semibold text-destructive underline underline-offset-4 max-sm:order-last max-sm:self-center"
                >
                    Turn off link
                </button>
                <Button type="button" variant="outline" disabled={saving} onClick={onDone}>
                    Cancel
                </Button>
                <Button type="submit" disabled={saving || !changed}>
                    {saving ? 'Saving…' : 'Save'}
                </Button>
            </DialogFooter>
        </form>
    );
}

/*
 * Nothing is shared from a folder outside this person's own drive, and no link made in it, while its
 * family refuses changes here or hasn't been checked yet: it throws the reason.
 */
export function requireChangeable(workspaceId: string, own: string) {
    const refused = refusedIn(workspaceId, own);
    if (refused) throw new Error(refused);
}

/*
 * The item's family, for whose a link is and whether this person may turn off another's: from the page
 * where the folder is shown on one, otherwise (Shared, By me) asked of the server, as soon as the
 * family is known here.
 */
export function useLinkFamily(node: Pick<DriveNode, 'workspaceId'>) {
    const { userId, workspaceId } = useDrive();
    const area = useFamilyArea();
    const group = () => groupOfSpace(node.workspaceId);
    const groupId = useSyncExternalStore(onSpacesChanged, group, group);
    const { data } = useQuery({
        ...familyQueryOptions(userId, groupId ?? ''),
        enabled: !area && groupId !== null,
    });
    const member = (id: string) => data?.members.find((at) => at.userId === id);
    const me = member(userId);
    const inFamily = node.workspaceId !== workspaceId;
    const manager = area ? area.manager : me?.state === 'active' && canManage(me.roles);
    /*
     * A share or link to view, by who made it: null for nobody any more, whose account is gone. In a
     * family it is its maker's to change, and theirs or a manager's to end; the server judges.
     */
    const mayChange = (madeBy: string | null | undefined) => !inFamily || madeBy === userId;
    return {
        userId,
        inFamily,
        manager,
        mayChange,
        mayEnd: (madeBy: string | null | undefined) => mayChange(madeBy) || manager,
        nameOf: (id: string) =>
            (area ? area.members[id]?.name : member(id)?.name) ?? 'someone else',
    };
}
