import Foundation
import HushOSCore

/*
 * Making and managing this account's links that let people add files (docs/editable-links-design.md 7 and 8). A link's
 * record is sealed under the settings key, so any of its maker's devices can show its address, change it, and open what was
 * sent through it; the folder's own key is no part of it.
 */

/* What a link's maker chooses. */
public struct AddLinkChoices: Sendable, Equatable {
    /* Shown to whoever opens it; empty for none. */
    public var title: String
    public var password: String?
    /* Bytes; nil for no limit of its own. */
    public var spaceLimit: UInt64?
    public var expiresAt: Date

    public init(title: String, password: String?, spaceLimit: UInt64?, expiresAt: Date) {
        (self.title, self.password, self.spaceLimit, self.expiresAt) = (title, password, spaceLimit, expiresAt)
    }
}

/* What is changed about one; what is left out stays. A new password ends every page that is open, and the address stays. */
public struct AddLinkChange: Sendable, Equatable {
    public enum Change<Value: Sendable & Equatable>: Sendable, Equatable { case keep, to(Value) }
    public var title: Change<String> = .keep
    public var password: Change<String?> = .keep
    public var spaceLimit: Change<UInt64?> = .keep
    public var expiresAt: Change<Date> = .keep

    public init() {}
    public var changesNothing: Bool { self == AddLinkChange() }
}

/* A link with its title as this account opens it: empty for none, nil for one that isn't its own or doesn't open here. */
public struct TitledAddLink: Sendable, Hashable, Identifiable {
    public let link: AddLinkView
    public let title: String?
    public var id: String { link.id }

    public init(link: AddLinkView, title: String?) { (self.link, self.title) = (link, title) }
}

public struct FolderAddLinks: Sendable, Equatable {
    public var links: [TitledAddLink]
    public var undo: [AddLinkUndo]

    public init(links: [TitledAddLink] = [], undo: [AddLinkUndo] = []) { (self.links, self.undo) = (links, undo) }
}

/* One this account made, with its folder, for By me: `folder` is nil where it doesn't open here. */
public struct MyAddLinkEntry: Sendable, Identifiable {
    public let titled: TitledAddLink
    public let node: NodeView
    public let folder: Opened?
    public var id: String { titled.id }
}

extension Vault {
    /* Whether the server offers them: one that has never heard of the question doesn't. Throws where it hasn't said: a link made then would be one to view. */
    public func addLinksOffered() async throws -> Bool {
        do { return try await api.capabilities().addLinks == true } catch DriveAPIError.notFound { return false } catch DriveAPIError.server(501, _) { return false }
    }

    // MARK: Looking

    /* A folder's live links, and what each it has or had could undo. */
    public func addLinks(of folder: Opened) async throws -> FolderAddLinks {
        let served = try await api.addLinks(of: folder.id, workspaceId: folder.node.workspaceId)
        return FolderAddLinks(links: await titled(served.links.map { ($0, folder.node.workspaceId) }), undo: served.undo)
    }

    public func myAddLinks() async throws -> [MyAddLinkEntry] {
        let rows = try await api.myAddLinks()
        let titles = await titled(rows.map { ($0.link, $0.node.workspaceId) })
        // Not opened yet since the app started: in its drive, under the folders above it, which are asked for only where they aren't open either.
        // Once the server doesn't answer, nothing more is asked for the other rows: the list waits once.
        var asks = true
        for node in rows.map(\.node) where item(node.ref) == nil && (try? open(node)) == nil && asks {
            do {
                // This account's own drive, which its top folder opens under.
                asks = false
                _ = try await loadWorkspace()
                asks = true
                if let parent = node.parentId { try await openFolderChain(parent, in: node.workspaceId) }
                try open(node)
            } catch { if Offline.isUnreachable(error) { asks = false } }
        }
        return zip(rows, titles).map { row, titled in MyAddLinkEntry(titled: titled, node: row.node, folder: item(row.node.ref)) }
    }

    /* Titles that can't be opened leave the links all the same: they are there. */
    private func titled(_ links: [(link: AddLinkView, workspaceId: String)]) async -> [TitledAddLink] {
        let own = links.contains { $0.link.maker != nil }
        let key = own ? try? await marksKey(kept: nil, create: false)?.key : nil
        return links.map { link, workspaceId in
            guard let key, let maker = link.maker, let at = try? mine(link, in: workspaceId) else { return TitledAddLink(link: link, title: nil) }
            return TitledAddLink(link: link, title: try? addLinkTitle(link: at, settingsKey: key, title: maker.title))
        }
    }

    /* One of this account's own, as the core opens it. */
    private func mine(_ link: AddLinkView, in workspaceId: String) throws -> MyAddLink {
        guard let maker = link.maker else { throw DriveAPIError.forbidden("Only whoever made this link can change it.") }
        return MyAddLink(userId: session.userId, workspaceId: workspaceId.lowercased(), nodeId: link.nodeId.lowercased(), linkId: link.id.lowercased(),
                         generation: maker.generation, record: maker.record)
    }

    public nonisolated func isMe(_ userId: String) -> Bool { userId.lowercased() == session.userId.lowercased() }
    public nonisolated func shareRights(inFamily: Bool, manager: Bool) -> ShareRights { ShareRights(me: session.userId, inFamily: inFamily, manager: manager) }

    private func linksKey(create: Bool) async throws -> Data {
        guard let key = try await marksKey(kept: nil, create: create)?.key else { throw DriveAPIError.server(500, "Your settings key couldn’t be read. Try again.") }
        return key
    }

    /* The whole address of one of this account's own. */
    public func addLinkURL(_ link: AddLinkView, in workspaceId: String) async throws -> URL {
        let text = try HushOSCore.addLinkUrl(link: try mine(link, in: workspaceId), settingsKey: try await linksKey(create: false), origin: session.origin)
        guard let url = URL(string: text) else { throw DriveAPIError.server(500, "Bad link URL") }
        return url
    }

    // MARK: Making and changing

    public func createAddLink(for folder: Opened, _ choices: AddLinkChoices) async throws -> (link: AddLinkView, url: URL) {
        let key = try await linksKey(create: true)
        let workspaceId = folder.node.workspaceId
        // It says whose folder this is, which the address names.
        try await prepareLedger()
        return try await writing {
            _ = try await familyTarget(workspaceId)
            let id = try mint(.link, in: workspaceId)
            let made = try areaLedger.addLinkCreate(userId: session.userId, workspaceId: workspaceId.lowercased(), nodeId: folder.id.lowercased(), linkId: id.id.lowercased(),
                                                    settingsKey: key, password: choices.password, title: choices.title, links: nil)
            guard let url = URL(string: try addPageUrl(origin: session.origin, token: made.token, secret: made.secret)) else {
                throw DriveAPIError.server(500, "Bad link URL")
            }
            var body = Self.wire(made.seal)
            body["workspaceId"] = workspaceId
            body["linkId"] = id.id
            body["linkIdSeed"] = id.seed
            body["token"] = made.token
            body["spaceLimit"] = choices.spaceLimit.map { String($0) } as Any? ?? NSNull()
            body["expiresAt"] = Self.end(choices.expiresAt)
            try await sendingIntoFamily(workspaceId)
            try Task.checkCancellation()
            // Its answer is waited for even when the sheet is gone: the link is there.
            return (try await api.createAddLink(nodeId: folder.id, body: body, kept: DriveAPI.Dispatch()), url)
        }
    }

    public func updateAddLink(_ link: AddLinkView, in workspaceId: String, _ change: AddLinkChange) async throws -> AddLinkView {
        do {
            return try await sendAddLinkChange(link, in: workspaceId, change)
        } catch let refused as DriveAPIError {
            // A new password seals the title again: another device's newer one is read first, and nothing else that changed.
            guard case .stale = refused, let now = try await api.addLinks(of: link.nodeId, workspaceId: workspaceId).links.first(where: { $0.id == link.id }),
                  now.maker?.generation == link.maker?.generation, now.maker?.title != link.maker?.title else { throw refused }
            return try await sendAddLinkChange(now, in: workspaceId, change)
        }
    }

    private func sendAddLinkChange(_ link: AddLinkView, in workspaceId: String, _ change: AddLinkChange) async throws -> AddLinkView {
        let at = try mine(link, in: workspaceId)
        let sealedTitle = link.maker?.title ?? ""
        let key = change.password == .keep && change.title == .keep ? Data() : try await linksKey(create: false)
        return try await writing {
            var body: [String: Any] = ["workspaceId": workspaceId, "generation": at.generation]
            let title: String? = if case .to(let title) = change.title { title } else { nil }
            if case .to(let password) = change.password {
                body["seal"] = Self.wire(try addLinkReseal(link: at, settingsKey: key, password: password, title: title, sealedTitle: sealedTitle))
                // Held to the title it kept: one changed since is read first, never put back.
                if title == nil { body["titleWas"] = sealedTitle }
            } else if let title {
                body["title"] = try addLinkRetitle(link: at, settingsKey: key, title: title)
            }
            if case .to(let bytes) = change.spaceLimit { body["spaceLimit"] = bytes.map { String($0) } as Any? ?? NSNull() }
            if case .to(let end) = change.expiresAt { body["expiresAt"] = Self.end(end) }
            _ = try await familyTarget(workspaceId)
            try await sendingIntoFamily(workspaceId)
            return try await api.updateAddLink(link.id, body: body)
        }
    }

    private nonisolated static func end(_ date: Date) -> String { ISO8601DateFormatter().string(from: date) }

    private nonisolated static func wire(_ seal: AddLinkSeal) -> [String: Any] {
        ["salt": seal.salt, "box": seal.keyBox, "title": seal.title, "makerRecord": seal.makerRecord, "passHash": seal.passHash, "hasPassword": seal.hasPassword]
    }

    // MARK: Ending

    public func stopAddLink(_ linkId: String, in workspaceId: String) async throws {
        try await writing {
            _ = try await familyTarget(workspaceId)
            try await api.stopAddLink(linkId, workspaceId: workspaceId)
        }
    }

    /* Turns it off, deletes what waits and moves what is still the link's alone to the Trash. How many went there. */
    @discardableResult
    public func undoAddLink(_ undo: AddLinkUndo, in workspaceId: String) async throws -> Int {
        try await writing {
            _ = try await familyTarget(workspaceId)
            try await sendingIntoFamily(workspaceId)
            return try await api.undoAddLink(undo.linkId, workspaceId: workspaceId, waitingUntil: undo.waitingUntil)
        }
    }
}
