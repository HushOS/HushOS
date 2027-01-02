import Foundation
import UniformTypeIdentifiers

/*
 * One readable copy of a file: a folder nobody else writes to, `<version's folder>/<its own>/<name>` (`opened/…`, `links/…`), what
 * makes it, and whoever has it. The key is the version and the name: another of either is another copy. "Given" is said of the copy,
 * so of whoever joins it later too, until the app locks or starts again: when the app that was given it is done isn't said.
 *
 * Everything here is read and moved under the copies' lock (`TemporaryCopies.forgetLock`), where every byte of it is written and its
 * folder deleted too: joining one and its last end are never at once, and nothing is written into one that is over.
 */
public final class ReadableCopy: @unchecked Sendable {
    private let version: URL
    private let folder: URL
    public let file: URL
    /* As it was first asked for: the session and the family it is made under. */
    private let begun: FamilyCopyGate

    /* Who has it, by number; true: another app is being given it just now. */
    private var uses: [Int: Bool] = [:]
    private var waiting: [Int: CheckedContinuation<Void, Error>] = [:]
    private var making: Task<Void, Never>?
    private var isWhole = false
    /* The last try ended by itself, not because nobody wanted it any more. */
    private var broke = false
    private var given = false
    /* Nobody joins it any more. Still among `all` only while it is being handed over, whose end takes it. */
    private var over = false

    private init(_ version: URL, _ name: String, _ gate: FamilyCopyGate) {
        folder = version.appendingPathComponent(UUID().uuidString, isDirectory: true)
        (self.version, file, begun) = (version, folder.appendingPathComponent(name), gate)
    }

    /* Every write of it goes through this one, which refuses once it is over. */
    public var gate: FamilyCopyGate {
        var gate = begun
        gate.copy = self
        return gate
    }

    /* For a caller holding the lock: whoever writes. */
    func checkLocked() throws { if over { throw CancellationError() } }

    /* There, but its folder went with its family's or share's; or not there yet, and the session or the family it is made under ended. */
    private var lost: Bool { isWhole ? !FileManager.default.fileExists(atPath: file.path) : (try? begun.checkLocked(out: false)) == nil }

    // MARK: All of them

    nonisolated(unsafe) private static var all: [ReadableCopy] = []
    nonisolated(unsafe) private static var last = 0
    /* The last download that broke off by itself: the next try of that copy goes on from there. */
    nonisolated(unsafe) private static var unfinished: CopyUse?
    private static func locked<T>(_ body: () throws -> T) rethrows -> T { try TemporaryCopies.forgetLock.withLock(body) }

    /* What was told to stop, once the lock is let go of: a task that is cancelled runs code of its own then and there. */
    private struct Stopped {
        var tasks: [Task<Void, Never>] = [], waiting: [CheckedContinuation<Void, Error>] = []
        func stop() {
            tasks.forEach { $0.cancel() }
            waiting.forEach { $0.resume(throwing: CancellationError()) }
        }
    }

    fileprivate static func use(_ version: URL, _ name: String, _ gate: FamilyCopyGate) -> CopyUse {
        var stopped = Stopped()
        let use = locked {
            for copy in all where copy.lost { copy.end(&stopped) }
            let copy = all.first { !$0.over && $0.version.path == version.path && $0.file.lastPathComponent == name } ?? ReadableCopy(version, name, gate)
            if copy.uses.isEmpty, !all.contains(where: { $0 === copy }) { all.append(copy) }
            return copy.another(handed: false)
        }
        stopped.stop()
        return use
    }

    private func another(handed: Bool) -> CopyUse {
        Self.last += 1
        uses[Self.last] = handed
        return CopyUse(file, self, Self.last)
    }

    /* Out of the list before its folder goes; one being handed over stays until the end of that. */
    private func end(_ stopped: inout Stopped) {
        over = true
        uses = uses.filter(\.value)
        if let making { stopped.tasks.append(making) }
        stopped.waiting += waiting.values
        (making, waiting) = (nil, [:])
        if uses.isEmpty { go() }
    }

    private func go() {
        Self.all.removeAll { $0 === self }
        try? FileManager.default.removeItem(at: folder)
        // The version's and the item's folders with the last copy in them. Whatever is about to be written makes its own again, under this lock.
        if rmdir(version.path) == 0 { rmdir(version.deletingLastPathComponent().path) }
    }

    /*
     * The app locks, for a caller holding the lock: nobody has a copy under `folder` any more, nor joins one from before this. What is being
     * handed to another app just now goes at the end of that; everything else there goes now. Run what comes back once the lock is let go of.
     */
    static func drop(_ folder: URL) -> () -> Void {
        var stopped = Stopped()
        for copy in all where copy.folder.path.hasPrefix(folder.path + "/") { copy.end(&stopped) }
        let staying = all.map(\.folder.path)
        func drop(_ at: URL) {
            if staying.contains(at.path) { return }
            guard staying.contains(where: { $0.hasPrefix(at.path + "/") }) else { try? FileManager.default.removeItem(at: at); return }
            for name in (try? FileManager.default.contentsOfDirectory(atPath: at.path)) ?? [] { drop(at.appendingPathComponent(name)) }
        }
        drop(folder)
        return stopped.stop
    }

    fileprivate static func brokeOff(_ use: CopyUse?) {
        // Handed out of the lock: a use that ends takes it.
        let before = locked { () -> CopyUse? in
            let before = unfinished
            unfinished = use.flatMap { use in use.copy.flatMap { $0.has(use) && $0.broke ? $0.another(handed: false) : nil } }
            return before
        }
        withExtendedLifetime(before) {}
    }

    // MARK: One use

    private func has(_ use: CopyUse) -> Bool { !over && uses[use.id] != nil && !lost }

    fileprivate func stands(_ use: CopyUse) -> Bool { Self.locked { has(use) } }

    fileprivate func another(of use: CopyUse, handed: Bool) -> CopyUse? { Self.locked { has(use) ? another(handed: handed) : nil } }

    /* Said after a lock that spared it, it changes nothing: the copy goes with its end. */
    fileprivate func give(_ use: CopyUse) { Self.locked { if has(use) { given = true } } }

    /* The last one that has it is done: it goes, with whatever of it came down, unless another app was given it. */
    fileprivate func ended(_ id: Int) {
        var stopped = Stopped()
        Self.locked {
            guard uses.removeValue(forKey: id) != nil, uses.isEmpty, over || !given else { return }
            end(&stopped)
        }
        stopped.stop()
    }

    /* `make` runs once for all who wait, and again only after it failed: a download goes on from what it left in the folder. */
    fileprivate func whole(_ use: CopyUse, _ make: @escaping @Sendable (ReadableCopy) async throws -> Void) async throws {
        let id = Self.locked { () -> Int in
            Self.last += 1
            return Self.last
        }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (waits: CheckedContinuation<Void, Error>) in
                var before: CopyUse?
                let now = Self.locked { () -> Result<Void, Error>? in
                    guard !over, uses[use.id] != nil, !Task.isCancelled else { return .failure(CancellationError()) }
                    if isWhole { return lost ? .failure(CancellationError()) : .success(()) }
                    do { try begun.checkLocked(out: false) } catch { return .failure(error) }
                    // This one has it now: the last try's use would keep the download going once this is cancelled.
                    if Self.unfinished?.copy === self { (before, Self.unfinished) = (Self.unfinished, nil) }
                    waiting[id] = waits
                    if making == nil {
                        broke = false
                        making = Task { [self] in
                            do { try await make(self); made(.success(())) } catch { made(.failure(error)) }
                        }
                    }
                    return nil
                }
                if let now { waits.resume(with: now) }
                withExtendedLifetime(before) {}
            }
        } onCancel: {
            Self.locked { waiting.removeValue(forKey: id) }?.resume(throwing: CancellationError())
        }
    }

    private func made(_ result: Result<Void, Error>) {
        let all = Self.locked { () -> [CheckedContinuation<Void, Error>] in
            // Over: whoever waited was told so.
            guard !over else { return [] }
            defer { (making, waiting) = (nil, [:]) }
            switch result {
            case .success: isWhole = true
            case .failure: broke = true
            }
            return Array(waiting.values)
        }
        for waits in all { waits.resume(with: result) }
    }
}

/*
 * One user of a readable copy: a fetch, a page, the share sheet. Taken before the copy is looked for, and ended as whoever took it lets go
 * of it (a page as it closes, `letGo`), so a screen that goes without a word leaves nothing behind. Nobody hands theirs on: the next one takes its own first
 * (`another`), then the last one ends. The app lock ends them all but those of a copy being handed over. Of a file that is no copy
 * (a kept one read where it is) nothing ends.
 */
public final class CopyUse: Sendable {
    public let file: URL
    fileprivate let copy: ReadableCopy?
    fileprivate let id: Int

    fileprivate init(_ file: URL, _ copy: ReadableCopy?, _ id: Int) { (self.file, self.copy, self.id) = (file, copy, id) }

    /* A kept file still readable, read where it is kept: nobody's to delete. */
    init(kept file: URL) { (self.file, copy, id) = (file, nil, 0) }

    /* False once the app lock ended it, or its file went with its family's or share's. */
    public var stands: Bool { copy?.stands(self) ?? true }

    /* Waits until all of it is there, by `make` unless somebody's already runs or ran. Cancelled, only this one stops waiting. */
    public func whole(_ make: @escaping @Sendable (ReadableCopy) async throws -> Void) async throws { try await copy?.whole(self, make) }

    /* Nil where this one doesn't stand. */
    public func another() -> CopyUse? { copy == nil ? self : copy?.another(of: self, handed: false) }

    /* For another app being given it, from the moment the system is asked and never before: the app lock leaves it to the end of that. */
    public func handed() -> CopyUse? { copy == nil ? self : copy?.another(of: self, handed: true) }

    /* What it was handed to may read it after it said it was done: it stays until the app locks or starts again, whoever has it meanwhile. */
    public func given() { copy?.give(self) }

    /*
     * Whether what was picked in the share sheet may read `file` after the sheet said it was over. Only what was measured
     * is taken at its word (AGENTS.md); nothing was picked where the sheet was only closed.
     */
    public static func readsLater(_ file: URL, _ activity: String?, completed: Bool) -> Bool {
        switch activity {
        case nil, "com.apple.UIKit.activity.CopyToPasteboard", "com.apple.DocumentManagerUICore.SaveToFiles": false
        // Measured with pictures, not with videos.
        case "com.apple.UIKit.activity.SaveToCameraRoll": UTType(filenameExtension: file.pathExtension)?.conforms(to: .image) != true
        // Closed without printing.
        case "com.apple.UIKit.activity.Print": completed
        default: true
        }
    }

    /* A page that closed says so itself: SwiftUI keeps values of a page that is gone, and what they hold with them, as long as it likes. */
    public func letGo() { copy?.ended(id) }

    deinit { letGo() }
}

/*
 * The copy a page shows, held outside the page: whoever takes the page away ends it (`end`). One that still comes down then is refused
 * and goes.
 */
@MainActor
public final class PageCopy {
    private var use: CopyUse?
    private var over = false
    nonisolated public init() {}

    /* In place of the one before. False once the page was taken away. */
    public func show(_ copy: CopyUse) -> Bool {
        closed()
        guard !over else {
            copy.letGo()
            return false
        }
        use = copy
        return true
    }

    /* The file was closed; the page stays. */
    public func closed() {
        use?.letGo()
        use = nil
    }

    public func end() {
        over = true
        closed()
    }
}

/* One `PageCopy` for each page that lies on the one before: a link's, and a folder's in it. */
@MainActor
public final class PageCopies {
    private var pages: [PageCopy] = []
    private var over = false
    nonisolated public init() {}

    /* Of the page `level` folders in. Another one once that page was taken away, for the next at its place. */
    public func page(_ level: Int) -> PageCopy {
        while pages.count <= level {
            pages.append(PageCopy())
            if over { pages.last?.end() }
        }
        return pages[level]
    }

    /* The pages from `level` on were taken away; with the first, all of them for good. */
    public func end(from level: Int) {
        while pages.count > level { pages.removeLast().end() }
        if level == 0 { over = true }
    }
}

extension TemporaryCopies {
    /*
     * A use of the copy of this version under this name (`openedFolder`, `linkFolder`), taken before it is looked for: of the one there is, also while
     * it still comes down, broke off or was given to another app, or else of a new one, made under `gate`.
     */
    public static func use(_ version: URL, _ name: String, gate: FamilyCopyGate) -> CopyUse { ReadableCopy.use(version, Offline.leaf(name), gate) }

    /*
     * What `use` waited for broke off by itself: kept until that copy is tried again. Nil: another file came down, or the page it failed in
     * closed, and nothing is.
     */
    public static func brokeOff(_ use: CopyUse?) { ReadableCopy.brokeOff(use) }

    /* Where a file opened through a link goes, by its version: a replaced one is fetched anew. */
    public static func linkFolder(itemId: String, version: String, in temporary: URL = AppGroup.temporary) -> URL {
        temporary.appendingPathComponent("links", isDirectory: true).appendingPathComponent(itemId, isDirectory: true).appendingPathComponent(version, isDirectory: true)
    }
}

/*
 * The files tapped in a list, to be opened or handed on. The last tap decides: an answer that comes after a newer one shows nothing,
 * so it never takes the place of what that one opened, and its copy goes.
 */
@MainActor
public final class TappedCopies {
    private var count = 0
    private var last = 0
    private var coming: [NodeRef: Int] = [:]
    /* The copy the page that was just opened shows, until it takes its own. */
    private var waiting: (item: NodeRef, copy: CopyUse, tap: Int)?
    public init() {}

    public func tap(_ item: NodeRef) -> Int {
        count += 1
        (last, coming[item]) = (count, count)
        return count
    }

    /* Tapped again while it comes: that answer is the last one's again. */
    public func again(_ item: NodeRef) { if let tap = coming[item] { last = tap } }

    /* Its answer came, or won't. */
    public func ended(_ item: NodeRef, _ tap: Int) { if coming[item] == tap { coming[item] = nil } }

    public func isLast(_ tap: Int) -> Bool { tap == last }

    /* A page for it is about to be shown, whose own use is taken as it appears. False where another was tapped since. */
    public func opens(_ item: NodeRef, _ copy: CopyUse?, _ tap: Int) -> Bool {
        guard isLast(tap) else { return false }
        waiting = copy.map { (item, $0, tap) }
        return true
    }

    public func take(_ item: NodeRef) -> CopyUse? {
        guard let waiting, waiting.item == item else { return nil }
        self.waiting = nil
        return waiting.copy.another()
    }

    /* The page it was for never appeared. */
    public func letGo(_ tap: Int) { if waiting?.tap == tap { waiting = nil } }
}
