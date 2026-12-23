import Foundation
import HushOSCore
import os

private let keptLog = Logger(subsystem: "com.hushos.app", category: "offline")

/*
 * What an earlier HushOS kept readable, in `offline/`, until each file is sealed on this phone (docs/phone-lock-design.md,
 * section 3; Android's KeptReadable, the same). Only the list says that one is there: an entry not marked sealed. So nothing is
 * looked for on the disk, and what no entry names (a removal the disk refused, a version since replaced, files whose list was
 * lost, somebody else's) is never shown, and goes with the folder once no entry's file is left in it (`dropReadableFolder`).
 * All of it can be fetched again: only keeps ever wrote there.
 */
extension Offline {
    /* An item's folder, its versions in it: the family's own for a family's, its drive's own (`byDrive`), or for the earliest the one by its id alone. */
    static func folder(for entry: Entry) -> URL {
        if let groupId = entry.groupId {
            return familyFolder(groupId).appendingPathComponent(component(entry.workspaceId ?? "").lowercased(), isDirectory: true).appendingPathComponent(component(entry.id), isDirectory: true)
        }
        let place = entry.byDrive == true ? root().appendingPathComponent("drives/\(component(entry.workspaceId ?? "").lowercased())", isDirectory: true) : root()
        return place.appendingPathComponent(component(entry.id), isDirectory: true)
    }

    private static func version(of entry: Entry) -> URL { folder(for: entry).appendingPathComponent(component(entry.versionId), isDirectory: true) }

    /* Where its file was put. */
    static func file(for entry: Entry) -> URL { version(of: entry).appendingPathComponent(leaf(entry.name)) }

    /* What is there, under the name it has or another it had; nil for nothing. Throws where that can't be told. */
    private static func content(of entry: Entry) throws -> URL? {
        let version = version(of: entry), names = try KeptStore.names(in: version)
        func file(_ name: String) -> URL { version.appendingPathComponent(name) }
        if let name = names.first(where: { $0 == leaf(entry.name) }) ?? names.sorted().first(where: { !$0.hasSuffix(KeptStore.part) }) { return file(name) }
        // An earlier version called what came down of a file by its name and `.part`. A file of such a name is told from that by its length.
        return try names.sorted().map(file).first { part in
            guard let size = entry.size else { throw KeptDoubt.unreadable }
            return try KeptFileSource(part).size() == size
        }
    }

    /* The list's own entry of this very version, a family's being removed too: whoever has held one for a while is answered by what the list says now. */
    static func current(_ entry: Entry) -> Entry? {
        KeptLists.listed()?.of(entry.id).first { $0.keptID.isSame(entry.keptID) && $0.versionId.lowercased() == entry.versionId.lowercased() }
    }

    /* A file that is still readable: the one way to it, for an entry that is on the list and nobody else. */
    static func readable(_ entry: Entry) -> URL? {
        guard let entry = current(entry), entry.sealed != true else { return nil }
        return try? content(of: entry)
    }

    /*
     * Two files of the earliest layout in one place, a share's and an own one of one id and version (a server picks ids): the bytes
     * there may be either's, so they are neither's. Each is looked for in its own drive's folder instead, isn't there, and comes down again.
     */
    static func apart(_ entries: [Entry]) -> [Entry] {
        let shared = Dictionary(grouping: entries.filter { $0.sealed != true }) { version(of: $0).path.lowercased() }.filter { $0.value.count > 1 }
        return shared.isEmpty ? entries : entries.map { entry in
            guard shared[version(of: entry).path.lowercased()] != nil else { return entry }
            var entry = entry
            entry.byDrive = true
            return entry
        }
    }

    /* This version's, where it is kept. `family`: the family whose folder the item is in; only what was kept as that family's answers. */
    public static func localCopy(of item: Opened, family groupId: String? = nil) -> URL? {
        guard let version = item.node.currentVersion?.id, let entry = entry(KeptID(item, family: groupId)), entry.versionId.lowercased() == version.lowercased() else { return nil }
        return readable(entry)
    }

    /* Off the disk, once the list has let go of it. False when it is known not to be gone. */
    @discardableResult
    static func dropReadable(_ entry: Entry) -> Bool {
        guard entry.sealed != true else { return true }
        let version = version(of: entry), place = version.path.lowercased()
        // Another name since, and still on the list: that one's file.
        guard let listed = KeptLists.listed(), !listed.of(entry.id).contains(where: { $0.sealed != true && self.version(of: $0).path.lowercased() == place }) else { return false }
        defer { rmdir(version.deletingLastPathComponent().path) }
        return KeptOwed.delete(version)
    }

    /* Left free on the phone when a file is sealed beside itself: with less it stays as it is, and the next start tries again. */
    static let spareRoom: Int64 = 200 << 20

    /*
     * Each file sealed here, one at a time: written, read back from the disk and compared (`KeptStore.seal`), then named sealed in
     * the list, then the readable one deleted. The list is written for many small ones at once, for a large one at once. Stopped
     * anywhere, the next start goes on from what the list says. `store` does nothing once its session has ended, and nothing is
     * fetched. Returns the ids of those that can't be read, to be fetched again.
     */
    static func sealReadable(_ store: KeptStore, _ key: KeptFileKey) throws -> Set<String> {
        var sealed: [Entry] = [], size: UInt64 = 0
        func finish() throws {
            if sealed.isEmpty { return }
            try store.mark(sealed, key)
            for entry in sealed {
                let stands = try store.within {
                    try store.step("delete the readable file")
                    _ = changing { dropReadable(entry) }
                }
                if !stands { throw CancellationError() }
            }
            (sealed, size) = ([], 0)
        }
        for entry in KeptLists.listed()?.readable ?? [] {
            try Task.checkCancellation()
            guard !isGoing(entry.keptID), let place = KeptPlace(entry), let file = readable(entry) else { continue }
            do {
                let source = ReadableSource(try ReadableSource.opened(file), within: store.within)
                guard try KeptLists.whileComing(place, { try store.seal(entry, source, key, RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)) }) else { continue }
                sealed.append(entry)
                size += source.size()
            } catch is ReadableSource.Unread {
                KeptLists.unread(place)
            } catch let error where error is KeptDoubt || error is CoreError || error is FetchError {
                // Its type alone: the text can carry a name.
                keptLog.warning("a kept file couldn't be sealed: \(String(describing: type(of: error)), privacy: .public)")
            }
            if sealed.count >= 100 || size >= 64 << 20 { try finish() }
        }
        try finish()
        _ = try store.within { try dropReadableFolder(store.step) }
        return Set((KeptLists.listed()?.readable ?? []).filter { KeptPlace($0).map(KeptLists.isUnread) == true }.map(\.id))
    }

    /*
     * The old folder, whole, whoever's what is left in it is. Only once it is certain that no file of this account's is: none of
     * the lists in clear is here, the sealed one opens and has no entry whose file is still there, and nothing of the last
     * account's is owed (KeptOwed). A folder that can't be looked into is no empty one.
     */
    static func dropReadableFolder(_ step: (String) throws -> Void = { _ in }) throws {
        guard !KeptOwed.isGone(root()) else { return }
        _ = try changing { () throws -> Void in
            guard case .sealed(let kept) = KeptLists.of(), clearFiles.allSatisfy(KeptOwed.isGone),
                  (try? kept.listed.readable.allSatisfy({ try content(of: $0) == nil })) == true else { return }
            try step("delete the old folder")
            _ = KeptOwed.delete(root())
        }
    }
}

/* A readable file as it is sealed from and compared with: from the disk, not from memory, and only while the session it is read for stands. */
final class ReadableSource: LocalSource, @unchecked Sendable {
    /* The disk doesn't give it back whole. */
    struct Unread: Error {}

    private let file: KeptFileSource
    private let within: (() throws -> Void) throws -> Bool

    init(_ file: KeptFileSource, within: @escaping (() throws -> Void) throws -> Bool) { (self.file, self.within) = (file, within) }

    static func opened(_ url: URL) throws -> KeptFileSource { do { return try KeptFileSource(url) } catch { throw Unread() } }

    func size() -> UInt64 { file.size() }

    func readAt(offset: UInt64, length: UInt64) throws -> Data {
        guard (try? within {}) == true else { throw FetchError.Failed(reason: ArchiveWords.keptUnreadable) }
        return try file.readAt(offset: offset, length: length)
    }

    /* The same for the sealing itself, which tells the two apart. */
    func piece(at offset: UInt64, _ length: UInt64) throws -> Data {
        guard try within({}) else { throw CancellationError() }
        do { return try file.readAt(offset: offset, length: length) } catch { throw Unread() }
    }
}
