import Foundation
import HushOSCore

/*
 * Taking in what came through this person's links that let people add files (docs/editable-links-design.md 3): looked for in
 * rounds, each file put into the folder its link is on, or set aside with why it can't be. What it asks through is
 * `TakingInParts`, so that what is asked of whom is tested without a drive (the web's lib/drive/taking-in.ts).
 */
public struct FolderAt: Hashable, Sendable {
    public let workspaceId: String
    public let folderId: String

    public init(workspaceId: String, folderId: String) {
        self.workspaceId = workspaceId.lowercased()
        self.folderId = folderId.lowercased()
    }
}

public struct AsideFile: Identifiable, Sendable {
    public enum Why: Equatable, Sendable {
        /* The link's keys don't open on this phone, which says nothing of the file. */
        case unopened
        /* Only a later HushOS can open it, which says nothing of the file either. */
        case later
        case damaged
        /* The file is fine, and the folder can't take it. */
        case folder
        /* Somebody can open the folder whom none of this account's devices noted: asked about first. */
        case seen([BackupOpener])
    }
    public let file: WaitingFile
    /* Where it goes, and the folder its link is on, whatever other one was chosen since. */
    public let at: FolderAt
    public let linkFolderId: String
    public let why: Why

    public var id: String { file.id }
    public var by: [BackupOpener] { if case .seen(let by) = why { by } else { [] } }

    /*
     * Those that are answered together: one folder's, for one reason, and where it is who can open it, for the very same
     * people. The key names all of that, whichever files there are.
     */
    public struct Group: Identifiable, Sendable {
        public let id: String
        public let files: [AsideFile]
        public var first: AsideFile { files[0] }
    }
    public static func groups(_ aside: [AsideFile]) -> [Group] {
        var order: [String] = []
        var groups: [String: [AsideFile]] = [:]
        for one in aside {
            let why = switch one.why { case .unopened: "unopened"; case .later: "later"; case .damaged: "damaged"; case .folder: "folder"; case .seen: "seen" }
            let key = ([why, one.at.folderId] + one.by.map(\.who).sorted()).joined(separator: " ")
            if groups[key] == nil { order.append(key) }
            groups[key, default: []].append(one)
        }
        return order.map { Group(id: $0, files: groups[$0] ?? []) }
    }
}

/* What a round asks through. */
@MainActor protocol TakingInParts: Sendable {
    /* The session the round began in is still the one here. */
    func stands() -> Bool
    func waiting(after: String?) async throws -> (page: WaitingPage, files: [WaitingFile])
    /* Whether this phone may add to that drive now. While it may not, what is for it waits unsaid. */
    func writable(_ workspaceId: String) async -> Bool
    func folder(_ at: FolderAt) async throws -> FolderForSent
    func openers(_ folder: NodeView) async throws -> [BackupOpener]
    /* False for a damaged one, and it throws where that couldn't be told. */
    func prove(_ file: WaitingFile) async throws -> Bool
    func takeIn(_ files: [(file: WaitingFile, name: String)], into folder: NodeView, audience: [String],
                beforeSend: @escaping @MainActor @Sendable () async throws -> Void) async throws -> [Vault.TakenIn]
    /* Files landed in it. */
    func landed(_ folder: NodeView) async
}

@MainActor @Observable
public final class TakingIn {
    /* What a file is called whose sender's page gave it no name an item may have. */
    public static let nameless = "Unnamed file"
    /* Read at once, each up to 8 MB. */
    private static let provenAtOnce = 3
    /* What the folder can't take, now or later; the rest is worth another try by itself. */
    private static let notThere: Set<String> = ["not-found", "frozen", "too-deep", "policy"]

    /* How many files are being added, by folder. */
    public private(set) var adding: [String: Int] = [:]
    public private(set) var aside: [AsideFile] = []

    /* What the person said, for as long as the app runs unlocked: where a file goes instead, and who may see what comes into a folder. */
    @ObservationIgnored private var instead: [String: FolderAt] = [:]
    @ObservationIgnored private var agreed: [String: Set<String>] = [:]
    @ObservationIgnored private var running: Task<Void, Error>?

    /* Whether the app is on screen. Leaving it ends the round that runs, and none begins until it is back; what wasn't sent stays for the next. */
    @ObservationIgnored public var inFront = true {
        didSet { if !inFront { running?.cancel() } }
    }

    public init() {}

    /* Of a folder: those for it, and those its links brought. */
    public func aside(in folderId: String) -> [AsideFile] {
        let id = folderId.lowercased()
        return aside.filter { $0.at.folderId == id || $0.linkFolderId == id }
    }
    public func adding(in folderId: String) -> Int { adding[folderId.lowercased()] ?? 0 }

    // MARK: What the person says

    /* Where these go at the next round. A folder of the drive they were sent to. */
    public func choose(_ files: [AsideFile], _ at: FolderAt) {
        for one in files where one.at.workspaceId == at.workspaceId { instead[one.id] = at }
    }
    /* Whoever these were set aside for may see what comes into their folder, which is where these go: not to one chosen before. */
    public func agree(_ files: [AsideFile]) {
        for one in files where !one.by.isEmpty {
            agreed[one.at.folderId, default: []].formUnion(one.by.map(\.who))
            instead[one.id] = one.at
        }
    }
    /* Deleted for good. */
    func gone(_ ids: Set<String>) { settled(ids) }
    /* What was for a family folder this phone let go of is nobody's to answer here. */
    public func keepOnly(_ holds: (String) -> Bool) { settled(Set(aside.filter { !holds($0.at.workspaceId) }.map(\.id))) }
    /* A lock or a sign-out. */
    public func forget() {
        running?.cancel()
        (instead, agreed, adding, aside, running) = ([:], [:], [:], [], nil)
    }

    private func setAside(_ files: [AsideFile]) {
        guard !files.isEmpty else { return }
        let ids = Set(files.map(\.id))
        aside = aside.filter { !ids.contains($0.id) } + files
    }
    private func settled(_ ids: Set<String>) {
        if aside.contains(where: { ids.contains($0.id) }) { aside.removeAll { ids.contains($0.id) } }
    }
    private func add(_ folderId: String, _ by: Int) {
        let count = (adding[folderId] ?? 0) + by
        adding[folderId] = count > 0 ? count : nil
    }

    // MARK: A round

    /* Looks through all that waits, once. One at a time: `asked` by the person, it waits for its turn, where a round of its own is skipped. */
    func round(_ parts: some TakingInParts, asked: Bool = false) async throws {
        while let running {
            guard asked else { return }
            _ = await running.result
            try Task.checkCancellation()
        }
        guard inFront else { return }
        let task = Task { try await look(parts) }
        running = task
        defer { if running == task { running = nil } }
        try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
    }

    private struct Sent {
        let file: WaitingFile
        let at: FolderAt
        let linkFolderId: String
        var id: String { file.id }
        func aside(_ why: AsideFile.Why) -> AsideFile { AsideFile(file: file, at: at, linkFolderId: linkFolderId, why: why) }
    }

    private func look(_ parts: some TakingInParts) async throws {
        var listed: Set<String> = []
        var after: String?
        repeat {
            let (page, waiting) = try await parts.waiting(after: after)
            guard parts.stands() else { return }
            let links = Dictionary(page.links.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            var order: [FolderAt] = []
            var places: [FolderAt: [Sent]] = [:]
            for file in waiting {
                // For a folder in the Trash it waits unsaid: until the folder is back, or is deleted for good, which deletes both.
                guard let link = links[file.file.linkId], link.trashed.isEmpty else { continue }
                listed.insert(file.id)
                let at = instead[file.id] ?? FolderAt(workspaceId: file.workspaceId, folderId: link.nodeId)
                if places[at] == nil { order.append(at) }
                places[at, default: []].append(Sent(file: file, at: at, linkFolderId: link.nodeId.lowercased()))
            }
            for at in order {
                await into(parts, at, places[at] ?? [])
                guard parts.stands() else { return }
                try Task.checkCancellation()
            }
            after = page.after
        } while after != nil
        // Taken in or deleted by another device.
        settled(Set(aside.map(\.id).filter { !listed.contains($0) }))
    }

    /* One folder's share of a page. */
    private func into(_ parts: some TakingInParts, _ at: FolderAt, _ files: [Sent]) async {
        // Not to be changed from here now: nothing is done with them, nor asked about them.
        guard await parts.writable(at.workspaceId) else { return settled(Set(files.map(\.id))) }
        guard parts.stands() else { return }
        let before = Dictionary(aside.map { ($0.id, $0.why) }, uniquingKeysWith: { first, _ in first })
        setAside(files.compactMap { one in
            switch one.file.opened {
            case .said: nil
            case .link: one.aside(.unopened)
            case .later: one.aside(.later)
            case .damaged: one.aside(.damaged)
            }
        })
        let sound = files.filter { $0.file.said != nil && before[$0.id] != .damaged }
        guard !sound.isEmpty else { return }
        // What was set aside before is tried again without a word.
        let fresh = sound.filter { before[$0.id] == nil }.count
        if fresh > 0 { add(at.folderId, fresh) }
        // No answer, or not now: at the next round.
        try? await take(parts, at, sound)
        if fresh > 0, parts.stands() { add(at.folderId, -fresh) }
    }

    private func take(_ parts: some TakingInParts, _ at: FolderAt, _ files: [Sent]) async throws {
        // Not one the person sent elsewhere since: the round they asked for takes it there.
        func still(_ one: Sent) -> Bool { (instead[one.id] ?? one.at) == at }
        func cantHold() { setAside(files.filter(still).map { $0.aside(.folder) }) }
        let there: FolderForSent
        do {
            there = try await parts.folder(at)
        } catch DriveAPIError.notFound(let message) {
            if parts.stands() { cantHold() }
            throw DriveAPIError.notFound(message)
        }
        guard parts.stands() else { return }
        guard there.opens, there.folder.frozen != true else { return cantHold() }

        let openers = try await parts.openers(there.folder)
        guard parts.stands() else { return }
        // Whoever the server lets in and none of this account's devices noted. The family whose folder it is, everyone knows.
        let by = openers.filter { $0.served && !$0.noted && !$0.who.hasPrefix("family:") && agreed[at.folderId]?.contains($0.who) != true }
        guard by.isEmpty else { return setAside(files.filter(still).map { $0.aside(.seen(by)) }) }

        var names = there.names
        var whole: [(one: Sent, name: String)] = []
        for one in try await proven(parts, files) {
            guard let name = try? checkName(name: UploadNames.freeName(one.file.said?.details.name ?? Self.nameless, among: names)) else {
                setAside([one.aside(.folder)])
                continue
            }
            names.append(name)
            whole.append((one, name))
        }
        guard !whole.isEmpty, parts.stands() else { return }
        let sending = whole.map(\.one)
        let answers = try await parts.takeIn(whole.map { ($0.one.file, $0.name) }, into: there.folder, audience: openers.filter(\.served).map(\.who)) { [self] in
            try Task.checkCancellation()
            guard parts.stands(), await parts.writable(at.workspaceId), sending.allSatisfy({ (instead[$0.id] ?? $0.at) == at }) else {
                throw DriveAPIError.stale("This changed meanwhile. Try again.")
            }
        }
        guard parts.stands() else { return }
        var done: Set<String> = []
        var refused: [AsideFile] = []
        for ((one, _), answer) in zip(whole, answers) {
            switch answer {
            case .done: done.insert(one.id)
            case .unsealed: refused.append(one.aside(.folder))
            case .refused(let code) where Self.notThere.contains(code): refused.append(one.aside(.folder))
            case .refused(code: "invalid"): refused.append(one.aside(.damaged))
            case .refused: break
            }
        }
        settled(done)
        setAside(refused)
        if answers.contains(.done(added: true)) { await parts.landed(there.folder) }
    }

    /* Those whose sizes hold; a damaged one is set aside, and one that couldn't be read waits. */
    private func proven(_ parts: some TakingInParts, _ files: [Sent]) async throws -> [Sent] {
        var verdicts: [String: Bool] = [:]
        for start in stride(from: 0, to: files.count, by: Self.provenAtOnce) {
            guard parts.stands() else { return [] }
            let some = files[start ..< min(start + Self.provenAtOnce, files.count)]
            await withTaskGroup(of: (String, Bool?).self) { group in
                for one in some { group.addTask { (one.id, try? await parts.prove(one.file)) } }
                for await (id, whole) in group { verdicts[id] = whole }
            }
        }
        try Task.checkCancellation()
        guard parts.stands() else { return [] }
        setAside(files.filter { verdicts[$0.id] == false }.map { $0.aside(.damaged) })
        return files.filter { verdicts[$0.id] == true }
    }
}

/* The rounds' parts over this account's vault. `current` is whether its session is still the one here, unlocked. */
@MainActor struct VaultTakingIn: TakingInParts {
    let vault: Vault
    let current: @MainActor () -> Bool
    let onLanded: @MainActor (NodeRef) async -> Void

    func stands() -> Bool { current() }
    func waiting(after: String?) async throws -> (page: WaitingPage, files: [WaitingFile]) { try await vault.waitingFiles(after: after) }
    func writable(_ workspaceId: String) async -> Bool { await vault.takesSent(workspaceId) }
    func folder(_ at: FolderAt) async throws -> FolderForSent { try await vault.folderForSent(at.folderId, in: at.workspaceId) }
    func openers(_ folder: NodeView) async throws -> [BackupOpener] { try await vault.openersOfSent(folder) }
    func prove(_ file: WaitingFile) async throws -> Bool { try await vault.proveWaiting(file) }
    func takeIn(_ files: [(file: WaitingFile, name: String)], into folder: NodeView, audience: [String],
                beforeSend: @escaping @MainActor @Sendable () async throws -> Void) async throws -> [Vault.TakenIn] {
        try await vault.takeIn(files, into: folder, audience: audience, beforeSend: beforeSend)
    }
    func landed(_ folder: NodeView) async { await onLanded(folder.ref) }
}

extension TakingIn {
    /* Looks once, where the server has such links at all. */
    public func round(_ vault: Vault, asked: Bool = false, current: @escaping @MainActor () -> Bool, landed: @escaping @MainActor (NodeRef) async -> Void) async throws {
        guard try await vault.addLinksOffered(), current() else { return }
        try await round(VaultTakingIn(vault: vault, current: current, onLanded: landed), asked: asked)
    }

    /*
     * Deletes these for good, one after another. Whether they may go is asked before each and again as its request leaves.
     * Nothing goes, nor is said, once the session is over.
     */
    public func delete(_ files: [AsideFile], _ vault: Vault, current: @escaping @MainActor () -> Bool) async throws {
        try await deleteEach(files, current: current, writable: { await vault.takesSent($0) }) { one, check in
            try await vault.deleteWaiting(one.file, beforeSend: check)
        }
    }

    func deleteEach(_ files: [AsideFile], current: @escaping @MainActor () -> Bool, writable: @escaping @MainActor (String) async -> Bool,
                    remove: @MainActor (AsideFile, @escaping @MainActor @Sendable () async throws -> Void) async throws -> Void) async throws {
        for one in files {
            let check: @MainActor @Sendable () async throws -> Void = {
                guard current(), await writable(one.at.workspaceId) else { throw FamilyWriteError.notOpen }
            }
            do {
                try await check()
                try await remove(one, check)
            } catch {
                guard current() else { return }
                throw error
            }
            guard current() else { return }
            gone([one.id])
        }
    }
}
