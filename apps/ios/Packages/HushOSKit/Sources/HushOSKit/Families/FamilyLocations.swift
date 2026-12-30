#if canImport(FileProvider)
import Foundation

/* A family of the account signed in, as an app says it that has no family screens of its own (the Mac's). */
public struct FamilyLocation: Equatable, Sendable, Identifiable {
    public enum State: Equatable, Sendable {
        /* Checked on this device: its folders have a location. */
        case ready
        /* Checked, and the system has no location of it: to be tried again. */
        case missing
        /* Accepted the invitation, and nobody has let them in yet. */
        case waiting
        /* Nothing checked the family yet: joining is done in an app that has its screens. */
        case joining
        /* Refused, with the words. Nothing of it opens. */
        case refused(String)
        /* No answer. What it had before stays as it is. */
        case unanswered
    }

    public let id: String
    public let name: String
    public let state: State

    public init(id: String, name: String, state: State) {
        self.id = id
        self.name = name
        self.state = state
    }
}

extension FamilySync {
    /*
     * Every family checked once, and a location added for each that checks out, as the iPhone's app does when it shows
     * one (`DriveStore.show`). A family that is refused or left loses its location in the check itself (`letGo`), and one
     * the server no longer lists is asked about by `listReconciling`. A server without families has none.
     */
    /* Throws when it was cut short: a list of some of them would read as having left the others. */
    public func locate() async throws -> [FamilyLocation] {
        let listed: [GroupSummary]
        let failed: [String: String]
        // What each check found is in its answer: nobody here reads the screens' queue, which would only grow.
        defer { _ = releases.take() }
        do {
            let found = try await listReconciling()
            (listed, failed) = (found.listed, found.failed)
        } catch let error as GroupsAPIError where (error.status == 404 || error.status == 501) && !Self.transient(error) {
            return []
        }
        return try await Self.inPass {
            var found: [FamilyLocation] = []
            for summary in listed {
                if let state = await locate(summary) { found.append(FamilyLocation(id: summary.id, name: summary.name, state: state)) }
                guard session.stands, !Task.isCancelled else { throw CancellationError() }
            }
            // Left, and what this Mac has of it couldn't all be taken away: said, and tried again next time.
            for (id, words) in failed.sorted(by: { $0.key < $1.key }) {
                found.append(FamilyLocation(id: id, name: families[id] ?? "A family you left", state: .refused(words)))
            }
            // Left out of the list and not let go of: the server still serves it, or didn't answer. Its location stands, and so does this.
            let owner = AccountOwner(vault.session)
            for (id, record) in ((try? filesDomains?.records.read()) ?? [:]).sorted(by: { $0.key < $1.key })
                where record.owner == owner && failed[id] == nil && !listed.contains(where: { $0.id.lowercased() == id }) {
                if await filesDomains?.located(id, owner: owner) == true { found.append(FamilyLocation(id: id, name: record.name, state: .ready)) }
            }
            return found
        }
    }

    /* Nil: not in it any more. */
    private func locate(_ summary: GroupSummary) async -> FamilyLocation.State? {
        let revised = await syncRevised(summary)
        switch revised.state {
        case .accepted(let view):
            // With the generation the check began at: one let go of meanwhile, in any process, is never added back.
            await filesDomains?.accepted(summary.id, name: summary.name, workspaces: view.areas.map(\.workspaceId), owner: AccountOwner(vault.session),
                                         observed: revised.filesGeneration, session: session, signedIn: vault.session).value
            return await filesDomains?.located(summary.id, owner: AccountOwner(vault.session)) == true ? .ready : .missing
        case .waiting: return .waiting
        case .unchecked: return .joining
        case .wiped: return nil
        case .fork: return .refused("This family looks different on this Mac. Check it on the web.")
        case .failed(_, .noAnswer), .failed(_, .session), .failed(_, .outdated): return .unanswered
        case .failed(let words, _): return .refused(words)
        }
    }
}
#endif
