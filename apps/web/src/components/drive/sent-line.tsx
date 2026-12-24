import { cn } from 'cn';
import { sentWords, type Sent } from '@/lib/drive/sent-by';

/*
 * "Maya, by link": who sent a file through a link, as they typed it (lib/drive/sent-by.ts). A long name
 * is cut, never the words after it. Of a file made from one that was sent, where that is from.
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
    const words = !sent.made ? sentWords(sent) : `From ${sent.name ? sentWords(sent) : 'a link'}`;
    return (
        <span
            id={id}
            data-sent
            title={words}
            className={cn('flex min-w-0 text-xs text-muted-foreground', className)}
        >
            {sent.name ? (
                <>
                    {sent.made && <span className="shrink-0 whitespace-pre">From </span>}
                    <bdi className="truncate">{sent.name}</bdi>
                    <span className="shrink-0">, by link</span>
                </>
            ) : (
                <span className="truncate">{words}</span>
            )}
        </span>
    );
}
