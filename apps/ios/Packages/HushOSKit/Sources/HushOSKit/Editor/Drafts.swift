import Foundation
import HushOSCore

/*
 * Drafts on the phone (docs/editing-design.md 3, "Draft"; Editing 1c; the web's lib/editor/drafts.ts): the text editor's
 * unsaved text, sealed by the core under a key derived from the account key for this account and file (drafts.rs:
 * HKDF of the root, info ["hushos/drafts/v1",user,workspace,node]; XChaCha20-Poly1305 with the base version, the
 * session's save format and the time bound in), one record per file in `local/drafts/<workspace tag>`, both names only the
 * unlocked account works out, so a family's end deletes what is kept of its folders without opening any. Out of backups
 * (Unbacked), each record written with complete file protection so a locked phone can't read it, deleted with everything else
 * of the account on sign-out, removal and another account's sign-in (AccountStore.accountFiles), and never sent anywhere.
 *
 * Bounds (the core's draft_limits): 8 MiB of text per draft, 50 drafts (the phone holds one account's data at a
 * time: another account's sign-in wipes it), 30 days. A store that fails never stops editing: the write says so.
 */
public struct DraftPlace: Hashable, Sendable {
    public let userId: String
    public let workspaceId: String
    public let nodeId: String

    public init(userId: String, workspaceId: String, nodeId: String) {
        self.userId = userId.lowercased()
        self.workspaceId = workspaceId.lowercased()
        self.nodeId = nodeId.lowercased()
    }
}

/* A draft lookup's answer: none, no answer (unread: nothing may be written over it), or the draft. */
public enum DraftLookup: Sendable {
    case absent
    case unavailable
    case found(Draft)

    public var draft: Draft? {
        if case .found(let draft) = self { return draft }
        return nil
    }

    public var isAbsent: Bool {
        if case .absent = self { return true }
        return false
    }
}

/*
 * What a draft's write is asked under: which wipe was the last, and how many folders ended since that one. A wipe or an end of its
 * folder since, and it keeps nothing. `wipe` is nil when the phone couldn't say: nothing is kept under it.
 */
public struct DraftGeneration: Equatable, Sendable {
    let wipe: String?
    let ends: UInt64
}

public struct DraftStore: Sendable {
    let folder: URL
    let now: @Sendable () -> UInt64
    /* Unbacked.protectAll leaves the drafts' complete protection as written (DraftStore.folderName). */
    static let folderName = "drafts"

    public init(folder: URL, now: @escaping @Sendable () -> UInt64 = DraftStore.clock) {
        self.folder = folder
        self.now = now
    }

    public static let clock: @Sendable () -> UInt64 = { UInt64(max(0, Date().timeIntervalSince1970 * 1000)) }

    /* The app's: `local/drafts` in the app group, made out of backups. */
    public static var shared: DraftStore {
        DraftStore(folder: Unbacked.local.appendingPathComponent("drafts", isDirectory: true))
    }

    /*
     * Where a file's drafts are, without their endings: in its workspace's folder, or straight in the store as versions before
     * 2.0.0 left them (`old`, read until the next write or for its 30 days, never written). Base64url: letters, digits, '-' and
     * '_' only, so file names as they are.
     */
    struct Spot {
        let now: URL
        let old: URL
        let tag: String

        /* The one that has `kind` kept; throws when the phone can't say whether one does. */
        func holding(_ kind: String) throws -> URL? {
            try [now, old].first { try !DraftStore.missing($0.appendingPathExtension(kind)) }
        }
    }

    /* Whether nothing is there; throws when the phone can't say, which is no proof that something is gone. */
    static func missing(_ url: URL) throws -> Bool {
        var info = stat()
        if lstat(url.path, &info) == 0 { return false }
        guard errno == ENOENT else { throw CocoaError(.fileReadUnknown) }
        return true
    }

    static let text = "json"

    func spot(_ place: DraftPlace, key: Data) throws -> Spot {
        let tag = try draftWorkspaceTag(accountKey: key, userId: place.userId, workspaceId: place.workspaceId)
        let slot = try draftSlot(accountKey: key, userId: place.userId, workspaceId: place.workspaceId, nodeId: place.nodeId)
        return Spot(now: folder.appendingPathComponent(tag, isDirectory: true).appendingPathComponent(slot), old: folder.appendingPathComponent(slot), tag: tag)
    }

    /* What is straight in the store. None when it isn't there; throws when it can't be listed, which is no answer, never "none". */
    private func top() throws -> [String] {
        do { return try FileManager.default.contentsOfDirectory(atPath: folder.path) } catch CocoaError.fileReadNoSuchFile { return [] }
    }

    /* Everything kept that can be listed, by its path in the store. Tags have no ending, files do. */
    func names() -> [String] {
        ((try? top()) ?? []).flatMap { name -> [String] in
            if name.contains(".") { return [name] }
            return ((try? FileManager.default.contentsOfDirectory(atPath: folder.appendingPathComponent(name).path)) ?? []).map { "\(name)/\($0)" }
        }
    }

    /*
     * Beside the folder, never in it and never deleted: the lock every process takes for a draft write, removal or wipe
     * (the app, and the Files sign-in sheet whose sign-in wipes the account), and the last wipe's name, kept on disk so a
     * write asked for in one process before a wipe in another keeps nothing.
     */
    var lockPath: String {
        // Its folder made first: a lock file that can't be opened would stop every write, quietly.
        try? FileManager.default.createDirectory(at: folder.deletingLastPathComponent(), withIntermediateDirectories: true)
        return folder.path + ".lock"
    }
    private var generationFile: URL { URL(fileURLWithPath: folder.path + ".generation") }
    var activity: FileLock.Activity = .system

    /* What an editor opened now writes under: a wipe (a sign-out, another account's sign-in) or an end of its folder after it is newer. */
    public var generation: DraftGeneration {
        do { return try current() } catch is Damaged { FileLock.withLock(lockPath, activity: activity) { mend() } } catch {}
        return (try? current()) ?? DraftGeneration(wipe: nil, ends: 0)
    }

    private func current() throws -> DraftGeneration {
        let wipe = try lastWipe()
        return DraftGeneration(wipe: wipe, ends: try ends(since: wipe).count)
    }

    /* What `file` holds: nil when there is none; throws when it can't be read now. */
    private func contents(_ file: URL) throws -> Data? {
        do { return try Data(contentsOf: file) } catch CocoaError.fileReadNoSuchFile { return nil }
    }

    /* The last wipe, by a name of its own (a number, as versions before 2.0.0 counted them); empty before the first. */
    private func lastWipe() throws -> String { try contents(generationFile).map { String(decoding: $0, as: UTF8.self) } ?? "" }

    /* Whether it reached the disk: without it the notes stay, or what they void would stand again. */
    private func nameWipe() -> Bool { (try? Data(UUID().uuidString.utf8).write(to: generationFile, options: .atomic)) != nil }

    /*
     * The folders a family's end took the drafts of since the wipe it names, by their tags: how many ends there were, and which was
     * each one's last. Written whole, so a count is never read against another wipe's folders, nor the other way round.
     */
    private struct Ends: Codable {
        let wipe: String
        var count: UInt64 = 0
        var folders: [String: UInt64] = [:]
    }
    private struct Damaged: Error {}
    private var endsFile: URL { URL(fileURLWithPath: folder.path + ".ends") }

    /* None noted when it is of another wipe. Throws when it can't be read now, and `Damaged` when it is read and is no note of ours. */
    private func ends(since wipe: String) throws -> Ends {
        guard let kept = try contents(endsFile) else { return Ends(wipe: wipe) }
        guard let noted = try? JSONDecoder().decode(Ends.self, from: kept), noted.count < .max,
              noted.folders.count <= noted.count, noted.folders.values.allSatisfy({ $0 > 0 && $0 <= noted.count }) else { throw Damaged() }
        return noted.wipe == wipe ? noted : Ends(wipe: wipe)
    }

    /*
     * Under the lock. A damaged note says nothing of which folders ended: as after a wipe, every editor open now keeps nothing until it
     * is opened again, and the notes begin anew.
     */
    private func mend() {
        do { _ = try current() } catch is Damaged {
            if nameWipe() { try? FileManager.default.removeItem(at: endsFile) }
        } catch {}
    }

    /* Whether a write into the folder `tag` asked under `asked` may still be kept: no wipe since, and no end of that folder. */
    func stands(_ asked: DraftGeneration, _ tag: String) -> Bool {
        guard unwiped(asked), let wipe = asked.wipe, let ends = try? ends(since: wipe) else { return false }
        return ends.folders[tag, default: 0] <= asked.ends
    }

    /* No wipe since. No, too, when the phone can't say: nothing may stay after a sign-out. */
    func unwiped(_ asked: DraftGeneration) -> Bool { asked.wipe != nil && asked.wipe == (try? lastWipe()) }

    /* An end, on the disk, under the lock. A wipe names itself without it, so the note is written again when one came between. */
    private func note(_ tag: String) -> Bool {
        for _ in 0 ..< 3 {
            mend()
            guard let wipe = try? lastWipe(), var ends = try? ends(since: wipe) else { return false }
            ends.count += 1
            ends.folders[tag] = ends.count
            meanwhile?()
            guard let noted = try? JSONEncoder().encode(ends), (try? noted.write(to: endsFile, options: .atomic)) != nil else { return false }
            if (try? lastWipe()) == wipe { return true }
        }
        return false
    }

    /*
     * The family this folder is of ended: every draft in it goes, unopened. The end is noted first, under the lock every process
     * takes: a write asked for before it keeps nothing after it, one asked for later (invited back) is kept again. `files`: the
     * folder's, as far as this phone knows them, for those an earlier version left straight in the store; asked only when it may have
     * left some, and before the lock is taken. False when anything stayed or the phone can't say, or the lock wasn't had: to be asked again.
     */
    func removeWorkspace(_ workspaceId: String, userId: String, files: () -> [String], key: Data) -> Bool {
        guard let tag = try? draftWorkspaceTag(accountKey: key, userId: userId, workspaceId: workspaceId) else { return false }
        // None is ever added, so what is asked here still holds under the lock.
        let slots = (try? earlierSlots().isEmpty) == true ? [] : Set(files().compactMap {
            try? draftSlot(accountKey: key, userId: userId, workspaceId: workspaceId, nodeId: $0)
        })
        var gone = false
        FileLock.withLock(lockPath, activity: activity) {
            guard note(tag) else { return }
            let disk = FileManager.default
            let theirs = folder.appendingPathComponent(tag, isDirectory: true)
            try? disk.removeItem(at: theirs)
            for name in (try? top()) ?? [] where slots.contains(String(name.prefix { $0 != "." })) {
                try? disk.removeItem(at: folder.appendingPathComponent(name))
            }
            gone = (try? Self.missing(theirs)) == true && (try? earlierSlots().isDisjoint(with: slots)) == true
        }
        return gone
    }

    /* The slots an earlier version left something of, straight in the store. */
    private func earlierSlots() throws -> Set<String> { Set(try top().filter { $0.contains(".") }.map { String($0.prefix { $0 != "." }) }) }

    /* The account's drafts deleted (AccountStore.wipe), under the lock, so no write asked for before lands after. */
    func wipe() {
        // First, lock or no lock: every write asked for before this is void from now. A writer checks the generation
        // again once its record is in place and takes it back if it moved, so even a wipe that never gets the lock (a
        // process holding it suspended) leaves nothing a writer published around it.
        var named = nameWipe()
        meanwhile?()
        let delete = {
            try? FileManager.default.removeItem(at: folder)
            // A full disk didn't take the name: what went made room for it.
            if !named { named = nameWipe() }
        }
        // Under the lock only, and never one an end left under this wipe's name, or a later one's, while it was waited for. One that
        // stays counts for nothing.
        let locked = {
            delete()
            if noteIsOver {
                meanwhile?()
                try? FileManager.default.removeItem(at: endsFile)
            }
        }
        if !FileLock.withLock(lockPath, activity: activity, locked) {
            delete()
            FileLock.withLock(lockPath, activity: activity, locked)
        }
    }

    /* Whether the ends noted are of an earlier wipe, or no note of ours. */
    private var noteIsOver: Bool {
        guard let wipe = try? lastWipe(), let kept = try? contents(endsFile) else { return false }
        return (try? JSONDecoder().decode(Ends.self, from: kept))?.wipe != wipe
    }

    /* Tests only: what another process does between a look at the disk and what goes by it (a write's record, an end's note, a wipe's deletion). */
    var meanwhile: (@Sendable () -> Void)?

    static func wipe(folder: URL) { DraftStore(folder: folder).wipe() }

    /*
     * Seals and keeps `draft` for `place`, then keeps the caps; false when it couldn't be kept (past the limit, a full
     * disk, a phone locked under complete protection, a wipe since `asked`). The last draft kept stays then, and nothing
     * else is evicted for a write that didn't land. `asked`: the generation at the editor's open, never a later one.
     */
    @discardableResult
    public func write(_ draft: Draft, at place: DraftPlace, key: Data, asked: DraftGeneration) -> Bool {
        var kept = false
        FileLock.withLock(lockPath, activity: activity) { kept = writeLocked(draft, at: place, key: key, asked: asked) }
        return kept
    }

    private func writeLocked(_ draft: Draft, at place: DraftPlace, key: Data, asked: DraftGeneration) -> Bool {
        guard let spot = try? spot(place, key: key), stands(asked, spot.tag),
              let record = try? draftSeal(accountKey: key, userId: place.userId, workspaceId: place.workspaceId,
                                          nodeId: place.nodeId, draft: draft) else { return false }
        meanwhile?()
        makeFolder(spot)
        let files = FileManager.default
        let file = spot.now.appendingPathExtension(Self.text)
        do {
            try Data(record.utf8).write(to: file, options: [.atomic, .completeFileProtection])
        } catch {
            return false
        }
        // A wipe came while this wrote (in this process or another, with the lock or without): what it published goes. An end needs the
        // lock held here, so its note isn't asked again: that it can't be read just now would cost this draft and the one it replaced.
        guard unwiped(asked) else {
            try? files.removeItem(at: file)
            return false
        }
        try? files.removeItem(at: spot.old.appendingPathExtension(Self.text))
        // When it was written, as the file's own date: the caps read dates, never a record (a protected one can't be
        // read while the phone is locked, and that is no reason to evict it).
        let at = Date(timeIntervalSince1970: TimeInterval(draft.frame.savedAt) / 1000)
        try? files.setAttributes([.modificationDate: at], ofItemAtPath: file.path)
        keepCaps(written: "\(spot.tag)/\(file.lastPathComponent)")
        return true
    }

    func makeFolder(_ spot: Spot) {
        Unbacked.folder(folder)
        Unbacked.folder(spot.now.deletingLastPathComponent())
    }

    /* The oldest go past the caps, a text's and a picture's alike, never `written`; and with a picture's record its object. */
    func keepCaps(written: String) {
        var records = names().filter { $0.hasSuffix(".\(Self.text)") || $0.hasSuffix(".\(Self.picture)") }
        // Stopped between a new record and the removal of the one an earlier version kept, both are there: the new one is the later, and
        // counted twice the file would push out another's.
        let newer = Set(records.compactMap { $0.contains("/") ? $0.split(separator: "/").last.map(String.init) : nil })
        for replaced in records.filter(newer.contains) { try? FileManager.default.removeItem(at: folder.appendingPathComponent(replaced)) }
        records.removeAll(where: newer.contains)
        let entries: [DraftEntry] = records.compactMap { name in
            // A date that can't be read is no verdict on the draft: it is left alone.
            guard let date = try? folder.appendingPathComponent(name).resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { return nil }
            return DraftEntry(slot: name, savedAt: UInt64(max(0, date.timeIntervalSince1970 * 1000)))
        }
        for gone in draftsToDrop(entries: entries, now: now(), keep: written) {
            try? FileManager.default.removeItem(at: folder.appendingPathComponent(gone))
        }
        dropObjects()
    }

    /*
     * The file's draft: `absent` (none, or one that doesn't open here or is too old, deleted since nothing can show it),
     * `unavailable` (the lock not had, the file there but not readable now: no answer, never "none"), or `found`.
     */
    public func read(at place: DraftPlace, key: Data) -> DraftLookup {
        var found = DraftLookup.unavailable
        FileLock.withLock(lockPath, activity: activity) { found = readLocked(at: place, key: key) }
        return found
    }

    private func readLocked(at place: DraftPlace, key: Data) -> DraftLookup {
        guard let spot = try? spot(place, key: key) else { return .unavailable }
        let holding: URL?
        do { holding = try spot.holding(Self.text) } catch { return .unavailable }
        guard let file = holding?.appendingPathExtension(Self.text) else { return .absent }
        guard let record = try? String(contentsOf: file, encoding: .utf8) else { return .unavailable }
        guard let draft = try? draftOpen(accountKey: key, userId: place.userId, workspaceId: place.workspaceId,
                                         nodeId: place.nodeId, record: record),
              now() <= draft.frame.savedAt + draftLimits().maxAgeMs else {
            try? FileManager.default.removeItem(at: file)
            return .absent
        }
        return .found(draft)
    }

    /* Whether there is one, as `holdsPicture`. */
    public func holds(at place: DraftPlace, key: Data) -> Bool {
        (try? spot(place, key: key).holding(Self.text)) != nil
    }

    public func remove(at place: DraftPlace, key: Data) {
        guard let spot = try? spot(place, key: key) else { return }
        FileLock.withLock(lockPath, activity: activity) {
            for base in [spot.now, spot.old] { try? FileManager.default.removeItem(at: base.appendingPathExtension(Self.text)) }
        }
    }

    /* How many drafts are kept (for tests and the wipe's check). */
    public var count: Int {
        names().filter { $0.hasSuffix(".\(Self.text)") }.count
    }
}

/*
 * A save or a copy on its way, as the drafts and the app lock see it. Until the answer the file may hold the text it had or the one
 * sent, so what is on screen is kept as a draft, also back at the text as opened; opened again, the file's own text drops it.
 */
public struct SaveUnderWay: Sendable {
    /* How long the app lock waits for the answer, HushOS covered and the keys held; then it goes by the draft. */
    public static let patience: Duration = .seconds(10)

    /* A text was sent over the file's, and nothing said yet whether it is there: also after a save that got no answer. */
    public private(set) var unsure = false
    private var out = false
    private var asked: ContinuousClock.Instant?

    public init() {}

    public mutating func began(over: Bool) {
        (out, asked) = (true, nil)
        if over { unsure = true }
    }

    /* What the file holds is known again. */
    public mutating func known() { unsure = false }

    /* Whether the lock waited for it: it is asked again then. */
    public mutating func settled() -> Bool {
        defer { (out, asked) = (false, nil) }
        return asked != nil
    }

    /* The lock asks: how much longer it waits, nil when it needn't. */
    public mutating func holds(now: ContinuousClock.Instant = .now) -> Duration? {
        guard out else { return nil }
        let since = asked ?? now
        asked = since
        let rest = since + Self.patience - now
        return rest > .zero ? rest : nil
    }

    /* What a write turn goes by (`DraftRules.step`), and what the lock must not close over. */
    public func atBaseline(_ text: String, _ saved: String) -> Bool { !unsure && TextEditing.same(text, saved) }
}

/*
 * The editor's rules for drafts, apart from the screen so they can be held to tests (DraftsTests) as the web's are
 * (lib/editor/drafts.ts createDraftWriter).
 */
public enum DraftRules {
    /* About two seconds after a change, and no more often while typing. */
    public static let writeDelay: Duration = .seconds(2)

    /* What a write turn does with the text as it is. */
    public enum Step: Equatable {
        /* Nothing may be written: no editable text, the offer unanswered, no version to start from. */
        case none
        /* Back at what was last opened or saved: the draft goes. */
        case remove
        case write
    }

    /*
     * Back at the baseline the turn asks for a removal; whether it happens is decided in the lane, after the writes before
     * it (DraftSession.remove): only a draft the session owns goes. `unread`: a lookup that couldn't answer, so nothing is
     * written over the draft it may have missed.
     */
    public static func step(editable: Bool, offering: Bool, unread: Bool, startedFrom: String?, atBaseline: Bool) -> Step {
        guard editable, !offering, !unread, startedFrom != nil else { return .none }
        return atBaseline ? .remove : .write
    }

    /* What reopening does with the draft (the core's draft_offer, held to the web by fixtures/drafts.json). */
    public static func offer(_ draft: Draft, openedVersionId: String?, openedText: String) -> DraftOffer {
        draftOffer(draftBaseVersionId: draft.frame.baseVersionId, draftText: draft.text, openedVersionId: openedVersionId,
                   openedText: openedText)
    }

    /* "2:14 PM" today, "Nov 19, 2:14 PM" on another day, in the person's locale. */
    public static func when(_ savedAt: UInt64, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        let at = Date(timeIntervalSince1970: TimeInterval(savedAt) / 1000)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        calendar.locale = locale
        var time = Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, calendar: calendar)
        time.timeZone = timeZone
        if calendar.isDate(at, inSameDayAs: now) { return at.formatted(time) }
        var date = Date.FormatStyle(locale: locale, calendar: calendar).month(.abbreviated).day()
        if !calendar.isDate(at, equalTo: now, toGranularity: .year) { date = date.year() }
        date.timeZone = timeZone
        return "\(at.formatted(date)), \(at.formatted(time))"
    }
}

/*
 * A write turn about two seconds after the first change, carrying every change until it runs, so typing writes at most
 * once per turn and the last change within one. `flush` runs it now (backgrounding, a park, a close).
 */
@MainActor public final class DraftTimer {
    private let delay: Duration
    private var pending: Task<Void, Never>?

    public init(delay: Duration = DraftRules.writeDelay) {
        self.delay = delay
    }

    public func changed(_ turn: @escaping @MainActor () -> Void) {
        guard pending == nil else { return }
        let delay = delay
        pending = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            self.pending = nil
            turn()
        }
    }

    public func flush(_ turn: @MainActor () -> Void) {
        cancel()
        turn()
    }

    public func cancel() {
        pending?.cancel()
        pending = nil
    }

    public var scheduled: Bool { pending != nil }
}

/*
 * Every draft write and removal in this process, one after another in the order asked (the editor's turns, a confirmed loss
 * of access's removal): a removal asked for after a write never runs before it.
 */
@MainActor public enum DraftLane {
    private static var chain: Task<Void, Never>?

    public static func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let previous = chain
        chain = Task {
            await previous?.value
            await work()
        }
    }

    /* In its turn, asked for as this is called, with its answer. */
    static func turn<Answer: Sendable>(_ work: @escaping @Sendable () async -> Answer) -> Task<Answer, Never> {
        let previous = chain
        let mine = Task {
            await previous?.value
            return await work()
        }
        chain = Task { _ = await mine.value }
        return mine
    }

    /* What is kept, read once everything asked for before has run: another editor's removal may still be on its way. */
    public static func read<Answer: Sendable>(_ look: @escaping @Sendable () async -> Answer) async -> Answer { await turn(look).value }

    /* Waits for everything asked so far (tests). */
    public static func settled() async { await chain?.value }
}

/* Where a copy's version verdict can't be told: the text came from a version not read now (a restored draft's). */
extension TextEditing {
    /*
     * The header's mark over text restored from another version than the one read: never the read version's clean verdict,
     * at least Couldn't check (a worse one stands).
     */
    public static func headerProvenance(_ read: Provenance?, contentKnown: Bool) -> Provenance? {
        // A row with a mark keeps it (it already warns); a clean one (no mark) shows Couldn't check.
        contentKnown ? read : (read ?? .unchecked)
    }

    public static func contentUnknown(_ source: SaveSource) -> SaveSource {
        guard case let .file(metadata, _, fromLink, sent) = source else { return source }
        return .file(metadata: metadata, version: .unchecked, fromLink: fromLink, sent: sent)
    }
}

/*
 * One editing session's hold on its draft, shared by the screens that show it (EditorState carries it across a rebuild,
 * so a write that lands after an unfold counts for the editor presented again). `owns`: this session wrote the stored draft,
 * or the person restored it; only then does a removal it asks for go. `unread`: its lookup couldn't answer, so nothing is
 * written until one does. Writes and removals go through DraftLane, a removal deciding after the writes before it.
 */
@MainActor public final class DraftSession {
    public private(set) var owns = false
    public var unread = false
    /*
     * The store's generation when this editor opened (`opened`), carried through a rebuild with the session: every write it
     * asks for carries it, never a later one, so once a wipe moves it (a sign-out, another account signed in from the Files sheet
     * while the app was away), or the file's family ends, nothing this editor writes is kept. nil before that: nothing is either.
     */
    public private(set) var generation: DraftGeneration?
    /* How many families had ended then (`FamilyEnds.count`): one of its file's since closes the editor. */
    public private(set) var ends: Int?

    public init() {}

    /* The editor is opening its file, nothing of it read yet: the generation it writes under, from now on. */
    public func opened(_ store: DraftStore = .shared, ends: FamilyEnds) {
        if generation == nil { generation = store.generation }
        if self.ends == nil { self.ends = ends.count }
    }

    /* It goes on with an editor the app lock closed: what ended since that one opened counts for this one. */
    public func resumed(_ from: KeptEditor) { ends = min(ends ?? from.ends, from.ends) }

    /* The person restored the stored draft: this session's to remove from here. */
    public func adopt() { owns = true }

    public func write(_ work: @escaping @MainActor () async -> Bool, kept: @escaping @MainActor (Bool) -> Void = { _ in }) {
        DraftLane.enqueue { [self] in
            let written = await work()
            if written { owns = true }
            kept(written)
        }
    }

    /* Removed once the writes asked before have landed, if this session owns the draft then, or `force`. */
    public func remove(force: Bool = false, _ work: @escaping @MainActor () async -> Void) {
        DraftLane.enqueue { [self] in
            guard force || owns else { return }
            owns = false
            await work()
        }
    }
}

extension Vault {
    /* Where this account keeps `file`'s draft. */
    public nonisolated func draftPlace(of file: Opened) -> DraftPlace {
        DraftPlace(userId: session.userId, workspaceId: file.ref.workspaceId, nodeId: file.ref.nodeId)
    }

    /* Kept for `file`, on this phone only; false when it couldn't be, or `asked` by an editor that never opened. One at a time, in order, on the vault. */
    public func writeDraft(_ draft: Draft, of file: Opened, asked: DraftGeneration?, store: DraftStore = .shared) -> Bool {
        guard let asked, let key = try? unlockAccount() else { return false }
        return store.write(draft, at: draftPlace(of: file), key: key, asked: asked)
    }

    public func readDraft(of file: Opened, store: DraftStore = .shared) -> DraftLookup {
        guard let key = try? unlockAccount() else { return .unavailable }
        return store.read(at: draftPlace(of: file), key: key)
    }

    public func removeDraft(of file: Opened, store: DraftStore = .shared) {
        guard let key = try? unlockAccount() else { return }
        store.remove(at: draftPlace(of: file), key: key)
    }

    /* Whether none of these folders' families ended since `asked`, for whoever asks without the account's key at hand (a check's record). */
    func drafts(_ store: DraftStore, stand asked: DraftGeneration, in workspaces: [String]) throws -> @Sendable () -> Bool {
        let key = try unlockAccount()
        let tags = try workspaces.map { try draftWorkspaceTag(accountKey: key, userId: session.userId.lowercased(), workspaceId: $0.lowercased()) }
        return { tags.allSatisfy { store.stands(asked, $0) } }
    }

    /*
     * The folders of a family that ended: all that is unsaved of their files, on this phone (`DraftStore.removeWorkspace`). False when
     * something stayed. Before their rows are forgotten, which name the files an earlier version kept something of.
     */
    func removeDrafts(in workspaces: [String], store: DraftStore) -> Bool {
        guard let key = try? unlockAccount() else { return false }
        return workspaces.map { workspace in
            store.removeWorkspace(workspace, userId: session.userId, files: {
                Set(opened.values(in: workspace.lowercased()).keys).union(mirror?.shapes(workspace.lowercased())?.rows.map(\.id) ?? []).sorted()
            }, key: key)
        }.allSatisfy { $0 }
    }
}
