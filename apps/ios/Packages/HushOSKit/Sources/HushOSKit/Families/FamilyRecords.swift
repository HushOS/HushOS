import Foundation

/*
 * What this phone keeps of each family it checked: the device record the core sealed after an
 * accepted member list (the chain cache and this device's own pin, under a key from the account
 * root, bound to the account and the family), the twin of the web's `chains` store
 * (apps/web/src/lib/groups/store.ts). Beside the sealed record sit only hints in the clear: the
 * roster version the next fetch continues from (a wrong one only makes the core fetch from
 * version 1) and the family folders a wipe forgets.
 *
 * In `local/groups/`, out of backups with the rest of `local` (Unbacked), one file per account
 * and family. The app and its extensions share the folder, so every write is one
 * read-compare-write under the folder's lock: **records reach disk in commit order**, and a
 * record never replaces one at a later roster version (an acceptance that finished late, in
 * this process or another, would otherwise put back a record the next sync accepts a rollback
 * from).
 */
public struct FamilyRecords: Sendable {
    public struct Row: Codable, Sendable, Equatable {
        public let envelope: String
        public let rosterVersion: UInt64
        public let areas: [String]
        /*
         * True when `areas` holds only folders proven this family's (route 25 and the folder id derived
         * under it). Absent on records an earlier version wrote, which saved every folder a member list
         * named, a received share's among them: those areas are hints that never clear, block or let
         * go of anything (`owned`).
         */
        public let areasProven: Bool?

        public init(envelope: String, rosterVersion: UInt64, areas: [String], areasProven: Bool? = nil) {
            self.envelope = envelope
            self.rosterVersion = rosterVersion
            self.areas = areas
            self.areasProven = areasProven
        }

        /* The folders this record proves the family's: none from a record an earlier version wrote. */
        public var ownedAreas: [String] { areasProven == true ? areas : [] }
    }

    let folder: URL
    var activity: FileLock.Activity = .system
    /* The session writes and deletions are kept to: none once it ended (CopySession). Nil: unbound. */
    var session: CopySession?

    /* The same store, writing and deleting only while `session` stands. */
    func bound(to session: CopySession) -> FamilyRecords {
        var bound = self
        bound.session = session
        return bound
    }

    /* `body` while the session stands (under the copies' lock), or always when unbound; nil when it ended. */
    func whileOpen<T>(_ body: () throws -> T) rethrows -> T? {
        guard let session else { return try body() }
        return try session.whileOpen(body)
    }

    public static var shared: FamilyRecords { FamilyRecords(folder: Unbacked.local.appendingPathComponent("groups", isDirectory: true)) }

    init(folder: URL, activity: FileLock.Activity = .system) {
        self.folder = folder
        self.activity = activity
    }

    /* A lowercase UUID: the only thing a server-given id may be before it names a file or a path. */
    public static func valid(_ id: String) -> Bool {
        id.wholeMatch(of: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) != nil
    }

    private func file(_ userId: String, _ groupId: String) -> URL? {
        guard Self.valid(userId.lowercased()), Self.valid(groupId) else { return nil }
        return folder.appendingPathComponent("\(userId.lowercased())_\(groupId).json")
    }

    var lockPath: String { folder.appendingPathComponent(".lock").path }

    public func read(userId: String, groupId: String) -> Row? {
        guard let url = file(userId, groupId), let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Row.self, from: data)
    }

    /*
     * Writes `row` unless a record at a later roster version is stored, comparing under the
     * lock. False when it kept the later one; throws when the lock or the write failed, since a
     * record that may not be on disk must not be followed by a settings pin. Never over an end that isn't finished, nor against
     * `standing`: both are asked first, under the lock a wipe's delete takes too, and `Ended` is thrown.
     */
    @discardableResult
    public func put(userId: String, groupId: String, _ row: Row, standing: () -> Bool = { true }) throws -> Bool {
        guard let url = file(userId, groupId) else { throw RecordsError.busy }
        // Out of backups like the rest of `local`, made again if a sign-out removed it.
        Unbacked.folder(folder)
        var outcome: Result<Bool, Error> = .failure(RecordsError.busy)
        // An ended session writes nothing: the record there now may be the next session's.
        guard whileOpen({
            FileLock.withLock(lockPath, activity: activity) {
                do {
                    guard try endLeft(userId, groupId) == nil, standing() else { throw Ended() }
                    if let stored = read(userId: userId, groupId: groupId), stored.rosterVersion > row.rosterVersion {
                        outcome = .success(false)
                        return
                    }
                    try JSONEncoder().encode(row).write(to: url, options: .atomic)
                    outcome = .success(true)
                } catch {
                    outcome = .failure(error)
                }
            }
        }) != nil else { throw RecordsError.busy }
        return try outcome.get()
    }

    /* The families this account holds a device record of on this phone, by the record files' names. */
    public func groups(userId: String) -> [String] { groups(userId: userId, suffix: ".json") }

    /* And those a note is kept of: an end not finished, or a record that went before its family. */
    func known(userId: String) -> [String] { [".json", ".end", ".areas"].flatMap { groups(userId: userId, suffix: $0) } }

    func groups(userId: String, suffix: String) -> [String] {
        let prefix = "\(userId.lowercased())_"
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        return names.compactMap { name in
            guard name.hasPrefix(prefix), name.hasSuffix(suffix) else { return nil }
            let groupId = String(name.dropFirst(prefix.count).dropLast(suffix.count))
            return Self.valid(groupId) ? groupId : nil
        }
    }

    // MARK: Joining

    /*
     * Beside each family's record, two sealed strings only the core reads (the web keeps both in
     * IndexedDB beside its chains, store.ts): the joins record (`joins`), kept only between "They
     * match" and the end of the join, so a relaunch finishes it without asking again; and the
     * join check's escalation (`holds`), which a wrong pair leaves and every check replaces, so a
     * relaunch hides the same two words and keeps the alarm. Neither is a mark or a record: they
     * are written last-wins, under the folder's lock like the record.
     */
    public enum Kept: String, Sendable {
        case joins, holds
    }

    private func file(_ userId: String, _ groupId: String, _ kept: Kept) -> URL? { file(userId, groupId, kept.rawValue) }

    private func file(_ userId: String, _ groupId: String, _ suffix: String) -> URL? {
        guard Self.valid(userId.lowercased()), Self.valid(groupId) else { return nil }
        return folder.appendingPathComponent("\(userId.lowercased())_\(groupId).\(suffix)")
    }

    public func read(_ kept: Kept, userId: String, groupId: String) -> String? {
        guard let url = file(userId, groupId, kept), let data = try? Data(contentsOf: url) else { return nil }
        return String(data: data, encoding: .utf8).flatMap { $0.isEmpty ? nil : $0 }
    }

    /*
     * The family ended, and what is unsaved in these folders isn't deleted yet (`FamilySync.end`): noted beside the record, folder ids
     * in the clear as the record's. Only where the phone won't write that, the process holds it, for as long as the session lasts.
     * Nil when there is none. Throws when the phone can't say, which is no proof that there is none, and once the session ended.
     */
    func end(userId: String, groupId: String) throws -> [String]? {
        guard let left = try whileOpen({ Result { try endLeft(userId, groupId) } }) else { throw RecordsError.busy }
        return try left.get()
    }

    /* Whether an end is noted. So too where the phone can't say. */
    func ending(userId: String, groupId: String) -> Bool {
        do { return try end(userId: userId, groupId: groupId) != nil } catch { return true }
    }

    /* `end`, under the locks its caller holds. */
    private func endLeft(_ userId: String, _ groupId: String) throws -> [String]? {
        guard let url = file(userId, groupId, "end") else { return nil }
        let held = stillHeld(url, userId, groupId)?.workspaces
        if try DraftStore.missing(url) { return held }
        guard let data = try? Data(contentsOf: url) else { throw RecordsError.busy }
        return Set((held ?? []) + String(decoding: data, as: UTF8.self).split(separator: " ").map(String.init)).sorted()
    }

    /* An end only this process remembers, and the family's record as it was then. */
    struct EndLeft {
        let workspaces: [String]
        let record: Written?
    }

    /* One writing of a file: each puts a new one in its place. */
    struct Written: Equatable {
        let file: Int?
        let at: Date?
    }

    private func recordWritten(_ userId: String, _ groupId: String) -> Written? {
        guard let path = file(userId, groupId)?.path, let now = try? FileManager.default.attributesOfItem(atPath: path) else { return nil }
        return Written(file: now[.systemFileNumber] as? Int, at: now[.modificationDate] as? Date)
    }

    /*
     * What the process holds of an end, under the copies' lock. Nothing once the record was written since: this process writes none over
     * an end it holds, so another one accepted the family, and what is unsaved in it now may be newer than the end. Whether that one
     * finished it, or what the record was, may not be known: in doubt nothing is deleted.
     */
    private func stillHeld(_ note: URL, _ userId: String, _ groupId: String) -> EndLeft? {
        guard let account = session?.account, let held = account.endsLeft[note.path] else { return nil }
        guard let now = recordWritten(userId, groupId), now != held.record else { return held }
        account.endsLeft[note.path] = nil
        return nil
    }

    /*
     * Held by the process only while the phone won't write it, and written with the next try to finish it: another process that finishes
     * the end deletes the note, and could tell nobody else. Nothing for an ended session: its own next check finds the end.
     */
    func noteEnd(userId: String, groupId: String, _ workspaces: [String]) {
        guard let url = file(userId, groupId, "end") else { return }
        Unbacked.folder(folder)
        _ = whileOpen {
            var written = false
            FileLock.withLock(lockPath, activity: activity) {
                written = (try? Data(workspaces.joined(separator: " ").utf8).write(to: url, options: .atomic)) != nil
            }
            let record = if let before = stillHeld(url, userId, groupId) { before.record } else { recordWritten(userId, groupId) }
            session?.account.endsLeft[url.path] = written ? nil : EndLeft(workspaces: workspaces, record: record)
        }
    }

    /*
     * The folders of a record that goes while the family doesn't (`FamilySync.dropUnreadableRecord`), added to those noted before: a
     * draft knows only its folder, so without them the family's end wouldn't find it. They go with the end.
     */
    func noteAreas(userId: String, groupId: String, _ areas: [String]) throws {
        guard let url = file(userId, groupId, "areas") else { throw RecordsError.busy }
        Unbacked.folder(folder)
        var outcome: Result<Void, Error> = .failure(RecordsError.busy)
        // Read and written in one hold of the lock: another process adds to it too.
        _ = whileOpen {
            FileLock.withLock(lockPath, activity: activity) {
                outcome = Result {
                    let all = Set(try self.areas(userId: userId, groupId: groupId) + areas.map { $0.lowercased() }).sorted()
                    if !all.isEmpty { try Data(all.joined(separator: " ").utf8).write(to: url, options: .atomic) }
                }
            }
        }
        try outcome.get()
    }

    /* Throws where the phone can't say. */
    func areas(userId: String, groupId: String) throws -> [String] {
        guard let url = file(userId, groupId, "areas"), try !DraftStore.missing(url) else { return [] }
        guard let data = try? Data(contentsOf: url) else { throw RecordsError.busy }
        return String(decoding: data, as: UTF8.self).split(separator: " ").map(String.init)
    }

    /* The end is finished (only `FamilySync.end` says so): nothing remembers it any more. False when a note of it is still there, or the phone can't say. */
    func endFinished(userId: String, groupId: String) -> Bool {
        guard let url = file(userId, groupId, "end"), let areas = file(userId, groupId, "areas") else { return true }
        return whileOpen {
            // The end's own note last: it says there is something left to do.
            try? FileManager.default.removeItem(at: areas)
            guard (try? DraftStore.missing(areas)) == true else { return false }
            if !FileLock.withLock(lockPath, activity: activity, { try? FileManager.default.removeItem(at: url) }) { try? FileManager.default.removeItem(at: url) }
            guard (try? DraftStore.missing(url)) == true else { return false }
            session?.account.endsLeft[url.path] = nil
            return true
        } ?? false
    }

    /* Throws when the lock or the write failed: a joins record that may not be on disk must not be followed by its acceptance. */
    public func put(_ kept: Kept, userId: String, groupId: String, _ value: String) throws {
        guard let url = file(userId, groupId, kept) else { throw RecordsError.busy }
        Unbacked.folder(folder)
        var outcome: Result<Void, Error> = .failure(RecordsError.busy)
        guard whileOpen({
            FileLock.withLock(lockPath, activity: activity) {
                outcome = Result { try Data(value.utf8).write(to: url, options: .atomic) }
            }
        }) != nil else { throw RecordsError.busy }
        try outcome.get()
    }

    public func delete(_ kept: Kept, userId: String, groupId: String) {
        guard let url = file(userId, groupId, kept) else { return }
        // An ended session deletes nothing: the file there now may be the next session's.
        _ = whileOpen {
            if !FileLock.withLock(lockPath, activity: activity, { try? FileManager.default.removeItem(at: url) }) {
                try? FileManager.default.removeItem(at: url)
            }
        }
    }

    public func delete(userId: String, groupId: String) {
        guard let url = file(userId, groupId) else { return }
        // A wipe goes through even when the lock can't be had: nothing it removes is a mark another write needs. An ended
        // session deletes nothing: the record there now may be the next session's.
        _ = whileOpen {
            if !FileLock.withLock(lockPath, activity: activity, { try? FileManager.default.removeItem(at: url) }) {
                try? FileManager.default.removeItem(at: url)
            }
        }
    }

    /* The family's end was found while a check asked, or isn't finished: an older answer is not kept. */
    struct Ended: Error {}

    enum RecordsError: Error, LocalizedError {
        case busy
        var errorDescription: String? { "This device couldn’t save its check of the family. Try again." }
    }
}
