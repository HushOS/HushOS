import type { AddLinkView } from '@hushos/drive/api';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { refreshLinks } from '@/components/drive/sharing/add-link';
import { toast } from '@/components/ui/toast';
import { driveError } from '@/lib/drive/drive';
import { keepLink } from '@/lib/families/family-links';
import { cue } from '@/lib/platform/sounds';

/*
 * Keep, pressed on a link whose maker has gone: it goes on, and that is said. Answers null once nothing is asked
 * of it, and otherwise the link as it is now, which may ask for something else than it did.
 */
export function useKeepLink(workspaceId: string) {
    const queryClient = useQueryClient();
    const [working, setWorking] = useState(false);
    const failed = (description: string) => {
        cue('error');
        toast.add({ type: 'error', title: 'Couldn’t keep the link', description });
    };
    async function keep(link: AddLinkView) {
        setWorking(true);
        try {
            const now = await keepLink(workspaceId, link);
            if (now === 'kept') {
                cue('success', { volume: 0.4 });
                toast.add({ type: 'success', title: 'Link kept' });
            } else failed(now === 'gone' ? 'It has ended.' : 'It changed meanwhile.');
            return typeof now === 'string' ? null : now;
        } catch (cause) {
            failed(driveError(cause));
            return link;
        } finally {
            setWorking(false);
            void refreshLinks(queryClient, { id: link.nodeId });
        }
    }
    return { keep, working };
}
