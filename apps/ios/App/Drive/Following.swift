import HushOSKit
import SwiftUI

/* Where an item is, by its id alone. */
enum Sought {
    /* Live, and so is each folder down to it (`in`, the top one first): a family's or a share's own top folder is among them. */
    case here(Opened, in: [Opened])
    /* In the Trash, or in a folder that is. */
    case trashed
    /* In nothing this account can open, which the server's answers since the tap say for certain. */
    case nowhere
    /* In nothing it can look through, while somebody shares a folder with it: what is in one is listed only as it is opened. */
    case maybeShared
    /* Not found, or not whole, and that is all that can be said: why, where there are words for it. */
    case unknown(String?)
}

/*
 * What a link or a notice names, looked for (Android's Following): its place in Files waits for it, and says why it can't
 * open yet. It is this session's and this screen's alone, and holds nothing of what was found.
 */
@MainActor @Observable
final class Following {
    let link: AppLink
    /* When it was tapped: only what the server was asked after that says it is gone. */
    let since: ContinuousClock.Instant
    /* Whose session it came in: it opens nothing for anybody else. */
    let account: AccountOwner
    private(set) var failed = false
    private(set) var words: String?
    /* Not found where this phone can look, and maybe in what others share: Shared is where to go on, and looking again tells no more. */
    private(set) var maybeShared = false
    private(set) var looking = false
    /* Whether it has a page in Files, and whether an answer came while that page was off screen: asked again as it appears. */
    @ObservationIgnored private(set) var paged = false
    @ObservationIgnored private(set) var answered = false
    @ObservationIgnored private(set) var attempt = 0

    init(_ link: AppLink, since: ContinuousClock.Instant, for account: AccountOwner) {
        self.link = link
        self.since = since
        self.account = account
    }

    /* Looked for, this time: a time begun before says nothing any more. */
    func begin() -> Int {
        attempt += 1
        looking = true
        answered = false
        return attempt
    }
    func page() { paged = true }
    func ended(_ why: String?, maybeShared: Bool = false) { looking = false; failed = true; words = why; self.maybeShared = maybeShared }
    func waits() { looking = false; answered = true }
    func again() { failed = false; words = nil; maybeShared = false }
}

/* The page of a link being looked for, pushed where its folder will be. */
struct FollowingRoute: Hashable {}

struct FollowingView: View {
    let following: Following
    let again: () -> Void
    let shared: () -> Void

    var body: some View {
        Group {
            if following.maybeShared {
                EmptyStateView(title: "This couldn’t be found") {
                    Button("Open Shared with me", action: shared).buttonStyle(PrimaryCapsuleStyle())
                }
            } else if following.failed {
                EmptyStateView(title: "This couldn’t be opened", message: following.words) {
                    Button("Try again", action: again).buttonStyle(PrimaryCapsuleStyle()).disabled(following.looking)
                }
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Alpine.ground)
        .navigationBarTitleDisplayMode(.inline)
    }
}

/* Work one at a time, for whoever needs it done: `wait` until the one under way is `over`, which it always is, however it ends. */
@MainActor
final class Turn {
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func wait() async { await withCheckedContinuation { waiting.append($0) } }

    func over() {
        let woken = waiting
        waiting = []
        for one in woken { one.resume() }
    }
}

extension DriveStore {
    /*
     * The one answer to where an item is. What this phone holds says that it is here or in the Trash, never that it is
     * nowhere: a family's folders are read only after the drive's, and with no connection nothing new is. It is nowhere once
     * the server gave the drive's changes, the families, each one's folders and what is in them, all asked for after `since`,
     * and it still isn't there, with no folder of somebody else's it could be in. `folder`: where the link says it is.
     * `drive`: the only one it is looked for in, where that is known.
     * `looking`: told once that takes asking.
     */
    func seek(_ id: String, in folder: Opened? = nil, of drive: String? = nil, since: ContinuousClock.Instant, looking: () -> Void = {}) async -> Sought {
        guard let session = beginSession() else { return .unknown(nil) }
        if let found = await held(id, of: drive, asking: false) { return found }
        guard current(session) else { return .unknown(nil) }
        looking()
        // What is in a folder somebody shares, only the folder's own listing says.
        if let folder, owner(of: folder) == .shared {
            let at = folder.ref
            let named: Bool
            do {
                guard let found = try await inSession(session, { try await $0.listChildren(of: at.nodeId, in: at.workspaceId).children.contains { $0.id == id } }) else { return .unknown(nil) }
                named = found
            } catch { return .unknown(current(session) ? ErrorWords.say(error) : nil) }
            if current(session), let found = await held(id, of: drive, asking: false) { return found }
            // There, and not opening.
            if named || !current(session) { return .unknown(nil) }
        }
        let answered = await sync(session: session)
        if current(session), let found = await held(id, of: drive) { return found }
        guard current(session) else { return .unknown(nil) }
        if !answered { return .unknown(offline ? FamilyWords.noAnswer : nil) }
        let unread = await familiesUnread(for: id, since: since, session: session)
        if current(session), let found = await held(id, of: drive) { return found }
        guard current(session) else { return .unknown(nil) }
        if let unread { return .unknown(unread) }
        // It is here, under a folder that isn't, or doesn't open.
        if await row(id, in: drive) != nil { return .unknown(nil) }
        if await vault.holdsClosed(id) { return .unknown(nil) }
        await refreshMounts()
        if current(session), let found = await held(id, of: drive) { return found }
        guard current(session) else { return .unknown(nil) }
        // No list asked for since the tap came: which shares there are can't be told.
        guard let asked = mountsAsked, asked >= since else { return .unknown(mountsError) }
        return mounts.contains { $0.share.node.isFolder || $0.share.node.id == id } ? .maybeShared : .nowhere
    }

    /*
     * An item from what this phone holds, with the folders above it: nil when it, or a folder it must be in, isn't here.
     * `asking`: a row it doesn't hold may be looked for in its folder's listing, which asks the server.
     */
    private func held(_ id: String, of drive: String?, asking: Bool = true) async -> Sought? {
        guard let item = await row(id, in: drive, asking: asking), await !vault.unplaced(item.ref) else { return nil }
        // Taken away or in the Trash, itself or with a folder above it: a folder that isn't here any more ends no share's path.
        switch await vault.standing(of: item.ref) {
        case .held, .removed: return .trashed
        case .live, .absent: break
        }
        var (above, lowest): ([Opened], Opened) = ([], item)
        while lowest.node.trashedAt == nil {
            guard let folder = lowest.node.parentId, folder != rootId, above.count < 256 else { return .here(item, in: above) }
            guard let held = await row(folder, in: item.node.workspaceId, asking: asking) else {
                // Above what somebody shared there is nothing for this account to find.
                return owner(of: item) == .shared ? .here(item, in: above) : nil
            }
            above.insert(held, at: 0)
            lowest = held
        }
        return .trashed
    }

    private func row(_ id: String, in workspace: String? = nil, asking: Bool = true) async -> Opened? {
        func fits(_ row: Opened) -> Bool { workspace == nil || row.node.workspaceId.lowercased() == workspace?.lowercased() }
        if let row = known(id), fits(row) { return row }
        if let workspace, let row = await vault.item(NodeRef(workspaceId: workspace, nodeId: id)) { return row }
        if let row = await vault.openedItem(id), fits(row) { return row }
        if asking, let row = try? await vault.resolve(id), fits(row) { return row }
        return nil
    }

    /*
     * Why this account's families can't say that they don't hold `id`, in words: nil once the server listed them, each was
     * checked and its folders were read to the end, all since `since`, or there is none.
     */
    private func familiesUnread(for id: String, since: ContinuousClock.Instant, session: Session) async -> String? {
        // One that began after the tap (the app's own start asks too) is waited for, not asked beside.
        while let asked = familyListAsked, asked >= since, current(session) { await familyListTurn.wait() }
        if familyListing.map({ $0.asked < since || $0.unsettled }) ?? true { _ = await listFamilies(session) }
        // One this phone knows that the server neither lists nor says is over may hold it.
        guard current(session), let listing = familyListing, listing.asked >= since, !listing.unsettled else { return FamilyWords.noAnswer }
        // Not served any more: one that was open may hold it all the same.
        if familiesServed == false { return familyStates.values.filter { $0 != .wiped }.lazy.compactMap(FamilySync.checkProblem).first }
        for summary in familyList ?? [] where summary.state == "active" {
            while familySyncing.contains(summary.id), current(session) { await familySyncTurn.wait() }
            var checked: Bool { familyAsked[summary.id].map { $0 >= since } ?? false }
            switch familyStates[summary.id] {
            // One whose last check got no answer is asked once more now, however short ago that was.
            case nil, .failed, .waiting, .unchecked: await refreshFamily(summary, session: session)
            case .accepted, .fork, .wiped: if !checked { await refreshFamily(summary, session: session) }
            }
            guard current(session), checked, let state = familyStates[summary.id] else { return FamilyWords.noAnswer }
            switch state {
            case .wiped: continue
            // A folder whose keys didn't open here may hold it.
            case .accepted(let view): if !view.areas.allSatisfy(\.openable) { return FamilyWords.keyChangeWait }
            case .fork, .failed, .waiting, .unchecked: return FamilySync.checkProblem(state) ?? FamilyWords.noAnswer
            }
        }
        return await familiesRead(for: id, since: since, session: session) ? nil : FamilyWords.noAnswer
    }

    /* Whether the pass that fills search and Recent read every family folder since `since`: the one under way, or one more. */
    private func familiesRead(for id: String, since: ContinuousClock.Instant, session: Session) async -> Bool {
        for turn in 0 ... 2 {
            let areas = familyShown.values.flatMap(\.areas).filter(\.openable).map(\.workspaceId)
            if (try? await inSession(session, { await $0.areasRead(areas, since: since, for: id) })) == true { return true }
            guard turn < 2, current(session) else { break }
            if familyIndexing {
                // The one under way may have begun before the last family was checked.
                familyIndexAgain = familyIndexAgain || turn > 0
                await familyIndexTurn.wait()
            } else { await indexFamilies(session, driveAnswered: true) }
        }
        return false
    }
}
