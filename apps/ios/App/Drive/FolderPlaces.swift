import HushOSKit

/*
 * Where an item or a folder on screen is (FolderPlace), from what this phone knows, and what the
 * folder screen offers for it (FolderCapabilities, docs/folder-capabilities.md). Every screen that
 * offers an action for an item asks here; none decides by its own check.
 */
extension DriveStore {
    /* This version is no longer served (AppUpdate): only what is on this phone works. */
    var updateOwed: Bool { UpdateOwed.shared.of(vault.api.session.origin) }

    func capabilities(of item: Opened) -> FolderCapabilities { FolderCapabilities(place(of: item), updateOwed: updateOwed) }

    /* The same, outside the folder it is in: what someone shared has no folder of theirs above it here (`ListCapabilities`). */
    func listCapabilities(of item: Opened) -> ListCapabilities { ListCapabilities(capabilities(of: item), top: isShareTop(item)) }

    /* What a folder on screen takes (upload, new folder, paste, select): its own row's place, or the top folder's before its row is known. */
    func capabilities(ofFolder id: String) -> FolderCapabilities { FolderCapabilities(place(ofFolder: id), updateOwed: updateOwed) }

    /* What a selection offers: each action only where every item in it allows it. */
    func capabilities(of items: [Opened]) -> FolderCapabilities? { FolderCapabilities.all(items.map(place(of:))) }

    func place(of item: Opened) -> FolderPlace {
        if isFamily(item) {
            // What lands beside the item lands in its folder: the key change is judged there.
            let workspace = item.node.workspaceId
            let held = item.node.parentId.map { known($0, in: workspace) } ?? item
            return .family(.inside(item.node.parentId ?? item.id, area: familyWritableArea(workspace: workspace), held: held?.node,
                                   wrapped: item.node.parentKeyEpoch),
                           mayShare: familyMayShare(workspace: workspace))
        }
        // Never taken for one's own before one's own drive is known: a received file would get Edit and the tools.
        guard let own = myWorkspace else { return .unknown }
        if item.node.workspaceId.lowercased() == own.lowercased() { return .mine }
        // The nearest grant on the item's own chain decides (two shares of one drive are two places); nothing granted known above it: a viewer's.
        let (roots, parent) = shareChain(of: item)
        let role = EditRights.nearestRole(itemId: item.id, roots: roots, parent: parent)
        return .shared(editor: role == "editor", toolsBeside: mayEdit(item))
    }

    func place(ofFolder id: String) -> FolderPlace {
        if id == rootId { return myWorkspace == nil ? .unknown : .mine }
        // Its row, or a received share's top folder as Shared opened it.
        if let folder = known(id) ?? mounts.lazy.compactMap(\.root).first(where: { $0.id == id }) {
            guard isFamily(folder) else { return place(of: folder) }
            return .family(.inside(id, area: familyWritableArea(workspace: folder.node.workspaceId), held: folder.node),
                           mayShare: familyMayShare(workspace: folder.node.workspaceId))
        }
        // A family folder's top folder before its row is known: by route 25's root.
        if isFamilyFolder(id) {
            guard let workspace = workspace(ofFolder: id) else { return .family(.readOnly) }
            return .family(.inside(id, area: familyWritableArea(workspace: workspace), held: nil), mayShare: familyMayShare(workspace: workspace))
        }
        // A folder whose row isn't here: nothing is offered until it is.
        return .unknown
    }

    /*
     * The grants in the item's workspace, by top folder (two on one folder: the viewer's, as the server picks), and each
     * folder's parent within that workspace as this phone holds it: the chain a role or an edit is decided along.
     */
    func shareChain(of item: Opened) -> (roots: [String: String], parent: (String) -> String?) {
        let workspace = item.node.workspaceId.lowercased()
        var roots: [String: String] = [:]
        for mount in mounts where mount.share.workspaceId.lowercased() == workspace {
            guard let root = mount.root else { continue }
            roots[root.id] = roots[root.id] == "viewer" ? "viewer" : mount.share.role
        }
        return (roots, { id in (id == item.id ? item : self.known(id, in: workspace))?.node.parentId })
    }

    /* Whether pasting `item` as a copy into `folder` would cross between one's own files and a family folder (Copy stays in its place; Move crosses). */
    func copyCrosses(_ item: Opened, into folder: String) -> Bool {
        guard let destination = folder == rootId ? myWorkspace : workspace(ofFolder: folder) else { return isFamily(item) }
        return FolderCapabilities.copyCrosses(from: item.node.workspaceId, sourceFamily: isFamily(item), to: destination,
                                              destinationFamily: isFamilyFolder(folder))
    }
}
