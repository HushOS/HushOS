import Foundation
import Synchronization

/*
 * What a photo backup hands to iOS: a background session of its own, apart from the transfers a person asked for
 * (BackgroundTransfers in the app), which goes on while the app is closed or the phone locked. Every part is sealed already, so
 * none of this needs a key.
 *
 * What it was given is on the disk, beside the parts. So a new process, or one that iOS woke for this session, knows it again,
 * and sends whatever iOS hasn't got: closing the app from the app switcher takes everything from it.
 */
public final class PhotoCarrier: BackupCarrier, @unchecked Sendable {
    public static let sessionIdentifier = "com.hushos.app.photos"

    /* One upload, as it was given. */
    private struct Row: Codable {
        let session: String
        let space: String
        /* It goes into a family's folder (`carry`). */
        let family: Bool
        var mobileData: Bool
        /* The tasks of one that was given anew, or over another network, say so: what an older one still answers counts for nothing. */
        var turn: UUID
        var urls: [Int: String]
        var etags: [Int: String] = [:]
        /* Their addresses ran out, or the store doesn't know the upload: they need new ones. */
        var expired: Set<Int> = []
        /* Missed since a part last landed. */
        var failures = 0
        var lost = false
        var missing: [Int] { urls.keys.filter { etags[$0] == nil }.sorted() }
    }

    /*
     * New addresses for these parts of an upload, or for the first of them and as many as the server names at once, of the session
     * they were sealed in (`tag`). One question; UploadOver: the server has it no longer.
     */
    public typealias Addresses = @Sendable (_ uploadId: String, _ space: String, _ parts: [Int], _ tag: String) async throws -> [Int: String]

    /* What iOS wants to hear once the app is through with all it had to say. Kept before the session is made, which may say all of it at once. */
    public final class Wake: Sendable {
        // One for each time iOS wakes the app: the next may come while the last is still dealt with.
        private let done = Mutex<[(woken: Date, through: @Sendable () -> Void)]>([])
        public init() {}
        /* The carrier that is there already: iOS wakes one that was asleep, or that the app made before it heard why it was started. */
        private let told = Mutex<(@Sendable () -> Void)?>(nil)
        func tells(_ its: @escaping @Sendable () -> Void) { told.withLock { $0 = its } }
        func put(_ its: @escaping @Sendable () -> Void) {
            done.withLock { $0.append((Date(), its)) }
            told.withLock { $0 }?()
        }
        var waits: Bool { done.withLock { !$0.isEmpty } }
        func take() -> [(woken: Date, through: @Sendable () -> Void)] { done.withLock { now in defer { now = [] }; return now } }
    }

    private let root: URL
    /* The tag of the session in use; nil where there is none, it is suspended or has ended, or the phone wasn't unlocked yet. */
    private let signedIn: @Sendable () -> String?
    private let addresses: Addresses
    private let relay = Relay()
    private var session: URLSession!
    private let lock = NSLock()
    private var rows: [String: Row] = [:]
    /* The tasks this process gave iOS and hasn't heard the end of: one that ended is no longer among iOS's own a moment before. */
    private var given: Set<String> = []
    /* The turns an earlier process gave to iOS. The next parts of a large video go as the same upload, and iOS never had those. */
    private var earlier: Set<UUID> = []
    /* Until then iOS may still have to say that parts of those are there, and none of them is given to it again. */
    private var quietUntil: Date?
    private let quiet: TimeInterval
    /* Those that were to go to iOS again meanwhile, and after how long. */
    private var deferred: [String: TimeInterval] = [:]
    /* This version isn't served any more: nobody is asked for addresses until that is over. */
    private let outdated: @Sendable () -> Bool
    /* Behind the app's lock nothing is sent again into a family's folder, nor asked for it. */
    private let locked: @Sendable () -> Bool
    /* Taken back from iOS and given to it anew, for mobile data was allowed and it had sent nothing of them. It still has to say that the first ones ended. */
    private var again: Set<String> = []
    /* The turns asked for new addresses right now. */
    private var asking: Set<UUID> = []
    /* The person's word on mobile data, once it was said to this process (`use`). */
    private var mayUseMobileData: Bool?
    /* Each after the one before, and beside what iOS says: nothing that was sent waits until the server has answered. */
    private var renewals: Task<Void, Never>?
    /* Nobody answered the question for theirs: asked again when the app asks what became of them (`carried`), and not at once each time. */
    private var unanswered: [UUID: (times: Int, until: Date)] = [:]
    /* A test's own clock. */
    var now: () -> Date = Date.init
    private let wake: Wake

    /* The app's. */
    private static let appWake = Wake()
    public static let shared = PhotoCarrier { id, space, parts, tag in
        guard let session = SharedKeychain.sessionInUse, session.tag == tag else { throw SessionOver() }
        // That the upload is over only the server can say, and in so many words.
        do { return try await DriveAPI(session: session).partUrls(uploadId: id, workspaceId: space, from: parts[0], count: 64, certain: true).parts.reduce(into: [:]) { $0[$1.partNumber] = $1.url } }
        catch DriveAPIError.notFound { throw UploadOver() }
    }

    private convenience init(addresses: @escaping Addresses) {
        let configuration = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        configuration.sessionSendsLaunchEvents = true
        // It isn't left to iOS to wait for the night: whether anything may go is decided before it is given (`backupHeld`).
        configuration.isDiscretionary = false
        self.init(root: Unbacked.folder(Unbacked.local.appendingPathComponent("photos-out", isDirectory: true)), configuration: configuration,
                  signedIn: { SharedKeychain.sessionInUse?.tag }, wake: Self.appWake, quiet: 5, outdated: { SharedKeychain.sessionInUse.map { AppUpdate.owed($0.origin) } ?? false },
                  // Before the phone's first unlock nobody can tell: that is no yes.
                  locked: { ![.off, .open].contains(AppLock.shared.state) }, addresses: addresses)
    }

    /* `quiet`: how many seconds iOS has after a start to say what it sent meanwhile. Started for just that, it says when it is through (`allHeard`). */
    init(root: URL, configuration: URLSessionConfiguration, signedIn: @escaping @Sendable () -> String?, wake: Wake = Wake(), quiet: TimeInterval = 0, outdated: @escaping @Sendable () -> Bool = { false },
         locked: @escaping @Sendable () -> Bool = { false }, addresses: @escaping Addresses) {
        (self.root, self.signedIn, self.wake, self.outdated, self.locked, self.addresses) = (root, signedIn, wake, outdated, locked, addresses)
        self.quiet = quiet
        relay.owner = self
        wake.tells { [weak self] in self?.hush(woken: true) }
        hush(woken: wake.waits)
        session = URLSession(configuration: configuration, delegate: relay, delegateQueue: nil)
        lock.withLock { _ = read() }
    }

    /*
     * With the lock held: what is there on the disk, the rows of an earlier process taken in. Not once and for all, for before the
     * phone's first unlock nothing there can be read. Answers those without a row: `ungiven`, sealed, and the app was stopped
     * before it gave them; `unread`, given, and it can't be read just now what: nobody may call these lost. Nil where not even
     * that can be told.
     */
    private func read() -> (ungiven: [String], unread: [String])? {
        let all: [String]
        do { all = try FileManager.default.contentsOfDirectory(atPath: root.path) } catch CocoaError.fileReadNoSuchFile { all = [] } catch { return nil }
        // Left there, it would speak for the person at the next start.
        if mayUseMobileData == false { say(mobileData: false) }
        let may = mayUseMobileData ?? FileManager.default.fileExists(atPath: word.path)
        var ungiven: [String] = [], unread: [String] = []
        for id in all where id != word.lastPathComponent && rows[id] == nil {
            do {
                let row = try JSONDecoder().decode(Row.self, from: Data(contentsOf: Self.list(directory(for: id))))
                rows[id] = row
                earlier.insert(row.turn)
                // It couldn't be read, or written, as the person said it.
                if row.mobileData != may, mayUseMobileData != nil || !may { allow(id, may) }
            } catch CocoaError.fileReadNoSuchFile { ungiven.append(id) } catch is DecodingError { ungiven.append(id) } catch { unread.append(id) }
        }
        return (ungiven, unread)
    }

    /*
     * The person's word on mobile data, apart from the uploads: it is there while they allow it. So a start that nobody has told
     * yet, and an upload that couldn't be read as the word changed, go by it all the same.
     */
    private var word: URL { root.appendingPathComponent("mobile-data") }
    private func say(mobileData: Bool) {
        if !mobileData { try? FileManager.default.removeItem(at: word) } else {
            try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            try? store(Data(), word)
        }
    }

    public func directory(for uploadId: String) -> URL { root.appendingPathComponent(uploadId, isDirectory: true) }
    private static func list(_ directory: URL) -> URL { directory.appendingPathComponent("carried.json") }

    public func carry(_ uploadId: String, in space: String, family: Bool, urls: [Int: String], mobileData: Bool, for tag: String, asking: @Sendable () throws -> Void) async throws {
        try lock.withLock {
            // In one step with taking it: a session that ended isn't in use any more, and then `end` comes. It is refused, or let go of.
            guard signedIn() == tag else { throw SessionOver() }
            try asking()
            // Taken back while this was on its way here, it counts too.
            let row = Row(session: tag, space: space, family: family, mobileData: mobileData && mayUseMobileData != false, turn: UUID(), urls: urls)
            try write(row, uploadId)
            rows[uploadId] = row
            deferred[uploadId] = nil
            // Or the next start, which nobody has told yet, would take it back.
            if row.mobileData { say(mobileData: true) }
        }
        await send(uploadId, first: true)
    }

    public func carried() async -> [String: BackupCarried]? {
        // What it doesn't know may be another session's: iOS stops with it, and is given again what is this one's.
        guard let there = lock.withLock({ read() }) else { await stopOthers(); return nil }
        await endOthers()
        let running = await running()
        for id in lock.withLock({ Array(rows.keys) }) { await send(id, running) }
        return lock.withLock {
            var all = rows.mapValues { row -> BackupCarried in row.lost ? .lost(row.etags) : row.missing.isEmpty ? .sent(row.urls.keys.sorted().compactMap { row.etags[$0] }) : .going }
            for id in there.ungiven where all[id] == nil { all[id] = .lost([:]) }
            for id in there.unread where all[id] == nil { all[id] = .going }
            return all
        }
    }

    public func forget(_ uploadIds: [String]) async {
        if uploadIds.isEmpty { return }
        lock.withLock {
            for id in uploadIds {
                if let row = rows.removeValue(forKey: id) { (unanswered[row.turn], deferred[id]) = (nil, nil) }
                // Or `read` takes it up again while its tasks are stopped.
                try? FileManager.default.removeItem(at: Self.list(directory(for: id)))
            }
        }
        let all = Set(uploadIds)
        await cancel { all.contains($0.upload) }
        // Given anew while the old tasks were stopped, it has files of its own there.
        lock.withLock { for id in uploadIds where rows[id] == nil { try? FileManager.default.removeItem(at: directory(for: id)) } }
    }

    /*
     * The person's setting, for everything it has, and for the next start: what may no longer go over mobile data stops at once,
     * and goes on over Wi-Fi. Where it may from now on, what is on its way goes on as it is, for stopped it would begin anew; what
     * iOS has sent nothing of yet waits for no Wi-Fi any more.
     */
    public func use(mobileData: Bool) async {
        let changed = lock.withLock {
            // Also what an earlier process gave and nobody has asked about since: `read` may have taken the word back from it already, and then it goes out again as well.
            let known = Set(rows.keys)
            _ = read()
            var changed = Set(rows.keys).subtracting(known)
            mayUseMobileData = mobileData
            say(mobileData: mobileData)
            for (id, row) in rows where row.mobileData != mobileData { changed.insert(id); allow(id, mobileData) }
            return changed
        }
        await stopOthers()
        var running: Set<String> = []
        for task in await tasks() where ![.completed, .canceling].contains(task.state) {
            guard let name = Name(task.taskDescription) else { continue }
            if mobileData, changed.contains(name.upload), !underWay(task) {
                lock.withLock { _ = (again.insert(name.text), given.remove(name.text)) }
                task.cancel()
            } else { running.insert(name.text) }
        }
        for id in changed { await send(id, running) }
    }

    /* With the lock held. */
    private func allow(_ id: String, _ mobileData: Bool) {
        // The tasks that may go over it are to count for nothing; those that might not are as good as before.
        if !change(id, { ($0.mobileData, $0.turn) = (mobileData, mobileData ? $0.turn : UUID()) }), !mobileData, FileManager.default.fileExists(atPath: word.path) {
            // The disk takes neither word, and the next start would read that it may: it goes from its beginning instead.
            rows[id]?.lost = true
            try? FileManager.default.removeItem(at: Self.list(directory(for: id)))
        }
    }

    /* A sign-out, or another account signed in: everything goes, also what was sealed and never given. */
    public func end() async {
        lock.withLock { _ = read() }
        await letGo { _ in true }
        lock.withLock {
            if let there = read() { for id in there.ungiven + there.unread { try? FileManager.default.removeItem(at: directory(for: id)) } }
            // That was this account's word.
            mayUseMobileData = nil
            say(mobileData: false)
        }
        // Also those whose files another account's sign-in took already (`AccountStore.claim`): nobody knows of them any more.
        await cancel { _ in true }
    }

    /*
     * Stops what iOS has and may not send, or needn't: under a session that was refused or replaced, of an earlier turn, or of an
     * upload that is lost or nobody knows of any more. What is there of each is kept, and goes on once its session is good again
     * (`carried`).
     */
    public func stopOthers() async {
        // Asked for each: another process may sign somebody else in while iOS says what it has.
        await cancel { name in
            let now = signedIn()
            return lock.withLock { rows[name.upload].map { $0.lost || $0.turn != name.turn || $0.session != now } ?? true }
        }
    }

    /* What another session left, whose sign-out this process didn't see. */
    private func endOthers() async {
        if let now = signedIn() { await letGo { $0.session != now } }
        await stopOthers()
    }
    private func letGo(where goes: (Row) -> Bool) async {
        await forget(lock.withLock { rows.filter { goes($0.value) }.map(\.key) })
    }

    /* iOS woke the app for this session. `done` tells it that the app is through: once all it had to say was heard, and `whenHeard`. */
    public static func woke(_ done: @escaping @Sendable () -> Void) {
        appWake.put(done)
        // Made here, it takes up its session, and hears what iOS has to say.
        _ = shared
    }
    /* What the app does with what was sent, before iOS puts it to sleep again: it has to be back by `until`. */
    public var whenHeard: (@Sendable (_ until: Date) async -> Void)? {
        get { lock.withLock { heard } }
        set { lock.withLock { heard = newValue } }
    }
    private var heard: (@Sendable (Date) async -> Void)?

    /* iOS has something to say first, and more of it where that is what it woke the app for. */
    private func hush(woken: Bool) {
        if quiet == 0 { return }
        let time = woken ? 6 * quiet : quiet
        lock.withLock { quietUntil = now().addingTimeInterval(time) }
        // Nobody else may ask for them: behind the app's lock no pass begins.
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(time))
            await self?.goOn()
        }
    }
    /* What had to wait for iOS's word goes now, if it still has to. iOS is asked once what it has, for all of them. */
    private func goOn(until end: Date = .distantFuture) async {
        let some = lock.withLock { deferred }
        if some.isEmpty { return }
        let running = await running()
        for (id, delay) in some where Date() < end { await send(id, running, after: delay) }
    }

    private struct UpdateOwed: Error {}
    private struct WaitsForUnlock: Error {}

    // MARK: - Sending

    private struct Name {
        let upload: String, turn: UUID, part: Int
        var text: String { "\(upload)|\(turn.uuidString)|\(part)" }
        init(_ upload: String, _ turn: UUID, _ part: Int) { (self.upload, self.turn, self.part) = (upload, turn, part) }
        init?(_ text: String?) {
            let parts = text?.split(separator: "|").map(String.init) ?? []
            guard parts.count == 3, let turn = UUID(uuidString: parts[1]), let part = Int(parts[2]) else { return nil }
            self.init(parts[0], turn, part)
        }
    }

    private func cancel(_ which: (Name) -> Bool) async {
        let all = await tasks()
        whileListed()
        for task in all { if let name = Name(task.taskDescription), which(name) { task.cancel() } }
    }

    /* A test's own, whose wire counts no bytes. */
    var underWay: (URLSessionTask) -> Bool = { $0.countOfBytesSent > 0 }
    /* A test's own: what happens while iOS says what it has. */
    var whileListed: () -> Void = {}
    /* A test's own: this process never knew of any. */
    func forgetRows() { lock.withLock { (rows, given) = ([:], []) } }

    /* A test's own: how often iOS was asked what it has. */
    let asked = Mutex(0)

    /* What iOS has of it. */
    func named() async -> [String] { await session.allTasks.compactMap(\.taskDescription) }
    private func tasks() async -> [URLSessionTask] {
        asked.withLock { $0 += 1 }
        return await session.allTasks
    }
    private func running() async -> Set<String> {
        Set(await tasks().filter { $0.state != .completed && $0.state != .canceling }.compactMap(\.taskDescription))
    }

    /* Behind the lock, of a family's: only what was sealed for iOS before it goes to iOS. */
    private func waitsForUnlock(_ row: Row) -> Bool { row.family && locked() }

    /* Gives iOS every part of it that is neither there nor on its way. `first`: they never went to it. */
    private func send(_ id: String, _ known: Set<String>? = nil, after delay: TimeInterval = 0, first: Bool = false) async {
        let waits = lock.withLock { () -> Bool in
            guard let row = rows[id], !row.lost, row.session == signedIn(), earlier.contains(row.turn), let quietUntil, now() < quietUntil else { return false }
            deferred[id] = max(deferred[id] ?? 0, delay)
            return true
        }
        if waits { return }
        let running = if let known { known } else { await running() }
        let moved = lock.withLock { () -> Bool in
            // Of a session that isn't the one in use now, nothing goes out: it waits, or `endOthers` lets go of it. What went out of it before stops.
            guard let row = rows[id], !row.lost, row.session == signedIn() else { return rows[id] != nil }
            // The next look at what became of them (`carried`) comes with the unlock.
            if !first, waitsForUnlock(row) { return false }
            deferred[id] = nil
            for part in row.missing where !row.expired.contains(part) {
                let name = Name(id, row.turn, part).text, file = directory(for: id).appendingPathComponent("part-\(part)")
                if running.contains(name) || given.contains(name) { continue }
                // It may move between two of them. Whoever stops the others then doesn't see those given since.
                guard row.session == signedIn() else { return true }
                guard let url = row.urls[part].flatMap(URL.init(string:)), FileManager.default.fileExists(atPath: file.path) else {
                    change(id) { $0.lost = true }
                    return true
                }
                var request = URLRequest(url: url)
                request.httpMethod = "PUT"
                (request.allowsCellularAccess, request.allowsExpensiveNetworkAccess, request.allowsConstrainedNetworkAccess) = (row.mobileData, row.mobileData, row.mobileData)
                let task = session.uploadTask(with: request, fromFile: file)
                task.taskDescription = name
                given.insert(name)
                if delay > 0 { task.earliestBeginDate = Date().addingTimeInterval(delay) }
                task.resume()
            }
            let moved = row.session != signedIn()
            guard !row.expired.isEmpty, unanswered[row.turn].map({ now() >= $0.until }) ?? true, asking.insert(row.turn).inserted else { return moved }
            // iOS has these parts already: they go on behind the app's lock, and after the pass that gave them.
            renewals = BackupTurn.$current.withValue(nil) {
                Task { [renewals] in
                    await renewals?.value
                    await renew(id, row, row.expired.sorted())
                }
            }
            return moved
        }
        if moved { await stopOthers() }
    }

    /*
     * Each question is one of its own: since the one before, the upload may have been let go of, the session have moved, or this
     * version be served no more.
     */
    private func fresh(_ id: String, _ its: Row, _ parts: [Int]) async throws -> [Int: String] {
        var fresh: [Int: String] = [:]
        while case let left = parts.filter({ fresh[$0] == nil }), let first = left.first {
            guard lock.withLock({ rows[id]?.turn == its.turn }), signedIn() == its.session else { throw SessionOver() }
            if outdated() { throw UpdateOwed() }
            if waitsForUnlock(its) { throw WaitsForUnlock() }
            let more = try await addresses(id, its.space, left, its.session)
            guard more[first] != nil else { throw URLError(.badServerResponse) }
            fresh.merge(more) { $1 }
        }
        return fresh
    }

    private func renew(_ id: String, _ its: Row, _ parts: [Int]) async {
        // Let go of, or given anew, while the ones before it were asked about: the question alone would hold its room at the server.
        guard lock.withLock({ if rows[id]?.turn == its.turn { return true } else { asking.remove(its.turn); return false } }) else { return }
        var fresh: [Int: String]?, gone = false, waits = false
        // Without an answer they wait: for the next time the app is awake, and asks what became of them.
        do { fresh = try await self.fresh(id, its, parts) } catch is UploadOver { gone = true } catch is WaitsForUnlock { waits = true } catch {}
        let mine = lock.withLock {
            // Let go of meanwhile, or given anew: the answer isn't about those parts.
            guard rows[id]?.turn == its.turn else { return false }
            if waits { return true }
            if fresh == nil {
                let times = (unanswered[its.turn]?.times ?? 0) + 1
                unanswered[its.turn] = (times, now().addingTimeInterval(min(900, 15 * pow(2, Double(times - 1)))))
            } else { unanswered[its.turn] = nil }
            change(id) { row in
                if gone { row.lost = true }
                for part in parts { if let url = fresh?[part], row.expired.remove(part) != nil { row.urls[part] = url } }
            }
            return true
        }
        // The answer may have been that the session is no good, and the parts of others are on their way.
        if gone || signedIn() != its.session { await stopOthers() }
        if mine, fresh != nil { await send(id) }
        // Only now, with iOS in charge of them again, may it hear that the app is through (`allHeard`).
        lock.withLock { _ = asking.remove(its.turn) }
    }

    func finished(_ description: String?, from url: String?, status: Int, etag: String?, error: (any Error)?) async {
        guard let name = Name(description) else { return }
        // The app may be awake for this alone, and hear of it here first. Of one that was stopped it knew: its others were stopped with it.
        let its = lock.withLock { rows[name.upload]?.session }
        if (error as? URLError)?.code != .cancelled, its == nil || its != signedIn() { await stopOthers() }
        // One pause for every upload would hold up those whose parts do land.
        let next = lock.withLock { () -> TimeInterval? in
            if again.remove(name.text) == nil { given.remove(name.text) }
            guard let row = rows[name.upload], row.turn == name.turn, !row.lost, row.etags[name.part] == nil else { return nil }
            if error == nil, (200 ..< 300).contains(status), let etag {
                // Not written down, the next start sends it again, and needs its file.
                if change(name.upload, { ($0.etags[name.part], $0.failures) = (etag, 0) }) {
                    try? FileManager.default.removeItem(at: directory(for: name.upload).appendingPathComponent("part-\(name.part)"))
                }
                return nil
            }
            // Taken from iOS, by the person closing the app or by itself: no miss, and sent again once the app is asked.
            if (error as? URLError)?.code == .cancelled { return nil }
            // The addresses of one upload run out together: that is one miss, whatever the number of its parts. Those still on their
            // way then may miss once more, and go again to the address that came meanwhile.
            if [403, 404].contains(status), url != row.urls[name.part] { return 0 }
            let looking = !row.expired.isEmpty, failures = row.failures + (looking && [403, 404].contains(status) ? 0 : 1)
            let next = failures > QueuePause.limit ? .givesUp : QueuePause().part(status: status, failures: failures, looking: looking)
            change(name.upload) { row in
                row.failures = failures
                switch next {
                case .signAgain, .joins, .looks: row.expired.formUnion(row.missing)
                case .waits, .givesUp: row.lost = true
                case .again: break
                }
            }
            return if case .again(let delay) = next { delay } else { 0 }
        }
        if let next { await send(name.upload, after: next) }
        await lastSent()
    }

    /*
     * Nothing is on its way any more, and iOS didn't wake the app to say so, since it was still running. It never will: it has
     * nothing left to send, and the next wave would wait for the person. Not awaited, for what comes next is heard in turn.
     */
    private func lastSent() async {
        guard lock.withLock({ given.isEmpty && !rows.isEmpty && heard != nil }), !wake.waits, await running().isEmpty else { return }
        let end = Date().addingTimeInterval(limit), heard = whenHeard
        Task { await heard?(end) }
    }

    /*
     * How long iOS is kept waiting in all, from when it woke the app, and from the first time where it woke it again meanwhile: it
     * gives about half a minute, for what it has to say, the parts that go again, their new addresses and `whenHeard`. New addresses
     * may take `patience` of that.
     */
    var limit: TimeInterval = 25
    var patience: TimeInterval = 10

    func allHeard() async {
        lock.withLock { quietUntil = nil }
        let wakes = wake.take()
        let end = (wakes.map(\.woken).min() ?? Date()).addingTimeInterval(limit)
        await goOn(until: end)
        let answered = min(end, Date().addingTimeInterval(patience))
        while lock.withLock({ !asking.isEmpty }), Date() < answered { try? await Task.sleep(for: .milliseconds(50)) }
        await whenHeard?(end)
        for its in wakes { its.through() }
    }

    /* With the lock held. A note that can't be written costs at worst a part that is sent twice. */
    @discardableResult
    private func change(_ id: String, _ how: (inout Row) -> Void) -> Bool {
        guard var row = rows[id] else { return true }
        how(&row)
        rows[id] = row
        return (try? write(row, id)) != nil
    }
    private func write(_ row: Row, _ id: String) throws { try store(JSONEncoder().encode(row), Self.list(directory(for: id))) }
    /* A test's own, for a disk that is full. */
    var store: (Data, URL) throws -> Void = { try $0.write(to: $1, options: .atomic) }

    /* The session's delegate, which it holds for good. What it hears is taken in turn, and all of it before iOS is told so. */
    private final class Relay: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        weak var owner: PhotoCarrier?
        private let lock = NSLock()
        private var last: Task<Void, Never>?
        private func then(_ next: @escaping @Sendable (PhotoCarrier) async -> Void) {
            lock.withLock { last = Task { [last, weak owner] in await last?.value; if let owner { await next(owner) } } }
        }
        func urlSession(_: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
            let response = task.response as? HTTPURLResponse, description = task.taskDescription
            let url = task.originalRequest?.url?.absoluteString, status = response?.statusCode ?? 0, etag = response?.value(forHTTPHeaderField: "ETag")
            then { await $0.finished(description, from: url, status: status, etag: etag, error: error) }
        }
        func urlSessionDidFinishEvents(forBackgroundURLSession _: URLSession) { then { await $0.allHeard() } }
    }
}
