import type { ReactNode } from 'react';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';

/* The form and frame the account's dialogs share: Enter sends it, and it stays while it works. */
export function Shell({
    open,
    onOpenChange,
    pending,
    title,
    description,
    children,
    footer,
    onSubmit,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    pending: boolean;
    title: string;
    description?: ReactNode;
    children: ReactNode;
    footer: ReactNode;
    onSubmit: () => void;
}) {
    return (
        <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
            <DialogContent className="sm:max-w-[480px]">
                <form
                    noValidate
                    aria-busy={pending}
                    className="contents"
                    onSubmit={(event) => {
                        event.preventDefault();
                        onSubmit();
                    }}
                >
                    <DialogHeader>
                        <DialogTitle>{title}</DialogTitle>
                        {description && <DialogDescription>{description}</DialogDescription>}
                    </DialogHeader>
                    {children}
                    <DialogFooter>{footer}</DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
