import HushOSKit
import SwiftUI

/* What looking for an item by its id alone came to. */
enum Sought {
    case here(Opened)
    case gone
    /* Not found, and somewhere it may be couldn't be read: why, where there are words for it. */
    case unanswered(String?)
}

/*
 * What a link or a notice names, looked for (Android's Following): its place in Files waits for it, and says why it can't
 * open yet. It is this session's and this screen's alone.
 */
@MainActor @Observable
final class Following {
    let link: AppLink
    fileprivate(set) var failed = false
    fileprivate(set) var words: String?
    fileprivate(set) var looking = false

    /* Whose session it came in: it opens nothing for anybody else. */
    let account: AccountOwner

    init(_ link: AppLink, for account: AccountOwner) {
        self.link = link
        self.account = account
    }

    func began() { looking = true }
    func ended(_ why: String?) { looking = false; failed = true; words = why }
    func again() { failed = false; words = nil }
}

/* The page of a link being looked for, pushed where its folder will be. */
struct FollowingRoute: Hashable {}

struct FollowingView: View {
    let following: Following
    let again: () -> Void

    var body: some View {
        Group {
            if following.failed {
                EmptyStateView(title: "This couldn’t be opened", message: following.words) {
                    Button("Try again", action: again).buttonStyle(PrimaryCapsuleStyle())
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

extension DriveStore {
    /*
     * An item by its id alone, wherever it is. Not found is no answer by itself: a family's folders are read only after the
     * drive's, and with no connection nothing new is. It is gone once the drive's changes were read just now, and every
     * family was checked and read to the end, and it still isn't there.
     */
    func seek(_ id: String, looking: () -> Void = {}) async -> Sought {
        guard let session = beginSession() else { return .unanswered(nil) }
        if let item = known(id) { return .here(item) }
        looking()
        if let item = await vault.openedItem(id) { return item.node.trashedAt == nil ? .here(item) : .gone }
        if let item = try? await vault.resolve(id), item.node.trashedAt == nil { return .here(item) }
        let answered = await sync(session: session)
        guard current(session) else { return .unanswered(nil) }
        if let item = known(id) { return .here(item) }
        if !answered { return .unanswered(offline ? FamilyWords.noAnswer : nil) }
        let unread = await familiesUnread(for: id, session: session)
        guard current(session) else { return .unanswered(nil) }
        if let item = known(id) { return .here(item) }
        if let item = await vault.openedItem(id), item.node.trashedAt == nil { return .here(item) }
        return unread.map { .unanswered($0) } ?? .gone
    }

    /*
     * Why this account's families can't say yet that they don't hold `id`, in words: nil once each was checked in this
     * session and its folders read to the end, or there is none.
     */
    private func familiesUnread(for id: String, session: Session) async -> String? {
        await refreshFamilies(session: session)
        guard familiesServed != false else { return nil }
        for summary in familyList ?? [] where summary.state == "active" {
            // A check already under way answers for this one.
            while familySyncing.contains(summary.id), current(session), !Task.isCancelled { try? await Task.sleep(for: .milliseconds(100)) }
            // One whose last check got no answer is asked once more now, however short ago that was.
            switch familyStates[summary.id] {
            case nil, .failed, .waiting, .unchecked: await refreshFamily(summary, session: session)
            case .accepted, .fork, .wiped: break
            }
            guard current(session), let state = familyStates[summary.id] else { return FamilyWords.noAnswer }
            switch state {
            case .wiped: continue
            // A folder whose keys didn't open here may hold it.
            case .accepted(let view): if !view.areas.allSatisfy(\.openable) { return FamilyWords.keyChangeWait }
            case .fork, .failed, .waiting, .unchecked: return FamilySync.checkProblem(state)
            }
        }
        guard familyList != nil else { return FamilyWords.noAnswer }
        let areas = familyShown.values.flatMap(\.areas).filter(\.openable).map(\.workspaceId)
        guard (try? await inSession(session, { await $0.readToEnd(areas, for: id) })) == true else { return FamilyWords.noAnswer }
        // What was read reaches the screens' own lists, whichever pass takes it there.
        await indexFamilies(session)
        while familyIndexing, current(session), !Task.isCancelled { try? await Task.sleep(for: .milliseconds(100)) }
        return nil
    }
}
