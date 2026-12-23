import { cn } from 'cn';
import { sentWords, type Sent } from '@/lib/drive/sent-by';

/*
 * "Maya, by link": who sent a file through a link, as they typed it (lib/drive/sent-by.ts). A long name
 * is cut, never the words after it.
 */
export function SentLine({
    sent,
    id,
    className,
}: {
    sent: Sent;
    id?: string | undefined;
    className?: string;
}) {
    return (
        <span
            id={id}
            data-sent
            title={sentWords(sent)}
            className={cn('flex min-w-0 text-xs text-muted-foreground', className)}
        >
            {sent.name ? (
                <>
                    <bdi className="truncate">{sent.name}</bdi>
                    <span className="shrink-0">, by link</span>
                </>
            ) : (
                <span className="truncate">{sentWords(sent)}</span>
            )}
        </span>
    );
}
