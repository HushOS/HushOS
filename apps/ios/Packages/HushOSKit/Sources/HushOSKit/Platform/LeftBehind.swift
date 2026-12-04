#if os(macOS)
import Foundation
import os

/*
 * Where the system put files that were in one of Finder's folders and never in HushOS, as the folder went: a place nobody
 * looks in, so the app shows them. Kept on disk, as it is as often the Finder extension that finds a family left: a file for
 * each, so neither process writes over the other's, and one that can't be read takes no other with it. Gone once the app has
 * it, and no sign-out takes it before: what it leads to is the person's, and may be the only copy.
 */
public final class LeftBehind: Sendable {
    public static let shared = LeftBehind(folder: Unbacked.local.appendingPathComponent("left-behind", isDirectory: true))

    private let folder: URL
    /* What a full disk wouldn't take: the app's own is still shown. The extension's can only be logged. */
    private let unwritten = OSAllocatedUnfairLock<[String]>(initialState: [])

    init(folder: URL) { self.folder = folder }

    func keep(_ url: URL) {
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try Data(url.path.utf8).write(to: folder.appendingPathComponent(UUID().uuidString), options: .atomic)
        } catch {
            Logger(subsystem: "com.hushos.app", category: "left-behind").error("not noted: \((error as NSError).code), \(url.path, privacy: .private)")
            unwritten.withLock { $0.append(url.path) }
        }
    }

    /* Since last asked. */
    public func take() -> [URL] {
        let notes = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        let noted = notes.compactMap { note -> String? in
            guard let path = try? String(contentsOf: note, encoding: .utf8), !path.isEmpty, (try? FileManager.default.removeItem(at: note)) != nil else { return nil }
            return path
        }
        let held = unwritten.withLock { held in
            defer { held = [] }
            return held
        }
        return (noted + held).sorted().map { URL(fileURLWithPath: $0, isDirectory: true) }
    }
}
#endif
