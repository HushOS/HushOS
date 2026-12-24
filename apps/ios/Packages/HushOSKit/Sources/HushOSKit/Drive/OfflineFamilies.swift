import Foundation

/*
 * What is kept on this phone from a family's folders: recorded as that family's (`groupId`), its
 * bytes in a folder of the family's own (`kept/family/<family>/<folder>/<file>/<version>`, KeptPlace),
 * and gone with the family. This account removed, gone by itself, or the family ended: FamilySync.wipe
 * removes it, in whichever process found out. One folder the family no longer has: the check that
 * found so, once it ended accepted. Nothing else deletes it for them: a check with no answer or a
 * refusal leaves every copy where it is, opening from On this phone.
 *
 * One journal for both (`Going`): written before the core forgets the family and before the first
 * file goes (`begin`), struck out only once no record and no byte is left (`finish`). From the moment
 * it is written what it names is on no list. One cut short, or that couldn't have the lock, is
 * finished at the next start or look (`finishRemovals`), without the network. It moves the mark of
 * what goes, which a copy on its way carries from when it was asked for and an open zip from when it
 * was opened: both are asked again, in any process.
 *
 * A removal, and a copy being recorded, act only for the account and session signed in on the phone
 * now, asked under the lock (`acting`): the Files extension's late answer for the last account takes
 * nothing of the next one's.
 */
extension Offline {
    /* What a removal took, to be said once, whichever process found it. */
    public struct Removal: Codable, Sendable, Equatable {
        /* The family's name, when this phone knew it. */
        public let family: String?
        /* The first thing kept, named when it was the only one. */
        public let name: String
        /* Folders, and files kept on their own: a folder's files are counted with it. */
        public let count: Int

        public init(family: String?, name: String, count: Int) {
            self.family = family
            self.name = name
            self.count = count
        }

        public var words: String {
            let left = "you’re no longer in \(family ?? "the family")."
            return count == 1 ? "“\(name)” was removed from this phone: \(left)" : "\(count) files and folders were removed from this phone: \(left)"
        }
    }

    /* One removal begun and not finished: a whole family, or one folder of it. */
    struct Going: Codable, Equatable {
        let groupId: String
        var workspaceId: String?
        /* Whose removal it is: another account's is never finished over this one's files. */
        let owner: AccountOwner
        /* What is said once it is done: as it was found, not as what is left of it. */
        var notice: Removal?

        func takes(_ at: KeptID) -> Bool { at.groupId == groupId && (workspaceId == nil || workspaceId == at.workspaceId) }
        func isSame(_ other: Going) -> Bool { groupId == other.groupId && workspaceId == other.workspaceId }
    }

    struct Families: Codable, Equatable {
        /* By family, and by folder: a new value each time what was kept from it was let go of. */
        var marks: [String: String] = [:]
        /* Each family's name as it was last known. */
        var names: [String: String] = [:]
        var going: [Going] = []
        /* Families this person is leaving from this phone: what goes with one is not news. */
        var left: Set<String> = []
        /* Removals done and not said yet. */
        var removed: [Removal] = []
    }

    /* Where an earlier version kept it, among the lists. */
    static let familiesFile = "offline-families.json"

    /*
     * Apart from what is kept and the lists of it, which are still the last account's while they are owed (KeptOwed): what this
     * account lets go of meanwhile is noted all the same. It says whose it is, so one that a sign-out couldn't delete says nothing to the next.
     */
    struct FamiliesFile: Sendable {
        static let path = "local/kept-families.json"
        /* The app group's folder, or a test's own. */
        let root: URL

        private struct Owned: Codable {
            var owner: AccountOwner?
            var families: Families
        }

        private var file: URL { root.appendingPathComponent(Self.path) }
        private var earlier: URL { root.appendingPathComponent("state/\(Offline.familiesFile)") }
        private var owed: Bool { KeptOwed(root: root).stands }

        /* Throws when it is there and can't be read. */
        func read() throws -> Families {
            func bytes(_ url: URL) throws -> Data? {
                do { return try Data(contentsOf: url) } catch CocoaError.fileReadNoSuchFile { return nil }
            }
            if let data = try bytes(file) {
                guard let found = try? JSONDecoder().decode(Owned.self, from: data), found.owner == AccountStore.owner(in: root) else { return Families() }
                return found.families
            }
            guard !owed, let data = try bytes(earlier) else { return Families() }
            return (try? JSONDecoder().decode(Families.self, from: data)) ?? Families()
        }

        func write(_ families: Families) -> Bool {
            let folder = file.deletingLastPathComponent()
            guard Unbacked.write(Owned(owner: AccountStore.owner(in: root), families: families), file.lastPathComponent, in: folder) else { return false }
            if !owed { _ = KeptOwed.delete(earlier) }
            return true
        }
    }

    static var journal: FamiliesFile { FamiliesFile(root: home ?? Unbacked.group) }

    static func families() -> Families { (try? journal.read()) ?? Families() }

    /* False when it couldn't be held or written. */
    @discardableResult
    private static func update(_ change: (inout Families) -> Void) -> Bool {
        changing { () -> Bool in
            guard let before = try? journal.read() else { return false }
            var after = before
            change(&after)
            return after == before || journal.write(after)
        } ?? false
    }

    /* The lists couldn't be held or written (another process at them): nothing is decided, asked again. */
    struct KeepLater: Error {}
    /* What the copy was for is gone (the family, the folder, the session): it is for nobody. */
    struct KeepEnded: Error {}

    /* `body` under the lock while `session` is the one signed in on this phone: KeepLater without the lock or an answer, KeepEnded for another's. */
    @discardableResult
    static func acting<T>(for session: SharedKeychain.Session, _ body: () throws -> T) throws -> T {
        let done = try changing { () throws -> T in
            if let test = Auth.testSession {
                guard test == session else { throw KeepEnded() }
                return try body()
            }
            switch SharedKeychain.sessionLookup {
            case .failed: throw KeepLater()
            case .read(let signedIn): guard signedIn == session else { throw KeepEnded() }
            }
            return try body()
        }
        guard let done else { throw KeepLater() }
        return done
    }

    /* Everything a family's copies are under. */
    static func familyFolder(_ groupId: String) -> URL {
        root().appendingPathComponent("family", isDirectory: true).appendingPathComponent(component(groupId).lowercased(), isDirectory: true)
    }

    private static func place(of going: Going) -> URL {
        let family = familyFolder(going.groupId)
        return going.workspaceId.map { family.appendingPathComponent(component($0).lowercased(), isDirectory: true) } ?? family
    }

    /* What is being removed is on no list, whatever of it is still on the disk. */
    static func standing<T>(_ list: [T], _ at: (T) -> KeptID) -> [T] {
        guard list.contains(where: { at($0).groupId != nil }) else { return list }
        let going = families().going
        return going.isEmpty ? list : list.filter { kept in !going.contains { $0.takes(at(kept)) } }
    }

    static func isGoing(_ at: KeptID) -> Bool { at.groupId != nil && families().going.contains { $0.takes(at) } }

    /* The families anything is kept from. */
    static func keptFamilies() -> Set<String> { Set(entries().compactMap(\.groupId) + keptFolders().compactMap(\.groupId)) }

    /* Whether anything is kept from this family. */
    public static func keeps(family groupId: String) -> Bool { keptFamilies().contains(groupId.lowercased()) }

    /* The family folders anything is kept from, lowercase. */
    static func workspaces(ofFamily groupId: String) -> Set<String> {
        let group = groupId.lowercased()
        return Set((entries().filter { $0.groupId == group }.compactMap(\.workspaceId) + keptFolders().filter { $0.groupId == group }.map(\.workspaceId))
            .map { $0.lowercased() })
    }

    /* What a copy on its way carries: moved by every removal of the family or of that folder, so a late copy is told. */
    public static func mark(family groupId: String, workspace: String) -> String { mark(families(), groupId, workspace) }

    private static func mark(_ state: Families, _ groupId: String, _ workspace: String) -> String {
        "\(state.marks[groupId.lowercased()] ?? "")|\(state.marks[workspace.lowercased()] ?? "")"
    }

    /* The same held by an open zip, which asks from any thread: where the marks are, and what they said as it was opened. */
    struct Hold: Sendable {
        let groupId: String
        let workspaceId: String
        let mark: String
        private let file: FamiliesFile

        init(family groupId: String, workspace: String) {
            (self.groupId, workspaceId, mark) = (groupId, workspace, Offline.mark(family: groupId, workspace: workspace))
            file = Offline.journal
        }

        /* Nothing let go of what it was opened from since. The file goes only with the account. */
        var stands: Bool {
            Offline.mark((try? file.read()) ?? Families(), groupId, workspaceId) == mark
        }
    }

    /*
     * `open` (the copy's file) and what it is held to, taken in one hold of the lock: a removal noted before
     * is refused, with its file still there or not, and one after moves the mark it is held to.
     */
    static func opening<T>(family groupId: String, workspace: String, _ open: () throws -> T) throws -> (opened: T, hold: Hold) {
        guard let done = try changing({ () throws -> (T, Hold) in
            if isGoing(KeptID(id: "", workspaceId: workspace, family: groupId)) { throw KeepEnded() }
            return (try open(), Hold(family: groupId, workspace: workspace))
        }) else { throw KeepLater() }
        return done
    }

    /*
     * The family's name, for the notice: kept here because a family that went is no longer listed by name. Only for the
     * account signed in now, and, learned for a `keep` on its way, while nothing let go of what it was asked for.
     */
    static func note(family groupId: String, name: String?, for session: SharedKeychain.Session, keep: FamilyKeep? = nil) {
        guard let name, !name.isEmpty, families().names[groupId.lowercased()] != name else { return }
        _ = try? acting(for: session) { if keep?.stands != false { update { $0.names[groupId.lowercased()] = name } } }
    }

    /*
     * This person asked to leave from this phone (`true`, before it is sent: another process may hear of
     * it first), or is in the family after all: what goes with it isn't said, or is.
     */
    static func leaving(family groupId: String, _ leaving: Bool) {
        let group = groupId.lowercased()
        guard families().left.contains(group) != leaving else { return }
        update { if leaving { $0.left.insert(group) } else { $0.left.remove(group) } }
    }

    // MARK: A copy on its way

    /* Only while nothing removed the family or the folder since the keep was asked for (`mark`). */
    static func stillKept(_ at: KeptID, mark: String, for session: SharedKeychain.Session) throws {
        try acting(for: session) { try check(at, mark) }
    }

    private static func check(_ at: KeptID, _ mark: String) throws {
        guard let groupId = at.groupId, let workspaceId = at.workspaceId, self.mark(family: groupId, workspace: workspaceId) == mark else { throw KeepEnded() }
        if isGoing(at) { throw KeepLater() }
    }

    /*
     * A family's file that was put in its place, recorded: while its mark and its session stand, and the
     * folder it comes with is still kept.
     */
    static func rememberFamily(_ item: Opened, family groupId: String, folder: String?, mark: String, for session: SharedKeychain.Session) throws {
        try acting(for: session) {
            let at = KeptID(item, family: groupId)
            try check(at, mark)
            if let folder, !isFolderKept(KeptID(id: folder, workspaceId: at.workspaceId, family: groupId)) { throw KeepEnded() }
            // Removed from this phone while it came down: it went with that.
            guard isSealed(item, family: groupId) else { throw KeepEnded() }
            guard remember(item, folder: folder, family: groupId) else { throw KeepLater() }
        }
    }

    // MARK: Removing

    /*
     * The journal's first line, before anything is let go of: the family, or one of its folders, is on no
     * list from here on, and no copy of it is recorded. Throws when it isn't on the disk (nothing may go
     * yet) or the session isn't the phone's.
     */
    static func begin(_ groupId: String, folder workspaceId: String? = nil, name: String? = nil, for session: SharedKeychain.Session) throws {
        try acting(for: session) {
            guard var state = try? journal.read() else { throw KeepLater() }
            var going = Going(groupId: groupId.lowercased(), workspaceId: workspaceId?.lowercased(), owner: AccountOwner(session))
            guard !state.going.contains(where: { $0.isSame(going) }) else { return }
            let folders = keptFolders().filter { going.takes($0.keptID) }
            let own = entries().filter { entry in going.takes(entry.keptID) && !folders.contains { holds($0, entry) } }
            let count = folders.count + own.count
            // One folder the family deleted is its own news there, not this account's leaving.
            if workspaceId == nil, count > 0, let first = folders.first?.name ?? own.first?.name {
                going.notice = Removal(family: name ?? state.names[going.groupId], name: first, count: count)
            }
            state.marks[going.workspaceId ?? going.groupId] = UUID().uuidString
            state.going.append(going)
            guard journal.write(state) else { throw KeepLater() }
        }
    }

    /* The core didn't let go of the family after all: nothing of it goes, and what was kept is listed again. */
    static func withdraw(_ groupId: String, for session: SharedKeychain.Session) {
        _ = try? acting(for: session) { update { state in state.going.removeAll { $0.groupId == groupId.lowercased() && $0.workspaceId == nil } } }
    }

    /*
     * Removals noted and not done, finished: bytes first, then the records, and the line only once neither is
     * left. Only this account's; one that can't be held or deleted now stays for the next time. Returns the
     * file ids that went.
     */
    @discardableResult
    static func finishRemovals(for session: SharedKeychain.Session) -> Set<String> {
        guard !families().going.isEmpty else { return [] }
        return (try? acting(for: session) { () -> Set<String> in
            var gone: Set<String> = []
            for going in families().going where going.owner == AccountOwner(session) {
                // The sealed ones first need no key and no list that opens: what a family left goes whatever becomes of those.
                let places = [KeptStore.folder(family: going.groupId, workspace: going.workspaceId), place(of: going)].compactMap { $0 }
                for place in places { try? FileManager.default.removeItem(at: place) }
                guard !places.contains(where: { FileManager.default.fileExists(atPath: $0.path) }) else { continue }
                let files = allEntries().filter { going.takes($0.keptID) }
                let failures = keepFailures()
                let failing = failures.filter { !going.takes($0.value.keptID) }
                // Refused while the list can't be told: it may name them still, and the removal stays noted.
                guard files.isEmpty || write(allEntries().filter { !going.takes($0.keptID) }),
                      writeFolders(allFolders().filter { !going.takes($0.keptID) }),
                      failing.count == failures.count || writeFailures(failing) else { continue }
                gone.formUnion(files.map(\.id))
                update { state in
                    state.going.removeAll { $0.isSame(going) }
                    guard going.workspaceId == nil else { return }
                    if let notice = going.notice, !state.left.contains(going.groupId) { state.removed.append(notice) }
                    state.left.remove(going.groupId)
                    state.names[going.groupId] = nil
                }
            }
            return gone
        }) ?? []
    }

    /* Removals not said yet, handed over once. */
    public static func takeRemovals() -> [Removal] {
        guard !families().removed.isEmpty else { return [] }
        return changing { () -> [Removal] in
            let said = families().removed
            return update { $0.removed = [] } ? said : []
        } ?? []
    }

    /* A kept file renamed: its name is the list's alone. */
    static func rename(_ entry: Entry, to item: Opened) { remember(item, folder: entry.folderId, family: entry.groupId) }

    static func rename(_ folder: KeptFolder, to name: String) {
        _ = changing { () -> Void in
            var list = allFolders()
            guard let index = list.firstIndex(of: folder) else { return }
            list[index].name = name
            writeFolders(list)
        }
    }
}
