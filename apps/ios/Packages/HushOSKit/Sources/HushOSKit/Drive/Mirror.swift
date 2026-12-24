import Foundation
import HushOSClient
import SQLite3

/*
 * The tree mirror, as the web keeps one in IndexedDB: every row of a workspace as the server sends it, in SQLite in the app
 * group so the app and the Files extension read the same file. Rows are envelopes and ids, the same bytes the server holds;
 * no name or key ever lands here. It is the store the shared crate drives (crates/hushos-client, docs/client-design.md
 * section 4): where a workspace stands (`state`), one batch at a time that is refused unless the mirror is where the batch
 * expects (`commit`), and every row's shape with the state it stands at, read together (`shapes`). The shape is kept in
 * columns beside the server's JSON, so building the tree reads no JSON back, and so is the server's plain `updatedAt`, so
 * Recent's rows are found without opening any (`recentIds`). Thumbnail trailers are kept beside the rows, still sealed,
 * so a list draws its pictures without a round trip and nothing readable sits on disk.
 *
 * Nothing fetched is written once what it is of went from the phone: a document or a thumbnail is kept through the gate
 * taken before it was asked for (`Vault.copyGate`), under the lock a sign-out, another account's sign-in and a family's
 * let-go move under, and the feed's batches the same way (`CopySession.whileOpen`). Those locks are the process's own. Between
 * processes the store says it: a wipe moves its generation in the transaction that empties it, and every write first reads, in
 * its own transaction, that nobody wiped it since this mirror was opened (`writing`).
 *
 * A family's folders are workspaces of their own beside this account's drive, named in lowercase. Each has a count that a
 * let-go moves in the transaction that empties it (`letGo`): what was asked for before is refused after, in any process.
 */
final class Mirror {
    private(set) var db: OpaquePointer?
    /* The wipes the store had seen as this mirror was opened; nil until that is read, and `stands` said so after. */
    private var opened: Int?
    /* Whether the session this mirror is for is still the one stored. */
    let stands: @Sendable () -> Bool
    let path: String

    convenience init?(url: URL, stands: @escaping @Sendable () -> Bool = { true }) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        self.init(path: url.path, stands: stands)
    }

    /* `path`: a file, or SQLite's own ":memory:". */
    init?(path: String, stands: @escaping @Sendable () -> Bool = { true }) {
        self.path = path
        self.stands = stands
        // The database and the side files SQLite makes, under the same class as the rest of the group (see `Unbacked.protection`):
        // the Files extension and background refresh read it while the phone is locked, after the first unlock.
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION
        guard sqlite3_open_v2(path, &db, flags, nil) == SQLITE_OK else { return nil }
        exec("PRAGMA journal_mode = WAL")
        // The Files extension writes here too (thumbnails, documents): a write waits its turn rather than failing at once.
        sqlite3_busy_timeout(db, 1000)
        _ = unwiped()
        // The mirror before the shared crate kept rows without their shape and folders deleted for good apart: gone, and the
        // tree fetched again once (docs/client-design.md section 3). Its thumbnails and documents stay.
        exec("DROP TABLE IF EXISTS nodes")
        exec("DROP TABLE IF EXISTS cursors")
        exec("DROP TABLE IF EXISTS purged")
        exec("""
            CREATE TABLE IF NOT EXISTS feed_rows (workspace_id TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, kind INTEGER NOT NULL,
                change_seq INTEGER NOT NULL, trashed INTEGER NOT NULL, key_epoch INTEGER NOT NULL, body BLOB,
                PRIMARY KEY (workspace_id, id))
            """)
        // When the server last changed each row, as its body says: Recent's order. A mirror from before it fills the
        // column once from the bodies; a table made just now already has it, and the ALTER fails.
        if exec("ALTER TABLE feed_rows ADD COLUMN updated_at TEXT") {
            exec("UPDATE feed_rows SET updated_at = json_extract(body, '$.updatedAt') WHERE body IS NOT NULL")
        }
        exec("CREATE INDEX IF NOT EXISTS feed_rows_updated ON feed_rows (workspace_id, updated_at)")
        // A tree's shape read from this index alone: through the key's, each row was a jump to wherever it was written, and on a
        // phone ten thousand of those were most of a build's read.
        exec("CREATE INDEX IF NOT EXISTS feed_rows_shapes ON feed_rows (workspace_id, id, parent, kind, change_seq, trashed, key_epoch)")
        exec("""
            CREATE TABLE IF NOT EXISTS feed_states (workspace_id TEXT PRIMARY KEY, generation INTEGER NOT NULL,
                cursor INTEGER NOT NULL, whole INTEGER NOT NULL, filling_from INTEGER)
            """)
        addConfirmed()
        exec("CREATE TABLE IF NOT EXISTS thumbnails (version_id TEXT PRIMARY KEY, bytes BLOB NOT NULL)")
        addWhose()
        // Sealed documents the app needs before it can ask the server: the workspace view, the tags registry.
        exec("CREATE TABLE IF NOT EXISTS documents (key TEXT PRIMARY KEY, json BLOB NOT NULL)")
        makePhotos()
    }

    // MARK: Photos backup (PhotoList)

    /* A photo is one row for each folder it is backed up to. `owed`: what `PhotoSent.owed` says, "<loss>:<print>" with spaces between. `tried_at`: when the month's question last got a word on it that didn't decide. `photos_read`: what a file of HushOS was found to be where its record doesn't say. */
    private static let photoTables = [
        "photos_sent": """
            (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL, mark TEXT, print TEXT,
            blanked INTEGER NOT NULL, hidden INTEGER NOT NULL, node_id TEXT NOT NULL,
            version_id TEXT NOT NULL, asked_at INTEGER NOT NULL, tried_at INTEGER NOT NULL DEFAULT 0, shared INTEGER NOT NULL,
            lost TEXT, owed TEXT, PRIMARY KEY (space, folder, photo, role))
            """,
        "photos_read": "(version_id TEXT PRIMARY KEY, print TEXT NOT NULL)",
        "photos_state": "(name TEXT PRIMARY KEY, value TEXT NOT NULL)",
    ]
    /* Asked for again before each use: another process's long write refuses making them, and a wipe needs them there. */
    @discardableResult
    private func makePhotos() -> Bool { Self.photoTables.sorted { $0.key < $1.key }.allSatisfy { exec("CREATE TABLE IF NOT EXISTS \($0.key) \($0.value)") } }

    /* Thrown where the disk refused: a photo whose list isn't written must not be taken for one that has no row. */
    struct PhotosUnkept: Error {}

    private func keepingPhotos(_ gate: FamilyCopyGate, _ body: () -> Bool) throws {
        guard try gate.perform({ try writing { makePhotos() && body() } }) else { throw PhotosUnkept() }
    }
    private func photos<T>(_ sql: String, bind: [Any], row: (OpaquePointer) -> T?) throws -> [T] {
        guard makePhotos(), let rows = checkedQuery(sql, bind: bind, row: row) else { throw PhotosUnkept() }
        return rows
    }
    private func photoState(_ name: String) throws -> String? {
        try photos("SELECT value FROM photos_state WHERE name = ?", bind: [name]) { text($0, 0) }.first
    }
    private func says(_ name: String, _ value: String) -> Bool { run("INSERT OR REPLACE INTO photos_state (name, value) VALUES (?, ?)", bind: [name, value]) }

    /* `key`: what this phone's key makes of a word of its own; another, and no fingerprint here can be compared. */
    func photosBegin(key: String, gate: FamilyCopyGate) throws {
        guard try photoState("key") != key else { return }
        try keepingPhotos(gate) { exec("UPDATE photos_sent SET print = NULL, owed = NULL") && exec("DELETE FROM photos_read") && says("key", key) }
    }

    /*
     * The library is this one, and its marks count from now on. If they began again, all the old ones go in one step: one that
     * came up a second time would pass an edit for the photo that was sent.
     */
    func photosFollow(era: String, gate: FamilyCopyGate) throws {
        guard try photoState("era") != era else { return }
        try keepingPhotos(gate) { exec("UPDATE photos_sent SET mark = NULL") && says("era", era) }
    }

    private static let photoColumns = "photo, role, mark, print, blanked, hidden, node_id, version_id, asked_at, shared, lost, owed"
    private static let onePhoto = "space = ? AND folder = ? AND photo = ? AND role = ?"
    private static func one(_ photo: PhotoRef, _ place: PhotoTarget) -> [Any] { [place.space, place.folder, photo.id, photo.role] }
    private static let losses: [PhotoLoss: String] = [.missing: "missing", .notBackedUp: "not-backed-up", .lostThere: "lost-there"]
    /* One a later version kept is a loss all the same. */
    private static func loss(_ name: some StringProtocol) -> PhotoLoss { losses.first { $0.value == name }?.key ?? .notBackedUp }

    private func listed(_ row: OpaquePointer) -> (PhotoRef, ListedPhoto) {
        func maybe(_ column: Int32) -> String? { sqlite3_column_type(row, column) == SQLITE_NULL ? nil : text(row, column) }
        func flag(_ column: Int32) -> Bool { sqlite3_column_int64(row, column) != 0 }
        let owed = (maybe(11) ?? "").split(separator: " ").compactMap { one -> PhotoOwed? in
            guard let at = one.firstIndex(of: ":") else { return nil }
            return PhotoOwed(fingerprint: String(one[one.index(after: at)...]), loss: Self.loss(one[..<at]))
        }
        let sent = PhotoSent(mark: maybe(2), fingerprint: maybe(3), blanked: flag(4), hidden: flag(5), lost: maybe(10).map(Self.loss), owed: owed)
        return (PhotoRef(id: text(row, 0), role: text(row, 1)), ListedPhoto(
            sent: sent, copy: PhotoCopy(id: text(row, 6), versionId: text(row, 7)),
            askedAt: Date(timeIntervalSince1970: Double(sqlite3_column_int64(row, 8))), shared: flag(9)))
    }

    func photo(_ photo: PhotoRef, at place: PhotoTarget) throws -> ListedPhoto? {
        try photos("SELECT \(Self.photoColumns) FROM photos_sent WHERE \(Self.onePhoto)", bind: Self.one(photo, place)) { listed($0).1 }.first
    }

    /*
     * The row as `change` makes it from what it is now, in one step: the month's question writes here while a photo is on its
     * way. Nil leaves it alone. `era`: the library's when the row's mark was read. If it began again since, the mark means
     * nothing and isn't kept.
     */
    func changePhoto(_ photo: PhotoRef, at place: PhotoTarget, era: String, gate: FamilyCopyGate, _ change: (ListedPhoto?) -> ListedPhoto?) throws {
        try keepingPhotos(gate) {
            guard let stands = checkedQuery("SELECT value FROM photos_state WHERE name = 'era'", row: { text($0, 0) }),
                  let now = checkedQuery("SELECT \(Self.photoColumns) FROM photos_sent WHERE \(Self.onePhoto)", bind: Self.one(photo, place), row: { listed($0).1 }) else { return false }
            guard let row = change(now.first) else { return true }
            return run("INSERT OR REPLACE INTO photos_sent (space, folder, \(Self.photoColumns)) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", bind: Self.one(photo, place) + [
                (stands.first == era ? row.sent.mark : nil) ?? NSNull(), row.sent.fingerprint ?? NSNull(),
                row.sent.blanked ? 1 : 0, row.sent.hidden ? 1 : 0, row.copy.id, row.copy.versionId,
                Int(row.askedAt.timeIntervalSince1970), row.shared ? 1 : 0, row.sent.lost.map { Self.losses[$0]! } ?? NSNull(), Self.owed(row.sent.owed),
            ])
        }
    }

    /* What the month's question said of `copy`, unless another one stands for the photo by now. */
    func photoChecked(_ photo: PhotoRef, at place: PhotoTarget, _ copy: PhotoCopy, lost: PhotoLoss?, askedAt: Date, shared: Bool, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) {
            run("UPDATE photos_sent SET lost = ?, asked_at = ?, shared = ? WHERE \(Self.onePhoto) AND node_id = ? AND version_id = ?", bind: [
                lost.map { Self.losses[$0]! } ?? NSNull(), Int(askedAt.timeIntervalSince1970), shared ? 1 : 0] + Self.one(photo, place) + [copy.id, copy.versionId])
        }
    }

    /* Asked about, and not decided: it stays due, and the others go first. */
    func photoUndecided(_ photo: PhotoRef, at place: PhotoTarget, _ at: Date, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { run("UPDATE photos_sent SET tried_at = ? WHERE \(Self.onePhoto)", bind: [Int(at.timeIntervalSince1970)] + Self.one(photo, place)) }
    }

    /* The photos of this place the server said nothing of since `before`, those nobody asked about for longest first. */
    func photosToAsk(at place: PhotoTarget, before: Date, most: Int) throws -> [(PhotoRef, ListedPhoto)] {
        try photos("SELECT \(Self.photoColumns) FROM photos_sent WHERE space = ? AND folder = ? AND asked_at < ? ORDER BY MAX(asked_at, tried_at) LIMIT ?",
                   bind: [place.space, place.folder, Int(before.timeIntervalSince1970), most]) { listed($0) }
    }

    /* The photos of this place that aren't backed up any more, and why: each once, one that goes up again among `notBackedUp`. */
    func photosLost(at place: PhotoTarget) throws -> [PhotoLoss: Int] {
        let rows = try photos("SELECT \(Self.photoColumns) FROM photos_sent WHERE space = ? AND folder = ? AND (lost IS NOT NULL OR owed IS NOT NULL)", bind: [place.space, place.folder]) { listed($0).1.sent }
        return Dictionary(rows.compactMap { ($0.lost ?? $0.owed.first?.loss).map { ($0 == .missing ? .notBackedUp : $0, 1) } }, uniquingKeysWith: +)
    }

    private static func owed(_ owed: [PhotoOwed]) -> Any {
        owed.isEmpty ? NSNull() : owed.map { "\(losses[$0.loss]!):\($0.fingerprint)" }.joined(separator: " ")
    }
    private static let owing = "SELECT \(photoColumns) FROM photos_sent WHERE space = ? AND folder = ? AND owed IS NOT NULL"

    /* The fingerprints of what is lost of this place's photos that were edited since. */
    func photosOwed(at place: PhotoTarget) throws -> Set<String> {
        Set(try photos(Self.owing, bind: [place.space, place.folder]) { listed($0).1.sent.owed }.joined().map(\.fingerprint))
    }

    /* These are in HushOS again. */
    func photosBack(_ prints: Set<String>, at place: PhotoTarget, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) {
            guard let rows = checkedQuery(Self.owing, bind: [place.space, place.folder], row: { listed($0) }) else { return false }
            return rows.allSatisfy { photo, row in
                run("UPDATE photos_sent SET owed = ? WHERE \(Self.onePhoto)", bind: [Self.owed(row.sent.owed.filter { !prints.contains($0.fingerprint) })] + Self.one(photo, place))
            }
        }
    }

    /*
     * The family this folder was once checked to be of. Kept, since a process starts without it, and a person who left the family,
     * or whose folder there is closed, gets no list it is on any more: only the family can say that.
     */
    func photoFamily(of space: String) throws -> String? { try photoState("family \(space)") }
    func keepPhotoFamily(_ group: String, of space: String, gate: FamilyCopyGate) throws {
        if try photoFamily(of: space) != group { try keepingPhotos(gate) { says("family \(space)", group) } }
    }

    /*
     * What this version of a file holds, where its record doesn't say: this phone sent those bytes, or read them from HushOS, once
     * and not at every look. A file that was changed since has another version, of which this says nothing.
     */
    func photoRead(_ versionId: String) throws -> String? {
        try photos("SELECT print FROM photos_read WHERE version_id = ?", bind: [versionId]) { text($0, 0) }.first
    }
    func putPhotoRead(_ versionId: String, _ print: String, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { run("INSERT OR REPLACE INTO photos_read (version_id, print) VALUES (?, ?)", bind: [versionId, print]) }
    }

    /*
     * Whose each thumbnail is, so a family's go with it; one kept before this column says nothing, and goes with any. Asked for
     * before every write that names it: another process's long write refuses the ALTER, which a start that tried once never made
     * up for. Where the column is, this fails at once.
     */
    private func addWhose() { exec("ALTER TABLE thumbnails ADD COLUMN workspace_id TEXT") }
    /* `confirm`'s mark. Tried again where it is written, for the same reason. */
    private func addConfirmed() { exec("ALTER TABLE feed_states ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0") }

    func document(_ key: String) -> Data? {
        query("SELECT json FROM documents WHERE key = ?", bind: [key]) { blob($0, 0) }.first
    }

    /* Refused once the session it was asked for in ended. */
    func putDocument(_ key: String, _ json: Data, gate: FamilyCopyGate) throws {
        try gate.perform { try writing { run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [key, json]) } }
    }

    /* The same with `change` made to what is there, in one transaction: another process writes here too. */
    func changeDocument(_ key: String, gate: FamilyCopyGate, _ change: (Data?) -> Data?) throws {
        try gate.perform {
            try writing {
                let old = document(key)
                guard let new = change(old), new != old else { return true }
                return run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [key, new])
            }
        }
    }

    /*
     * The workspace that opens the drive's rows, or the drive's tags. Not kept once the drive was refused, whichever process
     * heard it, since the answer was asked for: `asked` is `driveRefusals` from before that.
     */
    func putDriveDocument(_ key: String, _ json: Data, gate: FamilyCopyGate, asked: Int?) throws {
        try gate.perform {
            try writing {
                guard let asked, driveRefusals == asked else { return false }
                return run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [key, json])
            }
        }
    }

    /*
     * How often the server refused the drive kept here, counted for every process in the transaction that takes the copy away
     * (`forgetDrive`); nil when it couldn't be read. Kept as a document: a table of its own could be missing, where another
     * process's long write refused making it.
     */
    var driveRefusals: Int? { count(Self.refusalsKey) }
    private static let refusalsKey = "drive-refusals"

    /*
     * How often the folder `workspaceId` was let go of here, by any process; nil when it couldn't be read. Read before
     * anything of it is asked for: handed to the write, it refuses what a let-go since overtook.
     */
    func letGoes(of workspaceId: String) -> Int? { count(Self.letGoesKey(workspaceId)) }

    /* The same for every folder that has a count, by folder; nil when they couldn't be read. */
    func letGoes() -> [String: Int]? {
        let prefix = Self.letGoesKey("")
        let read = checkedQuery("SELECT key, json FROM documents WHERE key >= ? AND key < ?", bind: [prefix, "let-goes;"]) { statement -> (String, Int)? in
            Int(String(decoding: blob(statement, 1), as: UTF8.self)).map { (String(text(statement, 0).dropFirst(prefix.count)), $0) }
        }
        return read.map { Dictionary($0, uniquingKeysWith: { first, _ in first }) }
    }

    /* How often thumbnails of `workspaceId` went from here: with a let-go of it, or with a refused drive. For `putThumbnail`. */
    func thumbnailsGone(of workspaceId: String) -> Int? {
        guard let letGoes = letGoes(of: workspaceId), let driveRefusals else { return nil }
        return letGoes + driveRefusals
    }

    private static func letGoesKey(_ workspaceId: String) -> String { "let-goes:\(workspaceId.lowercased())" }

    /* Whether rows here are a family folder's, never this account's own drive or another's: so too when it couldn't be read. */
    func isFamily(_ workspaceId: String) -> Bool {
        checkedQuery("SELECT 1 FROM documents WHERE key = ?", bind: [Self.letGoesKey(workspaceId)], row: { sqlite3_column_int64($0, 0) })?.isEmpty != true
    }

    private func count(_ key: String) -> Int? {
        guard let kept = checkedQuery("SELECT json FROM documents WHERE key = ?", bind: [key], row: { blob($0, 0) }) else { return nil }
        return kept.first.map { Int(String(decoding: $0, as: UTF8.self)) } ?? 0
    }
    private func setCount(_ key: String, _ count: Int) -> Bool {
        run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [key, Data(String(count).utf8)])
    }

    /* A number kept in the database's header, which a transaction reads and moves with its rows; nil when it couldn't be read. */
    private func number(_ pragma: String) -> Int? { checkedQuery("PRAGMA \(pragma)") { Int(sqlite3_column_int64($0, 0)) }?.first }

    /*
     * Whether nobody wiped the store since this mirror was opened; nil when that can't be told, and asked again at the next
     * write. The count first, then the session: one still stored after it hasn't had its wipe, which would move the count.
     */
    private func unwiped() -> Bool? {
        guard let now = number("user_version") else { return nil }
        if opened == nil, stands() { opened = now }
        return opened.map { $0 == now }
    }

    /* `body` in one transaction, the write lock from its start; whether all of it was kept. */
    private func transaction(_ body: () throws -> Bool) rethrows -> Bool {
        guard exec("BEGIN IMMEDIATE") else { return false }
        do {
            if try body(), exec("COMMIT") { return true }
        } catch {
            exec("ROLLBACK")
            throw error
        }
        exec("ROLLBACK")
        return false
    }

    /* The same (whether it was kept), refused once any process wiped the store since this mirror was opened, and not kept while that can't be told. */
    @discardableResult
    private func writing(_ body: () -> Bool) throws -> Bool {
        try transaction {
            guard let unwiped = unwiped() else { return false }
            guard unwiped else { throw CancellationError() }
            return body()
        }
    }

    deinit { sqlite3_close(db) }

    @discardableResult
    private func exec(_ sql: String) -> Bool { sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK }

    private func query<T>(_ sql: String, bind: [Any] = [], row: (OpaquePointer) -> T) -> [T] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { return [] }
        defer { sqlite3_finalize(statement) }
        bindAll(statement, bind)
        var out: [T] = []
        while sqlite3_step(statement) == SQLITE_ROW { out.append(row(statement)) }
        return out
    }

    /*
     * Every row, or nil when the statement didn't prepare, stopped before its end, or `row` refused one: never the rows read
     * before an error, taken for all of them.
     */
    private func checkedQuery<T>(_ sql: String, bind: [Any] = [], row: (OpaquePointer) -> T?) -> [T]? {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { return nil }
        defer { sqlite3_finalize(statement) }
        bindAll(statement, bind)
        var out: [T] = []
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW:
                guard let value = row(statement) else { return nil }
                out.append(value)
            case SQLITE_DONE: return out
            default: return nil
            }
        }
    }

    @discardableResult
    private func run(_ sql: String, bind: [Any] = []) -> Bool {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { return false }
        defer { sqlite3_finalize(statement) }
        bindAll(statement, bind)
        return sqlite3_step(statement) == SQLITE_DONE
    }

    private func bindAll(_ statement: OpaquePointer, _ values: [Any]) {
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (index, value) in values.enumerated() {
            let slot = Int32(index + 1)
            switch value {
            case let text as String: sqlite3_bind_text(statement, slot, text, -1, transient)
            case let number as Int: sqlite3_bind_int64(statement, slot, Int64(number))
            case let data as Data: _ = data.withUnsafeBytes { sqlite3_bind_blob(statement, slot, $0.baseAddress, Int32(data.count), transient) }
            default: sqlite3_bind_null(statement, slot)
            }
        }
    }

    private func blob(_ statement: OpaquePointer, _ column: Int32) -> Data {
        guard let bytes = sqlite3_column_blob(statement, column) else { return Data() }
        return Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, column)))
    }

    private func text(_ statement: OpaquePointer, _ column: Int32) -> String {
        guard let bytes = sqlite3_column_text(statement, column) else { return "" }
        return String(cString: bytes)
    }

    /*
     * Where a workspace's mirror stands; a mirror nobody has written yet is at the default. Nil when the disk didn't answer,
     * or holds what no feed can have written: never taken for a mirror at the start.
     */
    func state(_ workspaceId: String) -> MirrorState? {
        let read = checkedQuery("SELECT generation, cursor, whole, filling_from FROM feed_states WHERE workspace_id = ?", bind: [workspaceId]) {
            statement -> MirrorState? in
            guard let generation = Self.unsigned(statement, 0), let cursor = Self.unsigned(statement, 1) else { return nil }
            let filling = sqlite3_column_type(statement, 3) == SQLITE_NULL ? nil : Self.unsigned(statement, 3)
            if sqlite3_column_type(statement, 3) != SQLITE_NULL, filling == nil { return nil }
            return MirrorState(generation: generation, cursor: cursor, whole: sqlite3_column_int64(statement, 2) != 0, fillingFrom: filling)
        }
        guard let read else { return nil }
        guard let first = read.first else { return MirrorState(generation: 0, cursor: 0, whole: false, fillingFrom: nil) }
        return first
    }

    /* A column the crate wrote as an unsigned number; nil for one below zero, which it never writes. */
    private static func unsigned(_ statement: OpaquePointer, _ column: Int32) -> UInt64? {
        UInt64(exactly: sqlite3_column_int64(statement, column))
    }

    enum Committed { case committed, moved, failed, letGo }

    /*
     * One batch in one transaction, only if the mirror stands where it expects: another process (the Files extension, a
     * second session) may have written first, and its rows are never written over. `failed`: the disk refused it, and
     * nothing of it is kept. `asked`: `driveRefusals` from before the batch was asked for; the drive refused since, whichever
     * process heard it, the mirror has moved, though one that was empty looks as it did. `letGoes`: a family folder's
     * (`letGoes(of:)`) from before the session began; one let go of since keeps nothing. The batch takes the confirmed mark
     * with it: what a page brought is confirmed only by the check that reads the feed to its end.
     */
    func commit(_ workspaceId: String, _ batch: MirrorBatch, asked: Int? = nil, letGoes: Int? = nil) -> Committed {
        // The write lock from the start: a transaction that reads first can't become a writer once another process has written.
        guard exec("BEGIN IMMEDIATE") else { return .failed }
        // And nothing once another process wiped the store: no feed of the session that ended fills it again.
        guard unwiped() == true, let held = state(workspaceId) else {
            exec("ROLLBACK")
            return .failed
        }
        guard letGoes == nil || letGoes == self.letGoes(of: workspaceId) else {
            exec("ROLLBACK")
            return .letGo
        }
        guard held == batch.expect, asked == nil || asked == driveRefusals else {
            exec("ROLLBACK")
            return .moved
        }
        // Nothing more is written once a write failed: a full disk ends the transaction there and then.
        // SQLite holds signed numbers: a change, key epoch or cursor past them is refused, not cut short (nor trapped on).
        let next = batch.next
        let numbers = batch.puts.flatMap { [$0.shape.changeSeq, $0.shape.keyEpoch] } + [next.generation, next.cursor] + (next.fillingFrom.map { [$0] } ?? [])
        guard numbers.allSatisfy({ Int(exactly: $0) != nil }) else {
            exec("ROLLBACK")
            return .failed
        }
        var kept = true
        if batch.clear { kept = run("DELETE FROM feed_rows WHERE workspace_id = ?", bind: [workspaceId]) }
        let decoder = JSONDecoder()
        for row in batch.puts where kept {
            let shape = row.shape
            let body = row.body.map { Data($0.utf8) }
            let updated = body.flatMap { try? decoder.decode(Stamp.self, from: $0) }?.updatedAt
            kept = run("""
                INSERT OR REPLACE INTO feed_rows (workspace_id, id, parent, kind, change_seq, trashed, key_epoch, body, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, bind: [workspaceId, shape.id, shape.parent as Any, Self.number(shape.kind), Int(shape.changeSeq),
                            shape.trashed ? 1 : 0, Int(shape.keyEpoch), body as Any, updated as Any])
        }
        for id in batch.deletes where kept {
            kept = run("DELETE FROM feed_rows WHERE workspace_id = ? AND id = ?", bind: [workspaceId, id])
        }
        // Its count, if it has none yet, says it is a family's folder (`isFamily`).
        if letGoes != nil { kept = kept && run("INSERT OR IGNORE INTO documents (key, json) VALUES (?, ?)", bind: [Self.letGoesKey(workspaceId), Data("0".utf8)]) }
        // `confirmed` isn't named, so the new row has none.
        kept = kept && run("""
            INSERT OR REPLACE INTO feed_states (workspace_id, generation, cursor, whole, filling_from) VALUES (?, ?, ?, ?, ?)
            """, bind: [workspaceId, Int(next.generation), Int(next.cursor), next.whole ? 1 : 0, next.fillingFrom.map { Int($0) } as Any])
        if kept, exec("COMMIT") { return .committed }
        exec("ROLLBACK")
        return .failed
    }

    /*
     * The rows as they stand at `at`, the end of the feed, are what an accepted and settled check of the family read: the
     * next launch may draw them before it asks (docs/family-fast-open-design.md 3.2). Not when they moved on or the folder was
     * let go of meanwhile. Whether they are marked now.
     */
    func confirm(_ workspaceId: String, at: MirrorState, letGoes: Int) -> Bool {
        transaction {
            guard at.whole, unwiped() == true, self.letGoes(of: workspaceId) == letGoes, state(workspaceId) == at else { return false }
            addConfirmed()
            return run("UPDATE feed_states SET confirmed = 1 WHERE workspace_id = ?", bind: [workspaceId])
        }
    }

    func confirmed(_ workspaceId: String) -> Bool {
        checkedQuery("SELECT confirmed FROM feed_states WHERE workspace_id = ?", bind: [workspaceId]) { sqlite3_column_int64($0, 0) }?.first == 1
    }

    /*
     * Every row's shape with the state they stand at, read in one transaction. Nil unless every row was read: a tree missing
     * some under a whole mirror's cursor would never ask for them again.
     */
    func shapes(_ workspaceId: String, recent: Int = 0) -> (state: MirrorState, rows: [RowShape], recent: (ids: [String], all: Bool)?)? {
        guard exec("BEGIN") else { return nil }
        defer { exec("COMMIT") }
        guard let state = state(workspaceId) else { return nil }
        // Recent's rows from the same read as the tree (`recentIds`), so they are never from before a page this read has.
        let picked = recent > 0 ? recentIds(workspaceId, limit: recent, within: true) : nil
        let read = checkedQuery("SELECT id, parent, kind, change_seq, trashed, key_epoch FROM feed_rows WHERE workspace_id = ?", bind: [workspaceId]) {
            statement -> RowShape? in
            guard let changeSeq = Self.unsigned(statement, 3), let keyEpoch = Self.unsigned(statement, 5) else { return nil }
            return RowShape(id: text(statement, 0), parent: sqlite3_column_type(statement, 1) == SQLITE_NULL ? nil : text(statement, 1),
                            kind: Self.kind(sqlite3_column_int64(statement, 2)), changeSeq: changeSeq,
                            trashed: sqlite3_column_int64(statement, 4) != 0, keyEpoch: keyEpoch)
        }
        guard let rows = read else { return nil }
        return (state, rows, picked)
    }

    /*
     * The rows named, each with the change it stands at and its body (nil where there is none), read with one statement in
     * one transaction; a row not held is left out. Nil when the disk didn't answer.
     */
    func bodies(_ workspaceId: String, _ ids: [String]) -> [String: (changeSeq: UInt64, body: Data?)]? {
        guard exec("BEGIN") else { return nil }
        defer { exec("COMMIT") }
        // Many rows (a folder of thousands wanted at once): one pass over the table in the order it lies on disk, cheaper than
        // a lookup each. The crate's batches (2,000 at most) are read by the key: a pass each would read the whole drive per batch.
        if ids.count > 4_096 {
            let wanted = Set(ids)
            var found: [String: (changeSeq: UInt64, body: Data?)] = [:]
            found.reserveCapacity(ids.count)
            let read = checkedQuery("SELECT id, change_seq, body FROM feed_rows NOT INDEXED WHERE workspace_id = ?", bind: [workspaceId]) { statement -> Bool? in
                let id = text(statement, 0)
                guard wanted.contains(id) else { return true }
                guard let seq = Self.unsigned(statement, 1) else { return nil }
                found[id] = (seq, sqlite3_column_type(statement, 2) == SQLITE_NULL ? nil : blob(statement, 2))
                return true
            }
            return read == nil ? nil : found
        }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT change_seq, body FROM feed_rows WHERE workspace_id = ? AND id = ?", -1, &statement, nil) == SQLITE_OK,
              let statement else { return nil }
        defer { sqlite3_finalize(statement) }
        var found: [String: (changeSeq: UInt64, body: Data?)] = [:]
        for id in ids {
            sqlite3_reset(statement)
            bindAll(statement, [workspaceId, id])
            switch sqlite3_step(statement) {
            case SQLITE_ROW:
                guard let seq = Self.unsigned(statement, 0) else { return nil }
                found[id] = (seq, sqlite3_column_type(statement, 1) == SQLITE_NULL ? nil : blob(statement, 1))
            case SQLITE_DONE: continue
            default: return nil
            }
        }
        return found
    }

    /* The one field of a body the mirror reads: when the server last changed the item. */
    private struct Stamp: Decodable { let updatedAt: String? }

    /*
     * The rows the server changed last, newest first, by the plain time each body carries (ISO 8601, which sorts as text):
     * at least `limit`, with every row changed at the same moment as the last of them, so an order that breaks ties by name
     * finds them all. `all`: every row is among them, and every one with a body has a time (a mirror filled before the column
     * may lack some). Nil when the disk didn't answer. Nothing is opened.
     */
    func recentIds(_ workspaceId: String, limit: Int, within: Bool = false) -> (ids: [String], all: Bool)? {
        guard limit > 0 else { return ([], false) }
        if !within { guard exec("BEGIN") else { return nil } }
        defer { if !within { exec("COMMIT") } }
        guard let newest = checkedQuery("""
            SELECT id, updated_at FROM feed_rows WHERE workspace_id = ? AND updated_at IS NOT NULL ORDER BY updated_at DESC LIMIT ?
            """, bind: [workspaceId, limit], row: { (text($0, 0), text($0, 1)) }) else { return nil }
        guard newest.count == limit, let last = newest.last?.1 else {
            guard let untimed = checkedQuery("SELECT COUNT(*) FROM feed_rows WHERE workspace_id = ? AND body IS NOT NULL AND updated_at IS NULL",
                                             bind: [workspaceId], row: { sqlite3_column_int64($0, 0) }) else { return nil }
            return (newest.map(\.0), untimed.first == 0)
        }
        guard let tied = checkedQuery("SELECT id FROM feed_rows WHERE workspace_id = ? AND updated_at = ?", bind: [workspaceId, last], row: { text($0, 0) })
        else { return nil }
        var ids = newest.map(\.0)
        let held = Set(ids)
        ids += tied.filter { !held.contains($0) }
        return (ids, false)
    }

    private static func number(_ kind: RowKind) -> Int {
        switch kind {
        case .folder: 0
        case .file: 1
        case .gone: 2
        }
    }

    private static func kind(_ number: Int64) -> RowKind { number == 0 ? .folder : number == 1 ? .file : .gone }

    /* Forgets everything about `workspaceId`. */
    func clear(_ workspaceId: String) {
        exec("BEGIN")
        run("DELETE FROM feed_rows WHERE workspace_id = ?", bind: [workspaceId])
        run("DELETE FROM feed_states WHERE workspace_id = ?", bind: [workspaceId])
        exec("COMMIT")
    }

    /*
     * The drive kept here goes: its rows, where they stood, its thumbnails and tags, and the workspace document `key` that opens
     * them, all of it or none; whether none of it is left. `workspaceId` is the drive the server refused, whose document stays
     * when it is of another by now; nil is whichever this account had: the one the document names, or without one (the disk was
     * busy when it came) everything here that is no family's. Counted (`driveRefusals`), so that what any process asked for
     * before isn't written after. Nothing of it is left where another process wiped the store.
     */
    func forgetDrive(_ workspaceId: String?, document key: String) -> Bool {
        transaction {
            guard let unwiped = unwiped() else { return false }
            guard unwiped else { return true }
            guard let refusals = driveRefusals,
                  setCount(Self.refusalsKey, refusals + 1) else { return false }
            guard let kept = checkedQuery("SELECT json FROM documents WHERE key = ?", bind: [key], row: { blob($0, 0) }) else { return false }
            let named = kept.first.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }?["workspaceId"] as? String
            if workspaceId == nil || named == nil || named?.lowercased() == workspaceId?.lowercased() {
                guard run("DELETE FROM documents WHERE key = ?", bind: [key]) else { return false }
            }
            addWhose()
            guard let drives = (workspaceId ?? named).map({ [$0] }) ?? ofNoFamily() else { return false }
            return drives.allSatisfy { drive in
                run("DELETE FROM feed_rows WHERE workspace_id = ? COLLATE NOCASE", bind: [drive])
                    && run("DELETE FROM feed_states WHERE workspace_id = ? COLLATE NOCASE", bind: [drive])
                    && run("DELETE FROM documents WHERE key = ? COLLATE NOCASE", bind: [Self.tagsKey(drive)])
                    && run("DELETE FROM thumbnails WHERE workspace_id = ? OR workspace_id IS NULL", bind: [drive.lowercased()])
            }
        }
    }

    /* Every workspace something is kept of here, except the families' folders: those have a count (`isFamily`). Nil when it couldn't be read. */
    private func ofNoFamily() -> [String]? {
        guard let families = letGoes() else { return nil }
        let all = checkedQuery("""
            SELECT workspace_id FROM feed_states UNION SELECT workspace_id FROM feed_rows UNION SELECT workspace_id FROM thumbnails WHERE workspace_id IS NOT NULL
            UNION SELECT substr(key, ?) FROM documents WHERE key LIKE ?
            """, bind: [Self.tagsKey("").count + 1, Self.tagsKey("") + "%"]) { text($0, 0) }
        return all?.filter { families[$0.lowercased()] == nil }
    }

    static func tagsKey(_ workspaceId: String) -> String { "tags:\(workspaceId)" }

    /*
     * An account leaving the phone: every row goes, and no mirror opened before, in any process, writes again (`writing`). The
     * file is compacted so none lingers in free pages or the WAL. All of it or none, and whether it did: another process may
     * be writing, and is waited for longer than by a write, though for five seconds at most (`AccountWipe` runs on the main
     * thread, in time the system gave).
     */
    @discardableResult
    func wipe() -> Bool {
        sqlite3_busy_timeout(db, 2500)
        defer { sqlite3_busy_timeout(db, 1000) }
        let gone = (0 ..< 2).contains { _ in
            transaction {
                guard let wipes = number("user_version") else { return false }
                return (["feed_rows", "feed_states", "thumbnails", "documents"] + Self.photoTables.keys.sorted()).allSatisfy { exec("DELETE FROM \($0)") }
                    && exec("PRAGMA user_version = \(wipes + 1)")
            }
        }
        guard gone else { return false }
        exec("VACUUM")
        exec("PRAGMA wal_checkpoint(TRUNCATE)")
        return true
    }

    /* Every workspace with rows or a state here. */
    func workspaces() -> [String] {
        query("SELECT workspace_id FROM feed_states UNION SELECT DISTINCT workspace_id FROM feed_rows") { text($0, 0) }
    }

    func thumbnail(_ versionId: String) -> Data? {
        query("SELECT bytes FROM thumbnails WHERE version_id = ?", bind: [versionId]) { blob($0, 0) }.first
    }

    /*
     * Refused once the session it was asked for in ended, the family whose folder `workspaceId` is was let go of, or the drive
     * was refused. `asked`: `thumbnailsGone(of:)` from before it was: another process heard so since, and it is neither kept nor
     * the caller's to show. One the disk doesn't take is only not kept.
     */
    func putThumbnail(_ versionId: String, of workspaceId: String, _ sealed: Data, gate: FamilyCopyGate, asked: Int?) throws {
        try gate.perform {
            var overtaken = false
            try writing {
                guard let asked, let gone = thumbnailsGone(of: workspaceId) else { return false }
                overtaken = gone != asked
                guard !overtaken else { return false }
                addWhose()
                return run("INSERT OR REPLACE INTO thumbnails (version_id, bytes, workspace_id) VALUES (?, ?, ?)", bind: [versionId, sealed, workspaceId.lowercased()])
            }
            if overtaken { throw CancellationError() }
        }
    }

    /*
     * A family's folders let go of: their thumbnails go, and nothing asked for before is kept after, in any process. Their rows
     * go too, unless the family is only refused (`rows` false): what this phone holds of it stays, no longer confirmed, until a
     * check accepts it again. All of it or none, and whether none of it is left. Nothing is touched where another process
     * wiped the store: what it holds since is the next account's.
     */
    @discardableResult
    func letGo(of workspaces: Set<String>, rows: Bool = true) -> Bool {
        transaction {
            guard let unwiped = unwiped() else { return false }
            guard unwiped else { return true }
            addWhose()
            addConfirmed()
            return Set(workspaces.map { $0.lowercased() }).allSatisfy { id in
                guard let before = letGoes(of: id), setCount(Self.letGoesKey(id), before + 1),
                      run("DELETE FROM thumbnails WHERE workspace_id = ? OR workspace_id IS NULL", bind: [id]) else { return false }
                guard rows else { return run("UPDATE feed_states SET confirmed = 0 WHERE workspace_id = ?", bind: [id]) }
                return run("DELETE FROM feed_rows WHERE workspace_id = ?", bind: [id]) && run("DELETE FROM feed_states WHERE workspace_id = ?", bind: [id])
            }
        }
    }
}
