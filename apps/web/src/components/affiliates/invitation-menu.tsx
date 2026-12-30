import { EllipsisIcon } from 'lucide-react';
import { useState } from 'react';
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
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

/* What can be done with an open invitation, by whoever sent it and by an operator. */
export function InvitationMenu({
    email,
    busy,
    onTakeBack,
}: {
    email: string;
    busy: boolean;
    onTakeBack: () => void;
}) {
    const [asked, setAsked] = useState(false);
    return (
        <>
            <DropdownMenu>
                <DropdownMenuTrigger
                    render={
                        <Button
                            variant="ghost"
                            size="icon"
                            disabled={busy}
                            aria-label={`More for ${email}`}
                            className="text-muted-foreground hover:text-foreground"
                        />
                    }
                >
                    <EllipsisIcon className="size-5" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem variant="destructive" onClick={() => setAsked(true)}>
                        Take back
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <AlertDialog open={asked} onOpenChange={setAsked}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle className="wrap-anywhere">
                            Take back the invitation to {email}?
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            The link in their mail stops working.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Keep it</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() => {
                                setAsked(false);
                                onTakeBack();
                            }}
                        >
                            Take back
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}
