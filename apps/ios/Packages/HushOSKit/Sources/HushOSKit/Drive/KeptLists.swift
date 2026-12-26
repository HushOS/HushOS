import Foundation
import HushOSCore

/*
 * What is kept on this phone, as this process has it: the sealed list (KeptStore), or the lists in clear of earlier versions
 * until they went into it (`Vault.startKept`), which takes the kept key and with it one answer from the server. `Offline` asks
 * here and changes it here, so nobody else has to know which it is.
 *
 * Read from the disk and held, and read again once the file is another: the app and its extensions each hold their own.
 */
enum KeptLists {
    /* The files on a list, the newest first, each found by its id without going through them all. */
    final class Listed: Sendable {
        let entries: [Offline.Entry]
        /* Those an earlier HushOS kept, still to be sealed (KeptReadable). */
        let readable: [Offline.Entry]
        private let byId: [String: [Offline.Entry]]

        init(_ entries: [Offline.Entry]) {
            self.entries = entries.sorted { $0.keptAt > $1.keptAt }
            readable = self.entries.filter { $0.sealed != true }
            byId = Dictionary(grouping: self.entries) { $0.id.lowercased() }
        }

        func of(_ id: String) -> [Offline.Entry] { byId[id.lowercased()] ?? [] }
    }

    final class Clear: Sendable {
        let listed: Listed
        let folders: [Offline.KeptFolder]
        let failures: [String: Offline.KeepFailure]

        init(_ list: KeptList) { (listed, folders, failures) = (Listed(list.entries), list.folders, list.failures) }
    }

    final class Sealed: Sendable {
        let userId: String
        let key: KeptFileKey
        let list: KeptList
        let listed: Listed
        var entries: [Offline.Entry] { listed.entries }
        let folders: [Offline.KeptFolder]

        init(userId: String, key: KeptFileKey, list: KeptList) {
            (self.userId, self.key, self.list) = (userId, key, list)
            listed = Listed(list.entries)
            folders = list.folders.sorted { $0.keptAt > $1.keptAt }
        }

        /* For a change `Offline` makes, whose caller holds what a session asks for (`FamilyCopyGate`, `acting`); a keep has its own (`Vault`). */
        var store: KeptStore { KeptStore(userId: userId) }
    }

    enum State: Sendable {
        /* The lists in clear count, empty where there are none. */
        case clear(Clear)
        case sealed(Sealed)
        /* What is kept can't be told: never taken for nothing, and nothing new is kept. */
        case unsure(KeptDoubt)
    }

    /* Which file it was, and how it was last written to; nil for none. One that can't be asked about is like no other, so it is read again. */
    private struct Stamp: Equatable {
        let inode: UInt64, size: Int64, seconds: Int, nanoseconds: Int

        init?(_ url: URL) {
            var info = stat()
            guard stat(url.path, &info) == 0 else {
                if errno == ENOENT || errno == ENOTDIR { return nil }
                (inode, size, seconds, nanoseconds) = (.random(in: 0 ... .max), -1, 0, 0)
                return
            }
            (inode, size, seconds, nanoseconds) = (UInt64(info.st_ino), Int64(info.st_size), info.st_mtimespec.tv_sec, info.st_mtimespec.tv_nsec)
        }
    }

    private struct Held {
        let key: Stamp?, list: Stamp?, clear: [Stamp?]
        let state: State
    }
    /* The kept key as it was opened, so a change of the list doesn't take the keychain's answer again. */
    private struct Opened {
        let file: Stamp
        let userId: String
        let key: KeptFileKey
    }

    private static let turn = NSLock()
    /* By the folder: a test has one of its own (`Offline.home`). */
    nonisolated(unsafe) private static var held: [String: Held] = [:]
    nonisolated(unsafe) private static var opened: [String: Opened] = [:]
    /* What the last check of a start found that can't be opened here: these, or all there is where the key or the list doesn't open. */
    enum Shut { case these([KeptPlace]), all(KeptDoubt) }
    nonisolated(unsafe) private static var shut: [String: Shut] = [:]
    /* Files still to be sealed that the disk doesn't give back: fetched again, as one that is missing. */
    nonisolated(unsafe) private static var unread: [String: Set<KeptPlace>] = [:]

    static func of() -> State {
        // The last account's are still here: nobody's to see, and nothing is kept beside them (KeptOwed).
        if Offline.isOwed { return .unsure(.unreadable) }
        let root = KeptStore.root()
        return turn.withLock {
            // Looked at before it is read: one written meanwhile is read again by the next to ask.
            let key = Stamp(root.appendingPathComponent(KeptStore.key)), list = Stamp(root.appendingPathComponent(KeptStore.list)), clear = Offline.clearFiles.map { Stamp($0) }
            // Signed out by another process, which can't clear this one's memory: a key whose file is gone goes too.
            if opened[root.path]?.file != key { opened[root.path] = nil }
            if let held = held[root.path], held.key == key, held.list == list, held.clear == clear { return held.state }
            let state = read(root.path, key)
            // A disk or a keychain that didn't answer is asked again.
            if case .unsure(.unreadable) = state { held[root.path] = nil } else { held[root.path] = Held(key: key, list: list, clear: clear, state: state) }
            return state
        }
    }

    /* A key this process has just opened or made (`Vault.startKept`). */
    static func opened(_ key: KeptFileKey, userId: String) {
        let root = KeptStore.root()
        turn.withLock {
            held[root.path] = nil
            opened[root.path] = Stamp(root.appendingPathComponent(KeptStore.key)).map { Opened(file: $0, userId: userId, key: key) }
        }
    }

    /* The app was locked: the list and its key leave memory, and are read again after the unlock. */
    static func letGo() { turn.withLock { (held, opened) = ([:], [:]) } }

    /* One that is there and can't be read is no missing one: asked again, and nothing is begun without it. */
    private static func inClear() -> State {
        do { return .clear(Clear(try Offline.clearLists() ?? KeptList())) } catch { return .unsure(.unreadable) }
    }

    private static func read(_ root: String, _ file: Stamp?) -> State {
        // Nothing sealed yet, as on every phone before its first start with this version: no key is asked for.
        do {
            if try FileManager.default.contentsOfDirectory(atPath: KeptStore.root().path).isEmpty { return inClear() }
        } catch CocoaError.fileReadNoSuchFile { return inClear() } catch { return .unsure(.unreadable) }
        if let known = opened[root], known.file == file { return read(known.key, known.userId) }
        guard let account = signedIn() else { return .unsure(.unreadable) }
        switch KeptStore(userId: account.userId).openKey(accountKey: account.accountKey) {
        case .none: return inClear()
        case .cannotTell(let doubt): return .unsure(doubt)
        case .there(let key):
            opened[root] = file.map { Opened(file: $0, userId: account.userId, key: key) }
            return read(key, account.userId)
        }
    }

    private static func read(_ key: KeptFileKey, _ userId: String) -> State {
        switch KeptStore(userId: userId).openList(key) {
        // The key was made, and the lists hadn't gone into the sealed one yet.
        case .none: return inClear()
        case .cannotTell(let doubt): return .unsure(doubt)
        case .there(let list): return .sealed(Sealed(userId: userId, key: key, list: list))
        }
    }

    private static func signedIn() -> (userId: String, accountKey: Data)? {
        guard let session = Auth.currentSession, let device = try? AppLock.shared.device(),
              let key = try? deviceRestore(bundle: device.bundle, deviceKey: device.deviceKey) else { return nil }
        return (session.userId, key)
    }

    static var sealed: Sealed? {
        if case .sealed(let sealed) = of() { return sealed }
        return nil
    }

    /* The files on whichever list counts; nil while that can't be told. */
    static func listed() -> Listed? {
        switch of() {
        case .sealed(let sealed): sealed.listed
        case .clear(let lists): lists.listed
        case .unsure: nil
        }
    }

    static func unread(_ place: KeptPlace) { turn.withLock { _ = unread[KeptStore.root().path, default: []].insert(place) } }
    static func isUnread(_ place: KeptPlace) -> Bool { turn.withLock { unread[KeptStore.root().path]?.contains(place) == true } }

    /*
     * Files coming down or being sealed now, and how many times over: their parts are left alone. Only the app keeps files, so
     * what this process knows is all there is; its queue has a vault of its own beside the screens'.
     */
    nonisolated(unsafe) private static var coming: [String: [KeptPlace: Int]] = [:]
    static func isComing(_ place: KeptPlace) -> Bool { turn.withLock { coming[KeptStore.root().path]?[place] != nil } }
    private static func count(_ place: KeptPlace, _ by: Int) {
        let root = KeptStore.root().path
        turn.withLock {
            let times = coming[root]?[place, default: 0] ?? 0
            coming[root, default: [:]][place] = times + by > 0 ? times + by : nil
        }
    }

    static func whileComing<T>(_ place: KeptPlace, _ work: () throws -> T) rethrows -> T {
        count(place, 1)
        defer { count(place, -1) }
        return try work()
    }

    static func whileComing<T>(_ place: KeptPlace, isolation: isolated (any Actor)? = #isolation, _ work: () async throws -> T) async rethrows -> T {
        count(place, 1)
        defer { count(place, -1) }
        return try await work()
    }

    /* One change of the sealed list, on the disk when this returns. False where it can't be made: nothing is taken for changed then. */
    static func change(_ body: (inout KeptList) -> Void) -> Bool {
        guard let sealed else { return false }
        return (try? sealed.store.change(sealed.key, body)) != nil
    }

    /* The account left, its files with it (`Offline.forgetAll`). */
    static func clear() {
        let root = KeptStore.root().path
        turn.withLock { (held[root], opened[root], shut[root], unread[root]) = (nil, nil, nil, nil) }
    }

    static func found(_ what: Shut) { turn.withLock { shut[KeptStore.root().path] = what } }

    /* What a start's check found shut and still is: a file kept anew since opens. Read from the disk, so not on the main thread. */
    static func unopened() -> [KeptPlace: KeptDoubt] {
        switch turn.withLock({ shut[KeptStore.root().path] }) {
        case nil: return [:]
        case .these(let places):
            guard !places.isEmpty, let sealed else { return [:] }
            return places.reduce(into: [:]) { found, place in
                if case .cannotTell(let doubt) = sealed.store.open(place, sealed.key), doubt != .unreadable { found[place] = doubt }
            }
        case .all(let doubt):
            // Whose they are makes no difference: they are listed by their cards, and none is opened.
            return ((try? KeptStore(userId: "").here()) ?? []).reduce(into: [:]) { $0[$1] = doubt }
        }
    }

    /* Off the caller's actor, for what reads whole files. Not detached: a test's own folders go with it. */
    static func apart(_ work: @escaping @Sendable () throws -> Void) async throws {
        try await Task(priority: .utility) { try work() }.value
    }
}

extension Vault {
    /*
     * What is kept is ready to be kept in, once in a process and session, before the first file is and never before the first
     * screen: the kept key had or made, the lists in clear put into the sealed one, and what a stop left finished
     * (KeptStore.recover). What it throws leaves everything as it was, and whoever comes next tries again. `asking` false: only
     * what the phone can do by itself, for a server that serves this version no more.
     */
    @discardableResult
    func startKept(asking: Bool = true) async throws -> KeptLists.Sealed {
        if keptStarted == nil {
            let task = Task { try await self.prepareKept(asking: asking) }
            keptStarted = task
            do { try await task.value } catch {
                if keptStarted == task { keptStarted = nil }
                throw error
            }
        } else { try await keptStarted?.value }
        switch KeptLists.of() {
        case .sealed(let sealed): return sealed
        case .unsure(let doubt): throw doubt
        case .clear: throw KeptDoubt.missing
        }
    }

    /* The same for the app to ask, behind its first screen: whether it could be done. */
    public func checkKept(asking: Bool = true) async -> Bool { (try? await startKept(asking: asking)) != nil }

    /* The small pictures an earlier HushOS kept in the mirror (`Mirror.dropOldPictures`), behind the first screen too. */
    public nonisolated static func dropOldPictures() async {
        if AppGroup.container != nil { await Mirror.dropOldPictures(at: Unbacked.local.appendingPathComponent("mirror.sqlite")) }
    }

    /*
     * What an earlier HushOS kept readable is sealed (`Offline.sealReadable`), behind the first screen too, and one run of it at a
     * time. The ids of those to be fetched again, as any missing one is.
     */
    public func sealKept() async -> Set<String> {
        guard !sealingKept, let key = try? await startKept().key, !sealingKept else { return [] }
        sealingKept = true
        defer { sealingKept = false }
        let store = keptStore
        return (try? await Task(priority: .utility) { try Offline.sealReadable(store, key) }.value) ?? []
    }

    /* The kept store's writes for this vault: while its session stands, and under the copies' lock. */
    nonisolated var keptStore: KeptStore {
        let session = copySession
        return KeptStore(userId: self.session.userId, within: { body in try session.whileOpen { try body(); return true } ?? false })
    }

    private func prepareKept(asking: Bool) async throws {
        let session = copySession
        do { try await checkedKept(asking: asking) } catch let doubt as KeptDoubt where [.newer, .damaged, .missing].contains(doubt) {
            session.whileOpen { KeptLists.found(.all(doubt)) }
            throw doubt
        }
    }

    private func checkedKept(asking: Bool) async throws {
        // While something of the last account's stays, the store refuses everything below (`KeptStore.locked`).
        try await KeptLists.apart {
            Offline.dropOwed()
            try self.keptStore.finishRemovals()
        }
        let accountKey = try unlockAccount()
        let key: KeptFileKey
        switch keptStore.openKey(accountKey: accountKey) {
        case .there(let opened): key = opened
        case .none where !asking: throw KeptDoubt.unreadable
        case .cannotTell(let doubt) where !asking: throw doubt
        case .none: key = try keptStore.makeKey(accountKey: accountKey, served: try await servedSettingsKey())
        // With the last card gone it opened nothing any more.
        case .cannotTell(.damaged) where try keptStore.here().isEmpty: key = try keptStore.makeKey(accountKey: accountKey, served: try await servedSettingsKey())
        case .cannotTell(.needsSettingsKey): key = try keptStore.renewKey(accountKey: accountKey, served: try await servedSettingsKey())
        case .cannotTell(let doubt): throw doubt
        }
        let session = copySession, userId = self.session.userId
        // Not once the app was locked meanwhile: the key would be back in memory.
        guard session.whileOpen({ KeptLists.opened(key, userId: userId); return true }) == true else { throw SessionOver(locked: isLocked) }
        // Thousands of kept files take seconds.
        try await KeptLists.apart {
            let store = KeptStore(userId: userId, within: { body in try session.whileOpen { try body(); return true } ?? false })
            try store.begin(key, old: Offline.clearLists, drop: Offline.dropClearLists)
            let going = Offline.families().going
            let checked = try store.recover(key, leaving: { group, workspace in going.contains { $0.takes(Offline.KeptID(id: "", workspaceId: workspace, family: group)) } })
            // A list that was lost is begun again by now: those in clear have no say in it, what was removed since is still on them.
            try store.begin(key, old: { nil }, drop: Offline.dropClearLists)
            session.whileOpen {
                KeptLists.found(.these(Array(checked.unopened.keys)))
            }
        }
        // Folders proven a family's while the list couldn't be told: what was kept of them as a share's goes now.
        let areas = familyWorkspaces
        if !areas.isEmpty { evictedRows.formUnion(session.whileOpen { Offline.forgetWorkspaces(areas, ids: []) } ?? []) }
    }

    /* The settings key's envelope as the server has it now, never the one held here; one gets made for an account that has none. */
    private func servedSettingsKey() async throws -> SettingsKeyEnvelope {
        _ = try await marksKey(kept: nil, create: true)
        guard let served = try await Auth.settings(as: session).key else { throw AuthError.message("Your settings key is missing. Sign in again.") }
        return served
    }
}
