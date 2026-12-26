import Foundation

/*
 * What Save to HushOS was handed while App lock is on. The lock key is the app's alone, so the sheet can seal nothing: the files wait
 * here as they came, READABLE, until HushOS is unlocked and takes them into its queue. Each file and note has complete protection, so none
 * of it can be read while the phone is locked, and all of it is out of backups. It goes as it is taken in, and with the account
 * (`AccountStore.accountFiles`).
 */
public struct ShareWaiting: Codable, Sendable, Equatable {
    public struct File: Codable, Sendable, Equatable {
        /* Its name in the folder, and the upload's in the queue: one handed over that didn't go from here is known by it. */
        public let id: UUID
        public let name: String
        public let mime: String?
        /* The sheet's copy of it. */
        let copy: URL?

        public init(name: String, mime: String?, copy: URL) { (id, self.name, self.mime, self.copy) = (UUID(), name, mime, copy) }
        private enum CodingKeys: CodingKey { case id, name, mime }
        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            (id, name, mime, copy) = (try values.decode(UUID.self, forKey: .id), try values.decode(String.self, forKey: .name),
                                      try values.decodeIfPresent(String.self, forKey: .mime), nil)
        }
    }

    let owner: AccountOwner
    let made: Date
    let files: [File]

    static let folderName = "share-waiting"
    private static let note = "note.json"
    public static var folder: URL { Unbacked.group.appendingPathComponent(folderName, isDirectory: true) }

    /* A folder still being filled by a sheet; its name goes with the last step. */
    private static let filling = "filling-"

    /* Where a sheet that can seal nothing copies what it is given, from the first byte on: as unreadable while the phone is locked as what waits here. */
    public static func sheet(in root: URL = folder) -> URL {
        let made = root.appendingPathComponent(filling + UUID().uuidString, isDirectory: true)
        Unbacked.folder(root)
        try? FileManager.default.createDirectory(at: made, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
        ShareHandoff.claim(made)
        return made
    }

    /* The bytes alone: a copy the system makes keeps the protection of what it was made from, and one that can't be written keeps it for good. */
    public static func copy(_ file: URL, to target: URL) throws {
        let from = try FileHandle(forReadingFrom: file)
        defer { try? from.close() }
        guard FileManager.default.createFile(atPath: target.path, contents: nil, attributes: [.protectionKey: FileProtectionType.complete, .posixPermissions: 0o600]) else { throw CocoaError(.fileWriteUnknown) }
        // Half of one is no use, and takes the room the others need.
        var whole = false
        defer { if !whole { try? FileManager.default.removeItem(at: target) } }
        let to = try FileHandle(forWritingTo: target)
        defer { try? to.close() }
        while try autoreleasepool(invoking: {
            guard let part = try from.read(upToCount: 1 << 20), !part.isEmpty else { return false }
            try to.write(contentsOf: part)
            return true
        }) {}
        whole = true
    }

    /* What a sheet copied before the lock was turned on, and that folder from here on: a start of HushOS leaves it alone then (`Unbacked.apply`). */
    public static func shut(_ staging: URL) {
        try? Data().write(to: staging.appendingPathComponent(shutMark))
        for copy in places(in: staging) ?? [] { protect(copy) }
    }
    private static let shutMark = "shut"
    static func isShut(_ staging: URL) -> Bool { FileManager.default.fileExists(atPath: staging.appendingPathComponent(shutMark).path) }

    public static func protect(_ copy: URL) {
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: copy.path)
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: copy.path)
    }

    /*
     * All of `files` or none of them: put together under a name nobody takes from, then given its own in one step. The sheet's copies
     * go then, and stay until then, to try again. `stands`: whether `owner` is still who is signed in.
     */
    public static func leave(_ files: [File], of owner: AccountOwner, in root: URL = folder, now: Date = Date(), stands: () -> Bool) throws {
        let disk = FileManager.default, id = UUID().uuidString
        let made = root.appendingPathComponent(filling + id, isDirectory: true), place = root.appendingPathComponent(id, isDirectory: true)
        guard stands() else { throw CocoaError(.userCancelled) }
        do {
            Unbacked.folder(root)
            try disk.createDirectory(at: made, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
            // This sheet's, while its process runs.
            ShareHandoff.claim(made)
            for file in files {
                guard let copy = file.copy else { throw CocoaError(.fileNoSuchFile) }
                // The queue reads files: a document that is really a folder would wait for good.
                guard isFile(copy) else { throw CocoaError(.fileReadUnsupportedScheme) }
                let to = made.appendingPathComponent(file.id.uuidString)
                // Written here by the sheet already, as protected: no second time, nor twice the room.
                if copy.deletingLastPathComponent().deletingLastPathComponent().path == root.path, (try? disk.linkItem(at: copy, to: to)) != nil { continue }
                try Self.copy(copy, to: to)
            }
            let note = ShareWaiting(owner: owner, made: now, files: files)
            try JSONEncoder().encode(note).write(to: made.appendingPathComponent(Self.note), options: [.atomic, .completeFileProtection])
            guard stands() else { throw CocoaError(.userCancelled) }
            try disk.moveItem(at: made, to: place)
            // A sign-out that took everything just before leaves nothing to come after it.
            guard stands() else { throw CocoaError(.userCancelled) }
        } catch {
            for left in [made, place] { try? disk.removeItem(at: left) }
            throw stands() ? error : CocoaError(.userCancelled)
        }
        for file in files { if let copy = file.copy { try? disk.removeItem(at: copy) } }
    }

    /* What became of them: `left` stays for the next time, and `lost` can't be told what it is any more, so it is gone. */
    public struct Taken: Equatable, Sendable { public var taken = 0, left = 0, lost = 0 }

    /*
     * Hands `owner`'s files over, the oldest first: `give` gets a copy of each, and only once it has it for good does the file here go.
     * It says no, and the rest stays for the next time. Cut short in between, a file comes again, under the same id, never not at
     * all. Somebody else's go.
     */
    @MainActor public static func take(for owner: AccountOwner, in root: URL = folder, temporary: URL = AppGroup.temporary, now: Date = Date(),
                                       give: (File, URL) async -> Bool) async -> Taken {
        let disk = FileManager.default
        var said = Taken()
        sweep(in: root, now: now)
        let (notes, unread, broken) = notes(in: root)
        said.left = unread.count
        // The sweep took the ones with nothing in them.
        for place in broken where (try? disk.removeItem(at: place)) != nil { said.lost += 1 }
        var refused = false
        for (note, place) in notes {
            guard note.owner == owner else { try? disk.removeItem(at: place); continue }
            var stays = false
            for file in note.files {
                let here = place.appendingPathComponent(file.id.uuidString), copy = temporary.appendingPathComponent("save-\(UUID().uuidString)")
                guard disk.fileExists(atPath: here.path) else { continue }
                // Taken before, and it couldn't go.
                if isTaken(file.id, in: root) {
                    if !gone(here, in: root) { stays = true }
                    continue
                }
                // Off the screen's own thread: one may be large.
                let copied = refused ? false : await Task.detached { (try? FileManager.default.copyItem(at: here, to: copy)) != nil }.value
                // One that can't be read now holds up no other; one that isn't taken ends it for this time.
                let given = copied ? await give(file, copy) : false
                guard given else {
                    try? disk.removeItem(at: copy)
                    if copied { refused = true }
                    stays = true
                    said.left += 1
                    continue
                }
                // The queue moved it, or copied it.
                try? disk.removeItem(at: copy)
                if !gone(here, in: root) { stays = true }
                said.taken += 1
            }
            if !stays { try? disk.removeItem(at: place) }
        }
        return said
    }

    /*
     * The queue has this one, so it goes. Where that is refused its id stays in a name of its own: the queue forgets an upload soon after
     * it landed, and it would come a second time.
     */
    private static func gone(_ file: URL, in root: URL) -> Bool {
        try? FileManager.default.removeItem(at: file)
        let mark = root.appendingPathComponent(taken + file.lastPathComponent)
        guard FileManager.default.fileExists(atPath: file.path) else { try? FileManager.default.removeItem(at: mark); return true }
        FileManager.default.createFile(atPath: mark.path, contents: nil)
        return false
    }
    private static let taken = "taken-"
    private static func isTaken(_ id: UUID, in root: URL) -> Bool { FileManager.default.fileExists(atPath: root.appendingPathComponent(taken + id.uuidString).path) }

    /* What a sheet that was ended left half filled goes, and what is left of one whose files are all taken in, whether or not anything waits. */
    public static func sweep(in root: URL = folder, now: Date = Date(), running: (Int32) -> Bool = ShareHandoff.processRuns) {
        // Those taken that couldn't go then: nothing else waiting asks for them.
        for mark in (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? [] where mark.hasPrefix(taken) {
            if let id = UUID(uuidString: String(mark.dropFirst(taken.count))) { drop([id], in: root) }
        }
        for place in places(in: root) ?? [] {
            let half = place.lastPathComponent.hasPrefix(filling)
            if half ? ShareHandoff.isLeft(place, now: now, running: running) : !holds(place) { try? FileManager.default.removeItem(at: place) }
        }
    }

    /* The files with these ids go: the queue has them. By their names, so it can be done while nothing here can be read. */
    public static func drop(_ ids: Set<UUID>, in root: URL = folder) {
        for place in places(in: root) ?? [] where !place.lastPathComponent.hasPrefix(filling) {
            for file in places(in: place) ?? [] {
                if let id = UUID(uuidString: file.lastPathComponent), ids.contains(id) { _ = gone(file, in: root) }
            }
        }
    }

    /* A file of its own: copying a link would keep the link, and not what it leads to. */
    public static func isFile(_ url: URL) -> Bool { (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true }

    /*
     * How many wait for `owner`, who is signed in here for certain: anybody else's go, whether or not one of `owner`'s is there to be
     * taken in, and with them what nobody is filling any more.
     */
    public static func look(for owner: AccountOwner, in root: URL = folder, now: Date = Date()) -> Int? {
        sweep(in: root, now: now)
        for (note, place) in notes(in: root).notes where note.owner != owner { try? FileManager.default.removeItem(at: place) }
        return count(of: owner, in: root)
    }

    /* How many of `owner`'s files wait, for the sign-out question; nil when it can't be told. */
    public static func count(of owner: AccountOwner, in root: URL = folder) -> Int? {
        guard places(in: root) != nil else { return FileManager.default.fileExists(atPath: root.path) ? nil : 0 }
        let (notes, unread, broken) = notes(in: root)
        guard unread.isEmpty, !broken.contains(where: holds) else { return nil }
        return notes.filter { $0.note.owner == owner }.reduce(0) { sum, one in
            sum + one.note.files.count { !isTaken($0.id, in: root) && FileManager.default.fileExists(atPath: one.place.appendingPathComponent($0.id.uuidString).path) }
        }
    }

    private static func places(in root: URL) -> [URL]? {
        (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil))?.filter { !$0.lastPathComponent.hasPrefix(taken) }
    }

    /* Whether any file is in it, or that can't be told. */
    private static func holds(_ place: URL) -> Bool { places(in: place)?.contains { ![note, "owner"].contains($0.lastPathComponent) } != false }

    /* `unread`: whose note can't be read now; `broken`: with no note, or one that is none. */
    private static func notes(in root: URL) -> (notes: [(note: ShareWaiting, place: URL)], unread: [URL], broken: [URL]) {
        var (notes, unread, broken): ([(note: ShareWaiting, place: URL)], [URL], [URL]) = ([], [], [])
        for place in places(in: root) ?? [] where !place.lastPathComponent.hasPrefix(filling) {
            let at = place.appendingPathComponent(note)
            guard let data = try? Data(contentsOf: at) else {
                // Only one that isn't there is given up: a removal was cut short.
                if let inside = places(in: place), !inside.contains(where: { $0.lastPathComponent == note }) { broken.append(place) } else { unread.append(place) }
                continue
            }
            if let read = try? JSONDecoder().decode(ShareWaiting.self, from: data) { notes.append((read, place)) } else { broken.append(place) }
        }
        return (notes.sorted { $0.note.made < $1.note.made }, unread, broken)
    }
}
