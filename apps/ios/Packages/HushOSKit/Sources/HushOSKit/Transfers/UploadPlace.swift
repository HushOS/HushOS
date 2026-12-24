import Foundation

/*
 * Where files added to a folder go, as the screen says when adding begins (the picker, the camera or the scanner opens): through
 * the queue, to this account's own drive or a family's folder, or into somebody's share from the app. Kept with the files through
 * copying, the questions about their names and a picked folder's own folders, and never looked up by the folder's id again:
 * another drive may have a folder of the same id by then.
 */
public enum UploadPlace: Equatable, Sendable {
    case own, family(FamilyUpload.Family)
    /* `workspaceId`: nil only where nothing could say it. */
    case shared(workspaceId: String?)

    /*
     * `folder` as the screen has it. `root`: the own drive's top folder. `opened`: the row it was opened by, which says the drive
     * exactly; else what is `drawn` of it (`FolderDrive`). `mine`: the own drive; `family`: the family writing to a drive here.
     * Nil when that doesn't say whose it is.
     */
    public init?(_ folder: String, root: String?, opened: Opened?, drawn: String?, mine: String?, family: (String) -> String?) {
        if folder == root { self = .own; return }
        guard let drive = (opened?.node.workspaceId ?? drawn)?.lowercased(), let mine = mine?.lowercased() else { return nil }
        if drive == mine { self = .own } else if let group = family(drive) { self = .family(.init(groupId: group, workspaceId: drive)) } else { self = .shared(workspaceId: drive) }
    }

    /* The drive its folders are in, those of a picked folder too. `mine`: the own one. */
    public func drive(mine: String?) -> String? {
        switch self {
        case .own: mine
        case .family(let family): family.workspaceId
        case .shared(let workspaceId): workspaceId
        }
    }
}
