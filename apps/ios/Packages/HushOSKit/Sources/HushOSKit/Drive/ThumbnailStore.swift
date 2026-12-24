import Foundation
import SQLite3

/*
 * The small pictures of files, still sealed as the server holds them, so a list draws them without a round trip and nothing
 * readable sits on disk. In a file of their own beside the mirror: they are many times its size, and are only a copy of what
 * the server has. So there is a limit, past which those not seen for longest go, and a file that SQLite can't read any more
 * is thrown away and begun again; one that only can't be read just now (another process writing, a phone not unlocked yet)
 * is left as it is.
 *
 * Each says whose workspace it is, so a family's go with it.
 */
final class ThumbnailStore: AccountDatabase {
    /* What the file may come to, in bytes: some 30,000 pictures. */
    static let limit = 500_000_000
    private let limit: Int
    private let url: URL
    private var made = false

    /* The store beside the mirror at `mirror`: "mirror.sqlite" has "mirror-thumbnails.sqlite". */
    static func file(beside mirror: URL) -> URL {
        mirror.deletingLastPathComponent().appendingPathComponent(mirror.deletingPathExtension().lastPathComponent + "-thumbnails.sqlite")
    }

    static func beside(_ mirror: URL, stands: @escaping @Sendable () -> Bool) -> ThumbnailStore? {
        let file = file(beside: mirror)
        guard let store = ThumbnailStore(url: file, stands: stands) else { return nil }
        guard store.broken else { return store }
        store.throwAway()
        return ThumbnailStore(url: file, stands: stands)
    }

    init?(url: URL, limit: Int = ThumbnailStore.limit, stands: @escaping @Sendable () -> Bool = { true }) {
        self.limit = limit
        self.url = url
        super.init(path: url.path, stands: stands)
        // Not flushed to the disk at every write: what a power cut takes is fetched again.
        exec("PRAGMA synchronous = NORMAL")
        made = make()
    }

    /* Asked for again before a write when it didn't work as the store was opened: another process's long write refuses it. */
    private func make() -> Bool {
        // The pictures apart from what is said of them, so noting that one was seen doesn't write its bytes again.
        exec("""
            CREATE TABLE IF NOT EXISTS kept (id INTEGER PRIMARY KEY, version_id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL,
                size INTEGER NOT NULL, seen INTEGER NOT NULL)
            """)
            && exec("CREATE INDEX IF NOT EXISTS kept_seen ON kept (seen, size)")
            && exec("CREATE TABLE IF NOT EXISTS sealed (id INTEGER PRIMARY KEY, bytes BLOB NOT NULL)")
    }

    /*
     * Whether none of it is left. The app and the Files extension may both find it damaged: one at a time, and never the file the
     * other began again since, which is a good one.
     */
    @discardableResult
    func throwAway() -> Bool {
        var gone = false
        FileLock.withLock(url.path + ".lock") {
            guard !moved || access(url.path, F_OK) != 0 else { return }
            // The file itself last: nobody begins it again while its side files are still going.
            gone = ["-wal", "-shm", ""].allSatisfy { unlink(url.path + $0) == 0 || errno == ENOENT }
        }
        return gone
    }

    /* The picture of a version, noted as seen; nil when there is none, or the file didn't answer. */
    func sealed(_ versionId: String) -> Data? {
        let found = query("SELECT kept.id, kept.seen, sealed.bytes FROM kept JOIN sealed ON sealed.id = kept.id WHERE version_id = ?", bind: [versionId]) {
            (id: Int(sqlite3_column_int64($0, 0)), seen: Int(sqlite3_column_int64($0, 1)), bytes: blob($0, 2))
        }.first
        guard let found else { return nil }
        // Noted again only once a hundred others were, and never waited for: a list that is read over and over writes nothing.
        if found.seen < turn - 100 {
            sqlite3_busy_timeout(db, 0)
            defer { sqlite3_busy_timeout(db, 1000) }
            _ = try? writing { run("UPDATE kept SET seen = ? WHERE id = ?", bind: [turn + 1, found.id]) }
        }
        return found.bytes
    }

    /* A count of what was seen, not the time: a clock set back would let go of what is on screen. */
    private var turn: Int { query("SELECT max(seen) FROM kept") { Int(sqlite3_column_int64($0, 0)) }.first ?? 0 }

    /* Whose the pictures kept here are; nil when it couldn't be read. */
    func workspaces() -> [String]? { checkedQuery("SELECT DISTINCT workspace_id FROM kept") { text($0, 0) } }

    /* Moved in every let-go's own transaction, in any process; nil when it couldn't be read. */
    var letGoes: Int? { number("application_id") }

    /*
     * Refused once the session it was asked for in ended, or the family whose folder `workspaceId` is was let go of. `asked`:
     * `letGoes` from before it was: another process let go of a family since, or of a refused drive, maybe this one, and it
     * isn't kept.
     */
    func keep(_ versionId: String, of workspaceId: String, _ bytes: Data, gate: FamilyCopyGate, asked: Int?) throws {
        try gate.perform {
            if !made { made = make() }
            try writing {
                guard let asked, letGoes == asked else { return false }
                guard run("""
                    INSERT INTO kept (version_id, workspace_id, size, seen) VALUES (?, ?, ?, ?)
                    ON CONFLICT (version_id) DO UPDATE SET workspace_id = excluded.workspace_id, size = excluded.size, seen = excluded.seen
                    """, bind: [versionId, workspaceId.lowercased(), bytes.count, turn + 1]),
                    run("INSERT OR REPLACE INTO sealed (id, bytes) SELECT id, ? FROM kept WHERE version_id = ?", bind: [bytes, versionId]) else { return false }
                return makeRoom()
            }
        }
    }

    /* Past the limit, those not seen for longest go, a tenth of it at once. Counted in the file's pages, which the freed ones leave. */
    private func makeRoom() -> Bool {
        guard let pages = number("page_count"), let free = number("freelist_count"), let page = number("page_size") else { return false }
        let used = (pages - free) * page
        guard used > limit else { return true }
        return drop("SELECT id FROM (SELECT id, sum(size) OVER (ORDER BY seen, id) - size AS before FROM kept) WHERE before < ?", bind: [used - limit / 10 * 9])
    }

    private func drop(_ ids: String, bind: [Any]) -> Bool {
        run("DELETE FROM sealed WHERE id IN (\(ids))", bind: bind) && run("DELETE FROM kept WHERE id IN (\(ids))", bind: bind)
    }

    /* One whose bytes don't open: fetched again. */
    func forget(_ versionId: String) { _ = try? writing { drop("SELECT id FROM kept WHERE version_id = ?", bind: [versionId]) } }

    /*
     * Every picture kept of these workspaces, whichever run of the app kept it: a family's folders let go of, or a refused drive. Whether they went,
     * which whoever asks sees to until they did (`Vault.rowsGone`). Nothing is touched where another process wiped the file:
     * what it holds since is the next account's.
     */
    @discardableResult
    func letGo(of workspaces: Set<String>) -> Bool {
        if !made { made = make() }
        let gone = transaction {
            guard let unwiped = unwiped() else { return false }
            guard unwiped else { return true }
            guard let letGoes else { return false }
            return workspaces.allSatisfy { drop("SELECT id FROM kept WHERE workspace_id = ?", bind: [$0.lowercased()]) } && exec("PRAGMA application_id = \(letGoes + 1)")
        }
        if gone { exec("PRAGMA wal_checkpoint(TRUNCATE)") }
        return gone
    }

    /* The account leaves the phone: whether all of it went. A damaged file goes whole. */
    func wipe() -> Bool {
        if !made { made = make() }
        return empty(["kept", "sealed"], tries: 1) || broken && throwAway()
    }
}
