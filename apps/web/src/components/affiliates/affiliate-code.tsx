import { LinkIcon } from 'lucide-react';
import { toast } from '@/components/ui/toast';
import { cue } from '@/lib/platform/sounds';

/*
 * Somebody's code. A click copies the link to their page, which is what gets passed on; while their
 * code doesn't work there is nothing to pass on, and it is only text.
 */
export function AffiliateCode({
    affiliate: { code, live, whose, url },
}: {
    /* `whose`: as in "Copy Ada’s link". */
    affiliate: { code: string; live: boolean; whose: string; url: string };
}) {
    if (!live) return <span className="font-mono">{code}</span>;
    async function copy() {
        try {
            await navigator.clipboard.writeText(url);
            cue('success', { volume: 0.4 });
            toast.add({ type: 'success', title: 'Link copied', description: url });
        } catch {
            cue('error');
            toast.add({ type: 'error', title: 'Copy failed', description: url });
        }
    }
    return (
        <button
            type="button"
            aria-label={`Copy ${whose} link`}
            onClick={() => void copy()}
            className="relative inline-flex cursor-copy items-center gap-1.5 rounded-sm font-mono outline-none hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-3"
        >
            {code}
            <LinkIcon aria-hidden="true" className="size-[13px] text-muted-foreground" />
        </button>
    );
}
