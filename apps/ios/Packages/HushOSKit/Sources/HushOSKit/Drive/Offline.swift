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
    public struct Entry: Codable, Sendable, Identifiable, Hashable {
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
        /* Somebody sent this version through a link (SentBy); nil where an earlier version of the app kept it and didn't write that down. */
        public var byLink: Bool?

        public var keptID: KeptID { KeptID(id: id, workspaceId: workspaceId, family: groupId) }
    }

    /* A folder kept on this phone: every file inside it and its subfolders, now and as they change. */
    public struct KeptFolder: Codable, Sendable, Identifiable, Hashable {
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

    static func allFolders() -> [KeptFolder] { (load([KeptFolder].self, foldersFile) ?? []).sorted { $0.keptAt > $1.keptAt } }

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
            return store(list, foldersFile)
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

    /* The folder stops being kept and every file kept with it goes; files kept on their own stay. False when nothing could be changed. */
    @discardableResult
    public static func forgetFolder(_ at: KeptID) -> Bool {
        changing { () -> Void in for folder in keptFolders() where folder.keptID.isSame(at) { forget(folder: folder) } } != nil
    }

    /* Its files first, then the folder: one cut short is still a kept folder, whose files come again or go with it. */
    static func forget(folder: KeptFolder) {
        _ = changing { () -> Void in
            for entry in entries(of: folder) { forget(entry) }
            store(allFolders().filter { $0 != folder }, foldersFile)
            let left = keepFailures()
            let mine = Set(keepFailures(in: folder.keptID).map(\.keptID.key))
            writeFailures(left.filter { !mine.contains($0.key) })
        }
    }

    /* What an ended share took off this phone, for the notice: a kept folder, or a file kept on its own. */
    public struct Unshared: Sendable, Equatable {
        public let id: String
        public let name: String
        public let workspaceId: String
    }

    /*
     * Kept copies from shares that are no longer shared with this account: the folder and
     * every file kept from that workspace go. `own` is this account's workspace; `shared`
     * the workspaces shares still open; `ended` the folders and the files kept on their own that no share
     * reaches any more although their workspace still shares something (Vault.keptInDoubt). A family's
     * are no share's and stay. `among`: what was kept when the shares were asked for; anything kept since, kept anew, from a
     * newer share or by the account that signed in meanwhile, is judged by none of that. Returns what was removed, a folder's
     * files not counted apart. `session`: the one the shares were asked for in; nothing goes once it has ended.
     */
    @discardableResult
    public static func forgetUnshared(own: String?, shared: Set<String>, ended: Set<KeptID> = [], among: SharesHere? = nil, session: CopySession? = nil) -> [Unshared] {
        if let session { return session.whileOpen { forgetUnshared(own: own, shared: shared, ended: ended, among: among) } ?? [] }
        return changing { () -> [Unshared] in
            let folders = keptFolders().filter { $0.groupId == nil && $0.workspaceId != own && (!shared.contains($0.workspaceId) || ended.contains($0.keptID)) && among?.folders.contains($0) != false }
            for folder in folders { forget(folder: folder) }
            let files = entries().filter { entry in
                guard entry.groupId == nil, let workspace = entry.workspaceId, workspace != own, among?.files.contains(entry) != false else { return false }
                return !shared.contains(workspace) || ended.contains(entry.keptID)
            }
            for entry in files { forget(entry) }
            return folders.map { Unshared(id: $0.id, name: $0.name, workspaceId: $0.workspaceId) } + files.map { Unshared(id: $0.id, name: $0.name, workspaceId: $0.workspaceId ?? "") }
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
        load([String: KeepFailure].self, failuresFile) ?? [:]
    }

    static func writeFailures(_ map: [String: KeepFailure]) {
        store(map, failuresFile)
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

    static func allEntries() -> [Entry] { (load([Entry].self, entriesFile) ?? []).sorted { $0.keptAt > $1.keptAt } }

    public static func entry(_ at: KeptID) -> Entry? { entries().first { $0.keptID.isSame(at) } }

    public static func isKept(_ at: KeptID) -> Bool { entry(at) != nil }

    @discardableResult
    static func write(_ list: [Entry]) -> Bool {
        store(list, entriesFile)
    }

    /* A test's own folder in place of the app group's, so one suite's kept files are never another's. */
    @TaskLocal static var home: URL?

    static var lists: URL? { home?.appendingPathComponent("state", isDirectory: true) }
    static func load<T: Decodable>(_ type: T.Type, _ name: String) -> T? { Unbacked.read(type, name, in: lists) }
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
        guard let url = file(for: item, family: groupId), FileManager.default.fileExists(atPath: url.path) else { return nil }
        return url
    }

    /* The record of a kept file replaced since, while the copy it was kept as is still on this phone. */
    public static func outdatedCopy(of item: Opened, family groupId: String? = nil) -> Entry? {
        guard let version = item.node.currentVersion?.id, let entry = entry(KeptID(item, family: groupId)), entry.versionId.lowercased() != version.lowercased(),
              FileManager.default.fileExists(atPath: file(for: entry).path) else { return nil }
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
            list.append(Entry(id: item.id, name: item.name, versionId: item.node.currentVersion?.id ?? "", size: item.size, mime: item.metadata.mime,
                              keptAt: existing?.keptAt ?? ISO8601DateFormatter().string(from: Date()), workspaceId: item.node.workspaceId,
                              folderId: keptWith, groupId: at.groupId, byDrive: byDrive ? true : nil, byLink: item.sentBy != nil))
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

    /* This copy goes. False when nothing could be changed. */
    @discardableResult
    public static func forget(_ at: KeptID) -> Bool {
        changing { () -> Void in
            for entry in entries() where entry.keptID.isSame(at) { forget(entry) }
            // What a keep that never finished left, with no entry to name it.
            dropUnfinished(at)
        } != nil
    }

    /* Exactly this copy: its bytes first, so an entry always names any there are. */
    static func forget(_ entry: Entry) {
        _ = changing { () -> Void in
            let others = allEntries().filter { $0 != entry }
            let place = folder(for: entry)
            // This account's own and a share's are found by their node's folder alone: one of the same id still kept keeps it.
            if !others.contains(where: { folder(for: $0) == place }) {
                try? FileManager.default.removeItem(at: place)
                guard !FileManager.default.fileExists(atPath: place.path) else { return }
            }
            write(others)
        }
    }

    /* What a keep that was given up left of a file nothing else keeps. */
    public static func dropUnfinished(_ at: KeptID) {
        _ = changing { () -> Void in
            for byDrive in at.groupId == nil && at.workspaceId != nil ? [true, false] : [false] {
                let place = folder(at.id, workspace: at.workspaceId ?? "", family: at.groupId, byDrive: byDrive)
                if !allEntries().contains(where: { folder(for: $0) == place }) { try? FileManager.default.removeItem(at: place) }
                else if at.groupId != nil { try? FileManager.default.removeItem(at: staging(in: place)) }
            }
        }
    }

    /*
     * Kept copies are decrypted files: they belong to the account that kept them and
     * nobody else (AccountStore removes them with the rest of the account's data).
     */
    public static func forgetAll() {
        // The account is leaving: what it kept goes whether or not the lock is had. The Files extension adds nothing here,
        // and a copy of the app's own on its way is refused by its session (TemporaryCopies.endAccount, before this).
        let forget = {
            store(nil as [Entry]?, entriesFile)
            store(nil as [KeptFolder]?, foldersFile)
            store(nil as [String: KeepFailure]?, failuresFile)
            store(nil as Families?, familiesFile)
            defaults.removeObject(forKey: key)
            defaults.removeObject(forKey: foldersKey)
            defaults.removeObject(forKey: failuresKey)
            // Left by an earlier version that recorded the owner here (AccountStore records it now).
            defaults.removeObject(forKey: "offline.owner")
            try? FileManager.default.removeItem(at: root())
        }
        if changing(forget) == nil { forget() }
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

    /* Keeps a file: downloads its current version into the offline store and records it. */
    public func keepDownloaded(_ item: Opened, folder: String? = nil, progress: @Sendable (Double) -> Void = { _ in }) async throws {
        // A family folder's file comes down through its family alone (FamilyKeeps), never this path.
        try refuseFamilyWrite(item.node.workspaceId)
        Offline.separate()
        let at = Offline.KeptID(item, family: nil)
        let byDrive = Offline.isByDrive(at)
        guard !item.isFolder, let destination = Offline.file(for: item, byDrive: byDrive) else { throw DriveAPIError.server(400, "Only files can be kept downloaded.") }
        // The session's: a sign-out while it comes down leaves nothing kept (TemporaryCopies.copyGate).
        let gate = copyGate(familyWorkspace: nil)
        let moved = try gate.perform { () -> Bool in
            Unbacked.folder(Offline.root())
            try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: destination.path) { return true }
            // Renamed elsewhere: the same version is already here under its old name, so move it rather than fetch it again.
            let folder = destination.deletingLastPathComponent()
            let earlier = ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []).first { $0.pathExtension != "part" }
            return earlier.map { (try? FileManager.default.moveItem(at: $0, to: destination)) != nil } ?? false
        }
        if !moved {
            do {
                // The version the kept path is named after, and no other.
                try await download(item.id, ref: item.ref, expectedVersionId: item.node.currentVersion?.id, to: destination, gate: gate, progress: progress)
            } catch {
                // A first keep that failed is nobody's to resume: its partial goes. A kept file's stays for the next refresh.
                if !Offline.isKept(at) { Offline.dropUnfinished(at) }
                throw error
            }
        }
        // Older versions of the same file go; only the current one is kept.
        let versions = destination.deletingLastPathComponent().deletingLastPathComponent()
        for entry in (try? FileManager.default.contentsOfDirectory(at: versions, includingPropertiesForKeys: nil)) ?? [] where entry.lastPathComponent != item.node.currentVersion?.id {
            try? FileManager.default.removeItem(at: entry)
        }
        // Checked again where it is recorded: a folder proven a family's while this came down keeps nothing of it (its items
        // open through its ledger alone), and the copy just made goes.
        if isFamilyWorkspace(item.node.workspaceId) {
            Offline.forget(at)
            throw FamilyFailure(message: FamilyWords.couldntCheckKeys)
        }
        guard try gate.perform({ Offline.remember(item, folder: folder, byDrive: byDrive) }) else { throw Offline.notRecorded }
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
    private func goneByItself(_ ref: NodeRef, isFolder: Bool) async -> Bool { (try? await saidGone(ref, isFolder: isFolder)) == true }

    /* The same, throwing what left a question without an answer. */
    private func saidGone(_ ref: NodeRef, isFolder: Bool) async throws -> Bool {
        guard try await answersGone(ref, isFolder: isFolder) else { return false }
        let drive = try await api.workspace()
        guard drive.grant != nil, drive.workspaceId.lowercased() == shownWorkspace?.workspaceId.lowercased() else { return false }
        if ref.workspaceId.lowercased() != drive.workspaceId.lowercased() {
            guard try await api.sharedWithMe().contains(where: { $0.workspaceId.lowercased() == ref.workspaceId.lowercased() }) else { return true }
        }
        return try await answersGone(ref, isFolder: isFolder)
    }

    /*
     * Whether a kept folder of this drive or of a share is gone, so that its copies go too. Asked once its listing was answered
     * 404, which counts for nothing here: it may have been a proxy's.
     */
    public func keptFolderGone(_ folder: Offline.KeptFolder) async -> Bool {
        await goneByItself(NodeRef(workspaceId: folder.workspaceId, nodeId: folder.id), isFolder: true)
    }

    /*
     * What stopped a new file on its way into `folder`: `error`, or that the folder is gone or in the Trash, by the server's own
     * answers now, never by a row held here. A family's is asked about beside `root`, its drive's top folder as its check found
     * it: a drive refused as a whole answers 404 for everything in it. No certain answer: `error`, which may be tried again.
     * Told meanwhile that this version is no longer served (426): that, and nothing more is asked.
     */
    public func intoFolder(_ error: Error, _ folder: String, in workspaceId: String? = nil, root: String? = nil) async -> Error {
        guard Self.asksFolder(error), let drive = workspaceId ?? opened[folder]?.node.workspaceId ?? shownWorkspace?.workspaceId else { return error }
        let ref = NodeRef(workspaceId: drive, nodeId: folder)
        do {
            guard workspaceId != nil else { return try await saidGone(ref, isFolder: true) ? FolderGone() : error }
            guard let root, root.lowercased() != folder.lowercased(), try await answersGone(ref, isFolder: true),
                  try await !answersGone(NodeRef(workspaceId: drive, nodeId: root), isFolder: true),
                  try await answersGone(ref, isFolder: true) else { return error }
            return FolderGone()
        } catch let refused { return AppUpdate.needed(refused) ? refused : error }
    }

    /*
     * Whether an upload an app before 2.0 queued is this account's: such an app wrote down whoever was signed in as the file
     * was ready, not who picked it. True for one into a folder this drive has or ever had: the phone's copy keeps a marker for
     * one deleted for good. A row of somebody's share or a family is no such proof, nor is the folder an item was last seen
     * in, which doesn't say whose drive it was. False only when neither the phone's whole copy nor the server knows the folder,
     * the server asked twice with its drive served in between. Nil without a certain answer, and for a file the app made
     * itself, by its name: it may be somebody's only copy, but a name is a hint and no proof, so it is neither removed nor
     * offered this drive.
     * Left: the server drops its own marker after 90 days, so a copy filled again after that no longer knows such a folder.
     * Throws only that this version is no longer served.
     */
    public func ownsOlderUpload(named name: String, into folder: String) async throws -> Bool? {
        if own(folder) != nil || shownWorkspace?.root?.id == folder { return true }
        guard let drive = shownWorkspace?.workspaceId, let mirror, let kept = mirror.bodies(drive, [folder]) else { return nil }
        if kept[folder] != nil { return true }
        guard mirror.state(drive)?.whole == true else { return nil }
        do {
            if try await hasFolder(folder, in: drive) { return true }
            guard !OlderUpload.madeHere(name) else { return nil }
            // It answers 404 for everything while it refuses the drive as a whole (`saidGone`, which takes the Trash for gone too).
            let served = try await api.workspace()
            guard served.grant != nil, served.workspaceId.lowercased() == drive.lowercased() else { return nil }
            return try await hasFolder(folder, in: drive)
        } catch {
            if AppUpdate.needed(error) { throw error }
            return nil
        }
    }

    /* Whether the server has the folder in this drive, in the Trash or not: false only by its own not-found. */
    private func hasFolder(_ folder: String, in drive: String) async throws -> Bool {
        do {
            _ = try await api.children(of: folder, workspaceId: drive, after: nil, certain: true)
            return true
        } catch DriveAPIError.trashed {
            return true
        } catch DriveAPIError.notFound {
            return false
        }
    }

    /* Whether `error` may be what a folder that is gone answers a new file with: nothing is asked for any other. */
    static func asksFolder(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.notFound, DriveAPIError.trashed, DriveAPIError.server(409, _), DriveAPIError.server(500, _): true
        default: false
        }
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
     * What is kept out of a share that may have ended while its owner still shares something else: its workspace alone doesn't
     * tell. A file kept on its own stands while `roots`, the shares the server just listed, name it; a folder, while one of them
     * is known to hold it. The rest is asked about (`keptGone`).
     */
    public func keptInDoubt(own: String, roots: Set<NodeRef>) -> [(ref: NodeRef, kept: Offline.KeptID, isFolder: Bool)] {
        let (own, shared) = (own.lowercased(), Set(roots.map(\.workspaceId)))
        func inDoubt(_ ref: NodeRef) -> Bool { ref.workspaceId != own && shared.contains(ref.workspaceId) && !roots.contains(ref) }
        let files = Offline.entries().compactMap { entry -> (NodeRef, Offline.KeptID, Bool)? in
            guard entry.groupId == nil, entry.folderId == nil, let drive = entry.workspaceId else { return nil }
            let ref = NodeRef(workspaceId: drive, nodeId: entry.id)
            return inDoubt(ref) ? (ref, entry.keptID, false) : nil
        }
        let folders = Offline.keptFolders().compactMap { folder -> (NodeRef, Offline.KeptID, Bool)? in
            let ref = NodeRef(workspaceId: folder.workspaceId, nodeId: folder.id)
            return folder.groupId == nil && inDoubt(ref) && within(roots, [ref]).isEmpty ? (ref, folder.keptID, true) : nil
        }
        return files + folders
    }

    /* Whether the server says of one of those that it is gone; no answer isn't one. */
    public func keptGone(_ ref: NodeRef, isFolder: Bool) async -> Bool { isFolder ? await goneByItself(ref, isFolder: true) : await isGone(ref) }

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
 * `chunk-N` files while the app may be closed, then decrypted here into the
 * kept copy. The chunk files are ciphertext; the key is opened only to decrypt.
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

    /* Decrypts the fetched `chunk-N` files in `directory` into the kept copy and records it; a replaced file is refused. */
    public func assembleKeep(_ plan: KeepPlan, from directory: URL, folder: String? = nil) async throws {
        // The session's: a sign-out while it is decrypted leaves nothing kept.
        let gate = copyGate(familyWorkspace: nil)
        let item = try await resolve(plan.nodeId)
        guard !isFamilyWorkspace(item.node.workspaceId) else { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
        Offline.separate()
        let byDrive = Offline.isByDrive(Offline.KeptID(item, family: nil))
        guard item.node.currentVersion?.id == plan.versionId, let destination = Offline.file(for: item, byDrive: byDrive) else {
            throw DriveAPIError.server(409, "“\(plan.name)” changed while it was being kept; it will be fetched again.")
        }
        let files = FileManager.default
        let partial = destination.appendingPathExtension("part")
        try gate.perform {
            Unbacked.folder(Offline.root())
            try files.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        }
        do {
            try decryptKeep(plan, item, from: directory, to: partial, gate: gate) { _ = files.createFile(atPath: partial.path, contents: nil) }
            try gate.perform {
                guard try Offline.changing({ () throws -> Bool in
                    try Offline.place(partial, at: destination)
                    return Offline.remember(item, folder: folder, byDrive: byDrive)
                }) == true else { throw Offline.notRecorded }
            }
        } catch {
            try? files.removeItem(at: partial)
            throw error
        }
    }

    /* The fetched `chunk-N` files decrypted to `partial`, each piece written while the session (and a family's folder) stands. */
    /* `making`: how the file it goes into is made (a family's only while its mark stands). */
    func decryptKeep(_ plan: KeepPlan, _ item: Opened, from directory: URL, to partial: URL, gate: FamilyCopyGate,
                     making: () throws -> Void) throws {
        let opened = try openVersion(item)
        try gate.perform(making)
        let handle = try FileHandle(forWritingTo: partial)
        defer { try? handle.close() }
        for index in 0 ..< plan.chunkCount {
            let ciphertext = try Data(contentsOf: directory.appendingPathComponent("chunk-\(index)"))
            let plaintext = try chunkDecrypt(content: opened.content, index: UInt64(index), ciphertext: ciphertext)
            try gate.perform { try handle.write(contentsOf: plaintext) }
        }
    }
}
