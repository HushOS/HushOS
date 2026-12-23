import CryptoKit
import Foundation
import HushOSClient
import HushOSCore

/*
 * Saves made in Finder and in Files. The system says what the person did to the folder on disk, with the version they had, and
 * says it again when it heard no answer. The rules are the shared client's (`save_over`, `conflict_name`,
 * crates/hushos-client/src/disk.rs); this asks the server, and carries them out.
 *
 * Nothing saved is ever dropped: over a version someone else made meanwhile it goes beside it, and over a file deleted
 * meanwhile it becomes a file again.
 */

/* Whether something in the folder is the computer's or an app's own, and stays on this device (the shared client's rule). */
public func staysOnDisk(_ name: String, folder: Bool) -> Bool { HushOSClient.staysOnDisk(name: name, folder: folder) }

/* What was sent, as the server has it now. `mine` while no newer version came after it, which is not what is on disk. */
typealias DiskLanded = (file: Opened, mine: Bool)

/* What the drive does for a save; a test's own in tests. */
protocol DiskDrive: Sendable {
    /* The item as this process holds it, read if it isn't held; nil when the server says it is gone or in the trash. */
    func held(_ id: String) async throws -> Opened?
    /* The item as the server has it now, wherever it was moved; nil when it is gone or in the trash. */
    func now(_ id: String) async throws -> Opened?
    /* The same for one this device made since `position`, which it may never have seen a row of. */
    func now(_ id: String, after position: Int) async throws -> Opened?
    /* Where the drive's feed stands, or stood a while ago: what is made from now on comes after. */
    func position() async throws -> Int
    /* The next version of `file`, refused (`DriveAPIError.stale`, `.conflicted`) unless `expected` is the one current. `sent` hears the version before it can land. */
    func publish(_ contents: DiskContents, over file: Opened, expected: String, sent: @escaping @Sendable (String) -> Void) async throws -> DiskLanded
    /* A new file. `sent` hears its id and version before it can land. */
    func add(_ contents: DiskContents, name: String, in parentId: String, sent: @escaping @Sendable (String, String) -> Void) async throws -> DiskLanded
    /* What is in a folder, as the server has it, the folder's own row read again too; nil when the folder is gone or in the trash. */
    func list(_ folderId: String) async throws -> [Opened]?
    func top() async throws -> String
}

/* The folder something is put in is gone from HushOS, or in its trash: the system makes it again first. */
public struct DiskFolderGone: Error {
    public let id: String
}

public struct DiskContents: Sendable {
    public let file: URL
    public let mime: String?
    public let thumbnail: Data?
    public let progress: @Sendable (Double) -> Void

    public init(file: URL, mime: String?, thumbnail: Data?, progress: @escaping @Sendable (Double) -> Void = { _ in }) {
        self.file = file
        self.mime = mime
        self.thumbnail = thumbnail
        self.progress = progress
    }

    /*
     * What these bytes are as `version`: the same for a save that is asked for again, and for nothing else. A size and a date
     * would be the same for another file too. Mixed with the version's id, so it says nothing of two files that are alike.
     */
    func stamp(as version: String) -> String? {
        guard let bytes = digest.of(file) else { return nil }
        var mixed = SHA256()
        mixed.update(data: Data(version.utf8))
        mixed.update(data: bytes)
        return Data(mixed.finalize()).base64EncodedString()
    }

    private let digest = Digest()

    /* Read once, a piece at a time: the file can be larger than memory, and nobody writes to it while the system lends it. */
    private final class Digest: @unchecked Sendable {
        private let lock = NSLock()
        private var known: Data?

        func of(_ file: URL) -> Data? {
            lock.withLock {
                if let known { return known }
                guard let handle = try? FileHandle(forReadingFrom: file) else { return nil }
                defer { try? handle.close() }
                var hash = SHA256()
                do {
                    while try autoreleasepool(invoking: {
                        guard let piece = try handle.read(upToCount: 4 << 20), !piece.isEmpty else { return false }
                        hash.update(data: piece)
                        return true
                    }) {}
                } catch {
                    return nil
                }
                known = Data(hash.finalize())
                return known
            }
        }
    }
}

/* Where a save ended up. */
public enum DiskSave: Sendable {
    /*
     * It is a version of the file. `current` unless someone saved over it before its answer came: `file` is theirs then, and the
     * disk has yet to hear of it. Taken for what is on disk, the next save here would go over theirs.
     */
    case saved(Opened, current: Bool)
    /* Someone else saved the file meanwhile: theirs stays the file, and what was saved here is `copy`, beside it. */
    case keptBoth(theirs: Opened, copy: Opened, current: Bool)
    /* The file was deleted meanwhile: what was saved here is a new file. */
    case savedAnew(Opened, current: Bool)
}

struct DiskSaver<Drive: DiskDrive> {
    let drive: Drive
    let journal: DiskJournal
    /* What a kept copy says it came from, and the day. */
    let device: String
    let day: String

    /*
     * New contents for a file HushOS has. `base`: the version the person had (nil: the system can't say). `name` and
     * `parentId`: what it is called and where it is on disk, for one that is gone from the server.
     */
    func save(_ id: String, _ contents: DiskContents, base: String?, name: String, in parentId: String) async throws -> DiskSave {
        var row = try await drive.held(id)
        var asked = false
        // A save before this one was never answered: what is there now decides whether there is anything to send.
        if row == nil || !journal.published(id).isEmpty { row = try await drive.now(id); asked = true }
        for _ in 0 ..< 5 {
            guard let file = row else {
                // Deleted while it was being edited: a file again, under its name, where it was or else at the top.
                let folder = try await folder(parentId)
                let made = try await once("again:\(id):\(base ?? "")", contents, name: freeName(name: name, taken: folder.names), in: folder.id)
                journal.heard(id)
                return .savedAnew(made.file, current: made.mine)
            }
            let there = file.node.currentVersion?.id ?? ""
            // These very bytes are that version, as this device sent it: its answer was lost, or never reached the system. Sent
            // again they would need room for a second.
            if let sent = journal.stamp(of: there), sent == contents.stamp(as: there) {
                journal.heard(id)
                return .saved(file, current: true)
            }
            switch saveOver(base: base, current: there, published: journal.published(id)) {
            case .replace(let expected):
                do {
                    let landed = try await drive.publish(contents, over: file, expected: expected) { version in
                        if let base { journal.sent(id, from: base, version: version, stamp: contents.stamp(as: version)) }
                    }
                    // Answered: no later save may take one of these for its own.
                    journal.heard(id)
                    return .saved(landed.file, current: landed.mine)
                } catch where Self.raced(error) {
                    // Someone else's version came first, or the file moved, or only its key did: asked what is so.
                    row = try await drive.now(id)
                    asked = true
                }
            // Never on this process's word alone, which may be behind.
            case .keepBoth where !asked:
                row = try await drive.now(id)
                asked = true
            case .keepBoth:
                // Called and placed as it is on disk: what the person has there may have a new name with its new contents.
                let folder = try await folder(parentId)
                let name = conflictName(name: name, device: device, day: day, taken: folder.names)
                let copy = try await once("copy:\(id):\(base ?? "")", contents, name: name, in: folder.id)
                // Answered too: what this device once sent for the file is no leave to go over it later.
                journal.heard(id)
                return .keptBoth(theirs: file, copy: copy.file, current: copy.mine)
            }
        }
        // A file that changes at every try: the system asks again.
        throw DriveAPIError.conflicted("This file is changing in HushOS. It saves in a moment.")
    }

    /* A file put in the folder. `key` is the system's name for it, the same each time it asks. */
    func add(_ key: String, _ contents: DiskContents, name: String, in parentId: String) async throws -> DiskLanded {
        try await once("new:\(key)", contents, name: name, in: parentId)
    }

    /*
     * One file for one wish, however often it is asked for: one whose answer was lost is found by the id it was sent under,
     * and saved over, since the contents may have changed on disk since. The system's own name for a new file is never used
     * for another; a copy's can be wished for again, and is a new copy then.
     */
    private func once(_ key: String, _ contents: DiskContents, name: String, in parentId: String) async throws -> DiskLanded {
        let landed = try await sentOnce(key, contents, name: name, in: parentId)
        if !key.hasPrefix("new:") { journal.heard(wish: key) }
        return landed
    }

    private func sentOnce(_ key: String, _ contents: DiskContents, name: String, in parentId: String) async throws -> DiskLanded {
        // In the folder it was sent to, or wherever it was moved since.
        if let made = journal.made(key), let row = try await found(made, in: parentId) {
            if row.node.currentVersion?.id == made.version, let stamp = made.stamp, stamp == contents.stamp(as: made.version) { return (row, true) }
            // A wish that was answered, and other bytes: another wish.
            if !made.answered {
                switch try await save(row.id, contents, base: made.version, name: row.name, in: parentId) {
                case .saved(let file, let current), .savedAnew(let file, let current): return (file, current)
                // Someone changed it since: what the person has here is beside it.
                case .keptBoth(_, let copy, let current): return (copy, current)
                }
            }
        }
        let position = try await drive.position()
        let note: @Sendable (String, String) -> Void = { id, version in journal.made(key, id: id, version: version, stamp: contents.stamp(as: version), after: position) }
        do {
            return try await drive.add(contents, name: name, in: parentId, sent: note)
        } catch where Self.raced(error) || Self.refusedHere(error) {
            // The folder's key changed since it was read: read again, and once more under the new one.
            guard try await drive.list(parentId) != nil else { throw DiskFolderGone(id: parentId) }
            return try await drive.add(contents, name: name, in: parentId, sent: note)
        }
    }

    private func found(_ made: DiskJournal.Made, in parentId: String) async throws -> Opened? {
        if let row = try await drive.list(parentId)?.first(where: { $0.id == made.id }) { return row }
        return try await drive.now(made.id, after: made.after)
    }

    /* A folder that is in the trash is said as a conflict of its own, which the kit has no name for: asked by listing it. */
    static func refusedHere(_ error: Error) -> Bool {
        if case DriveAPIError.server(409, _) = error { return true }
        return false
    }

    private func folder(_ id: String?) async throws -> (id: String, names: [String]) {
        if let id, let rows = try await drive.list(id) { return (id, rows.map(\.name)) }
        let top = try await drive.top()
        guard let rows = try await drive.list(top) else { throw DiskFolderGone(id: top) }
        return (top, rows.map(\.name))
    }

    /* The server's own word that an item is gone or in the trash. Any other 404 is something in between that doesn't know the address. */
    static func gone(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.trashed, DriveAPIError.notFound("This item no longer exists."): true
        default: false
        }
    }

    static func raced(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.stale, DriveAPIError.conflicted, DriveAPIError.notFound, DriveAPIError.trashed: true
        default: false
        }
    }
}

/* Writes only while the account it is about is still the one signed in (`Vault.diskWrites`). False: the account went while it wrote, and what was written goes too. */
typealias DiskWrites = @Sendable (() -> Void) -> Bool

/* A file of ids or names, gone with the account even when its last write comes after everything else of the account went. */
private func write(_ data: Data, to file: URL, _ writes: DiskWrites) {
    guard !writes({ try? data.write(to: file, options: .atomic) }) else { return }
    try? FileManager.default.removeItem(at: file)
}

/*
 * What this device sent for the folder on disk and may never have heard arrived: ids only, never a name or a byte of a
 * file. A lost or unreadable journal costs an extra copy, never a file.
 */
public final class DiskJournal: @unchecked Sendable {
    /* `answered`: no leave for a later save any more, but still what tells the same bytes when they come again. */
    struct Sent: Codable, Equatable { let id, from, version: String; let stamp: String?; let at: Date; var answered = false }
    struct Made: Codable, Equatable { let id, version: String; let stamp: String?; let after: Int; let at: Date; var answered = false }
    private struct Kept: Codable { var sent: [Sent] = []; var made: [String: Made] = [:] }

    static let path = "local/disk-saves.json"

    /* Nobody asks again after this long, and the list stays short. */
    static let kept: TimeInterval = 30 * 24 * 3600
    static let most = 500

    private let file: URL
    private let writes: DiskWrites
    // One for every journal of the process: each call has its own.
    private static let lock = NSLock()

    init(file: URL = Unbacked.local.appendingPathComponent("disk-saves.json"), writes: @escaping DiskWrites = { $0(); return true }) {
        self.file = file
        self.writes = writes
    }

    func published(_ id: String) -> [HushOSClient.Published] {
        Self.lock.withLock { read().sent.filter { $0.id == id && !$0.answered }.map { HushOSClient.Published(from: $0.from, version: $0.version) } }
    }

    func sent(_ id: String, from base: String, version: String, stamp: String? = nil) {
        change { $0.sent.append(Sent(id: id, from: base, version: version, stamp: stamp, at: Date())) }
    }

    /* What was sent as `version`, a new file's first included. */
    func stamp(of version: String) -> String? {
        Self.lock.withLock {
            let kept = read()
            return kept.sent.last { $0.version == version }?.stamp ?? kept.made.values.first { $0.version == version }?.stamp
        }
    }

    /* The system has the answer to what was last sent for the file. */
    func heard(_ id: String) {
        change { kept in for at in kept.sent.indices where kept.sent[at].id == id { kept.sent[at].answered = true } }
    }

    func heard(wish key: String) { change { $0.made[key]?.answered = true } }

    func made(_ key: String) -> Made? { Self.lock.withLock { read().made[key] } }

    func made(_ key: String, id: String, version: String, stamp: String? = nil, after position: Int) {
        change { $0.made[key] = Made(id: id, version: version, stamp: stamp, after: position, at: Date()) }
    }

    private func change(_ body: (inout Kept) -> Void) {
        Self.lock.withLock {
            var kept = read()
            body(&kept)
            let oldest = Date().addingTimeInterval(-Self.kept)
            kept.sent = Array(kept.sent.filter { $0.at > oldest }.suffix(Self.most))
            kept.made = kept.made.filter { $0.value.at > oldest }
            if kept.made.count > Self.most {
                kept.made = Dictionary(uniqueKeysWithValues: kept.made.sorted { $0.value.at > $1.value.at }.prefix(Self.most).map { ($0.key, $0.value) })
            }
            guard let data = try? JSONEncoder().encode(kept) else { return }
            write(data, to: file, writes)
        }
    }

    private func read() -> Kept {
        guard let data = try? Data(contentsOf: file) else { return Kept() }
        return (try? JSONDecoder().decode(Kept.self, from: data)) ?? Kept()
    }
}

/*
 * What was put in the folder on disk and HushOS can't take, with why, for the app to show. The system's own list has only what
 * got in once. The Finder extension writes it and the app reads it. A name is kept here until the item is saved or the account
 * goes, as the kept list's are.
 */
public final class DiskRefusals: Sendable {
    public struct Refusal: Codable, Sendable, Equatable, Identifiable {
        public let id: String
        public let name: String
        /* The system's identifier of the folder it is in. */
        public let folder: String
        public let why: String
        /* The family whose location it is in; nil for the drive's. */
        public var family: String? = nil
    }

    static let path = "local/disk-refusals.json"
    static let most = 50
    /* For reading: what is in it is the account's whose location Finder has. */
    public static let shared = DiskRefusals()

    private let file: URL
    private let writes: DiskWrites

    init(file: URL = Unbacked.local.appendingPathComponent("disk-refusals.json"), writes: @escaping DiskWrites = { $0(); return true }) {
        self.file = file
        self.writes = writes
    }

    public func read() -> [Refusal] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        return (try? JSONDecoder().decode([Refusal].self, from: data)) ?? []
    }

    /* Refused, or (`why` nil) no longer. Several files at once may be told of at once, by the drive's location and a family's, which are two processes. */
    public func note(_ id: String, name: String, folder: String, why: String?, family: String? = nil) {
        FileLock.withLock(file.path + ".lock") {
            let before = read()
            // One taken away and put back is another to the system, and the same to the person.
            var now = before.filter { $0.id != id && !($0.name == name && $0.folder == folder && $0.family == family) }
            if let why { now.append(Refusal(id: id, name: name, folder: folder, why: why, family: family)) }
            guard now != before, let data = try? JSONEncoder().encode(Array(now.suffix(Self.most))) else { return }
            write(data, to: file, writes)
        }
    }
}

/*
 * What is new in the drive's folder on disk and not in HushOS yet. A refused drive's location stays while something of it is
 * there (`FilesDomain.waits`): the system says nowhere that a new folder waits, nor a file that can't be saved. The extension
 * notes each before it asks the server, so none is between two lists while the location is judged.
 */
public final class DiskUnsent: Sendable {
    struct Item: Codable, Equatable { let id, name, folder: String }

    /* `missed`: when something couldn't be noted, which a list that is written again would otherwise not show. */
    private struct Kept: Codable, Equatable {
        var items: [Item] = []
        var missed: Date?
    }

    static let path = "local/disk-unsent.json"
    /* With that many the rest isn't noted, and the list says that it misses something. */
    static let most = 500

    private let file: URL
    private let writes: DiskWrites

    init(file: URL = Unbacked.group.appendingPathComponent(path), writes: @escaping DiskWrites = { $0(); return true }) {
        self.file = file
        self.writes = writes
    }

    /*
     * Nil when it can't be read, or something couldn't be noted: then nobody knows what waits. For a day at most, in which the
     * system has asked again for all that does, and it is noted then.
     */
    func read(now: Date = Date()) -> [Item]? {
        func lately(_ time: Date) -> Bool { now.timeIntervalSince(time) <= 24 * 3600 }
        guard let kept = kept() else { return written().map(lately) == false ? [] : nil }
        return kept.missed.map(lately) == true ? nil : kept.items
    }

    public func note(_ id: String, name: String, folder: String) {
        let item = Item(id: id, name: name, folder: folder)
        change(anew: true) { kept in
            // Asked for once more, as the system does for as long as it isn't sent.
            guard !kept.items.contains(item) else { return }
            kept.items.removeAll { $0.id == id }
            if kept.items.count < Self.most { kept.items.append(item) } else { kept.missed = Self.now() }
        }
    }

    /* In HushOS now. */
    public func sent(_ id: String) { change { $0.items.removeAll { $0.id == id } } }

    /* No longer in the folder. One noted anew meanwhile, under another name, stays. */
    func gone(_ these: [Item]) { change { $0.items.removeAll(where: these.contains) } }

    /* What the file has; nil when it can't be read. Only one that isn't there has nothing. */
    private func kept() -> Kept? {
        var there = stat()
        if stat(file.path, &there) != 0 { return errno == ENOENT ? Kept() : nil }
        return (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(Kept.self, from: $0) }
    }

    private func written() -> Date? {
        (try? FileManager.default.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date
    }

    /* In whole seconds, so that it reads back as it was written. */
    private static func now() -> Date { Date(timeIntervalSinceReferenceDate: Date().timeIntervalSinceReferenceDate.rounded(.up)) }

    /* `anew`: a list nobody can read begins again, and goes on saying that it misses something. */
    private func change(anew: Bool = false, _ body: (inout Kept) -> Void) {
        let locked = FileLock.withLock(file.path + ".lock") {
            let before = kept()
            guard before != nil || anew else { return }
            var now = before ?? Kept(missed: Self.now())
            body(&now)
            guard now != before else { return }
            if let data = try? JSONEncoder().encode(now) { write(data, to: file, writes) }
            if kept() != now { unreadable() }
        }
        if !locked { unreadable() }
    }

    /* Something isn't in it that should be: emptied, which takes no room, so that `read` knows. */
    private func unreadable() {
        guard !writes({ close(open(file.path, O_WRONLY | O_CREAT | O_TRUNC, 0o600)) }) else { return }
        try? FileManager.default.removeItem(at: file)
    }
}
