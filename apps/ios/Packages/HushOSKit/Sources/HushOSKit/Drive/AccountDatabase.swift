import Foundation
import SQLite3

/* A file itself, not its name: another one begun at the same path isn't it. */
private struct FileIdentity: Equatable {
    let device: dev_t, inode: ino_t

    init?(at path: String) {
        var found = stat()
        guard stat(path, &found) == 0 else { return nil }
        device = found.st_dev
        inode = found.st_ino
    }
}

/*
 * A store of what the account signed in has on this phone, in a SQLite file of the app group that the app and the Files
 * extension both open. A wipe moves the file's generation in the transaction that empties it, and every write first reads, in
 * its own transaction, that nobody wiped it since this store was opened (`writing`): so nothing of a session that ended is
 * written after, in any process.
 */
class AccountDatabase {
    private(set) var db: OpaquePointer?
    /* SQLite said the file is no database, or a damaged one; not that it only couldn't be read just now. */
    private(set) var broken = false
    /* The wipes the store had seen as it was opened; nil until that is read, and `stands` said so after. */
    private var opened: Int?
    /* Whether the session this store is for is still the one stored. */
    let stands: @Sendable () -> Bool
    let path: String
    /* Which file it opened, whatever stands at the path later; none where it was changed for another just then. */
    private var file: FileIdentity?

    /* `path`: a file, or SQLite's own ":memory:". */
    init?(path: String, stands: @escaping @Sendable () -> Bool = { true }) {
        self.path = path
        self.stands = stands
        if path != ":memory:" { try? FileManager.default.createDirectory(at: URL(fileURLWithPath: path).deletingLastPathComponent(), withIntermediateDirectories: true) }
        // The database and the side files SQLite makes, under the same class as the rest of the group (see `Unbacked.protection`):
        // the Files extension and background refresh read it while the phone is locked, after the first unlock.
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION
        let before = FileIdentity(at: path)
        guard sqlite3_open_v2(path, &db, flags, nil) == SQLITE_OK else { return nil }
        file = FileIdentity(at: path)
        if let before, before != file { file = nil }
        exec("PRAGMA journal_mode = WAL")
        // The Files extension writes here too: a write waits its turn rather than failing at once.
        sqlite3_busy_timeout(db, 1000)
        _ = unwiped()
    }

    /* Whether the file this opened isn't the one at its path any more: another process threw it away, and may have begun it again. */
    var moved: Bool { path != ":memory:" && (file == nil || file != FileIdentity(at: path)) }

    /* A number kept in the database's header, which a transaction reads and moves with its rows; nil when it couldn't be read. */
    func number(_ pragma: String) -> Int? { checkedQuery("PRAGMA \(pragma)") { Int(sqlite3_column_int64($0, 0)) }?.first }

    /*
     * Whether nobody wiped the store since it was opened here; nil when that can't be told, and asked again at the next
     * write. The count first, then the session: one still stored after it hasn't had its wipe, which would move the count.
     */
    func unwiped() -> Bool? {
        guard let now = number("user_version") else { return nil }
        if opened == nil, stands() { opened = now }
        return opened.map { $0 == now }
    }

    /* `body` in one transaction, the write lock from its start; whether all of it was kept. */
    func transaction(_ body: () throws -> Bool) rethrows -> Bool {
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

    /* The same (whether it was kept), refused once any process wiped the store since it was opened here, and not kept while that can't be told. */
    @discardableResult
    func writing(_ body: () -> Bool) throws -> Bool {
        try transaction {
            guard let unwiped = unwiped() else { return false }
            guard unwiped else { throw CancellationError() }
            return body()
        }
    }

    /*
     * An account leaving the phone: every row of `tables` goes, the table `old` that an earlier version left goes whole, and no
     * store opened before, in any process, writes again (`writing`). The file is compacted so none lingers in free pages or the
     * WAL. All of it or none, and whether it did: another process may be writing, and is waited for longer than by a write,
     * `tries` times at most (`AccountWipe` runs on the main thread, in time the system gave).
     */
    func empty(_ tables: [String], dropping old: String? = nil, tries: Int = 2) -> Bool {
        sqlite3_busy_timeout(db, 2500)
        defer { sqlite3_busy_timeout(db, 1000) }
        let gone = (0 ..< tries).contains { _ in
            transaction {
                guard let wipes = number("user_version") else { return false }
                if let old, !exec("DROP TABLE IF EXISTS \(old)") { return false }
                return tables.allSatisfy { exec("DELETE FROM \($0)") } && exec("PRAGMA user_version = \(wipes + 1)")
            }
        }
        // The checkpoint's own answer: a read under way in another process holds it back, and then the rows are still in the WAL.
        return gone && exec("VACUUM") && number("wal_checkpoint(TRUNCATE)") == 0
    }

    deinit { sqlite3_close(db) }

    @discardableResult
    func exec(_ sql: String) -> Bool { told(sqlite3_exec(db, sql, nil, nil, nil)) == SQLITE_OK }

    private func told(_ code: Int32) -> Int32 {
        if code == SQLITE_CORRUPT || code == SQLITE_NOTADB { broken = true }
        return code
    }

    func query<T>(_ sql: String, bind: [Any] = [], row: (OpaquePointer) -> T) -> [T] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { return [] }
        defer { sqlite3_finalize(statement) }
        bindAll(statement, bind)
        var out: [T] = []
        while told(sqlite3_step(statement)) == SQLITE_ROW { out.append(row(statement)) }
        return out
    }

    /*
     * Every row, or nil when the statement didn't prepare, stopped before its end, or `row` refused one: never the rows read
     * before an error, taken for all of them.
     */
    func checkedQuery<T>(_ sql: String, bind: [Any] = [], row: (OpaquePointer) -> T?) -> [T]? {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { return nil }
        defer { sqlite3_finalize(statement) }
        bindAll(statement, bind)
        var out: [T] = []
        while true {
            switch told(sqlite3_step(statement)) {
            case SQLITE_ROW:
                guard let value = row(statement) else { return nil }
                out.append(value)
            case SQLITE_DONE: return out
            default: return nil
            }
        }
    }

    @discardableResult
    func run(_ sql: String, bind: [Any] = []) -> Bool {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { return false }
        defer { sqlite3_finalize(statement) }
        bindAll(statement, bind)
        return told(sqlite3_step(statement)) == SQLITE_DONE
    }

    func bindAll(_ statement: OpaquePointer, _ values: [Any]) {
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

    func blob(_ statement: OpaquePointer, _ column: Int32) -> Data {
        guard let bytes = sqlite3_column_blob(statement, column) else { return Data() }
        return Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, column)))
    }

    func text(_ statement: OpaquePointer, _ column: Int32) -> String {
        guard let bytes = sqlite3_column_text(statement, column) else { return "" }
        return String(cString: bytes)
    }
}
