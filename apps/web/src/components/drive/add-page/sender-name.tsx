import { useId, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
    nameError,
    nameToSend,
    rememberedName,
    rememberName,
} from '@/lib/drive/add-page/sender-name';

/* The name that goes with the files sent from then on. It leaves this field for the server sealed, or not at all. */
export function SenderName({
    field,
    onName,
}: {
    field: React.RefObject<HTMLInputElement | null>;
    onName: (name: string | null, wrong: boolean) => void;
}) {
    const id = useId();
    // Shown only once the link has opened on this device: never on the server, which knows of no name.
    const [name, setName] = useState(() => rememberedName() ?? '');
    const [remember, setRemember] = useState(name !== '');
    const error = nameError(name);
    function typed(value: string) {
        setName(value);
        onName(nameToSend(value), Boolean(nameError(value)));
    }
    return (
        <div className="flex flex-col gap-1.5">
            <label htmlFor={id} className="text-[13px] font-semibold">
                Your name (optional)
            </label>
            <Input
                ref={field}
                id={id}
                autoComplete="name"
                autoCapitalize="words"
                spellCheck={false}
                value={name}
                onChange={(event) => typed(event.target.value)}
                onBlur={() => remember && rememberName(nameToSend(name))}
                aria-invalid={Boolean(error) || undefined}
                aria-describedby={error ? `${id}-error` : undefined}
            />
            {error && (
                <p id={`${id}-error`} role="alert" className="text-[13px] text-destructive">
                    {error}
                </p>
            )}
            <label
                htmlFor={`${id}-remember`}
                className="flex min-h-9 w-fit cursor-pointer items-center gap-2.5 text-sm pointer-coarse:min-h-11"
            >
                <Checkbox
                    id={`${id}-remember`}
                    checked={remember}
                    onCheckedChange={(value) => {
                        setRemember(value === true);
                        rememberName(value === true ? nameToSend(name) : null);
                    }}
                />
                Remember my name
            </label>
        </div>
    );
}
