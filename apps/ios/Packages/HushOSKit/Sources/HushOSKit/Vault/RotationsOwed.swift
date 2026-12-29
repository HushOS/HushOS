import Foundation
import Observation

/*
 * Items whose keys are still to change since a share or link of theirs was stopped: written down before the request that
 * stops it goes out, and crossed off when the change is done, so one the app couldn't make then (the server out of reach,
 * whom to trust not loaded, the app ended) is made later, never left half done and forgotten. Ids alone, in `state/`: out
 * of backups, and gone with the account at sign-out.
 *
 * A file that can't be read is never written over: what it holds may be an older stop's. What couldn't be written is owed
 * from memory, for as long as this process lives (`Added.kept`, which the person is told).
 */
struct RotationsOwed {
    struct Entry: Codable, Equatable {
        let workspaceId: String
        let nodeId: String
        /* Each stop's own. */
        let token: UUID
        /*
         * The key change that answers for it, by its target epoch: one whose top this device sealed after the stop. A change
         * already past its top gave the person stopped the new key too, whoever goes on with it, so it answers for nobody
         * stopped since; nil until one does. Kept, as the app may end between the top and the rest.
         */
        var epoch: UInt64? = nil
        /* Owed by no stop: by an item whose key went back (Vault+Kept). Nothing is said of it. */
        var quiet: Bool? = nil
        /* Its item was set aside, and opens after all: the change is begun as one for that (`DriveAPI.startRotation`). */
        var thaws: Bool? = nil
    }

    /* What this process knows that the file doesn't: stops it couldn't write, and ones answered or done that it couldn't note. */
    final class Memory: @unchecked Sendable {
        fileprivate let lock = NSLock()
        fileprivate var unsaved: [Entry] = []
        fileprivate var answered: [UUID: UInt64] = [:]
        fileprivate var done: Set<UUID> = []
        static let shared = Memory()

        /* The account went from the phone: nothing of it is written into the next one's file. */
        func clear() { lock.withLock { (unsaved, answered, done) = ([], [:], []) } }

        /* `saved` with the rest of what is known. */
        fileprivate func entries(_ saved: [Entry]) -> [Entry] {
            (saved + unsaved).filter { !done.contains($0.token) }.map { entry in
                var entry = entry
                entry.epoch = answered[entry.token] ?? entry.epoch
                return entry
            }
        }
    }

    static let file = "rotations-owed.json"
    /* Nothing is written once the account's session ended here: its sign-out took the file. */
    let session: CopySession
    /* A test's own; `state/` otherwise. */
    var folder: URL? = nil
    var memory = Memory.shared

    /* Oldest first. */
    func entries(in workspaceId: String) -> [Entry] {
        memory.lock.withLock { memory.entries(read() ?? []) }.filter { $0.workspaceId == workspaceId.lowercased() }
    }

    /* Whether every stop among `tokens` outlives this process. */
    func keeps(_ tokens: Set<UUID>) -> Bool { memory.lock.withLock { !memory.unsaved.contains { tokens.contains($0.token) } } }

    func add(_ nodeId: String, in workspaceId: String, quietly: Bool = false, thawing: Bool = false) -> UUID {
        let entry = Entry(workspaceId: workspaceId.lowercased(), nodeId: nodeId.lowercased(), token: UUID(), quiet: quietly ? true : nil, thaws: thawing ? true : nil)
        session.whileOpen {
            memory.lock.withLock {
                memory.unsaved.append(entry)
                save()
            }
        }
        return entry.token
    }

    /* The change to `epoch` answers for these stops: its top was sealed here with each of them in effect. */
    func answer(_ tokens: Set<UUID>, by epoch: UInt64) {
        guard !tokens.isEmpty else { return }
        session.whileOpen {
            memory.lock.withLock {
                for token in tokens { memory.answered[token] = epoch }
                save()
            }
        }
    }

    func remove(_ tokens: Set<UUID>) {
        guard !tokens.isEmpty else { return }
        session.whileOpen {
            memory.lock.withLock {
                memory.unsaved.removeAll { tokens.contains($0.token) }
                memory.done.formUnion(tokens)
                save()
            }
        }
    }

    /* The file with what this process knows besides; left as it was when it couldn't be read. */
    private func save() {
        guard let saved = read() else { return }
        let next = memory.entries(saved)
        guard Unbacked.write(next.isEmpty ? nil : next, Self.file, in: folder) else { return }
        (memory.unsaved, memory.answered, memory.done) = ([], [:], [])
    }

    /* None when there is no file; nil when there is one that can't be read. */
    private func read() -> [Entry]? {
        let url = (folder ?? Unbacked.state).appendingPathComponent(Self.file)
        do { return try JSONDecoder().decode([Entry].self, from: try Data(contentsOf: url)) } catch CocoaError.fileReadNoSuchFile {
            return []
        } catch { return nil }
    }
}

/*
 * When work this device owes is tried again: at once when the server next answers, then after the web's pauses
 * (rotation.ts RETRY_DELAYS_MS), the last one for as long as it stays owed. What an answer from the server won't mend gets
 * one more try after the longest pause, and what doesn't open here, or takes a newer version of the app, none: they wait for the
 * next launch then.
 */
public struct OwedRetry: Sendable {
    static let pauses: [TimeInterval] = [0, 30, 120, 600]
    private var failures = 0
    private var next: Date?
    private var waitsForTrust = false

    public init() {}

    public func due(_ now: Date = Date()) -> Bool { next.map { now >= $0 } ?? true }

    private static func waitsForTrust(_ error: Error) -> Bool { [.untrusted, .unopened].contains(error as? RotationError) }

    /* Whether an answer, or whom to trust loading, may be all that is missing. */
    static func passes(_ error: Error) -> Bool {
        Resumable.retryable(error) || FamilySync.unanswered(error) || waitsForTrust(error)
    }

    public mutating func failed(_ error: Error, _ now: Date = Date()) {
        waitsForTrust = Self.waitsForTrust(error)
        if Self.passes(error) {
            next = now.addingTimeInterval(Self.pauses[min(failures, Self.pauses.count - 1)])
        } else {
            let last = [.stuck, .outdated].contains(error as? RotationError)
            next = failures == 0 && !last ? now.addingTimeInterval(Self.pauses.last!) : .distantFuture
        }
        failures += 1
    }

    public mutating func trustLoaded() { if waitsForTrust { self = OwedRetry() } }
}

/* What a person just stopped, as what is said of it names it: the one link or person, as others may still open the item. */
public enum Stopped: Sendable, Equatable {
    case person(String)
    case link
    /* Stopped in an earlier run: what it was isn't written down. */
    case earlier

    func over(_ name: String) -> String {
        switch self {
        case .person(let who): "\(who) can’t open “\(name)” any more"
        case .link: "The link to “\(name)” is turned off"
        case .earlier: "A share or link of “\(name)” was stopped"
        }
    }
}

/* Says all there is to say, so a screen shows it as it is, never after "Couldn’t stop sharing". */
public protocol WholeSentence: WordedError {
    /* What it is true until, when something still to come makes it untrue. */
    var trueUntil: TrueUntil? { get }
}

extension WholeSentence {
    public var trueUntil: TrueUntil? { nil }
}

/* True only while `item` owes a change of keys; then `over`, when what was stopped is known. */
public struct TrueUntil: Sendable, Equatable {
    public let item: String
    public let over: String?

    /* `item`: a name for what makes it untrue, withdrawn with nothing in its place. */
    public init(_ item: String) {
        self.item = item.lowercased()
        over = nil
    }

    init(_ stopped: Stopped, item: String, name: String) {
        self.item = item.lowercased()
        over = stopped == .earlier ? nil : stopped.over(name) + "."
    }
}

/* The server stopped it, and the keys under it couldn't all be changed yet. */
public struct KeysStillToChange: WholeSentence {
    let stopped: Stopped
    let item: String
    /* Nil where this device can't open the item: said only when it is this version that is too old. */
    let name: String?
    let reason: Error
    /* Whether the change is owed past this run of the app (`RotationsOwed.keeps`). */
    let kept: Bool

    public var trueUntil: TrueUntil? { TrueUntil(stopped, item: item, name: name ?? "") }

    public var errorDescription: String? {
        guard let name else { return "Some keys haven’t changed yet. \(kept ? AppUpdate.toFinish : notSaved)" }
        let over = stopped.over(name)
        // Nothing is promised that another try can't bring.
        switch reason {
        case RotationError.stuck: return "\(over), but some of its keys couldn’t change: not all of it opens here."
        case RotationError.unopened where kept: return "\(over), but its keys haven’t changed yet. \(RotationError.unopened.localizedDescription)"
        case RotationError.outdated where kept: return "\(over), but some keys haven’t changed yet. \(AppUpdate.toFinish)"
        case RotationError.blocked: return "\(over), but its keys wait for another key change to finish."
        case let old where kept && AppUpdate.isServerTooOld(old): return "\(over), but its keys haven’t changed yet. This HushOS server needs an update first."
        case let refused where kept && AppUpdate.needed(refused): return "\(over), but its keys haven’t changed yet. \(AppUpdate.toFinish)"
        default: break
        }
        let some = if case RotationError.outdated = reason { "some" } else { "its" }
        return "\(over), but \(some) keys haven’t changed yet. " + (kept ? "HushOS tries again shortly." : notSaved)
    }
}

private let notSaved = "Keep HushOS open: this couldn’t be saved on your phone."

/* The stop went out and no answer came: it may have landed. The change of keys it owes ends it either way. */
public struct StopUnanswered: WholeSentence {
    let stopped: Stopped
    let item: String
    let name: String

    public var trueUntil: TrueUntil? { TrueUntil(stopped, item: item, name: name) }

    public var errorDescription: String? {
        let may = switch stopped {
        case .person(let who): "\(who) may still be able to open “\(name)”"
        case .link, .earlier: "the link to “\(name)” may still open it"
        }
        return "No answer came back, so \(may). Check who can open it."
    }
}

/* What became of a change of keys a stopped share or link owes. */
public enum KeyChange: Sendable {
    case done(RotationOutcome)
    /* Owed nothing any more: another walk of it answered for every stop, or the stop was refused. */
    case nothing
    /* `sent`: some of it may be under new keys. `kept`: it is owed past this run of the app. */
    case stopped(any Error, sent: Bool, kept: Bool)
}

/*
 * The changes of keys that stopped shares and links owe, and when each is tried again: once at a time, each item at its own
 * pace (`OwedRetry`). `walk` is the app's: `Vault.changeKeys`, and the lists that follow it.
 */
@MainActor @Observable public final class OwedKeyChanges {
    /* The shares and links being stopped now, by id: shown so wherever they are listed, and not stopped twice. */
    public private(set) var ending: Set<String> = []
    @ObservationIgnored private var finishing = false
    @ObservationIgnored private var retries: [String: OwedRetry] = [:]
    /* Said once each time the app runs. */
    @ObservationIgnored private var told: Set<String> = []
    /* Those of which it was said that an update finishes it: said once too, also after another try was promised. */
    @ObservationIgnored private var toldToUpdate: Set<String> = []
    /* Told of an item that owes nothing any more: what was said of it until then (`TrueUntil`) isn't true now. */
    @ObservationIgnored public var settled: (_ item: String) -> Void = { _ in }

    public init() {}

    /* Tells `settled`, if `item` owes nothing: asked after a walk, and once something was said of it, which may be late already. */
    public func check(_ item: String, _ vault: Vault) async {
        if await !vault.keyChangesOwed().contains(where: { $0.id == item }) { settled(item) }
    }

    /* Another session took over the same screens: everything owed is due, and said, afresh. */
    public func reset() { (retries, told, toldToUpdate) = ([:], [], []) }

    /* `work` that ends the share or link `id`, unless it is being ended already: that one says how it went, so this is cancelled. */
    public func once(_ id: String, _ work: () async throws -> Void) async throws {
        guard ending.insert(id).inserted else { throw CancellationError() }
        defer { ending.remove(id) }
        try await work()
    }

    /*
     * `end`, then new keys for what it opened. Only a failure of `end` is one of stopping it: once it is over, keys that
     * couldn't change yet are said as that, and changed by `finish`.
     */
    public func stop(_ stopped: Stopped, of item: Opened, now: Date = Date(), end: () async throws -> Void, walk: (RekeyRoot) async -> KeyChange) async throws {
        try await end()
        let root = RekeyRoot(item)
        let change = await walk(root)
        guard case .stopped(let why, _, let kept) = change else {
            retries[root.id] = nil
            // It answers for an earlier stop of the same item too.
            if case .done = change { settled(root.id) }
            return
        }
        retries[root.id, default: OwedRetry()].failed(why, now)
        told.insert(root.id)
        if Self.needsUpdate(why, kept) { toldToUpdate.insert(root.id) }
        throw KeysStillToChange(stopped: stopped, item: root.id, name: item.name, reason: why, kept: kept)
    }

    private static func needsUpdate(_ why: Error, _ kept: Bool) -> Bool {
        why as? RotationError == .outdated || kept && AppUpdate.needed(why) && !AppUpdate.isServerTooOld(why)
    }

    /* Whom to trust loaded after it couldn't be: what waited for that goes next. */
    public func trustLoaded() { for id in retries.keys { retries[id]?.trustLoaded() } }

    /* What is owed and due, after the server answered. One run at a time: a call during one leaves it to that one. */
    public func finish(_ vault: Vault, now: Date = Date(), walk: (RekeyRoot) async -> KeyChange, say: (KeysStillToChange) -> Void) async {
        guard !finishing else { return }
        finishing = true
        defer { finishing = false }
        for root in await vault.keyChangesOwed() where retries[root.id, default: OwedRetry()].due(now) {
            guard case .stopped(let why, _, let kept) = await walk(root) else {
                retries[root.id] = nil
                await check(root.id, vault)
                continue
            }
            retries[root.id, default: OwedRetry()].failed(why, now)
            // Out of reach: said when it was stopped, and another answer from the server tries it again.
            let tooOld = Self.needsUpdate(why, kept)
            guard !OwedRetry.passes(why), root.name != nil || tooOld, await vault.owedForAStop(root) else { continue }
            let (first, update) = (told.insert(root.id).inserted, tooOld && toldToUpdate.insert(root.id).inserted)
            guard first || update else { continue }
            say(KeysStillToChange(stopped: .earlier, item: root.id, name: root.name, reason: why, kept: kept))
        }
    }
}
