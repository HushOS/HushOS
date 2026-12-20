import type { DriveNode } from '@hushos/drive/client';
import { cn } from 'cn';
import { useEffect } from 'react';
import { firstName } from '@/components/drive/sharing/add-someone';
import { useSignerNames } from '@/components/drive/sharing/unverified-mark';
import { useAuthView } from '@/lib/auth/auth-view';
import { restoredSeen, useRestored, type Restored } from '@/lib/drive/restored';
import { restoredWords } from '@/lib/trust/integrity-lines';

/* What describes a restored item's name to a screen reader: the line's id, or nothing. */
export function useRestoredLine(node: Pick<DriveNode, 'id'>) {
    const restored = useRestored(node.id);
    return { restored, id: restored ? `restored-${node.id}` : undefined };
}

/*
 * “Restored after Carol’s change”: what HushOS put right after someone else's move or rename
 * (lib/drive/restored.ts). Plain secondary text in the place a row has for a second line, so nothing
 * moves as it comes or goes.
 */
export function RestoredLine({
    restored,
    id,
    short,
    className,
}: {
    restored: Restored;
    id?: string | undefined;
    short?: boolean;
    className?: string;
}) {
    const userId = useAuthView((state) => state.unlockedUserId);
    const words = restoredWords(restored.by, useSignerNames(userId, true), firstName, short);
    return (
        <span
            id={id}
            data-restored
            className={cn('block truncate text-xs text-muted-foreground', className)}
        >
            {words}
        </span>
    );
}

/* Info's line for the same, which counts as seen once Info closes or moves to another item. */
export function RestoredNote({ node }: { node: Pick<DriveNode, 'id'> }) {
    const restored = useRestored(node.id);
    return restored && <SeenWhenGone key={node.id} id={node.id} restored={restored} />;
}
/* Shown and closed at once, as StrictMode does to every effect, isn't seen. */
const A_MOMENT_MS = 500;
function SeenWhenGone({ id, restored }: { id: string; restored: Restored }) {
    useEffect(() => {
        const shown = performance.now();
        return () => {
            if (performance.now() - shown > A_MOMENT_MS) restoredSeen(id);
        };
    }, [id]);
    return <RestoredLine restored={restored} className="text-[13px] whitespace-normal" />;
}
