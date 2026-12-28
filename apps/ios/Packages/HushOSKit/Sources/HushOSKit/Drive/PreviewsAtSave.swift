import CryptoKit
import Foundation
import Synchronization

/*
 * The small picture of a file saved from Files. iOS ends an extension at 20 MB, and a picture is never worth the save: one at a
 * time, however many Files saves at once, only what there is room for (`PreviewPlan`), none that a save would wait for longer than
 * `wait`, its turn and its mark included, and none for a file this process was ended over before. The system asks for that save again, and it would go the same way each time.
 */
public final class PreviewsAtSave: Sendable {
    static let path = "local/previews-begun"
    public static let shared = PreviewsAtSave()

    /* A Mac has no limit. */
    #if os(iOS)
    private static var room: Int? { PreviewPlan.inFiles }
    #else
    private static var room: Int? { nil }
    #endif
    /* A mark nobody came back to: the system gave that save up, or ended the extension for something else. */
    static let old: TimeInterval = 7 * 24 * 3600

    private let folder: URL
    private let wait: Duration
    private let make: @Sendable (_ file: URL, _ name: String, _ mime: String?) async -> Data?
    private let turns = Turns(1)
    /* A picture is still being made, whether or not anybody waits for it. */
    private let busy = Atomic(false)

    init(folder: URL = Unbacked.local.appendingPathComponent("previews-begun", isDirectory: true), wait: Duration = Thumbnails.wait,
         make: @escaping @Sendable (URL, String, String?) async -> Data? = { await Thumbnails.drawn($0, name: $1, mime: $2, room: PreviewsAtSave.room) }) {
        self.folder = folder
        self.wait = wait
        self.make = make
    }

    /* `item`: what the system calls the file, the same each time it asks for this save. */
    public func make(for file: URL, name: String, mime: String?, item: String) async -> Data? {
        guard let session = SharedKeychain.sessionInUse else { return nil }
        return await make(for: file, name: name, mime: mime, item: item, writes: accountWrites(of: session))
    }

    func make(for file: URL, name: String, mime: String?, item: String, writes: @escaping DiskWrites) async -> Data? {
        // Nothing else waits for its turn behind a picture.
        guard Thumbnails.has(name: name, mime: mime) else { return nil }
        let until = ContinuousClock.now + wait
        return try? await turns.run { [self] in
            // One that wasn't waited for any longer still has its memory: no other beside it.
            guard until > .now, !busy.load(ordering: .acquiring), begin(item, writes) else { return nil }
            // The mark took what was left of the time.
            guard until > .now else {
                saved(item)
                return nil
            }
            busy.store(true, ordering: .releasing)
            let work = Task { [self] in
                let picture = await make(file, name, mime)
                // However it ends, unless the process does.
                saved(item)
                busy.store(false, ordering: .releasing)
                return picture
            }
            // A save called off waits for the end of what it began, so the next one has the room and its turn, and takes no picture.
            let picture = await withTaskCancellationHandler {
                await Task { await Thumbnails.inTime(until) { await work.value } late: { work.cancel() } }.value
            } onCancel: {
                work.cancel()
            }
            return Task.isCancelled ? nil : picture
        }
    }

    /* Its file is saved: another save of it may have a picture again. */
    public func saved(_ item: String) { try? FileManager.default.removeItem(at: mark(item)) }

    /* An empty file, called by a digest of the item's own id: nothing of the file is in it. */
    func mark(_ item: String) -> URL {
        folder.appendingPathComponent(SHA256.hash(data: Data(item.utf8)).map { String(format: "%02x", $0) }.joined())
    }

    /* False when the process ended over this one before, and when that can't be written down: then it could happen again and again. */
    private func begin(_ item: String, _ writes: DiskWrites) -> Bool {
        let files = FileManager.default, mark = mark(item)
        for left in (try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
            guard let made = try? left.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, made < Date(timeIntervalSinceNow: -Self.old) else { continue }
            try? files.removeItem(at: left)
        }
        guard !files.fileExists(atPath: mark.path) else { return false }
        let stands = writes { Unbacked.folder(folder); try? Data().write(to: mark, options: .withoutOverwriting) }
        if !stands { try? files.removeItem(at: mark) }
        return files.fileExists(atPath: mark.path)
    }
}
