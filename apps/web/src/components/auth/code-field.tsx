import { cn } from 'cn';
import { type CSSProperties, type Ref, useImperativeHandle, useRef, useState } from 'react';
import { SECRET_FIELD } from '@/components/auth/password-input';

/*
 * Six digits, drawn as six cells over one real field: one label, one thing to paste into, and
 * one place a phone offers the code from an email. The cells are only its picture, hidden from
 * a screen reader. `onComplete` is told once each time a sixth digit makes a whole code.
 * A code that's wrong shakes the cells once; one that's right settles its digits (styles.css).
 */
const LENGTH = 6;
/* What was typed or pasted, as digits: "482 913", "482-913" and "Your code: 482913" all count. */
export const digitsOf = (value: string) => value.replace(/\D/g, '').slice(0, LENGTH);

export type CodeFieldHandle = { focus: () => void };

export function CodeField({
    ref,
    id,
    label,
    labelled = false,
    value,
    onChange,
    onComplete,
    autoFocus = true,
    busy = false,
    done = false,
    error,
}: {
    ref?: Ref<CodeFieldHandle>;
    id: string;
    label: string;
    /* The label in sight, where no title above the field says it. */
    labelled?: boolean;
    value: string;
    onChange: (value: string) => void;
    /* Where the sixth digit sends the code; without it the form's button does. */
    onComplete?: (value: string) => void;
    autoFocus?: boolean;
    /* While it is checked: read-only, not disabled, so the cursor stays in it. */
    busy?: boolean;
    /* The code was right. */
    done?: boolean;
    error?: string;
}) {
    // Drawn anew for each refusal, so the shake runs again; the field over them is never touched.
    const [refusal, setRefusal] = useState({ on: Boolean(error), count: error ? 1 : 0 });
    if (refusal.on !== Boolean(error))
        setRefusal({ on: Boolean(error), count: refusal.count + (error ? 1 : 0) });
    const input = useRef<HTMLInputElement>(null);
    useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }), []);
    // The cells show no cursor of their own, so typing always goes on at the end.
    const toEnd = (field: HTMLInputElement) =>
        field.setSelectionRange(field.value.length, field.value.length);
    return (
        <div className="flex flex-col gap-1.5">
            <label htmlFor={id} className={labelled ? 'text-[13px] font-semibold' : 'sr-only'}>
                {label}
            </label>
            <div className="group/code relative">
                <input
                    ref={input}
                    id={id}
                    // oxlint-disable-next-line jsx-a11y/no-autofocus -- the one field the step asks for
                    autoFocus={autoFocus}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    // Room for a pasted code with spaces or words around it; `digitsOf` cuts it.
                    maxLength={64}
                    value={value}
                    readOnly={busy}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? `${id}-error` : undefined}
                    onFocus={(event) => toEnd(event.currentTarget)}
                    onSelect={(event) => {
                        const field = event.currentTarget;
                        // A selection (select all, to replace or copy) is left as it is.
                        if (field.selectionStart === field.selectionEnd) toEnd(field);
                    }}
                    onKeyDown={(event) => {
                        // As every field here does; implicit submission has proven unreliable.
                        if (event.key !== 'Enter') return;
                        event.preventDefault();
                        if (!busy) event.currentTarget.form?.requestSubmit();
                    }}
                    onChange={(event) => {
                        const next = digitsOf(event.target.value);
                        onChange(next);
                        if (next.length === LENGTH && next !== value) onComplete?.(next);
                    }}
                    {...SECRET_FIELD}
                    // Its own text is see-through, never the field: iOS offers neither the emailed
                    // code nor Paste over a field with no opacity. Autofill's tint is held off too.
                    className="absolute inset-0 z-10 size-full cursor-text rounded-md bg-transparent text-base text-transparent caret-transparent outline-none [-webkit-text-fill-color:transparent] forced-color-adjust-none selection:bg-transparent autofill:[transition:background-color_99999s]"
                />
                <div
                    key={refusal.count}
                    aria-hidden="true"
                    data-code-wrong={refusal.on || undefined}
                    data-code-done={done || undefined}
                    className="grid grid-cols-6 gap-2"
                >
                    {Array.from({ length: LENGTH }, (_, index) => (
                        <span
                            key={index}
                            data-cell
                            style={{ '--i': index } as CSSProperties}
                            className={cn(
                                'flex h-14 min-w-0 items-center justify-center rounded-md border border-input bg-card font-mono text-2xl tabular-nums',
                                error && 'border-destructive ring-2 ring-destructive/40 ring-inset',
                                busy && !done && 'text-muted-foreground',
                                // The cell the next digit goes in, or the last once all are there.
                                index === Math.min(value.length, LENGTH - 1) &&
                                    'group-focus-within/code:border-ring group-focus-within/code:outline-2 group-focus-within/code:outline-solid group-focus-within/code:-outline-offset-2 group-focus-within/code:outline-ring',
                            )}
                        >
                            <span className="inline-block">{value[index]}</span>
                        </span>
                    ))}
                </div>
            </div>
            {error && (
                <p
                    id={`${id}-error`}
                    role="alert"
                    className="text-[13px] leading-snug text-destructive"
                >
                    {error}
                </p>
            )}
        </div>
    );
}
