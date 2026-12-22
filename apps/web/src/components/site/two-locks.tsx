import { LockIcon, LockOpenIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';

/*
 * The post-quantum post's hands-on piece: break either of a share's two methods, or both, and see
 * whether the share opens. The rule is the seal's own (packages/crypto/src/primitives/sealing.ts):
 * one key is worked out from the X25519 secret and the ML-KEM-768 secret together, so whoever is
 * missing one of them has nothing. Beside it, the same share sealed the older way, with X25519
 * alone, which HushOS never makes. No cryptography runs here.
 */

function line(classical: boolean, quantum: boolean) {
    if (classical && quantum)
        return 'Now it opens. Someone would have to break both, and have a copy of the locked share.';
    if (classical)
        return 'This is the day people worry about. With one lock the share is open. With two, it stays shut.';
    if (quantum)
        return 'Suppose the newer method turns out to have a flaw. The older one still holds the share shut.';
    return 'Both methods hold, and nobody gets in. Now break one.';
}

export function TwoLocks() {
    const [classical, setClassical] = useState(false);
    const [quantum, setQuantum] = useState(false);
    const id = useId();
    const breaks = [
        { key: 'classical', label: 'Break X25519', checked: classical, set: setClassical },
        { key: 'quantum', label: 'Break ML-KEM-768', checked: quantum, set: setQuantum },
    ];
    const shares = [
        { name: 'Sealed with X25519 alone', open: classical },
        { name: 'Sealed with both, as HushOS does', open: classical && quantum },
    ];
    return (
        <section
            aria-labelledby={`${id}-title`}
            className="mt-6 grid gap-5 rounded-xl bg-muted/70 p-5 sm:p-6"
        >
            <p id={`${id}-title`} className="text-lg font-bold">
                Break a lock
            </p>
            <div className="flex flex-wrap gap-x-7 gap-y-1">
                {breaks.map(({ key, label, checked, set }) => (
                    <label
                        key={key}
                        htmlFor={`${id}-${key}`}
                        className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[15px]"
                    >
                        <Checkbox
                            id={`${id}-${key}`}
                            checked={checked}
                            onCheckedChange={(value) => set(value === true)}
                        />
                        {label}
                    </label>
                ))}
            </div>
            <div aria-live="polite" aria-atomic="true" className="grid gap-4">
                <dl className="m-0 flex flex-col">
                    {shares.map(({ name, open }) => (
                        <div
                            key={name}
                            className="flex items-center justify-between gap-4 border-b border-rule py-3 text-[15px]"
                        >
                            <dt>{name}</dt>
                            <dd className="m-0 flex shrink-0 items-center gap-2 font-bold">
                                {open ? (
                                    <LockOpenIcon aria-hidden="true" className="size-4" />
                                ) : (
                                    <LockIcon aria-hidden="true" className="size-4 text-primary" />
                                )}
                                {open ? 'Open' : 'Shut'}
                            </dd>
                        </div>
                    ))}
                </dl>
                {/* Room for its longest line, so nothing below moves. */}
                <p className="m-0 min-h-[5.5rem] text-[17px] leading-relaxed text-pretty sm:min-h-[3.5rem]">
                    {line(classical, quantum)}
                </p>
            </div>
        </section>
    );
}
