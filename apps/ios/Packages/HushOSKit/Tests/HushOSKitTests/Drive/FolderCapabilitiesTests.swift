import Testing
@testable import HushOSKit

/*
 * The table in docs/folder-capabilities.md, cell for cell, as iOS offers it: every place an item
 * can be against every action the folder screen offers. A change to one cell here that the web and
 * Android don't share fails this suite; the three cells where iOS departs from the shared table
 * (family Keep, shared Versions, shared file tools beside a file shared on its own) are pinned too.
 */
@Suite struct FolderCapabilitiesTests {
    private static let mine = FolderPlace.mine
    private static let writable = FolderPlace.family(.writable)
    private static let readOnly = FolderPlace.family(.readOnly)
    private static let waiting = FolderPlace.family(.waiting)
    /* The family's sharing setting allows this person (Managers for a manager, or Everyone). */
    private static let sharer = FolderPlace.family(.writable, mayShare: true)
    private static let sharerReadOnly = FolderPlace.family(.readOnly, mayShare: true)
    private static let sharerWaiting = FolderPlace.family(.waiting, mayShare: true)
    private static let editor = FolderPlace.shared(editor: true, toolsBeside: true)
    /* An editor of a file shared on its own: nothing of theirs above it to put a result beside. */
    private static let editorOfAFile = FolderPlace.shared(editor: true, toolsBeside: false)
    private static let viewer = FolderPlace.shared(editor: false, toolsBeside: false)
    /* One's own drive not loaded yet, or a folder whose row isn't here: never taken for one's own. */
    private static let unknown = FolderPlace.unknown

    private static let places = [mine, writable, readOnly, waiting, sharer, sharerReadOnly, sharerWaiting, editor, editorOfAFile, viewer, unknown]

    /* Each action's row: what it offers in each of `places`, in that order. */
    private static let table: [(action: String, read: @Sendable (FolderCapabilities) -> Bool, cells: [Bool])] = [
        // mine, writable, readOnly, waiting, sharer, sharerReadOnly, sharerWaiting, editor, editorOfAFile, viewer, unknown
        ("open", { $0.open },                                    [true, true, true, true, true, true, true, true, true, true, true]),
        ("info", { $0.info },                                    [true, true, true, true, true, true, true, true, true, true, true]),
        ("versions", { $0.versions },                            [true, true, true, true, true, true, true, true, true, false, false]),
        ("copy", { $0.copy },                                    [true, true, false, true, true, false, true, true, true, true, false]),
        ("keepOffline", { $0.keepOffline },                      [true, true, true, true, true, true, true, true, true, true, false]),
        ("change", { $0.change },                                [true, true, false, true, true, false, true, true, true, false, false]),
        ("upload", { $0.upload },                                [true, true, false, true, true, false, true, true, true, false, false]),
        ("newFolder", { $0.newFolder },                          [true, true, false, false, true, false, false, true, true, false, false]),
        ("editTools", { $0.editTools },                          [true, true, false, false, true, false, false, true, false, false, false]),
        // Replace and delete the original (a cleaned photo): never read-only, nor while a key change is on its way there.
        ("replaceOriginal", { $0.replaceOriginal },              [true, true, false, false, true, false, false, true, false, false, false]),
        ("tags", { $0.tags },                                    [true, true, false, true, true, false, true, false, false, false, false]),
        ("share", { $0.share },                                  [true, false, false, false, true, false, false, false, false, false, false]),
        ("saveCopy", { $0.saveCopy },                            [false, false, false, false, false, false, false, true, true, true, false]),
        ("report", { $0.report },                                [false, false, false, false, false, false, false, true, true, true, false]),
        ("select", { $0.select },                                [true, true, false, true, true, false, true, true, true, true, false]),
        ("restore", { $0.restore },                              [true, true, false, true, true, false, true, false, false, false, false]),
        ("whoCanOpen", { $0.whoCanOpen },                        [true, true, true, true, true, true, true, false, false, false, false]),
    ]

    @Test(arguments: Array(table.indices))
    func everyPlaceOffersWhatTheTableSays(_ row: Int) {
        let (action, read, cells) = Self.table[row]
        for (place, expected) in zip(Self.places, cells) {
            #expect(read(FolderCapabilities(place)) == expected, "\(action) in \(place)")
        }
    }

    /*
     * The server serves this version no more: only what is on the phone works, wherever it is from. Fails if a menu offers what
     * can only be refused, or takes away opening a kept file, sending it or removing it from the phone.
     */
    @Test func onlyWhatIsOnThePhoneIsOfferedWhileAnUpdateIsOwed() {
        for place in Self.places {
            let can = FolderCapabilities(place, updateOwed: true)
            #expect(Self.table.filter { $0.read(can) }.map(\.action) == ["open", "keepOffline"], "\(place)")
        }
    }

    /* What came by a link is reported from the menu wherever it lies; not while the server would refuse the report. */
    @Test func aFileThatCameByALinkIsReportedOnlyWhileTheServerServesThisVersion() {
        let node = NodeView(id: "f", workspaceId: "w", parentId: "p", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "",
                            currentVersion: VersionView(id: "v", objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 1, chunkCount: 1, contentNonce: "",
                                                        plaintextSize: "3", ciphertextSize: "3", readyAt: nil, byLink: true), trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        let sent = Opened(node: node, metadata: NodeMetadata(name: "a", mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
        for place in Self.places {
            #expect(FolderCapabilities(place).reports(sent), "\(place)")
            #expect(!FolderCapabilities(place, updateOwed: true).reports(sent), "\(place)")
        }
    }

    // MARK: What changed for family folders

    /* Versions: hidden in every family folder before; now listed whether or not this device may write there. */
    @Test func aFamilyFileOffersVersionsWritableReadOnlyOrWaiting() {
        for access in FamilyAccess.allCases {
            #expect(FolderCapabilities(.family(access)).versions, "\(access)")
        }
    }

    /*
     * Tags: off in every family folder before; now the family folder's own list, changed wherever this device may write
     * there, a key change still walking it included (the list is under the area key, which the change re-sealed with the
     * member list), and never in a folder it may only read.
     */
    @Test func familyTagsFollowWhetherThisDeviceMayWriteNotTheWalk() {
        #expect(FolderCapabilities(.family(.writable)).tags)
        #expect(FolderCapabilities(.family(.waiting)).tags)
        #expect(!FolderCapabilities(.family(.readOnly)).tags)
        // A selection of one's own file and a writable family file: tagged each in its own list, so offered.
        #expect(FolderCapabilities.all([.mine, .family(.writable)])?.tags == true)
    }

    /* Copy stays within its place: a family folder this device may not write in offers none (it was offered everywhere before). */
    @Test func aReadOnlyFamilyFolderOffersNoCopyAndNoSelect() {
        let can = FolderCapabilities(.family(.readOnly))
        #expect(!can.copy && !can.change && !can.select)
        #expect(FolderCapabilities(.family(.writable)).copy)
    }

    /* Waiting on a key change: uploads queue and wait, but no folder is made and no file tool runs (both were offered before). */
    @Test func aFolderWaitingOnAKeyChangeTakesUploadsButNoNewFolderOrFileTool() {
        let can = FolderCapabilities(.family(.waiting))
        #expect(can.upload && can.change && can.copy)
        #expect(!can.newFolder && !can.editTools)
    }

    // MARK: Sharing from family folders (docs/family-sharing-design.md)

    /*
     * Share with people, links, Who can open: in a family folder only where the family's setting allows this person,
     * the folder is writable here and no key change waits; a setting that's off (the default) offers none anywhere.
     */
    @Test func aFamilyItemOffersShareOnlyWhenTheSettingAllowsThisPersonAndItIsWritable() {
        #expect(FolderCapabilities(.family(.writable, mayShare: true)).share)
        for access in FamilyAccess.allCases {
            #expect(!FolderCapabilities(.family(access)).share, "offered with sharing off, \(access)")
            #expect(!FolderCapabilities(.family(access, mayShare: false)).share, "offered to someone the setting doesn't allow, \(access)")
        }
        // Allowed, but the record can't be signed here now: never offered to fail.
        #expect(!FolderCapabilities(.family(.readOnly, mayShare: true)).share)
        #expect(!FolderCapabilities(.family(.waiting, mayShare: true)).share)
        // Sharing changes nothing else a family item offers.
        let allowed = FolderCapabilities(.family(.writable, mayShare: true))
        #expect(!allowed.saveCopy && !allowed.report && allowed.keepOffline)
        #expect(allowed.tags == FolderCapabilities(.family(.writable)).tags)
    }

    /* A selection with one family file the setting doesn't allow offers no Share, though the rest may. */
    @Test func aSelectionSharesOnlyWhenEveryFamilyItemMay() throws {
        #expect(try #require(FolderCapabilities.all([.mine, .family(.writable, mayShare: true)])).share)
        #expect(try #require(FolderCapabilities.all([.family(.writable, mayShare: true), .family(.writable)])).share == false)
    }

    // MARK: Waiting, as the web's waitsForKeyChange

    @Test func aFolderWaitsOnlyWhileItsKeyOrItsParentsIsBehindTheChange() {
        // No key change running: writable.
        #expect(FamilyAccess.of(writable: true, keyEpoch: 3, parentKeyEpoch: 3, rotationTarget: nil) == .writable)
        // Reached at the target exactly: no longer waiting.
        #expect(FamilyAccess.of(writable: true, keyEpoch: 4, parentKeyEpoch: 4, rotationTarget: 4) == .writable)
        // One behind, the folder's own key or the one it sits under.
        #expect(FamilyAccess.of(writable: true, keyEpoch: 3, parentKeyEpoch: 4, rotationTarget: 4) == .waiting)
        #expect(FamilyAccess.of(writable: true, keyEpoch: 4, parentKeyEpoch: 3, rotationTarget: 4) == .waiting)
        // A top folder sits under none: only its own key counts.
        #expect(FamilyAccess.of(writable: true, keyEpoch: 4, parentKeyEpoch: nil, rotationTarget: 4) == .writable)
        // Not writable here: read only, whatever the key change.
        #expect(FamilyAccess.of(writable: false, keyEpoch: 3, parentKeyEpoch: 3, rotationTarget: 4) == .readOnly)
        #expect(FamilyAccess.of(writable: false, keyEpoch: 4, parentKeyEpoch: 4, rotationTarget: nil) == .readOnly)
    }

    /*
     * The top folder is in no listing, so nothing on screen holds its row: what lands beside an item at the top is judged by the
     * family's own answer for it. The change has re-keyed the top folder and not yet the item: writable. Not the top folder
     * either: waiting, whatever the item says. Fails if the item's own envelope speaks for its folder, which held the tools
     * back until the walk reached the item, as it does in no other folder.
     */
    @Test func whatLandsAtAFamilyFoldersTopIsJudgedByItsRootsOwnEpoch() {
        func row(_ id: String, parent: String?, keyEpoch: UInt64, parentKeyEpoch: UInt64) -> NodeView {
            NodeView(id: id, workspaceId: "area", parentId: parent, kind: "folder", keyEpoch: keyEpoch, parentKeyEpoch: parentKeyEpoch, keyEnvelope: "", metadataVersion: 1,
                     metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        }
        func area(rootEpoch: UInt64) -> FamilyArea {
            var area = FamilyArea(workspaceId: "area")
            // Its envelope is under the folder's key version (1), which is no node epoch.
            area.root = row("top", parent: nil, keyEpoch: rootEpoch, parentKeyEpoch: 1)
            area.rotation = SpaceList.Rotation(id: "walk", nodeId: "top", targetEpoch: 5)
            return area
        }
        #expect(FamilyAccess.inside("top", area: area(rootEpoch: 5), held: nil, wrapped: 4) == .writable)
        #expect(FamilyAccess.inside("TOP", area: area(rootEpoch: 5), held: nil) == .writable)
        #expect(FamilyAccess.inside("top", area: area(rootEpoch: 4), held: nil, wrapped: 5) == .waiting)
        // A folder inside it by its own row, and by what an item in it is under while its row isn't here.
        #expect(FamilyAccess.inside("docs", area: area(rootEpoch: 5), held: row("docs", parent: "top", keyEpoch: 6, parentKeyEpoch: 4)) == .waiting)
        #expect(FamilyAccess.inside("docs", area: area(rootEpoch: 5), held: row("docs", parent: "top", keyEpoch: 6, parentKeyEpoch: 5)) == .writable)
        #expect(FamilyAccess.inside("docs", area: area(rootEpoch: 5), held: nil, wrapped: 4) == .waiting)
        // Not writable here.
        #expect(FamilyAccess.inside("top", area: nil, held: nil, wrapped: 9) == .readOnly)
    }

    // MARK: Where a copy may go

    /* Copy stays within its place: never between one's own files and a family folder, either way, nor between two families. */
    @Test func aCopyNeverCrossesBetweenOnesOwnFilesAndAFamilyFolder() {
        #expect(FolderCapabilities.copyCrosses(from: "family-a", sourceFamily: true, to: "mine", destinationFamily: false))
        #expect(FolderCapabilities.copyCrosses(from: "mine", sourceFamily: false, to: "family-a", destinationFamily: true))
        #expect(FolderCapabilities.copyCrosses(from: "family-a", sourceFamily: true, to: "family-b", destinationFamily: true))
        // Within one family folder (any case), within one's own files, and out of someone's share as today: allowed.
        #expect(!FolderCapabilities.copyCrosses(from: "family-a", sourceFamily: true, to: "FAMILY-A", destinationFamily: true))
        #expect(!FolderCapabilities.copyCrosses(from: "mine", sourceFamily: false, to: "mine", destinationFamily: false))
        #expect(!FolderCapabilities.copyCrosses(from: "theirs", sourceFamily: false, to: "mine", destinationFamily: false))
    }

    // MARK: Which share decides

    /*
     * One person shares two folders of one drive, "Edited" as an editor's and "Viewed" as a viewer's: what sits in
     * "Viewed" is a viewer's, whatever "Edited" grants. The widest role in the drive took Rename and Trash there.
     */
    @Test func theNearestGrantOnTheItemsOwnChainDecidesItsRole() {
        let parents = ["doc": "viewed", "viewed": "top", "edited": "top", "note": "inner", "inner": "edited"]
        let parent = { (id: String) in parents[id] }
        let roots = ["viewed": "viewer", "edited": "editor"]
        #expect(EditRights.nearestRole(itemId: "doc", roots: roots, parent: parent) == "viewer")
        #expect(EditRights.nearestRole(itemId: "note", roots: roots, parent: parent) == "editor")
        // The item's own grant first, then the folders above it.
        #expect(EditRights.nearestRole(itemId: "doc", roots: roots.merging(["doc": "editor"]) { a, _ in a }, parent: parent) == "editor")
        // Nothing granted on the chain this phone knows: no role (taken as a viewer's).
        #expect(EditRights.nearestRole(itemId: "loose", roots: roots, parent: parent) == nil)
    }

    // MARK: Selections

    /* A selection offers an action only where every item allows it: one read-only family file takes Move and Copy away from the rest. */
    @Test func aSelectionOffersOnlyWhatEveryItemAllows() throws {
        #expect(FolderCapabilities.all([]) == nil)
        let mixed = try #require(FolderCapabilities.all([.mine, .family(.readOnly)]))
        #expect(!mixed.change && !mixed.copy && !mixed.share && !mixed.tags)
        #expect(mixed.open && mixed.versions)
        let withAViewersFile = try #require(FolderCapabilities.all([.mine, .shared(editor: false, toolsBeside: false)]))
        #expect(!withAViewersFile.change && !withAViewersFile.share && withAViewersFile.copy)
        #expect(FolderCapabilities.all([.mine, .mine]) == FolderCapabilities(.mine))
    }

    // MARK: Lists outside the folder screen

    /*
     * Shared with me lists the top of each share received: a viewer's changes nothing; an editor's is renamed and coloured
     * (and its versions handled) but never moved, copied or trashed from there, where nothing of the share is above it.
     */
    @Test func theTopOfAShareReceivedIsNeverMovedCopiedOrTrashedFromTheList() {
        let viewer = ListCapabilities(.shared(editor: false, toolsBeside: false), top: true)
        #expect(!viewer.item.change && !viewer.item.versions && !viewer.move && !viewer.copy && !viewer.trash)
        #expect(viewer.item.saveCopy && viewer.item.report && viewer.item.info)
        let editor = ListCapabilities(.shared(editor: true, toolsBeside: false), top: true)
        #expect(editor.item.change && editor.item.versions)
        #expect(!editor.move && !editor.copy && !editor.trash)
        // Inside the shared folder (not its top) an editor's item moves, copies and goes to the Trash as the table says.
        let inside = ListCapabilities(.shared(editor: true, toolsBeside: true))
        #expect(inside.move && inside.copy && inside.trash)
    }

    /* A family file shown on Home or in search: what its folder offers, and nothing that changes it where this device may only read. */
    @Test func aFamilyFileInAListOffersWhatItsFolderDoes() {
        let writable = ListCapabilities(.family(.writable))
        #expect(writable.item.change && writable.item.tags && writable.item.versions && writable.move && writable.trash && writable.item.editTools)
        let readOnly = ListCapabilities(.family(.readOnly))
        #expect(!readOnly.item.change && !readOnly.item.tags && !readOnly.move && !readOnly.trash && !readOnly.copy && !readOnly.item.editTools)
        #expect(readOnly.item.versions && readOnly.item.info)
        // A trashed one is put back only where this device may write there.
        #expect(writable.item.restore && !readOnly.item.restore)
    }
}
