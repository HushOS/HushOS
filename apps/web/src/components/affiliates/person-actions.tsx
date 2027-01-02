import type { AffiliateOpenInvitation, AffiliatePerson, AffiliatePlace } from '@hushos/billing/api';
import { useQueryClient } from '@tanstack/react-query';
import { EllipsisIcon } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { PendingLabel } from '@/components/shared/motion';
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
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import {
    codeWords,
    commissionWords,
    pausedWords,
    personName,
    removalWords,
    unsure,
} from '@/lib/billing/affiliate-people';
import { growthApi } from '@/lib/billing/growth-api';
import { ownAffiliateQueryOptions } from '@/lib/billing/own-affiliate';
import { percentText } from '@/lib/billing/percent';

/*
 * What an affiliate can do with somebody directly below them, from their row or their page: the menu,
 * and the one question or form that is open, which keeps whom it was opened for while the page is
 * read again. Nobody else has any of it (`canChange`), and nothing here marks anything as paid. An
 * invitation has a menu of its own (invitation-menu.tsx).
 */

type Asked = { what: 'commission' | 'code' | 'remove'; person: AffiliatePerson };

export function usePersonActions(place: AffiliatePlace) {
    const queryClient = useQueryClient();
    const [asked, setAsked] = useState<Asked | null>(null);
    const [open, setOpen] = useState(false);
    // A dialog stays until its answer is there, which closes it and no later one.
    const [saving, setSaving] = useState(false);
    // Whose change is on its way: their menu and switch wait.
    const [busy, setBusy] = useState<string | null>(null);
    const readAgain = () =>
        queryClient.invalidateQueries({ queryKey: ownAffiliateQueryOptions.queryKey });
    async function act(id: string, run: () => Promise<unknown>, done?: () => void) {
        setBusy(id);
        try {
            await run();
            done?.();
        } catch (error) {
            toast.add({ type: 'error', title: 'That didn’t work', description: unsure(error) });
        } finally {
            // Also when it was refused: what the page shows may be why.
            await readAgain();
            setBusy(null);
        }
    }
    const resume = (person: AffiliatePerson) =>
        act(
            person.id,
            () => growthApi.changePerson(person.id, { active: true }),
            () => toast.add({ type: 'success', title: `${personName(person)} resumed` }),
        );
    return {
        place,
        busy,
        readAgain,
        ask: (what: Asked['what'], person: AffiliatePerson) => {
            setAsked({ what, person });
            setOpen(true);
        },
        resume,
        pause: (person: AffiliatePerson) =>
            act(
                person.id,
                () => growthApi.changePerson(person.id, { active: false }),
                () =>
                    toast.add({
                        type: 'success',
                        title: pausedWords(person, place.people),
                        timeout: 8_000,
                        actionProps: { children: 'Undo', onClick: () => void resume(person) },
                    }),
            ),
        letAdd: (person: AffiliatePerson, mayBringIn: boolean) =>
            act(person.id, () => growthApi.changePerson(person.id, { mayBringIn })),
        remove: (person: AffiliatePerson) =>
            act(
                person.id,
                () => growthApi.removePerson(person.id),
                () => toast.add({ type: 'success', title: `${personName(person)} removed` }),
            ),
        takeBack: (invitation: AffiliateOpenInvitation) =>
            act(
                invitation.id,
                () => growthApi.takeBackInvitation(invitation.id),
                () => toast.add({ type: 'success', title: 'Invitation taken back' }),
            ),
        question: asked && {
            ...asked,
            open,
            onOpenChange: (next: boolean) => !saving && setOpen(next),
            form: { saving, setSaving, readAgain, onClose: () => setOpen(false) },
        },
    };
}
export type PersonActions = ReturnType<typeof usePersonActions>;

/* `short`: on their own page, which has Change beside the commission and the code. */
export function PersonMenu({
    person,
    actions: { ask, pause, resume, busy },
    short = false,
}: {
    person: AffiliatePerson;
    actions: PersonActions;
    short?: boolean;
}) {
    if (!person.canChange) return null;
    const paused = person.state === 'paused';
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        variant="ghost"
                        size="icon"
                        disabled={busy === person.id}
                        aria-label={`More for ${personName(person)}`}
                        className="text-muted-foreground hover:text-foreground"
                    />
                }
            >
                <EllipsisIcon className="size-5" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
                {(!short || person.canPause) && (
                    <>
                        <DropdownMenuGroup>
                            {!short && (
                                <>
                                    <DropdownMenuItem onClick={() => ask('commission', person)}>
                                        Change commission
                                    </DropdownMenuItem>
                                    <DropdownMenuItem onClick={() => ask('code', person)}>
                                        Change code
                                    </DropdownMenuItem>
                                </>
                            )}
                            {person.canPause && (
                                <DropdownMenuItem
                                    onClick={() => void (paused ? resume : pause)(person)}
                                >
                                    {paused ? 'Resume' : 'Pause'}
                                </DropdownMenuItem>
                            )}
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator />
                    </>
                )}
                <DropdownMenuGroup>
                    <DropdownMenuItem variant="destructive" onClick={() => ask('remove', person)}>
                        Remove
                    </DropdownMenuItem>
                </DropdownMenuGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/* The one question or form that is open. */
export function PersonQuestions({ actions }: { actions: PersonActions }) {
    const { question, place, remove } = actions;
    if (!question) return null;
    const { what, person, open, onOpenChange, form } = question;
    const name = personName(person);
    if (what === 'remove')
        return (
            <AlertDialog open={open} onOpenChange={onOpenChange}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
                        <AlertDialogDescription>
                            {removalWords(person, place.people)}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() => {
                                onOpenChange(false);
                                void remove(person);
                            }}
                        >
                            Remove
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        );
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[440px]">
                {what === 'commission' ? (
                    <ChangeForm
                        title={`Commission for ${name}`}
                        label="Commission"
                        start={percentText(person.commissionBps)}
                        suffix="%"
                        inputMode="decimal"
                        says={(typed) => commissionWords(typed, person, place)}
                        save={(typed) => {
                            const { bps } = commissionWords(typed, person, place);
                            return growthApi.changePerson(person.id, { commissionBps: bps! });
                        }}
                        {...form}
                    />
                ) : (
                    <ChangeForm
                        title={`Code for ${name}`}
                        label="Code"
                        start={person.code ?? ''}
                        maxLength={32}
                        says={(typed) => codeWords(typed, person)}
                        save={(typed) => growthApi.changePerson(person.id, { code: typed.trim() })}
                        {...form}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

/*
 * One field in a dialog. `says`: what the change does, as it is typed, or what is wrong with it,
 * shown once Save was pressed or the field was left; `same` closes it with nothing to send.
 */
function ChangeForm({
    title,
    label,
    start,
    suffix,
    says,
    save,
    saving,
    setSaving,
    readAgain,
    onClose,
    ...input
}: {
    title: string;
    label: string;
    start: string;
    suffix?: ReactNode;
    says: (typed: string) => { same?: boolean; problem?: string; does?: string };
    save: (typed: string) => Promise<unknown>;
    saving: boolean;
    setSaving: (saving: boolean) => void;
    readAgain: () => Promise<void>;
    onClose: () => void;
    inputMode?: 'decimal';
    maxLength?: number;
}) {
    const id = useId();
    const [typed, setTyped] = useState(start);
    const [left, setLeft] = useState(false);
    const [refused, setRefused] = useState('');
    const { same, problem, does } = says(typed);
    const wrong = (left && problem) || refused;
    const note = wrong || does;
    async function submit() {
        setLeft(true);
        if (problem) return;
        if (same) return onClose();
        setSaving(true);
        setRefused('');
        try {
            await save(typed);
            await readAgain();
            onClose();
        } catch (error) {
            setRefused(unsure(error));
            void readAgain();
        } finally {
            setSaving(false);
        }
    }
    return (
        <form
            className="contents"
            noValidate
            onSubmit={(event) => {
                event.preventDefault();
                if (!saving) void submit();
            }}
        >
            <DialogHeader>
                <DialogTitle>{title}</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
                <label htmlFor={id} className="sr-only">
                    {label}
                </label>
                <div className="flex items-center gap-2">
                    <Input
                        id={id}
                        value={typed}
                        onChange={(event) => {
                            setTyped(event.target.value);
                            setRefused('');
                        }}
                        onBlur={() => setLeft(true)}
                        onFocus={(event) => event.target.select()}
                        autoComplete="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        aria-invalid={Boolean(wrong)}
                        aria-describedby={note ? `${id}-note` : undefined}
                        className={
                            suffix ? 'h-11 w-28 text-[15px] tabular-nums' : 'h-11 text-[15px]'
                        }
                        {...input}
                    />
                    {suffix && <span className="text-[15px] text-muted-foreground">{suffix}</span>}
                </div>
                {note && (
                    <p
                        id={`${id}-note`}
                        role={wrong ? 'alert' : undefined}
                        className={
                            wrong
                                ? 'text-[13px] text-destructive'
                                : 'text-[13px] text-muted-foreground'
                        }
                    >
                        {note}
                    </p>
                )}
            </div>
            <DialogFooter>
                <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
                    Cancel
                </Button>
                <Button type="submit" disabled={saving}>
                    <PendingLabel pending={saving} idle="Save" busy="Saving" />
                </Button>
            </DialogFooter>
        </form>
    );
}
