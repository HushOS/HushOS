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
import { answerRunQuestion, useRunQuestion } from '@/lib/drive/transfers/downloads';

/* Before something a stranger sent, and that can run, reaches the computer (lib/drive/transfers/downloads.ts). */
export function RunQuestionDialog() {
    const asked = useRunQuestion();
    // As it closes it keeps what it asked.
    const [said, setSaid] = useState(asked);
    if (asked && asked !== said) setSaid(asked);
    const files = said?.files ?? [];
    const one = files.length === 1;
    return (
        <AlertDialog
            open={asked !== null}
            onOpenChange={(open) => {
                if (!open) answerRunQuestion(false);
            }}
        >
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle className="wrap-anywhere">
                        {one
                            ? `Download “${files[0]!.name}”?`
                            : `Download ${files.length} files that can run?`}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                        {one
                            ? 'Someone with the link added this. Open it only if you expected it.'
                            : 'Someone with the link added them. Open them only if you expected them.'}
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={() => answerRunQuestion(true)}>
                        Download
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}
