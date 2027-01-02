import type { AffiliatePlace } from '@hushos/billing/api';
import { useQueryClient } from '@tanstack/react-query';
import { PlusIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { DialogField } from '@/components/account/settings';
import { PendingLabel } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { inviteWords, unsure } from '@/lib/billing/affiliate-people';
import { growthApi } from '@/lib/billing/growth-api';
import { ownAffiliateQueryOptions } from '@/lib/billing/own-affiliate';

/* Somebody new below an affiliate: invited by email, and there once they said yes themselves. */
export function AddSomeone({ place }: { place: AffiliatePlace }) {
    const [open, setOpen] = useState(false);
    // Each opening starts with empty fields, and closing doesn't empty them on the way out.
    const [turn, setTurn] = useState(0);
    const [sending, setSending] = useState(false);
    return (
        <>
            <Button
                onClick={() => {
                    setTurn(turn + 1);
                    setOpen(true);
                }}
            >
                <PlusIcon />
                Add someone
            </Button>
            <Dialog open={open} onOpenChange={(next) => !sending && setOpen(next)}>
                <DialogContent className="sm:max-w-[460px]">
                    <InviteForm
                        key={turn}
                        place={place}
                        sending={sending}
                        setSending={setSending}
                        onClose={() => setOpen(false)}
                    />
                </DialogContent>
            </Dialog>
        </>
    );
}

type Field = 'email' | 'code' | 'commission';

function InviteForm({
    place,
    sending,
    setSending,
    onClose,
}: {
    place: AffiliatePlace;
    sending: boolean;
    setSending: (sending: boolean) => void;
    onClose: () => void;
}) {
    const id = useId();
    const queryClient = useQueryClient();
    const [typed, setTyped] = useState({ email: '', code: '', commission: '', mayBringIn: false });
    // What is wrong with a field shows once it was left, or once sending was tried.
    const [left, setLeft] = useState<ReadonlySet<Field>>(new Set());
    const [refused, setRefused] = useState('');
    const { problems, does, input } = inviteWords(typed, place);
    const change = (what: Partial<typeof typed>) => {
        setTyped({ ...typed, ...what });
        setRefused('');
    };
    const field = (name: Field) => ({
        value: typed[name],
        error: left.has(name) ? problems[name] : undefined,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
            change({ [name]: event.target.value }),
        onBlur: () => typed[name] && setLeft(new Set(left).add(name)),
        autoComplete: 'off',
        spellCheck: false,
    });
    async function send() {
        setLeft(new Set(['email', 'code', 'commission']));
        if (!input) return;
        setSending(true);
        setRefused('');
        const readAgain = () =>
            queryClient.invalidateQueries({ queryKey: ownAffiliateQueryOptions.queryKey });
        try {
            await growthApi.invitePerson(place.id, input);
            await readAgain();
            onClose();
            toast.add({ type: 'success', title: 'Invite sent' });
        } catch (error) {
            setRefused(unsure(error));
            void readAgain();
        } finally {
            setSending(false);
        }
    }
    return (
        <form
            className="contents"
            noValidate
            onSubmit={(event) => {
                event.preventDefault();
                if (!sending) void send();
            }}
        >
            <DialogHeader>
                <DialogTitle>Add someone</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col gap-4">
                <DialogField label="Email" type="email" {...field('email')} />
                <div className="grid grid-cols-2 items-start gap-3">
                    <DialogField
                        label="Code"
                        autoCapitalize="characters"
                        maxLength={32}
                        className="font-mono uppercase"
                        {...field('code')}
                    />
                    <DialogField
                        label="Commission (%)"
                        inputMode="decimal"
                        className="tabular-nums"
                        {...field('commission')}
                    />
                </div>
                {place.canLetAdd && (
                    <div className="flex min-h-9 items-center justify-between gap-4 pointer-coarse:min-h-11">
                        <label htmlFor={`${id}-adds`} className="text-[13px] font-semibold">
                            Can add people too
                        </label>
                        <Switch
                            id={`${id}-adds`}
                            checked={typed.mayBringIn}
                            onCheckedChange={(mayBringIn) => change({ mayBringIn })}
                        />
                    </div>
                )}
                {does && <p className="text-sm">{does}</p>}
                {refused && (
                    <p role="alert" className="text-[13px] text-destructive">
                        {refused}
                    </p>
                )}
            </div>
            <DialogFooter>
                <Button type="button" variant="outline" disabled={sending} onClick={onClose}>
                    Cancel
                </Button>
                <Button type="submit" disabled={sending}>
                    <PendingLabel pending={sending} idle="Send invite" busy="Sending" />
                </Button>
            </DialogFooter>
        </form>
    );
}
