import Foundation
import os
import UIKit
import HushOSKit
import Observation
import UniformTypeIdentifiers

/* Opening the drive, for Instruments' Points of Interest; the catalogue's own marks are inside it (Vault+Catalogue). */
private let openMarks = OSSignposter(subsystem: "com.hushos.app", category: .pointsOfInterest)

/*
 * From the drive's first open to the first rows on screen, in Home's Recent or the top folder in Files, whichever tab is
 * showing (docs/fast-open-design.md, section 4): once per process, as the `First rows` interval in Points of Interest.
 * Each list ends it as it draws rows; filling a list that isn't on screen doesn't.
 */
@MainActor enum FirstRows {
    static var state: OSSignpostIntervalState?
    static var done = false

    static func begin() {
        guard state == nil, !done else { return }
        state = openMarks.beginInterval("First rows", id: openMarks.makeSignpostID())
    }

    static func shown(_ list: String) {
        guard let begun = state, !done else { return }
        done = true
        state = nil
        openMarks.endInterval("First rows", begun, "\(list, privacy: .public)")
    }
}

/*
 * What the screens read: folder listings, recents and the trash, refreshed
 * after every write, plus thumbnails decrypted once and kept. All work goes
 * through the vault; errors surface as a banner the current screen shows.
 */
@Observable
@MainActor
final class DriveStore {
    private(set) var vault: Vault
    var folders: [String: [Opened]] = [:] {
        // Any change lets go of every sorted copy: a closed folder's decrypted rows are not kept.
        didSet {
            sorted.removeAll()
            // Said beside a folder's rows or not at all.
            if !unreadable.isEmpty { unreadable = unreadable.filter { folders[$0.key] != nil } }
        }
    }
    /* What each listed folder holds that doesn't open here: shown after its rows, and nothing else (UnreadableItem). */
    private(set) var unreadable: [String: [UnreadableItem]] = [:]

    /* A folder's listing, as the vault just gave it: its rows and the ones that don't open, together. */
    func show(_ contents: FolderContents, in id: String) {
        // Folders made here that this listing doesn't hold yet are merged in once (ConfirmedFolders), and a new folder still
        // at the server is drawn by this listing when it holds it, readable or not, or keeps the row an earlier listing drew
        // (PendingFolders.listing). Every caller shows only a listing ListingOrder accepted.
        let items = createdFolders.isEmpty ? contents.items : createdFolders.merge(contents.items, in: id, standings: contents.held)
        folders[id] = pendingFolders.listing(items, unreadable: contents.unreadable.map(\.id.nodeId), in: id)
        dropStalePending()
        reconcileIncoming(contents.items.map(\.id) + contents.unreadable.map(\.id.nodeId), in: id)
        // Listed: nothing of it is owed any more (`owedListings`).
        owedListings.listed(id)
        refusedFolders.listed(id)
        unreadable[id] = contents.unreadable.isEmpty ? nil : contents.unreadable
    }

    /* A new folder's row put back into a listing and since known to have left that folder: taken off it. */
    private func dropStalePending() {
        for (folder, rows) in pendingFolders.dropStale(from: folders) { folders[folder] = rows }
    }

    /* Each folder's rows as last sorted, with the order they were sorted in; emptied whenever `folders` changes. */
    @ObservationIgnored private var sorted: [String: (key: SortKey, ascending: Bool, items: [Opened])] = [:]

    /*
     * A folder's rows in a list's order, or nil before it is listed. Sorted once per change of the
     * rows or the order: a folder screen reads its rows several times each time it draws, and
     * sorting a few thousand names by the locale's rules takes tens of milliseconds every time.
     */
    func sortedChildren(of folderId: String, by key: SortKey, ascending: Bool) -> [Opened]? {
        // Read through the observed property, so a screen showing these rows follows their changes.
        guard let rows = folders[folderId] else { return nil }
        if let held = sorted[folderId], held.key == key, held.ascending == ascending { return held.items }
        let items = key.sort(rows, ascending: ascending)
        sorted[folderId] = (key, ascending, items)
        return items
    }
    /* Bumped whenever the offline list changes, so views showing it refresh. */
    var offlineVersion = 0
    private(set) var unopened = Offline.Unopened()
    /* Bumped when the catalogue changes what lists show. */
    var catalogueVersion = 0
    var names: [String: String] = [:]
    /* Home's Recent rows: a recent folder standing in for what it holds. */
    var recents: [Opened] = []
    /* Whether `recents` is an answer. While the server refuses the drive, or before the first answer, none in it says nothing. */
    private(set) var recentsRead = false
    /* The server refused this account's drive and hasn't served it since: each screen that waits for it says so (UnloadedView). */
    private(set) var unloaded = false
    @ObservationIgnored private var loadingAgain: Session?
    /* The newest changes as they are (every type, nothing folded in): what search falls back on before the catalogue. */
    var latest: [Opened] = []
    /* The folder open from Shared's By me. A family's may be in no list drawn here yet, and what it takes is told by its row (`known`). */
    var openFromByMe: Opened?
    /*
     * The Trash, one for My files and one for the folders of the family this person is in (TrashPlace), each with its
     * rows and what is under way in it. A family's goes with its family (`clearFamily`, `resetFamilies`).
     */
    var trashes: [TrashPlace: TrashState] = [:]
    /* My files' rows, for Settings' line about them. */
    var trash: [TrashRow] { trashes[.mine]?.list.rows ?? [] }

    struct TrashState {
        /* The server's list, or until it is read this phone's copy to look at (`showTrashFromDevice`). */
        var read = TrashRead()
        var list: TrashList { read.list }
        /* What is on screen. */
        var rows: [TrashRow] { read.rows }
        /* Whether it was ever read, and why the last read of it failed: never shown as empty before either. */
        var loaded: Bool { read.loaded }
        var problem: String?
        /* Rows being restored or deleted, and the whole Trash being emptied ("4 of 12"; none of none where the server deletes it): each shows it is under way. */
        var working: Set<String> = []
        var emptying: (done: Int, total: Int)?
        /* A batch restore where some came back and some didn't: stays on screen until dismissed or retried. */
        var restoreProblem: RestoreProblem?
        /* What of it waits from links, which keeps a folder longer. */
        var waits = TrashWaits()

        mutating func drop(_ ids: Set<String>) { read.drop(ids) }
    }

    struct RestoreProblem {
        let restored: Int
        let total: Int
        /* What didn't come back, and why in a few words. */
        let failed: [(row: TrashRow, reason: String)]
        /* What came back to the top of its place instead of its folder: that folder's name, and the top's. */
        let moved: [(item: Opened, folder: String?, top: String)]
    }
    /* A decrypted thumbnail and the version it is of: a replaced file's row shows its new picture, never the last one's. */
    struct Thumbnail: Equatable {
        let version: String?
        let data: Data
    }
    /* By its drive and id; read through `thumbnailData(for:)`, which only answers for the version a row shows. */
    var thumbnails: [NodeRef: Thumbnail] = [:]
    /* Moves when some of them were let go of: what is drawn asks again (`thumbnailAsk`). */
    private var thumbnailsGone = 0
    /* Some 15 MB of them at most. */
    @ObservationIgnored private var thumbnailsAsked = LastAsked<NodeRef>()
    @ObservationIgnored private var memoryListener: NSObjectProtocol?

    /* The thumbnail for exactly the version `item` shows; nil while it is loading or for another version. */
    func thumbnailData(for item: Opened) -> Data? {
        guard let held = thumbnails[item.ref], held.version == item.node.currentVersion?.id else { return nil }
        return held.data
    }
    var rootId: String?
    /* My files' tag list. */
    var tags: TagRegistry { tagLists[nil] }
    /* Every list as last read or saved: My files', and each family folder's own, shared with the family and never mixed with it. */
    var tagLists = TagLists()
    /* What Copy or Cut picked up, until Paste places it. */
    var clipboard: (items: [Opened], cut: Bool)?
    var error: String?
    /* The server is too old for this app's catalogue (`Vault.catalogueBlocked`) and the person has been told, once. */
    private var toldBlocked = false
    /* The last request could not reach the server; what is on this phone is shown. */
    var offline: Bool {
        get { reach.offline }
        set { reach.say(offline: newValue) }
    }
    private var reach = ServerReach()
    /* Folder ids being fetched right now. */
    var loading: Set<String> = []
    /*
     * The folders a screen waits on with nothing to show, until a listing puts each back (`pull`): the own drive's a withdrawal
     * of the catalogue took off the screens, and any whose first listing the session's going out or a refused drive stopped
     * (`OwedListings`).
     */
    @ObservationIgnored private var owedListings = OwedListings()
    /* A key rotation in progress (after a link is turned off or someone is removed): listings wait for it. */
    private var rotation: Task<Void, Never>?
    /* Family folders whose listing was refused: closed until one comes. */
    @ObservationIgnored private var refusedFolders = RefusedFolders()
    /* Folders with nothing to show and a reason: the request failed, or the phone is offline and never listed them. */
    /* `family`: a family folder that can't be opened now (its family not accepted, or a refusal), in FamilyWords' words. */
    /* `removed`: a family folder of a family the server says this account is no longer in. */
    enum FolderProblem: Equatable { case failed, notOnPhone, family(String), removed }
    var folderProblems: [String: FolderProblem] = [:]
    /* Every node of this drive the catalogue opened, by id: search across folders and the way up to a shared folder. */
    var catalogue: [String: Opened] = [:]
    var catalogueReady = false
    /* Every live row of the family folders' indexes, by id (Vault+FamilyIndex): searched and listed beside the catalogue. */
    var familyIndexed: [String: Opened] = [:]
    /* The family folders `familyIndexed` and Recent were last built over; nil: to be built again (rows were dropped from them). */
    @ObservationIgnored var familyIndexedAreas: Set<String>?
    @ObservationIgnored var familyIndexing = false
    @ObservationIgnored var familyIndexAgain = false
    /* Woken once the pass under way (`familyIndexing`) has shown what it read. */
    @ObservationIgnored let familyIndexTurn = Turn()
    /* The family folders' rows search shows now: judged again with the listings and Recent (`rejudgeFamilies`). */
    @ObservationIgnored var searchShown: [Opened] = []
    /* This account's own workspace; items from elsewhere (shared with this account) say nothing about who can open them. */
    var myWorkspace: String?
    /* Who can open each of one's own shared items, from /shares/mine, as the web's access index. */
    var sharing: [String: SharingIndex.Entry] = [:]
    /* Whether `sharing` has been loaded in this session: before that (or while every load fails) it says nothing about who can open what. */
    @ObservationIgnored private let sharingReady = SharingReadiness<Vault>()
    /* Moves when what `/shares/mine` lists changed (`SharingRefresh.listing`): an open By me reads its list again then. */
    var sharingVersion = 0
    /* Links that let people add files, made, changed or ended here: By me reads its list again. */
    var addLinkChanges = 0
    @ObservationIgnored private var listed: Set<String>?
    /* When `sharing` is asked again: on start, a pull, the share sheet, reconnecting, every restore and syncs with changes (at most every 10 s). */
    @ObservationIgnored private lazy var sharingLoads = SharingRefresh { [weak self] in await self?.loadSharing() }
    /* What the session-ended error says; the shell turns it into "You’ve been signed out". */
    static let sessionEnded = "Your session ended. Sign in again."
    /*
     * A link the shell handed over, for the tab it opened to act on and clear. While a text editor is open
     * (`editorOpen`, set while the editor's own screen is up) a new one is held instead, never routed:
     * routing replaces the stack that presents the editor, and its unsaved text with it. So is a tapped
     * notification's move to another tab (`whenEditorAllows`). The editor is asked to leave
     * (`editorLeaveAsked`); what was held goes on once, when the editor's screen has gone (`editorClosed`),
     * and is dropped if the person keeps editing (`dropRoute`).
     */
    var route: AppLink? {
        get { routing }
        set {
            if newValue != nil { routedAt = .now }
            if editorOpen, let newValue {
                heldRoute = newValue
                editorLeaveAsked += 1
                return
            }
            routing = newValue
        }
    }
    private var routing: AppLink?
    /* When the last link or notice was tapped: an answer from before it can't say that what it names is gone (Following). */
    @ObservationIgnored var routedAt = ContinuousClock.now
    /* Moves with each round of the live sync that isn't offline (BrowseView's links that couldn't be opened yet). */
    private(set) var looksAgain = 0
    @ObservationIgnored private var heldRoute: AppLink?
    @ObservationIgnored private var heldIntent: (@MainActor () -> Void)?
    @ObservationIgnored private var intentDropped: (@MainActor () -> Void)?
    @ObservationIgnored var editorOpen = false
    /* The app lock: the editor whose work was put away for it, the one to open again, and that this store's session ended by it. */
    /* `unsaved`: something of it is only here. `offered`: a draft whose offer wasn't answered, made again and never taken by itself. */
    typealias KeptEditor = HushOSKit.KeptEditor
    @ObservationIgnored var keptAtLock: KeptEditor?
    @ObservationIgnored var resumeEditor: KeptEditor?
    @ObservationIgnored var lockedAway = false
    private static weak var latest: DriveStore?
    /*
     * The open editor's work (EditorWork: its text view, baseline and state), held here rather than by the screens: an
     * unfold or a resize that tears the screens down leaves it, and the viewer presented again presents the editor with it.
     */
    @ObservationIgnored let editorWork = EditorParking<Vault, EditorWork>()
    /* The image editor's work (its source bytes, operations and session), held the same way for a rebuild of the screens. */
    @ObservationIgnored let imageWork = EditorParking<Vault, ImageEditorWork>()
    var editorParked: Bool { imageWork.isAway || editorWork.isAway }

    /*
     * Whether the editor's held work may stay, and be saved (EditAccess), asked of the file being written, never of a
     * viewer's page. A family folder's file: its family removed is a loss; otherwise the folder's write verdict now,
     * the one that offers Edit (one this device may only read is like a viewer's share). A file in another's
     * workspace: the share that let this person edit it, as the last listing that answered has it; once that ended,
     * what is unsaved stays and saves stop. Only a loss empties the text; a refresh that couldn't tell keeps it.
     */
    func editAccess(_ work: EditorWork, saving: Bool = false) -> EditAccess {
        // A draft still offered is unsaved text too.
        // And one that came back after the app lock and is still being read.
        let comes = resumeEditor.map { $0.ref == work.target.ref && $0.unsaved } ?? false
        return editAccess(file: work.target, grant: work.grant, unsaved: comes || work.state.map { $0.edited || $0.draft != nil } ?? false, ends: work.ends, saving: saving)
    }

    /* The same for the image editor's held work. */
    func imageAccess(_ work: ImageEditorWork, saving: Bool = false) -> EditAccess {
        editAccess(file: work.target, grant: work.grant, unsaved: work.state?.unsaved ?? false, ends: work.ends, saving: saving)
    }

    /* `ends`: as the editor opened (`FamilyEnds.count`). `saving`: a save that is on its way asks. */
    func editAccess(file: Opened, grant: String?, unsaved: Bool, ends: Int, saving: Bool = false) -> EditAccess {
        if isFamily(file) {
            let workspace = file.node.workspaceId
            let (removed, stands) = (vault.familyEnded(workspace, since: ends), familyStands(workspace: workspace))
            if saving { return .familyWhileSaving(removed: removed, accepted: stands, write: familyArea(workspace: workspace)?.write) }
            return .family(removed: removed, write: stands ? familyWrite(workspace: workspace) : nil)
        }
        guard let own = myWorkspace else { return .uncertain }
        if own.lowercased() == file.node.workspaceId.lowercased() { return .allowed }
        let listing = sharesListed ? mounts.map { EditAccess.Grant(id: $0.share.id, role: $0.share.role, opened: $0.root != nil) } : nil
        return .share(grant: grant, listing: listing, unsaved: unsaved)
    }

    /*
     * The share that lets this person edit `item` now (mayEdit's nearest grant up the item's folders, an editor's):
     * recorded with the editor's work, so a later listing can say whether that grant itself went. Nil for their own
     * file or a family's.
     */
    func editGrant(for item: Opened) -> String? {
        guard !isFamily(item), let own = myWorkspace, own.lowercased() != item.node.workspaceId.lowercased() else { return nil }
        let workspace = item.node.workspaceId.lowercased()
        let opened = mounts.filter { $0.share.workspaceId.lowercased() == workspace && $0.root != nil }
        var cursor: String? = item.id
        var steps = 0
        while let id = cursor, steps < 256 {
            let here = opened.filter { $0.root?.id == id }
            if !here.isEmpty { return here.first { $0.share.role == "editor" }?.share.id }
            cursor = (id == item.id ? item : known(id, in: workspace))?.node.parentId
            steps += 1
        }
        return nil
    }

    /* Nothing said yet whether the open editor's file may be changed: its family's first check is still on its way. */
    func accessAwaited(_ file: Opened) -> Bool {
        isFamily(file) && familyAreaGroups[file.node.workspaceId.lowercased()].flatMap { familyStates[$0] } == nil
    }

    /* Access to the open editor's file couldn't be confirmed: asked again (its family's check, by the families' list where it is in none, or the shares' listing). */
    func recheckEditorAccess(_ file: Opened) async {
        if let family = family(of: file) {
            await refreshFamily(family)
        } else if isFamily(file) {
            await refreshFamilies(force: true)
        } else {
            await refreshMounts()
        }
    }

    /* The open editor's file was taken out of reach while it was on screen: it ends, its text gone (TextEditorScreen). */
    var editorAccessEnded = 0
    /* The same for the image editor (ImageEditorScreen). */
    var imageEditorAccessEnded = 0

    /*
     * A family's removal, or a share that ended with nothing unsaved: the held work goes now, on screen or parked, and an
     * editor on screen ends. Checked against the editing target itself, whichever page a viewer shows.
     */
    func checkEditorWork() {
        if let (image, presented) = imageWork.check(access: { [unowned self] _, work in imageAccess(work) }) {
            image.box.forget()
            if presented { imageEditorAccessEnded += 1 } else { editorClosed() }
        }
        guard let (work, presented) = editorWork.check(access: { [unowned self] _, work in editAccess(work) }) else { return }
        if presented {
            work.box.forget()
            editorAccessEnded += 1
        } else {
            parkedEditorDropped(work)
        }
    }

    /*
     * Parked work let go with no editor on screen to close (access lost, or refused when it was to be presented again):
     * its text emptied, and what its screen's close would have done, done here, so a link or a notification held for
     * the editor goes on instead of waiting for one that no longer exists.
     */
    func parkedEditorDropped(_ work: EditorWork) {
        // Its draft stays, as the only copy of the text may be there; its family's end took that already (`FamilySync.end`).
        work.box.forget()
        holdForEditor(nil)
        editorClosed()
    }

    /* A picture its editor may not have any more: what the app lock put away of it goes too, on screen or parked. */
    private func pictureLost(_ work: ImageEditorWork) {
        let (vault, file) = (vault, work.target)
        work.state?.draft.drop { await vault.removePicture(of: file) }
    }

    /* The image editor went before its picture was open. `taken`: what the lock left of it. */
    func leftUnopened(_ taken: KeptEditor?) {
        KeptEditor.left(&resumeEditor, taken, ended: familyEnded)
    }

    /* Its file's family ended since it opened (`FamilySync.end`), which alone takes unsaved changes: refused, or not checked for now, they stay and no save goes. */
    func familyEnded(_ editor: KeptEditor) -> Bool { vault.familyEnded(editor.ref.workspaceId, since: editor.ends) }

    /* A family ended, whoever found it: what was unsaved in its folders went with it (`FamilySync.end`), and here the editors go. */
    func followEnds() {
        KeptEditor.follow(&resumeEditor, ended: familyEnded)
        KeptEditor.follow(&keptAtLock, ended: familyEnded)
        if let said = keptSaid, familyEnded(said) { NoticeCenter.shared.settled("unsaved \(said.ref.nodeId)") }
        checkEditorWork()
    }

    /* The last editor said to have its unsaved changes here. */
    @ObservationIgnored private var keptSaid: KeptEditor?

    /* An editor that doesn't open again now: `words` say that what it had unsaved comes back, while it is there and no longer; `otherwise`, that it isn't. */
    func sayKept(_ editor: KeptEditor, _ words: String, otherwise: String? = nil) {
        guard editor.unsaved else { return }
        let vault = vault
        Task {
            let here = await DraftLane.read { await vault.holdsDraft(at: editor.ref, picture: editor.image) }
            guard vault === self.vault else { return }
            guard here, !familyEnded(editor) else { return otherwise.map { notify($0) } ?? () }
            keptSaid = editor
            NoticeCenter.shared.show(words, untilRead: true, trueUntil: TrueUntil("unsaved \(editor.ref.nodeId)"))
        }
    }
    var editorLeaveAsked = 0

    /* A move a notification asked for (another tab, a sheet): now, or once the editor has closed (never under it). */
    /* `dropped`: what undoing it takes when the person keeps editing (a notice's target it left set for a screen). */
    func whenEditorAllows(_ intent: @escaping @MainActor () -> Void, dropped: (@MainActor () -> Void)? = nil) {
        guard editorOpen else { return intent() }
        intentDropped?()
        heldIntent = intent
        intentDropped = dropped
        editorLeaveAsked += 1
    }

    /* A link or an intent waits for the open editor's answer (Discard or Keep editing). */
    var editorHoldsSomething: Bool { heldRoute != nil || heldIntent != nil }

    /* The editor's screen has gone (Discard, saved, nothing to lose, or its session ended): what was held goes on, once. */
    func editorClosed() {
        editorOpen = false
        keptAtLock = nil
        let (link, intent) = (heldRoute, heldIntent)
        heldRoute = nil
        heldIntent = nil
        intentDropped = nil
        if let link { routing = link }
        intent?()
        editorLeft?()
    }

    /* The shell's: a session found over while the editor was up closes the drive now (SessionWatch). */
    @ObservationIgnored var editorLeft: (@MainActor () -> Void)?

    /* The person kept editing: what was held meanwhile is let go. */
    func dropRoute() {
        heldRoute = nil
        heldIntent = nil
        let undo = intentDropped
        intentDropped = nil
        undo?()
    }
    /* A family's page to open, cleared by the tab that pushes it: its folders in Files (a join that finished in the
       invitation sheet, "Open <family>"), its settings in Settings (a notice about someone waiting). */
    var familyToOpen: FamilyRoute?
    /* A file a link asked to open in the viewer, and the files beside it. */
    var deepFile: Opened?
    /*
     * Info shown beside the tabs where the window has room (RoomBeside: iPhone Duo's inner display on
     * its side, an iPad): the shell draws it, so it stays open across tabs, pushes and folding (as a
     * sheet once there is no room). It follows the item as the lists change (`InfoFollow`).
     */
    var infoBeside: InfoFollow?
    var deepSiblings: [Opened] = []
    /* What others shared with this account, opened: the Shared tab and the folder picker read it. */
    /*
     * Whose signatures this person can check (their own keys and their verified pins'). Until the
     * first load answers no item carries a mark; once a load fails (the identity history, the
     * settings, settings refused as rolled back), every item is marked "Couldn't check", never
     * left unmarked, until a retry loads them.
     */
    var trust: TrustState = .pending
    /* Everyone pinned, checked or not, by lowercase id: where an Unverified mark can offer "Check their words". */
    var pins: [String: ContactPin] = [:]
    /*
     * A contact step a mark started (Check who wrote this, Check it's Maya), shown by the host the
     * mark sits under (`contactHost`) rather than by the mark: adding or checking the writer clears
     * the mark, and a sheet the mark owned would close with it mid-flow.
     */
    var contactFlow: ContactFlow?
    @ObservationIgnored private var verdicts = VerdictCache()
    /* The key changes still owed for stopped shares and links, and when each is tried again (HushOSKit). */
    let keyChanges = OwedKeyChanges()
    let photos: PhotosStore
    /* What came through this person's links, taken into their folders (Arrivals.swift), and what they agreed to of files that can run. */
    let takingIn = TakingIn()
    var runAgreed = RunAgreed()
    /* Items this phone put right after someone's move or rename, said on their rows and in Info until they are looked at. */
    private(set) var restoredMarks: RestoredMarks
    @ObservationIgnored private var loadingSigners: Session?
    /*
     * Families (docs/groups-mobile-plan.md, iOS 1, read only): route 2's list (nil until it
     * answers, or on a server without families), each family's sync on this phone, the members
     * route 3 names, and which family each opened family folder belongs to. Family folder items
     * carry the family's verdicts, not the personal trust set's.
     */
    var familyList: [GroupSummary]?
    var familyStates: [String: FamilyState] = [:] {
        didSet { checkEditorWork() }
    }
    /* How many times each family's state was published (`publishFamily`): a screen's own sync shown only over none newer. */
    @ObservationIgnored var familyGenerations = FamilyGenerations()
    /* The revision each family's shown answer was found at (FamilySync.syncRevised): only a later look replaces it. */
    @ObservationIgnored var familyRevisions = FamilyRevisions()
    /* Overlapping listings of a folder: only the one begun last shows (ListingOrder). */
    @ObservationIgnored var listingOrder = ListingOrder()
    /* Family work and folder listings kept to the session they began in (`inSession`, `resetFamilies`). */
    @ObservationIgnored let sessionGate = SessionGate<Vault>()
    /* What is handed to the queue from now on belongs to it: taken once here, so nothing late of this drive counts as the next account's. */
    @ObservationIgnored private(set) var queueSession: QueueSession
    /* Its session is over (AppModel.sessionClosed): what is still being copied for the queue is all that goes on from here. */
    @ObservationIgnored private(set) var closed = false
    func close() { closed = true }
    /*
     * Its session is over, and nobody shows it any more: no row, name or picture stays in it, whoever still holds it. Uploads being
     * copied out for the queue (`queueSession`) go on.
     */
    func empty() {
        (folders, unreadable, names, folderProblems, refusedFolders) = ([:], [:], [:], [:], RefusedFolders())
        (recents, latest, searchShown, deepSiblings) = ([], [], [], [])
        openFromByMe = nil
        (catalogue, familyIndexed, thumbnails, opening) = ([:], [:], [:], [:])
        (trashes, tagLists, sharing, pins) = ([:], TagLists(), [:], [:])
        (mounts, sharesEnded, sharedFoldersOnScreen, sharedOnScreen) = ([], [], [], nil)
        (clipboard, deepFile, infoBeside, contactFlow) = (nil, nil, nil, nil)
        (familyNames, familyShown, familyRoots, familyFolders) = ([:], [:], [:], [:])
        (accountAllowance, accountBilling, accountBreakdown, accountInvite) = (nil, nil, nil, nil)
        (catalogueReady, recentsRead) = (false, false)
        verdicts = VerdictCache()
        createdFolders.reset()
        pendingFolders.reset()
        // Its rows in the transfers list go too; the queue's own are the queue's (BackgroundTransfers).
        (transfers, pendingUploads, unbegun) = ([], [:], [:])
        emptied = true
    }
    @ObservationIgnored private var emptied = false
    /* An operation's session, taken once at its outermost entry and passed down (SessionGate). */
    typealias Session = SessionGate<Vault>.Token
    /* Each family's name as route 2 last listed it, kept after it stops listing one (a removal's page names it). */
    var familyNames: [String: String] = [:]
    /*
     * Whether this server serves families: nil until route 2 answers (not loaded, or the last load failed:
     * the live sync keeps trying), false once it said it has none (404/501), true once it listed.
     */
    var familiesServed: Bool?
    @ObservationIgnored var familyListStanding = FamilyListStanding()
    var familyDetails: [String: GroupDetail] = [:]
    var familySyncing: Set<String> = []
    /* Woken as each check in `familySyncing` ends. */
    @ObservationIgnored let familySyncTurn = Turn()
    /* When the server was asked for the families it last listed, and whether one this phone knows is left that it neither listed nor said is over. */
    @ObservationIgnored var familyListing: (asked: ContinuousClock.Instant, unsettled: Bool)?
    /* When the list being asked for now was, and who waits for its answer. */
    @ObservationIgnored var familyListAsked: ContinuousClock.Instant?
    /* When route 2 was last asked for here, answered or not. */
    @ObservationIgnored var familyListLastAsked: ContinuousClock.Instant?
    @ObservationIgnored let familyListTurn = Turn()
    /* When each family's last answered check began. */
    @ObservationIgnored var familyAsked: [String: ContinuousClock.Instant] = [:]
    /* Join screens open per family (a count: two screens for one family never turn the gate off for each other). While any is open the screen owns the family, so a background check neither clears nor forgets it. */
    var familyJoining: [String: Int] = [:]

    func openJoin(_ groupId: String) { familyJoining[groupId, default: 0] += 1 }

    func closeJoin(_ groupId: String) {
        let left = (familyJoining[groupId] ?? 1) - 1
        familyJoining[groupId] = left > 0 ? left : nil
    }
    /* Every family folder this session learned of, to its family: only grows (FamilySync.familyAreas), so a family that fails a sync stays read only. */
    var familyAreaGroups: [String: String] = [:]
    /* Family items' verdicts under each family's trust generation (FamilyVerdictBook). */
    var familyBook = FamilyVerdictBook()
    /* A family file's versions as its family judged them, for the exact records judged; judged again when the family's trust moves (FamilyVersionBook). */
    var familyVersions = FamilyVersionBook()
    /* Each family's clears, so a listing that was out never undoes one (FamilyListings). */
    @ObservationIgnored var familyListings = FamilyListings()
    /* Each family's last accepted view: still drawn under "Couldn't check" when only the answer is missing. */
    var familyShown: [String: FamilyView] = [:]
    /* Every family folder's top folder this session opened: only grows, so a later failed check never makes one writable-looking. */
    var familyRoots: [String: String] = [:]
    /* Every folder this session saw in a family folder, to its family: only grows, and clearing a family leaves it, so a folder whose listing was dropped still knows its family. */
    @ObservationIgnored var familyFolders: [String: String] = [:]
    /* When each family was last checked on this phone: a family folder on screen checks again when it is old. */
    @ObservationIgnored var familyCheckedAt: [String: Date] = [:]
    /* The session's family sync this store listens to (attachFamilies): detached when the session ends or is replaced. */
    @ObservationIgnored weak var listenedFamilies: FamilySync?
    /* Moves as the sync's own answer to which families stand does (`FamilyStanding`), whatever the screens show of them. */
    var familyStandings = 0
    /* What this session's repairs of a folder's list of shares left off, told to the manager whose device did it (attachFamilies). */
    @ObservationIgnored var sharesEndingListener: NSObjectProtocol?
    /*
     * A manager's lists and dialogs (iOS 5a), kept here rather than by the page so a scene change
     * keeps them, and never in restorable scene state (the typed address included).
     */
    var waitingToJoin: [String: [PendingPerson]] = [:]
    var familyInvitations: [String: [FamilyInvitation]] = [:]
    var waitingRows: [String: WaitingRow] = [:]
    var inviting: InviteAsk?
    var creatingFolder: NewFolderAsk?
    var deletingFolder = DeletionAsk<DeleteFolderAsk>()
    var turningDown: TurnDownAsk?
    var cancellingInvitation: CancelInvitationAsk?
    var managedErrors: [String: String] = [:]
    /* Someone whose account changed since this phone pinned them, met by Let them in: the changed-account steps, then Let them in again once resolved. */
    var manageChange: ManageChangeAsk?
    /* What resumed calls came to, each said until read. */
    var manageNotices = NoticeQueue()
    /* A role change or the handover asked for (RoleConfirm), and the member whose change runs. */
    var roleAsk: RoleAsk?
    /* Remove from family, asked for someone, running or done (RemoveMemberSheet). */
    var removing: RemovalSheet?
    /* Let them in asked for someone waiting (its dialog), and a tapped notice's ask waiting for the family's list. */
    var lettingIn: LetInAsk?
    var letInOpening: LetInOpening?
    var roleChanges = RoleChanges()
    @ObservationIgnored var managedLoads = ManagedLoads()
    /* The leave dialog, kept here rather than by the page, so a scene change or a redraw keeps it as it was (LeaveDialog). */
    var leaving: LeaveDialog?
    /* A family this person just left: every page of it, in Files and in Settings, goes back to its tab's own. */
    var leftFamily: LeftFamily?
    /* Moved after a leave: Settings reads its plan and storage again, so the family's pool and plan stop showing. */
    /*
     * What Settings shows, kept here so its rows are there when it opens: loaded once the drive is open (loadRoot),
     * behind everything the drive needed, and again whenever Settings appears. Each keeps what it had when the server
     * can't be asked. A different account gets a new store, so none of it is ever another account's.
     */
    var accountAllowance: StorageAllowance?
    var accountBilling: BillingSummary?
    var accountBreakdown: StorageBreakdown?
    /* Two-step sign-in, where this server offers it: nil until it answers, and on a server that has it off. */
    var accountTwoStep: TwoStepStatus?
    /* How many contacts and devices there are: Settings' rows say it, and each one's own page keeps it right. */
    var accountContacts: Int?
    /* The invite Settings › Invite friends shows: nil until the server answers, `none` where it doesn't know the page. */
    var accountInvite: InviteAnswer?
    var accountDevices: Int?
    /* Asks for them, numbered, and the newest that answered each one (`askAccount`). */
    @ObservationIgnored private var accountAsks = 0
    @ObservationIgnored private var accountAnswered: [String: Int] = [:]
    var accountGeneration = 0
    /* Each family's key-change walks on this phone: how many items were done, and why the last one stopped. */
    var familyWalks: [String: FamilyWalkShown] = [:]
    /* A family's plan as last read here, by family (FamilyPlanPart.swift). */
    var familyPlans: [String: PageRead<FamilyPlanRead>] = [:]
    /* The folders a walk runs in now, and when each run may be tried again after one stopped. */
    @ObservationIgnored var walking: Set<String> = []
    /* Each family folder's grants (GET /workspaces/:id/grants), by workspace: what its list says of who can open an item. */
    var familyGrants: [String: WorkspaceGrants] = [:]
    /* What each family check asks for, one pass per family at a time (startRekeys). */
    @ObservationIgnored let familyPasses = FamilyPasses()
    /* Families whose departures this phone is finishing now, and the refusals said already (finishDue). */
    var dueRunning: Set<String> = []
    /* By family, members whose account changed and who wait for Continue, and whether one is going. */
    var accountsChanged: [String: Set<String>] = [:]
    var lettingBackIn = false
    @ObservationIgnored var dueSaid: Set<String> = []
    @ObservationIgnored var walkEnded: [String: (attempts: Int, until: Date)] = [:]
    /* Moved as every showing of a family's check finishes (its folders listed again), whatever it found: what a family page reads its labels again on. */
    var familyRefreshed: [String: Int] = [:]
    /* While somebody takes a family over: whether this account can still sign there, as its last check found (OwnKeys). */
    var familyStopKeys: [String: OwnKeys] = [:]
    /* Whether the server lets a family name a stand-in (noteStandIns). */
    var standInsOffered = false
    /* Moved by every trust reload (refreshSigners): pins saved or changed on another device are read again on it. */
    var trustGeneration = 0
    /* When the last pass over every family began checking them. A list read alone doesn't move it. */
    @ObservationIgnored var familiesSyncedAt: Date?
    var mounts: [ShareMount] = [] {
        didSet {
            sharesListed = true
            checkEditorWork()
        }
    }
    /* Whether a listing of received shares has answered this session: until then none is taken for revoked. */
    @ObservationIgnored private var sharesListed = false
    var mountsError: String?
    var mountsLoaded = false
    /* The file out of a share in the viewer, which says so: a zip read there leaves no copy to be asked about. */
    @ObservationIgnored var sharedOnScreen: NodeRef?
    /* The folders out of a share on screen, for the same look; a viewer over them, which goes first (ClosesWithShare). */
    @ObservationIgnored var sharedFoldersOnScreen: Set<NodeRef> = []
    var viewerOpen = false
    /* Which tap on a file was the last, and the copy its viewer is opened for. */
    @ObservationIgnored let tapped = TappedCopies()
    /* What comes down for `opening`, by its file: the end of one that was called off never takes the ring of the next. */
    @ObservationIgnored private var bringing: [NodeRef: UUID] = [:]
    /* The shares no longer listed, until they are again. */
    @ObservationIgnored private var sharesEnded: Set<NodeRef> = []
    /* Those of them the app has told of, and what it named: whatever else was open through that share closes without a second notice. */
    @ObservationIgnored private var endedTold: Set<NodeRef> = []
    /* The removal of what was kept, for the list that counts: it tells of that, before anything open says it closes. */
    @ObservationIgnored private var clearingUp: Task<Void, Never>?
    /* Moved on by each answer of what is shared with this account that counts (ShareLists). */
    private(set) var mountsSeen = 0
    @ObservationIgnored private let shareLists = ShareLists<[ShareMount]>()
    /* What the list that counts leaves open, asked of the server: no list waits for the answer. */
    @ObservationIgnored private let shareQuestions = ShareQuestions()
    @ObservationIgnored private var mountsAt = Date.distantPast
    /* When the list that counts was asked for: what a link followed since goes by (`seek`). Nil before the first. */
    @ObservationIgnored private(set) var mountsAsked: ContinuousClock.Instant?
    var busy = false
    /* New folders drawn while their creation is at the server (PendingFolders): inert until it answers. */
    @ObservationIgnored let pendingFolders = PendingFolders()
    /* Files drawn from their queueing until their folder lists them (PendingUploads), apart from the transfer panel. */
    @ObservationIgnored let incomingFiles = PendingUploads()
    /* Folders made here this session, known before their parent is listed again (`known`); let go once it is. */
    @ObservationIgnored var createdFolders = ConfirmedFolders()
    /* A settlement pass under way, and whether another was asked for meanwhile (settleIncoming). */
    @ObservationIgnored private var settlingIncoming = false
    @ObservationIgnored private var settleAgain = false
    /*
     * Ids in a Move to Trash batch under way, every batch's together: a selection whose ids are here
     * shows its bar pending, and an id already here is never sent again. Each batch takes out only
     * its own ids, so a single trash from another tab can't end a selection's pending early.
     */
    private(set) var trashingIds: Set<String> = []
    /* Transfers in flight and just finished, each with its own bar, as the web's panel shows them. */
    struct TransferItem: Identifiable, Equatable {
        enum Kind { case upload, download, copy, keep }
        let id = UUID()
        var kind: Kind
        var name: String
        var fraction: Double
        var done = false
        var failed = false
        /* Queued and waiting for a network (or to be sealed); shown without a bar. */
        var waiting = false
        /* A background transfer, which the panel can cancel, or dismiss once it failed. */
        var queuedId: UUID? = nil
        /* Why it failed, in the server's words where it refused. */
        var message: String? = nil
        /* A failed upload that kept its file, so it can go again. */
        var canRetry = false
        /* Bytes in all, for "3.7 of 6.0 MB" rather than a bare percentage; nil where unknown. */
        var size: Int64? = nil
        /* Refused for want of room: the row offers Make room. */
        var noRoom = false
        /* A kept folder: one row for all its files, named after the folder. */
        var folder = false
        /* The one file a keep is of: what came down of it goes with its failed row. */
        var kept: Offline.KeptID? = nil
    }
    var transfers: [TransferItem] = [] {
        // The Live Activity follows every transfer, this session's and the background queue's.
        didSet {
            // Let go of (`empty`): a file still being copied for the queue brings no name back, nor touches the next session's rows.
            guard !emptied else { if !transfers.isEmpty { transfers = [] }; return }
            TransferLive.shared.foreground = transfers
        }
    }
    /* Files being fetched to open, by drive and node id, with progress: a spinner on the row, not a banner. */
    var opening: [NodeRef: Double] = [:]
    private var thumbnailTasks: Set<String> = []

    @discardableResult
    func begin(_ kind: TransferItem.Kind, _ name: String) -> UUID {
        let item = TransferItem(kind: kind, name: name, fraction: 0)
        transfers.append(item)
        return item.id
    }

    func progress(_ id: UUID, _ fraction: Double, name: String? = nil) {
        guard let index = transfers.firstIndex(where: { $0.id == id }) else { return }
        transfers[index].fraction = fraction
        if let name { transfers[index].name = name }
    }

    func finish(_ id: UUID, failed: Bool = false, message: String? = nil) {
        guard let index = transfers.firstIndex(where: { $0.id == id }) else { return }
        transfers[index].done = true
        transfers[index].failed = failed
        if failed {
            transfers[index].message = message ?? TransferWords.repeated
            transfers[index].noRoom = message == TransferWords.noRoom
        } else {
            transfers[index].fraction = 1
        }
        // Finished rows linger so the result is seen, then go once everything is done; a failure stays with its reason.
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(4))
            if transfers.allSatisfy(\.done) { transfers.removeAll { !$0.failed } }
        }
    }

    /* Takes a row off the panel: a failure dismissed, or a kept copy that only failed for being offline. */
    func dismiss(_ id: UUID) { removeRows { $0.id == id } }

    /* A row that is getting ready (no bar yet): "Waiting". */
    func markWaiting(_ id: UUID) {
        guard let index = transfers.firstIndex(where: { $0.id == id }) else { return }
        transfers[index].waiting = true
    }

    /*
     * Clear finished: only what finished goes. A failure stays until it is retried, room is
     * made for it, or it is removed from its menu; starting another transfer never clears it.
     */
    func closeTransfers() {
        removeRows(where: { $0.done && !$0.failed })
        BackgroundTransfers.shared.clearFinished()
    }

    /* Rows off the panel, and the files failed uploads kept for their retry. */
    private func removeRows(where which: (TransferItem) -> Bool) {
        for item in transfers where which(item) {
            if item.done, let upload = pendingUploads.removeValue(forKey: item.id) { upload.copies.forEach(SharedUpload.drop) }
            // Not while it is on its way again: that goes on from the same pieces.
            if item.failed, let kept = item.kept, !keeping.contains(kept) { Task { await Offline.apart { Offline.dropUnfinished(kept) } } }
        }
        transfers.removeAll(where: which)
    }

    /* An upload into a shared folder: what it needs to go again, kept until it is there or its row goes. */
    private struct PendingUpload {
        let url: URL
        let name: String
        let mime: String?
        /* Its folder, with the drive that is in, and the file it goes over: as noted when it was picked. */
        let folder: String
        let workspaceId: String?
        let replaced: SharedUpload.Replaced?
        /* Which half of a Live Photo it is, and for the picture its video, which goes with it, or that it was left behind. */
        var half: PhotoHalf?
        var video: (url: URL, file: SharedUpload.File)?
        var videoLeft = false

        var copies: [URL] { [url] + [video?.url].compactMap { $0 } }
        /* The video as an upload of its own, which is all that is left to send once the picture is there. */
        var videoAlone: PendingUpload? { video.map { PendingUpload($0.file, at: $0.url, of: folder, in: workspaceId) } }

        private init(_ file: SharedUpload.File, at url: URL, of folder: String, in workspaceId: String?) {
            (self.url, name, mime, self.folder, self.workspaceId, replaced, half) = (url, file.name, file.mime, folder, workspaceId, file.replaced, file.half)
        }

        /* What `note` says of the files that are here: its video alone once the picture is there, nil with neither. */
        init?(_ note: SharedUpload, file: URL?, video: URL?) {
            let clip = note.video.flatMap { said in video.map { (url: $0, file: said) } }
            guard let file else {
                guard let clip else { return nil }
                self.init(clip.file, at: clip.url, of: note.folderId, in: note.workspaceId)
                return
            }
            self.init(note.file, at: file, of: note.folderId, in: note.workspaceId)
            (self.video, videoLeft) = (clip, note.videoLeft)
            if clip == nil { half = nil }
        }
    }
    private var pendingUploads: [UUID: PendingUpload] = [:]
    /* Those whose turn hasn't come (`upload` sends one after another). */
    private var unbegun: [URL: PendingUpload] = [:]
    /* Files picked or scanned that neither the queue nor `unbegun` has yet: a scan being made into its PDF, a folder whose own folders are made first. */
    private(set) var onTheirWay = 0
    /* How many files are going up from here, or wait for Retry. */
    var unsentHere: Int { (Array(pendingUploads.values) + Array(unbegun.values)).reduce(onTheirWay) { $0 + $1.copies.count } }
    func making(_ count: Int) { onTheirWay += count }

    /*
     * Files for somebody's share, put where they outlast this process (`SharedUpload`) before the first of them is sent, and
     * their items with where they are now.
     */
    private func keepHere(_ items: [Outgoing], in folder: String, workspaceId: String?) -> [Outgoing] {
        items.map { item in
            func file(_ name: String, _ mime: String?, _ over: Opened?, _ half: PhotoHalf?) -> SharedUpload.File {
                .init(name: name, mime: mime, replaced: over.map { .init(id: $0.id, versionId: $0.node.currentVersion?.id) }, half: half)
            }
            let halves = item.video.map { _ in PhotoHalf.both() }
            let note = SharedUpload(owner: account, folderId: folder, workspaceId: workspaceId, file: file(item.name, item.file.type?.preferredMIMEType, item.replacing, halves?.picture),
                                    video: item.video.map { file($0.name, $0.mime, $0.replacing, halves?.video) }, videoLeft: item.file.videoLeft)
            let kept = note.keep(item.file.url, video: item.file.video)
            let moved = Outgoing(file: StagedFile(url: kept.file, name: item.file.name, type: item.file.type, video: kept.video, videoLeft: item.file.videoLeft),
                                 name: item.name, replacing: item.replacing, replacingVideo: item.replacingVideo)
            unbegun[kept.file] = PendingUpload(note, file: kept.file, video: kept.video)
            return moved
        }
    }

    /* What a stop left of them: each its row, and Retry. */
    private func findUnsent() {
        guard !closed else { return }
        let listed = Set((Array(pendingUploads.values) + Array(unbegun.values)).flatMap(\.copies))
        for kept in SharedUpload.kept(of: account) {
            guard let upload = PendingUpload(kept.note, file: kept.file, video: kept.video), !upload.copies.contains(where: listed.contains) else { continue }
            let ticket = beginSending(upload)
            pendingUploads[ticket] = upload
            finish(ticket, failed: true, message: upload.copies.contains(where: SharedUpload.isUnsure) ? ErrorWords.say(UploadSetback.unsureWords) : nil)
            if let index = transfers.firstIndex(where: { $0.id == ticket }) { transfers[index].canRetry = true }
        }
    }

    /*
     * How many files a sign-out would take that aren't uploaded, whatever the list shows of them: those going up here, the
     * queue's (waiting, under way, or failed with their file) and what Save to HushOS handed over that the queue hasn't taken yet.
     */
    var unsentFiles: Int? {
        let queue = BackgroundTransfers.shared, queued = queue.records.filter { $0.kind == .upload }
        guard !queue.unread, let handed = ShareHandoff.unsent(of: account, queued: Set(queued.map(\.id))), let waiting = ShareWaiting.count(of: account) else { return nil }
        return unsentHere + queued.count { $0.state == .failed ? queue.canRetry($0) : $0.state != .done } + handed + waiting
    }

    /* Sends a failed upload again from the file it kept; the failed row makes way for the new one. */
    func retry(_ id: UUID) {
        guard let upload = pendingUploads.removeValue(forKey: id) else { return }
        transfers.removeAll { $0.id == id }
        let session = queueSession
        Task {
            if !(await uploadNow(upload)), closed || !session.stands { sayStopped(dropping: upload.copies, in: session) }
            BackgroundTransfers.shared.sayLeftVideos()
        }
    }

    /*
     * Uploads a picked file here and now; a failure keeps the file, so its row can send it again. A Live Photo's two halves
     * land together or not at all (`LivePhoto.send`): one row then says what stopped them, and its Retry has both.
     */
    private func uploadNow(_ upload: PendingUpload) async -> Bool {
        let ticket = beginSending(upload)
        pendingUploads[ticket] = upload
        let video = upload.videoAlone.map { (upload: $0, ticket: beginSending($0)) }
        let thumbnail = await Thumbnails.make(for: upload.url, name: upload.name, mime: upload.mime)
        // A video's picture can take half a minute: signed out meanwhile, nothing is sent, and `upload` says so.
        guard !closed else {
            // Its row is on the Lock Screen too, which outlives this store.
            pendingUploads[ticket] = nil
            dismiss(ticket)
            if let video { dismiss(video.ticket) }
            if !lockedAway { upload.copies.forEach(SharedUpload.drop) }
            return false
        }
        var why: String?, refused: Error?, videoRefused: Error?
        let ok = await perform(in: upload.folder, failed: { why = $0 }) {
            do {
                guard let video else { return try await send(upload, ticket, thumbnail) }
                videoRefused = try await LivePhoto.send { ready in
                    try await self.send(upload, ticket, thumbnail, ready: ready)
                } video: { ready in
                    let thumbnail = await Thumbnails.make(for: video.upload.url, name: video.upload.name, mime: video.upload.mime)
                    guard !self.closed else { throw CancellationError() }
                    try await self.send(video.upload, video.ticket, thumbnail, ready: ready)
                }
            } catch {
                refused = error
                throw error
            }
        }
        if let video {
            if !ok {
                transfers.removeAll { $0.id == video.ticket }
            } else {
                // The picture is there: what stops its video now is said on the video's own row.
                var why: String?
                if let videoRefused { _ = await perform(in: upload.folder, failed: { why = $0 }) { throw videoRefused } }
                settle(video.upload, video.ticket, refused: videoRefused, why: why, ok: videoRefused == nil)
            }
        }
        settle(upload, ticket, refused: refused, why: why, ok: ok)
        // A session that ended before the video was in: `upload` says so, and drops it.
        return ok && (videoRefused == nil || !closed)
    }

    private func beginSending(_ upload: PendingUpload) -> UUID {
        let ticket = begin(.upload, upload.name)
        if let index = transfers.firstIndex(where: { $0.id == ticket }) {
            transfers[index].size = (try? FileManager.default.attributesOfItem(atPath: upload.url.path)[.size] as? Int64) ?? nil
        }
        return ticket
    }

    private func send(_ upload: PendingUpload, _ ticket: UUID, _ thumbnail: Data?, ready: LivePhoto.Ready? = nil) async throws {
        // Its share isn't open yet after a start. By its own drive: another may have a folder of the same id.
        let held = if let drive = upload.workspaceId { await vault.item(NodeRef(workspaceId: drive, nodeId: upload.folder)) } else { await vault.item(upload.folder) }
        if held == nil { await refreshMounts() }
        try await vault.uploadKept(upload.url, name: upload.name, mime: upload.mime, in: upload.folder, of: upload.workspaceId, over: upload.replaced, thumbnail: thumbnail,
                                   half: upload.half, progress: { fraction in Task { @MainActor in self.progress(ticket, fraction) } }, ready: ready)
    }

    /* An upload's end, on its row: its file goes, or stays for Retry. A video that can never be sent only counts, its picture being there. */
    private func settle(_ upload: PendingUpload, _ ticket: UUID, refused: Error?, why: String?, ok: Bool) {
        pendingUploads[ticket] = nil
        // Its answer came: nothing had landed by then.
        if let refused, !Resumable.retryable(refused) { SharedUpload.answered(upload.url) }
        if let refused, upload.half?.part == .video, LivePhoto.isLost(refused) {
            transfers.removeAll { $0.id == ticket }
            SharedUpload.drop(upload.url)
            return BackgroundTransfers.shared.leftVideo(of: account)
        }
        finish(ticket, failed: !ok, message: why)
        if ok {
            SharedUpload.drop(upload.url)
            if upload.videoLeft { BackgroundTransfers.shared.leftVideo(of: account) }
        // A closed store keeps nothing: whoever sent it says that it stopped, and drops it.
        } else if !closed, FileManager.default.fileExists(atPath: upload.url.path), let index = transfers.firstIndex(where: { $0.id == ticket }) {
            pendingUploads[ticket] = upload
            transfers[index].canRetry = true
        }
    }

    /* What a failed transfer's row says: what happened and what to do. */
    private func reason(_ error: Error) -> String { TransferWords.reason(error) }

    private var networkToken: UUID?

    /*
     * The same account signed in again (Change password and Rotate account key end every
     * session): the new session's vault takes over in place, so screens and open sheets
     * stay as they are, and the lists catch up from the server under it.
     */
    /*
     * Which session the screens' first loads belong to: a load the last session's end dropped (a
     * same-account sign-in from the Files sheet) starts again when its task is keyed on this.
     */
    var sessionKey: ObjectIdentifier { ObjectIdentifier(vault) }
    var account: AccountOwner { AccountOwner(vault.api.session) }

    func adopt(_ next: Vault) async {
        guard next !== vault else { return }
        let last = vault
        vault = next
        // The one it takes over from answers nobody any more, whoever still holds it. What waits on the phone is the new one's.
        last.close()
        closed = false
        restoredMarks = RestoredMarks(next)
        // Folders made under the last session are this one's to list again, never to know from memory.
        createdFolders.reset()
        pendingFolders.reset()
        keyChanges.reset()
        shareQuestions.reset()
        photos.leave(for: next.api.session.origin)
        incomingFiles.account = AccountOwner(next.api.session)
        queueSession = BackgroundTransfers.shared.queueSession(of: AccountOwner(next.api.session))
        // An open editor's text belonged to the last session: emptied, not handed to this one.
        editorWork.drop()?.box.forget()
        imageWork.drop()?.box.forget()
        // The sharing index was the last session's: nothing about who can open what is known until this one's lands.
        sharingReady.reset()
        // A new session for this account (signed in again, here or from the Files sheet): the old one's end is no longer news.
        if error == Self.sessionEnded { error = nil }
        // The new session's vault has its own area ledger: families are checked again under it, and nothing the
        // old session asked lands in this one.
        resetFamilies()
        BackgroundTransfers.shared.signedIn(next)
        // Told to leave when the last session closed, if it did.
        listenToLandings()
        listenToMemory()
        attachFamilies()
        // Everything below runs in the new session, as one operation: what the old one still has out is dropped.
        guard let session = beginSession() else { return }
        Task { await refreshSigners() }
        await sync(session: session)
        // Families checked again under the new session at once, so an open family page doesn't wait for the next tick.
        await refreshFamilies(force: true, session: session)
        // Every folder on screen, and every one whose first listing the last session's end dropped (still `loading`, never
        // listed): listed again under the new session, so none stays a skeleton.
        // Those a withdrawal took away too; each stays owed until its listing lands (`show`) or it is gone.
        let pending = Set(folders.keys).union(loading).union(owedListings.ids)
        loading = []
        if rootId == nil { _ = await loadRoot() }
        for id in pending {
            guard current(session) else { return }
            await refresh(folder: id, session: session)
        }
        guard current(session) else { return }
        await refreshRecents(session: session)
    }

    init(vault: Vault) {
        self.vault = vault
        photos = PhotosStore(server: vault.api.session.origin)
        queueSession = BackgroundTransfers.shared.queueSession(of: AccountOwner(vault.api.session))
        restoredMarks = RestoredMarks(vault)
        sessionGate.session = { [weak self] in self?.vault }
        imageWork.lost = { [weak self] in self?.pictureLost($0) }
        keyChanges.settled = { NoticeCenter.shared.settled($0) }
        // The background queue shares this vault, and a landed transfer redraws the lists.
        BackgroundTransfers.shared.signedIn(vault)
        attachFamilies()
        incomingFiles.account = AccountOwner(vault.api.session)
        listenToLandings()
        listenToMemory()
        findUnsent()
        Self.latest = self
        // The offline line follows the network, not the next failed request: back online, the lists catch up at once.
        // The same process-wide watch the transfers wait on, so the line and the waits never disagree.
        if !NetworkWatch.shared.online { offline = true }
        networkToken = NetworkWatch.shared.observe { [weak self] reachable in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if reachable, self.offline {
                    self.offline = false
                    await self.sync()
                    // A start without network never learnt who can open what: asked now, not at the next change.
                    await self.refreshSharing()
                    await self.takeShared()
                } else if !reachable {
                    self.offline = true
                }
            }
        }
    }

    private func listenToLandings() {
        // Landings from before this drive was on screen are handed over first (LandingRelay).
        BackgroundTransfers.shared.landings.listen(for: self) { [weak self] landings in
            // Kept only if it is this drive's account's (PendingUploads checks the owner it carries).
            for case .upload(let upload, let opened) in landings { self?.incomingFiles.landed(upload, opened: opened) }
            Task { @MainActor [weak self] in
                guard let self else { return }
                // An upload lists its own folder again (which syncs first), on screen or with its first listing under way;
                // a keep, every list for its kept mark.
                let again = Landing.folders(of: landings, listed: Array(self.folders.keys), loading: Array(self.loading))
                if again.isEmpty { await self.sync() }
                for id in again { await self.refresh(folder: id) }
                self.offlineVersion += 1
            }
        }
    }

    isolated deinit {
        if let networkToken { NetworkWatch.shared.stop(networkToken) }
        if let sharesEndingListener { NotificationCenter.default.removeObserver(sharesEndingListener) }
        if let memoryListener { NotificationCenter.default.removeObserver(memoryListener) }
    }

    /*
     * The top folder's last failure was one that passes (no answer, a busy server, a session asked about): asking again may
     * help. Keys that don't open never do, and each try for a drive with no top folder yet writes on the server.
     */
    @ObservationIgnored private(set) var rootMayLoad = true

    /*
     * `quietly`: one more try after a failure already said; what ends the tries is said, a session's end and what the identity finds too.
     * `words`: what the person is doing that needs the top folder, said when it didn't happen, a refused drive too. A screen passes none.
     */
    func loadRoot(quietly: Bool = false, otherwise words: String? = nil) async -> String? {
        if let rootId { return rootId }
        let asked = vault
        // From here to the catalogue built and the lists drawn from it (docs/client-design.md, section 8, "When to stop").
        let opening = openMarks.beginInterval("Open drive", id: openMarks.makeSignpostID())
        FirstRows.begin()
        do {
            // The identity beside the workspace: a version 1 identity is upgraded here (docs/identity-pq-design.md 2),
            // and the one signature the workspace read can make (a top folder made on first open) opens the identity
            // itself before it signs. Nothing on screen waits for it (docs/fast-open-design.md, rule 1): the workspace
            // comes from this phone's copy, and every signed write opens (and upgrades) the identity again before it signs.
            let identity = Task { [vault] in try await vault.prepareIdentity() }
            // The top folder as this phone kept it, for drawing; writes and documents wait for the server's (`Vault.loadWorkspace`).
            let id = try await vault.displayRootId()
            Task {
                do { try await identity.value } catch {
                    if !(error is URLError), asked === vault { report(error) }
                }
            }
            rootId = id
            names[id] = "HushOS"
            myWorkspace = try? await vault.displayWorkspaceId()
            Task { await refreshSharing() }
            Task { await refreshSigners() }
            photos.follow(asked)
            // Shares still in an older suite, a re-seal a succession left unfinished, grantees with new keys: sealed again now.
            Task { [vault] in _ = try? await vault.upgradeShares() }
            // The catalogue: the whole tree from the mirror on disk, then only the feed's changes.
            Task {
                let pulling = await showCatalogue()
                // A failed build is no fast open: told apart, so it is never counted as one.
                let ready = await asked.catalogueState == .ready
                openMarks.endInterval("Open drive", opening, "\(ready ? "ready" : "failed")")
                await catchUpCatalogue(pulling: pulling)
                // What is kept, put right after a stop and sealed where it wasn't: behind the first screen, whatever it takes.
                Task(priority: .utility) { [vault] in
                    if await vault.checkKept() { self.offlineVersion += 1 }
                    await self.lookAtUnopened()
                    await self.sealKept(vault)
                    await Task.detached(priority: .utility) { await Vault.dropOldPictures() }.value
                }
                // What Settings shows, so it is there when it first opens.
                Task(priority: .utility) { await self.loadAccount() }
            }
            return id
        } catch {
            openMarks.endInterval("Open drive", opening, "failed")
            // A session replaced meanwhile, or a screen that went away: neither says anything of the top folder.
            guard asked === vault, !ErrorWords.isCancellation(error) else { return nil }
            rootMayLoad = FamilySync.transient(error) || endsThisSession(error)
            if refusedDrive(error), words == nil { return nil }
            if !quietly || !rootMayLoad || endsThisSession(error) { report(error, otherwise: words ?? ErrorWords.generic) }
            return nil
        }
    }

    /* What an earlier HushOS kept readable, sealed; one the disk doesn't give back comes down again, as a missing one does. */
    private func sealKept(_ vault: Vault) async {
        let again = await vault.sealKept()
        guard !again.isEmpty, self.vault === vault else { return }
        refreshKept(again)
        for groupId in Set(Offline.entries().filter { again.contains($0.id) }.compactMap(\.groupId)) { await followFamilyKept(groupId) }
    }

    /*
     * Says why the catalogue can't be built when trying again won't mend it (a server too old for this app), once: folders
     * still list from the server, but search and Recent stop at what is open.
     */
    private func tellBlocked() async {
        guard !toldBlocked, let blocked = await vault.catalogueBlocked else { return }
        toldBlocked = true
        error = blocked
    }

    /*
     * Opens the catalogue from this phone's copy (or from the server when there is none yet), then redraws every list from
     * it. Returns whether the vault is still pulling what changed on the server since (`catchUpCatalogue`).
     */
    private func showCatalogue() async -> Bool {
        let pulling = await vault.openCatalogue()
        guard await vault.catalogueState == .ready else {
            await dropWithdrawnCatalogue()
            await tellBlocked()
            return false
        }
        // The own drive's folders only: a family folder is listed through refresh(folder:) alone, under its guards.
        for id in folders.keys where !isFamilyFolder(id) {
            // Numbered as it starts: a listing begun since that showed first is never covered by this one.
            let ticket = listingOrder.begin()
            if let listed = try? await vault.contents(of: id, in: workspace(ofFolder: id), holding: createdFolders.awaiting), listingOrder.admits(ticket, of: id) { show(listed, in: id) }
        }
        try? await loadRecents(nil)
        await reloadCatalogue()
        catalogueVersion += 1
        // The pull behind it may have stopped the catalogue while these redraws were out.
        await dropWithdrawnCatalogue()
        return pulling
    }

    /* The server after this phone's copy: the build's own pull, which redraws what it changed; then kept files and families. */
    private func catchUpCatalogue(pulling: Bool) async {
        if pulling { await sync() }
        // The pull after this phone's copy may find what a build asking first would have: an account the server won't serve, a
        // session that ended, a server too old for this app. Whenever it stopped, what was drawn from the copy goes.
        await dropWithdrawnCatalogue()
        guard await vault.catalogueState == .ready else { return await tellBlocked() }
        // The build took in every change since the last run, so every kept file is checked against it.
        refreshKept(Set(Offline.entries().map(\.id)))
        refreshKeptFolders()
        // Then the family folders, in the background: Recent and search take them in as they come.
        Task { await indexFamilies() }
    }

    /*
     * Pulls what changed since the cursor and redraws the lists it touched; then what this account
     * shares follows any change in its drive (the server leaves trashed items out of it, and a change
     * can't say it was a restore), and always after a restore (`restored`). Whether the server answered.
     */
    @discardableResult
    func sync(restored: Bool = false, session: Session? = nil) async -> Bool {
        guard let session = session ?? beginSession() else { return false }
        let touched = await pull(session)
        guard current(session), error != Self.sessionEnded else { return false }
        Task { await sharingLoads.afterSync(touched: touched, restored: restored) }
        // A landed file moved or deleted elsewhere before its folder was listed: its placeholder goes. So does the real row of
        // a new folder drawn before its answer.
        await settleIncoming()
        await settlePendingFolders()
        // Given up because its screen went away: the server didn't fail to answer.
        if current(session), !Task.isCancelled { photos.unanswered = touched == nil }
        guard touched != nil, current(session) else { return false }
        Task { await finishOwed() }
        // A tool's new version that landed without its record gets it now. On its own: nothing of the sync waits for it.
        Task { [vault] in await vault.payOwedPhotos() }
        photos.follow(vault)
        return true
    }

    /*
     * The feed's part of `sync`: the ids it changed, nil when the server was not asked or didn't
     * answer, or when the session it began in ended meanwhile (its answer, a 401 included, is dropped:
     * an old vault's late "signed out" never ends the session that replaced it).
     */
    private func pull(_ session: Session) async -> Set<String>? {
        if let rotation { await rotation.value }
        guard current(session) else { return nil }
        // Nil: the server was not asked (no network, or the tree opened from the phone), so the offline line stays.
        let touched: Set<String>?
        // What the answer may take back: an offline line said after it stays.
        let losses: Int
        do {
            guard let pulled = try await inSession(session, { try await $0.sync() }) else {
                await dropWithdrawnCatalogue()
                await tellBlocked()
                return nil
            }
            touched = pulled
            losses = reach.losses
            await dropWithdrawnCatalogue()
        } catch {
            // A session that ended is the one failure the feed reports: the app checks why at once
            // (this phone may have been removed) and the polling stops.
            if endsThisSession(error) { self.error = Self.sessionEnded }
            _ = current(session) && refusedDrive(error)
            // A server too old for this app, found by the pull after this phone's copy opened: said once; and what was drawn
            // from that copy goes.
            await dropWithdrawnCatalogue()
            await tellBlocked()
            return nil
        }
        guard let touched else { return nil }
        // The feed answered: whatever was said before it, the server is reachable now.
        reach.answered(at: losses)
        servedAgain()
        // Reachable again after whom to trust failed to load: try once more, so "Couldn't check" clears by itself.
        if case .failed = trust { Task { await refreshSigners() } }
        // The family folders' feeds on every tick, whether or not the own drive changed: another member's upload is news
        // while this drive is idle. In the background, after the own drive's lists (`indexFamilies` runs one at a time).
        Task { await indexFamilies(session) }
        // The own drive's folders only (the feed is the own drive's): a family folder is listed through refresh(folder:) alone.
        // Those owed a listing (a withdrawal took them away, or the session's going out stopped their first) are listed again
        // whatever changed (FolderRelist). Nothing changed and nothing owed: nothing to look through.
        if touched.isEmpty, owedListings.isEmpty { return touched }
        let relist = FolderRelist.after(touched, shown: touched.isEmpty ? [:] : folders.filter { !isFamilyFolder($0.key) }.mapValues { $0.map(\.id) },
                                        owed: owedListings, drive: workspace(ofFolder:))
        // Changes from other devices reach the Files location too, not only this device's own writes.
        if !touched.isEmpty { FilesDomain.signal() }
        for folder in relist {
            let id = folder.id
            let mark = familyListings.mark(familyGroup(ofFolder: id))
            let ticket = listingOrder.begin()
            let held = createdFolders.awaiting
            guard let found = try? await inSession(session, { await $0.relist(folder, holding: held) }), current(session) else { continue }
            guard let listed = owedListings.answered(folder, found, ticket: ticket, in: &listingOrder) else {
                // Gone or trashed, with nothing to put back: said so (a screen still on it, the Move picker, leaves it).
                if case .gone = found, folders[id] == nil { folderProblems[id] = .failed }
                continue
            }
            // A family clear that landed meanwhile stands, and a listing begun since that showed first is never covered. Nor is a
            // folder drawn from another drive since.
            guard familyListings.admits(mark, states: familyStates), shows(id, of: folder.drive), listingOrder.admits(ticket, of: id) else { continue }
            show(listed, in: id)
            folderProblems[id] = nil
        }
        guard current(session) else { return nil }
        try? await loadRecents(session)
        guard current(session) else { return nil }
        await reloadCatalogue()
        catalogueVersion += 1
        refreshKept(touched)
        refreshKeptFolders()
        return touched
    }

    /*
     * The catalogue stopped answering after the screens may have drawn from this phone's copy of it (a refusal, a session that
     * ended, a server too old, at whatever moment it came): the own drive's listings, Recent and search's pool let go of it.
     * Family folders' listings are their own, and stay.
     */
    private func dropWithdrawnCatalogue() async {
        guard await vault.takeCatalogueWithdrawn() else { return }
        catalogue = [:]
        catalogueReady = false
        recents = []
        recentsRead = false
        latest = []
        dropUnconfirmed()
        for id in Array(folders.keys) where !isFamilyFolder(id) {
            let drive = workspace(ofFolder: id)
            if drive == nil || drive?.lowercased() == myWorkspace?.lowercased() {
                folders[id] = nil
                owedListings.withdrawn(id)
            }
        }
        catalogueVersion += 1
    }

    private func reloadCatalogue() async {
        let all = await vault.catalogueAll()
        guard !all.isEmpty else { return }
        catalogue = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        catalogueReady = true
    }

    /* Who can open what: asked on start, on a pull, after the share sheet closes, and by `sync` (above). */
    func refreshSharing() async { await sharingLoads.now() }

    private enum AccountAnswer: Sendable {
        case allowance(StorageAllowance), billing(BillingSummary), breakdown(StorageBreakdown), twoStep(TwoStepStatus?), contacts(Int), devices(Int), invite(InviteAnswer)
        var field: String {
            switch self {
            case .allowance: "allowance"
            case .billing: "billing"
            case .breakdown: "breakdown"
            case .twoStep: "twoStep"
            case .contacts: "contacts"
            case .devices: "devices"
            case .invite: "invite"
            }
        }
    }

    /* Settings' figures (`accountAllowance` and the rest). */
    func loadAccount() async { await askAccount(twoStep: true, figures: true) }

    /* Two-step's row alone, as after its settings closed. */
    func loadTwoStep() async { await askAccount(twoStep: true, figures: false) }

    /*
     * What the invite's own page shows: the invite, and the plan and the storage its rows go by where neither is known yet.
     * False when one of them couldn't be read: what is on screen may be old, or not all of it.
     */
    func loadInvite() async -> Bool { await askAccount(twoStep: false, figures: false, invite: true) }

    /*
     * Each asked as this store's own session, never whichever the keychain holds by then (a sign-in from the Files sheet
     * changes it before the store's vault is replaced), and each shown as it comes, so a slow billing answer holds back
     * nothing. Only while this is still the store's vault, and only over what an earlier ask found: the startup prefetch
     * and Settings' own refresh can both be out. A failed one keeps what was there (`forgetPlan` says when not to).
     */
    @discardableResult
    private func askAccount(twoStep: Bool, figures: Bool, invite: Bool = false) async -> Bool {
        let asked = vault
        let owner = asked.api.session
        accountAsks += 1
        let ask = accountAsks
        return await withTaskGroup(of: AccountAnswer?.self) { group in
            if figures || (invite && accountAllowance == nil) { group.addTask { (try? await Auth.storage(as: owner)).map(AccountAnswer.allowance) } }
            if figures || (invite && accountBilling == nil) { group.addTask { (try? await Auth.billing(as: owner)).map(AccountAnswer.billing) } }
            if figures {
                group.addTask { (try? await asked.storageBreakdown()).map(AccountAnswer.breakdown) }
                group.addTask { (try? await asked.contacts()).map { AccountAnswer.contacts($0.count) } }
                group.addTask { (try? await Devices.list(as: owner)).map { AccountAnswer.devices($0.count) } }
            }
            if figures || invite {
                group.addTask {
                    do { return .invite(try await Auth.invite(as: owner)) } catch {
                        // On its own page an ended session is said as everywhere, not as a page that wasn't updated.
                        if invite, endsSession(error) { await self.report(error) }
                        return nil
                    }
                }
            }
            if twoStep {
                // Nil from the server (two-step off there) is an answer; a failure is none.
                group.addTask { do { return .twoStep(try await TwoStep.status(as: owner)) } catch { return nil } }
            }
            var whole = true
            for await answer in group {
                if answer == nil { whole = false }
                guard let answer, asked === vault, ask >= accountAnswered[answer.field, default: 0] else { continue }
                accountAnswered[answer.field] = ask
                switch answer {
                case .allowance(let value): accountAllowance = value
                case .billing(let value): accountBilling = value
                case .breakdown(let value): accountBreakdown = value
                case .twoStep(let value): accountTwoStep = value
                case .contacts(let value): accountContacts = value
                case .devices(let value): accountDevices = value
                case .invite(let value): accountInvite = value
                }
            }
            return whole
        }
    }

    /* Left a family: its pool and plan stop showing, even if the next ask fails, and no ask begun before this lands. */
    func forgetPlan() {
        accountAsks += 1
        accountAnswered["allowance"] = accountAsks
        accountAnswered["billing"] = accountAsks
        accountAllowance = nil
        accountBilling = nil
    }

    private func loadSharing() async {
        // Kept only if the vault it was asked under is still this store's: a sign-in meanwhile drops it.
        let started = vault
        guard let index = try? await started.sharingIndex(), sharingReady.landed(started, current: vault) else { return }
        // The marks only when they differ (the same ones would redraw every row); By me whenever what is
        // listed differs, which the marks can miss (a link replaced by another leaves the count alone).
        if index.entries != sharing { sharing = index.entries }
        if index.listed != listed {
            listed = index.listed
            sharingVersion += 1
        }
    }

    /*
     * By me read its own list: the next answer is held against what is on screen, not against the last ask. A share made
     * writes nothing to the feed, so By me could show one the last ask never saw, and its end then looked like no change.
     */
    func showing(byMe rows: [SharedByMe]) { listed = SharingRefresh.listing(rows) }

    /* One item by id, from the catalogue or anything listed this session. */
    /*
     * The workspace a folder lives in, as what is drawn says: its rows, a family's top folder, or its
     * own row. Passed to every listing of it, so a share's or a family's folder the vault hasn't
     * opened (a new session's vault) is asked for there, never in the own drive. Nil when nothing says.
     */
    func workspace(ofFolder id: String) -> String? {
        FolderDrive.of(id, child: folders[id]?.first, families: familyShown.values.flatMap(\.areas), row: known(id), mounts: mounts)
    }

    /* Whether a list of `folder` in `drive` may be drawn (`FolderDrive.shows`). */
    func shows(_ folder: String, of drive: String?) -> Bool { FolderDrive.shows(drive, over: workspace(ofFolder: folder)) }

    func known(_ id: String) -> Opened? {
        if let item = catalogue[id] { return item }
        if let item = familyIndexed[id] { return item }
        for list in folders.values { if let item = list.first(where: { $0.id == id }) { return item } }
        return latest.first { $0.id == id } ?? recents.first { $0.id == id } ?? createdFolders.row(id) ?? openFromByMe.flatMap { $0.id == id ? $0 : nil }
    }

    /* Everything inside a folder at any depth, as far as this phone knows it: "Search in Lisbon 2026". */
    func items(under folderId: String) -> [Opened] {
        let pool = catalogue[folderId] != nil ? searchPool : createdFolders.joined(to: everything)
        return pool.filter { item in
            var cursor = item.node.parentId
            var steps = 0
            while let id = cursor, steps < 256 {
                if id == folderId { return true }
                cursor = known(id)?.node.parentId
                steps += 1
            }
            return false
        }
    }

    /* Where an item lives, for search results: "In Files", "In Lisbon 2026", "In Lindqvist family › Photos" (`HitPlace`). */
    func location(of item: Opened) -> String? {
        HitPlace.line(of: item, ownRoot: rootId, name: { self.known($0)?.name ?? self.names[$0] }, parent: { self.known($0)?.node.parentId },
                      familyRoot: { self.familyRoot($0) })
    }

    /* An item a link names: from what this phone knows, else opened from the server's listing. */
    func lookUp(_ id: String) async -> Opened? {
        if let item = known(id) { return item }
        if let item = await vault.openedItem(id) { return item }
        if let item = try? await vault.resolve(id) { return item }
        // A fresh catalogue may know it (a folder made elsewhere since the last sync).
        await sync()
        return known(id)
    }

    /* Whose `item` is, for what is said about who can open it; `.unknown` until this account's own workspace is loaded. */
    func owner(of item: Opened) -> ItemOwner {
        ItemOwner.of(workspace: item.node.workspaceId, family: isFamily(item), own: myWorkspace, received: mounts.lazy.map(\.share.workspaceId))
    }

    func isOwn(_ item: Opened) -> Bool { owner(of: item) == .own }

    /*
     * Whether this person may change `item`'s content here (the text editor): their own, a family folder's
     * while this phone may write it, or a share's through the mount that covers it (the nearest one up the
     * item's own folders, never the widest role in the workspace) when that mount is an editor's folder.
     * A file shared on its own is never edited: its folder can't be listed, and a save needs it.
     */
    func mayEdit(_ item: Opened) -> Bool {
        if isFamily(item) { return familyWritable(item) }
        let (roots, parent) = shareChain(of: item)
        // Own only once the own workspace is known: before it loads, a received share's file is never taken for one's own.
        return EditRights.mayEdit(itemId: item.id, workspaceId: item.node.workspaceId, own: myWorkspace, roots: roots, parent: parent)
    }

    /*
     * A row by workspace and id, from what this phone holds: a folder's listing, a mount's root, the catalogue (the own
     * drive's only). Never a row of the same id in another workspace (a personal folder sharing a share's folder's id).
     */
    func known(_ id: String, in workspace: String) -> Opened? {
        let ws = workspace.lowercased()
        let matches = { (row: Opened) in row.id == id && row.node.workspaceId.lowercased() == ws }
        if let row = catalogue[id], matches(row) { return row }
        for list in folders.values { if let row = list.first(where: matches) { return row } }
        for mount in mounts { if let root = mount.root, matches(root) { return root } }
        return latest.first(where: matches) ?? recents.first(where: matches) ?? openFromByMe.flatMap { matches($0) ? $0 : nil }
    }

    /* Every row of an item this phone holds, a mount's last: also a family's as its feed brought it (search), and never another workspace's. */
    func rows(of ref: NodeRef) -> [Opened] {
        let rows = [catalogue[ref.nodeId], familyIndexed[ref.nodeId], latest.first { $0.ref == ref }, recents.first { $0.ref == ref }]
            + folders.values.map { $0.first { $0.ref == ref } } + mounts.map(\.root)
        return rows.compactMap { $0 }.filter { $0.ref == ref }
    }

    /* The shares, listed again. Answers the list's settling (settleKeptShares), for who waits for it; nil when nothing new came. */
    @discardableResult
    func refreshMounts() async -> Task<Void, Never>? {
        guard let session = beginSession() else { return nil }
        // Taken before the server is asked: what is kept meanwhile, or by whoever signs in meanwhile, isn't what it answers about.
        let here = Self.sharesHere()
        let asked = ContinuousClock.now
        var settling: Task<Void, Never>?
        do {
            settling = try await shareLists.list {
                let found = try await session.owner.listShares()
                return current(session) ? (found.number, found.mounts) : nil
            } stands: { current(session) } heard: { found in
                shareQuestions.listed(found.map { ($0.share.workspaceId, $0.id) }, here: here)
            } show: { seen, found in
                let places = Set(found.map(\.place))
                sharesEnded = sharesEnded.union(mounts.map(\.place)).subtracting(places)
                (mounts, mountsError, mountsSeen, mountsAt, mountsAsked) = (found, nil, seen, Date(), asked)
                let look = SharesLook(session: session, seen: seen, mounts: found, here: here)
                clearingUp = Task { await dropUnshared(look) }
            } settle: { [weak self] seen, found in
                await self?.settleKeptShares(SharesLook(session: session, seen: seen, mounts: found, here: here))
            }
            guard current(session) else { return nil }
        } catch {
            // Left before it answered (Shared's task ends with the tab): what was shown stays.
            guard current(session), let words = ErrorWords.say(error) else { return nil }
            mountsError = words
        }
        mountsLoaded = true
        // Opening shares may have moved a granter's pin along their succession: whose signatures count changed with it.
        // Not tied to the screen that asked: cancelled with Shared's task, it marked every file "Couldn't check".
        Task { await refreshSigners() }
        return settling
    }

    /*
     * The share, of those just listed, that names each of `items` or holds it. One without is no word that it ended: a folder
     * above it may not be held here just now (its keys are changing). `shareEnded` asks that of the share that held it.
     */
    func sharesHolding(_ items: [Opened]) async -> [NodeRef: NodeRef] {
        await vault.holders(Set(mounts.map(\.place)), of: Set(items.map(\.ref)))
    }

    /*
     * How `file`, which `share` held, stopped being shared; nil while it is. A file can be shared by itself and with a folder
     * above it that isn't known here, so while anything else of that drive is shared, only the server's answer for the file
     * ends it. That may take as long as its requests do: whoever waits for it looks at `mountsSeen` again.
     */
    func shareEnded(_ share: NodeRef, holding file: NodeRef) async -> SharedEnd? {
        if mounts.contains(where: { $0.place == share }) { return nil }
        await clearingUp?.value
        return await goneFromShares(file)
    }

    /*
     * Whether anything still shares what is open (ShareQuestions). Nothing does: what is here of it goes.
     */
    private func goneFromShares(_ item: NodeRef, isFolder: Bool = false) async -> SharedEnd? {
        guard let session = beginSession() else { return nil }
        let vault = session.owner
        guard let (end, here) = await shareQuestions.end(of: item, now: Self.sharesHere, ask: { await vault.sharedItemEnd(item, isFolder: isFolder) }), current(session) else { return nil }
        await dropEnded(item, end, here, session)
        return end
    }

    /* Its kept copy goes and is told of first, and its opened copy, both only if they were `here` before the request that decided it. */
    private func dropEnded(_ item: NodeRef, _ end: SharedEnd, _ here: SharesHere, _ session: Session) async {
        await shareLists.clearing {
            if end == .gone { await dropKept(here.only(item), session) }
            if here.copies.contains(item) { await Offline.apart { [copies = session.owner.copySession] in TemporaryCopies.forgetShareCopies([item], session: copies) } }
        }
    }

    /* What is kept and what was opened out of shares, on this phone now. */
    private static func sharesHere() -> SharesHere {
        SharesHere(files: Set(Offline.entries()), folders: Set(Offline.keptFolders()), copies: TemporaryCopies.shareCopies())
    }

    /* Whether `item`, on screen `since`, was found to be shared by nothing any more as its kept copy went (ShareQuestions.isGone): it closes. */
    func keptGone(_ item: NodeRef, since: ContinuousClock.Instant) -> Bool { shareQuestions.isGone(item, since: since) }

    /*
     * What `item`, being opened, is open through (Vault.openedThrough): nil for this account's own and a family's, which no
     * share's end closes. A drive the shares name is somebody else's whether or not this account's own is known.
     */
    func openedThrough(_ item: Opened) async -> NodeRef? {
        guard owner(of: item) == .shared else { return nil }
        return await vault.openedThrough(item.ref, listed: Set(mounts.map(\.place)))
    }

    /* Where `item` stands with the share it was opened through, by the shares as last listed. */
    func standing(_ item: Opened, held: inout SharedHold) async -> SharedHold.Standing {
        await clearingUp?.value
        let (vault, ref, folder) = (vault, item.ref, item.isFolder)
        return await held.look(at: ref, listed: mounts.map(\.place), by: vault) { await self.goneFromShares(ref, isFolder: folder) != nil }
    }

    /* A folder out of a share comes back on screen: what the last answer said of it may be old by now. */
    func askSharesAgain() async {
        if Date().timeIntervalSince(mountsAt) > 8 { await refreshMounts() }
    }

    /* `item` closes, its share having ended: told once for each share, by whatever goes first (`sayUnshared`, for what was kept). */
    func sayShareEnded(_ item: Opened, through share: NodeRef?) {
        let about: Set<NodeRef> = share.map { [item.ref, $0] } ?? [item.ref]
        guard endedTold.isDisjoint(with: about) else { return }
        endedTold.formUnion(about)
        notify("“\(item.name)” is no longer shared with you.", important: true)
    }

    /* What an ended share took off this phone is told of, once for each share, unless that very item was as it closed. */
    private func sayUnshared(_ removed: [Offline.Unshared], _ session: Session) async {
        func at(_ item: Offline.Unshared) -> NodeRef { NodeRef(workspaceId: item.workspaceId, nodeId: item.id) }
        let shares = await session.owner.holders(sharesEnded, of: Set(removed.map(at)))
        // Signed out meanwhile: the next person isn't told what the last one had.
        guard current(session) else { return }
        let untold = removed.filter { !endedTold.contains(at($0)) && shares[at($0)].map(endedTold.contains) != true }
        endedTold.formUnion(removed.map(at) + shares.values)
        guard !untold.isEmpty else { return }
        notify(untold.count == 1
            ? "“\(untold[0].name)” is no longer shared with you, so this phone removed it."
            : "\(untold.count) items are no longer shared with you, so this phone removed them.",
            important: true)
    }

    /*
     * The server has no such item for this account any more: whether that is its share having ended, asked of the server. It is
     * told of then, and what is open from that share closes.
     */
    func endedWithShare(_ item: Opened, after error: Error) async -> Bool {
        guard case DriveAPIError.notFound = error, !isFamily(item), !isOwn(item) else { return false }
        guard let session = beginSession(), let through = await openedThrough(item) else { return false }
        let before = mountsSeen
        await refreshMounts()
        guard current(session), mountsSeen > before else { return false }
        var held = SharedHold(through: through)
        guard await standing(item, held: &held) == .ended, current(session) else { return false }
        sayShareEnded(item, through: held.share)
        return true
    }

    /* The shares as the server listed them, the session they were asked for in, and what this phone kept or had opened before that. */
    private struct SharesLook {
        let session: Session
        /* `mountsSeen` as it was then: a newer list decides for itself. */
        let seen: Int
        let mounts: [ShareMount]
        let here: SharesHere
    }

    /*
     * Reads whose signatures count again: after the pins change (someone added or checked) or the
     * identity does, and as the retry when a load failed. A failure marks everything "Couldn't
     * check"; it is never taken as no marks at all.
     */
    func refreshSigners() async {
        guard let session = beginSession() else { return }
        // One load at a time per session: a load the last session began never stops this one's.
        if let running = loadingSigners, current(running) { return }
        loadingSigners = session
        defer { if loadingSigners == session { loadingSigners = nil } }
        let vault = session.owner
        await vault.forgetSigners()
        let next = await TrustState.load { try await vault.signers() }
        // Whoever asked went away mid-load: a cancelled read says nothing about whom to trust. Nor does an ended session's:
        // its 401 never makes the new session's marks "Couldn't check".
        if Task.isCancelled || !current(session) { return }
        pins = await vault.knownPins()
        guard current(session) else { return }
        // Off the network a set already loaded stands: nothing new can arrive to check against it. Any other failure,
        // a refused rollback included, replaces it, and every record says "Couldn't check".
        if case .failed = next, case .loaded = trust, offline { return }
        let had = trust
        if next != trust {
            verdicts.reset()
            trust = next
        }
        trustGeneration += 1
        // Family marks rest on the same pins and identities: every family's trust moved, judged again, what is on screen first.
        await rejudgeFamilies(session: session)
        // Whom to trust is known again: a key change that stopped for want of it goes now.
        if case .loaded = next {
            if case .failed = had { keyChanges.trustLoaded() }
            await finishOwed()
        }
    }

    /*
     * What stopping a share or a link still owes, made once the server answers: the shares still to be sealed again, and the
     * keys still to change. After each sync that reached the server; what runs, and when, is HushOSKit's (`OwedKeyChanges`).
     */
    private func finishOwed() async {
        let asked = vault
        await asked.finishReseals()
        await keyChanges.finish(asked, walk: { root in asked === vault ? await changeKeys(of: root, asked: false) : .nothing }) {
            say($0)
        }
        // Last, and behind everything: what someone else's moves and renames replaced, in this drive and in families managed here.
        for workspaceId in await asked.keptToCheck() where asked === vault {
            await asked.checkKept(in: workspaceId, walk: { @MainActor root in asked === self.vault ? await self.changeKeys(of: root, asked: false) : .nothing },
                                  restored: { @MainActor item in if asked === self.vault { self.restoredMarks.add(item) } })
        }
    }

    /* "Restored after Carol’s change", on an item this phone put right, until it is looked at. */
    func restoredLine(for item: Opened) -> String? {
        // Its folders are climbed only for an item that has a mark.
        guard restoredMarks.has(item.ref) else { return nil }
        var above: [String] = []
        var cursor = item.node.parentId
        while let id = cursor, above.count < 256 {
            above.append(id)
            cursor = known(id)?.node.parentId
        }
        return restoredMarks.words(for: item.ref, above: above, me: vault.api.session.userId) { who in
            // As this person's contacts have them, else as the family's member list does.
            let member = familyAreaGroups[item.node.workspaceId.lowercased()].flatMap { memberNames($0)[who] }
            return (pins[who]?.name ?? member).flatMap { shownName(name: $0) }
        }
    }

    /* A family folder this phone no longer has takes its marks with it. */
    func forgetRestored(in workspaces: Set<String>) { restoredMarks.remove(in: workspaces) }

    /* The row that says so was opened, or the Info that does closed: it has been read. Nothing for an item whose line isn't shown. */
    func sawRestored(_ item: Opened) { if restoredLine(for: item) != nil { restoredMarks.remove([item.ref]) } }

    /* The rows on screen, so a folder opened by its row is told from one reached another way (a link, a notification). */
    @ObservationIgnored var rowsOnScreen: Set<NodeRef> = []
    func sawRestored(folder id: String) { if !restoredMarks.isEmpty, let folder = known(id), rowsOnScreen.contains(folder.ref) { sawRestored(folder) } }

    /* What is said of access or keys: until its OK, or until the change of keys it waits for is made. */
    func say(_ sentence: any WholeSentence) {
        NoticeCenter.shared.show(sentence.localizedDescription, untilRead: true, trueUntil: sentence.trueUntil)
        guard let item = sentence.trueUntil?.item else { return }
        Task { [vault] in await keyChanges.check(item, vault) }
    }

    /* The Unverified mark an item carries, or nil: verified, or not known yet (still loading). */
    func provenance(of item: Opened) -> Provenance? {
        // A family folder's items are judged by the family's member list and this person's own checks (FamilySync).
        if isFamily(item) { return familyVerdict(of: item)?.provenance }
        return verdicts.provenance(of: item.node, under: trust)
    }

    /* An earlier version's mark, in the versions list and the viewer; a family folder's as its family judged it, nil while being judged. */
    func provenance(of version: VersionListView, in item: Opened) -> Provenance? {
        if isFamily(item) { return familyVersions.verdict(of: item.ref, node: item.node, version: version)?.provenance }
        return trust.provenance(of: version, in: item.node)
    }

    /*
     * Who added it, first seen and not verified (6.4, 6.12): no mark, "Added by" with "Not verified"
     * in Info and the viewer. A family folder's item takes it from the family's verdict (a family
     * taken on first use), by the name and address the family serves; anything else from whom this
     * person trusts.
     */
    func seenBy(of item: Opened) -> SeenWriter? {
        if isFamily(item) {
            guard let seen = familyVerdict(of: item)?.seen else { return nil }
            return SeenWriter(name: seen.name, id: seen.userId, email: seen.email, groupId: familyAreaGroups[item.node.workspaceId.lowercased()])
        }
        guard let seen = trust.seenBy(of: item.node) else { return nil }
        return SeenWriter(name: seen.name, id: seen.id, email: pins[seen.id.lowercased()]?.email, groupId: nil)
    }

    /* Saved from a link: no mark, and this line in Info and the viewer. */
    func savedCopy(of item: Opened) -> SavedCopy? {
        trust.savedCopy(of: item.node)
    }

    /* Who made a file that a tool made from one sent through a link, for Info. */
    func maker(of item: Opened) -> String? {
        guard item.sentBy?.made == true else { return nil }
        return isFamily(item) ? familyVerdict(of: item)?.maker : trust.maker(of: item.node)
    }

    /* A family's version nobody judged yet, or not beside this very row. */
    func isUnjudged(_ version: VersionListView, of item: Opened) -> Bool {
        isFamily(item) && familyVersions.verdict(of: item.ref, node: item.node, version: version) == nil
    }

    /*
     * What the versions list and the viewer say of who wrote `version`, or that it is being checked: from what was read last and the
     * newest row of the file seen (`VersionsOnScreen`). `unjudged`: whether one its family said nothing of yet is said to be checked.
     */
    func said(of version: VersionListView, in place: VersionsOnScreen, unjudged: Bool = true) -> (provenance: Provenance?, checking: Bool) {
        switch place.standing(of: version) {
        case .unchecked: return (.unchecked, false)
        case .checking: return (nil, true)
        case .counts:
            guard let item = place.shown?.item, let listed = place.listed(version) else { return (.unchecked, false) }
            let said = provenance(of: listed, in: item)
            return (said, said == nil && (familyVersions.isRechecking(item.ref, listed.id) || unjudged && isUnjudged(listed, of: item)))
        }
    }

    func savedCopy(of version: VersionListView, in item: Opened) -> SavedCopy? {
        trust.savedCopy(of: version, in: item.node, family: isFamily(item))
    }

    /* The nearest folder, from `folderId` up, that is shared: the one the access banner speaks for. */
    func sharedAncestor(from folderId: String) -> String? {
        var cursor: String? = folderId
        var steps = 0
        while let id = cursor, steps < 256 {
            if let entry = sharing[id], !entry.people.isEmpty || entry.openLinks > 0 { return id }
            cursor = known(id)?.node.parentId
            steps += 1
        }
        return nil
    }

    /* "Sam", "Sam and Priya", "Sam, Priya and Erik" (Android's `names`, so both apps say the same). */
    static func names(_ list: [String]) -> String {
        switch list.count {
        case 0: return ""
        case 1: return list[0]
        default: return list.dropLast().joined(separator: ", ") + " and " + list.last!
        }
    }

    nonisolated static func firstName(_ grantee: ShareView.Grantee) -> String {
        (grantee.name.isEmpty ? grantee.email : grantee.name).split(separator: " ").first.map(String.init) ?? grantee.email
    }

    /*
     * A row's "who can open", only where the item's own access differs from its folder's;
     * nil otherwise, and for items in someone else's drive. The words are Android's:
     * "Anyone with the link" (the one warm signal, which wins), "Sam can edit", "Sam, Priya and Erik".
     */
    func accessLine(for item: Opened) -> (text: String, link: String?)? {
        // A family folder's item: its own grants, from the family's grants (any member reads them), said as My files says them.
        if isFamily(item) {
            guard capabilities(of: item).whoCanOpen, let grants = familyGrants[item.node.workspaceId.lowercased()] else { return nil }
            return grants.line(for: item.id)
        }
        guard isOwn(item), let entry = sharing[item.id], !entry.people.isEmpty || entry.openLinks > 0 else { return nil }
        if entry.openLinks > 0 { return ("", "Anyone with the link") }
        if entry.people.count == 1, let one = entry.people.first {
            return ("\(Self.firstName(one)) can \(entry.roles[one.id] == "editor" ? "edit" : "view")", nil)
        }
        return (Self.names(entry.people.map(Self.firstName)), nil)
    }

    /* The banner over a folder: who can open it, and the folder Manage opens (the one that is shared); nil where this account may not share. */
    struct OpenTo {
        let text: String
        let link: Bool
        let manage: Opened?
    }

    /*
     * What the banner over a folder says. In My files, while this account shared it or a folder above it: "You, Sam and
     * anyone with the link can open everything in this folder." In a family's folder, while anyone outside the family can
     * open it, by the family's grants, the same for every member: "Everyone in Holm, Sam and …". Nil for none, and while
     * that isn't known.
     */
    func openTo(_ folderId: String) -> OpenTo? {
        func said(_ who: [String], link: Bool, manage: Opened?) -> OpenTo {
            OpenTo(text: "\(Self.names(who + (link ? ["anyone with the link"] : []))) can open everything in this folder.", link: link, manage: manage)
        }
        if isFamilyFolder(folderId) {
            guard let workspace = workspace(ofFolder: folderId), let grants = familyGrants[workspace.lowercased()] else { return nil }
            func row(_ id: String) -> Opened? { familyRow(id, in: workspace) }
            let groupId = familyAreaGroups[workspace.lowercased()]
            let top = groupId.flatMap { familyShown[$0]?.areas.first { $0.workspaceId.lowercased() == workspace.lowercased() }?.root?.id.lowercased() }
            guard let shared = grants.outside(of: folderId, isTop: { $0.lowercased() == top }, parent: { row($0)?.node.parentId }) else { return nil }
            let family = familyList?.first { $0.id == groupId }?.name ?? "your family"
            return said(["Everyone in \(family)"] + shared.firstNames, link: shared.link, manage: row(shared.nearest).flatMap { capabilities(of: $0).share ? $0 : nil })
        }
        // `sharing` has the family's items this account shared too: never said as one's own.
        guard known(folderId).map(isOwn) != false, let shared = sharedAncestor(from: folderId), let entry = sharedWith(shared) else { return nil }
        return said(["You"] + entry.people.map(Self.firstName), link: entry.link, manage: known(shared))
    }

    /* A family's row by its id, by its index first: the lists are looked through only for one that isn't in it yet. */
    private func familyRow(_ id: String, in workspace: String) -> Opened? {
        let ref = NodeRef(workspaceId: workspace, nodeId: id)
        return familyIndexed[id].flatMap { $0.ref == ref ? $0 : nil } ?? known(id, in: workspace)
    }

    /*
     * Everyone this account let open an item of its own, by its sharing and that of every folder above it: each person once,
     * the nearest first. Nil for nobody. `item`: its row, for one that isn't in a list here.
     */
    func sharedWith(_ id: String, item: Opened? = nil) -> (people: [ShareView.Grantee], link: Bool)? {
        var (people, link): ([ShareView.Grantee], Bool) = ([], false)
        var (cursor, steps): (String?, Int) = (id, 0)
        while let at = cursor, steps < 256 {
            if let entry = sharing[at] {
                for person in entry.people where !people.contains(where: { $0.id == person.id }) { people.append(person) }
                link = link || entry.openLinks > 0
            }
            cursor = (known(at) ?? (at == id ? item : nil))?.node.parentId
            steps += 1
        }
        return people.isEmpty && !link ? nil : (people, link)
    }

    /*
     * The folders above `item` that let somebody in, the nearest first, with whom and whether a link does: by this account's
     * own sharing, or in a family's folder by the family's grants, whoever made them.
     */
    func sharedFolders(above item: Opened) -> [(folder: Opened, people: [(id: String, name: String)], link: Bool)] {
        let workspace = item.node.workspaceId
        let grants = familyGrants[workspace.lowercased()]
        let family = isFamily(item)
        var found: [(folder: Opened, people: [(id: String, name: String)], link: Bool)] = []
        var (cursor, steps): (String?, Int) = (item.node.parentId, 0)
        while let id = cursor, steps < 256, let folder = family ? familyRow(id, in: workspace) : known(id) {
            let people: [(id: String, name: String)]
            let link: Bool
            if family {
                people = (grants?.shares ?? []).filter { $0.nodeId.lowercased() == id.lowercased() }.map { ($0.grantee.id, $0.grantee.name) }
                link = grants?.of(id).link ?? false
            } else {
                people = (sharing[id]?.people ?? []).map { ($0.id, $0.name.isEmpty ? $0.email : $0.name) }
                link = (sharing[id]?.openLinks ?? 0) > 0
            }
            if !people.isEmpty || link { found.append((folder, people, link)) }
            cursor = folder.node.parentId
            steps += 1
        }
        return found
    }

    /*
     * The banner in a folder someone shared with this account (or one inside it): who
     * shared it and what this account can do there, as Shared's rows say it.
     */
    func receivedSentence(for folderId: String) -> String? {
        guard !mounts.isEmpty, known(folderId).map(isOwn) != true else { return nil }
        var cursor: String? = folderId
        var steps = 0
        while let id = cursor, steps < 256 {
            if let mount = mounts.first(where: { $0.share.node.id == id || $0.root?.id == id }) {
                let granter = mount.share.granter.name.isEmpty ? mount.share.granter.email : mount.share.granter.name
                let what = mount.share.role == "editor" ? "edit" : "view"
                return "Shared by \(granter). You can \(what) what’s inside."
            }
            cursor = known(id)?.node.parentId
            steps += 1
        }
        return nil
    }

    /* "You, Sam and anyone with the link": everyone an item opens to, by its own sharing and that of the folders it is in, you first. */
    func whoCanOpenWithYou(_ item: Opened) -> String? {
        guard let entry = sharedWith(item.id, item: item) else { return nil }
        return Self.names(["You"] + entry.people.map(Self.firstName) + (entry.link ? ["anyone with the link"] : []))
    }

    private var refreshingKept: Set<String> = []

    /*
     * A kept file changed elsewhere is brought up to date on its own, so a
     * refresh or an upload never waits for a large file to come down again.
     */
    private func refreshKept(_ touched: Set<String>) {
        // A file kept with its folder comes down with the folder's sync, never here too: both at once fetched it twice.
        let folders = Set(Offline.keptFolders().map(\.id))
        // A family's follow their own folder's feed (followFamilyKept), not this drive's.
        let kept = Offline.entries().filter { entry in
            entry.groupId == nil && touched.contains(entry.id) && !refreshingKept.contains(entry.id) && !(entry.folderId.map(folders.contains) ?? false)
        }
        guard !kept.isEmpty else { return }
        let ids = Set(kept.map(\.id))
        refreshingKept.formUnion(ids)
        Task {
            // Only files whose copy is missing get a row: a rename or a tag moves nothing, and a file this
            // session cannot open yet (gone, or in a share not browsed) has nothing to fetch.
            var tickets: [String: UUID] = [:]
            for entry in kept where await vault.keptVersionMissing(entry.id) { tickets[entry.id] = begin(.keep, entry.name) }
            let rows = tickets
            let failed = await vault.refreshOffline(ids) { id, fraction in Task { @MainActor in if let ticket = rows[id] { self.progress(ticket, fraction) } } }
            // Offline, the banner already says why; a row per kept file would only repeat it.
            for entry in kept where entry.workspaceId != nil && entry.workspaceId != myWorkspace {
                let attempts = (shareFileWaits[entry.keptID]?.attempts ?? 0) + 1
                shareFileWaits[entry.keptID] = failed[entry.id] == nil ? nil : (attempts, Date().addingTimeInterval(Offline.keepRetryDelay(attempts: attempts)))
            }
            for (id, ticket) in rows {
                let failure = failed[id].map { TransferWords.keepReason($0) }
                if failure != nil && offline { dismiss(ticket) } else { finish(ticket, failed: failure != nil, message: failure) }
            }
            refreshingKept.subtract(ids)
            offlineVersion += 1
        }
    }

    /*
     * After a sync: each kept folder fetches what was added or replaced in it and drops what
     * left. This drive's feed says when its folders change; a share's folders don't appear in
     * it, so they are listed again only when asked (`includingShares`).
     */
    /* A family's kept folders follow their own feeds (followFamilyKept). */
    private func refreshKeptFolders(includingShares: Bool = false) {
        for folder in Offline.keptFolders() where folder.groupId == nil && !keepingFolders.contains(folder.keptID) {
            let own = myWorkspace == nil || folder.workspaceId == myWorkspace
            guard own || includingShares else { continue }
            Task { await fetchKeptFolder(folder) }
        }
    }

    func refresh(folder id: String, session: Session? = nil) async {
        // The session this listing began in: every step below, and every listing it asks for, belongs to it.
        guard let session = session ?? beginSession(), current(session) else { return }
        // A folder of a family the server says this account was removed from stays said as such until the family is
        // accepted again (refreshed then by `show`): listing it can only fail, and its error would hide the removal.
        // Asked again after every wait below too: a removal that lands while this listing is out wins over its answer.
        func removed() -> Bool {
            guard let groupId = familyGroup(ofFolder: id), familyStates[groupId] == .wiped else { return false }
            folders[id] = nil
            folderProblems[id] = .removed
            return true
        }
        if let groupId = familyGroup(ofFolder: id), familyStates[groupId] == .wiped {
            // Checked again (a pull to refresh): back if the family lists this account again, else still removed.
            await refreshFamilies(force: true, session: session)
            if !current(session) || removed() { return }
        }
        // Keys changing underneath: wait, then list with the new ones.
        if let rotation { await rotation.value }
        guard current(session) else { return }
        loading.insert(id)
        defer { if current(session) { loading.remove(id) } }
        // Numbered as it starts: a listing begun before the last one shown here shows nothing when it lands. The one from
        // this phone's copy goes first, so its number is the lower.
        let early = listingOrder.begin()
        let ticket = listingOrder.begin()
        // The folder's family as it stands now: a fork, refusal or removal that clears it while this listing is out wins.
        let mark = familyListings.mark(familyGroup(ofFolder: id))
        func cleared() -> Bool { !familyListings.admits(mark, states: familyStates) }
        do {
            // The own drive's folders from this phone's copy first, as soon as the folders above it and what it holds are
            // open (docs/fast-open-design.md, rules 1 and 2): then the server, and what it changed is drawn again below.
            let held = createdFolders.awaiting
            let drive = workspace(ofFolder: id)
            if !isFamilyFolder(id), drive == nil || drive?.lowercased() == myWorkspace?.lowercased(),
               let fast = try await inSession(session, { await $0.contentsFromDevice(of: id, holding: held) }), let fast, current(session),
               !removed(), !cleared(), listingOrder.admits(early, of: id) {
                show(fast, in: id)
                folderProblems[id] = nil
                for child in fast.items { names[child.id] = child.name }
            }
            await sync(session: session)
            guard current(session) else { return }
            // Kept to its session: a listing the last session asked for is never asked of, or answered into, a new one.
            let within = workspace(ofFolder: id)
            let holding = createdFolders.awaiting
            guard let listed = try await inSession(session, { try await $0.contents(of: id, in: within, holding: holding) }) else { return }
            if removed() || cleared() || !shows(id, of: within) || !listingOrder.admits(ticket, of: id) { return }
            let children = listed.items
            show(listed, in: id)
            folderProblems[id] = nil
            noteFamilyFolders(id, children: children)
            // With the rows, before anything below waits: a clear that lands meanwhile is never undone by a late name.
            for child in children { names[child.id] = child.name }
            // A received share's item missing from its folder listed afresh closes Info (there is no feed for
            // their drive); the vault keeps its row, so nothing a close decides changes what it holds.
            if var follow = infoBeside, isReceived(follow.item) {
                // Read only: the vault's row as it is now, so a move made here (adopted there before this
                // refresh of the folder it left) is followed, and only its current folder's listing counts.
                let ref = follow.item.ref
                guard let standing = try? await inSession(session, { await $0.standing(of: ref) }), current(session) else { return }
                if case .live(let row) = standing { follow.adopt(row) }
                if infoBeside?.item.ref == follow.item.ref {
                    if follow.missing(from: id, children: children) { infoBeside = nil } else if infoBeside != follow { infoBeside = follow }
                }
            }
            await judgeFamilyItems(children, session: session)
        } catch {
            // Left before it answered (a tab switched, the folder closed): nothing failed, so nothing changes.
            if ErrorWords.isCancellation(error) || staleRefusal(error) { return }
            if !current(session) || removed() || cleared() || !listingOrder.admits(ticket, of: id) { return }
            // A family folder's refusal is said in the families' words, never the generic failure.
            if isFamilyFolder(id) {
                if isSessionEnd(error) {
                    report(error)
                } else if refusedFolders.closes(id, after: error) {
                    // Its rows go, and nothing else of the family. A no answer after that leaves the words that are there.
                    if !FamilySync.transient(error) || folderProblems[id] == nil { folderProblems[id] = .family(FamilyWords.error(error)) }
                    folders[id] = nil
                } else {
                    // No answer: the rows on screen stay. With none, as its feed last had it (a kept folder opens so), each file
                    // not on this phone dimmed.
                    let held = familyIndexed.values.filter { $0.node.parentId?.lowercased() == id.lowercased() }
                    if folders[id] == nil, !held.isEmpty {
                        // Accepted above (listingOrder), as every listing shown: a new folder's row seen already stays.
                        folders[id] = pendingFolders.listing(held.sorted(by: Opened.byName), in: id)
                        dropStalePending()
                        reconcileIncoming(held.map(\.id), in: id)
                    }
                    if folders[id] == nil { folderProblems[id] = FamilySync.unanswered(error) ? .notOnPhone : .family(FamilyWords.error(error)) }
                }
                return
            }
            // The drive refused: the pull that answers next lists the folder, where it still lives (`owedListings`). One in
            // someone else's drive is not what was refused. An ordinary not-found while the drive is refused already says no
            // more of the folder than that: the same pull says where it lives.
            var waiting = false
            if case DriveAPIError.notFound = error { waiting = waitsForDrive(id) }
            if refusedDrive(error) || waiting {
                if waitsForDrive(id) { owedListings.interrupted(id, shown: folders[id] != nil) } else if folders[id] == nil { folderProblems[id] = .failed }
                return
            }
            // A folder already on screen keeps its rows; one with nothing to show says why instead. A first listing the
            // session's going out stopped is owed: the next pull that answers lists it, so a screen on it (the Move picker,
            // whose task runs again only when its folder changes) never waits on a spinner for good.
            if isSessionEnd(error) {
                owedListings.interrupted(id, shown: folders[id] != nil)
            } else if folders[id] == nil {
                if case DriveAPIError.transport = error { folderProblems[id] = .notOnPhone } else { folderProblems[id] = .failed }
            }
            if folders[id] == nil, folderProblems[id] == .failed { return }
            report(error)
        }
    }

    /*
     * The tag list of `workspace` (nil: My files): a family folder's is its own, sealed under its key and shared
     * with the family. Read again for the place a screen shows; a family folder's list goes with its family.
     */
    /* True once the server gave the list and it is the one shown (a sheet that edits it waits for that); this phone's copy isn't. */
    @discardableResult
    func refreshTags(in workspace: String? = nil) async -> Bool {
        guard let session = beginSession() else { return false }
        let mark = tagMark(workspace)
        // My files' as this phone kept them, while the server is asked; a change waits for its answer (`tagsRead`).
        let ticket = listingOrder.begin()
        if workspace == nil, !tagLists.holds(nil), let kept = try? await inSession(session, { await $0.tagsFromDevice() }), let kept, current(session), !unloaded,
           listingOrder.admits(ticket, of: Self.keptTags) {
            tagLists.showKept(kept)
        }
        do {
            guard let read = try await inSession(session, { try await $0.tags(in: workspace) }) else { return false }
            return publishTags(read, in: workspace, session: session, mark: mark)
        } catch {
            // A family folder's list too: its read opens this account's own workspace first.
            if current(session), !refusedDrive(error) { report(error) }
            return false
        }
    }

    /*
     * A change to the tag list of `workspace` (nil: My files), saved a version up and reflected here. A family
     * folder's goes through the family's write gate in the vault: refused before anything is sent where this
     * phone may not write.
     */
    func editTags(in workspace: String? = nil, _ change: @escaping @Sendable (inout TagRegistry) throws -> Void) async {
        guard let session = beginSession() else { return }
        let mark = tagMark(workspace)
        do {
            guard let saved = try await inSession(session, { try await $0.saveTags(in: workspace, change) }) else { return }
            _ = publishTags(saved, in: workspace, session: session, mark: mark)
        } catch {
            if current(session) { report(error) }
        }
    }

    /* Rename, colour, remove or tick a tag that is listed: never from this phone's copy, whose names and numbers may be old. */
    func changeTag(in workspace: String?, _ change: @escaping @Sendable (inout TagRegistry) throws -> Void) async {
        if tagsRead(in: workspace) { await editTags(in: workspace, change) }
    }

    /* Removes a tag the question said is on `count` items. On more by now, nothing is removed: said, and the list read again. */
    func removeTag(_ id: String, count: Int, in workspace: String?) async {
        await changeTag(in: workspace) { try $0.remove(id, count: count) }
        if registry(in: workspace).standing(id) != nil { await refreshTags(in: workspace) }
    }

    /* The family a list's folder is in, as it stands when a read or save of it starts (nil for My files). */
    private func tagMark(_ workspace: String?) -> FamilyListings.Mark {
        familyListings.mark(workspace.flatMap { familyAreaGroups[$0.lowercased()] })
    }

    /*
     * A list read or saved, shown only in the session it began in and, for a family folder's, only while its family
     * stands as it did then: a clear (a removal, a fork, a refusal) that landed meanwhile keeps the list out, as a
     * folder listing that was out is kept out (refresh(folder:)). familyAreaGroups only grows, so it can't say this alone.
     */
    private func publishTags(_ list: TagList, in workspace: String?, session: Session, mark: FamilyListings.Mark) -> Bool {
        guard current(session) else { return false }
        if let workspace {
            guard familyAreaGroups[workspace.lowercased()] != nil, familyListings.admits(mark, states: familyStates) else { return false }
        }
        // This phone's copy, for want of an answer, is shown and nothing more: not over a drive refused meanwhile either.
        if list.fromServer || !unloaded { tagLists.show(list, in: workspace) }
        return list.fromServer
    }

    /* The family workspace whose list an item's tags are in; nil for My files (and a share's item, which has none here). */
    func tagWorkspace(of item: Opened) -> String? { isFamily(item) ? item.node.workspaceId.lowercased() : nil }

    /* The family workspace whose list a folder's items are tagged in; nil for My files. */
    func tagWorkspace(ofFolder id: String) -> String? {
        guard isFamilyFolder(id) else { return nil }
        return workspace(ofFolder: id)?.lowercased()
    }

    /* The list an item's tags are read from: its family folder's, or My files'. */
    func tagRegistry(of item: Opened) -> TagRegistry { registry(in: tagWorkspace(of: item)) }

    /* The list a folder's items are tagged in. */
    func tagRegistry(ofFolder id: String) -> TagRegistry { registry(in: tagWorkspace(ofFolder: id)) }

    func registry(in workspace: String?) -> TagRegistry {
        tagLists[workspace]
    }

    /* Whether that list was read: one that wasn't has no tags to show, which doesn't make it empty. */
    func tagsRead(in workspace: String?) -> Bool { tagLists.holds(workspace) }

    /*
     * Where tags live, for the tag views: My files, then every family folder this phone can open (its keys checked and
     * its top folder open), each as "<family> › <folder>", and whether this phone may change that list now.
     */
    struct TagPlace: Identifiable, Hashable {
        /* nil: My files. */
        let workspace: String?
        let title: String
        let writable: Bool
        var id: String { workspace ?? "mine" }
    }

    var tagPlaces: [TagPlace] {
        var places = [TagPlace(workspace: nil, title: "My files", writable: true)]
        var family: [TagPlace] = []
        for (groupId, view) in familyShown {
            let name = familyList?.first { $0.id == groupId }?.name ?? familyNames[groupId] ?? "Family"
            for area in view.areas where area.openable {
                family.append(TagPlace(workspace: area.workspaceId.lowercased(), title: "\(name) \u{203A} \(area.name ?? "Family folder")",
                                       writable: familyWritable(workspace: area.workspaceId)))
            }
        }
        places += family.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        return places
    }

    /*
     * The items a tag in `workspace`'s list names (nil: My files), as far as this session can name them; nil when the
     * session ended, or the folder's family was cleared, while they were looked for (nothing of it is shown then).
     */
    func items(tagged tagId: String, in workspace: String? = nil) async -> [Opened]? {
        guard let session = beginSession() else { return nil }
        let mark = tagMark(workspace)
        let found = await lookUpTagged(tagId, in: workspace)
        guard current(session) else { return nil }
        if let workspace {
            guard tagPlaces.contains(where: { $0.workspace == workspace.lowercased() }), familyListings.admits(mark, states: familyStates) else { return nil }
        }
        return found
    }

    private func lookUpTagged(_ tagId: String, in workspace: String?) async -> [Opened] {
        let ids = registry(in: workspace).nodes(with: tagId)
        guard let workspace = workspace?.lowercased() else {
            var result: [Opened] = []
            for id in ids {
                // My files' list names My files' items only: a family row with the same id is never one of them.
                if let known = everything.first(where: { $0.id == id && !isFamily($0) }) { result.append(known) }
                else if let opened = try? await vault.resolve(id), !isFamily(opened) { result.append(opened) }
            }
            return result.sorted(by: Opened.byName)
        }
        // A family folder's list names that folder's items: looked for in it alone, from its top folder down.
        guard let root = familyShown.values.lazy.flatMap(\.areas).first(where: { $0.workspaceId.lowercased() == workspace })?.root?.id else { return [] }
        return await vault.familyItems(ids, in: workspace, rootId: root).sorted(by: Opened.byName)
    }

    /* Recent from this phone's copy, as soon as its rows are open, with nothing asked of the server (`refreshRecents` asks). */
    func showRecentsFromDevice() async {
        guard let session = beginSession(), recents.isEmpty else { return }
        guard let found = try? await inSession(session, { await $0.recentsFromDevice() }), let found, current(session), recents.isEmpty else { return }
        latest = found.latest
        recents = found.rows
        recentsRead = true
    }

    /* Whether a folder with nothing to show is this account's own while the server refuses its drive: it says so, as Home does. */
    func waitsForDrive(_ folder: String) -> Bool {
        guard unloaded, !isFamilyFolder(folder), folderProblems[folder] != .removed else { return false }
        let drive = workspace(ofFolder: folder)?.lowercased()
        return drive == nil || drive == myWorkspace?.lowercased()
    }

    /*
     * Try again, after the drive didn't load: the top folder, Recent and tags, and the Trash. The folders that waited for it are
     * listed by the pull this makes (`owedListings`), never here: one that failed for a reason of its own (trashed, deleted)
     * keeps saying so.
     */
    func loadAgain() async {
        // One at a time for a session: the one before it, still waiting for its answers, holds nobody back.
        guard let session = beginSession(), loadingAgain != session else { return }
        loadingAgain = session
        defer { if loadingAgain == session { loadingAgain = nil } }
        _ = await loadRoot()
        await refreshRecents()
        await refreshTags()
        if trashes[.mine]?.loaded != true { await refreshTrash() }
        await takeShared()
    }

    /* The server answered for the drive after it refused it, whoever asked: every screen that said so is read again by itself. */
    private func servedAgain() {
        guard unloaded else { return }
        unloaded = false
        Task { await loadAgain() }
    }

    func refreshRecents(session: Session? = nil) async {
        guard let session = session ?? beginSession() else { return }
        do {
            await sync(session: session)
            try await loadRecents(session)
        } catch {
            if current(session), recents.isEmpty, !ErrorWords.isCancellation(error) { recentsRead = false }
            if !current(session) || !refusedDrive(error) { report(error) }
        }
    }

    /* Recent in `session` (the session now when nil, `inSession`): an answer for a session that ended is dropped. */
    func loadRecents(_ session: Session?) async throws {
        guard let loaded = try await inSession(session, { try await $0.recents() }) else { return }
        if let session, !current(session) { return }
        latest = loaded.latest
        recents = loaded.rows
        recentsRead = true
        servedAgain()
    }

    /*
     * A Trash read again: My files' from the catalogue, the family's from each of its folders that opened here, every one
     * asked. It shows only in the session it was asked in and while the family stands as it did then (a clear meanwhile
     * keeps it out), and never over a later read.
     */
    func refreshTrash(_ place: TrashPlace = .mine) async { _ = await readTrash(place) }

    /* Whether the server's list came and shows: a read that failed leaves the list there was. */
    private func readTrash(_ place: TrashPlace) async -> Bool {
        guard let session = beginSession() else { return false }
        let mark = familyListings.mark(place.groupId)
        let ticket = listingOrder.begin()
        func stands() -> Bool { current(session) && familyListings.admits(mark, states: familyStates) && listingOrder.admits(ticket, of: "trash:\(place)") }
        // Beside the read, never before it: a large drive's copy may open after the server has answered.
        if place == .mine, trashes[.mine]?.loaded != true { Task { await showTrashFromDevice(session) } }
        do {
            let list: TrashList
            if let groupId = place.groupId {
                guard let view = familyShown[groupId] else {
                    // Not accepted on this phone now (a fork, keys not checked): said, never shown as an empty Trash.
                    if let state = familyStates[groupId], current(session) { trashes[place, default: TrashState()].problem = familyProblem(state) }
                    return false
                }
                var lists = [TrashList(unopened: view.areas.contains { !$0.openable })]
                for area in view.areas where area.openable {
                    let workspace = area.workspaceId
                    guard let read = try await inSession(session, { try await $0.trashList(inFamily: workspace) }) else { return false }
                    lists.append(read)
                }
                list = .joined(lists)
            } else {
                guard let read = try await inSession(session, { try await $0.trashList() }) else { return false }
                list = read
            }
            guard stands() else { return false }
            trashes[place, default: TrashState()].read.show(list)
            trashes[place, default: TrashState()].problem = nil
            // Beside the list, which doesn't wait for it.
            Task { await readTrashWaits(place, list.rows, session) }
            return true
        } catch {
            guard stands(), !ErrorWords.isCancellation(error), !staleRefusal(error) else { return false }
            if place == .mine, refusedDrive(error) { return false }
            // Rows already shown stay, and the failure is said as any is; with nothing to show, the place says why.
            if trashes[place]?.loaded != true, !isSessionEnd(error) { trashes[place, default: TrashState()].problem = FamilyWords.error(error) } else { report(error) }
        }
        return false
    }

    /* My files' Trash from this phone's copy until the server's is read: rows to look at, so nothing is done to them (`TrashRead`). */
    private func showTrashFromDevice(_ session: Session) async {
        let ticket = listingOrder.begin()
        guard let held = try? await inSession(session, { await $0.trashFromDevice() }), let held, current(session), !unloaded,
              listingOrder.admits(ticket, of: Self.keptTrash) else { return }
        trashes[.mine, default: TrashState()].read.showKept(held)
    }

    /* What of this phone's copies `listingOrder` numbers, beside the server's own lists. */
    private static let keptTags = "kept:tags", keptTrash = "kept:trash"

    /*
     * The lists shown from this phone's copy alone, let go of with it (the drive refused, the session out, a server too old),
     * and none asked for before now shows after it.
     */
    private func dropUnconfirmed() {
        tagLists.dropKept()
        trashes[.mine]?.read.dropKept()
        for kept in [Self.keptTags, Self.keptTrash] { listingOrder.close(kept) }
    }

    private func familyProblem(_ state: FamilyState) -> String {
        if case .failed(let words, _) = state { return words }
        return FamilyWords.openAgain
    }

    /* The family whose folders' Trash is beside My files': the one this person is in (the web's activeFamily). */
    var trashFamily: GroupSummary? { familyList?.first { $0.kind == "family" && $0.state == "active" } }

    /* Why a row can't be restored or deleted here (FolderCapabilities.restore, docs/folder-capabilities.md); nil when it can. */
    func trashRefused(_ row: TrashRow) -> TrashRefused? {
        // What My files' Trash lists is this account's own, whatever of its drive has loaded.
        guard isFamily(row.item) else { return FolderCapabilities(.mine).restore ? nil : .readOnly }
        if capabilities(of: row.item).restore { return nil }
        let workspace = row.item.node.workspaceId.lowercased()
        let area = familyAreaGroups[workspace].flatMap { familyShown[$0] }?.areas.first { $0.workspaceId.lowercased() == workspace }
        return area?.write == .keysChanged ? .keysChanged : .readOnly
    }

    /* The top of the place a row is in, where it goes while its own folder is in the Trash: Files, or its family folder. */
    func trashTop(_ row: TrashRow) -> (id: String?, name: String) {
        guard isFamily(row.item) else { return (nil, "Files") }
        let workspace = row.item.node.workspaceId.lowercased()
        let shown = familyAreaGroups[workspace].flatMap { familyShown[$0] }?.areas.first { $0.workspaceId.lowercased() == workspace }
        return (familyWritableArea(workspace: workspace)?.root?.id, shown?.name ?? row.above.last?.name ?? "Family folder")
    }

    /* "Work", or the top's own name ("Files", "Family"); nil when the folder is not known here. */
    func wasIn(_ row: TrashRow) -> String? {
        let atTop = isFamily(row.item) ? row.above.count == 1 : row.item.node.parentId == rootId
        return atTop ? trashTop(row).name : row.above.first?.name
    }

    /* "Was in Work · Trashed today": where it was and when it went, so Restore isn't a guess (Android's words). Under it, what keeps it there longer. */
    func trashLine(_ row: TrashRow) -> String {
        let trashed = parseDate(row.item.node.trashedAt).map { date -> String in
            let calendar = Calendar.current
            if calendar.isDateInToday(date) { return "today" }
            if calendar.isDateInYesterday(date) { return "yesterday" }
            return changedLabel(date) ?? ""
        }
        let line = [wasIn(row).map { "Was in \($0)" }, trashed.map { "Trashed \($0)" }].compactMap { $0 }.joined(separator: " · ")
        let waits = trashes[isFamily(row.item) ? trashFamily.map { .family($0.id) } ?? .mine : .mine]?.waits
        return [line, waits.flatMap { AddLinkWords.stays($0.files(in: row)) }].compactMap(\.self).joined(separator: "\n")
    }

    /* Every item this session has opened, for search across folders. */
    var everything: [Opened] {
        var seen: Set<String> = []
        return (folders.values.flatMap { $0 } + latest).filter { seen.insert($0.id).inserted }
    }

    /*
     * The whole drive and every family folder once the catalogue is built, with the rows on screen it doesn't know yet (never a
     * share's: its files aren't searched); until then, what this phone has listed.
     */
    var searchPool: [Opened] {
        guard catalogueReady else { return createdFolders.joined(to: everything) }
        let own = myWorkspace?.lowercased()
        return createdFolders.joined(to: Array(catalogue.values) + Array(familyIndexed.values),
                                     listed: folders.values.joined().filter { $0.node.workspaceId.lowercased() == own || isFamily($0) },
                                     knows: { catalogue[$0.id]?.ref == $0.ref || familyIndexed[$0.id]?.ref == $0.ref })
    }

    /* What a view showing an item asks for its picture by: again with a new version, a new session, and once some were let go of, maybe this one. */
    func thumbnailAsk(_ item: Opened) -> String { "\(item.node.currentVersion?.id ?? "")-\(sessionKey.hashValue)-\(thumbnailsGone)" }

    func thumbnail(for item: Opened) {
        let version = item.node.currentVersion?.id
        // By session too: one the last session left in flight never holds back its replacement.
        let task = "\(item.pageKey)@\(version ?? "")@\(sessionKey.hashValue)"
        guard item.hasThumbnail else { return }
        let due = thumbnailData(for: item) == nil && !thumbnailTasks.contains(task)
        let session = due ? beginSession() : nil
        // Counted only when it is held or on its way: nothing else is ever let go of.
        guard !due || session != nil else { return }
        thumbnailsAsked.ask(item.ref)
        guard let session else { return }
        thumbnailTasks.insert(task)
        // A family item's picture is kept to the family as it stands now: one decrypted before a clear never lands after.
        let gate = copyGate(item)
        let mark = familyListings.mark(isFamily(item) ? familyAreaGroups[item.node.workspaceId.lowercased()] : nil)
        Task {
            var picture: Thumbnail?
            defer {
                let landed = thumbnailsAsked.land(item.ref)
                dropThumbnails(landed.gone)
                if let picture, landed.wanted { thumbnails[item.ref] = picture }
                thumbnailTasks.remove(task)
            }
            // The row this list holds, never looked up again: one a batch just forgot would list its folder once more.
            guard let decrypted = try? await inSession(session, { try await $0.thumbnail(of: item) }), let data = decrypted else { return }
            // Kept only for the version the vault holds now (it replaces an earlier version's): a row read before a
            // replacement never puts the old picture back over the new one's.
            let held = (try? await inSession(session, { await $0.item(item.ref) })) ?? nil
            // Checked again right before it lands, after every wait above: a family cleared, or a session ended, while the
            // vault answered keeps its picture out.
            guard current(session), (try? gate.check()) != nil, familyListings.admits(mark, states: familyStates),
                  (held?.node.currentVersion?.id ?? version) == version else { return }
            picture = Thumbnail(version: version, data: data)
        }
    }

    private func dropThumbnails(_ gone: Set<NodeRef>) {
        guard !gone.isEmpty else { return }
        thumbnails = thumbnails.filter { !gone.contains($0.key) }
        thumbnailsGone += 1
    }

    private func listenToMemory() {
        guard memoryListener == nil else { return }
        memoryListener = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.dropThumbnails(self.thumbnailsAsked.allBut(100))
            }
        }
    }

    // MARK: Writes

    /* With `failed`, a transfer's reason goes to its row in the panel instead of the alert. */
    private func perform(_ words: String = ErrorWords.generic, in folder: String?, failed: ((String) -> Void)? = nil, _ work: () async throws -> Void) async -> Bool {
        busy = true
        defer { busy = false }
        do {
            try await work()
            if let folder { await refresh(folder: folder) }
            signalFiles(folder: folder)
            return true
        } catch {
            if ErrorWords.isCancellation(error) || staleRefusal(error) { return false }
            // Copied but for what doesn't open here: the folder shows what came, and the row says what didn't.
            if error is ItemsLeftOut, let folder {
                await refresh(folder: folder)
                signalFiles(folder: folder)
            }
            if let failed, !isSessionEnd(error) {
                if case DriveAPIError.transport = error { offline = true }
                if case DriveAPIError.server(402, _) = error, let folder, await isSomeoneElses(folder) { failed(TransferWords.sharedFull) } else { failed(reason(error)) }
            } else {
                report(error, otherwise: words)
            }
            return false
        }
    }

    private func isSessionEnd(_ error: Error) -> Bool { endsThisSession(error) }

    /*
     * Whether a failure ends the session in use: a 401 says which session it was sent under, and
     * one for a session that ended before this one began (the same account signed in again while
     * the request was out) ends nothing here. Every "signed out" goes through this.
     */
    /* What a file that didn't come down says of the network and the session. */
    func heard(_ error: Error) {
        if case DriveAPIError.transport = error { offline = true }
        if endsThisSession(error) { self.error = Self.sessionEnded }
    }

    func endsThisSession(_ error: Error) -> Bool { endsSession(error, current: vault.api.session) }

    /* A refusal of a session that is no longer in use: it is dropped, said nowhere. */
    func staleRefusal(_ error: Error) -> Bool { endsSession(error) && !endsThisSession(error) }

    /*
     * The new folder, or nil when it could not be made (the failure is reported). Its row is drawn at once, inert, while
     * the creation is at the server; the answer files the real row in its place, and a failure takes it away. Returns on
     * the answer: the folder's listing again (and its sync) goes on behind.
     */
    /* `drive`: the one `folder` is in, as noted before (a folder import); else what is drawn says. */
    @discardableResult
    func createFolder(named name: String, in folder: String, of drive: String? = nil) async -> Opened? {
        // The session and the family as they stand now: an answer that lands after either moved on is never shown.
        guard let session = beginSession() else { return nil }
        let mark = familyListings.mark(familyGroup(ofFolder: folder))
        var shown = false
        do {
            let made = try await pendingFolders.create(named: name, in: folder, workspace: drive ?? workspace(ofFolder: folder), filed: { made in
                guard current(session), familyListings.admits(mark, states: familyStates) else { return }
                shown = true
                // Known at once, with its family, before anything else asks: a folder import uploads into it next,
                // whether or not its parent is listed.
                // The vault filed it: the list takes it now (or holds it over a first listing still out), as the next
                // listing will. A listing begun before this answer can't take it away (ConfirmedFolders.file).
                let rows = shows(folder, of: drive) ? createdFolders.file(made, in: folder, listed: folders[folder], order: &listingOrder) : nil
                noteFamilyFolders(folder, children: [made])
                names[made.id] = made.name
                if let rows { folders[folder] = rows }
            }) { minted in
                // Dropped (nil) when the session ended or changed meanwhile: said nowhere. Its id, minted before it is sent,
                // lets a listing that holds it before the answer comes take the pending row's place (PendingFolders.listed).
                guard let made = try await inSession(session, { try await $0.createFolder(in: folder, of: drive, name: name, onMinted: minted) }) else {
                    throw CancellationError()
                }
                return made
            }
            guard shown else { return nil }
            signalFiles(folder: folder)
            if shows(folder, of: drive) { Task { await refresh(folder: folder, session: session) } }
            return made
        } catch {
            if ErrorWords.isCancellation(error) || staleRefusal(error) { return nil }
            report(error, otherwise: "Couldn’t create the folder. Try again.")
            return nil
        }
    }

    /* What a folder shows before the server has it: new folders on their way, then files on their way into it. */
    func pendingRows(in folder: String) -> [PendingRow] {
        pendingFolders.rows(in: folder) + incomingFiles.rows(in: folder, queue: queuedUploads())
    }

    /* Folders made here, confirmed, while their parent's first listing is still under way: real rows, drawn over its skeleton. */
    func confirmedRows(in folder: String) -> [Opened] { folders[folder] == nil ? createdFolders.rows(in: folder) : [] }

    /* The queue's uploads, every one of them (restored at a launch, handed over by Save to HushOS, picked here), with whose each is. */
    func queuedUploads() -> [QueuedUpload] {
        BackgroundTransfers.shared.records.compactMap { $0.kind == .upload ? $0.queued : nil }
    }

    /* A listing of `folder` on screen (the server's, this phone's copy or an offline family's): files it holds have their rows. */
    private func reconcileIncoming(_ nodeIds: [String], in folder: String) {
        incomingFiles.listed(nodeIds, in: folder, queue: queuedUploads())
    }

    /*
     * Landed files that wait for their folder to list them: where the vault says each node stands now, asked for all of them in
     * one turn. Moved elsewhere, trashed or gone retires it; not held here says nothing. One pass at a time: one asked for
     * meanwhile runs once after it.
     */
    func settleIncoming() async {
        guard !settlingIncoming else { settleAgain = true; return }
        settlingIncoming = true
        defer { settlingIncoming = false }
        repeat {
            settleAgain = false
            let awaiting = incomingFiles.awaiting(queuedUploads())
            guard !awaiting.isEmpty else { return }
            let standings = await vault.standings(of: awaiting.map(\.node))
            for (id, folder, node) in awaiting {
                if let standing = standings[node] { incomingFiles.settle(id, node: node, drawnIn: folder, standing: standing) }
            }
        } while settleAgain
    }

    /* Real rows drawn for new folders before their answer: where the vault says each stands now. Moved, trashed or gone, it goes. */
    private func settlePendingFolders() async {
        // Folders made here and drawn over their parent's skeleton go too, once they left it.
        if !createdFolders.isEmpty {
            for (ref, standing) in await vault.standings(of: createdFolders.awaiting) { createdFolders.settle(ref, standing: standing) }
        }
        let drawn = pendingFolders.awaiting()
        guard !drawn.isEmpty else { return }
        let standings = await vault.standings(of: drawn.map(\.ref))
        for (ref, standing) in standings { pendingFolders.settle(ref, standing: standing) }
        dropStalePending()
    }

    func rename(_ item: Opened, to name: String) async {
        let top = isShareTop(item)
        // The top of a share received sits in its owner's folder, which this account can't list: Shared shows it instead.
        let ok = await perform("Couldn’t rename it. Try again.", in: top ? nil : item.node.parentId) { _ = try await vault.rename(item.ref, to: name) }
        if ok && top { await refreshMounts() }
    }

    /* Whether `item` is the top of a share received (Shared with me's row), by workspace and id. */
    func isShareTop(_ item: Opened) -> Bool {
        mounts.shares(item)
    }

    /*
     * One signed write per folder not already that colour (nil takes it back to the plain folder colour), each
     * refreshed as it lands, so a failure partway leaves the ones before it shown as saved.
     */
    func recolour(_ items: [Opened], to colour: String?) async {
        for item in items where folderColour(attributes: item.metadata.attributes) != colour {
            let top = isShareTop(item)
            guard await perform("Couldn’t change the colour. Try again.", in: top ? nil : item.node.parentId, { _ = try await vault.recolour(item.ref, to: colour) }) else { return }
            if top { await refreshMounts() }
        }
    }

    func move(_ item: Opened, to folder: String) async {
        // Where it is now: an Undo hands back the item as it was before the move, whose parent is the destination.
        let from = await vault.item(item.id)?.node.parentId ?? item.node.parentId
        let ok = await perform("Couldn’t move it. Try again.", in: from) { _ = try await vault.move(item.id, to: folder) }
        if ok {
            createdFolders.left([item.id])
            pendingFolders.left([item.id])
        }
        if ok { await refresh(folder: folder); signalFiles(folder: folder); await caughtUp() }
    }

    /*
     * After a move or copy the server accepted: the vault filed it at once, so Home's Recent,
     * search and locations follow now rather than at the next sync. A write that failed changed
     * nothing here, so there is nothing to roll back.
     */
    private func caughtUp() async {
        await reloadCatalogue()
        try? await loadRecents(nil)
        catalogueVersion += 1
    }

    func copy(_ items: [Opened]) { clipboard = (items, false) }
    func cut(_ items: [Opened]) { clipboard = (items, true) }

    /* Cut items move; copied ones are duplicated, folder trees node by node. */
    func paste(into folder: String) async {
        guard let clip = clipboard, canPaste(into: folder) else { return }
        clipboard = nil
        let cut = clip.cut
        // What is already here stays as it is; only the rest comes over.
        let items = clip.items.filter { $0.node.parentId != folder }
        // Named together, by what is there before the first lands: a photo and its video keep one name.
        let naming = cut ? nil : Task { try await vault.copyNames(items.map(\.name), in: folder) }
        for (index, item) in items.enumerated() {
            let across = (try? await vault.movesAcross(item.id, to: folder)) ?? false
            // A cut into or out of someone's share is refused before anything is read: Copy is the route there.
            if cut, across, !((try? await vault.mayMove(item.id, to: folder)) ?? true) {
                notify(Vault.shareMoveRefused)
                continue
            }
            if !cut, copyCrosses(item, into: folder) {
                // Copy stays within its place (the vault refuses it too); Move is the way between them.
                notify(FolderCapabilities.copyCrossRefused)
                continue
            }
            if cut && !across {
                await move(item, to: folder)
            } else {
                let ticket = begin(.copy, item.name)
                var why: String?
                if !across {
                    let ok = await perform(in: folder, failed: { why = $0 }) { _ = try await vault.copy(item.id, to: folder, name: naming?.value[index]) }
                    finish(ticket, failed: !ok, message: why)
                } else if cut {
                    // Between one's own files and a family folder: uploaded under the destination's keys, the server deleting the
                    // original as it lands (`Vault.relocate`). Into or out of someone's share the server moves nothing across drives.
                    let ok = await perform(in: folder, failed: { why = $0 }) { _ = try await vault.relocate(item.id, to: folder) { fraction in Task { @MainActor in self.progress(ticket, fraction) } } }
                    finish(ticket, failed: !ok, message: why)
                    if ok {
                        recents.removeAll { $0.id == item.id }
                        latest.removeAll { $0.id == item.id }
                        dropKeptCopy(movedAway: item)
                    }
                    // Refreshed even after a failure: a folder that stopped partway left some of its files at the destination.
                    if let from = item.node.parentId {
                        await refresh(folder: from)
                        signalFiles(folder: from)
                    }
                } else {
                    // Signed by what the original verified as: someone's share is vouched for only from a checked contact, a family
                    // folder's file only as its member list judges it.
                    let ok = await perform(in: folder, failed: { why = $0 }) { _ = try await vault.copyAcross(item.id, to: folder, name: naming?.value[index]) { fraction in Task { @MainActor in self.progress(ticket, fraction) } } }
                    finish(ticket, failed: !ok, message: why)
                }
            }
        }
        if !items.isEmpty { await caughtUp() }
    }

    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    /* A transfer keeps running for a while after the app leaves the screen; iOS grants the time when asked. */
    private func holdBackground() {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "transfer") { [weak self] in self?.releaseBackground() }
    }

    /* `work` with background time of its own, which no other transfer's end takes away. */
    func inBackground<T>(_ work: () async -> T) async -> T {
        var time = UIBackgroundTaskIdentifier.invalid
        func end() {
            if time != .invalid { UIApplication.shared.endBackgroundTask(time) }
            time = .invalid
        }
        time = UIApplication.shared.beginBackgroundTask(withName: "names") { end() }
        defer { end() }
        return await work()
    }

    private func releaseBackground() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    /* Files being kept downloaded from a share, fetched in the foreground; the queue tracks its own. */
    private var keeping: Set<Offline.KeptID> = []
    /* Folders whose files are coming down right now. */
    private var keepingFolders: Set<Offline.KeptID> = []

    /* An item as what is kept names it: by its family, workspace and id (Offline.KeptID). */
    func keptID(_ item: Opened) -> Offline.KeptID { Offline.KeptID(item, family: familyPlace(of: item)?.groupId) }

    func isKept(_ item: Opened) -> Bool { Offline.isKept(keptID(item)) }

    /* Whether this item is on the phone: a kept file, or a kept folder (its row carries the same mark). */
    func isOnPhone(_ item: Opened) -> Bool {
        _ = offlineVersion
        // A subfolder of a kept folder is kept with it, and says so.
        if item.isFolder { return Offline.isFolderKept(keptID(item)) || keptFolderAbove(item) != nil }
        return isKept(item)
    }

    /* The kept folder a file comes with, which alone can take it off the phone. */
    func keptWith(_ item: Opened) -> Offline.KeptFolder? {
        _ = offlineVersion
        return item.isFolder ? nil : keptFolderAbove(item)
    }

    /*
     * Keep on this phone, for a folder: every file inside it and its subfolders comes down as
     * one keep in the transfers panel, and the folder stays kept, so what is added or replaced
     * later comes down on sync and what leaves it goes.
     */
    func keepFolder(_ folder: Opened) async {
        let family = familyPlace(of: folder)?.groupId
        guard await Offline.apart({ [vault] in vault.rememberFolder(folder, family: family) }), let kept = Offline.keptFolder(keptID(folder)) else {
            notify(TransferWords.keep)
            return
        }
        offlineVersion += 1
        let walked = await fetchKeptFolder(kept)
        signalFiles(folder: folder.id)
        // Said once, as the folder is chosen: never kept in silence without some of what is in it.
        let out = family == nil ? walked : await vault.familyUnreadable(under: folder.ref)
        if out > 0 { notify(TransferWords.keptWithout(out, in: folder.name), important: true) }
    }

    /* Remove from this phone, for a folder: every file kept with it goes; files kept on their own stay. Said once it is done. */
    func removeKeptFolder(_ at: Offline.KeptID, name: String) {
        BackgroundTransfers.shared.cancelFolder(at)
        Task {
            let gone = await Offline.apart { Offline.forgetFolder(at) }
            offlineVersion += 1
            signalFiles(folder: at.id)
            notify(gone ? "Off this phone, still in HushOS." : ErrorWords.generic)
        }
    }

    /* Remove from this phone, for one file: a newer version on its way stops too. */
    func removeKept(_ at: Offline.KeptID, in folder: String?) async {
        await BackgroundTransfers.shared.cancelKeep(at)
        let gone = await Offline.apart { Offline.forget(at) }
        offlineVersion += 1
        signalFiles(folder: folder)
        notify(gone ? "Off this phone, still in HushOS." : ErrorWords.generic)
    }

    /* What is kept put right after a stop, by the phone alone, where the server serves this version no more and no list loads. */
    func recoverKept() async {
        if await vault.checkKept(asking: false) { offlineVersion += 1 }
        await lookAtUnopened()
    }

    /* Kept files that can't be opened here: asked behind the first screen, and at each look at On this phone. */
    func lookAtUnopened() async {
        let now = await Offline.apart { Offline.unopened() }
        if now != unopened { unopened = now }
    }

    func removeUnopened(_ which: Offline.Unopened.Unnamed) async {
        let gone = await Offline.apart { Offline.forget(which) }
        await lookAtUnopened()
        offlineVersion += 1
        // Nothing says what they were, so not that they are still in HushOS.
        notify(gone ? "Removed from this phone." : ErrorWords.generic)
    }

    /* Brings a kept folder's files in line with the folder: what is missing or replaced comes down, what left it goes. */
    /* Returns how many items in it don't open here, and so aren't kept (a family's are counted from its index). */
    @discardableResult
    private func fetchKeptFolder(_ asked: Offline.KeptFolder) async -> Int {
        let at = asked.keptID
        guard !keepingFolders.contains(at), let kept = Offline.keptFolder(at) else { return 0 }
        let (id, name) = (kept.id, kept.name)
        if let groupId = kept.groupId {
            keepingFolders.insert(at)
            offlineVersion += 1
            defer { keepingFolders.remove(at); offlineVersion += 1 }
            await followFamilyKept(groupId, pulling: true)
            return 0
        }
        let own = myWorkspace == nil || kept.workspaceId == myWorkspace
        keepingFolders.insert(at)
        offlineVersion += 1
        defer { keepingFolders.remove(at); offlineVersion += 1 }
        if !own {
            // A share's folder lists through the share: its root must be open, and the folder found in that workspace.
            if !mountsLoaded { await refreshMounts() }
            await vault.hint(workspace: kept.workspaceId, for: id)
        }
        // In the Trash, or gone from the drive: nothing left to keep.
        if let folder = await vault.item(id), folder.node.trashedAt != nil { await Offline.apart { _ = Offline.forgetFolder(at) }; return 0 }
        let found: Vault.FolderFiles
        do {
            found = try await vault.filesUnder(id)
        } catch DriveAPIError.notFound {
            // Gone itself, or its share ended. The whole drive or share refused for now takes nothing.
            guard await vault.keptFolderGone(kept) else { return 0 }
            if own { await Offline.apart { _ = Offline.forgetFolder(at) } } else if let session = beginSession() { await dropKept(SharesHere(folders: [kept]), session, closes: false) }
            return 0
        } catch {
            // Offline: the copies already here stay; the next sync tries again.
            if case DriveAPIError.transport = error { offline = true } else { report(error) }
            return 0
        }
        let (files, out) = (found.files, found.unreadable.count)
        let wanted = Set(files.map(\.id)).union(found.unreadable.map(\.id.nodeId))
        // What left the folder goes; what only stopped opening keeps its copy (Vault.leftKept).
        let left = await vault.leftKept(kept, found)
        let unkept = Offline.keepFailures(in: at).filter { !wanted.contains($0.fileId) }.map(\.fileId)
        if !left.isEmpty || !unkept.isEmpty {
            await Offline.apart {
                for entry in left { Offline.forget(entry) }
                for file in unkept { Offline.clearKeepFailure(Offline.KeptID(id: file, workspaceId: at.workspaceId)) }
            }
        }
        var missing: [Opened] = []
        for file in files {
            // One that failed waits its turn (half a minute, doubling to an hour) instead of failing every sync.
            guard Offline.isKeepDue(keptID(file)) else { continue }
            if !isKept(file) { missing.append(file); continue }
            if await vault.keptVersionMissing(file.id) { missing.append(file) }
        }
        guard !missing.isEmpty else { return out }
        if own {
            // Fetched by iOS like a single keep: it finishes with the app in the background, or closed.
            BackgroundTransfers.shared.keep(missing, folder: id, named: name, in: queueSession)
            return out
        }
        // A share's files come down in the foreground, as a single file from a share does.
        let ticket = begin(.keep, name)
        let total = max(1, missing.compactMap(\.size).reduce(0, +))
        if let index = transfers.firstIndex(where: { $0.id == ticket }) {
            transfers[index].folder = true
            transfers[index].size = Int64(total)
        }
        var done: UInt64 = 0
        var failures = 0
        for file in missing {
            let size = file.size ?? 0
            let before = done
            var why = TransferWords.keep
            let ok = await perform(in: nil, failed: { why = $0 }) {
                try await vault.keepDownloaded(file, folder: id) { fraction in
                    Task { @MainActor in self.progress(ticket, (Double(before) + fraction * Double(size)) / Double(total)) }
                }
            }
            done += size
            if !ok {
                if offline { break }
                // The rest of the folder stays kept; this file waits and says why.
                let (failed, reason) = (keptID(file), why)
                await Offline.apart { [vault] in vault.recordKeepFailure(failed, folder: id, reason: reason) }
                failures += 1
            }
        }
        finish(ticket, failed: failures > 0, message: failures == 0 ? nil : failures == 1 ? "1 file couldn’t be kept" : "\(failures) files couldn’t be kept")
        return out
    }

    /* The family and family folder an item is in, as a keep records them; nil for one that is in none. */
    func familyPlace(of item: Opened) -> FamilyUpload.Family? {
        familyAreaGroups[item.node.workspaceId.lowercased()].map { FamilyUpload.Family(groupId: $0, workspaceId: item.node.workspaceId) }
    }

    /*
     * What is kept from a family brought in line with its folders' feeds (HushOSKit's followKept), and
     * what is missing or replaced handed to the queue, each kept folder's files as its one row. After
     * every look at the family folders (indexFamilies); `pulling` when a folder was just chosen.
     */
    func followFamilyKept(_ groupId: String, pulling: Bool = false, session: Session? = nil) async {
        guard Offline.keeps(family: groupId), let session = session ?? beginSession(),
              let look = (try? await inFamily(session, { await $0.followKept(groupId, pulling: pulling) })) ?? nil, current(session) else { return }
        if look.changed { offlineVersion += 1 }
        for item in look.fetch.filter({ $0.folder == nil }).map(\.item) { BackgroundTransfers.shared.keep(item, family: familyPlace(of: item), in: queueSession) }
        for (id, files) in Dictionary(grouping: look.fetch.filter { $0.folder != nil }, by: { $0.folder!.id }) {
            guard let first = files.first, let folder = first.folder else { continue }
            BackgroundTransfers.shared.keep(files.map(\.item), folder: id, named: folder.name, family: familyPlace(of: first.item), in: queueSession)
        }
    }

    /*
     * What was removed from this phone because this account is no longer in a family, said once,
     * whichever process found it out (the Files extension may have, or the check that runs while the
     * app is closed): kept until HushOS is in front to say it. A removal that couldn't have the lock or
     * the disk when it was noted is finished first: here, so every half minute while HushOS is in front.
     */
    func sayFamilyRemovals() {
        guard UIApplication.shared.applicationState == .active else { return }
        Task { [vault] in
            await vault.finishKeptRemovals()
            let removals = await Offline.apart { Offline.takeRemovals() }
            guard !removals.isEmpty else { return }
            offlineVersion += 1
            notify(removals.map(\.words).joined(separator: " "), important: true)
        }
    }

    /* Retry, from a file of a kept folder that couldn't be kept: it goes again now. */
    func retryKeep(_ item: Opened) async {
        let at = keptID(item)
        await Offline.apart { Offline.clearKeepFailure(at) }
        offlineVersion += 1
        if let folder = keptFolderAbove(item) { await fetchKeptFolder(folder) }
    }

    /* Why a file of a kept folder couldn't be kept, while it waits to be tried again. */
    func keepFailure(_ item: Opened) -> Offline.KeepFailure? {
        _ = offlineVersion
        return Offline.keepFailure(keptID(item))
    }

    /* The kept folder this item sits in, at any depth; nil when none above it is kept. */
    func keptFolderAbove(_ item: Opened) -> Offline.KeptFolder? {
        _ = offlineVersion
        let kept = Offline.keptFolders()
        guard !kept.isEmpty else { return nil }
        let at = keptID(item)
        if let folder = Offline.keptBy(at) { return folder }
        var cursor = item.node.parentId
        var steps = 0
        while let id = cursor, steps < 256 {
            if let folder = kept.first(where: { $0.keptID == Offline.KeptID(id: id, workspaceId: at.workspaceId, family: at.groupId) }) { return folder }
            cursor = known(id)?.node.parentId
            steps += 1
        }
        return nil
    }

    /*
     * Moved between My files and a family folder, or two families' (`Vault.relocate`): what is at the
     * destination is a new item, so the copy kept of the old one goes now rather than at the next look.
     */
    private func dropKeptCopy(movedAway item: Opened) {
        let at = keptID(item)
        guard item.isFolder ? Offline.isFolderKept(at) : Offline.isKept(at) else { return }
        if item.isFolder { BackgroundTransfers.shared.cancelFolder(at) }
        Task {
            if !item.isFolder { await BackgroundTransfers.shared.cancelKeep(at) }
            await Offline.apart { _ = item.isFolder ? Offline.forgetFolder(at) : Offline.forget(at) }
            offlineVersion += 1
        }
    }

    /*
     * Kept folders now rather than at the next tick: when the app comes to the front, on pull
     * to refresh. Shares are asked again first, so a stopped one takes its copies with it.
     */
    func syncKeptNow() async {
        sayFamilyRemovals()
        await Offline.apart { [vault] in vault.dropLeftovers() }
        guard Offline.keptFolders().contains(where: { $0.groupId == nil })
                || Offline.entries().contains(where: { $0.groupId == nil && $0.workspaceId != nil && $0.workspaceId != myWorkspace })
                || !TemporaryCopies.shareCopies().isEmpty || sharedOnScreen != nil || !sharedFoldersOnScreen.isEmpty else { return }
        await refreshMounts()?.value
        refreshKeptFolders(includingShares: true)
    }

    /*
     * The shares were listed, by whoever asked (refreshMounts): what an ended one left on this phone goes, by the list alone, as
     * the next one waits for this. Then what it leaves open is asked about, and a replaced file is fetched, without waiting.
     */
    private func settleKeptShares(_ look: SharesLook) async {
        await clearingUp?.value
        await dropOpenedCopies(look)
        guard current(look) else { return }
        await askAboutKept(look)
        await refreshKeptShareFiles()
    }

    /* What is kept from someone who still shares something else, asked about one by one; what is gone goes, if it was here before the list. */
    private func askAboutKept(_ look: SharesLook) async {
        guard let own = myWorkspace else { return }
        let vault = look.session.owner
        let doubted = await vault.keptInDoubt(own: own, roots: Set(look.mounts.map(\.place)))
        guard current(look) else { return }
        let folders = Set(doubted.filter(\.isFolder).map(\.ref))
        shareQuestions.ask(about: doubted.map(\.ref), here: look.here) { await vault.keptGone($0, isFolder: folders.contains($0)) ? .gone : nil } ended: { [weak self] item, here in
            guard let self, current(look.session) else { return }
            await dropEnded(item, .gone, here, look.session)
        }
    }

    /* Files kept on their own out of shares whose newer version couldn't be fetched: tried again after a growing wait, as a kept folder's are. */
    @ObservationIgnored private var shareFileWaits: [Offline.KeptID: (attempts: Int, until: Date)] = [:]

    /*
     * A file kept on its own out of a share, replaced by its owner: the shares or the folder just listed hold its new row,
     * and this drive's feed never names it. The copy here stays until the new one is whole (Vault.keepDownloaded).
     */
    private func refreshKeptShareFiles() async {
        guard mountsLoaded, mountsError == nil, let own = myWorkspace else { return }
        var due: Set<String> = []
        for entry in Offline.entries() where entry.groupId == nil && entry.folderId == nil && entry.workspaceId != nil && entry.workspaceId != own {
            if let wait = shareFileWaits[entry.keptID], Date() < wait.until { continue }
            if await vault.keptVersionMissing(entry.id) { due.insert(entry.id) }
        }
        if !due.isEmpty { refreshKept(due) }
    }

    /*
     * What was opened from a share that ended goes from the temporary copies too: of those here before the shares were asked
     * for, each that isn't in one of them now. One whose folders aren't known here goes as well: it comes down again. The one
     * in the viewer stays while its drive shares anything: the viewer asks (`goneFromShares`).
     */
    private func dropOpenedCopies(_ look: SharesLook) async {
        guard !look.here.copies.isEmpty, current(look) else { return }
        let places = Set(look.mounts.map(\.place))
        var gone = look.here.copies.subtracting(await look.session.owner.within(places, look.here.copies))
        guard current(look) else { return }
        if let open = sharedOnScreen, places.contains(where: { $0.workspaceId == open.workspaceId }) { gone.remove(open) }
        await Offline.apart { [gone, copies = look.session.owner.copySession] in TemporaryCopies.forgetShareCopies(gone, session: copies) }
    }

    /* Its session still open, and no list of the shares asked for later has come since: what was found out about it still counts. */
    private func current(_ look: SharesLook) -> Bool { current(look.session) && mountsSeen == look.seen }

    /* Copies kept from everyone who shares nothing with this account any more go, and the notice says so. */
    private func dropUnshared(_ look: SharesLook) async {
        let roots = Set(look.mounts.map(\.place))
        endedTold.subtract(await look.session.owner.within(roots, endedTold))
        guard current(look), let own = myWorkspace else { return }
        let shared = Set(roots.map(\.workspaceId))
        let gone = (look.here.files.map(\.keptID) + look.here.folders.map(\.keptID)).filter { $0.groupId == nil }.compactMap { kept in
            kept.workspaceId.flatMap { $0 == own || shared.contains($0) ? nil : NodeRef(workspaceId: $0, nodeId: kept.id) }
        }
        await dropKept(look.session, gone: Set(gone), among: [:]) { [here = look.here, copies = look.session.owner.copySession] in
            Offline.forgetUnshared(own: own, shared: shared, among: here, session: copies)
        }
    }

    /*
     * These very copies go, unless one was removed or kept anew since: the server says that nothing shares them any more.
     * `closes`: what shows one that went closes too, which only an answer compared with the newest list may say (ShareQuestions).
     */
    private func dropKept(_ ended: SharesHere, _ session: Session, closes: Bool = true) async {
        let ids = Set(ended.files.map(\.keptID) + ended.folders.map(\.keptID))
        guard !ids.isEmpty else { return }
        await dropKept(session, gone: nil, among: closes ? shareQuestions.shares : nil) { [copies = session.owner.copySession] in
            Offline.forgetUnshared(own: nil, shared: Set(ids.compactMap(\.workspaceId)), ended: ids, among: ended, session: copies)
        }
    }

    /*
     * `gone`: what nothing `among` these shares any more; nil, what went. What shows one of them closes (`keptGone`), after the
     * notice about its copy; nothing does without `among`.
     */
    private func dropKept(_ session: Session, gone: Set<NodeRef>?, among: [String: Set<String>]?, _ forget: @escaping @Sendable () -> [Offline.Unshared]) async {
        let removed = await Offline.apart(forget)
        let gone = gone ?? Set(removed.map { NodeRef(workspaceId: $0.workspaceId, nodeId: $0.id) })
        guard current(session), !(removed.isEmpty && gone.isEmpty) else { return }
        if !removed.isEmpty { await sayUnshared(removed, session) }
        guard current(session) else { return }
        if let among { shareQuestions.ended(gone, among: among) }
        offlineVersion += 1
    }

    /*
     * Where a file's local copy stands, for its menu. The list lives in defaults, which nothing
     * observes, so this reads `offlineVersion` to redraw a menu when the list changes.
     */
    enum KeptState { case none, fetching(queued: UUID?), kept }
    func keptState(_ at: Offline.KeptID) -> KeptState {
        _ = offlineVersion
        if keepingFolders.contains(at) || BackgroundTransfers.shared.keepingFolder(at) { return .fetching(queued: nil) }
        if Offline.isFolderKept(at) { return .kept }
        if let record = BackgroundTransfers.shared.records.first(where: { $0.keeps(at) && $0.state != .done && $0.state != .failed }) {
            return .fetching(queued: record.id)
        }
        if keeping.contains(at) { return .fetching(queued: nil) }
        return Offline.isKept(at) ? .kept : .none
    }

    /* Keep downloaded on or off: the local copy comes or goes, and Files follows through the extension. */
    func setKeptDownloaded(_ item: Opened, _ keep: Bool) async {
        if keep, let family = familyPlace(of: item) {
            // Queued too, and fetched through its family alone (FamilyKeeps).
            BackgroundTransfers.shared.keep(item, family: family, in: queueSession)
        } else if keep, !isReceived(item), let parent = item.node.parentId, await ownDrive(parent) {
            // A shared file's folder isn't known here, and an unknown one counts as this drive's: its own row says whose it is.
            // Queued like an upload: fetched by iOS, whether or not the app is open.
            BackgroundTransfers.shared.keep(item, in: queueSession)
        } else if keep {
            let at = keptID(item)
            guard !keeping.contains(at) else { return }
            keeping.insert(at)
            defer { keeping.remove(at) }
            let ticket = begin(.keep, item.name)
            if let index = transfers.firstIndex(where: { $0.id == ticket }) { transfers[index].kept = at }
            var why: String?
            let ok = await perform(in: nil, failed: { why = $0 }) { try await vault.keepDownloaded(item) { fraction in Task { @MainActor in self.progress(ticket, fraction) } } }
            finish(ticket, failed: !ok, message: why)
        } else {
            return await removeKept(keptID(item), in: item.node.parentId)
        }
        offlineVersion += 1
        signalFiles(folder: item.node.parentId)
    }

    /*
     * Info beside the list, checked against the vault's rows (never the lists' caches, where a trashed
     * folder's files linger with no trashedAt of their own): shown as the server has it now, closed on a
     * removal the server confirmed or a share no longer listed, kept as it was while its row is only
     * being read again (InfoFollow, the same rule as Android's).
     */
    func followInfo() async {
        guard var follow = infoBeside, let session = beginSession() else { return }
        let item = follow.item
        // The family it is in as it stands now: a clear while the vault answers keeps the row it read out of Info.
        let mark = familyListings.mark(isFamily(item) ? familyAreaGroups[item.node.workspaceId.lowercased()] : nil)
        func stands() -> Bool { current(session) && familyListings.admits(mark, states: familyStates) }
        guard let standing = (try? await inSession(session, { await $0.standing(of: item.ref) })) ?? nil else { return }
        let step = follow.update(standing, outOfReach: outOfReach(item))
        // Another item opened, or Info closed, while the vault answered.
        guard infoBeside?.item.id == item.id else { return }
        switch step {
        case .close: infoBeside = nil
        case .show: if stands(), infoBeside != follow { infoBeside = follow }
        case .hold: break
        case .find: if let found = await lookUp(item.id), stands(), infoBeside?.item.id == item.id { infoBeside = InfoFollow(found) }
        }
    }

    /* In someone else's drive that this account reaches through a share: neither its own nor a family's. */
    private func isReceived(_ item: Opened) -> Bool {
        guard let own = myWorkspace else { return false }
        return item.node.workspaceId.lowercased() != own.lowercased() && !isFamily(item)
    }

    /* In a workspace that is neither this account's, a family's, nor among the shares just listed (unshared, revoked). */
    private func outOfReach(_ item: Opened) -> Bool {
        let workspace = item.node.workspaceId.lowercased()
        guard let own = myWorkspace, workspace != own.lowercased(), !isFamily(item) else { return false }
        guard mountsLoaded, mountsError == nil else { return false }
        return !mounts.contains { $0.share.workspaceId.lowercased() == workspace }
    }

    /* Revokes a share and, as the web does, rotates the subtree so the old key opens nothing new. */
    func revokeAndRotate(_ share: ShareView, for item: Opened) async throws {
        try await stop(.person(share.grantee.name.isEmpty ? share.grantee.email : share.grantee.name), share.id, item) { try await $0.revokeShare(share, for: item) }
    }

    /* Turns a link off and rotates the same way: whoever kept the link's key opens nothing changed after. */
    func turnOffLink(_ link: LinkView, for item: Opened) async throws {
        try await stop(.link, link.id, item) { try await $0.revokeLink(link, for: item) }
    }

    private func stop(_ stopped: Stopped, _ id: String, _ item: Opened, _ end: (Vault) async throws -> Void) async throws {
        try await keyChanges.once(id) {
            // A family folder's keys change only by the family's key change: ending a share there replaces no key (design 4).
            if isFamily(item) { return try await end(vault) }
            try await keyChanges.stop(stopped, of: item, end: { try await end(vault) }, walk: { await changeKeys(of: $0, asked: true) })
        }
    }

    /* Not a transfer any more (the board): the work runs quietly and a failure comes back to the caller. */
    /*
     * Lists keep their (stale) rows while the keys change underneath, and listings
     * wait for it to finish rather than open children with half-rotated keys. Then
     * every folder on hand inside the subtree, and the one holding it, loads again.
     * (It used to empty every folder and reload only the parent, which left any
     * other folder on screen, the shared one itself included, loading forever.)
     * One that stopped before anything of it was sent changed nothing, and no list. `asked`: someone just stopped a share or
     * link, and waits for it.
     */
    private func changeKeys(of root: RekeyRoot, asked: Bool) async -> KeyChange {
        holdBackground()
        defer { releaseBackground() }
        let stale = Set(folders.keys.filter { $0 == root.id || isInside($0, root.id) } + [root.parentId].compactMap { $0 })
        let work = Task { [vault] in await vault.changeKeys(of: root) }
        let walking = Task { _ = await work.value }
        rotation = walking
        let change = await work.value
        // Another item's walk may have begun meanwhile: listings wait for that one.
        if rotation == walking { rotation = nil }
        switch change {
        case .done(let outcome):
            // Someone whose share was left out (their words not checked, no post-quantum key) lost access: say who, and why.
            if let first = outcome.skipped.first {
                let more = outcome.skipped.count > 1 ? " And \(outcome.skipped.count - 1) more not shared again." : ""
                notify("Not shared again: " + first + more, important: true)
            }
            await afterRotation(stale)
        case .nothing, .stopped(_, sent: false, _): break
        case .stopped(RotationError.stuck, _, _), .stopped(RotationError.outdated, _, _):
            // Everything else has its new keys, and what is left still opens as it did: it keeps the change open, and hides no folder.
            await afterRotation(stale)
        case .stopped:
            // Half-rotated: what is on screen may not open any more, so those folders say so with Try again. Behind someone
            // doing something else, they are listed again instead, and keep their rows until they are.
            if asked { for id in stale { folders[id] = nil; folderProblems[id] = .failed } } else { await afterRotation(stale) }
        }
        return change
    }

    private func afterRotation(_ stale: Set<String>) async {
        // The vault rebuilds its catalogue from the feed; this side picks the fresh items up from it. Whatever that
        // pull brought (re-keyed items, a change from another device) is Files' news too, as after any sync.
        if let touched = try? await vault.sync(), !touched.isEmpty { FilesDomain.signal() }
        await reloadCatalogue()
        for id in stale { await refresh(folder: id) }
        await refreshRecents()
    }

    /* Whether `id` sits somewhere under `ancestor`, as far as this device knows. */
    private func isInside(_ id: String, _ ancestor: String) -> Bool {
        var cursor = known(id)?.node.parentId
        var steps = 0
        while let current = cursor, steps < 256 {
            if current == ancestor { return true }
            cursor = known(current)?.node.parentId
            steps += 1
        }
        return false
    }

    /*
     * Move to Trash, one item or many (HushOSKit's TrashBatch): the batch goes through
     * `Vault.trashMany` and each row leaves every list as the server confirms it; then the notice
     * says what moved, with an Undo for exactly that, and the feed, the listings and Files follow
     * once, in the background.
     */
    func trash(_ requested: [Opened]) async {
        // Items already on their way to the Trash in another batch aren't sent twice.
        let items = requested.filter { !trashingIds.contains($0.id) }
        guard !items.isEmpty else { return }
        let ids = Set(items.map(\.id))
        let vault = vault
        busy = true
        trashingIds.formUnion(ids)
        defer { trashingIds.subtract(ids) }
        let result = await TrashBatch.trash(items, TrashBatch.Steps(
            send: { batch, moved in
                let byId = Dictionary(batch.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                return await vault.trashMany(batch.map(\.id)) { ids in await moved(ids.compactMap { byId[$0] }) }
            },
            drop: { [weak self] items in self?.dropRows(Set(items.map(\.id))) },
            announce: { [weak self] text, undo in self?.announceTrash(text, undo) },
            restore: { [weak self] moved in Task { await self?.undoTrash(moved) } },
            settle: { [weak self] folders in Task { await self?.settle(folders) } }
        ))
        busy = false
        // The lists let go of the rows first (`drop`), the vault marks them gone after: Info looks again only now,
        // so it never settles on what it read in between and waits on a sync that may not come.
        await followInfo()
        reportFailures(result.failed.map(\.error), single: items.count == 1)
    }

    /* The same for a row of `folder` that doesn't open here: one at a time, by its id (Vault.trash), in the words of any other. */
    func trash(_ item: UnreadableItem, in folder: String) async {
        guard trashingIds.insert(item.id.nodeId).inserted else { return }
        let vault = vault
        busy = true
        defer { trashingIds.remove(item.id.nodeId); busy = false }
        func dropped() {
            unreadable[folder]?.removeAll { $0.id == item.id }
            Task { await settle([folder]) }
        }
        do {
            try await vault.trash(item)
            dropped()
            announceTrash("Moved “\(UnreadableItem.name)” to Trash") { [weak self] in
                Task {
                    guard let self else { return }
                    do {
                        try await vault.restore(item)
                        await self.settle([folder], restored: true)
                        self.notify("Restored “\(UnreadableItem.name)”")
                    } catch { self.reportFailures([error], single: true) }
                }
            }
        } catch {
            // In the trash already (trashed elsewhere): the row goes all the same.
            if TrashBatch.failure(of: error) == .alreadyTrashed { dropped() }
            reportFailures([error], single: true)
        }
    }

    /* The items being tried again now. */
    private(set) var tryingAgain: Set<NodeRef> = []

    /* Whether an item a key change went by is this person's to put right: in their own drive, or in a family they manage. */
    func mayPutRight(_ item: UnreadableItem) -> Bool {
        let workspace = item.id.workspaceId.lowercased()
        if let group = familyAreaGroups[workspace] { return manages(group) }
        return workspace == myWorkspace?.lowercased()
    }

    /* Try again: a look first, and new keys if it opens now (Vault+Looks). */
    func tryAgain(_ item: UnreadableItem, in folder: String) async {
        guard tryingAgain.insert(item.id).inserted else { return }
        defer { tryingAgain.remove(item.id) }
        let asked = vault
        do {
            let outcome = try await asked.tryAgain(item) { @MainActor root in asked === self.vault ? await self.changeKeys(of: root, asked: false) : .nothing }
            guard asked === vault else { return }
            switch outcome {
            case .opened: notify("It opens again")
            case .busy: notify("HushOS is busy with this drive. Try again in a moment.")
            case .shut, .unsure: notify("It still doesn’t open")
            case .outdated: notify(WalkStopped.outdated.message)
            }
        } catch {
            guard asked === vault else { return }
            if let why = ErrorWords.say(error, otherwise: "Try again.") { notify("Couldn’t try again. " + why) }
        }
        await settle([folder])
    }

    /*
     * Deleted forever, once asked: only what a look on this phone found nothing opens. `waiting`: what the question said waits in it.
     * Refused for what came since, it is where it was, and `asking` puts the next question, about it as it is now, or can't.
     */
    func deleteForever(_ item: UnreadableItem, in folder: String, waiting: [WaitingTold], asking: (UnreadableItem, AskedAgain) -> Bool) async {
        guard trashingIds.insert(item.id.nodeId).inserted else { return }
        defer { trashingIds.remove(item.id.nodeId) }
        guard let run = beginDelete(in: item.id.workspaceId) else { return }
        var inside: WaitsInside?
        do {
            let outcome = try await vault.deleteForever(item, waiting: waiting, allowed: { [weak self] in await self?.mayDelete(run) ?? false })
            guard stands(run) else { return }
            if outcome != .opens { unreadable[folder]?.removeAll { $0.id == item.id } }
            switch outcome {
            case .gone: notify("Deleted forever")
            case .opens: notify("It opens again")
            case .inTrash: notify("It opens again. It’s in the Trash.")
            }
        } catch let waits as WaitsInside {
            inside = waits
        } catch {
            guard stands(run) else { return }
            if let why = ErrorWords.say(error, otherwise: "Try again.") { notify("Couldn’t delete it. " + why) }
        }
        await settle([folder])
        guard let inside, stands(run) else { return }
        trashingIds.remove(item.id.nodeId)
        if let now = inside.item, asking(now, AskedAgain(inside.refusal, told: waiting)) { return }
        notify("Couldn’t delete it. \(AddLinkWords.moreCame)")
    }

    /* Rows the server agreed are gone: off every folder on screen, Recent and search, without a listing. */
    func dropRows(_ ids: Set<String>) {
        createdFolders.left(ids)
        pendingFolders.left(ids)
        for (id, rows) in folders where rows.contains(where: { ids.contains($0.id) }) { folders[id] = rows.filter { !ids.contains($0.id) } }
        recents.removeAll { ids.contains($0.id) }
        latest.removeAll { ids.contains($0.id) }
        if let open = openFromByMe, ids.contains(open.id) { openFromByMe = nil }
        for id in ids { catalogue[id] = nil; familyIndexed[id] = nil }
        catalogueVersion += 1
    }

    /*
     * After a batch of writes, once: the feed (it already holds them), each changed folder read
     * again and Files told. Quiet: a failure here raises nothing and leaves the lists as the write
     * left them.
     */
    private func settle(_ changed: Set<String>, restored: Bool = false) async {
        guard let session = beginSession() else { return }
        await sync(restored: restored, session: session)
        for id in changed {
            guard current(session) else { return }
            // A family folder goes through refresh(folder:), under every family listing guard (session, clears, order, verdicts).
            if isFamilyFolder(id) {
                await refresh(folder: id, session: session)
                signalFiles(folder: id)
                continue
            }
            let mark = familyListings.mark(familyGroup(ofFolder: id))
            let ticket = listingOrder.begin()
            let within = workspace(ofFolder: id)
            let held = createdFolders.awaiting
            if let listed = try? await inSession(session, { try await $0.contents(of: id, in: within, holding: held) }), current(session),
               familyListings.admits(mark, states: familyStates), listingOrder.admits(ticket, of: id) {
                let children = listed.items
                show(listed, in: id)
                for child in children { names[child.id] = child.name }
                await judgeFamilyItems(children, session: session)
            }
            signalFiles(folder: id)
        }
    }

    /*
     * What a batch's failures mean beyond its notice: an ended session or no network is reported
     * as ever (the sign-in, the offline line), and a single item that failed says so as a single
     * write always did.
     */
    private func reportFailures(_ errors: [Error], single: Bool) {
        let worth = errors.filter { !ErrorWords.isCancellation($0) && !staleRefusal($0) }
        guard let first = worth.first else { return }
        if let ended = worth.first(where: endsThisSession) { report(ended); return }
        if worth.contains(where: { TrashBatch.failure(of: $0) == .offline }) { offline = true }
        if single { report(first) }
    }

    /* The notice's Undo: exactly what moved comes back, then each row goes into its folder at once and the follow-up runs once. */
    private func undoTrash(_ items: [Opened]) async {
        let vault = vault
        busy = true
        // Folders before their contents, `parent-trashed` tried again once the rest landed (Vault.restoreMany).
        let outcomes = await vault.restoreMany(items)
        busy = false
        let back = outcomes.compactMap { try? $0.get() }
        folders = TrashBatch.afterUndo(back, folders: folders, trash: []).folders
        for place in trashes.keys { trashes[place]?.drop(Set(back.map(\.id))) }
        for item in back { catalogue[item.id] = item }
        if !back.isEmpty { catalogueVersion += 1; Task { await settle(Set(back.compactMap(\.node.parentId)), restored: true) } }
        let errors = outcomes.compactMap { outcome -> Error? in if case .failure(let error) = outcome { return error } else { return nil } }
        reportFailures(errors, single: items.count == 1)
        if errors.isEmpty {
            notify(back.count == 1 ? "Restored “\(back[0].name)”" + (back[0].node.parentId.flatMap { $0 == rootId ? "Files" : known($0)?.name }.map { " to \($0)" } ?? "") : "Restored \(back.count) items")
        } else if !errors.contains(where: { endsSession($0) }), let problem = TrashBatch.undoProblem(back: back.count, tried: items.count, errors: errors) {
            notify(problem)
        }
    }

    /* A short line after an action, with a way to take it back; shown above any sheet (NoticeCenter). */
    func notify(_ text: String, undo: (() -> Void)? = nil, actionLabel: String = "Undo", important: Bool = false, untilRead: Bool = false) {
        NoticeCenter.shared.show(text, undo: undo, actionLabel: actionLabel, important: important, untilRead: untilRead)
    }

    /* Says what went to the trash and offers to bring exactly that straight back; no Undo when nothing moved. */
    private func announceTrash(_ text: String, _ undo: (@MainActor () -> Void)?) {
        guard let undo else { notify(text); return }
        notify(text) { MainActor.assumeIsolated { undo() } }
    }

    /*
     * Keeps lists current while the app is on screen, as the web polls its
     * feed: changes from other devices appear without a pull. A failure here
     * raises nothing; sync() only keeps or sets the offline line.
     */
    func liveSync() async {
        // Coming to the front: kept folders are brought up to date at once, not at the next tick.
        await syncKeptNow()
        var tick = 0
        while !Task.isCancelled {
            // A session that is out gets no more requests; one the server says stands after all goes on from here.
            guard error != Self.sessionEnded else {
                try? await Task.sleep(for: .seconds(2))
                continue
            }
            await sync()
            // Families too, about once a minute (refreshFamilies reuses a pass under a minute old), on a server
            // that serves them: a removal on another device reaches an open app without a relaunch.
            // Retried while the list hasn't loaded (offline, a 5xx at launch); only a server that said it has no
            // families (404/501) is left alone, unless this session had one open: it opens again once it is listed.
            if tick % 6 == 0, FamilyListFailure.asksAgain(served: familiesServed, states: familyStates) { await refreshFamiliesOnScreen() }
            if tick % 6 == 0 { lookForArrivals() }
            // A link's place that couldn't be found for want of an answer is looked for again now there may be one.
            if !offline { looksAgain += 1 }
            // A share's kept folders aren't in this drive's feed: they are listed again every half minute.
            tick += 1
            if tick % 3 == 0 { await syncKeptNow() }
            try? await Task.sleep(for: .seconds(10))
        }
    }

    /*
     * Move, from the folder picker: within one drive the item is re-parented (one key rewrapped);
     * between one's own files and a family folder each file is uploaded under the destination's
     * keys and the server deletes the original as it lands (`Vault.relocate`), so nothing goes to the
     * Trash. Into or out of someone's share nothing moves across drives (the picker doesn't offer it).
     * Says where things went, with Undo when every move stayed inside one drive.
     */
    func move(_ items: [Opened], to folder: String, named folderName: String) async {
        var moved: [Opened] = []
        var across = false
        for item in items where item.node.parentId != folder {
            if !((try? await vault.movesAcross(item.id, to: folder)) ?? false) {
                let ok = await perform("Couldn’t move it. Try again.", in: item.node.parentId) { _ = try await vault.move(item.id, to: folder) }
                if ok { moved.append(item) }
            } else {
                // Between one's own files and a family folder, either way: one server step per file (`moveOf`).
                guard (try? await vault.mayMove(item.id, to: folder)) ?? true else {
                    notify(Vault.shareMoveRefused)
                    continue
                }
                across = true
                let ticket = begin(.copy, item.name)
                var why: String?
                let ok = await perform(in: folder, failed: { why = $0 }) { _ = try await vault.relocate(item.id, to: folder) { fraction in Task { @MainActor in self.progress(ticket, fraction) } } }
                finish(ticket, failed: !ok, message: why)
                if ok {
                    moved.append(item)
                    recents.removeAll { $0.id == item.id }
                    latest.removeAll { $0.id == item.id }
                    dropKeptCopy(movedAway: item)
                }
                // Refreshed even after a failure: a folder that stopped partway left some of its files at the destination.
                if let from = item.node.parentId {
                    await refresh(folder: from)
                    signalFiles(folder: from)
                }
            }
        }
        await refresh(folder: folder)
        guard !moved.isEmpty else { return }
        // The Files app lists both folders too: the one they left was signalled with each move, this one now.
        signalFiles(folder: folder)
        await caughtUp()
        let text = moved.count == 1 ? "Moved “\(moved[0].name)” to “\(folderName)”" : "Moved \(moved.count) items to “\(folderName)”"
        if across {
            notify(text)
        } else {
            notify(text) { [weak self] in
                Task { @MainActor in
                    guard let self else { return }
                    for item in moved { if let from = item.node.parentId { await self.move(item, to: from) } }
                }
            }
        }
    }

    private static let copyNotSaved = "Couldn’t save a copy. Try again."

    /*
     * Save a copy to My files: something shared with this account, read through the share's key and
     * uploaded again into the top folder under this account's own keys, under a name free there.
     */
    func saveCopy(_ item: Opened) async {
        guard let root = await loadRoot(otherwise: Self.copyNotSaved) else { return }
        if folders[root] == nil { await refresh(folder: root) }
        let name = Self.freeName(item.name, among: (folders[root] ?? []).map(\.name))
        notify("Saving “\(item.name)” to your files")
        let ticket = begin(.copy, item.name)
        var why: String?
        let ok = await perform(in: root, failed: { why = $0 }) {
            // Signed by what it verified as: a checked contact's own work stays clean, anything else is re-sealed.
            _ = try await vault.copyAcross(item.id, to: root, name: name) { fraction in Task { @MainActor in self.progress(ticket, fraction) } }
        }
        finish(ticket, failed: !ok, message: why)
    }

    /* The same from a link someone opened: fetched through the link, uploaded into the top folder. */
    func saveCopy(_ item: Opened, from link: LinkVault) async {
        guard let root = await loadRoot(otherwise: Self.copyNotSaved) else { return }
        if folders[root] == nil { await refresh(folder: root) }
        notify("Saving “\(item.name)” to your files")
        let ticket = begin(.copy, item.name)
        var why: String?
        let ok = await perform(in: root, failed: { why = $0 }) {
            try await self.copy(from: link, item: item, into: root, ticket: ticket)
        }
        finish(ticket, failed: !ok, message: why)
    }

    private func copy(from link: LinkVault, item: Opened, into parent: String, ticket: UUID) async throws {
        let taken = (try? await vault.children(of: parent))?.map(\.name) ?? []
        let name = Self.freeName(item.name, among: taken)
        if item.isFolder {
            // A visitor sees no signatures: everything saved from a link says so (the saved statement), no more.
            let made = try await vault.createFolder(in: parent, name: name, signing: .savedFromLink, attributes: item.metadata.attributes)
            try await ItemsLeftOut.copying(try await link.contents(of: item.id), of: item.name) { child in
                try await self.copy(from: link, item: child, into: made.id, ticket: ticket)
            }
            return
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("save-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent(item.name)
        try await link.download(item, to: file) { fraction in Task { @MainActor in self.progress(ticket, fraction / 2) } }
        let thumbnail = try? await link.thumbnail(item)
        _ = try await vault.upload(fileURL: file, name: name, mime: item.metadata.mime, in: parent, replacing: nil, thumbnail: thumbnail,
                                   signing: (.savedFromLink, .savedFromLink), attributes: item.metadata.attributes) { fraction in
            Task { @MainActor in self.progress(ticket, 0.5 + fraction / 2) }
        }
    }

    /* As the Versions screen offers it: a file shared on its own too, which has no folder here to edit it in. */
    private func mayDiscard(from item: Opened, _ run: DeleteRun) -> Bool { mayDelete(run) && capabilities(of: item).change }

    /* Deletes an earlier version now; the current one is never touched. */
    func discardVersion(_ version: VersionListView, of item: Opened) async -> Bool {
        guard let run = beginDelete(in: item.node.workspaceId) else { return false }
        let allowed: @Sendable () async -> Bool = { [weak self] in await self?.mayDiscard(from: item, run) ?? false }
        return await perform(in: nil) {
            do { try await vault.discardVersion(version, of: item, allowed: allowed) } catch where !stands(run) { throw CancellationError() }
        }
    }

    /* What a delete for good began in: its session, and the family of its folder as it stood. */
    private struct DeleteRun {
        let workspaceId: String
        let group: String?
        let session: Session
        let mark: FamilyListings.Mark
    }

    private func beginDelete(in workspaceId: String) -> DeleteRun? {
        let group = familyAreaGroups[workspaceId.lowercased()]
        return beginSession().map { DeleteRun(workspaceId: workspaceId, group: group, session: $0, mark: familyListings.mark(group)) }
    }

    private func stands(_ run: DeleteRun) -> Bool { current(run.session) && familyListings.admits(run.mark, states: familyStates) }

    /* Asked again as the request goes: never through a family check that got no answer, nor into a folder that is somebody else's by now. */
    private func mayDelete(_ run: DeleteRun) -> Bool {
        stands(run) && familyAreaGroups[run.workspaceId.lowercased()] == run.group && (run.group == nil || familyWritable(workspace: run.workspaceId))
    }

    func trash(_ item: Opened) async { await trash([item]) }

    /*
     * One request for a Trash row, through its own workspace's gate in the vault (a family folder's is asked again right
     * there, whatever the screen offered). Nothing is sent once the session or the row's family is over, and what answers
     * after that lands nowhere and says nothing.
     */
    private func sendTrash(_ row: TrashRow, _ run: TrashRun,
                           _ work: @escaping @Sendable (Vault, @escaping @Sendable () async -> Bool) async throws -> Void) async -> TrashRuns.Sent {
        guard stands(run) else { return .stopped }
        guard mayWrite(row, run) else { return .failed(FamilyWords.openAgain) }
        let allowed: @Sendable () async -> Bool = { [weak self] in await self?.mayWrite(row, run) ?? false }
        do {
            guard try await inSession(run.session, { try await work($0, allowed); return true }) != nil, stands(run) else { return .stopped }
            signalFiles(folder: row.item.node.parentId)
            return .done
        } catch {
            if !stands(run) || ErrorWords.isCancellation(error) || staleRefusal(error) { return .stopped }
            if isSessionEnd(error) { report(error); return .stopped }
            if let refusal = error as? FilesWaiting { return .waiting(refusal) }
            let reason = TrashWords.problem(error) ?? reason(error)
            if case DriveAPIError.transport = error { offline = true; return .offline(reason) }
            return .failed(reason)
        }
    }

    /* What a run in a Trash began in: its session, and the family as it stood. */
    private struct TrashRun {
        let place: TrashPlace
        let session: Session
        let mark: FamilyListings.Mark
    }

    private func beginTrash(_ place: TrashPlace) -> TrashRun? {
        beginSession().map { TrashRun(place: place, session: $0, mark: familyListings.mark(place.groupId)) }
    }

    /*
     * Whether this run may still write `row`: asked before each request and again as it is sent. `stands` alone keeps rows
     * on screen through a family check that got no answer; this doesn't write through one.
     */
    private func mayWrite(_ row: TrashRow, _ run: TrashRun) -> Bool {
        let group = familyAreaGroups[row.item.node.workspaceId.lowercased()]
        return stands(run) && TrashGate.mayWrite(row.item, in: run.place, group: group, own: myWorkspace, state: group.flatMap { familyStates[$0] })
    }

    private func stands(_ run: TrashRun) -> Bool { current(run.session) && familyListings.admits(run.mark, states: familyStates) }

    /*
     * After a run: the feed pulled (the catalogue My files' Trash reads from knows it too; without it the list came back as
     * it was), the folders things went back to read again, and the list itself.
     */
    private func settleTrash(_ run: TrashRun, folders changed: Set<String> = [], restored: Bool = false) async {
        guard stands(run) else { return }
        await sync(restored: restored, session: run.session)
        for id in changed where folders[id] != nil {
            guard stands(run) else { return }
            await refresh(folder: id, session: run.session)
        }
        guard stands(run) else { return }
        await refreshTrash(run.place)
    }

    private func sendRestore(_ row: TrashRow, toTop: Bool, _ run: TrashRun) async -> TrashRuns.Sent {
        let top = trashTop(row).id
        return await sendTrash(row, run) { _ = try await $0.restore(row.item, parentTrashed: toTop, top: top, from: run.place, allowed: $1) }
    }

    /* The folders rows went back into: each one's own, or the top of its place. */
    private func restoredFolders(_ run: TrashRuns.Restored) -> Set<String> {
        let moved = Set(run.moved.map(\.id))
        return Set(run.back.compactMap { moved.contains($0.id) ? trashTop($0).id ?? rootId : $0.item.node.parentId })
    }

    private func takingTrash(_ rows: [TrashRow], in place: TrashPlace) -> [TrashRow] {
        trashes[place].map { $0.read.taking(rows, working: $0.working) } ?? []
    }

    /* Restores one row, or several: one that fails is said in a notice; of several, those that didn't come back stay in the banner. */
    func restore(_ rows: [TrashRow], in place: TrashPlace) async {
        let rows = takingTrash(rows, in: place)
        guard !rows.isEmpty, let run = beginTrash(place) else { return }
        trashes[place]?.restoreProblem = nil
        trashes[place]?.working.formUnion(rows.map(\.id))
        // Where each was and goes, as it stands now: the rows leave the list as they come back.
        let folders = Dictionary(rows.map { ($0.id, wasIn($0)) }, uniquingKeysWith: { a, _ in a })
        let tops = Dictionary(rows.map { ($0.id, trashTop($0).name) }, uniquingKeysWith: { a, _ in a })
        let result = await TrashRuns.restore(rows, send: { await self.sendRestore($0, toTop: $1, run) }, landed: { row in
            self.trashes[place]?.working.remove(row.id)
            self.trashes[place]?.drop([row.id])
        })
        trashes[place]?.working.subtract(rows.map(\.id))
        if result.stopped { return }
        let moved = result.moved.map { (item: $0.item, folder: folders[$0.id] ?? nil, top: tops[$0.id] ?? "") }
        // Some didn't come back: a banner that stays, saying which, why and what to do (the board's), not a passing notice.
        if rows.count == 1, let failure = result.failed.first {
            notify("Couldn’t restore “\(failure.row.item.name)”. \(failure.reason)")
        } else if !result.failed.isEmpty {
            trashes[place]?.restoreProblem = RestoreProblem(restored: result.back.count, total: rows.count, failed: result.failed, moved: moved)
        } else if let only = rows.first, rows.count == 1 {
            let to = moved.first?.top ?? folders[only.id] ?? nil
            notify("Restored “\(only.item.name)”" + (to.map { " to \($0)" } ?? ""))
        } else {
            notify(TrashWords.restored(result.back.count, movedTo: moved.map(\.top)))
        }
        await settleTrash(run, folders: restoredFolders(result), restored: !result.back.isEmpty)
    }

    /*
     * Deletes rows forever, one or several; what sits inside a picked folder goes with it, so it is not asked for twice. `waiting`: what
     * the question said waits in them, which every request carries. `asking` puts the next question, about those refused for more, or can't.
     */
    func purge(_ rows: [TrashRow], in place: TrashPlace, waiting: [WaitingTold], asking: ([TrashRow], AskedAgain) -> Bool) async {
        let rows = takingTrash(rows, in: place)
        guard !rows.isEmpty, let run = beginTrash(place) else { return }
        trashes[place]?.working.formUnion(rows.map(\.id))
        let result = await TrashRuns.purge(rows, send: { row in await self.sendTrash(row, run) { try await $0.purge(row.item, from: run.place, waiting: waiting, allowed: $1) } }, landed: { ids in
            self.trashes[place]?.working.subtract(ids)
            self.trashes[place]?.drop(ids)
            self.restoredMarks.remove(Set(rows.filter { ids.contains($0.id) }.map(\.item.ref)))
        })
        trashes[place]?.working.subtract(rows.map(\.id))
        if result.stopped { return }
        let failed = result.failed(of: rows)
        if failed == 0, !result.kept.isEmpty {
            // The next question says what went.
        } else if failed == 0 {
            notify(rows.count == 1 ? "Deleted “\(rows[0].item.name)” forever" : "\(rows.count) items deleted forever")
        } else {
            notify((rows.count == 1 ? "Couldn’t delete “\(rows[0].item.name)”. " : "\(failed) of \(rows.count) couldn’t be deleted. ") + (result.reason ?? "Try again."))
        }
        await settleTrash(run)
        await followInfo()
        askAgain(run, rows, result, told: waiting, asking)
    }

    /* Once the list is read again: about the rows that stayed for what came in since. Where that can't be asked any more, it is said instead. */
    private func askAgain(_ run: TrashRun, _ asked: [TrashRow], _ result: TrashRuns.Purged, told: [WaitingTold], _ asking: ([TrashRow], AskedAgain) -> Bool) {
        guard let again = result.again(told: told), stands(run) else { return }
        // Put back or deleted elsewhere meanwhile.
        let still = (trashes[run.place]?.list.rows ?? []).filter { result.kept.contains($0.id) }
        if still.isEmpty || asking(still, again) { return }
        let what = asked.count == 1 ? "Couldn’t delete “\(asked[0].item.name)”." : "\(still.count) of \(asked.count) couldn’t be deleted."
        notify("\(what) \(AddLinkWords.moreCame)")
    }

    /* Nil without an answer, as once the session ended. */
    private func trashFigures(_ session: Session) async -> StorageBreakdown? { (try? await inSession(session) { try await $0.storageBreakdown() }) ?? nil }

    /*
     * What emptying My files' Trash asks, by what the server has there now, whatever is listed here. Nil once the session ended.
     * `after`: what the server refused to empty last, for files that came in through links since.
     */
    func askToEmptyTrash(after refused: EmptyTrashAsk.Refused? = nil) async -> EmptyTrashAsk? {
        guard let session = beginSession() else { return nil }
        let asked = await EmptyTrashAsk.of(after: refused, figures: { await trashFigures(session) }, waiting: { await waitingLoss(emptying: $0) })
        guard current(session) else { return nil }
        if asked.shown.nothing {
            notify(TrashShown.none)
            // What is listed went elsewhere: off the screen now, whether or not the read after it gets an answer.
            await vault.trashFoundEmpty()
            guard current(session) else { return nil }
            trashes[.mine, default: TrashState()].read.emptied(of: asked.shown)
            closeTrashReads()
            await sync(session: session)
            await refreshTrash()
        }
        return asked
    }

    /*
     * Empties My files' Trash of what was `shown`, in the server's batches: the list here may lack some of it, and hold what came since.
     * It goes on when its screen or sheet closes. Whether none of it is left, and how it went is said: `also` after it went well.
     * Refused for files that came in through links since, it stops, and `asking` puts the question as it is by then, or can't.
     */
    @discardableResult
    func emptyOwnTrash(_ shown: TrashShown, also: String = "", asking: (EmptyTrashAsk) -> Bool) async -> Bool {
        let place = TrashPlace.mine
        guard !shown.nothing, trashes[place]?.emptying == nil, let run = beginTrash(place) else { return false }
        trashes[place, default: TrashState()].emptying = (0, 0)
        defer { trashes[place]?.emptying = nil }
        let here: @Sendable () async -> Bool = { [weak self] in await self?.stands(run) ?? false }
        let drained = await TrashRuns.drain { try await inSession(run.session) { try await $0.emptyTrash(shown, allowed: here) } }
        if let why = drained.why { report(why) }
        guard stands(run) else { return false }
        let marked = trash.map(\.item.ref).filter(restoredMarks.has)
        // Before anything is read again, and if that fails: what went is off the screen, and no list asked for before now shows over it.
        if drained.empty { trashes[place, default: TrashState()].read.emptied(of: shown) } else if drained.touched { trashes[place, default: TrashState()].read.emptiedInPart() }
        if drained.touched || drained.empty { closeTrashReads() }
        await settleTrash(run)
        if !marked.isEmpty, stands(run), trashes[place]?.loaded == true, let standings = try? await inSession(run.session, { await $0.standings(of: marked) }), stands(run) {
            restoredMarks.emptied(marked, still: Set(trash.map(\.item.ref)), standings: standings)
        }
        if let refusal = drained.refused {
            guard let asked = await askToEmptyTrash(after: .init(shown, refusal, gone: drained.gone)), stands(run) else { return false }
            if !asked.shown.nothing, !asking(asked) { notify("Some items are still in the Trash. \(AddLinkWords.moreCame)") }
            return false
        }
        let now = drained.empty ? await trashFigures(run.session) : nil
        guard stands(run) else { return false }
        // Done, or what is left and why; offline, the offline line already says why.
        if drained.empty { notify(TrashWords.emptied(now: now) + also) } else if !offline { notify("Some items are still in the Trash. Try again.") }
        return drained.empty
    }

    /* No list of My files' Trash asked for before now shows. */
    private func closeTrashReads() {
        for list in ["trash:\(TrashPlace.mine)", Self.keptTrash] { listingOrder.close(list) }
    }

    /*
     * Empties a family's Trash: the rows this phone may delete go one at a time (what sits inside a trashed folder goes with it), so the
     * bar can say "4 of 12" and only the row going spins. Nothing is asked for that isn't listed here, nor that the question didn't
     * count (`counted`). `waiting` and `asking` as `purge`'s: what was refused is asked about as picked rows, since that is all that is left.
     */
    func emptyTrash(inFamily groupId: String, counted: [TrashRow], waiting: [WaitingTold], asking: ([TrashRow], AskedAgain) -> Bool) async {
        let place = TrashPlace.family(groupId)
        guard trashes[place]?.emptying == nil, let run = beginTrash(place) else { return }
        let ids = Set(counted.map(\.id)), list = trashes[place]?.list ?? TrashList()
        let plan = EmptyTrashPlan(TrashList(rows: list.rows.filter { ids.contains($0.id) }, unopened: list.unopened, unread: list.unread), refused: trashRefused)
        trashes[place, default: TrashState()].emptying = (0, TrashRuns.tops(plan.going).count)
        defer { trashes[place]?.emptying = nil }
        let result = await TrashRuns.purge(plan.going, send: { row in await self.sendTrash(row, run) { try await $0.purge(row.item, from: run.place, waiting: waiting, allowed: $1) } }, starting: { row, done, total in
            self.trashes[place]?.working = [row.id]
            self.trashes[place]?.emptying = (done, total)
        }, landed: { ids in
            self.trashes[place]?.drop(ids)
            self.restoredMarks.remove(Set(plan.going.filter { ids.contains($0.id) }.map(\.item.ref)))
        })
        trashes[place]?.working = []
        if result.stopped { return }
        await settleTrash(run)
        guard stands(run) else { return }
        let failed = result.failed(of: plan.going)
        // Offline, the offline line already says why. What is asked about again isn't said to have failed.
        if failed == 0 ? result.kept.isEmpty : !offline { notify(TrashWords.emptied(plan, gone: result.gone.union(result.kept))) }
        trashes[place]?.emptying = nil
        askAgain(run, plan.going, result, told: waiting, asking)
    }

    /*
     * Every earlier version in this drive that `asked` was about (`EarlierVersions.remove`), whatever becomes of the screen it was
     * asked on: only the session's end stops it. Whether none is left, and how it went is said: `also` after it went well.
     */
    @discardableResult
    func discardEarlierVersions(_ asked: EarlierVersions.Asked, also: String = "") async -> Bool {
        guard let session = beginSession() else { return false }
        busy = true
        defer { busy = false }
        let allowed: @Sendable () async -> Bool = { [weak self] in await self?.current(session) ?? false }
        let removed = await EarlierVersions.remove(asked, stands: { current(session) }, batch: { upTo in
            try await inSession(session) { try await $0.discardEarlierVersions(upTo: upTo, allowed: allowed) }
        }, figures: { try await inSession(session) { try await $0.storageBreakdown() } })
        switch removed {
        case .all(let count):
            notify(EarlierVersions.removed(count) + also)
            return true
        case .over: return false
        case .left(let bytes?, _): notify("\(EarlierVersions.notRemoved) \(formatSpace(bytes)) left. Try again.")
        case .left(nil, let why?): report(why)
        case .left(nil, nil): notify("\(EarlierVersions.notRemoved) Try again.")
        case .unknown: notify(EarlierVersions.unknown)
        }
        return false
    }

    /* The file as the restore left it (the server's own answer), or nil when it wasn't restored (said). */
    func restoreVersion(_ version: VersionListView, of item: Opened) async -> Opened? {
        let top = isShareTop(item)
        var restored: Opened?
        // A file shared on its own sits in its owner's folder, which this account can't list: Shared reads it again instead.
        let done = await perform("Couldn’t restore that version. Try again.", in: top ? nil : item.node.parentId, { restored = try await vault.restoreVersion(version, of: item.ref) })
        // The restore may have listed the shares itself: what ended with that is settled by this list.
        if isReceived(item) { await refreshMounts() }
        return done ? restored : nil
    }

    /* What to do with a picked file whose name a file in the folder already has, as the web asks. */
    enum Conflict { case replace, keepBoth, skip }

    /* Pasting into the folder the items already sit in is a no-op the drives refuse; so do we. */
    func canPaste(into folder: String) -> Bool { pasteProblem(into: folder) == nil }

    /* Whether `folder` is `ancestor` itself or lies below it, as far as the listings loaded so far tell. */
    private func descends(_ folder: String, from ancestor: String) -> Bool {
        var cursor: String? = folder
        var steps = 0
        while let id = cursor, steps < 256 {
            if id == ancestor { return true }
            cursor = folders.values.lazy.compactMap { $0.first { $0.id == id } }.first?.node.parentId
            steps += 1
        }
        return false
    }

    /* Why the clipboard cannot go into this folder, or nil when it can. */
    func pasteProblem(into folder: String) -> String? {
        guard let clip = clipboard else { return "Nothing to paste" }
        if clip.items.contains(where: { $0.isFolder && descends(folder, from: $0.id) }) { return "Can’t paste a folder into itself" }
        if !clip.cut, clip.items.contains(where: { copyCrosses($0, into: folder) }) { return FolderCapabilities.copyCrossRefused }
        return clip.items.contains { $0.node.parentId != folder } ? nil : clip.items.count == 1 ? "It’s already in this folder" : "They’re already in this folder"
    }

    /* One picked file on its way: the name it goes under, and the file it replaces (a new version of it), if any. */
    struct Outgoing {
        let file: StagedFile
        let name: String
        var replacing: Opened? = nil
        var replacingVideo: Opened? = nil

        /* A Live Photo's video, named as its picture. */
        var video: BackgroundTransfers.Sent? {
            file.video.map { .init(url: $0, name: LivePhoto.videoName(beside: name), mime: UTType.quickTimeMovie.preferredMIMEType, replacing: replacingVideo) }
        }
    }

    /*
     * Picked files, each folder's with its thumbnails, into `place`: where they were being added when the picker opened. Every
     * one comes with its own name and answer already settled (two picked files can share a name), so nothing is looked up here.
     * `session`: the one they were picked in (`queueSession` then), looked at again after every wait.
     */
    func upload(_ groups: [(folder: String, items: [Outgoing])], into place: UploadPlace, in session: QueueSession) {
        // Nothing left of a pick (every question skipped): the background time held may be another's.
        guard groups.contains(where: { !$0.items.isEmpty }) else { return }
        func copies(_ items: some Sequence<Outgoing>) -> [URL] { items.flatMap(\.file.copies) }
        let family: BackgroundTransfers.Record.Family?
        switch place {
        case .own: family = nil
        // A family folder's uploads go through the queue too: sealed with the area ledger's keys, and a key change the folder
        // hasn't reached yet is waited out there ("Finishing a key change…"), not failed.
        case .family(let of): family = of
        case .shared(let workspaceId):
            guard session.keeps(copies(groups.flatMap(\.items))) else { return }
            // Someone else's drive: uploaded here and now. The session over, it can't be.
            if closed, !lockedAway { return sayStopped(dropping: copies(groups.flatMap(\.items)), in: session) }
            // Every folder's are kept before the first of them is sent: a stop leaves each its row, and Retry.
            let kept = groups.flatMap { keepHere($0.items, in: $0.folder, workspaceId: workspaceId) }
            // Locked while they were copied, and maybe open again: the drive on screen has their rows, or will as it opens.
            if closed { Self.latest?.findUnsent(); return }
            Task { await sendHere(kept, in: session) }
            return
        }
        making(copies(groups.flatMap(\.items)).count)
        holdBackground()
        Task {
            for (folder, items) in groups {
                for item in items {
                    enqueue(item, in: folder, family: family, session)
                    making(-item.file.copies.count)
                    // The queue is written down for each of them: many of them never hold the screen up.
                    await Task.yield()
                }
            }
            releaseBackground()
            BackgroundTransfers.shared.sayLeftVideos()
        }
    }

    /*
     * What Save to HushOS was handed while the app was locked (ShareWaiting): into Files itself, under free names, as the sheet said.
     * What can't be taken stays for the next time HushOS comes to the front.
     */
    func takeShared() async { await sharedTakings.run() }
    @ObservationIgnored private lazy var sharedTakings = OneAtATime { [weak self] in await self?.takeSharedOnce() }

    private func takeSharedOnce() async {
        // Locked, nothing of it is this one's to look at; and whose the app is has to be certain before anybody else's goes.
        guard takesShared else { return }
        let waiting = ShareWaiting.look(for: account)
        guard waiting != 0 else { return }
        // Opened for this, and left again at once: until the queue has them, nothing else would go on with it.
        await inBackground { await takeShared(waiting) }
    }

    private var takesShared: Bool { !closed && (try? AppLock.shared.requireOpen()) != nil && SharedKeychain.sessionInUse.map(AccountOwner.init) == account }

    private func takeShared(_ waiting: Int?) async {
        // Locked again, signed out, or its session refused meanwhile: they wait as they are.
        func stands() -> Bool { takesShared }
        func sayWaiting() {
            guard stands(), let waiting else { return }
            notify(waiting == 1 ? "1 shared file is waiting to be added" : "\(waiting) shared files are waiting to be added")
        }
        let session = queueSession, queue = BackgroundTransfers.shared
        // The names as the server has them now: this phone may not have heard of another device's new file. And those on their way
        // before it is asked, and until this is through: one that lands meanwhile may be in neither.
        guard let root = await loadRoot() else { return sayWaiting() }
        let names = queue.beginNaming(into: root)
        defer { queue.endNaming(names) }
        guard let folder = try? await vault.resolve(root), let listed = try? await vault.names(in: folder) else { return sayWaiting() }
        names.hold(names: listed)
        guard stands(), session.stands else { return }
        let said = await ShareWaiting.take(for: account) { file, copy in
            guard stands(), session.stands else { return false }
            if queue.holds(file.id) { return true }
            let item = Outgoing(file: StagedFile(url: copy, name: file.name, type: file.mime.flatMap { UTType(mimeType: $0) }), name: names.next(name: file.name))
            return enqueue(item, in: root, family: nil, session, shared: file.id)
        }
        guard stands() else { return }
        if said.lost > 0 { notify("Some files you shared couldn’t be added. Share them again.", untilRead: true) }
        else if said.left > 0 { notify("Shared files couldn’t be added. HushOS tries again when you next open it.") }
        else if said.taken > 0 { notify(said.taken == 1 ? "Adding the file you shared to Files" : "Adding the \(said.taken) files you shared to Files") }
    }

    /* Queued: sealed and handed to iOS, which sends it even if the app is closed; the panel shows it. False once the session ended, or
     * (`shared`: what the sheet left, by its id) when it isn't on the disk there. */
    @discardableResult private func enqueue(_ item: Outgoing, in folder: String, family: BackgroundTransfers.Record.Family?, _ session: QueueSession, shared: UUID? = nil) -> Bool {
        let sent = BackgroundTransfers.Sent(url: item.file.url, name: item.name, mime: item.file.type?.preferredMIMEType, replacing: item.replacing)
        let queue = BackgroundTransfers.shared
        guard let id = shared.map({ queue.adopt(sent, id: $0, folderId: folder, in: session) })
            ?? queue.upload(sent, video: item.video, videoLeft: item.file.videoLeft, folderId: folder, family: family, in: session) else { return false }
        // Where Save to HushOS adds next, with its family (which it checks again), and the quick actions, which keep to your own drive.
        if let family {
            if let name = known(folder)?.name { Places.used(Places.Folder(id: folder, name: name, groupId: family.groupId, workspaceId: family.workspaceId.lowercased())) }
        } else {
            Places.used(folder, name: folder == rootId ? "Files" : known(folder)?.name ?? "Files")
        }
        pendingUpload(id, item, in: folder)
        return true
    }

    /* Those kept for somebody's share, in turn. One that fails keeps its own row, with Retry, and the next goes on: only the session's end stops them all. */
    private func sendHere(_ items: [Outgoing], in session: QueueSession) async {
        holdBackground()
        defer { releaseBackground(); BackgroundTransfers.shared.sayLeftVideos() }
        for at in items.indices {
            // The files still to go, listed only when they don't: this runs for every one of them.
            func rest() -> [URL] { items[at...].flatMap(\.file.copies) }
            guard session.stands else { _ = session.keeps(rest()); return }
            guard !closed, let upload = unbegun.removeValue(forKey: items[at].file.url) else { return sayStopped(dropping: rest(), in: session) }
            if !(await uploadNow(upload)), closed || !session.stands { return sayStopped(dropping: rest(), in: session) }
        }
    }

    /*
     * Where files added to `folder` go, said now, as its screen has it (`opened`: the row it was opened by). Only where nothing
     * drawn says whose it is does the vault answer, by its id.
     */
    func uploadPlace(_ folder: String, opened: Opened?) -> Task<UploadPlace, Never> {
        func family(_ drive: String) -> String? { familyWritable(workspace: drive) ? familyAreaGroups[drive] : nil }
        let said = UploadPlace(folder, root: rootId, opened: opened, drawn: workspace(ofFolder: folder), mine: myWorkspace, family: family)
        return Task {
            if let said { return said }
            let mine = try? await vault.workspaceId(), drive = try? await vault.workspaceId(of: folder)
            return UploadPlace(folder, root: rootId, opened: opened, drawn: drive, mine: mine, family: family) ?? .shared(workspaceId: drive)
        }
    }

    /* Picked files whose session ended by itself before the queue could have them: said, as nothing else will. After a sign-out, nothing is. */
    func sayStopped(dropping copies: [URL], in session: QueueSession) {
        // Only locked: one kept with its note has its row again, with Retry, once HushOS is open (`findUnsent`).
        let locked = lockedAway && session.stands, went = SharedUpload.stopped(copies, locked: locked)
        if session.stands, !locked || went { notify(locked ? Self.stoppedByLock : Self.stopped, untilRead: true) }
    }

    static let editorAway = "The file you were editing can’t be opened now. Your unsaved changes stay on this phone and come back with the file."
    static let stopped = "An upload stopped when you were signed out. Add it again."
    static let stoppedByLock = "An upload stopped when HushOS locked. Add it again."

    /* Failed uploads into somebody's share, whose rows go with this store (the 401 that ends the session among what fails one): whether there were any. */
    func dropUnsent() -> Bool {
        let unsent = Array(pendingUploads.values) + Array(unbegun.values)
        unsent.flatMap(\.copies).forEach(SharedUpload.drop)
        (pendingUploads, unbegun) = ([:], [:])
        return !unsent.isEmpty
    }

    /* A new file queued here: its folder draws it from the queue at once (a replacement's own row stands). */
    private func pendingUpload(_ id: UUID, _ item: Outgoing, in folder: String) {
        guard item.replacing == nil else { return }
        BackgroundTransfers.shared.rowAdded(id)
    }

    /* A quick action waiting for its folder's view to open: that view runs it, as its + menu would. */
    struct PendingAdd: Equatable {
        let folder: String
        let action: QuickAction
    }

    var pendingAdd: PendingAdd?

    /* Whether a folder is in this account's own drive, where the background queue can finish without the app. */
    func ownDrive(_ folderId: String) async -> Bool {
        guard let mine = try? await vault.workspaceId(), let theirs = try? await vault.workspaceId(of: folderId) else { return false }
        return mine == theirs
    }

    /* Whether a folder is in a drive that is neither this account's nor its family's: its room is someone else's to make. */
    private func isSomeoneElses(_ folderId: String) async -> Bool {
        if isFamilyFolder(folderId) { return false }
        guard let mine = try? await vault.workspaceId(), let theirs = try? await vault.workspaceId(of: folderId) else { return false }
        return mine != theirs
    }

    /* "report.pdf" becomes "report (2).pdf", then "(3)", until the name is free. */
    static func freeName(_ name: String, live: Bool = false, among taken: [String]) -> String { UploadNames.freeName(name, live: live, among: taken) }

    /*
     * Where an item's opened copy goes (TemporaryCopies.openedFolder): a family folder's item under
     * its workspace, so forgetting the family removes every copy of it; nil when that can't be.
     */
    private func openedFolder(_ item: Opened, version: VersionListView?) -> URL? {
        // A received share's under its workspace, so proving it a family's removes them (any workspace not known as this
        // account's own counts as a share's until it is).
        let own = myWorkspace?.lowercased()
        let share = !isFamily(item) && item.node.workspaceId.lowercased() != own ? item.node.workspaceId : nil
        return TemporaryCopies.openedFolder(itemId: item.id, version: version?.copyName ?? item.node.currentVersion?.id ?? "current",
                                            familyWorkspace: isFamily(item) ? item.node.workspaceId : nil, shareWorkspace: share)
    }

    /* Told as a version is about to be asked for, and then of its file's versions where they were read again. */
    typealias VersionsAsked = () -> (ShownVersions?) -> Void

    /* What `fetch` reads: the file as it is now, or an earlier version, which may be under another key by now and is read as it is then, with the file. */
    private func readable(_ asked: Opened, _ picked: VersionListView?, _ gate: FamilyCopyGate, _ renewed: VersionsAsked?) async throws -> (Opened, VersionListView?) {
        guard let picked else { return (await newest(asked), nil) }
        let answered = renewed?()
        var listed: ShownVersions?
        defer { answered?(listed) }
        do {
            // A session that began meanwhile may not hold the file yet.
            try await vault.holdForCopy(asked)
            guard let now = try await vault.renewed(asked, picked) else { return (asked, picked) }
            try gate.check()
            listed = now
            return (now.item, now.versions.first { $0.id == picked.id })
        } catch {
            heard(error)
            throw error
        }
    }

    /*
     * Decrypts to a temporary file named as the user sees it, for Quick Look and the share sheet: a use of that copy, which goes with
     * its last one (`CopyUse`). A failure comes back to the caller (the viewer and Send a copy say it in place). When the vault learned
     * a newer version than `item` shows, that version comes down instead, once, and `adopted` hears of the row it is of, so the viewer
     * shows the newer content rather than a refusal on every Try again.
     */
    func fetch(_ asked: Opened, version picked: VersionListView? = nil, renewed: VersionsAsked? = nil, adopted: ((Opened) -> Void)? = nil) async throws -> CopyUse {
        // A family file's copy is kept to the family as it stands now: a wipe while it comes down leaves nothing.
        let gate = copyGate(asked)
        let (item, version) = try await readable(asked, picked, gate, renewed)
        if item.node != asked.node { adopted?(item) }
        if version != nil { return try await brought(item, version, gate) }
        do {
            let (row, copy) = try await vault.current(item) { row in try await self.brought(row, nil, gate) }
            if row.node != item.node { adopted?(row) }
            return copy
        } catch {
            heard(error)
            throw error
        }
    }

    /* The copy of this version of `item`, and no other: made here, unless it is there or somebody makes it already. */
    private func brought(_ item: Opened, _ version: VersionListView?, _ gate: FamilyCopyGate) async throws -> CopyUse {
        guard let folder = openedFolder(item, version: version) else { throw CocoaError(.fileWriteInvalidFileName) }
        let copy = TemporaryCopies.use(folder, item.name, gate: gate)
        let (vault, family) = (vault, familyPlace(of: item)?.groupId)
        do {
            // Whoever began it may have looked only for what is kept: then it is fetched.
            var whole = false
            while !whole {
                do {
                    try await copy.whole { copy in
                        if version == nil, try await Offline.copyKept(item, family: family, to: copy.file, gate: copy.gate) { return }
                        try await self.bring(item.ref) { progress in
                            // A family's or a share's file the vault doesn't hold yet (on screen from the last session's vault): its folder is
                            // listed first under this one, so a retry once its family is back finds the row whenever the screens' listings land.
                            try await vault.holdForCopy(item)
                            try await vault.download(item.id, ref: item.ref, version: version, expectedVersionId: version == nil ? item.node.currentVersion?.id : nil,
                                                     to: copy.file, gate: copy.gate, progress: progress)
                        }
                    }
                    whole = true
                } catch is Offline.NotKept {}
            }
            // Nothing is handed on (the viewer, Send a copy, Open in) once its family was forgotten.
            try gate.check()
        } catch {
            // Asked for again, it goes on where it stopped.
            TemporaryCopies.brokeOff(copy)
            if version != nil { heard(error) }
            throw error
        }
        TemporaryCopies.brokeOff(nil)
        return copy
    }

    /* `work` with the ring on its file's row, and background time. */
    private func bring(_ item: NodeRef, _ work: @Sendable (@escaping @Sendable (Double) -> Void) async throws -> Void) async throws {
        let mine = UUID()
        (bringing[item], opening[item]) = (mine, 0)
        holdBackground()
        defer {
            if bringing[item] == mine { (bringing[item], opening[item]) = (nil, nil) }
            releaseBackground()
        }
        try await work { fraction in Task { @MainActor in if self.bringing[item] == mine { self.opening[item] = fraction } } }
    }

    /*
     * The row to open for one a list shows: the vault's, when that is newer. A list can be behind (a tag's page, a family
     * folder), and what is kept of the version it shows would open as if it were the current one.
     */
    func newest(_ item: Opened) async -> Opened {
        guard let held = await vault.item(item.ref), item.node.isOlder(than: held.node) else { return item }
        return held
    }

    /* What asking the server for `item`'s current version came to, when that is an error; it says whether it was reached. */
    func unanswered(_ item: Opened) async -> Error? {
        guard let version = item.node.currentVersion?.id else { return nil }
        do {
            _ = try await vault.api.versionURL(version, workspaceId: item.node.workspaceId)
            offline = false
            return nil
        } catch {
            if case DriveAPIError.transport = error { offline = true }
            return error
        }
    }

    /* The gate a copy of `item` is made under (FamilyCopyGate): a family folder's item's, else one that lets it through. */
    private func copyGate(_ item: Opened) -> FamilyCopyGate {
        vault.copyGate(familyWorkspace: isFamily(item) ? item.node.workspaceId : nil)
    }

    /* `otherwise`: what the person was doing, for an error with no words of its own (the drive refused). Said each time they do it. */
    func report(_ error: Error, otherwise words: String = ErrorWords.generic) {
        // Cancelled work (a view that went away, a request a newer one replaced) failed nobody: nothing to say.
        if ErrorWords.isCancellation(error) { return }
        // A late 401 of a session no longer in use (the same account signed in again meanwhile): nothing to say,
        // and never "signed out", whose Sign in would delete the session in use.
        if staleRefusal(error) { return }
        error_: do {
            if endsThisSession(error) { self.error = Self.sessionEnded; break error_ }
            // No network: say so at the top rather than interrupting; kept files still open.
            if case DriveAPIError.transport = error { offline = true; break error_ }
            if case AuthError.message(let text) = error, text == AuthError.unreachable { offline = true; break error_ }
            // The core's own sentence (a family folder's write rules among them), never an error's own description.
            let message = ErrorWords.say(error, otherwise: words) ?? words
            // The same failure from every list and every sync would put the alert back the moment
            // it is dismissed and lock the person out of the app (Account, Sign out): once a minute is enough.
            if words == ErrorWords.generic, let last = lastReported, last.message == message, Date().timeIntervalSince(last.at) < 60 { break error_ }
            lastReported = (message, Date())
            self.error = message
        }
    }

    /* A read of the drive the server refused: said in the place of what was to be drawn, never in an alert over an empty screen. */
    private func refusedDrive(_ error: Error) -> Bool {
        guard DriveAPIError.refusesDrive(error) else { return false }
        unloaded = true
        dropUnconfirmed()
        trashes[.mine] = nil
        // A read of the Trash already on its way says what was there before: it shows nothing when it lands.
        listingOrder.close("trash:\(TrashPlace.mine)")
        return true
    }

    private var lastReported: (message: String, at: Date)?
}
