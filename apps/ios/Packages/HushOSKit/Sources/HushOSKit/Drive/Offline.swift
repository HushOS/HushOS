import Foundation
import os
import HushOSCore

/*
 * "Keep downloaded": the app keeps a decrypted copy of a file in the app
 * group container, so it opens without the network. iOS gives third-party
 * File Providers no pinning, so this is the app's own feature, the way the
 * other drives do it. The list and the names shown offline live in JSON
 * files in the app group (`Unbacked`, out of backups like the copies), so the
 * Offline section on Home needs no round trip.
 *
 * What is kept from a family folder says so (`groupId`) and lives in a folder of the
 * family's own (OfflineFamilies.swift): it goes when this account leaves the family, and
 * is never taken for this account's own or for a share's, whatever a server says later.
 */
private let offlineLog = Logger(subsystem: "com.hushos.app", category: "offline")

public enum Offline {
    public struct Entry: Codable, Sendable, Identifiable, Equatable {
        public let id: String
        public let name: String
        public let versionId: String
        public let size: UInt64?
        public let mime: String?
        public let keptAt: String
        /* Tells a file of this account's drive from one kept out of a share; entries kept before it was recorded have none. */
        public var workspaceId: String?
        /* The kept folder this file is kept with; nil when it was kept on its own. */
        public var folderId: String?
        /* The family whose folder it was kept from (lowercase); nil for this account's own and a share's. */
        public var groupId: String?
        /* Kept in its drive's own folder (`folder`); without it, in the one by id alone, where an earlier version put it. */
        public var byDrive: Bool?
        /* Its file is sealed (KeptStore); without it, readable in `offline/`, where an earlier version put it. */
        public var sealed: Bool?

        public var keptID: KeptID { KeptID(id: id, workspaceId: workspaceId, family: groupId) }
    }

    /* A folder kept on this phone: every file inside it and its subfolders, now and as they change. */
    public struct KeptFolder: Codable, Sendable, Identifiable, Equatable {
        public let id: String
        public var name: String
        public let workspaceId: String
        public let keptAt: String
        /* As Entry's. */
        public var groupId: String?

        public var keptID: KeptID { KeptID(id: id, workspaceId: workspaceId, family: groupId) }
    }

    /* Where an earlier version kept the lists, in the group's defaults; `Unbacked` moves them out. */
    static let foldersKey = "offline.folders"
    static let foldersFile = "offline-folders.json"

    /*
     * One kept thing: the family it was kept as (none for this account's own and a share's), its
     * workspace and its id. A server picks ids, so the id alone never finds, replaces or removes
     * anything: a share naming a family's folder is another thing, and so is the same node in another
     * drive. No workspace (an entry from before it was recorded) is any of the same kind.
     */
    public struct KeptID: Hashable, Sendable {
        public let groupId: String?
        public let workspaceId: String?
        public let id: String

        public init(id: String, workspaceId: String?, family groupId: String? = nil) {
            (self.id, self.workspaceId, self.groupId) = (id.lowercased(), workspaceId?.lowercased(), groupId?.lowercased())
        }

        public init(_ item: Opened, family groupId: String?) { self.init(id: item.id, workspaceId: item.node.workspaceId, family: groupId) }

        public func isSame(_ other: KeptID) -> Bool {
            id == other.id && groupId == other.groupId && (workspaceId == nil || other.workspaceId == nil || workspaceId == other.workspaceId)
        }

        /* In the failures' file: the id alone as before for what is no family's. */
        var key: String { groupId.map { "\($0)/\(workspaceId ?? "")/\(id)" } ?? id }
    }

    /* Every kept folder, newest first; not those of a family or a family folder being removed. */
    public static func keptFolders() -> [KeptFolder] { standing(allFolders()) { $0.keptID } }

    static func allFolders() -> [KeptFolder] {
        switch KeptLists.of() {
        case .sealed(let kept): kept.folders
        case .unsure: []
        case .clear: (load([KeptFolder].self, foldersFile) ?? []).sorted { $0.keptAt > $1.keptAt }
        }
    }

    @discardableResult
    static func writeFolders(_ list: [KeptFolder]) -> Bool {
        if case .clear = KeptLists.of() { store(list, foldersFile) } else { KeptLists.change { $0.folders = list } }
    }

    public static func keptFolder(_ at: KeptID) -> KeptFolder? { keptFolders().first { $0.keptID.isSame(at) } }

    public static func isFolderKept(_ at: KeptID) -> Bool { keptFolder(at) != nil }

    /* The kept folder a file is kept with, if it is. */
    public static func keptBy(_ file: KeptID) -> KeptFolder? { entry(file).flatMap { entry in keptFolders().first { holds($0, entry) } } }

    /* The files kept with exactly this folder: a family's folder has no share's file, even one whose folder has its id. */
    public static func entries(of folder: KeptFolder) -> [Entry] { entries().filter { holds(folder, $0) } }

    static func holds(_ folder: KeptFolder, _ entry: Entry) -> Bool {
        entry.folderId.map { KeptID(id: $0, workspaceId: entry.workspaceId, family: entry.groupId).isSame(folder.keptID) } ?? false
    }

    /* `family`: the family whose folder it is in. False when nothing could be written. */
    @discardableResult
    static func rememberFolder(_ folder: Opened, family groupId: String? = nil) -> Bool {
        changing { () -> Bool in
            let at = KeptID(folder, family: groupId)
            guard !isGoing(at) else { return false }
            var list = allFolders().filter { !$0.keptID.isSame(at) }
            list.append(KeptFolder(id: folder.id, name: folder.name, workspaceId: folder.node.workspaceId,
                                   keptAt: ISO8601DateFormatter().string(from: Date()), groupId: groupId?.lowercased()))
            return writeFolders(list)
        } ?? false
    }

    /*
     * Everything kept on this phone from these workspaces as a share's (a share's folder proven a
     * family's, or a family let go of): the kept folders, the files kept from them (by the workspace
     * each recorded, or by id for an entry that recorded none) and their plaintext. Never what was
     * kept as a family's: that goes with the family alone (`forgetFamily`). Returns the file ids that went.
     */
    @discardableResult
    static func forgetWorkspaces(_ workspaces: Set<String>, ids: Set<String>) -> Set<String> {
        changing { () -> Set<String> in
            var gone: Set<String> = []
            for folder in keptFolders() where folder.groupId == nil && workspaces.contains(folder.workspaceId.lowercased()) {
                gone.formUnion(entries(of: folder).map(\.id))
                forget(folder: folder)
            }
            for entry in entries() where entry.groupId == nil
                && (entry.workspaceId.map({ workspaces.contains($0.lowercased()) }) ?? ids.contains(entry.id.lowercased())) {
                forget(entry)
                gone.insert(entry.id)
            }
            return gone
        } ?? []
    }

    /* The folder stops being kept and every file kept with it goes; files kept on their own stay. False when anything of it is still here. */
    @discardableResult
    public static func forgetFolder(_ at: KeptID) -> Bool {
        changing { keptFolders().filter { $0.keptID.isSame(at) }.map { forget(folder: $0) }.allSatisfy { $0 } } ?? false
    }

    /* Its files first, then the folder: one cut short is still a kept folder, whose files come again or go with it. False when anything of it is still here. */
    @discardableResult
    static func forget(folder: KeptFolder) -> Bool {
        changing { () -> Bool in
            let brought = entries(of: folder)
            // All at once: the list is written once for them, not once for each.
            let gone = forget(brought)
            // One that couldn't go is still kept with it, and is asked for with it again.
            guard isKnown(), entries(of: folder).isEmpty else { return false }
            writeFolders(allFolders().filter { $0 != folder })
            let left = keepFailures()
            let mine = Set(keepFailures(in: folder.keptID).map(\.keptID.key))
            writeFailures(left.filter { !mine.contains($0.key) })
            return gone
        } ?? false
    }

    /* What is kept as this is asked. */
    public struct Kept: Sendable {
        let folders: [KeptFolder], files: [Entry]
        public init() { (folders, files) = (Offline.keptFolders(), Offline.entries()) }
    }

    /* What an ended share took off this phone, for the notice: a kept folder, or a file kept on its own. */
    public struct Unshared: Sendable, Equatable {
        public let id: String
        public let name: String
    }

    /*
     * Kept copies from shares that are no longer shared with this account: the folder and
     * every file kept from that workspace go. `own` is this account's workspace; `shared`
     * the workspaces shares still open; `ended` the files kept on their own that no share reaches
     * any more although their workspace still shares something (Vault.endedShareFiles). A family's
     * are no share's and stay. `among`: what was kept when the shares were asked for; anything kept since, or kept anew, from
     * a newer share or by the account that signed in meanwhile, is judged by none of that. Returns what was removed, a folder's
     * files not counted apart. `session`: the one the shares were asked for in; nothing goes once it has ended.
     */
    @discardableResult
    public static func forgetUnshared(own: String, shared: Set<String>, ended: Set<KeptID> = [], among: Kept? = nil, session: CopySession? = nil) -> [Unshared] {
        if let session { return session.whileOpen { forgetUnshared(own: own, shared: shared, ended: ended, among: among) } ?? [] }
        return changing { () -> [Unshared] in
            let folders = keptFolders().filter { $0.groupId == nil && $0.workspaceId != own && !shared.contains($0.workspaceId) && among?.folders.contains($0) != false }
                .filter { forget(folder: $0) }
            let files = entries().filter { entry in
                guard entry.groupId == nil, let workspace = entry.workspaceId, workspace != own else { return false }
                return (!shared.contains(workspace) || ended.contains(entry.keptID)) && among?.files.contains(entry) != false
            }.filter { forget($0) }
            // Said of what went, never of one that couldn't be deleted.
            return folders.map { Unshared(id: $0.id, name: $0.name) } + files.map { Unshared(id: $0.id, name: $0.name) }
        } ?? []
    }

    /* MARK: Files in a kept folder that couldn't be kept */

    /* One file's failed keep: why, how many times, and when to try again. */
    public struct KeepFailure: Codable, Sendable, Equatable {
        public let fileId: String
        public let folderId: String
        public var reason: String
        public var attempts: Int
        public var retryAt: Date
        /* A family's file: as Entry's. */
        public var groupId: String?
        public var workspaceId: String?

        var keptID: KeptID { KeptID(id: fileId, workspaceId: workspaceId, family: groupId) }
    }

    static let failuresKey = "offline.failures"
    static let failuresFile = "offline-failures.json"

    public static func keepFailures() -> [String: KeepFailure] {
        switch KeptLists.of() {
        case .sealed(let kept): kept.list.failures
        case .unsure: [:]
        case .clear: load([String: KeepFailure].self, failuresFile) ?? [:]
        }
    }

    @discardableResult
    static func writeFailures(_ map: [String: KeepFailure]) -> Bool {
        if case .clear = KeptLists.of() { store(map, failuresFile) } else { KeptLists.change { $0.failures = map } }
    }

    // MARK: The lists in clear, of earlier versions

    /* For the sealed list to begin with. One that can't be read is left where it is (`dropClearLists`). Without the files' own, they are found by where they are. */
    static func clearLists() throws -> KeptList {
        KeptList(entries: try load([Entry].self, entriesFile) ?? found(), folders: load([KeptFolder].self, foldersFile) ?? [],
                 failures: load([String: KeepFailure].self, failuresFile) ?? [:])
    }

    /*
     * What an earlier HushOS kept and is still readable, by where it is, for a list that was lost with none in clear left: on
     * the list again, so that it is shown, can be removed and goes with its family. Of a file in the folder by id alone its
     * drive isn't known, as of any kept before that was recorded, nor of any the folder it came with. Of two versions the newer one.
     * A folder that can't be listed isn't an empty one: it throws, and no list is begun without what is in it.
     */
    static func found() throws -> [Entry] {
        func entries(_ folder: URL, workspace: String?, family: String?) throws -> [Entry] {
            try KeptStore.ids(in: folder).compactMap { id in
                let item = folder.appendingPathComponent(id, isDirectory: true)
                let versions = try KeptStore.ids(in: item).compactMap { version -> (version: String, file: URL, at: Date, size: Int)? in
                    let keys: Set<URLResourceKey> = [.isRegularFileKey, .contentModificationDateKey, .fileSizeKey]
                    let folder = item.appendingPathComponent(version, isDirectory: true)
                    guard let file = try KeptStore.names(in: folder).map({ folder.appendingPathComponent($0) }).first(where: { $0.pathExtension != "part" }),
                          let values = try? file.resourceValues(forKeys: keys), values.isRegularFile == true else { return nil }
                    return (version, file, values.contentModificationDate ?? .distantPast, values.fileSize ?? 0)
                }
                return versions.max { $0.at < $1.at }.map {
                    Entry(id: id, name: $0.file.lastPathComponent, versionId: $0.version, size: UInt64($0.size), mime: nil, keptAt: ISO8601DateFormatter().string(from: $0.at),
                          workspaceId: workspace, folderId: nil, groupId: family, byDrive: workspace != nil && family == nil ? true : nil)
                }
            }
        }
        return try drives().flatMap { try entries($0.folder, workspace: $0.workspace, family: $0.family) }
    }

    /* Every folder that readable files of a drive are in, by their ids. */
    private static func drives() throws -> [(folder: URL, workspace: String?, family: String?)] {
        let drives = root().appendingPathComponent("drives", isDirectory: true), families = root().appendingPathComponent("family", isDirectory: true)
        return try [(root(), nil, nil)]
            + KeptStore.ids(in: drives).map { (drives.appendingPathComponent($0, isDirectory: true), $0, nil) }
            + KeptStore.ids(in: families).flatMap { group in
                let family = families.appendingPathComponent(group, isDirectory: true)
                return try KeptStore.ids(in: family).map { (family.appendingPathComponent($0, isDirectory: true), $0, group) }
            }
    }

    // MARK: What is still to go

    static var owed: KeptOwed { KeptOwed(root: home ?? Unbacked.group) }
    /* Whether something of the last account's is still here (KeptOwed): asked before anything kept is looked for or put here. */
    static var isOwed: Bool { owed.stands }

    /* The last account's, tried again. Another part of HushOS that has the lists may be at it: then at the next look. */
    static func dropOwed() {
        guard isOwed else { return }
        _ = changing { owed.clear() }
    }

    /*
     * Readable copies that are leaving, by their place in `root()` down to the version: written down before the list stops naming
     * them, so what a stop or the disk left of them is known for that. Nothing else that the list doesn't name is ever deleted for it.
     */
    static let removedFile = "going.json"

    private static func removed() throws -> [String] {
        let bytes: Data
        do { bytes = try Data(contentsOf: root().appendingPathComponent(removedFile)) } catch CocoaError.fileReadNoSuchFile { return [] }
        return (try? JSONDecoder().decode([String].self, from: bytes)) ?? []
    }

    /* On the disk when this returns: false when it isn't, and nothing may go then. */
    private static func note(_ versions: [URL]) -> Bool {
        if versions.isEmpty { return true }
        guard let before = try? removed() else { return false }
        let within = root().path.count + 1
        let all = Set(before + versions.map { String($0.path.dropFirst(within)) }).sorted()
        return write(removed: all)
    }

    private static func write(removed: [String]) -> Bool {
        let file = root().appendingPathComponent(removedFile)
        if removed.isEmpty { return KeptOwed.delete(file) }
        return Unbacked.write(removed, removedFile, in: root()) && (try? KeptStore.flush(file)) != nil && (try? KeptStore.flush(root())) != nil
    }

    /*
     * What was written down goes, exactly those versions. One the list names, readable, stays: it was kept again since, or the stop
     * came before the list changed. None while the list can't be told, nor while another part of HushOS has it: the next look does it.
     */
    static func dropRemoved() {
        guard !KeptOwed.isGone(root().appendingPathComponent(removedFile)) else { return }
        _ = changing { () -> Void in
            guard isListed(), let places = try? removed() else { return }
            let named = Set(allEntries().filter { $0.sealed != true }.map { file(for: $0).deletingLastPathComponent().path.lowercased() })
            let left = places.filter { place in
                let version = root().appendingPathComponent(place)
                if named.contains(version.path.lowercased()) || KeptOwed.delete(version) {
                    rmdir(version.deletingLastPathComponent().path)
                    return false
                }
                return true
            }
            _ = write(removed: left)
        }
    }

    static func dropClearLists() {
        if load([Entry].self, entriesFile) != nil { store(nil as [Entry]?, entriesFile) }
        if load([KeptFolder].self, foldersFile) != nil { store(nil as [KeptFolder]?, foldersFile) }
        if load([String: KeepFailure].self, failuresFile) != nil { store(nil as [String: KeepFailure]?, failuresFile) }
    }

    /* Half a minute after the first failure, doubling to an hour: a file that keeps failing doesn't fail every sync. */
    public static func keepRetryDelay(attempts: Int) -> TimeInterval {
        min(3600, 30 * pow(2, Double(max(0, attempts - 1))))
    }

    /* A file in a kept folder that couldn't be kept: the rest of the folder stays kept. */
    @discardableResult
    static func recordKeepFailure(_ file: KeptID, folder folderId: String, reason: String, now: Date = Date()) -> KeepFailure? {
        changing { () -> KeepFailure in
            var map = keepFailures()
            let attempts = (map[file.key]?.attempts ?? 0) + 1
            var failure = KeepFailure(fileId: file.id, folderId: folderId, reason: reason, attempts: attempts,
                                      retryAt: now.addingTimeInterval(keepRetryDelay(attempts: attempts)))
            if file.groupId != nil { (failure.groupId, failure.workspaceId) = (file.groupId, file.workspaceId) }
            map[file.key] = failure
            writeFailures(map)
            return failure
        }
    }

    public static func keepFailure(_ file: KeptID) -> KeepFailure? { keepFailures()[file.key] }

    /* Whether a file may be tried now: never failed, or its wait is over. */
    public static func isKeepDue(_ file: KeptID, now: Date = Date()) -> Bool {
        guard let failure = keepFailure(file) else { return true }
        return failure.retryAt <= now
    }

    /* Retry asked for, or the file came down: it starts again from no failures. */
    public static func clearKeepFailure(_ file: KeptID) {
        guard keepFailure(file) != nil else { return }
        _ = changing { () -> Void in
            var map = keepFailures()
            map[file.key] = nil
            writeFailures(map)
        }
    }

    public static func keepFailures(in folder: KeptID) -> [KeepFailure] {
        keepFailures().values.filter { KeptID(id: $0.folderId, workspaceId: $0.workspaceId, family: $0.groupId).isSame(folder) }
    }

    static let group = SharedKeychain.accessGroup
    static let key = "offline.entries"
    static let entriesFile = "offline-entries.json"

    static var defaults: UserDefaults { AppGroup.defaults }

    /* Everything kept, newest first; not what is of a family or a family folder being removed. */
    public static func entries() -> [Entry] { standing(allEntries()) { $0.keptID } }

    /* As it is written down, in the sealed list or in clear (KeptLists). What can't be told is said by nobody to be kept; no change is made of it either. */
    static func allEntries() -> [Entry] {
        switch KeptLists.of() {
        case .sealed(let kept): kept.entries
        case .unsure: []
        case .clear: (load([Entry].self, entriesFile) ?? []).sorted { $0.keptAt > $1.keptAt }
        }
    }

    /* Whether anything can be said of what is kept (KeptLists.State.unsure). It may be read from the disk here: not on the main thread the first time. */
    public static func isKnown() -> Bool {
        if case .unsure = KeptLists.of() { return false }
        return true
    }

    /*
     * Whether a file that no entry names is known not to be kept: the sealed list is open, or the one in clear is here. With neither
     * it can't be told: that list doesn't open, or it was lost, and the next start finds the files again. Nothing goes for it then.
     */
    static func isListed() -> Bool {
        switch KeptLists.of() {
        case .sealed: true
        case .unsure: false
        case .clear: load([Entry].self, entriesFile) != nil
        }
    }

    public static func entry(_ at: KeptID) -> Entry? { entries().first { $0.keptID.isSame(at) } }

    public static func isKept(_ at: KeptID) -> Bool { entry(at) != nil }

    @discardableResult
    static func write(_ list: [Entry]) -> Bool {
        guard case .clear = KeptLists.of() else { return KeptLists.change { $0.entries = list } }
        // The sealed list was lost, and none in clear is here: one begun now would say that everything else kept isn't (`clearLists`).
        if !isListed(), KeptStore.isBegun() { return false }
        return store(list, entriesFile)
    }

    // MARK: Sealed files (KeptStore)

    static func hasSealed(_ place: KeptPlace?) -> Bool {
        guard let place, let kept = KeptLists.sealed else { return false }
        return kept.store.has(place)
    }

    /* Whether an entry's file is on this phone, sealed or readable. */
    public static func isHere(_ entry: Entry) -> Bool {
        entry.sealed == true ? hasSealed(KeptPlace(entry)) : FileManager.default.fileExists(atPath: file(for: entry).path)
    }

    /* The same of exactly this version of `item`, sealed, under any name. */
    static func isSealed(_ item: Opened, family groupId: String? = nil) -> Bool { hasSealed(KeptPlace(item, family: groupId)) }

    /*
     * Whatever is sealed of `entries` off the phone, in every version that is here: also of one that is still readable, since the
     * next start would take a version that a stop left unnamed for the kept one, and the file would be back. False when it couldn't be.
     */
    static func removeSealed(_ entries: [Entry]) -> Bool {
        guard let kept = KeptLists.sealed else { return isKnown() && !entries.contains { $0.sealed == true } }
        do {
            let places = try entries.filter { $0.sealed == true }.compactMap(KeptPlace.init) + entries.filter { $0.sealed != true }.flatMap { try kept.store.pairs(of: $0.keptID) }
            if !places.isEmpty { try kept.store.remove(places, kept.key) }
            return true
        } catch { return false }
    }

    /* The list without exactly these: one kept anew since they were read stays. */
    private static func others(than entries: [Entry]) -> [Entry] {
        let gone = Dictionary(entries.map { ($0.keptID, $0) }, uniquingKeysWith: { first, _ in first })
        return allEntries().filter { gone[$0.keptID] != $0 }
    }

    /*
     * Where readable versions of `entries` may be: in each one's own folder, and for a sealed one in every folder an earlier HushOS
     * may have put them in. Never one that another readable entry is still in.
     */
    private static func folders(of entries: [Entry]) -> [URL] {
        let taken = Set(others(than: entries).filter { $0.sealed != true }.map { folder(for: $0).path })
        return entries.flatMap { entry in
            entry.sealed != true ? [folder(for: entry)] : (entry.groupId == nil && entry.workspaceId != nil ? [true, false] : [false])
                .map { folder(entry.id, workspace: entry.workspaceId ?? "", family: entry.groupId, byDrive: $0) }
        }.filter { !taken.contains($0.path) }
    }

    private static func versions(in place: URL) throws -> [URL] { try KeptStore.names(in: place).map { place.appendingPathComponent($0, isDirectory: true) } }

    /*
     * What is still readable of other versions than those the list has of `entries`, sealed: the older one goes last, once the newer
     * is sealed and named, and at the next start when it can't go now.
     */
    static func dropSuperseded(of entries: [Entry]) {
        let sealed = entries.filter { $0.sealed == true }
        guard !sealed.isEmpty, KeptLists.sealed != nil, (try? FileManager.default.contentsOfDirectory(atPath: root().path))?.isEmpty == false else { return }
        let named = Set(sealed.map { "\($0.id)/\($0.versionId)".lowercased() })
        for place in folders(of: sealed) {
            for version in (try? versions(in: place)) ?? [] where !named.contains("\(place.lastPathComponent)/\(version.lastPathComponent)".lowercased()) {
                _ = KeptOwed.delete(version)
            }
            rmdir(place.path)
        }
    }

    /* A test's own folder in place of the app group's, so one suite's kept files are never another's. */
    @TaskLocal static var home: URL?

    static var lists: URL? { home?.appendingPathComponent("state", isDirectory: true) }
    /* What is there under the last account's mark is that account's (KeptOwed). */
    static func load<T: Decodable>(_ type: T.Type, _ name: String) -> T? { isOwed ? nil : Unbacked.read(type, name, in: lists) }
    @discardableResult
    static func store<T: Encodable>(_ value: T?, _ name: String) -> Bool { Unbacked.write(value, name, in: lists) }

    private static let turn = NSRecursiveLock()
    /* Whether a change already under way holds the lists (under `turn`). */
    nonisolated(unsafe) private static var holding = false

    /*
     * One change of what is kept, whole: the app and the Files extension both make them (either can
     * find this account removed from a family and delete what was kept from it), so each reads,
     * decides and writes under one lock, the file's between processes. Nil, and nothing read or
     * changed, when the lock couldn't be had: whoever asked tries again, and a removal stays noted to
     * be finished. Taken under the copies' lock by what a session is asked of first, never the other
     * way round. It waits on a file and may delete many, so never on the main thread (`apart`).
     */
    static func changing<T, Failure: Error>(_ body: () throws(Failure) -> T) throws(Failure) -> T? {
        turn.lock()
        defer { turn.unlock() }
        if holding { return try body() }
        var result: Result<T, Failure>?
        FileLock.withLock(lockPath, activity: home == nil ? .system : .expired) {
            holding = true
            defer { holding = false }
            do throws(Failure) { result = .success(try body()) } catch { result = .failure(error) }
        }
        return try result?.get()
    }

    static var lockPath: String { (home.map { Unbacked.folder($0) } ?? Unbacked.local).appendingPathComponent("offline.lock").path }

    /* A change asked for by a screen, off the main thread. */
    public static func apart<T: Sendable>(_ change: @escaping @Sendable () -> T) async -> T { await Task.detached(operation: change).value }

    /* The lists couldn't be held or written: asked again, as a busy server is. */
    static let notRecorded = DriveAPIError.server(503, "This phone couldn’t save the copy. Try again.")

    static func root() -> URL {
        if let home { return home.appendingPathComponent("offline", isDirectory: true) }
        let base = AppGroup.container ?? AppGroup.temporary
        return base.appendingPathComponent("offline", isDirectory: true)
    }

    /*
     * An id as one path component: ids come from a server, and only a UUID is one. Anything else names
     * a folder nothing is ever put in, so it finds, moves and deletes nothing.
     */
    static func component(_ id: String) -> String { UUID(uuidString: id) == nil ? noFolder : id }
    static let noFolder = "none"

    /*
     * A kept item's folder, its versions in it: the family's own for a family's, which no share or own file is ever looked for in,
     * and its drive's own otherwise (`byDrive`), so a share's file whose server gave it an own file's id is kept beside it, never over
     * it. What an earlier version kept, by id alone, stays where it is until it goes.
     */
    static func folder(_ id: String, workspace: String, family groupId: String?, byDrive: Bool = false) -> URL {
        guard let groupId else {
            let place = byDrive ? root().appendingPathComponent("drives/\(component(workspace).lowercased())", isDirectory: true) : root()
            return place.appendingPathComponent(component(id), isDirectory: true)
        }
        return familyFolder(groupId).appendingPathComponent(component(workspace).lowercased(), isDirectory: true).appendingPathComponent(component(id), isDirectory: true)
    }

    /* Whether this file is, or will be, in its drive's own folder: as recorded, or, kept for the first time, whenever its drive is known. */
    static func isByDrive(_ at: KeptID) -> Bool {
        guard at.groupId == nil, let workspace = at.workspaceId, UUID(uuidString: workspace) != nil else { return false }
        return entry(at).map { $0.byDrive == true } ?? true
    }

    /*
     * Two files an earlier version kept in one folder, a share's and an own one (or two shares') of one id: each version goes to
     * its own drive's folder, and the list says so, before anything is put or pruned there. Whichever copy the other had already
     * taken the place of is missing, and is fetched again as any missing one is. A version both claim is nobody's (a server picks
     * ids, and the bytes there may be either's): it goes, and each is fetched again under its own key. Nothing else moves.
     */
    static func separate() {
        func clashing(_ list: [Entry]) -> [Entry] {
            let old = list.filter { $0.groupId == nil && $0.byDrive != true && $0.workspaceId.flatMap(UUID.init(uuidString:)) != nil }
            return Dictionary(grouping: old) { $0.id.lowercased() }.values.filter { $0.count > 1 }.flatMap { $0 }
        }
        guard !clashing(allEntries()).isEmpty else { return }
        _ = changing { () -> Void in
            let files = FileManager.default
            var list = allEntries()
            let both = clashing(list)
            for entry in both {
                let version = component(entry.versionId)
                let to = folder(entry.id, workspace: entry.workspaceId ?? "", family: nil, byDrive: true)
                let from = folder(for: entry).appendingPathComponent(version, isDirectory: true)
                if both.contains(where: { $0 != entry && $0.id.lowercased() == entry.id.lowercased() && $0.versionId.lowercased() == entry.versionId.lowercased() }) { continue }
                // Moved by a run stopped before its list was written: there already.
                if files.fileExists(atPath: from.path), !files.fileExists(atPath: to.appendingPathComponent(version).path) {
                    try? files.createDirectory(at: to, withIntermediateDirectories: true)
                    guard (try? files.moveItem(at: from, to: to.appendingPathComponent(version, isDirectory: true))) != nil else { return }
                }
            }
            for index in list.indices where both.contains(list[index]) { list[index].byDrive = true }
            guard write(list) else { return }
            for place in Set(both.map { folder(for: $0) }) where !list.contains(where: { folder(for: $0) == place }) { try? files.removeItem(at: place) }
        }
    }

    /* A file's name as one file in its version's folder: whoever named it, never a path out of it (or past what a removal deletes). */
    static func leaf(_ name: String) -> String {
        let name = name.replacingOccurrences(of: "/", with: "_")
        return name.isEmpty || name == "." || name == ".." ? "_" : name
    }

    /* Where a version's plaintext lives: one folder per version, so a replaced file never shows stale bytes. */
    public static func file(for item: Opened, family groupId: String? = nil) -> URL? { file(for: item, family: groupId, byDrive: isByDrive(KeptID(item, family: groupId))) }

    static func file(for item: Opened, family groupId: String? = nil, byDrive: Bool) -> URL? {
        // Nothing is kept, looked for or renamed under an id that isn't one.
        guard let version = item.node.currentVersion, ([item.id, version.id] + (groupId.map { [$0, item.node.workspaceId] } ?? [])).allSatisfy({ UUID(uuidString: $0) != nil }) else { return nil }
        return folder(item.id, workspace: item.node.workspaceId, family: groupId, byDrive: byDrive).appendingPathComponent(version.id, isDirectory: true).appendingPathComponent(leaf(item.name))
    }

    /* A kept entry's file, for the Offline list when the item itself is not loaded. */
    public static func file(for entry: Entry) -> URL {
        folder(for: entry).appendingPathComponent(component(entry.versionId), isDirectory: true).appendingPathComponent(leaf(entry.name))
    }

    static func folder(for entry: Entry) -> URL { folder(entry.id, workspace: entry.workspaceId ?? "", family: entry.groupId, byDrive: entry.byDrive == true) }

    /* A finished copy moved to where its version lives; older versions of the same file go, only the current one is kept. */
    static func place(_ partial: URL, at destination: URL) throws {
        let files = FileManager.default
        let version = destination.deletingLastPathComponent()
        try files.createDirectory(at: version, withIntermediateDirectories: true)
        if files.fileExists(atPath: destination.path) { try files.removeItem(at: destination) }
        try files.moveItem(at: partial, to: destination)
        for entry in (try? files.contentsOfDirectory(at: version.deletingLastPathComponent(), includingPropertiesForKeys: nil)) ?? []
            where entry.lastPathComponent != version.lastPathComponent {
            try? files.removeItem(at: entry)
        }
    }

    /* The local copy, when it is the current version. `family`: the family whose folder the item is in; only what was kept as that family's answers. */
    public static func localCopy(of item: Opened, family groupId: String? = nil) -> URL? {
        guard !isOwed, let url = file(for: item, family: groupId), FileManager.default.fileExists(atPath: url.path) else { return nil }
        return url
    }

    /* The record of a kept file replaced since, while the copy it was kept as is still on this phone. */
    public static func outdatedCopy(of item: Opened, family groupId: String? = nil) -> Entry? {
        guard let version = item.node.currentVersion?.id, let entry = entry(KeptID(item, family: groupId)), entry.versionId.lowercased() != version.lowercased(), isHere(entry) else { return nil }
        return entry
    }

    /*
     * The older copy that may open in place of a version this phone hasn't got: only when `error`, what asking the server for
     * that version came to, is that the server couldn't be reached. Any answer (refused, gone, signed out) opens nothing.
     */
    public static func olderCopy(of item: Opened, family groupId: String? = nil, after error: Error) -> Entry? {
        isUnreachable(error) ? outdatedCopy(of: item, family: groupId) : nil
    }

    static func isUnreachable(_ error: Error) -> Bool {
        if case DriveAPIError.transport = error { return true }
        if case AuthError.message(let text) = error { return text == AuthError.unreachable }
        return false
    }

    /*
     * This version's copy from an earlier HushOS, still readable, under the name the file has now; false when there is none.
     * Older ones of the file go.
     */
    static func renameReadable(_ item: Opened) -> Bool {
        guard !isOwed, let destination = file(for: item) else { return false }
        let files = FileManager.default, version = destination.deletingLastPathComponent()
        if !files.fileExists(atPath: destination.path) {
            guard let earlier = ((try? files.contentsOfDirectory(at: version, includingPropertiesForKeys: nil)) ?? []).first(where: { $0.pathExtension != "part" }),
                  (try? files.moveItem(at: earlier, to: destination)) != nil else { return false }
        }
        for entry in (try? files.contentsOfDirectory(at: version.deletingLastPathComponent(), includingPropertiesForKeys: nil)) ?? []
            where entry.lastPathComponent != version.lastPathComponent { try? files.removeItem(at: entry) }
        return true
    }

    /*
     * `folder`: the kept folder it comes with. A refresh passes none and keeps what was recorded. `family`:
     * the family whose folder it is in. `byDrive`: which folder its copy was put in (`isByDrive`, as it was when that was chosen).
     * False when it wasn't recorded.
     */
    @discardableResult
    static func remember(_ item: Opened, folder: String? = nil, family groupId: String? = nil, byDrive: Bool? = nil) -> Bool {
        changing { () -> Bool in
            let at = KeptID(item, family: groupId)
            let existing = entry(at)
            let byDrive = byDrive ?? isByDrive(at)
            var list = allEntries().filter { !$0.keptID.isSame(at) }
            // Kept on its own before: it stays its own, and outlives the folder.
            let keptWith = existing.map { $0.folderId } ?? folder
            if let kept = KeptLists.sealed, let place = KeptPlace(item, family: groupId), kept.store.has(place) {
                let now = Entry(id: item.id, name: item.name, versionId: place.versionId, size: item.size, mime: item.metadata.mime,
                                keptAt: existing?.keptAt ?? ISO8601DateFormatter().string(from: Date()), workspaceId: item.node.workspaceId,
                                folderId: keptWith, groupId: at.groupId)
                // A new name alone is the list's: the card keeps the one it was sealed with.
                guard (try? kept.store.record(now, kept.key) { $0.failures[at.key] = nil }) != nil else { return false }
                if let existing, existing.sealed != true, let sealed = entry(at) { dropSuperseded(of: [sealed]) }
                return true
            }
            list.append(Entry(id: item.id, name: item.name, versionId: item.node.currentVersion?.id ?? "", size: item.size, mime: item.metadata.mime,
                              keptAt: existing?.keptAt ?? ISO8601DateFormatter().string(from: Date()), workspaceId: item.node.workspaceId,
                              folderId: keptWith, groupId: at.groupId, byDrive: byDrive ? true : nil))
            guard write(list) else { return false }
            clearKeepFailure(at)
            return true
        } ?? false
    }

    /* Fills in the workspace of an entry kept before it was recorded, once the item is open. */
    static func recordWorkspace(_ item: Opened) {
        guard allEntries().contains(where: { $0.id == item.id && $0.workspaceId == nil }) else { return }
        _ = changing { () -> Void in
            var list = allEntries()
            guard let index = list.firstIndex(where: { $0.id == item.id && $0.workspaceId == nil && $0.groupId == nil }) else { return }
            list[index].workspaceId = item.node.workspaceId
            write(list)
        }
    }

    /* This copy goes. False when anything of it is still here. */
    @discardableResult
    public static func forget(_ at: KeptID) -> Bool {
        changing { () -> Bool in
            let gone = entries().filter { $0.keptID.isSame(at) }.map { forget($0) }.allSatisfy { $0 }
            // What a keep that never finished left, with no entry to name it.
            dropUnfinished(at)
            return gone
        } ?? false
    }

    @discardableResult
    static func forget(_ entry: Entry) -> Bool { forget([entry]) }

    /*
     * Exactly these copies. Each is written down as meant to go before the list changes, a sealed one by KeptStore (`send`) and a
     * readable one here (`note`), so none comes back by itself, and what a stop or the disk left goes at a later look
     * (`dropLeftovers`). False when anything of them is still here, on the list or not.
     */
    private static func forget(_ entries: [Entry]) -> Bool {
        if entries.isEmpty { return true }
        return changing { () -> Bool in
            guard isKnown(), let versions = try? folders(of: entries).flatMap(versions), note(versions), removeSealed(entries) else { return false }
            let left = others(than: entries)
            guard left.count == allEntries().count || write(left) else { return false }
            dropRemoved()
            return versions.allSatisfy(KeptOwed.isGone)
        } ?? false
    }

    /*
     * Kept files that can't be opened here (`KeptLists.unopened`): they stay until the person removes them, and one a later
     * HushOS sealed (`newer`) opens once this one is updated.
     */
    public struct Unopened: Sendable, Equatable {
        /* Those no entry names: no name of theirs can be told either. */
        public struct Unnamed: Sendable, Equatable, Identifiable {
            let places: Set<KeptPlace>
            public let newer: Bool
            public var id: Bool { newer }
            /* The files, whichever versions of them. */
            public var count: Int { Set(places.map(\.item)).count }
        }

        private let named: [KeptID: Bool]
        public let unnamed: [Unnamed]
        public var isEmpty: Bool { named.isEmpty && unnamed.isEmpty }
        public var unnamedCount: Int { unnamed.reduce(0) { $0 + $1.count } }

        /* Nil for one that opens, as far as is known. */
        public func isNewer(_ at: KeptID) -> Bool? { named[at] }

        public init() { (named, unnamed) = ([:], []) }

        init(_ found: [KeptPlace: KeptDoubt], among entries: [Entry]) {
            var named: [KeptID: Bool] = [:], rest = found
            for entry in entries where entry.sealed == true {
                if let doubt = KeptPlace(entry).flatMap({ rest.removeValue(forKey: $0) }) { named[entry.keptID] = doubt == .newer }
            }
            self.named = named
            unnamed = [false, true].compactMap { newer in
                let places = Set(rest.filter { ($0.value == .newer) == newer }.keys)
                return places.isEmpty ? nil : Unnamed(places: places, newer: newer)
            }
        }
    }

    /* Read from the disk: not on the main thread (`apart`). */
    public static func unopened() -> Unopened { Unopened(KeptLists.unopened(), among: allEntries()) }

    /* Those of them that still don't open go, without a key or a list. False when anything of them is still here. */
    @discardableResult
    public static func forget(_ unopened: Unopened.Unnamed) -> Bool {
        changing { () -> Bool in
            let going = KeptLists.unopened().keys.filter(unopened.places.contains)
            let sealed = KeptLists.sealed
            return (try? (sealed?.store ?? KeptStore(userId: "")).remove(versions: going, sealed?.key)) != nil
        } ?? false
    }

    /* What a keep that was given up left of a file nothing else keeps. */
    public static func dropUnfinished(_ at: KeptID) {
        _ = changing { () -> Void in
            dropUnfinishedSealed(at)
            guard isListed() else { return }
            for byDrive in at.groupId == nil && at.workspaceId != nil ? [true, false] : [false] {
                let place = folder(at.id, workspace: at.workspaceId ?? "", family: at.groupId, byDrive: byDrive)
                if !allEntries().contains(where: { folder(for: $0) == place }) { try? FileManager.default.removeItem(at: place) }
                else if at.groupId != nil { try? FileManager.default.removeItem(at: staging(in: place)) }
            }
        }
    }

    /* What had come down of the file, and a version put in its place that never got as far as the list. Not named is not proof while nothing can be said of what is kept. */
    private static func dropUnfinishedSealed(_ at: KeptID) {
        guard let kept = KeptLists.sealed else { return }
        let id = at.id.lowercased(), family = at.groupId?.lowercased(), drive = at.workspaceId?.lowercased()
        try? kept.store.dropUnfinished({ $0.nodeId == id && $0.groupId == family && (drive == nil || $0.workspaceId == drive) },
                                       named: Set(kept.entries.compactMap(KeptPlace.init)), kept.key)
    }

    /*
     * Kept copies are decrypted files: they belong to the account that kept them and
     * nobody else (AccountStore removes them with the rest of the account's data).
     */
    public static func forgetAll() {
        // The account is leaving: what it kept goes whether or not the lock is had. The Files extension adds nothing here,
        // and a copy of the app's own on its way is refused by its session (TemporaryCopies.endAccount, before this).
        func forget(alone: Bool) {
            _ = owed.leave(alone: alone)
            defaults.removeObject(forKey: key)
            defaults.removeObject(forKey: foldersKey)
            defaults.removeObject(forKey: failuresKey)
            // Left by an earlier version that recorded the owner here (AccountStore records it now).
            defaults.removeObject(forKey: "offline.owner")
            KeptLists.clear()
        }
        if changing({ forget(alone: true) }) == nil { forget(alone: false) }
    }
}

/* How an item stopped being shared with this account. In its owner's Trash (`trashed`) it may come back: what was kept of it stays. */
public enum SharedEnd: Sendable { case gone, trashed }

extension Vault {
    /* What is kept, as this process has it open: exactly the row of its own drive, never another's of the same id. */
    public func row(of kept: Offline.KeptID) -> Opened? {
        // Kept before its drive was recorded: whichever row of that id is held.
        guard let workspace = kept.workspaceId else { return openedItem(kept.id) }
        return isFamilyWorkspace(workspace) == (kept.groupId != nil) ? item(NodeRef(workspaceId: workspace, nodeId: kept.id)) : nil
    }

    /* What a removal couldn't delete, and what the last account left, goes if it can by now: asked at every look at what is kept. */
    public nonisolated func dropLeftovers() {
        Offline.dropOwed()
        copySession.whileOpen { Offline.dropRemoved() }
    }

    /* A folder kept on this phone from now on; false when it couldn't be, or this session ended. */
    public nonisolated func rememberFolder(_ folder: Opened, family groupId: String? = nil) -> Bool {
        copySession.whileOpen { Offline.rememberFolder(folder, family: groupId) } ?? false
    }

    /*
     * A file that couldn't be kept, recorded only while this session stands: a sign-out is what stops a keep under way, and
     * must not be written down as its failure after the wipe. `keep`: a family's file, and nothing of it once its family or
     * folder was let go of since the keep was asked for.
     */
    public nonisolated func recordKeepFailure(_ file: Offline.KeptID, folder folderId: String, reason: String, keep: FamilyKeep? = nil) {
        copySession.whileOpen {
            _ = Offline.changing { () -> Void in
                if keep?.stands != false { Offline.recordKeepFailure(file, folder: folderId, reason: reason) }
            }
        }
    }

    /* Keeps a file: downloads its current version, sealed as the server has it, and records it. */
    public func keepDownloaded(_ item: Opened, folder: String? = nil, progress: @Sendable (Double) -> Void = { _ in }) async throws {
        // A family folder's file comes down through its family alone (FamilyKeeps), never this path.
        try refuseFamilyWrite(item.node.workspaceId)
        Offline.separate()
        let at = Offline.KeptID(item, family: nil)
        guard !item.isFolder, let place = KeptPlace(item, family: nil) else { throw DriveAPIError.server(400, "Only files can be kept downloaded.") }
        // The session's: a sign-out while it comes down leaves nothing kept (TemporaryCopies.copyGate).
        let gate = copyGate(familyWorkspace: nil)
        let key = try await keepable()
        // Renamed elsewhere, its version is already here under its old name: recording it is enough, nothing comes down.
        if try !Offline.hasSealed(place), try !gate.perform({ Offline.renameReadable(item) }) {
            let store = KeptStore(userId: session.userId, within: { try gate.perform($0); return true })
            // Cut off, it goes on from here at the next try (KeptStore.partLife); given up, `Offline.dropUnfinished` takes it.
            let opened = try await bring(item.id, ref: item.ref, expectedVersionId: item.node.currentVersion?.id, sealed: true, to: { try store.partial(place, $0) },
                                         gate: gate, progress: progress)
            try await Self.putSealed(item, opened.content, at: place, key, userId: session.userId, gate: gate, check: {})
        }
        try recordKept(item, folder: folder, gate: gate)
    }

    /* The kept key, once what is kept is ready to be kept in (`startKept`). A disk that didn't answer is asked again, as a busy server is. */
    func keepable() async throws -> KeptFileKey {
        do { return try await startKept().key } catch KeptDoubt.unreadable { throw Offline.notRecorded }
    }

    /* Checked again where it is recorded: a folder proven a family's while the file came down keeps nothing of it (its items open through its ledger alone), and the copy just made goes. */
    func recordKept(_ item: Opened, folder: String?, gate: FamilyCopyGate) throws {
        if isFamilyWorkspace(item.node.workspaceId) {
            Offline.forget(Offline.KeptID(item, family: nil))
            throw FamilyFailure(message: FamilyWords.couldntCheckKeys)
        }
        // A readable copy that no entry named may have gone since it was found (its removal finished meanwhile, in the Files
        // extension too, so looked for in the change that records it): the next try fetches it.
        guard try gate.perform({
            Offline.changing { (Offline.isSealed(item) || Offline.localCopy(of: item) != nil) && Offline.remember(item, folder: folder) } ?? false
        }) else { throw Offline.notRecorded }
    }

    /*
     * What came down whole, put in its place with the card that opens it; `fetched`: put together first from the pieces a
     * background session left in that folder. Off the vault's actor: it reads the whole file back. `check` throws where it may
     * not be kept any more.
     */
    static func putSealed(_ item: Opened, _ content: Content, at place: KeptPlace, _ key: KeptFileKey, userId: String, gate: FamilyCopyGate,
                          fetched directory: URL? = nil, check: @escaping @Sendable () throws -> Void) async throws {
        let card = CopyCard(content: content, name: item.name, mime: item.metadata.mime, modified: item.metadata.modified, sealedHere: false)
        try await KeptLists.apart {
            let store = KeptStore(userId: userId, within: { try gate.perform($0); return true })
            let part = try store.partial(place, content)
            do {
                if let directory { try Self.assemble(content, from: directory, to: part, gate: gate) }
                _ = try store.place(card, at: place, key, RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil), check: check)
            } catch CoreError.Sealed(let words) {
                // Damage on the way to the disk, or on it: the next try starts from nothing.
                try? FileManager.default.removeItem(at: part)
                throw CoreError.Sealed(message: words)
            } catch KeptDoubt.unreadable { throw Offline.notRecorded }
        }
    }

    /* The fetched `chunk-N` files, sealed as they came, one after the other into `part`, while the session (and a family's folder) stands. `place` opens them all. */
    private static func assemble(_ content: Content, from directory: URL, to part: URL, gate: FamilyCopyGate) throws {
        if !FileManager.default.fileExists(atPath: part.path) { try gate.perform { _ = FileManager.default.createFile(atPath: part.path, contents: nil) } }
        let layout = try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)
        let held = try KeptStore.pieces(part, content)
        guard held < layout.chunkCount else { return }
        let handle = try FileHandle(forWritingTo: part)
        defer { try? handle.close() }
        try handle.truncate(atOffset: held * (layout.chunkBytes + layout.tagBytes))
        try handle.seekToEnd()
        for index in held ..< layout.chunkCount {
            let ciphertext = try Data(contentsOf: directory.appendingPathComponent("chunk-\(index)"))
            try gate.perform { try handle.write(contentsOf: ciphertext) }
        }
    }

    /* What keeping a folder keeps: every file in it and its subfolders, not in the trash, and what in them doesn't open here. */
    public struct FolderFiles: Sendable {
        public var files: [Opened] = []
        public var unreadable: [UnreadableItem] = []
        /* The folders whose listings were read whole, lowercased. */
        var listed: Set<String> = []
        /* A folder inside couldn't be read: what isn't found may be in it. */
        var partial = false
    }

    public func filesUnder(_ folderId: String) async throws -> FolderFiles {
        var found = FolderFiles()
        var queue = [folderId]
        while let id = queue.first {
            queue.removeFirst()
            guard !found.listed.contains(id.lowercased()) else { continue }
            let contents: FolderContents
            // One inside that went since it was listed takes what is in it, never the folder it was in.
            do { contents = try await self.contents(of: id) } catch DriveAPIError.notFound where id != folderId {
                found.partial = true
                continue
            }
            found.listed.insert(id.lowercased())
            found.unreadable += contents.unreadable
            if contents.unreadable.contains(where: \.isFolder) { found.partial = true }
            for child in contents.items where child.node.trashedAt == nil {
                if child.isFolder { queue.append(child.id) } else if child.node.currentVersion != nil { found.files.append(child) }
            }
        }
        return found
    }

    /*
     * The files kept with `folder` that left it, by the walk just made of it. Not among its files is an answer only when every
     * folder inside was read. Otherwise it may be in the one that wasn't, wherever it was before: it goes only once the
     * server says it is gone, or lists it now in a folder outside.
     */
    public func leftKept(_ folder: Offline.KeptFolder, _ found: FolderFiles) async -> [Offline.KeptID] {
        let files = Set(found.files.map { $0.id.lowercased() }).union(found.unreadable.map(\.id.nodeId))
        var left: [Offline.KeptID] = []
        for entry in Offline.entries(of: folder) where !files.contains(entry.id.lowercased()) {
            let ref = NodeRef(workspaceId: entry.workspaceId ?? folder.workspaceId, nodeId: entry.id)
            if !found.partial { left.append(entry.keptID); continue }
            if await isGone(ref) { left.append(entry.keptID) } else if await isOutside(ref, folder.id) { left.append(entry.keptID) }
        }
        return left
    }

    /* Whether the server lists this item, now, in a folder that is neither `kept` nor inside it. */
    private func isOutside(_ ref: NodeRef, _ kept: String) async -> Bool {
        guard let parent = (opened[ref]?.node ?? catalogueClosed[ref])?.parentId, parent.lowercased() != kept.lowercased(),
              let now = try? await listChildren(of: parent, in: ref.workspaceId), now.children.contains(where: { $0.ref == ref }) else { return false }
        return !(now.ancestors + [now.folder]).contains { $0.id.lowercased() == kept.lowercased() }
    }

    /*
     * Whether the server says this very item is gone: its row in the trash, its tombstone, or a 404 for it by itself, asked of
     * the drive it is in. A row that doesn't open says nothing of the kind, and neither does no answer.
     */
    private func isGone(_ ref: NodeRef) async -> Bool {
        let own = ref.workspaceId == workspace?.workspaceId.lowercased()
        if let row = opened[ref]?.node ?? catalogueClosed[ref] {
            if row.trashedAt != nil { return true }
            // This drive's rows follow its feed; a share's are only as it was last listed, so its server is asked.
            if own { return false }
        }
        return await goneByItself(ref, isFolder: false)
    }

    /* Whether the server itself answers for this very item that it isn't there, or is in the Trash; any other failure throws. */
    func answersGone(_ ref: NodeRef, isFolder: Bool) async throws -> Bool {
        do {
            if isFolder {
                _ = try await api.children(of: ref.nodeId, workspaceId: ref.workspaceId, after: nil, certain: true)
            } else {
                _ = try await api.versions(of: ref.nodeId, workspaceId: ref.workspaceId, certain: true)
            }
        } catch DriveAPIError.notFound, DriveAPIError.trashed { return true }
        return false
    }

    /*
     * Whether an item is gone itself, by the server's own 404 for it. While it refuses a whole drive or share, it answers 404
     * for everything in it. So after the first the drive is asked for, and the shares for an item of one: a share the server no
     * longer lists has ended, and what was kept from it goes. Then the item once more, now that what it is in is served. A drive
     * answered as another than this vault opened says nothing: what is in the one opened is no share's. Any question without an
     * answer decides nothing either, and the copy stays.
     */
    private func goneByItself(_ ref: NodeRef, isFolder: Bool) async -> Bool {
        guard (try? await answersGone(ref, isFolder: isFolder)) == true else { return false }
        guard let drive = try? await api.workspace(), drive.grant != nil,
              drive.workspaceId.lowercased() == shownWorkspace?.workspaceId.lowercased() else { return false }
        if ref.workspaceId.lowercased() != drive.workspaceId.lowercased() {
            guard let shares = try? await api.sharedWithMe() else { return false }
            guard shares.contains(where: { $0.workspaceId.lowercased() == ref.workspaceId.lowercased() }) else { return true }
        }
        return (try? await answersGone(ref, isFolder: isFolder)) == true
    }

    /*
     * Whether a kept folder of this drive or of a share is gone, so that its copies go too. Asked once its listing was answered
     * 404, which counts for nothing here: it may have been a proxy's.
     */
    public func keptFolderGone(_ folder: Offline.KeptFolder) async -> Bool {
        await goneByItself(NodeRef(workspaceId: folder.workspaceId, nodeId: folder.id), isFolder: true)
    }

    /*
     * How this item stopped being shared, or nil while the server doesn't say it did: it is shared further up as well, or
     * was, and only the server knows. In its owner's Trash no share opens it either, but a file's versions are served from
     * there: asked what is in it, the server says so. Only its own 409: a file that is there is answered 404, as no folder.
     */
    public func sharedItemEnd(_ ref: NodeRef, isFolder: Bool) async -> SharedEnd? {
        if await goneByItself(ref, isFolder: isFolder) { return .gone }
        guard !isFolder else { return nil }
        do {
            _ = try await api.children(of: ref.nodeId, workspaceId: ref.workspaceId, after: nil, certain: true)
        } catch DriveAPIError.trashed { return .trashed } catch {}
        return nil
    }

    /*
     * The files kept on their own out of a share that ended while its owner still shares something else: their workspace
     * alone doesn't tell. One shared by itself stands while `roots`, the shares the server just listed, names it; one from
     * inside a shared folder is asked about, and only an answer that it is gone ends it (`isGone`).
     */
    public func endedShareFiles(roots: Set<String>, shared: Set<String>) async -> Set<Offline.KeptID> {
        guard let own = try? await workspaceId().lowercased() else { return [] }
        let (roots, shared) = (Set(roots.map { $0.lowercased() }), Set(shared.map { $0.lowercased() }))
        var ended: Set<Offline.KeptID> = []
        for entry in Offline.entries() where entry.groupId == nil && entry.folderId == nil {
            guard let drive = entry.workspaceId?.lowercased(), drive != own, shared.contains(drive), !roots.contains(entry.id.lowercased()) else { continue }
            if await isGone(NodeRef(workspaceId: drive, nodeId: entry.id)) { ended.insert(entry.keptID) }
        }
        return ended
    }

    /*
     * Brings kept copies up to the current version (replaced elsewhere: fetched again); returns the ones
     * that could not be, with why. A copy goes only on the server's answer about its own file: a trashed
     * row, its tombstone, or a 404 for it (`isGone`; a tombstone goes by once, then nothing names the
     * file). One whose row doesn't open keeps the copy made while it did. A file kept out of a share
     * this session has not opened is left alone until it is.
     */
    public func refreshOffline(_ ids: Set<String>, progress: @Sendable @escaping (String, Double) -> Void = { _, _ in }) async -> [String: Error] {
        var failed: [String: Error] = [:]
        Offline.separate()
        let own = try? await workspaceId()
        // A family's copies follow their folder's own feed (Vault.followKept), never this account's.
        for entry in Offline.entries() where entry.groupId == nil && ids.contains(entry.id) {
            // Its own row, in the drive it was kept from: another drive's of the same id says nothing about it. An entry from before
            // the drive was recorded is whichever one's row this process holds, or this drive's once its feed has named it.
            let at: NodeRef
            if let workspace = entry.workspaceId { at = NodeRef(workspaceId: workspace, nodeId: entry.id) }
            else if let held = opened.ref(for: entry.id) { at = held }
            else if let own, case let ref = NodeRef(workspaceId: own, nodeId: entry.id), catalogueClosed[ref] != nil || feedDeleted.contains(ref.nodeId) { at = ref }
            // Not known to be this drive's: its 404 would be a share's file's too, so nothing is asked and the copy stays.
            else { continue }
            let item: Opened
            if let known = opened[at] {
                item = known
            } else if at.workspaceId != own?.lowercased() {
                // Only this drive's answers are proof: a share this session hasn't opened is left alone until it is.
                continue
            } else if let found = try? await resolve(entry.id), found.ref == at {
                item = found
            } else {
                if await isGone(at) { Offline.forget(entry.keptID) }
                continue
            }
            Offline.recordWorkspace(item)
            if item.isFolder || item.node.trashedAt != nil { Offline.forget(entry.keptID); continue }
            if Offline.isSealed(item) { continue }
            if let copy = Offline.file(for: item, byDrive: entry.byDrive == true), FileManager.default.fileExists(atPath: copy.path) { continue }
            do {
                try await keepDownloaded(item) { progress(entry.id, $0) }
            } catch {
                // The error's text can carry the file's name or path: only its type is public.
                offlineLog.warning("refreshing the kept copy of \(entry.id, privacy: .public) failed: \(String(describing: type(of: error)), privacy: .public) \(String(describing: error), privacy: .private)")
                failed[entry.id] = error
            }
        }
        return failed
    }

    /* Whether a kept file's current version needs fetching: not on the phone under any name. */
    public func keptVersionMissing(_ id: String) -> Bool {
        guard let item = opened[id], item.node.currentVersion != nil, item.node.trashedAt == nil else { return false }
        if Offline.isSealed(item) { return false }
        // Wherever it was put (`isByDrive`), without reading the list: asked of every file of a kept folder at each look.
        return ![true, false].contains { byDrive in
            guard let folder = Offline.file(for: item, byDrive: byDrive)?.deletingLastPathComponent() else { return false }
            return ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []).contains { $0.pathExtension != "part" }
        }
    }
}

/*
 * A keep split for a background transfer: planned here (the chunk ranges and a
 * presigned address), fetched by the system's background session into
 * `chunk-N` files while the app may be closed, then put together here into the
 * kept file, sealed as they came.
 */
public struct KeepPlan: Codable, Sendable, Equatable {
    public let nodeId: String
    public let versionId: String
    public let name: String
    public let chunkCount: Int
    /* Inclusive byte ranges by chunk index, as the Range header takes them. */
    public let ranges: [Int: [UInt64]]
    public var url: String
}

extension Vault {
    public func planKeep(_ item: Opened) async throws -> KeepPlan {
        // A family folder's file comes down through its family alone (FamilyKeeps), never this path.
        try refuseFamilyWrite(item.node.workspaceId)
        return try await keepPlan(item)
    }

    /* The same for a row already checked to be its family's, or to be no family's. */
    func keepPlan(_ item: Opened) async throws -> KeepPlan {
        guard !item.isFolder, let current = item.node.currentVersion else { throw DriveAPIError.server(400, "Only files can be kept downloaded.") }
        let opened = try openVersion(item)
        let url = try await api.versionURL(opened.versionId, workspaceId: item.node.workspaceId)
        // Every chunk, padding included: the background session's fetches say no more about the size than the object does.
        let layout = try opened.layout
        var ranges: [Int: [UInt64]] = [:]
        for index in 0 ..< layout.chunkCount {
            let range = try opened.range(index)
            ranges[Int(index)] = [range.start, range.end]
        }
        return KeepPlan(nodeId: item.id, versionId: current.id, name: item.name, chunkCount: Int(layout.chunkCount), ranges: ranges, url: url.url)
    }

    /* A fresh address when the plan's expired. */
    public func keepAddress(_ plan: KeepPlan) async throws -> String {
        let item = try await resolve(plan.nodeId)
        return try await api.versionURL(plan.versionId, workspaceId: item.node.workspaceId).url
    }

    /* The fetched `chunk-N` files in `directory` put together into the kept file, and recorded; a replaced file is refused. */
    public func assembleKeep(_ plan: KeepPlan, from directory: URL, folder: String? = nil) async throws {
        // The session's: a sign-out while it is put together leaves nothing kept.
        let gate = copyGate(familyWorkspace: nil)
        let item = try await resolve(plan.nodeId)
        guard !isFamilyWorkspace(item.node.workspaceId) else { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
        Offline.separate()
        guard item.node.currentVersion?.id == plan.versionId, let place = KeptPlace(item, family: nil) else { throw changed(plan) }
        let content = try openVersion(item).content
        let key = try await keepable()
        if !Offline.hasSealed(place) { try await Self.putSealed(item, content, at: place, key, userId: session.userId, gate: gate, fetched: directory, check: {}) }
        try recordKept(item, folder: folder, gate: gate)
    }

    func changed(_ plan: KeepPlan) -> DriveAPIError { .server(409, "“\(plan.name)” changed while it was being kept; it will be fetched again.") }
}
