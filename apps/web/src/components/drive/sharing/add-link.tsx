import { addPageUrl } from '@hushos/drive/add-links-client';
import type { AddLinksView, AddLinkView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { LINK_PASSWORD_MIN_LENGTH } from '@hushos/drive/protocol';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { Link2OffIcon } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useFamilyArea } from '@/components/drive/family-area';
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
    formatWhen,
    groupOfSpace,
} from '@/lib/drive/drive';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { formatSpace } from '@/lib/platform/format';
import { cue } from '@/lib/platform/sounds';

/*
 * Links that let whoever has them add files to a folder and see nothing of it, as their maker makes
 * and manages them (docs/editable-links-design.md 7, 8 and 10): steps of the share sheet, in its own
 * place, and what a link's row says. Shown only where the server offers them.
 */

export function useAddLinksOffered(node: DriveNode) {
    const { data } = useQuery({ ...capabilitiesQueryOptions, select: (c) => c.addLinks === true });
    return data === true && node.kind === 'folder';
}

/* A link with its title as this account's own device opens it: '' for none, null for one that isn't its own or doesn't open. */
export type TitledAddLink = { link: AddLinkView; title: string | null };
export const addLinksQueryOptions = (node: Pick<DriveNode, 'id' | 'workspaceId'>) =>
    queryOptions({
        // Under the item's other links, so that whatever refreshes those refreshes these.
        queryKey: [...driveKeys.all, 'links', node.id, 'add'],
        queryFn: async () => {
            const client = clientFor(node.workspaceId);
            const { links, undo } = await client.addLinks(node);
            const own = links.filter((link) => link.maker);
            const titles = await client
                .addLinkTitles(own.map((link) => ({ workspaceId: node.workspaceId, link })))
                .catch(() => own.map(() => null));
            const titled = links.map((link): TitledAddLink => ({
                link,
                title: titles[own.indexOf(link)] ?? null,
            }));
            return { links: titled, undo };
        },
        staleTime: 0,
    });

const files = (count: number) => (count === 1 ? '1 file' : `${count} files`);

/*
 * "Can add files · 12 files, 340 MB · used today, 14:08 · ends 22 Jan · password". The kind is left out
 * where the row's own heading says it, and how much there is where the link is another member's.
 */
export function describeAddLink(link: AddLinkView, titled: boolean, madeBy?: string) {
    const { maker } = link;
    return [
        titled ? 'Can add files' : null,
        madeBy ? `made by ${madeBy}` : null,
        maker?.files ? `${files(maker.files)}, ${formatSpace(maker.bytes)}` : null,
        link.lastUsedAt ? `used ${formatWhen(link.lastUsedAt, { lower: true })}` : 'not used yet',
        `ends ${formatDay(link.expiresAt)}`,
        link.hasPassword ? 'password' : null,
    ]
        .filter(Boolean)
        .join(' · ')
        .replace(/^./, (first) => first.toUpperCase());
}

/* ------------------------------------------------------------------------- */
/* What a link asks for                                                       */
/* ------------------------------------------------------------------------- */

const GB = 1024n ** 3n;
const AMOUNTS = [1, 5, 20, 100].map((gb) => ({ value: `${gb}`, bytes: BigInt(gb) * GB }));
/* The least the server takes (MIN_ADD_LINK_SPACE). */
const LEAST = 100n * 1024n * 1024n;

type SpaceChoice = { value: string; custom: string };
/* 5 GB, or 1 GB where that is more than a tenth of the storage, as on the free plan. */
export function firstSpace(quotaBytes: string | null): SpaceChoice {
    const five = 5n * GB;
    const roomy = quotaBytes === null || BigInt(quotaBytes) >= 10n * five;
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
    const family = groupOfSpace(node.workspaceId) !== null;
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
                    It can use {family ? 'the family’s' : 'your'} storage until that is nearly full.
                </p>
            )}
        </div>
    );
}

function TitleField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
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
                Shown to whoever opens the link.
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
const SHORT = `Use at least ${LINK_PASSWORD_MIN_LENGTH} characters for the password.`;
const NO_AMOUNT = 'Type an amount of at least 0.1 GB.';
/* One that writes always ends. */
const ENDS = EXPIRIES.filter(({ value }) => value);

/* ------------------------------------------------------------------------- */
/* New link                                                                   */
/* ------------------------------------------------------------------------- */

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
    const family = groupOfSpace(node.workspaceId) !== null;
    const { data: storage } = useQuery({ ...storageQueryOptions, enabled: !family });
    const [kind, setKind] = useState<'view' | 'add'>('view');
    const [title, setTitle] = useState('');
    const [password, setPassword] = useState('');
    /* As chosen for each kind: a view link needs no end, one that writes has one. */
    const [ends, setEnds] = useState<{ view: Expiry; add: Expiry }>({ view: '', add: '30' });
    const [space, setSpace] = useState<SpaceChoice | null>(null);
    const [making, setMaking] = useState(false);
    const [error, setError] = useState('');
    const chosen = space ?? firstSpace(storage?.quotaBytes ?? null);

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
        const spaceLimit = spaceBytes(chosen);
        if (spaceLimit === undefined) return setError(NO_AMOUNT);
        setMaking(true);
        try {
            const client = clientFor(node.workspaceId);
            const { link, token, secret } = await client.createAddLink(node, {
                title,
                password: choices.password,
                spaceLimit,
                expiresAt: choices.expiresAt!,
            });
            await onMade(link.id, addPageUrl(window.location.origin, token, secret));
            cue('success');
            onCancel();
        } catch (cause) {
            cue('error');
            setError(driveError(cause));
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
                    onValueChange={(value) => setKind(value as 'view' | 'add')}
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
                    choice={chosen}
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
    entry: { link, title: titleNow },
    onDone,
    onChanged,
    onTurnOff,
}: {
    node: DriveNode;
    entry: TitledAddLink;
    onDone: () => void;
    onChanged: () => Promise<unknown>;
    onTurnOff: () => void;
}) {
    const id = useId();
    const [title, setTitle] = useState(titleNow ?? '');
    const [password, setPassword] = useState('');
    const [removePassword, setRemovePassword] = useState(false);
    /* 'keep' leaves the end date as it is; the rest set a new one from today. */
    const [ends, setEnds] = useState<Expiry | 'keep'>('keep');
    const [space, setSpace] = useState(() => spaceChoice(link.spaceLimit));
    const [spaceTouched, setSpaceTouched] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');

    async function save(event: FormEvent) {
        event.preventDefault();
        if (saving) return;
        setError('');
        if (!removePassword && passwordTooShort(password)) return setError(SHORT);
        const spaceLimit = spaceTouched ? spaceBytes(space) : undefined;
        if (spaceTouched && spaceLimit === undefined) return setError(NO_AMOUNT);
        setSaving(true);
        try {
            await clientFor(node.workspaceId).updateAddLink(node.workspaceId, link, {
                title: title === (titleNow ?? '') ? undefined : title,
                password: removePassword ? null : password.trim() ? password : undefined,
                expiresAt: ends === 'keep' ? undefined : expiryDate(ends)!,
                spaceLimit,
            });
            await onChanged();
            cue('success');
            toast.add({ type: 'success', title: 'Link updated' });
            onDone();
        } catch (cause) {
            cue('error');
            setError(driveError(cause));
            // Changed on another device since: what this one sends next is held to what it reads now.
            void onChanged();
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
            <TitleField value={title} onChange={setTitle} />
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
                            onCheckedChange={(value) => setRemovePassword(value === true)}
                        />
                        Remove the password
                    </label>
                )}
            </div>
            <SpaceField
                node={node}
                choice={space}
                onChange={(next) => {
                    setSpace(next);
                    setSpaceTouched(true);
                }}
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
                    onClick={onTurnOff}
                    className="mr-auto cursor-pointer text-sm font-semibold text-destructive underline underline-offset-4 max-sm:order-last max-sm:self-center"
                >
                    Turn off link
                </button>
                <Button type="button" variant="outline" disabled={saving} onClick={onDone}>
                    Cancel
                </Button>
                <Button type="submit" disabled={saving}>
                    {saving ? 'Saving…' : 'Save'}
                </Button>
            </DialogFooter>
        </form>
    );
}

/* ------------------------------------------------------------------------- */
/* Turning one off, and undoing what it did                                   */
/* ------------------------------------------------------------------------- */

export type AddLinkUndo = AddLinksView['undo'][number];

/* What undoing does, from what the server counted just now. It names only what it knows of: a tag counts for nothing there. */
export function describeUndo({ files: trashed, changed, waiting }: AddLinkUndo) {
    const does = [
        trashed ? `moves ${files(trashed)} it brought to the Trash for 30 days` : null,
        waiting ? `deletes ${files(waiting)} not added yet` : null,
    ].filter(Boolean);
    const stays = !changed
        ? ''
        : changed === 1
          ? ' 1 file stays, because it was renamed, moved, shared or saved since.'
          : ` ${changed} files stay, because they were renamed, moved, shared or saved since.`;
    return `Undo ${does.join(' and ')}.${stays}`;
}

export function TurnOffAddLink({
    ended,
    undo,
    onCancel,
    onOff,
}: {
    /* It is off already: what is left is to undo what it did. */
    ended: boolean;
    undo: AddLinkUndo | undefined;
    onCancel: () => void;
    onOff: (undoToo: boolean) => void;
}) {
    return (
        <>
            <DialogHeader>
                <DialogTitle>
                    {ended ? 'Undo what this link did?' : 'Turn off this link?'}
                </DialogTitle>
                <DialogDescription>
                    {ended ? '' : 'Nobody can add files with it any more. '}
                    {undo && describeUndo(undo)}
                </DialogDescription>
            </DialogHeader>
            <DialogFooter>
                <Button variant="outline" onClick={onCancel}>
                    Cancel
                </Button>
                {undo && (
                    <Button variant={ended ? 'destructive' : 'outline'} onClick={() => onOff(true)}>
                        {ended ? 'Undo' : 'Turn off and undo'}
                    </Button>
                )}
                {!ended && (
                    <Button variant="destructive" onClick={() => onOff(false)}>
                        Turn off link
                    </Button>
                )}
            </DialogFooter>
        </>
    );
}

/* A link that is off, while something it did can still be undone. */
export function EndedAddLinkRow({
    undo,
    working,
    onUndo,
}: {
    undo: AddLinkUndo;
    working: boolean;
    onUndo: () => void;
}) {
    return (
        <li data-link={undo.linkId} className="flex items-center gap-3 px-3 py-2.5">
            <Link2OffIcon
                className="size-[18px] shrink-0 text-muted-foreground"
                strokeWidth={2.2}
                aria-hidden="true"
            />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-semibold">Link turned off</span>
                <span className="truncate text-[13px] text-muted-foreground">
                    {[
                        undo.files ? `Brought ${files(undo.files)}` : null,
                        undo.waiting ? `${files(undo.waiting)} not added yet` : null,
                    ]
                        .filter(Boolean)
                        .join(' · ')}
                </span>
            </span>
            <Button variant="outline" size="sm" disabled={working} onClick={onUndo}>
                {working ? 'Undoing…' : 'Undo its changes'}
            </Button>
        </li>
    );
}

/* The name of whoever else made a link, in a family folder: every member sees whose each is. */
export function useMakerName(link: Pick<AddLinkView, 'madeById' | 'maker'>) {
    const area = useFamilyArea();
    return link.maker ? undefined : (area?.members[link.madeById]?.name ?? 'someone else');
}
