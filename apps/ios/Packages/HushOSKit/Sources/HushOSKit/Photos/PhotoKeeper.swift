import Foundation
import HushOSCore

/*
 * Keeps one space's photos in step with the tree, for Photos to draw from (docs/photos-design.md 4.2): the index this phone
 * kept, at once, and then the tree's word as it opens and changes. What a photo is, where it stands and what is drawn are the
 * core's (`PhotoIndex`); this says when. The web's twin is packages/drive/src/photos.ts.
 *
 * The index is only ever a copy: nothing is done with a photo on its word. Asked of the vault a few hundred rows at a time, so
 * its other callers get their turn, and the values are opened the newest first.
 */
public actor PhotoKeeper {
    struct Pace: Sendable {
        /* Rows handed over, and values opened, in one go: what else the vault is asked for waits this long at most. */
        var rows = 500
        var values: UInt32 = 100
        /* The screens hear of it, and news is taken in, no oftener than this. */
        var tell: Duration = .milliseconds(250)
        /* Kept no oftener than this, but for the end of a long reading: 4 MB at 50,000 photos. Later each time the disk refuses. */
        var keep: Duration = .seconds(10)
        /* Before the kept index is tried again where it couldn't be read just now. */
        var again: Duration = .seconds(1)
        /* Which folders the account's devices back up to is asked again after this. */
        var backup: Duration = .seconds(300)
        /* Between two handfuls of the tree: a test's own. */
        var between: (@Sendable () async -> Void)?
    }

    /* What Photos draws from; nil until the kept one was read, and between two lives of a drive. */
    public var index: PhotoIndex? { book?.index }
    private(set) var book: PhotoBook?
    /* The drive it is of, which the server may say is another one than the copy kept here. */
    private var space: String
    private weak var vault: Vault?
    private let pace: Pace
    private let told: @Sendable (PhotoProgress?) -> Void
    private nonisolated let news = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
    private var run: Task<Void, Never>?
    private let clock = ContinuousClock()

    /* A whole tree was handed over: the backup folders are asked for after it, never ahead of the photos. */
    private var walked = false
    private var kept: (revision: UInt64, at: ContinuousClock.Instant)?
    private var refused = 0
    private var failed = 0
    private var toldAt: ContinuousClock.Instant?
    private var askedBackup: ContinuousClock.Instant?
    /* The whole tree is looked through again after this: what was asked wasn't answered to its end. */
    private var again: Task<Void, Never>?
    private var broken = 0
    /* Asked for, and nothing could be said of these just now: passed over until there is news of them. */
    private var waiting: Set<String> = []
    /* Those are all the index still asks for. */
    private var stuck = false

    init(space: String, vault: Vault, pace: Pace = Pace(), told: @escaping @Sendable (PhotoProgress?) -> Void) {
        (self.space, self.vault, self.pace, self.told) = (space, vault, pace, told)
    }

    func start() {
        guard run == nil else { return }
        hear()
        // Holds the keeper only while it works: one the vault let go of ends here.
        run = Task(priority: .utility) { [weak self, stream = news.stream] in
            for await _ in stream {
                guard let rest = await self?.work() else { return }
                try? await Task.sleep(for: rest)
            }
        }
    }

    deinit { news.continuation.finish() }

    /* The vault's: something changed that may be a photo. */
    nonisolated func hear() { news.continuation.yield() }

    /* For good: the vault begins another. What is drawn from the index stays until the screen lets go of it. */
    public func stop() {
        run?.cancel()
        again?.cancel()
        news.continuation.finish()
        book = nil
    }

    /* How long until it may hear of something again; nil once it is over. */
    private func work() async -> Duration? {
        do {
            try await catchUp()
            failed = 0
            return pace.tell
        } catch is CancellationError {
            return nil
        } catch is SessionOver {
            return nil
        } catch DriveAPIError.notAuthenticated {
            // Heard of again once the session stands and the tree with it.
            return pace.tell
        } catch {
            // The disk or the keychain didn't answer: what is drawn stays, and it is tried again, later each time.
            failed += 1
            hear()
            return pace.again * (1 << min(failed - 1, 5))
        }
    }

    /* Hears itself again after `rest`. */
    private func later(_ rest: Duration) {
        Task { [weak self] in
            try? await Task.sleep(for: rest)
            self?.hear()
        }
    }

    private func catchUp() async throws {
        guard let vault else { throw CancellationError() }
        let book = try await opened(vault)
        // The tree isn't whole and open: it is heard of once it is.
        while let news = await vault.takePhotoNews(self, life: book.life) {
            try Task.checkCancellation()
            stuck = false
            if news.all { waiting = [] } else { waiting.subtract(news.ids) }
            // A row on its way back in is heard of when it is there; a walk would drop its photo.
            let taken = if news.all { await walk(book, vault) } else { await handOver(Array(news.ids), to: book, vault) != nil }
            if !taken { walkAgain() }
            let more = await read(book, vault)
            tell(book.index, ifDue: more)
            try await keep(book, vault, ended: !more)
            if !more { break }
        }
        if walked, askedBackup.map({ clock.now - $0 >= pace.backup }) ?? true {
            askedBackup = clock.now
            // Another folder than was known: the vault says so as news of the whole tree.
            await vault.lookAtBackupFolders(book)
        }
    }

    private func opened(_ vault: Vault) async throws -> PhotoBook {
        if let book, await vault.photoLife == book.life { return book }
        if book != nil { told(nil) }
        (book, walked, kept, askedBackup, waiting, stuck) = (nil, false, nil, nil, [], false)
        let begun = try await vault.openPhotoIndex(space)
        // Stopped meanwhile.
        try Task.checkCancellation()
        (book, space) = (begun, begun.space)
        let progress = begun.index.progress()
        // As it was kept: nothing to keep until something changes.
        kept = (progress.revision, clock.now - pace.keep)
        toldAt = clock.now
        told(progress)
        return begun
    }

    /* In a while, and later each time. */
    private func walkAgain() {
        again?.cancel()
        let rest = pace.again * (1 << min(broken, 8))
        broken += 1
        again = Task { [weak vault] in
            guard (try? await Task.sleep(for: rest)) != nil else { return }
            await vault?.photosAgain()
        }
    }

    /* The whole tree. It ends only if it could name all there is: what it didn't stays, and it is walked again. */
    private func walk(_ book: PhotoBook, _ vault: Vault) async -> Bool {
        guard let ids = await vault.photoFiles(life: book.life) else { return false }
        book.index.walkBegins()
        guard await handOver(ids, to: book, vault) == true, await vault.photosStand(book.life) else { return false }
        book.index.walkEnds()
        walked = true
        again?.cancel()
        broken = 0
        return true
    }

    /* Whether each could be told of; nil once the tree stopped answering. */
    private func handOver(_ ids: [String], to book: PhotoBook, _ vault: Vault) async -> Bool? {
        var all = true
        for start in stride(from: 0, to: ids.count, by: pace.rows) {
            guard !Task.isCancelled, let (rows, gone, away) = await vault.photoRows(Array(ids[start ..< min(start + pace.rows, ids.count)]), life: book.life) else { return nil }
            if away { all = false }
            each(rows) { try book.index.rows(rows: $0) }
            each(gone) { try book.index.gone(ids: $0) }
            tell(book.index, ifDue: true)
            if let between = pace.between { await between() }
        }
        return all
    }

    /* The next few values; whether there are more. */
    private func read(_ book: PhotoBook, _ vault: Vault) async -> Bool {
        let due = book.index.due(limit: pace.values + UInt32(waiting.count)).filter { !waiting.contains($0.id) }.prefix(Int(pace.values))
        guard !due.isEmpty else {
            stuck = !waiting.isEmpty
            return false
        }
        guard let (values, gone, left) = await vault.photoValues(Array(due), life: book.life) else { return false }
        each(values) { try book.index.opened(values: $0) }
        each(gone) { try book.index.gone(ids: $0) }
        // Rows on their way back in (a key change): heard of when they are.
        waiting.formUnion(left)
        return true
    }

    /* All of them, or one by one where the core refuses one (an id that is none): the rest never go without for it. */
    private func each<T>(_ all: [T], _ take: ([T]) throws -> Void) {
        guard !all.isEmpty, (try? take(all)) == nil else { return }
        for one in all { try? take([one]) }
    }

    private func tell(_ index: PhotoIndex, ifDue: Bool) {
        if ifDue, let toldAt, clock.now - toldAt < pace.tell { return }
        toldAt = clock.now
        var progress = index.progress()
        // Nobody waits for what can't be read just now.
        if stuck { progress.toRead = 0 }
        told(progress)
    }

    private func keep(_ book: PhotoBook, _ vault: Vault, ended: Bool) async throws {
        let rest = pace.keep * (1 << min(refused, 4))
        // Its time first: the revision is told by going through all of them, and this is asked after every handful.
        let left = kept.map { rest - (clock.now - $0.at) } ?? .zero
        if left > .zero, !ended { return }
        guard book.index.progress().revision != kept?.revision else { return }
        if left > .zero { return later(left) }
        let sealed = try book.index.seal()
        let took = await vault.keepPhotoIndex(book, sealed.bytes)
        kept = (took ? sealed.revision : kept?.revision ?? 0, clock.now)
        refused = took ? 0 : refused + 1
        if !took { later(pace.keep * (1 << min(refused, 4))) }
    }

    /* The app goes out of sight, and may be stopped there: what changed since is kept now. */
    public func keepNow() async {
        guard let book, let vault, let sealed = try? book.index.seal(), sealed.revision != kept?.revision, await vault.keepPhotoIndex(book, sealed.bytes) else { return }
        kept = (sealed.revision, clock.now)
    }
}

extension PhotoProgress {
    /* All of the drive was looked at, and every value that can be read was: what isn't drawn now isn't there. */
    public var isWhole: Bool { settled && toRead == 0 }
}
