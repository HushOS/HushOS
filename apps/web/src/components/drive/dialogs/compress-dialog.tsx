import type { DriveNode } from '@hushos/drive/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { DialogField } from '@/components/account/settings';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { driveKeys, folderQueryOptions } from '@/lib/drive/drive';
import { suggestedName } from '@/lib/drive/runs/save-runs';
import { COMPRESS_LIMITS, compressZipName, CompressRefused } from '@/lib/compress/format';
import { Unreadable, walkSelection, type Walked } from '@/lib/compress/selection';
import { compressRefusals, compressWords } from '@/lib/compress/words';
import { TOOL_FAILED } from '@/lib/tools/protocol';

/*
 * Compress (docs/file-tools-design.md, feature (f)): the selection walked (every folder listed, the
 * caps counted as it goes), what the zip will hold, its name (the next free one here, editable), and
 * the large-file card past 256 MB of files. A refusal replaces it all. Compressing runs in the
 * transfers panel; the dialog closes at once.
 */

type Look = { ok: true; walked: Walked } | { ok: false; message: string };

export function CompressDialog({
    folder,
    folderTitle,
    nodes,
    onOpenChange,
    onCompress,
}: {
    folder: DriveNode;
    /* The folder's own name for the zip's ("Trip.zip"); null at the top of the Drive. */
    folderTitle: string | null;
    /* Null while closed. */
    nodes: DriveNode[] | null;
    onOpenChange: (open: boolean) => void;
    onCompress: (job: { walked: Walked; name: string }) => void;
}) {
    return (
        <Dialog open={nodes !== null} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[480px]">
                {nodes && (
                    <CompressForm
                        key={nodes.map((node) => node.id).join()}
                        folder={folder}
                        folderTitle={folderTitle}
                        nodes={nodes}
                        onClose={() => onOpenChange(false)}
                        onCompress={onCompress}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

function CompressForm({
    folder,
    folderTitle,
    nodes,
    onClose,
    onCompress,
}: {
    folder: DriveNode;
    folderTitle: string | null;
    nodes: DriveNode[];
    onClose: () => void;
    onCompress: (job: { walked: Walked; name: string }) => void;
}) {
    const queryClient = useQueryClient();
    const [look, setLook] = useState<Look | null>(null);
    useEffect(() => {
        let live = true;
        walkSelection(
            nodes,
            async (each) =>
                (await queryClient.fetchQuery(folderQueryOptions(each.id, each.workspaceId)))
                    .children,
        ).then(
            (walked) => live && setLook({ ok: true, walked }),
            (error: unknown) => {
                if (!live) return;
                const message =
                    error instanceof Unreadable
                        ? compressWords.unreadable(error.itemName)
                        : error instanceof CompressRefused
                          ? (compressRefusals[error.code] ?? TOOL_FAILED)
                          : TOOL_FAILED;
                setLook({ ok: false, message });
            },
        );
        return () => {
            live = false;
        };
    }, [nodes, queryClient]);
    const zipName = compressZipName(
        nodes.map((node) => node.name),
        folderTitle,
    );
    const suggested = useQuery({
        // Under Drive's keys, so a lock clears the name with the listings it came from.
        queryKey: [...driveKeys.all, 'compress-name', folder.id, zipName],
        queryFn: () => suggestedName(queryClient, folder, zipName),
        staleTime: 0,
    });
    const [typed, setTyped] = useState<string | null>(null);
    const name = (typed ?? suggested.data ?? zipName).trim();
    const walked = look?.ok ? look.walked : null;
    const large = walked !== null && walked.plan.total > COMPRESS_LIMITS.cardFrom;

    return (
        <form
            className="contents"
            noValidate
            onSubmit={(event) => {
                event.preventDefault();
                if (!walked || !name) return;
                onClose();
                onCompress({ walked, name });
            }}
        >
            <DialogHeader>
                <DialogTitle>{compressWords.title(nodes.length, nodes[0]!.name)}</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col gap-3 text-sm" aria-busy={!look}>
                {!look && <p className="text-muted-foreground">{compressWords.counting}</p>}
                {look && !look.ok && (
                    <p className="text-destructive" role="alert">
                        {look.message}
                    </p>
                )}
                {walked && (
                    <>
                        <DialogField
                            label={compressWords.name}
                            value={typed ?? suggested.data ?? zipName}
                            onChange={(event) => setTyped(event.target.value)}
                            autoComplete="off"
                            spellCheck={false}
                        />
                        <p className="text-muted-foreground tabular-nums">
                            {compressWords.holds(
                                walked.plan.files,
                                walked.plan.folders,
                                walked.plan.total,
                            )}
                        </p>
                        {large && <p>{compressWords.large(walked.plan.total)}</p>}
                    </>
                )}
            </div>
            <DialogFooter>
                <Button type="button" variant="outline" onClick={onClose}>
                    {look && !look.ok ? compressWords.close : compressWords.cancel}
                </Button>
                {walked && (
                    <Button type="submit" disabled={!name}>
                        {large ? 'Continue' : compressWords.compress}
                    </Button>
                )}
            </DialogFooter>
        </form>
    );
}
