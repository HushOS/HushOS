import Foundation

/*
 * What an account that left had kept here, until all of it is known to be gone (Android's KeptOwed, the same rule). The mark is on
 * the disk before the first of it is deleted and goes after the last, so a disk that won't let some of it go holds up nobody's
 * sign-in and shows nobody any of it: while the mark stands nothing kept is listed, found, opened or begun, whoever is signed in.
 * All that is there under it is therefore the last account's, and may be deleted whenever it is tried again (`Offline.dropOwed`).
 * Whatever puts something there looks at the mark under the lock it is deleted under (`Offline.changing`).
 */
struct KeptOwed: Sendable {
    /* The app group's folder, or a test's own. */
    let root: URL
    /* Tests: called when it is known that something is owed, before the first of it goes. */
    @TaskLocal static var looked: (@Sendable () -> Void)?

    /* Not among the account's files (AccountStore.accountFiles): it outlives the wipe it is for. */
    static let name = "local/kept-owed"
    /* The files, sealed and readable, and the lists in clear of earlier versions, which say what they were. */
    private static let names = ["offline", "kept"] + [Offline.entriesFile, Offline.foldersFile, Offline.failuresFile, Offline.familiesFile].map { "state/\($0)" }

    private var mark: URL { root.appendingPathComponent(Self.name) }
    private var kept: [URL] { Self.names.map { root.appendingPathComponent($0) } }

    /* One that can't be told stands. */
    var stands: Bool { !Self.isGone(mark) }

    /*
     * The account leaves. Whether nothing of what it kept can show any more: it is gone, or the mark stands for what isn't.
     * False, and nothing deleted, on a disk that won't take the mark. Not `alone` (the lock couldn't be had): another part of
     * HushOS may be finishing a copy, so the mark stays for a look that has the lock.
     */
    func leave(alone: Bool = true) -> Bool {
        if alone, kept.allSatisfy(Self.isGone), !stands { return true }
        do {
            Unbacked.folder(mark.deletingLastPathComponent())
            try Data().write(to: mark)
            try KeptStore.flush(mark)
            try KeptStore.flush(mark.deletingLastPathComponent())
        } catch { return false }
        clear(alone: alone)
        return true
    }

    /*
     * Whatever of it can go does, and the mark once nothing is left. Only where the mark is seen: one that can't be told keeps
     * everything closed (`stands`), and says nothing of whose it is.
     */
    func clear(alone: Bool = true) {
        guard Self.isThere(mark) else { return }
        Self.looked?()
        let gone = kept.map(Self.delete)
        if alone, gone.allSatisfy({ $0 }) { unlink(mark.path) }
    }

    /* A file or a folder with all that is in it, each on its own: one that won't go keeps none of the others. Whether it is known to be gone. */
    static func delete(_ url: URL) -> Bool {
        if unlink(url.path) != 0, errno != ENOENT {
            for name in (try? FileManager.default.contentsOfDirectory(atPath: url.path)) ?? [] { _ = delete(url.appendingPathComponent(name)) }
            rmdir(url.path)
        }
        return isGone(url)
    }

    private static func isThere(_ url: URL) -> Bool {
        var info = stat()
        return lstat(url.path, &info) == 0
    }

    /* Not there. A disk that doesn't answer hasn't said so. */
    static func isGone(_ url: URL) -> Bool {
        var info = stat()
        return lstat(url.path, &info) != 0 && errno == ENOENT
    }
}
