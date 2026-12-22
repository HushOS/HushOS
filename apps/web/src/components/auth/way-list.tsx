import { cn } from 'cn';
import {
    ChevronRightIcon,
    FingerprintIcon,
    type LucideIcon,
    MonitorSmartphoneIcon,
    RectangleEllipsisIcon,
    ScrollTextIcon,
    SmartphoneIcon,
} from 'lucide-react';
import { type ReactNode, type Ref, useId } from 'react';
import type { StepMethod } from '@hushos/auth/api';

/*
 * The ways to answer the second step, or to turn it on: each a row that says what it is and what
 * you need for it. A way that can't be used from here stays in the list and says why.
 */

/* Each way's name and mark: the mark says what it is at a glance, never a tile. */
export const ways: Record<StepMethod, { name: string; mark: LucideIcon }> = {
    webauthn: { name: 'Passkey', mark: FingerprintIcon },
    totp: { name: 'Authenticator app', mark: SmartphoneIcon },
    device: { name: 'Another device', mark: MonitorSmartphoneIcon },
    backup: { name: 'Backup code', mark: RectangleEllipsisIcon },
    phrase: { name: 'Recovery phrase', mark: ScrollTextIcon },
};

export function WayList({
    ref,
    label,
    children,
}: {
    ref?: Ref<HTMLUListElement>;
    label: string;
    children: ReactNode;
}) {
    return (
        <ul ref={ref} aria-label={label} className="m-0 flex list-none flex-col gap-2 p-0">
            {children}
        </ul>
    );
}

export function Way({
    method,
    name,
    need,
    badge,
    disabled,
    onChoose,
}: {
    method: StepMethod;
    /* Where the row is called something else than the way itself. */
    name?: string;
    need: string;
    badge?: ReactNode;
    disabled?: boolean;
    onChoose: () => void;
}) {
    const id = useId();
    const { mark: Mark, name: usual } = ways[method];
    return (
        <li>
            <button
                type="button"
                aria-labelledby={`${id}-name`}
                aria-describedby={`${id}-need`}
                disabled={disabled}
                onClick={onChoose}
                className={cn(
                    'flex min-h-14 w-full cursor-pointer items-center gap-3 rounded-xl border border-rule px-3.5 py-2.5 text-left outline-none transition-colors',
                    'enabled:hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default',
                )}
            >
                <Mark
                    aria-hidden="true"
                    className={cn(
                        'size-5 shrink-0',
                        disabled ? 'text-muted-foreground' : 'text-primary',
                    )}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex flex-wrap items-center gap-x-2">
                        <span
                            id={`${id}-name`}
                            className={cn(
                                'text-sm font-semibold',
                                disabled && 'text-muted-foreground',
                            )}
                        >
                            {name ?? usual}
                        </span>
                        {badge}
                    </span>
                    <span
                        id={`${id}-need`}
                        className="text-[13px] text-pretty text-muted-foreground"
                    >
                        {need}
                    </span>
                </span>
                {!disabled && (
                    <ChevronRightIcon
                        aria-hidden="true"
                        className="size-4 shrink-0 text-muted-foreground"
                    />
                )}
            </button>
        </li>
    );
}
