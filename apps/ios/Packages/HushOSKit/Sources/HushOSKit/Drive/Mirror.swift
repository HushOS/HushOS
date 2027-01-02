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
 * Recent's rows are found without opening any (`recentIds`). The small pictures are in a store of their own (`ThumbnailStore`).
 *
 * Nothing fetched is written once what it is of went from the phone: a document is kept through the gate
 * taken before it was asked for (`Vault.copyGate`), under the lock a sign-out, another account's sign-in and a family's
 * let-go move under, and the feed's batches the same way (`CopySession.whileOpen`). Those locks are the process's own. Between
 * processes the store says it (`AccountDatabase`).
 *
 * A family's folders are workspaces of their own beside this account's drive, named in lowercase. Each has a count that a
 * let-go moves in the transaction that empties it (`letGo`): what was asked for before is refused after, in any process.
 */
final class Mirror: AccountDatabase {
    private let inMemory: Bool
    private var pictures: ThumbnailStore?

    /*
     * The small pictures, in a file of their own beside this one; nil while it can't be opened. Asked for at every use: one that
     * didn't open is opened again, one found damaged is begun again, and one another process began again is changed for that.
     */
    var thumbnails: ThumbnailStore? {
        guard !inMemory else { return nil }
        if let pictures {
            if pictures.broken { pictures.throwAway() } else if !pictures.moved { return pictures }
        }
        pictures = ThumbnailStore.beside(URL(fileURLWithPath: path), stands: stands)
        return pictures
    }

    convenience init?(url: URL, stands: @escaping @Sendable () -> Bool = { true }) { self.init(path: url.path, stands: stands) }

    /* `path`: a file, or SQLite's own ":memory:", which keeps no small pictures. */
    override init?(path: String, stands: @escaping @Sendable () -> Bool = { true }) {
        inMemory = path == ":memory:"
        super.init(path: path, stands: stands)
        // Now, so that a sign-out from here on is known to it.
        _ = thumbnails
        // The mirror before the shared crate kept rows without their shape and folders deleted for good apart: gone, and the
        // tree fetched again once (docs/client-design.md section 3). Its documents stay.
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
        // Sealed documents the app needs before it can ask the server: the workspace view, the tags registry.
        exec("CREATE TABLE IF NOT EXISTS documents (key TEXT PRIMARY KEY, json BLOB NOT NULL)")
        makePhotos()
        // Where it was made without: no such question belongs to a library, and none was ever shown. Where the column is, this fails at once.
        exec("ALTER TABLE photos_asked ADD COLUMN source TEXT NOT NULL DEFAULT ''")
    }

    // MARK: Photos backup (PhotoList)

    /* A photo is one row for each folder it is backed up to. `owed`: what `PhotoSent.owed` says, "<loss>:<print>" with spaces between. `tried_at`: when the month's question last got a word on it that didn't decide. `photos_read`: what a file of HushOS was found to be where its record doesn't say. `photos_tried`: how often reading one broke off. `photos_held`: Live Photos whose video may give away a place (`HeldPhoto`). */
    private static let photoTables = [
        "photos_sent": """
            (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL, mark TEXT, print TEXT,
            blanked INTEGER NOT NULL, hidden INTEGER NOT NULL, node_id TEXT NOT NULL,
            version_id TEXT NOT NULL, asked_at INTEGER NOT NULL, tried_at INTEGER NOT NULL DEFAULT 0, shared INTEGER NOT NULL,
            lost TEXT, owed TEXT, PRIMARY KEY (space, folder, photo, role))
            """,
        "photos_read": "(version_id TEXT PRIMARY KEY, print TEXT NOT NULL)",
        "photos_tried": "(version_id TEXT PRIMARY KEY, tries INTEGER NOT NULL)",
        "photos_waiting": "(upload_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
        "photos_held": "(space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (space, folder, photo))",
        "photos_asked": """
            (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL, source TEXT NOT NULL, print TEXT NOT NULL,
            anyway INTEGER NOT NULL, PRIMARY KEY (space, folder, photo, role))
            """,
        "photos_older": """
            (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL, off INTEGER NOT NULL,
            PRIMARY KEY (space, folder, photo, role))
            """,
        "photos_state": "(name TEXT PRIMARY KEY, value TEXT NOT NULL)",
        "photo_index": "(space TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (space, part))",
    ]
    /* Asked for again before each use: another process's long write refuses making them, and a wipe needs them there. */
    @discardableResult
    private func makePhotos() -> Bool { Self.photoTables.sorted { $0.key < $1.key }.allSatisfy { exec("CREATE TABLE IF NOT EXISTS \($0.key) \($0.value)") }
        && exec("CREATE INDEX IF NOT EXISTS photos_lost ON photos_sent (space, folder) WHERE lost IS NOT NULL") }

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
    /* `body` with what is said there now. Within `keepingPhotos`, for whatever is decided by it: other connections write between two steps. */
    private func holds(_ name: String, _ body: (String?) -> Bool) -> Bool {
        checkedQuery("SELECT value FROM photos_state WHERE name = ?", bind: [name]) { text($0, 0) }.map { body($0.first) } ?? false
    }
    private func says(_ name: String, _ value: String) -> Bool { run("INSERT OR REPLACE INTO photos_state (name, value) VALUES (?, ?)", bind: [name, value]) }

    /* `key`: what this phone's key makes of a word of its own; another, and no fingerprint here can be compared. */
    func photosBegin(key: String, gate: FamilyCopyGate) throws {
        guard try photoState("key") != key else { return }
        // Asked again in the same step: another connection may have begun by it since, and have rows of its own by now.
        try keepingPhotos(gate) { holds("key") { $0 == key || exec("UPDATE photos_sent SET print = NULL, owed = NULL") && exec("DELETE FROM photos_read") && exec("DELETE FROM photos_waiting") && exec("DELETE FROM photos_held") && exec("DELETE FROM photos_asked") && says("key", key) } }
    }

    /*
     * The library is this one, and its marks count from now on. If they began again, all the old ones go in one step: one that
     * came up a second time would pass an edit for the photo that was sent.
     */
    func photosFollow(era: String, gate: FamilyCopyGate) throws {
        guard try photoState("era") != era else { return }
        try keepingPhotos(gate) { holds("era") { $0 == era || exec("UPDATE photos_sent SET mark = NULL") && says("era", era) } }
    }

    private static let photoColumns = "photo, role, mark, print, blanked, hidden, node_id, version_id, asked_at, shared, lost, owed"
    private static let onePhoto = "space = ? AND folder = ? AND photo = ? AND role = ?"
    private static func one(_ photo: PhotoRef, _ place: PhotoTarget) -> [Any] { [place.space, place.folder, photo.id, photo.role] }
    private static let losses: [PhotoLoss: String] = [.missing: "missing", .notBackedUp: "not-backed-up", .lostThere: "lost-there", .deleted: "deleted"]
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
                // It is there: what was asked about it is over, and so is a yes. Not where only something else is noted of one that is lost.
                && (row.sent.lost != nil || run("DELETE FROM photos_asked WHERE \(Self.onePhoto) AND print = ?", bind: Self.one(photo, place) + [row.sent.fingerprint ?? ""]))
        }
    }

    /* What the month's question said of `copy`, unless another one stands for the photo by now. */
    func photoChecked(_ photo: PhotoRef, at place: PhotoTarget, _ copy: PhotoCopy, lost: PhotoLoss?, askedAt: Date, shared: Bool, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) {
            run("UPDATE photos_sent SET lost = ?, asked_at = ?, shared = ? WHERE \(Self.onePhoto) AND node_id = ? AND version_id = ?", bind: [
                lost.map { Self.losses[$0]! } ?? NSNull(), Int(askedAt.timeIntervalSince1970), shared ? 1 : 0] + Self.one(photo, place) + [copy.id, copy.versionId])
        }
    }

    /* Every photo of these copies is due for the month's question from now on, whatever was said of it before. */
    func photosDue(_ copies: Set<PhotoCopy>, gate: FamilyCopyGate) throws {
        if copies.isEmpty { return }
        try keepingPhotos(gate) { copies.allSatisfy { run("UPDATE photos_sent SET asked_at = 0 WHERE node_id = ? AND version_id = ?", bind: [$0.id, $0.versionId]) } }
    }

    /* Asked about, and not decided: it stays due, and the others go first. */
    func photoUndecided(_ photo: PhotoRef, at place: PhotoTarget, _ at: Date, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { run("UPDATE photos_sent SET tried_at = ? WHERE \(Self.onePhoto)", bind: [Int(at.timeIntervalSince1970)] + Self.one(photo, place)) }
    }

    /*
     * The photos of this place the server said nothing of since `before`, those nobody asked about for longest first; none that
     * was asked about since `tried` without its being decided.
     */
    func photosToAsk(at place: PhotoTarget, before: Date, tried: Date, most: Int) throws -> [(PhotoRef, ListedPhoto)] {
        try photos("SELECT \(Self.photoColumns) FROM photos_sent WHERE space = ? AND folder = ? AND asked_at < ? AND tried_at < ? ORDER BY MAX(asked_at, tried_at) LIMIT ?",
                   bind: [place.space, place.folder, Int(before.timeIntervalSince1970), Int(tried.timeIntervalSince1970), most]) { listed($0) }
    }

    /* The photos of this place that aren't backed up any more, and why: each once, one that goes up again among `notBackedUp`. None the person deleted. */
    func photosLost(at place: PhotoTarget) throws -> [PhotoLoss: Int] { try Dictionary(photosLostOnes(at: place, edited: true).map { ($1, 1) }, uniquingKeysWith: +) }
    /*
     * A Live Photo is one of them, by its picture: what is lost of it as it is goes before what is of an earlier edit (`edited`), and
     * what others did before the rest. What the person deleted comes last, and isn't told with the edits: those are of every photo
     * that ever was here, and one the phone has no more either is nobody's loss. `here`: only of these files.
     */
    func photosLostOnes(at place: PhotoTarget, edited: Bool, among here: Set<PhotoRef>? = nil) throws -> [PhotoRef: PhotoLoss] {
        // Without the edits, over the index of those that are lost: a screen asks after every step.
        let rows = try photos("SELECT \(Self.photoColumns) FROM photos_sent WHERE space = ? AND folder = ? AND \(edited ? "(lost IS NOT NULL OR owed IS NOT NULL)" : "lost IS NOT NULL")", bind: [place.space, place.folder]) { listed($0) }
        var all: [PhotoRef: (now: Bool, loss: PhotoLoss)] = [:]
        for (photo, row) in rows where here?.contains(photo) != false {
            guard let why = (edited && row.sent.lost == .deleted ? nil : row.sent.lost) ?? row.sent.owed.first?.loss else { continue }
            let its = (now: row.sent.lost != nil, loss: why == .missing ? .notBackedUp : why), id = PhotoRef(id: photo.id)
            if let was = all[id], was.now && !its.now || was.now == its.now && (was.loss == .lostThere || its.loss == .deleted) { continue }
            all[id] = its
        }
        return all.mapValues(\.loss)
    }

    /* The files that are lost, and at which mark each was read last, where it has one still. */
    func photosLostMarks(at place: PhotoTarget) throws -> [PhotoRef: String?] {
        let rows = try photos("SELECT photo, role, mark FROM photos_sent WHERE space = ? AND folder = ? AND lost IS NOT NULL", bind: [place.space, place.folder]) {
            (PhotoRef(id: text($0, 0), role: text($0, 1)), sqlite3_column_type($0, 2) == SQLITE_NULL ? nil : text($0, 2)) as (PhotoRef, String?)
        }
        return Dictionary(rows) { first, _ in first }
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
        try keepingPhotos(gate) {
            run("DELETE FROM photos_tried WHERE version_id = ?", bind: [versionId]) && run("INSERT OR REPLACE INTO photos_read (version_id, print) VALUES (?, ?)", bind: [versionId, print])
        }
    }

    /* What waits for its end (`WaitingBackup`), as it was put. */
    func photosWaiting() throws -> [(upload: String, record: String)] { try photos("SELECT upload_id, record FROM photos_waiting ORDER BY rowid", bind: []) { (text($0, 0), text($0, 1)) } }
    func putPhotoWaiting(_ uploadId: String, _ record: String, gate: FamilyCopyGate) throws {
        // Written over in its place, so that the oldest stays the first. One that was given up meanwhile stays given up, and so is
        // one begun before its folder was last taken out, though nobody knew of it here then.
        try keepingPhotos(gate) {
            run("""
                INSERT INTO photos_waiting (upload_id, record) VALUES (?1, CASE WHEN json_extract(?2, '$.choice') <
                (SELECT CAST(value AS INTEGER) FROM photos_state WHERE name = 'left ' || lower(json_extract(?2, '$.upload.space')) || ' ' || lower(json_extract(?2, '$.upload.folder')))
                THEN json_set(?2, '$.left', json('true')) ELSE ?2 END) ON CONFLICT (upload_id) DO UPDATE SET record =
                CASE WHEN json_valid(record) AND json_extract(record, '$.left') THEN json_set(excluded.record, '$.left', json('true')) ELSE excluded.record END
                """, bind: [uploadId, record])
        }
    }
    /* `alone`: it is the picture of a Live Photo that went without its video, to this place. Counted with it, or an end of the app in between would lose it, or count it twice. */
    func photoWaited(_ uploadId: String, alone place: PhotoTarget? = nil, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) {
            (place == nil || run("INSERT INTO photos_state (name, value) SELECT ?, '1' WHERE EXISTS (SELECT 1 FROM photos_waiting WHERE upload_id = ?) ON CONFLICT (name) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
                                 bind: [Self.alone(place!), uploadId]))
                && run("DELETE FROM photos_waiting WHERE upload_id = ?", bind: [uploadId])
        }
    }
    /* The requests that begin photos (`PhotoList.asks`), oldest first. */
    func photosAsks() throws -> [(id: String, record: String)] {
        try photos("SELECT name, value FROM photos_state WHERE name LIKE 'asked %' OR name LIKE 'answered %' ORDER BY rowid", bind: []) { (String(text($0, 0).drop { $0 != " " }.dropFirst()), text($0, 1)) }
    }
    func putPhotosAsk(_ id: String, _ record: String, gate: FamilyCopyGate) throws { try keepingPhotos(gate) { says("asked \(id)", record) } }
    func photosAskAnswered(_ id: String, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { run("UPDATE photos_state SET name = 'answered ' || ?1 WHERE name = 'asked ' || ?1", bind: [id]) }
    }
    /* Those an earlier run had an answer to and didn't list: the next answer that is listed says nothing of them. */
    func photosAsksUnlisted(gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { exec("UPDATE OR REPLACE photos_state SET name = 'asked ' || substr(name, 10) WHERE name LIKE 'answered %'") }
    }
    func photosAsksListed(gate: FamilyCopyGate) throws { try keepingPhotos(gate) { exec("DELETE FROM photos_state WHERE name LIKE 'answered %'") } }
    func photosAskOver(_ id: String, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { run("DELETE FROM photos_state WHERE name IN ('asked ' || ?1, 'answered ' || ?1)", bind: [id]) }
    }
    /* How many of a place's went so. */
    func photosAlone(at place: PhotoTarget) throws -> Int { try photoState(Self.alone(place)).flatMap(Int.init) ?? 0 }
    private static func alone(_ place: PhotoTarget) -> String { "without video \(place.space) \(place.folder)" }

    /*
     * Which choice of this folder it is: how often it was taken out of those the phone backs up to. Work of an earlier one never
     * becomes a file, also once the folder is chosen again.
     */
    func photosChoice(of place: PhotoTarget) throws -> Int { try photoState("left \(place.space) \(place.folder)").flatMap { Int($0) } ?? 0 }

    /*
     * What this phone keeps of its backup, as a document. `leaving`: the folders it backs up to no more. What waits for them is
     * only to be let go of from then on, in the same write: chosen again before a run saw that, they get nothing from before.
     */
    func putBackup(_ key: String, _ json: Data, leaving: [PhotoTarget], gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) {
            run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [key, json]) && leaving.allSatisfy {
                run("""
                    UPDATE photos_waiting SET record = json_set(record, '$.left', json('true')) WHERE CASE WHEN json_valid(record)
                    THEN lower(json_extract(record, '$.upload.space')) = ? AND lower(json_extract(record, '$.upload.folder')) = ? END
                    """, bind: [$0.space, $0.folder])
                    && chosenAnew("\($0.space) \($0.folder)")
            }
        }
    }

    /* The next choice of this folder is another one (`photosChoice`). */
    private func chosenAnew(_ place: String) -> Bool {
        counts("left \(place)")
    }
    private func counts(_ name: String) -> Bool {
        run("INSERT INTO photos_state (name, value) VALUES (?, '1') ON CONFLICT (name) DO UPDATE SET value = CAST(value AS INTEGER) + 1", bind: [name])
    }
    /* How often backup was turned off. */
    func photosOffs() throws -> Int { try photoState(Self.offs).flatMap { Int($0) } ?? 0 }
    private static let offs = "turned off"

    /* The photos held back at a place (`HeldPhoto`), by the library's id, as they were put. */
    func photosHeld(at place: PhotoTarget) throws -> [(photo: String, record: String)] {
        try photos("SELECT photo, record FROM photos_held WHERE space = ? AND folder = ?", bind: [place.space, place.folder]) { (text($0, 0), text($0, 1)) }
    }
    func photoHeld(_ photo: String, at place: PhotoTarget) throws -> String? {
        try photos("SELECT record FROM photos_held WHERE space = ? AND folder = ? AND photo = ?", bind: [place.space, place.folder, photo]) { text($0, 0) }.first
    }
    /* `change` made to one of them as it is now, in one step; nil takes it off. */
    func changePhotoHeld(_ photo: String, at place: PhotoTarget, gate: FamilyCopyGate, _ change: (String?) -> String?) throws {
        let one: [Any] = [place.space, place.folder, photo]
        try keepingPhotos(gate) {
            guard let now = checkedQuery("SELECT record FROM photos_held WHERE space = ? AND folder = ? AND photo = ?", bind: one, row: { text($0, 0) }) else { return false }
            guard let record = change(now.first) else { return run("DELETE FROM photos_held WHERE space = ? AND folder = ? AND photo = ?", bind: one) }
            return run("INSERT OR REPLACE INTO photos_held (space, folder, photo, record) VALUES (?, ?, ?, ?)", bind: one + [record])
        }
    }

    /* The photos that may be there already (`PhotoList.mayBeThere`), and whether the person wants each sent all the same. */
    func photosAsked(at place: PhotoTarget, of source: String? = nil) throws -> [AskedPhoto: Bool] {
        let rows = try photos("SELECT photo, role, print, anyway FROM photos_asked WHERE space = ? AND folder = ?\(source == nil ? "" : " AND source = ?")", bind: [place.space, place.folder] + (source.map { [$0] } ?? [])) {
            (AskedPhoto(photo: PhotoRef(id: text($0, 0), role: text($0, 1)), print: text($0, 2)), sqlite3_column_int($0, 3) != 0)
        }
        return Dictionary(rows) { first, _ in first }
    }
    /* Those of `may` with a yes to their very bytes. In one step: the person may say it in the middle of it. */
    func photosMayBeThere(_ may: [AskedPhoto], clear: [AskedPhoto], at place: PhotoTarget, of source: String, gate: FamilyCopyGate) throws -> Set<PhotoRef> {
        guard try !may.isEmpty || asksAnyPhoto() else { return [] }
        var yes: Set<PhotoRef> = []
        try keepingPhotos(gate) {
            clear.allSatisfy { run("DELETE FROM photos_asked WHERE \(Self.onePhoto) AND (anyway = 0 OR print != ?)", bind: Self.one($0.photo, place) + [$0.print]) } && may.allSatisfy { one in
                guard let before = checkedQuery("SELECT anyway FROM photos_asked WHERE \(Self.onePhoto) AND print = ?", bind: Self.one(one.photo, place) + [one.print], row: { sqlite3_column_int($0, 0) != 0 }) else { return false }
                if before.first == true { yes.insert(one.photo) }
                return before.first != nil
                    || run("INSERT OR REPLACE INTO photos_asked (space, folder, photo, role, source, print, anyway) VALUES (?, ?, ?, ?, ?, ?, 0)", bind: Self.one(one.photo, place) + [source, one.print])
            }
        }
        return yes
    }
    func notAskPhotos(_ photos: [PhotoRef], at place: PhotoTarget, gate: FamilyCopyGate) throws {
        guard try !photos.isEmpty && asksAnyPhoto() else { return }
        try keepingPhotos(gate) { photos.allSatisfy { run("DELETE FROM photos_asked WHERE \(Self.onePhoto)", bind: Self.one($0, place)) } }
    }
    private func asksAnyPhoto() throws -> Bool { try !photos("SELECT 1 FROM photos_asked LIMIT 1", bind: []) { _ in true }.isEmpty }
    func photosAnyway(_ photos: [AskedPhoto], at place: PhotoTarget, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { photos.allSatisfy { run("UPDATE photos_asked SET anyway = 1 WHERE \(Self.onePhoto) AND print = ?", bind: Self.one($0.photo, place) + [$0.print]) } }
    }

    func photosChosen() throws -> String? { try photoState("chosen") }
    /* `more`: more is backed up than before (`photosAnew`). */
    func putPhotosChosen(_ value: String?, more: Bool = false, gate: FamilyCopyGate) throws {
        // Off: nothing that waits is finished any more, whatever is chosen next, a choice still on its way is over (`photosChoose`),
        // and the record has to hear of it. In one step, for the app may end right after it.
        try keepingPhotos(gate) {
            guard value == nil else { return says("chosen", value!) && (!more || looksAnew()) }
            // The list of a choice that is still on its way stays until the next one.
            return run("DELETE FROM photos_state WHERE name = 'chosen'", bind: []) && counts(Self.offs) && says("owes the record", "1")
                && exec("UPDATE photos_waiting SET record = json_set(record, '$.left', json('true')) WHERE json_valid(record)")
                && holds("goes to") { $0.map(chosenAnew) ?? true }
        }
    }
    /* The photos that were on the phone as backup was turned on (`PhotoList.older`). */
    func photosOlder(at place: PhotoTarget) throws -> [PhotoRef: Bool] {
        let rows = try photos("SELECT photo, role, off FROM photos_older WHERE space = ? AND folder = ?", bind: [place.space, place.folder]) {
            (PhotoRef(id: text($0, 0), role: text($0, 1)), sqlite3_column_int($0, 2) != 0)
        }
        return Dictionary(rows) { first, _ in first }
    }
    /*
     * The person is about to choose this place, and these are the photos it is about (`PhotoList.keepOlder`). That it may be the
     * next is written with them, before anybody hears of the choice: the server may take it and the app end before it hears so.
     * One that was to be the next before that never came to be.
     */
    func putPhotosOlder(_ all: [PhotoRef], off: Bool, at place: PhotoTarget, gate: FamilyCopyGate) throws {
        let now = Self.named(place)
        try keepingPhotos(gate) {
            forgetsNext(but: now) && says(Self.next, now) && run("DELETE FROM photos_state WHERE name = ?", bind: [Self.along]) && run("DELETE FROM photos_older WHERE space = ? AND folder = ?", bind: [place.space, place.folder])
                && all.allSatisfy { run("INSERT OR REPLACE INTO photos_older (space, folder, photo, role, off) VALUES (?, ?, ?, ?, ?)", bind: Self.one($0, place) + [off ? 1 : 0]) }
                && says(Self.olderAt(place), "1")
        }
    }
    private static func named(_ place: PhotoTarget) -> String { "\(place.space) \(place.folder)" }
    private static func olderAt(_ place: PhotoTarget) -> String { "older \(named(place))" }
    /* The place the person chose, until the record is known to say so. */
    private static let next = "goes to next"
    /* What that is about went along already with where the record was moved to. */
    private static let along = "goes to next along"
    /* What was to be the next place and never came to be, unless it is this one, or backup goes there now. Read in the step that writes. */
    private func forgetsNext(but now: String) -> Bool {
        holds("goes to") { last in holds(Self.next) { next in next == nil || next == now || next == last || forgetsOlder(next!) } }
    }
    private func forgetsOlder(_ place: String) -> Bool {
        run("DELETE FROM photos_older WHERE space || ' ' || folder = ?", bind: [place]) && run("DELETE FROM photos_state WHERE name = ?", bind: ["older \(place)"])
    }
    func photosOlder(_ some: [PhotoRef], at place: PhotoTarget) throws -> [PhotoRef: Bool] {
        try some.reduce(into: [:]) { all, photo in
            all[photo] = try photos("SELECT off FROM photos_older WHERE \(Self.onePhoto)", bind: Self.one(photo, place)) { sqlite3_column_int($0, 0) != 0 }.first
        }
    }
    /* The place the last pass went to, or the last choice. */
    func photosGoTo() throws -> String? { try photoState("goes to") }
    /*
     * Backup goes to this place now, by the record (`PhotoList.follows`). False, and nothing is changed, where another pass or a
     * choice changed that since it was `was`: what was read of the record before then may be older.
     */
    func photosFollow(to place: PhotoTarget, was: String?, gate: FamilyCopyGate) throws -> Bool {
        let now = Self.named(place)
        var stands = false
        try keepingPhotos(gate) {
            // Read here: another pass's own connection writes between two steps, and never within one.
            guard let states = checkedQuery("SELECT name, value FROM photos_state WHERE name IN ('goes to', ?, ?, ?)", bind: [Self.next, Self.along, Self.olderAt(place)], row: { (text($0, 0), text($0, 1)) }) else { return false }
            let all = Dictionary(uniqueKeysWithValues: states), last = all["goes to"], next = all[Self.next]
            stands = last == was
            // A choice that is on its way there stays what it was.
            if !stands || last == now { return true }
            /*
             * Another device moved it. What was left out, or is still asked about, comes along. So does what a choice is about that
             * nobody heard the end of, once: the record may have had it before it was moved. But its list stays its own as well,
             * until its answer is in or the person chooses again, for that may be any moment now.
             */
            if next != now {
                // Chosen here once, it has answers of its own, and what they don't name may have had a yes: asked, and not left out.
                let answered = all[Self.olderAt(place)] != nil, along = all[Self.along] == nil ? next : nil
                guard run("""
                    INSERT INTO photos_older (space, folder, photo, role, off)
                    SELECT ?1, ?2, photo, role, CASE WHEN ?3 AND NOT EXISTS (SELECT 1 FROM photos_older own WHERE own.space = ?1 AND own.folder = ?2 AND own.photo = its.photo AND own.role = its.role) THEN 0 ELSE max(off) END
                    FROM photos_older its WHERE space || ' ' || folder IN (?4, ?5) GROUP BY photo, role
                    ON CONFLICT (space, folder, photo, role) DO UPDATE SET off = max(off, excluded.off)
                    """, bind: [place.space, place.folder, answered ? 1 : 0, last ?? "", along ?? ""]), last == nil || last == next || forgetsOlder(last!) else { return false }
                guard next == nil || says(Self.along, "1"), says(Self.olderAt(place), "1") else { return false }
            } else if !run("DELETE FROM photos_state WHERE name = ?", bind: [Self.next]) { return false }
            return says("goes to", now)
        }
        return stands
    }
    /*
     * The person's choice, once the record has it: what it is, where it goes and that nothing is owed, in one step. `offs`: what
     * `photosOffs` said as they made it. False, and nothing is changed, where backup was turned off since: that came after.
     */
    func photosChoose(_ value: String, at place: PhotoTarget, offs: Int? = nil, gate: FamilyCopyGate) throws -> Bool {
        let now = Self.named(place)
        var stands = true
        try keepingPhotos(gate) {
            guard let its = checkedQuery("SELECT CAST(value AS INTEGER) FROM photos_state WHERE name = ?", bind: [Self.offs], row: { Int(sqlite3_column_int64($0, 0)) }) else { return false }
            stands = offs == nil || offs == its.first ?? 0
            return !stands || forgetsNext(but: now) && says("goes to", now) && says("chosen", value) && run("DELETE FROM photos_state WHERE name IN (?, 'owes the record')", bind: [Self.next])
        }
        return stands
    }
    func photosNotOlder(_ some: [PhotoRef], at place: PhotoTarget, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { some.allSatisfy { run("DELETE FROM photos_older WHERE \(Self.onePhoto)", bind: Self.one($0, place)) } }
    }
    func answerPhotosOlder(all: Bool, at place: PhotoTarget, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) {
            run(all ? "DELETE FROM photos_older WHERE space = ? AND folder = ? AND off = 0" : "UPDATE photos_older SET off = 1 WHERE space = ? AND folder = ?", bind: [place.space, place.folder])
        }
    }

    /* How far the month's reading of a place's photos is, as `PhotoList` puts it. */
    func photosReading(at place: PhotoTarget, of source: String) throws -> String? { try photoState("reading \(place.space) \(place.folder) \(source)") }
    func putPhotosReading(_ value: String, at place: PhotoTarget, of source: String, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { says("reading \(place.space) \(place.folder) \(source)", value) }
    }

    /* What the last run of a library to a place found, as `PhotoList` puts it; nil takes it off. */
    func photosSeen(at place: PhotoTarget, of source: String) throws -> String? { try photoState("seen \(place.space) \(place.folder) \(source)") }
    /* `anew`: what `photosAnew` said as the photos were listed. If it says another by now, there are more than were looked at. */
    func putPhotosSeen(_ value: String?, at place: PhotoTarget, of source: String, anew: String?, gate: FamilyCopyGate) throws {
        let name = "seen \(place.space) \(place.folder) \(source)"
        try keepingPhotos(gate) {
            guard let value else { return run("DELETE FROM photos_state WHERE name = ?", bind: [name]) }
            guard let now = checkedQuery("SELECT value FROM photos_state WHERE name = ?", bind: [Self.anew], row: { text($0, 0) }) else { return false }
            return says(name, value) && (now.first == anew || unfinished("= ?", name))
        }
    }
    /* Another word each time more is to be backed up than before. */
    func photosAnew() throws -> String? { try photoState(Self.anew) }
    private static let anew = "looks anew"
    /* Nothing is called backed up until a run has looked at it all. */
    private func looksAnew() -> Bool { says(Self.anew, UUID().uuidString) && unfinished("LIKE ? || '%'", "seen ") }
    private func unfinished(_ which: String, _ name: String) -> Bool {
        run("UPDATE photos_state SET value = json_remove(json_set(value, '$.whole', json('false')), iif(json_extract(value, '$.end') = 'through', '$.end', '$.none')) WHERE name \(which) AND json_valid(value)", bind: [name])
    }
    /* The question the phone last showed a notice of (`BackupDesk.pass`). */
    func photosNoticed() throws -> String? { try photoState("noticed") }
    func putPhotosNoticed(_ value: String?, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { if let value { says("noticed", value) } else { run("DELETE FROM photos_state WHERE name = 'noticed'", bind: []) } }
    }
    /* When the last one this phone sent there landed, as `PhotoList` puts it. */
    func photosLanded(at place: PhotoTarget) throws -> String? { try photoState("landed \(place.space) \(place.folder)") }
    func putPhotosLanded(_ value: String, at place: PhotoTarget, gate: FamilyCopyGate) throws { try keepingPhotos(gate) { says("landed \(place.space) \(place.folder)", value) } }
    /* Those that are in HushOS, or were. */
    func photosKnown(at place: PhotoTarget) throws -> Set<PhotoRef> {
        Set(try photos("SELECT photo, role FROM photos_sent WHERE space = ? AND folder = ?", bind: [place.space, place.folder]) { PhotoRef(id: text($0, 0), role: text($0, 1)) })
    }
    func photosKnownMarks(at place: PhotoTarget) throws -> [PhotoRef: String?] {
        let rows = try photos("SELECT photo, role, mark FROM photos_sent WHERE space = ? AND folder = ? AND COALESCE(lost, '') != ?", bind: [place.space, place.folder, Self.losses[.missing]!]) {
            (PhotoRef(id: text($0, 0), role: text($0, 1)), sqlite3_column_type($0, 2) == SQLITE_NULL ? nil : text($0, 2))
        }
        return Dictionary(rows) { first, _ in first }
    }
    func photosOwe() throws -> Bool { try photoState("owes the record") != nil }
    func putPhotosOwe(_ record: Bool, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { record ? says("owes the record", "1") : run("DELETE FROM photos_state WHERE name = 'owes the record'", bind: []) }
    }
    /* The files of a place that were sent or found, and don't go up again, as far as the phone knows; and whether each is hidden. */
    func photosSentOnes(at place: PhotoTarget) throws -> [PhotoRef: Bool] {
        let rows = try photos("SELECT photo, role, hidden FROM photos_sent WHERE space = ? AND folder = ? AND COALESCE(lost, '') != ?", bind: [place.space, place.folder, Self.losses[.missing]!]) {
            (PhotoRef(id: text($0, 0), role: text($0, 1)), sqlite3_column_int($0, 2) != 0)
        }
        return Dictionary(rows) { first, _ in first }
    }

    /* How many readings of this version from HushOS were begun and never came to their end. */
    func photoBroken(_ versionId: String) throws -> Int {
        try photos("SELECT tries FROM photos_tried WHERE version_id = ?", bind: [versionId]) { Int(sqlite3_column_int64($0, 0)) }.first ?? 0
    }
    func setPhotoBroken(_ versionId: String, _ tries: Int, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) { run("INSERT OR REPLACE INTO photos_tried (version_id, tries) VALUES (?, ?)", bind: [versionId, tries]) }
    }

    // MARK: The photos' index (PhotoKeeper)

    /*
     * The index of `space` as this phone kept it, sealed by the core under the account key; nil where there is none. Throws where
     * that couldn't be read just now, which is another answer: an empty one begun then would be written over it.
     */
    func photoIndex(of space: String) throws -> Data? {
        let parts = try photos("SELECT bytes FROM photo_index WHERE space = ? ORDER BY part", bind: [space.lowercased()]) { blob($0, 0) }
        return parts.isEmpty ? nil : parts.reduce(into: Data(capacity: parts.reduce(0) { $0 + $1.count })) { $0.append($1) }
    }

    /*
     * In place of the one there was. Not once the drive was refused, whichever process heard it, since the index was opened
     * (`asked`: `driveRefusals` from then), nor unless the document `on` says that Photos is switched on: whoever takes the
     * index away moves one of them in the same transaction, so nothing written late brings it back.
     */
    func keepPhotoIndex(_ space: String, _ sealed: Data, on: String, gate: FamilyCopyGate, asked: Int) throws {
        // In parts, as Android keeps it, where a row can't be read that is larger than a cursor's window.
        let parts = stride(from: 0, to: sealed.count, by: 1_000_000).map { sealed.dropFirst($0).prefix(1_000_000) }
        try keepingPhotos(gate) {
            driveRefusals == asked && document(on) == Self.photosOn && forgetPhotoIndex(of: space)
                && parts.enumerated().allSatisfy { run("INSERT INTO photo_index (space, part, bytes) VALUES (?, ?, ?)", bind: [space.lowercased(), $0, Data($1)]) }
        }
    }

    /* The folders photos are backed up to, which the index goes by, as the document `key` (`photoFoldersKey`): written and gone as the index is. */
    func keepPhotoFolders(_ json: Data, as key: String, on: String, gate: FamilyCopyGate, asked: Int) throws {
        try keepingPhotos(gate) {
            driveRefusals == asked && document(on) == Self.photosOn && run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [key, json])
        }
    }
    static func photoFoldersKey(_ userId: String) -> String { "photo-folders:\(userId)" }
    private func forgetPhotoFolders() -> Bool { run("DELETE FROM documents WHERE key GLOB ?", bind: [Self.photoFoldersKey("*")]) }

    /* Whether the server has Photos switched on, as the document `key` keeps it. Off, every index goes with it. */
    func hasPhotos(_ key: String) -> Bool { document(key) == Self.photosOn }
    func putPhotos(_ on: Bool, as key: String, gate: FamilyCopyGate) throws {
        try keepingPhotos(gate) {
            run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [key, on ? Self.photosOn : Data("false".utf8)]) && (on || exec("DELETE FROM photo_index") && forgetPhotoFolders())
        }
    }
    private static let photosOn = Data("true".utf8)

    private func forgetPhotoIndex(of space: String) -> Bool { run("DELETE FROM photo_index WHERE space = ?", bind: [space.lowercased()]) }

    /* `confirm`'s mark. Tried again where it is written: another process's long write refuses the ALTER. Where the column is, this fails at once. */
    private func addConfirmed() { exec("ALTER TABLE feed_states ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0") }

    func document(_ key: String) -> Data? {
        query("SELECT json FROM documents WHERE key = ?", bind: [key]) { blob($0, 0) }.first
    }
    /* As `document`, for whoever acts on there being none: thrown where that can't be told. */
    func documentRead(_ key: String) throws -> Data? {
        guard let rows = checkedQuery("SELECT json FROM documents WHERE key = ?", bind: [key], row: { blob($0, 0) }) else { throw PhotosUnkept() }
        return rows.first
    }

    /*
     * `change` made to what is there, in one transaction: another process writes here too. Refused once the session it was asked
     * for in ended, and thrown where the disk didn't take it.
     */
    func changeDocument(_ key: String, gate: FamilyCopyGate, _ change: (Data?) -> Data?) throws {
        let kept = try gate.perform {
            try writing {
                let old = document(key)
                guard let new = change(old), new != old else { return true }
                return run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [key, new])
            }
        }
        if !kept { throw PhotosUnkept() }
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

    /* How often the small pictures of `workspaceId` went: with a let-go of it, or with a refused drive. For `Vault.thumbnail`. */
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

    /*
     * An item and the folders above it, itself first, as this phone last had them: what a kept file goes by in the Files app while
     * the server can't be asked (`Vault.keptHere`). Nil on any doubt: rows that couldn't be read or are only part of the drive
     * (a listing begun anew and not through), one in the trash, one Files was already shown a newer row of, a way up that doesn't
     * end at the top. `confirmed`: only as an accepted check of the family read them.
     */
    func chain(_ workspaceId: String, _ id: String, confirmed: Bool = false) -> [NodeView]? {
        guard exec("BEGIN") else { return nil }
        defer { exec("COMMIT") }
        guard unwiped() == true, let state = state(workspaceId), state.whole, state.fillingFrom == nil, !confirmed || self.confirmed(workspaceId),
              let shown = shown(workspaceId), shown.all ?? 0 <= state.cursor, shown.refused[Shown.every] == nil else { return nil }
        let decoder = JSONDecoder()
        var rows: [NodeView] = []
        var next: String? = id.lowercased()
        while let id = next {
            // Deeper than any drive goes: a folder in itself.
            guard rows.count < 256, let read = checkedQuery("SELECT change_seq, body FROM feed_rows WHERE workspace_id = ? AND id = ?", bind: [workspaceId, id], row: { statement in
                (seq: Self.unsigned(statement, 0), body: blob(statement, 1))
            })?.first, let seq = read.seq, shown.rows[id] ?? 0 <= max(seq, state.cursor), let row = try? decoder.decode(NodeView.self, from: read.body),
                  row.ref == NodeRef(workspaceId: workspaceId, nodeId: id), row.trashedAt == nil,
                  shown.refused[id] == nil, row.currentVersion.map({ shown.refused[$0.id.lowercased()] == nil }) ?? true else { return nil }
            rows.append(row)
            next = row.parentId?.lowercased()
        }
        return rows
    }

    /*
     * What the server said to the Files extension that the rows here don't say yet: the extension asks it itself, and the app,
     * which fills the rows here, may not run for weeks. `rows`: newer ones, by id with the change they stand at, until the rows here
     * are past it. `refused`: items and versions it said are gone, and when. That names no change, so it is over once the app has
     * read the feed to its end since (`settle`), and by no answer to Files: a row says nothing of the folders above it, and a
     * version's address is given of a file in the trash too. A refused version shuts the file only while the row here has that
     * version. `all`, and `every` of the refused: more than are kept one by one, so every row is in doubt.
     */
    struct Shown: Codable, Equatable {
        static let most = 500, every = "every"
        var rows: [String: UInt64] = [:]
        var refused: [String: Date] = [:]
        var all: UInt64?
    }

    private static func shownKey(_ workspaceId: String) -> String { "files-shown:\(workspaceId.lowercased())" }

    /* Nil when the disk didn't give it, or it makes no sense. */
    private func shown(_ workspaceId: String) -> Shown? { shownJSON(workspaceId).flatMap(Self.shown) }
    private func shownJSON(_ workspaceId: String) -> [Data]? {
        checkedQuery("SELECT json FROM documents WHERE key = ?", bind: [Self.shownKey(workspaceId)], row: { blob($0, 0) })
    }
    private static func shown(_ kept: [Data]) -> Shown? { kept.first.map { try? JSONDecoder().decode(Shown.self, from: $0) } ?? Shown() }

    /* Noted before Files is answered with it (`Vault.note`); whether it is. Nothing is written where the rows here are as new, which is nearly always. */
    func noteShown(_ workspaceId: String, _ said: ItemsSaid.Of, gate: FamilyCopyGate) throws -> Bool {
        guard let cursor = state(workspaceId)?.cursor else { return false }
        guard !said.gone.isEmpty || said.rows.values.contains(where: { $0 > cursor }) else { return true }
        return try changeShown(workspaceId, gate) { now in
            now.rows.merge(said.rows, uniquingKeysWith: max)
            for id in said.gone { now.refused[id] = Date() }
        }
    }

    /* The items and versions refused so far; read before the feed is asked, for `settle`. */
    func refused(_ workspaceId: String) -> [String: Date] { shown(workspaceId)?.refused ?? [:] }

    /*
     * The feed was read to its end since `refused`, and the rows here are what it says: they say what became of what the server
     * refused before that, or it is there after all, as when this person's access was gone for a while. One refused again meanwhile stays.
     */
    func settle(_ workspaceId: String, _ refused: [String: Date], gate: FamilyCopyGate) {
        guard !refused.isEmpty else { return }
        _ = try? changeShown(workspaceId, gate) { now in now.refused = now.refused.filter { refused[$0.key] != $0.value } }
    }

    private func changeShown(_ workspaceId: String, _ gate: FamilyCopyGate, _ change: (inout Shown) -> Void) throws -> Bool {
        try gate.perform {
            try writing {
                guard let cursor = state(workspaceId)?.cursor, let json = shownJSON(workspaceId) else { return false }
                let before = Self.shown(json)
                // One that makes no sense stands for whatever it said.
                var now = before ?? Shown(refused: [Shown.every: Date()])
                change(&now)
                now.rows = now.rows.filter { $0.value > cursor }
                if now.rows.count > Shown.most { (now.all, now.rows) = (max(now.all ?? 0, now.rows.values.max() ?? 0), [:]) }
                if now.refused.count > Shown.most { now.refused = [Shown.every: Date()] }
                if let all = now.all, all <= cursor { now.all = nil }
                guard now != before else { return true }
                guard let json = try? JSONEncoder().encode(now) else { return false }
                return run("INSERT OR REPLACE INTO documents (key, json) VALUES (?, ?)", bind: [Self.shownKey(workspaceId), json])
            }
        }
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
        _ = makePhotos() && forgetPhotoIndex(of: workspaceId)
        exec("COMMIT")
    }

    /*
     * The drive kept here goes: its rows, where they stood, its small pictures, tags and index of photos, and the workspace document `key` that
     * opens them; whether none of it is left. The pictures first, in a file of their own: when they don't go nothing here does,
     * so whoever asks again still finds whose they are, and the count hasn't moved. `workspaceId` is the drive the server refused, whose document stays
     * when it is of another by now; nil is whichever this account had: the one the document names, or without one (the disk was
     * busy when it came) everything here that is no family's. Counted (`driveRefusals`), so that what any process asked for
     * before isn't written after. Nothing of it is left where another process wiped the store.
     */
    func forgetDrive(_ workspaceId: String?, document key: String) -> Bool {
        transaction {
            guard let unwiped = unwiped() else { return false }
            guard unwiped else { return true }
            guard makePhotos(), let refusals = driveRefusals,
                  setCount(Self.refusalsKey, refusals + 1) else { return false }
            guard let kept = checkedQuery("SELECT json FROM documents WHERE key = ?", bind: [key], row: { blob($0, 0) }) else { return false }
            let named = kept.first.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }?["workspaceId"] as? String
            if workspaceId == nil || named == nil || named?.lowercased() == workspaceId?.lowercased() {
                guard run("DELETE FROM documents WHERE key = ?", bind: [key]), forgetPhotoFolders() else { return false }
            }
            guard let drives = (workspaceId ?? named).map({ [$0] }) ?? ofNoFamily(),
                  inMemory || thumbnails?.letGo(of: Set(drives)) == true,
                  // Those from before `ThumbnailStore` don't all say whose they are.
                  exec("DROP TABLE IF EXISTS thumbnails") else { return false }
            return drives.allSatisfy { drive in
                run("DELETE FROM feed_rows WHERE workspace_id = ? COLLATE NOCASE", bind: [drive])
                    && run("DELETE FROM feed_states WHERE workspace_id = ? COLLATE NOCASE", bind: [drive])
                    && run("DELETE FROM documents WHERE key = ? COLLATE NOCASE", bind: [Self.tagsKey(drive)])
                    && forgetPhotoIndex(of: drive)
            }
        }
    }

    /* Every workspace something is kept of here, except the families' folders: those have a count (`isFamily`). Nil when it couldn't be read. */
    private func ofNoFamily() -> [String]? {
        guard let families = letGoes(), let pictures = inMemory ? [] : thumbnails?.workspaces() else { return nil }
        let rows = checkedQuery("""
            SELECT workspace_id FROM feed_states UNION SELECT workspace_id FROM feed_rows UNION SELECT space FROM photo_index
            UNION SELECT substr(key, ?) FROM documents WHERE key LIKE ?
            """, bind: [Self.tagsKey("").count + 1, Self.tagsKey("") + "%"]) { text($0, 0) }
        return rows.map { Set($0 + pictures).filter { families[$0.lowercased()] == nil } }
    }

    static func tagsKey(_ workspaceId: String) -> String { "tags:\(workspaceId)" }

    /* An account leaving the phone: every row and every small picture goes; whether all of it did. */
    @discardableResult
    func wipe() -> Bool {
        guard empty(["feed_rows", "feed_states", "documents"] + Self.photoTables.keys.sorted(), dropping: "thumbnails") else { return false }
        return thumbnails?.wipe() ?? false
    }

    /*
     * The small pictures were in this file until they got one of their own (`ThumbnailStore`): hundreds of MB, fetched again as
     * they are drawn. SQLite walks all of it to let go of it, so that is never done as a mirror opens but behind the first
     * screen, a few at a time, on a connection of its own: no write here or in another process waits for more than those few,
     * and nothing is held between them, when the system may suspend this one. Cut short anywhere, the next start goes on; a
     * sign-out and a family's end take what is left (`wipe`, `letGo`). The room they leave is the tree's to use.
     */
    static func dropOldPictures(at url: URL) async {
        guard FileManager.default.fileExists(atPath: url.path), let store = AccountDatabase(path: url.path) else { return }
        var more = true
        while more, store.number("table_info(thumbnails)") != nil {
            FileLock.whileRunning(.system) { granted in
                more = granted && store.transaction {
                    store.run("DELETE FROM thumbnails WHERE rowid IN (SELECT rowid FROM thumbnails LIMIT 200)")
                        && (sqlite3_changes(store.db) > 0 || store.exec("DROP TABLE thumbnails"))
                }
            }
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    /* Every workspace with rows or a state here. */
    func workspaces() -> [String] {
        query("SELECT workspace_id FROM feed_states UNION SELECT DISTINCT workspace_id FROM feed_rows") { text($0, 0) }
    }

    /*
     * A family's folders let go of: their small pictures go, and nothing asked for before is kept after, in any process. Their
     * rows go too, unless the family is only refused (`rows` false): what this phone holds of it stays, no longer confirmed,
     * until a check accepts it again. Whether none of it is left. Nothing is touched where another process wiped the store:
     * what it holds since is the next account's.
     */
    @discardableResult
    func letGo(of workspaces: Set<String>, rows: Bool = true) -> Bool {
        let pictures = inMemory || thumbnails?.letGo(of: workspaces) == true
        return transaction {
            guard let unwiped = unwiped() else { return false }
            guard unwiped else { return true }
            // Those from before `ThumbnailStore` say nothing of whose they are, so all of them go where any are still here.
            guard exec("DROP TABLE IF EXISTS thumbnails") else { return false }
            addConfirmed()
            return Set(workspaces.map { $0.lowercased() }).allSatisfy { id in
                guard let before = letGoes(of: id), setCount(Self.letGoesKey(id), before + 1) else { return false }
                guard rows else { return run("UPDATE feed_states SET confirmed = 0 WHERE workspace_id = ?", bind: [id]) }
                return run("DELETE FROM feed_rows WHERE workspace_id = ?", bind: [id]) && run("DELETE FROM feed_states WHERE workspace_id = ?", bind: [id])
                    && run("DELETE FROM documents WHERE key = ?", bind: [Self.shownKey(id)])
            }
        } && pictures
    }
}
