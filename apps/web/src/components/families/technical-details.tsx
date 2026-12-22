import type { GroupView } from '@hushos/crypto';
import { useRef, useState } from 'react';
import { Setting } from '@/components/account/settings';
import { FolderKeys } from '@/components/families/key-changes';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { AreaState } from '@/lib/groups/sync';

/*
 * What this device checked of the family, for whoever goes looking (the family page's menu):
 * its member list, its keys, and each family folder's, with Replace keys for those who manage
 * it. It stays mounted while closed, so a folder whose keys are being replaced still says so
 * when it is opened again.
 */
export function TechnicalDetailsDialog({
    userId,
    groupId,
    family,
    view,
    areas,
    manager,
    names,
    open,
    onOpenChange,
}: {
    userId: string;
    groupId: string;
    family: string;
    /* Null until the family is checked on this device. */
    view: GroupView | null;
    areas: readonly AreaState[];
    manager: boolean;
    names: Record<string, string>;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const [replacing, setReplacing] = useState<string | null>(null);
    // The title takes focus: the first button is a Replace keys, which a stray Enter would press.
    const title = useRef<HTMLHeadingElement>(null);
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[600px]" data-family-technical initialFocus={title}>
                <DialogHeader>
                    <DialogTitle ref={title} tabIndex={-1} className="outline-none">
                        Technical details
                    </DialogTitle>
                </DialogHeader>
                <div className="flex flex-col">
                    {view ? (
                        <>
                            <Setting label="Member list version">
                                <span className="tabular-nums">{view.rosterVersion}</span>
                            </Setting>
                            <Setting label="Member list digest">
                                <span className="font-mono text-sm break-all">
                                    {view.rosterDigest}
                                </span>
                            </Setting>
                            <Setting label="Family key version">
                                <span className="tabular-nums">{view.groupKeyVersion}</span>
                            </Setting>
                            <Setting
                                label="Family folders"
                                below={
                                    <FolderKeys
                                        userId={userId}
                                        groupId={groupId}
                                        family={family}
                                        areas={areas}
                                        manager={manager}
                                        busy={replacing}
                                        setBusy={setReplacing}
                                    />
                                }
                            >
                                <span className="tabular-nums">
                                    {Object.keys(view.areas).length}
                                </span>
                            </Setting>
                            {view.deadBranches.length > 0 && (
                                <Setting label="Dropped changes">
                                    {view.deadBranches
                                        .map(
                                            (branch) =>
                                                `version ${branch.version} by ${names[branch.signerUserId] ?? 'a former manager'}`,
                                        )
                                        .join(', ')}
                                </Setting>
                            )}
                        </>
                    ) : (
                        <Setting label="Member list">
                            <span className="text-muted-foreground">
                                Not checked on this device yet.
                            </span>
                        </Setting>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}
