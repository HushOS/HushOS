import { useLayoutEffect, useState } from 'react';
import type { FamilyArea } from '@/components/drive/family-area';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { whenReleased } from '@/lib/platform/pressing';

/* How long a key change goes on before it is said: most are over sooner, and say nothing. */
const SAID_AFTER_MS = 5_000;

/* When this tab first saw each folder's running key change, kept from one page of the folder to the next. */
const seen = new Map<string, { targetEpoch: number; at: number }>();
function firstSeen({ workspaceId, rotation }: FamilyArea) {
    if (!rotation) return null;
    const held = seen.get(workspaceId);
    if (held?.targetEpoch === rotation.targetEpoch) return held.at;
    const at = Date.now();
    seen.set(workspaceId, { targetEpoch: rotation.targetEpoch, at });
    return at;
}

/*
 * Whether the key change is said now: once it has gone on for a while, and gone with it. It moves the
 * list under it, so it never comes or goes while a pointer is pressed: the press lands where it began.
 */
function useKeyChangeSaid(area: FamilyArea, waiting: boolean) {
    const since = firstSeen(area);
    const [said, setSaid] = useState(false);
    useLayoutEffect(() => {
        if (waiting === said) return;
        let release = () => {};
        const turn = () => void (release = whenReleased(() => setSaid(waiting)));
        const left = waiting && since !== null ? since + SAID_AFTER_MS - Date.now() : 0;
        if (left <= 0) turn();
        const timer = left > 0 ? window.setTimeout(turn, left) : undefined;
        return () => {
            window.clearTimeout(timer);
            release();
        };
    }, [waiting, said, since]);
    return said;
}

/*
 * Why nothing can be added to a family folder right now, said plainly above
 * its list (plan section 5): its keys couldn't be checked on this device, the
 * server and the family's member list disagree about them, or a key change is
 * still walking the folder (decision D9: uploads wait in the queue until the
 * walk reaches it; other additions say so). Nothing when the folder can be
 * written. The first two ask for something, and are said at once.
 */
export function AreaNotice({ area, waiting }: { area: FamilyArea; waiting: boolean }) {
    const said = useKeyChangeSaid(area, waiting);
    if (area.write === 'read-only')
        return (
            <div className="mx-5 mb-3 sm:mx-8" data-area-state="read-only">
                <Alert variant="warning">
                    <AlertTitle>You can’t change this folder now</AlertTitle>
                    <AlertDescription>You can still open what’s in it.</AlertDescription>
                </Alert>
            </div>
        );
    if (area.write === 'keys-changed')
        return (
            <div className="mx-5 mb-3 sm:mx-8" data-area-state="keys-changed">
                <Alert variant="warning">
                    <AlertTitle>This folder needs checking again</AlertTitle>
                    <AlertDescription>You can still open what’s in it.</AlertDescription>
                    <AlertAction>
                        <Button variant="outline" onClick={area.recheck}>
                            Check again
                        </Button>
                    </AlertAction>
                </Alert>
            </div>
        );
    if (said)
        return (
            <div className="mx-5 mb-3 sm:mx-8" data-area-state="key-change">
                <Alert variant="info">
                    <AlertTitle>Updating this folder</AlertTitle>
                    <AlertDescription>
                        You can still open what’s in it. Uploads go on by themselves if this tab
                        stays open.
                    </AlertDescription>
                </Alert>
            </div>
        );
    return null;
}
