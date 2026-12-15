import type { DriveNode } from '@hushos/drive/client';
import { useNavigate } from '@tanstack/react-router';
import { driveClient, groupOfSpace } from '@/lib/drive/drive';
import { folderTarget, nodeTarget } from '@/lib/drive/everywhere';

/*
 * Where a node lives and how to open it from anywhere: a folder by going in, a file by previewing
 * it in its folder, in one's own Drive or in the family folder it is in.
 */
export function useOpenNode() {
    const navigate = useNavigate();
    const rootId = driveClient.drawnWorkspace?.root?.id ?? null;
    const here = (workspaceId?: string | null) => ({
        rootId,
        family: Boolean(workspaceId && groupOfSpace(workspaceId)),
    });
    const folderLink = (folderId: string, workspaceId?: string | null) =>
        folderTarget(folderId, here(workspaceId));
    return {
        folderLink,
        /* The link a node opens at, or null for a top folder. */
        nodeLink: (node: DriveNode) => nodeTarget(node, here(node.workspaceId)),
        open: (node: DriveNode) => {
            const target = nodeTarget(node, here(node.workspaceId));
            if (target) void navigate(target);
        },
        reveal: (node: DriveNode) => {
            if (node.parentId) void navigate(folderLink(node.parentId, node.workspaceId));
        },
    };
}
