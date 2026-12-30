import type { AffiliateInput, AffiliateView } from '@hushos/billing/api';
import { cn } from 'cn';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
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
import {
    Autocomplete,
    AutocompleteContent,
    AutocompleteInput,
    AutocompleteItem,
    AutocompleteList,
} from '@/components/ui/autocomplete';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { adminAccountsQueryOptions } from '@/lib/admin/admin';
import {
    type AffiliateDraft,
    type DraftField,
    draftBelow,
    draftFrom,
    editPatch,
    emptyDraft,
    readDraft,
} from '@/lib/admin/affiliate-form';
import { rateWords } from '@/lib/admin/affiliate-tree';
import { allBelow, chainAbove } from '@/lib/billing/affiliate-tree';
import { describeCommission } from '@/lib/billing/growth';
import { growthApi } from '@/lib/billing/growth-api';
import { basisPoints } from '@/lib/billing/percent';
import { noAnswer } from '@/lib/platform/no-answer';
import { useDebouncedValue } from '@/lib/platform/use-debounced-value';

export function failure(error: unknown) {
    return error instanceof Error ? error.message : 'Please try again.';
}

const DURATIONS: { value: AffiliateInput['duration']; label: string }[] = [
    { value: 'forever', label: 'Always' },
    { value: 'once', label: 'First payment' },
    { value: 'repeating', label: 'Some months' },
];

/*
 * Add somebody at the top, or below another one (`above`), or change one: the same fields each time,
 * in a dialog. A change to the code or the discount is made at the payment provider first. Only what
 * was changed here is sent, compared with what the form opened with.
 */
export function AffiliateDialog({
    affiliate,
    above,
    all,
    open,
    onOpenChange,
    onSaved,
}: {
    affiliate?: AffiliateView;
    above?: AffiliateView;
    all: AffiliateView[];
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSaved: () => Promise<unknown>;
}) {
    const id = useId();
    const [opened] = useState<AffiliateDraft>(() => {
        if (affiliate) return draftFrom(affiliate);
        return above ? draftBelow(chainAbove(above, all).at(-1) ?? above) : emptyDraft;
    });
    const [form, setForm] = useState(opened);
    // A field's error shows once it has been left, or once save was tried.
    const [left, setLeft] = useState<ReadonlySet<DraftField>>(new Set());
    const [tried, setTried] = useState(false);
    const [pending, setPending] = useState(false);
    // Pending covers Unlink and Remove email too, so Save waits for them; its label is its own.
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const over = affiliate ? chainAbove(affiliate, all)[0] : above;
    const below = affiliate ? allBelow(affiliate, all) : [];
    const reading = readDraft(form);
    const bps = basisPoints(form.commission);
    const tooMuch =
        over && bps !== null && bps > over.commissionBps
            ? `${over.name} gets ${describeCommission(over.commissionBps)}. Nobody below can get more.`
            : undefined;
    const errors = { ...reading.errors, ...(tooMuch ? { commission: tooMuch } : {}) };
    const fieldError = (field: DraftField) =>
        tried || left.has(field) ? errors[field] : undefined;
    const leave = (field: DraftField) => setLeft((current) => new Set(current).add(field));
    async function submit(event: React.FormEvent) {
        event.preventDefault();
        setTried(true);
        if (!reading.ok || tooMuch) return;
        const patch = editPatch(reading.input, opened);
        setPending(true);
        setSaving(true);
        setError('');
        try {
            if (affiliate) {
                if (Object.keys(patch).length) {
                    const saved = await growthApi.updateAffiliate(affiliate.id, patch);
                    toast.add({ type: 'success', title: `${saved.name} updated` });
                }
            } else {
                const { percentOff, duration, durationMonths, ...rest } = reading.input;
                const created = await growthApi.createAffiliate({
                    ...rest,
                    ...(above
                        ? // As the one at the top has it when it is saved, unless it was changed here.
                          {
                              parentId: above.id,
                              ...('percentOff' in patch ? { percentOff } : {}),
                              ...('duration' in patch ? { duration, durationMonths } : {}),
                          }
                        : { percentOff, duration, durationMonths }),
                });
                toast.add({
                    type: 'success',
                    title: `${created.name} added`,
                    description: created.url,
                });
            }
            await onSaved();
            onOpenChange(false);
        } catch (cause) {
            setError(
                noAnswer(cause)
                    ? 'No answer. It may be saved: close this and check the list.'
                    : failure(cause),
            );
            await onSaved();
        } finally {
            setPending(false);
            setSaving(false);
        }
    }
    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                if (!pending) onOpenChange(next);
            }}
        >
            <DialogContent className="sm:max-w-[560px]">
                <form onSubmit={(event) => void submit(event)} className="contents" noValidate>
                    <DialogHeader>
                        <DialogTitle>
                            {affiliate
                                ? `Edit ${affiliate.name}`
                                : above
                                  ? `Add below ${above.name}`
                                  : 'Add affiliate'}
                        </DialogTitle>
                    </DialogHeader>
                    <AffiliateFields
                        id={id}
                        form={form}
                        onChange={setForm}
                        affiliate={affiliate}
                        above={over}
                        // What the rate means for the one above and those below, once there is one.
                        means={
                            bps !== null && !tooMuch && (over || below.length)
                                ? rateWords(bps, over, below)
                                : undefined
                        }
                        fieldError={fieldError}
                        onLeave={leave}
                        onSaved={onSaved}
                        pending={pending}
                        onPending={setPending}
                    />
                    {error && (
                        <p role="alert" className="text-[13px] text-destructive">
                            {error}
                        </p>
                    )}
                    <DialogFooter>
                        <Button
                            type="button"
                            variant="outline"
                            disabled={pending}
                            onClick={() => onOpenChange(false)}
                        >
                            Cancel
                        </Button>
                        <Button type="submit" disabled={pending}>
                            {affiliate ? (saving ? 'Saving' : 'Save') : saving ? 'Adding' : 'Add'}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

/* A label above, the control, and one line below: the error when there is one, else the hint. */
function Field({
    id,
    label,
    wide,
    hint,
    error,
    action,
    children,
}: {
    id: string;
    label: string;
    wide?: boolean;
    hint?: string;
    error?: string;
    /* A quiet control at the end of the label's line. */
    action?: React.ReactNode;
    children: React.ReactNode;
}) {
    return (
        <div className={cn('flex min-w-0 flex-col gap-1.5', wide && 'sm:col-span-2')}>
            <div className="flex items-baseline justify-between gap-3">
                <label htmlFor={id} className="text-[13px] font-semibold">
                    {label}
                </label>
                {action}
            </div>
            {children}
            {error ? (
                <p id={`${id}-note`} role="alert" className="text-[13px] text-destructive">
                    {error}
                </p>
            ) : hint ? (
                <p id={`${id}-note`} className="text-[13px] text-muted-foreground">
                    {hint}
                </p>
            ) : null}
        </div>
    );
}

/* What a control under Field needs to point at its line, and to show it is wrong. */
const described = (id: string, note: string | undefined) =>
    note ? { 'aria-describedby': `${id}-note`, 'aria-invalid': true as const } : {};

// 16px on phones (iOS zooms a smaller field on focus), 15px from sm.
const small = 'sm:text-[15px]';

/*
 * Whether a slug or code typed here is another affiliate's, asked once the
 * typing pauses. A convenience only: saving checks the same rule on the
 * server, and that answer is the one that counts. An answer for anything but
 * what the field holds now is never shown.
 */
function useHandleTaken(value: string, except: string | undefined) {
    const typed = value.trim();
    const settled = useDebouncedValue(typed, 300);
    const current = settled === typed && typed.length > 0;
    const check = useQuery({
        queryKey: ['growth', 'affiliate-handle', settled.toLowerCase(), except ?? null],
        queryFn: ({ signal }) => growthApi.affiliateHandle(settled, except, signal),
        enabled: current,
        staleTime: 5_000,
        retry: false,
    });
    return current && check.data?.free === false;
}

const TAKEN = 'Taken by another affiliate';

/* An account by name or email, or any email: one with no account yet is linked when that person signs up. */
function AccountField({
    id,
    value,
    onChange,
    onBlur,
    error,
    placeholder,
    action,
}: {
    id: string;
    value: string;
    onChange: (value: string) => void;
    onBlur: () => void;
    error?: string;
    placeholder: string;
    action?: React.ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const typed = value.trim();
    const query = useDebouncedValue(typed, 300);
    const search = useQuery({
        ...adminAccountsQueryOptions({ q: query }),
        enabled: open && query.length >= 2,
    });
    // Only the answer for what the field holds now: a list for an earlier search could be
    // picked with Enter before the new one arrives, and fill in someone else's email.
    const accounts =
        typed.length >= 2 && query === typed && !search.isPlaceholderData
            ? (search.data?.accounts.slice(0, 6) ?? [])
            : [];
    return (
        <Field
            id={id}
            label="Their account"
            wide
            hint="An email with no account yet is linked when that person signs up."
            error={error}
            action={action}
        >
            <Autocomplete
                items={accounts}
                filter={null}
                value={value}
                onValueChange={(next) => onChange(next)}
                itemToStringValue={(account) => account.email}
                open={open && accounts.length > 0}
                onOpenChange={setOpen}
            >
                <AutocompleteInput
                    id={id}
                    className={small}
                    // Text, not email: the list's Home and End keys set the caret, which an
                    // email input refuses with an error.
                    type="text"
                    inputMode="email"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={placeholder}
                    onFocus={() => setOpen(true)}
                    // Closed with the field: a search still on its way must not open the list
                    // over whatever has focus now.
                    onBlur={() => {
                        setOpen(false);
                        onBlur();
                    }}
                    // The line below is always there: the hint, or the error in its place.
                    aria-describedby={`${id}-note`}
                    aria-invalid={error ? true : undefined}
                />
                <AutocompleteContent aria-busy={search.isFetching || undefined}>
                    <AutocompleteList>
                        {(account: (typeof accounts)[number]) => (
                            <AutocompleteItem key={account.id} value={account}>
                                <span className="flex min-w-0 flex-col">
                                    <span className="truncate font-semibold">{account.name}</span>
                                    <span className="truncate text-[13px] text-muted-foreground">
                                        {account.email}
                                    </span>
                                </span>
                            </AutocompleteItem>
                        )}
                    </AutocompleteList>
                </AutocompleteContent>
            </Autocomplete>
        </Field>
    );
}

/*
 * Takes the creator's account away, at once and apart from Save: "Unlink" for
 * a linked account, after asking, since its email may not be at hand to link
 * it again; "Remove email" for an email still waiting for its account, which is shown.
 */
function AccountUnlink({
    affiliate,
    onSaved,
    pending: busy,
    onPending: setBusy,
}: {
    affiliate: AffiliateView;
    onSaved: () => Promise<unknown>;
    /* The dialog's one pending state: Save and this never run at once. */
    pending: boolean;
    onPending: (pending: boolean) => void;
}) {
    const [asking, setAsking] = useState(false);
    const linked = Boolean(affiliate.userId);
    async function unlink() {
        setBusy(true);
        try {
            await growthApi.updateAffiliate(affiliate.id, { userEmail: null });
            await onSaved();
            toast.add({
                type: 'success',
                title: linked ? 'Account unlinked' : 'Email removed',
            });
        } catch (error) {
            toast.add({ type: 'error', title: 'That didn’t work', description: failure(error) });
        } finally {
            setBusy(false);
            setAsking(false);
        }
    }
    return (
        <>
            <Button
                type="button"
                variant="link"
                className="text-[13px] text-muted-foreground hover:text-foreground pointer-coarse:-my-3 pointer-coarse:py-3"
                disabled={busy}
                aria-label={
                    linked ? 'Unlink their account' : `Remove email ${affiliate.pendingEmail}`
                }
                onClick={() => (linked ? setAsking(true) : void unlink())}
            >
                {linked ? 'Unlink' : 'Remove email'}
            </Button>
            <AlertDialog open={asking} onOpenChange={(next) => !busy && setAsking(next)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Unlink their account?</AlertDialogTitle>
                        <AlertDialogDescription>
                            {affiliate.name} stops seeing their code and earnings in their Drive.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={busy}>Keep it</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            disabled={busy}
                            onClick={() => void unlink()}
                        >
                            {busy ? 'Unlinking' : 'Unlink'}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}

/*
 * Every field in a compact grid: two a row on a wide screen, stacked on a phone. Of somebody who was
 * removed only what still counts: their rate while they earn, their account and the notes.
 */
function AffiliateFields({
    id,
    form,
    onChange,
    affiliate,
    above,
    means,
    fieldError,
    onLeave,
    onSaved,
    pending,
    onPending,
}: {
    id: string;
    form: AffiliateDraft;
    onChange: React.Dispatch<React.SetStateAction<AffiliateDraft>>;
    affiliate?: AffiliateView;
    above?: AffiliateView;
    means?: string;
    fieldError: (field: DraftField) => string | undefined;
    onLeave: (field: DraftField) => void;
    onSaved: () => Promise<unknown>;
    pending: boolean;
    onPending: (pending: boolean) => void;
}) {
    const set = <K extends keyof AffiliateDraft>(key: K, value: AffiliateDraft[K]) =>
        onChange((current) => ({ ...current, [key]: value }));
    const slugTaken = useHandleTaken(form.slug, affiliate?.id);
    const codeTaken = useHandleTaken(form.code, affiliate?.id);
    const percentError = fieldError('percentOff');
    const commissionError = fieldError('commission');
    const monthsError = fieldError('durationMonths');
    const removed = Boolean(affiliate?.endedAt);
    const level = affiliate?.level ?? (above?.level ?? 0) + 1;
    return (
        <div className="grid gap-4 sm:grid-cols-2">
            {!removed && (
                <>
                    <Field id={`${id}-name`} label="Name" wide>
                        <Input
                            id={`${id}-name`}
                            className={small}
                            value={form.name}
                            onChange={(event) => set('name', event.target.value)}
                            placeholder="Ada on YouTube"
                            required
                            maxLength={100}
                        />
                    </Field>
                    <Field
                        id={`${id}-slug`}
                        label="Page slug"
                        error={slugTaken ? TAKEN : undefined}
                    >
                        <Input
                            id={`${id}-slug`}
                            className={cn(small, 'font-mono')}
                            value={form.slug}
                            onChange={(event) => set('slug', event.target.value)}
                            placeholder="ada"
                            required
                            maxLength={40}
                            autoCapitalize="none"
                            spellCheck={false}
                            pattern="[A-Za-z0-9-]+"
                            {...described(`${id}-slug`, slugTaken ? TAKEN : undefined)}
                        />
                    </Field>
                    <Field id={`${id}-code`} label="Code" error={codeTaken ? TAKEN : undefined}>
                        <Input
                            id={`${id}-code`}
                            className={cn(small, 'font-mono uppercase')}
                            value={form.code}
                            onChange={(event) => set('code', event.target.value)}
                            placeholder="ADA20"
                            required
                            minLength={3}
                            maxLength={32}
                            autoCapitalize="characters"
                            spellCheck={false}
                            pattern="[A-Za-z0-9]+"
                            {...described(`${id}-code`, codeTaken ? TAKEN : undefined)}
                        />
                    </Field>
                    <Field id={`${id}-percent`} label="Percent off" error={percentError}>
                        <Input
                            id={`${id}-percent`}
                            className={cn(small, 'tabular-nums')}
                            inputMode="numeric"
                            autoComplete="off"
                            value={form.percentOff}
                            onChange={(event) => set('percentOff', event.target.value)}
                            onBlur={() => onLeave('percentOff')}
                            required
                            {...described(`${id}-percent`, percentError)}
                        />
                    </Field>
                    <Field id={`${id}-duration`} label="Discount lasts" error={monthsError}>
                        <div className="flex gap-1">
                            <Select
                                value={form.duration}
                                onValueChange={(value) =>
                                    set('duration', value as AffiliateInput['duration'])
                                }
                                items={DURATIONS}
                            >
                                <SelectTrigger
                                    id={`${id}-duration`}
                                    className={cn(small, 'min-w-0 flex-1')}
                                >
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {DURATIONS.map((entry) => (
                                        <SelectItem key={entry.value} value={entry.value}>
                                            {entry.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            {form.duration === 'repeating' && (
                                <Input
                                    aria-label="Months"
                                    className={cn(small, 'w-20 tabular-nums')}
                                    inputMode="numeric"
                                    autoComplete="off"
                                    value={form.durationMonths}
                                    onChange={(event) => set('durationMonths', event.target.value)}
                                    onBlur={() => onLeave('durationMonths')}
                                    {...described(`${id}-duration`, monthsError)}
                                />
                            )}
                        </div>
                    </Field>
                </>
            )}
            {!affiliate?.earningEndedAt && (
                <Field
                    id={`${id}-commission`}
                    label="Commission %"
                    wide
                    error={commissionError}
                    hint={means}
                >
                    <Input
                        id={`${id}-commission`}
                        className={cn(small, 'tabular-nums')}
                        inputMode="decimal"
                        autoComplete="off"
                        value={form.commission}
                        onChange={(event) => set('commission', event.target.value)}
                        onBlur={() => onLeave('commission')}
                        required
                        aria-describedby={
                            commissionError || means ? `${id}-commission-note` : undefined
                        }
                        aria-invalid={commissionError ? true : undefined}
                    />
                </Field>
            )}
            {!removed && level < 3 && (
                <label
                    htmlFor={`${id}-bring`}
                    className="flex min-h-9 items-center justify-between gap-3 text-[13px] font-semibold sm:col-span-2 pointer-coarse:min-h-11"
                >
                    May bring in others
                    <Switch
                        id={`${id}-bring`}
                        checked={form.mayBringIn}
                        onCheckedChange={(value) => set('mayBringIn', value)}
                    />
                </label>
            )}
            {!affiliate?.accountDeleted && (
                <AccountField
                    id={`${id}-email`}
                    value={form.userEmail}
                    onChange={(value) => set('userEmail', value)}
                    onBlur={() => onLeave('userEmail')}
                    error={fieldError('userEmail')}
                    placeholder={
                        affiliate?.pendingEmail
                            ? `Waiting for ${affiliate.pendingEmail} to sign up`
                            : affiliate?.userId
                              ? 'Linked. Another email changes it.'
                              : 'Optional: name or email'
                    }
                    action={
                        affiliate && (affiliate.userId || affiliate.pendingEmail) ? (
                            <AccountUnlink
                                affiliate={affiliate}
                                onSaved={onSaved}
                                pending={pending}
                                onPending={onPending}
                            />
                        ) : undefined
                    }
                />
            )}
            <Field id={`${id}-notes`} label="Notes" wide>
                <Textarea
                    id={`${id}-notes`}
                    className={cn(small, 'min-h-0 resize-y')}
                    rows={3}
                    value={form.notes}
                    onChange={(event) => set('notes', event.target.value)}
                    placeholder="How to pay them, agreed terms"
                    maxLength={2000}
                />
            </Field>
        </div>
    );
}
