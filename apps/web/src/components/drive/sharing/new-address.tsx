import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import {
    NO_TITLE,
    passwordTooShort,
    refreshLinks,
    SHORT,
    TitleField,
    useStillOpen,
} from '@/components/drive/sharing/add-link';
import type { TitledAddLink } from '@/components/drive/sharing/add-link-words';
import { PasswordInput } from '@/components/auth/password-input';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toast } from '@/components/ui/toast';
import { driveError } from '@/lib/drive/drive';
import { linkNow, renewLink, wasChanged, type NewAddress } from '@/lib/families/family-links';
import { cue } from '@/lib/platform/sounds';

/*
 * A new address for a link that lets people add files to a family's folder (docs/editable-links-design.md 19):
 * asked in the share sheet, on the family page, and before somebody is removed.
 */

/* Typed for one: nobody here knows a link's password, nor the title that only opens with it. */
export const typedFor = ({ title }: TitledAddLink): NewAddress => ({
    title: title ?? '',
    password: '',
});
/* As it goes: a link that had a password has one again. */
export const askedFor = ({ link }: TitledAddLink, typed: NewAddress): NewAddress => ({
    title: typed.title,
    password: link.hasPassword ? typed.password : null,
});
/* What is missing before one can be made; null for nothing. */
export const missingIn = ({ link }: TitledAddLink, { password }: NewAddress) =>
    link.hasPassword && (!password?.trim() || passwordTooShort(password)) ? SHORT : null;

export function NewAddressFields({
    entry,
    typed,
    onChange,
}: {
    entry: TitledAddLink;
    typed: NewAddress;
    onChange: (typed: NewAddress) => void;
}) {
    const id = useId();
    return (
        <>
            {entry.title === null && (
                <TitleField
                    value={typed.title}
                    onChange={(title) => onChange({ ...typed, title })}
                    hint={typed.title ? undefined : NO_TITLE}
                />
            )}
            {entry.link.hasPassword && (
                <div className="flex flex-col gap-1.5">
                    <label htmlFor={id} className="text-[13px] font-semibold">
                        Password
                    </label>
                    <PasswordInput
                        id={id}
                        autoComplete="new-password"
                        value={typed.password ?? ''}
                        onChange={(event) => onChange({ ...typed, password: event.target.value })}
                        className="text-[15px]"
                    />
                </div>
            )}
        </>
    );
}

/* "New address?", in the place of the sheet it was asked in. */
export function NewAddressForm({
    workspaceId,
    entry: asked,
    onCancel,
    onMade,
}: {
    workspaceId: string;
    entry: TitledAddLink;
    /* Closes the step, as it does once the address is there and the step is still open. */
    onCancel: () => void;
    onMade: (linkId: string, address: string) => void;
}) {
    const queryClient = useQueryClient();
    const [entry, setEntry] = useState(asked);
    const [typed, setTyped] = useState(() => typedFor(entry));
    const [making, setMaking] = useState(false);
    const [error, setError] = useState('');
    const stillOpen = useStillOpen();

    async function make(event: FormEvent) {
        event.preventDefault();
        if (making) return;
        const missing = missingIn(entry, typed);
        if (missing) return setError(missing);
        setError('');
        setMaking(true);
        try {
            const { link, address } = await renewLink(
                workspaceId,
                entry.link,
                askedFor(entry, typed),
            );
            cue('success');
            onMade(link.id, address);
            if (stillOpen.current) onCancel();
        } catch (cause) {
            cue('error');
            // Changed on another device since it was shown: asked again over what it is now.
            const now =
                wasChanged(cause) && (await linkNow(workspaceId, entry.link).catch(() => null));
            if (now) {
                setEntry(now);
                setTyped({ ...typed, title: now.title ?? typed.title });
            }
            if (stillOpen.current) setError(driveError(cause));
            else
                toast.add({
                    type: 'error',
                    title: 'Couldn’t make a new address',
                    description: driveError(cause),
                });
        } finally {
            setMaking(false);
            void refreshLinks(queryClient, { id: entry.link.nodeId });
        }
    }

    return (
        <form noValidate className="contents" onSubmit={(event) => void make(event)}>
            <DialogHeader>
                <DialogTitle>New address?</DialogTitle>
                <DialogDescription>The old address stops working.</DialogDescription>
            </DialogHeader>
            <NewAddressFields entry={entry} typed={typed} onChange={setTyped} />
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
                    {making ? 'Making…' : 'New address'}
                </Button>
            </DialogFooter>
        </form>
    );
}
