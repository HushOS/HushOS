import Foundation
import Testing
@testable import HushOSKit

/* What a test and the carrier's own tasks both read and write. */
private final class Kept<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var its: Value
    init(_ value: Value) { its = value }
    var value: Value {
        get { lock.withLock { its } }
        set { lock.withLock { its = newValue } }
    }
    func change(_ how: (inout Value) -> Void) { lock.withLock { how(&its) } }
}

/* The store parts are sent to: each test its own, by the host of its addresses. */
private final class Store: @unchecked Sendable {
    let host = UUID().uuidString.lowercased() + ".test"
    let root = AppGroup.temporary.appendingPathComponent("carrier-\(UUID().uuidString)", isDirectory: true)
    private let lock = NSLock()
    private var asked: [URLRequest] = []
    private var held: [() -> Void] = []
    private var cut = 0
    /* How many iOS stopped before they were answered. */
    var stopped: Int { lock.withLock { cut } }
    fileprivate func stop() { lock.withLock { cut += 1 } }
    /* What it answers to an address; nil: it is held until `release`, or for good. */
    var answers: (URL) -> Int? { get { says.value } set { says.value = newValue } }
    private let says = Kept<(URL) -> Int?> { _ in 200 }
    var who: String? { get { moves?.next() ?? session.value } set { session.value = newValue } }
    /* Another account is signed in from this look at it on. */
    var moves: Moves?
    final class Moves: @unchecked Sendable {
        private let lock = NSLock()
        private var looks: Int
        init(after looks: Int) { self.looks = looks }
        func next() -> String { lock.withLock { looks -= 1; return looks >= 0 ? "me" : "her" } }
    }
    private let session = Kept<String?>("me")
    /* What the server says to a question for new addresses. */
    var renews: ([Int]) async throws -> [Int: String]? { get { server.value } set { server.value = newValue } }
    private let server = Kept<([Int]) async throws -> [Int: String]?> { _ in nil }
    /* It takes its time over them for as long as this is true. */
    var slow: Bool { get { waits.value } set { waits.value = newValue } }
    private let waits = Kept(false)

    /* The server serves this version no more. */
    var outdated: Bool { get { old.value } set { old.value = newValue } }
    private let old = Kept(false)
    /* HushOS is locked on this phone. */
    var locked: Bool { get { shut.value } set { shut.value = newValue } }
    private let shut = Kept(false)

    static let all = Mutexed()
    final class Mutexed: @unchecked Sendable {
        private let lock = NSLock()
        private var stores: [String: Store] = [:]
        subscript(_ host: String) -> Store? {
            get { lock.withLock { stores[host] } }
            set { lock.withLock { stores[host] = newValue } }
        }
    }
    init() { Self.all[host] = self }
    deinit { try? FileManager.default.removeItem(at: root) }

    var requests: [URLRequest] { lock.withLock { asked } }
    /* The parts it was sent, in the order of their numbers. */
    var parts: [String] { requests.map { $0.url!.lastPathComponent }.sorted() }
    func url(_ part: Int, _ more: String = "") -> String { "https://\(host)/\(more)\(part)" }
    func urls(_ parts: ClosedRange<Int>, _ more: String = "") -> [Int: String] { Dictionary(uniqueKeysWithValues: parts.map { ($0, url($0, more)) }) }

    fileprivate func take(_ request: URLRequest, _ answer: @escaping (Int) -> Void) {
        lock.lock()
        asked.append(request)
        let status = answers(request.url!)
        if status == nil { held.append { answer(200) } }
        lock.unlock()
        if let status { answer(status) }
    }
    func release() { for one in lock.withLock({ defer { held = [] }; return held }) { one() } }

    /* As the app makes it when it starts. */
    func carrier(_ wake: PhotoCarrier.Wake = PhotoCarrier.Wake(), quiet: TimeInterval = 0) -> PhotoCarrier {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [Wire.self]
        return PhotoCarrier(root: root, configuration: configuration, signedIn: { [unowned self] in who }, wake: wake, quiet: quiet, outdated: { [unowned self] in outdated }, locked: { [unowned self] in locked }) { [unowned self] _, _, parts, _ in
            while slow { try await Task.sleep(for: .milliseconds(10)) }
            guard let fresh = try await renews(parts) else { throw URLError(.notConnectedToInternet) }
            return fresh
        }
    }
    func seal(_ id: String, _ parts: ClosedRange<Int>, _ carrier: PhotoCarrier) throws {
        try FileManager.default.createDirectory(at: carrier.directory(for: id), withIntermediateDirectories: true)
        for part in parts { try Data("\(id) \(part)".utf8).write(to: carrier.directory(for: id).appendingPathComponent("part-\(part)")) }
    }
    func left(_ id: String) -> Bool { FileManager.default.fileExists(atPath: root.appendingPathComponent(id).path) }
}

private final class Wire: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    private let lock = NSLock()
    private var stopped = false
    override func startLoading() {
        guard let store = Store.all[request.url!.host()!] else { return }
        // Also from the test: answered on the loading thread, as the system's own loads are.
        store.take(request) { [self, thread = Thread.current] status in
            perform(#selector(answer(_:)), on: thread, with: NSNumber(value: status), waitUntilDone: false, modes: [RunLoop.Mode.common.rawValue])
        }
    }
    @objc private func answer(_ status: NSNumber) {
        // From here on it is answered, and what stops it is its end.
        if lock.withLock({ defer { stopped = true }; return stopped }) { return }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status.intValue, httpVersion: nil, headerFields: ["ETag": "etag \(request.url!.lastPathComponent)"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {
        if lock.withLock({ defer { stopped = true }; return !stopped }) { Store.all[request.url!.host()!]?.stop() }
    }
}

@Suite struct PhotoCarrierTests {
    private func until(_ what: String, _ holds: () async -> Bool) async throws {
        for _ in 0 ..< 400 {
            if await holds() { return }
            try await Task.sleep(for: .milliseconds(25))
        }
        Issue.record("it never came to: \(what)")
    }

    /* Some parts in the middle of a large video. Fails if their etags come in another order, or if a file that was sent stays on the phone. */
    @Test func whatWasSentIsSaidByItsParts() async throws {
        let store = Store(), carrier = store.carrier()
        try store.seal("a", 9 ... 12, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(9 ... 12), mobileData: false, for: "me", asking: {})
        try await until("sent") { await carrier.carried()?["a"] == .sent((9 ... 12).map { "etag \($0)" }) }
        #expect(store.parts == ["10", "11", "12", "9"])
        #expect(try FileManager.default.contentsOfDirectory(atPath: carrier.directory(for: "a").path).filter { $0.hasPrefix("part-") }.isEmpty)
        await carrier.forget("a")
        #expect(await carrier.carried() == [:])
        #expect(!store.left("a"))
    }

    /*
     * The app was closed after the first part, which takes everything from iOS. Fails if the next start doesn't know the upload,
     * sends again what is there already, or leaves the rest unsent.
     */
    @Test func theNextStartGoesOn() async throws {
        let store = Store(), first = store.carrier()
        store.answers = { $0.lastPathComponent == "1" ? 200 : nil }
        try store.seal("a", 1 ... 3, first)
        try await first.carry("a", in: "s", urls: store.urls(1 ... 3), mobileData: true, for: "me", asking: {})
        try await until("one there") { !FileManager.default.fileExists(atPath: first.directory(for: "a").appendingPathComponent("part-1").path) }
        store.answers = { _ in 200 }
        let next = store.carrier()
        try await until("sent") { await next.carried()?["a"] == .sent(["etag 1", "etag 2", "etag 3"]) }
        #expect(store.parts.filter { $0 == "1" }.count == 1)
    }

    /*
     * Parts got through while the app was closed, and iOS tells of them only a moment after the start. Fails if they are sent
     * again before that, if what it never had isn't sent once it is through, or if a start it has nothing to say to waits for good.
     */
    @Test(arguments: ["through", "in time", "started for it", "woken after"]) func whatGotThroughIsHeardOfFirst(_ how: String) async throws {
        let store = Store(), first = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 2, first)
        try await first.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("on their way") { store.requests.count == 2 }
        store.answers = { _ in 200 }
        let turn = try #require(await first.named().first?.split(separator: "|").dropFirst().first), wake = PhotoCarrier.Wake()
        if how == "started for it" { wake.put {} }
        let next = store.carrier(wake, quiet: 100), start = Date(), clock = Kept(start)
        next.now = { clock.value }
        // The app makes the carrier as it starts, before iOS says what it started it for.
        if how == "woken after" { wake.put {} }
        #expect(await next.carried() == ["a": .going])
        await next.use(mobileData: false)
        if ["started for it", "woken after"].contains(how) { clock.value = start.addingTimeInterval(200) }
        #expect(await next.carried() == ["a": .going])
        try await Task.sleep(for: .milliseconds(50))
        #expect(store.requests.count == 2)
        await next.finished("a|\(turn)|1", from: store.url(1), status: 200, etag: "etag 1", error: nil)
        if how == "in time" { clock.value = start.addingTimeInterval(101) } else { await next.allHeard() }
        try await until("sent") { await next.carried()?["a"] == .sent(["etag 1", "etag 2"]) }
        #expect(store.parts == ["1", "2", "2"])
    }

    /*
     * A part failed at the store as iOS says what it sent, and the app is locked, so that nobody asks for it. Fails if it waits
     * for somebody who does.
     */
    @Test(arguments: ["through", "in time"]) func whatHadToWaitGoesByItself(_ how: String) async throws {
        let store = Store(), first = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 1, first)
        try await first.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        store.answers = { _ in 200 }
        let turn = try #require(await first.named().first?.split(separator: "|").dropFirst().first)
        let next = store.carrier(quiet: how == "through" ? 100 : 1)
        await next.finished("a|\(turn)|1", from: store.url(1), status: 403, etag: nil, error: nil)
        #expect(store.requests.count == 1)
        store.renews = { parts in Dictionary(uniqueKeysWithValues: parts.map { ($0, store.url($0, "new/")) }) }
        if how == "through" { await next.allHeard() }
        try await until("sent") { store.requests.count == 2 }
    }

    /*
     * The first parts of a large video are there, and the next are sealed at once, as the same upload. Fails if they wait for what
     * iOS has to say of the first: it never had these, and stops the app with nothing to wake it for.
     */
    @Test func theNextWaveWaitsForNothing() async throws {
        let store = Store(), first = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 1, first)
        try await first.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        let next = store.carrier(quiet: 100)
        #expect(await next.carried() == ["a": .going])
        await next.forget("a")
        try store.seal("a", 2 ... 3, next)
        try await next.carry("a", in: "s", urls: store.urls(2 ... 3), mobileData: false, for: "me", asking: {})
        try await until("the next") { store.parts == ["1", "2", "3"] }
    }

    /*
     * iOS woke the app, forty uploads have to go again, and the server doesn't answer for new addresses. Fails if iOS isn't told
     * in time that the app is through, counted from when it woke it, if the pass isn't told how long it has, or if iOS is asked
     * what it has once for each.
     */
    @Test func oneWakeHasOneEnd() async throws {
        let store = Store(), first = store.carrier()
        store.answers = { _ in nil }
        for id in 1 ... 40 {
            try store.seal("n\(id)", 1 ... 1, first)
            try await first.carry("n\(id)", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        }
        try await until("on their way") { store.requests.count == 40 }
        let names = await first.named(), wake = PhotoCarrier.Wake(), through = Kept<Date?>(nil), until = Kept<Date?>(nil)
        let next = store.carrier(wake, quiet: 100), start = Date()
        (next.limit, next.patience) = (1, 100)
        next.whenHeard = { until.value = $0 }
        wake.put { through.value = Date() }
        store.slow = true
        for name in names { await next.finished(name, from: store.url(1), status: 403, etag: nil, error: nil) }
        #expect(next.asked.withLock { $0 } == 0)
        try await Task.sleep(for: .milliseconds(400))
        await next.allHeard()
        #expect(next.asked.withLock { $0 } == 1)
        #expect(try #require(through.value).timeIntervalSince(start) < 1.35)
        #expect(abs(try #require(until.value).timeIntervalSince(start) - 1) < 0.2)
        store.slow = false
    }

    /* The server serves this version no more, and addresses ran out. Fails if it is asked for new ones all the same, if the upload is given up, or if it doesn't go on once it is served again. */
    @Test func anOldVersionAsksForNoAddress() async throws {
        let store = Store(), carrier = store.carrier(), asked = Kept(0), clock = Kept(Date())
        carrier.now = { clock.value }
        store.outdated = true
        store.answers = { $0.path.contains("new") ? 200 : 403 }
        store.renews = { parts in
            asked.change { $0 += 1 }
            return Dictionary(uniqueKeysWithValues: parts.map { ($0, store.url($0, "new/")) })
        }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("refused") { store.requests.count == 2 }
        for _ in 1 ... 50 {
            clock.change { $0 += 1000 }
            #expect(await carrier.carried() == ["a": .going])
        }
        #expect(asked.value == 0)
        store.outdated = false
        // The last question may only just have gone without its answer.
        try await until("sent") {
            clock.change { $0 += 1000 }
            return await carrier.carried()?["a"] == .sent(["etag 1", "etag 2"])
        }
    }

    /*
     * Its addresses ran out while the phone was away from Wi-Fi. Fails if the upload is given up, or asked about once a part. And
     * where nobody answers the question, it waits and asks again the next time the app is awake; where the server has it no longer, it is lost.
     */
    @Test(arguments: ["fresh", "no answer", "gone"]) func anAddressThatRanOutIsAskedForAnew(answer: String) async throws {
        let store = Store(), carrier = store.carrier()
        let questions = Kept<[[Int]]>([])
        store.answers = { $0.path.contains("new") ? 200 : 403 }
        store.renews = { parts in
            questions.change { $0.append(parts) }
            if answer == "gone" { throw UploadOver() }
            return answer == "fresh" ? Dictionary(uniqueKeysWithValues: parts.map { ($0, store.url($0, "new/")) }) : nil
        }
        try store.seal("a", 1 ... 40, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 40), mobileData: false, for: "me", asking: {})
        switch answer {
        case "fresh": try await until("sent") { if case .sent(let etags) = await carrier.carried()?["a"] { etags.count == 40 } else { false } }
        case "gone": try await until("lost") { await carrier.carried()?["a"] == .lost([:]) }
        default:
            try await until("asked") { !questions.value.isEmpty && store.requests.count == 40 }
            try await Task.sleep(for: .milliseconds(200))
            #expect(questions.value.count == 1, "each part that failed asks again")
            // The app asks what became of them every few seconds. The server isn't asked each time, and less often the longer it is away.
            let later = Kept<TimeInterval>(0)
            carrier.now = { Date().addingTimeInterval(later.value) }
            for (seconds, asked) in [(0, 1), (20, 2), (35, 2), (60, 3), (3600, 4)] {
                later.value = TimeInterval(seconds)
                for _ in 0 ..< 5 {
                    #expect(await carrier.carried()?["a"] == .going)
                    try await Task.sleep(for: .milliseconds(10))
                }
                #expect(questions.value.count == asked, "after \(seconds) seconds")
            }
        }
        // One question for all of them.
        #expect(questions.value.first == Array(1 ... 40))
        if answer != "no answer" { #expect(questions.value.count == 1) }
    }

    /* An address that is refused for good ends the upload, and what is there of it is said. */
    @Test func anAddressThatIsRefusedForGoodEnds() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { $0.lastPathComponent == "2" ? 200 : 403 }
        store.renews = { parts in Dictionary(uniqueKeysWithValues: parts.map { ($0, store.url($0)) }) }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("lost") { await carrier.carried()?["a"] == .lost([2: "etag 2"]) }
        #expect(store.parts.count { $0 == "1" } <= QueuePause.limit + 2)
    }

    /*
     * The person turns mobile data off while a part is on its way over it. Fails if that one goes on, if what follows may use
     * mobile data, or if a part that is there already is sent again.
     */
    @Test func mobileDataIsTakenBackAtOnce() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { $0.lastPathComponent == "1" ? 200 : nil }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: true, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 2 && !FileManager.default.fileExists(atPath: carrier.directory(for: "a").appendingPathComponent("part-1").path) }
        #expect(store.requests.allSatisfy { $0.allowsCellularAccess && $0.allowsExpensiveNetworkAccess && $0.allowsConstrainedNetworkAccess })
        await carrier.use(mobileData: false)
        try await until("asked again") { store.requests.count == 3 }
        try await until("stopped") { store.stopped == 1 }
        let again = try #require(store.requests.last)
        #expect(again.url?.lastPathComponent == "2")
        #expect(!again.allowsCellularAccess && !again.allowsExpensiveNetworkAccess && !again.allowsConstrainedNetworkAccess)
        store.release()
        try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1", "etag 2"]) }
    }

    /*
     * A sign-out, and somebody else signs in. Fails if anything of the first account is still sent or left on the phone, if what
     * was sealed for it is taken after that, or if the other's goes with it.
     */
    @Test func aSignOutTakesWhatIsOnItsWay() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        for id in ["a", "b"] { try store.seal(id, 1 ... 1, carrier) }
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        // Her session is no longer in use from the moment she signs out.
        store.who = nil
        await carrier.end()
        #expect(!store.left("a"))
        #expect(!store.left("b"), "sealed, and never given")
        try store.seal("b", 1 ... 1, carrier)
        await #expect(throws: SessionOver.self) { try await carrier.carry("b", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {}) }
        store.who = "her"
        // The app clears the queue once more as another account comes in, which is signed in by then.
        await carrier.end()
        try store.seal("b", 1 ... 1, carrier)
        await #expect(throws: SessionOver.self) { try await carrier.carry("b", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "another", asking: {}) }
        try await carrier.carry("b", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "her", asking: {})
        #expect(await carrier.carried() == ["b": .going])

        // Her sign-out came while the app wasn't running.
        store.who = "me again"
        let next = store.carrier()
        #expect(await next.carried() == [:])
        #expect(!store.left("b"))
    }

    /*
     * The server refused the session, and until it says otherwise nothing goes out under it. Fails if a part is sent or asked about
     * meanwhile, if anything is lost by it, or if it doesn't go on after that.
     */
    @Test func aSuspendedSessionSendsNothing() async throws {
        let store = Store(), first = store.carrier()
        let questions = Kept(0)
        store.answers = { _ in nil }
        store.renews = { _ in questions.change { $0 += 1 }; return nil }
        try store.seal("a", 1 ... 2, first)
        try await first.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 2 }
        store.who = nil
        // One is on its way for days without an end to hear of, and the other's is heard.
        let names = await first.named()
        await first.stopOthers()
        try await until("stopped") { store.stopped == 2 }
        for name in names { await first.finished(name, from: store.url(Int(name.suffix(1))!), status: 403, etag: nil, error: nil) }
        let next = store.carrier()
        #expect(await next.carried() == ["a": .going])
        try await Task.sleep(for: .milliseconds(100))
        #expect(store.requests.count == 2 && questions.value == 0)
        store.who = "me"
        _ = await next.carried()
        try await until("asked") { questions.value == 1 }
    }

    /*
     * Another account signed in and took the files of the one before with it, but iOS still has the parts. Fails if they go on: at
     * the next sign-out, or, where the app wasn't there for it, as the new account asks what is on its way.
     */
    @Test(arguments: [true, false]) func partsNobodyKnowsOfAreStopped(ends: Bool) async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 2 }
        carrier.forgetRows()
        try FileManager.default.removeItem(at: store.root)
        store.who = "her"
        if ends { await carrier.end() } else { #expect(await carrier.carried() == [:]) }
        try await until("stopped") { store.stopped == 2 }
    }

    /* The session is refused, or another takes its place, while iOS sends in the background. Fails if the part heard of next doesn't stop the others, or if what is there is lost. */
    @Test(arguments: [nil, "another"]) func aPartHeardOfUnderAnotherSessionStopsTheRest(who: String?) async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 2 }
        let first = try #require(await carrier.named().first { $0.hasSuffix("|1") })
        store.who = who
        await carrier.finished(first, from: store.url(1), status: 200, etag: "etag 1", error: nil)
        try await until("stopped") { store.stopped == 2 }
        store.who = "me"
        store.answers = { _ in 200 }
        try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1", "etag 2"]) }
        #expect(store.parts == ["1", "2", "2"])
    }

    /*
     * The next parts of a video are given under the same id while the server still thinks about addresses for the last ones. Fails
     * if its answer to those is taken for the new ones.
     */
    @Test func anOldAnswerOnAddressesSaysNothingOfTheNextParts() async throws {
        let store = Store(), carrier = store.carrier(), asked = Kept(0)
        store.slow = true
        store.answers = { $0.path.contains("old") ? 403 : 200 }
        store.renews = { _ in asked.change { $0 += 1 }; throw UploadOver() }
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1, "old/"), mobileData: false, for: "me", asking: {})
        try await until("refused") { store.requests.count == 1 }
        try await Task.sleep(for: .milliseconds(100))
        await carrier.forget("a")
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1"]) }
        store.slow = false
        try await until("answered") { asked.value == 1 }
        try await Task.sleep(for: .milliseconds(100))
        #expect(await carrier.carried()?["a"] == .sent(["etag 1"]))
    }

    /*
     * With mobile data allowed, a part that is on its way goes on as it is, and one that waited for Wi-Fi goes at once.
     */
    @Test func mobileDataAllowedStopsNothingThatIsOnItsWay() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        carrier.underWay = { $0.originalRequest?.url?.lastPathComponent == "1" }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 2 }
        await carrier.use(mobileData: true)
        try await until("given anew") { store.requests.count == 3 && store.stopped == 1 }
        #expect(store.requests[2].url?.lastPathComponent == "2" && store.requests[2].allowsCellularAccess)
        // The one that was stopped says so by then: nothing goes a third time for it.
        #expect(await carrier.carried() == ["a": .going])
        try await Task.sleep(for: .milliseconds(100))
        store.release()
        try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1", "etag 2"]) }
        #expect(store.requests.count == 3)
    }

    /*
     * Behind the app's lock a part into a family's folder waits for the unlock before it is sent again or asked an address
     * for; one into the own drive goes on.
     */
    @Test(arguments: [500, 403], [true, false]) func aFamilysPartsAreNotSentAgainBehindTheLock(status: Int, family: Bool) async throws {
        let store = Store(), carrier = store.carrier()
        let questions = Kept(0)
        store.answers = { $0.path.contains("new") ? 200 : status }
        store.renews = { parts in
            questions.change { $0 += 1 }
            return Dictionary(uniqueKeysWithValues: parts.map { ($0, store.url($0, "new/")) })
        }
        store.locked = true
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", family: family, urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("sent once") { store.requests.count >= 1 }
        try await Task.sleep(for: .milliseconds(200))
        let waits = await carrier.named().isEmpty && store.requests.count == 1 && questions.value == 0
        #expect(waits == family)
        store.locked = false
        if status == 500 { store.answers = { _ in 200 } }
        guard family else { return }
        try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1"]) }
    }

    /* The app locks while new addresses are asked for, of which one answer gives only some. Fails if the next question still goes out. */
    @Test func aFamilysAddressesAreNotAskedForBehindTheLock() async throws {
        let store = Store(), carrier = store.carrier()
        let questions = Kept(0)
        store.answers = { $0.path.contains("new") ? 200 : 403 }
        store.renews = { parts in
            questions.change { $0 += 1 }
            if questions.value == 1 { store.locked = true }
            return [parts[0]: store.url(parts[0], "new/")]
        }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", family: true, urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("locked") { store.locked }
        try await Task.sleep(for: .milliseconds(200))
        #expect(questions.value == 1)
        store.locked = false
        try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1", "etag 2"]) }
    }

    /* The person turns mobile data off as the next photo is being handed over. Fails if that one still goes over it. */
    @Test func mobileDataTakenBackCountsForTheNextToo() async throws {
        let store = Store(), carrier = store.carrier()
        try store.seal("a", 1 ... 1, carrier)
        await carrier.use(mobileData: false)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: true, for: "me", asking: {})
        // Heard of, not only asked for: what is still on its way as the word changes goes again, and would be counted here.
        try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1"]) }
        #expect(!store.requests[0].allowsCellularAccess)
        await carrier.use(mobileData: true)
        try store.seal("b", 1 ... 1, carrier)
        try await carrier.carry("b", in: "s", urls: store.urls(1 ... 1), mobileData: true, for: "me", asking: {})
        try await until("sent") { await carrier.carried()?["b"] == .sent(["etag 1"]) }
        #expect(store.requests.count == 2 && store.requests[1].allowsCellularAccess)

        // The next account hasn't said anything of it.
        await carrier.use(mobileData: false)
        await carrier.end()
        store.who = "her"
        try store.seal("c", 1 ... 1, carrier)
        try await carrier.carry("c", in: "s", urls: store.urls(1 ... 1), mobileData: true, for: "her", asking: {})
        try await until("on its way") { store.requests.count == 3 }
        #expect(store.requests[2].allowsCellularAccess)
    }

    /* Mobile data is turned off before the app asked what became of an earlier start's uploads. Fails if they go over it, or if the next start goes by the old word. */
    @Test func mobileDataTakenBackCountsForWhatIsReadLater() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: true, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        carrier.forgetRows()
        await carrier.use(mobileData: false)
        try await until("asked again") { store.requests.count == 2 && store.stopped == 1 }
        #expect(await carrier.carried() == ["a": .going])
        try await until("asked again") { store.requests.count == 2 && store.stopped == 1 }
        #expect(!store.requests[1].allowsCellularAccess)
        // And so the next start reads it.
        let next = store.carrier()
        _ = await next.carried()
        try await until("asked again") { store.requests.count == 3 }
        #expect(!store.requests[2].allowsCellularAccess)
    }

    /* The session is replaced as iOS is given the parts of a video, one after the other. Fails if one is given after that, or if those before it go on. */
    @Test(arguments: [5, 12]) func aSessionThatMovesBetweenTwoPartsStopsThemAll(looks: Int) async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 10, carrier)
        // One look as they are taken, one before the first is given, one for each.
        store.moves = Store.Moves(after: looks)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 10), mobileData: false, for: "me", asking: {})
        try await until("stopped") { await carrier.named().isEmpty }
        #expect(store.requests.count <= looks - 2)
        store.moves = nil
        #expect(await carrier.carried() == ["a": .going], "it goes on once its session is good again")
    }

    /* Another process signs somebody else in while the app asks what became of its parts. Fails if those on their way go on. */
    @Test(arguments: 1 ... 3) func aSessionReplacedAsItIsAskedStopsWhatIsOnItsWay(looks: Int) async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        store.moves = Store.Moves(after: looks)
        _ = await carrier.carried()
        try await until("stopped") { await carrier.named().isEmpty }
    }

    /* What was on its way can't be read as the person turns mobile data off. Fails if it goes over it once it can, or at the next start. */
    @Test(arguments: [false, true]) func mobileDataTakenBackCountsForWhatCouldntBeRead(restarts: Bool) async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: true, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        carrier.forgetRows()
        let list = carrier.directory(for: "a").appendingPathComponent("carried.json").path
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: list)
        await carrier.use(mobileData: false)
        if restarts {
            // It never could be read in that process.
            #expect(await carrier.carried() == ["a": .going])
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: list)
        } else {
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: list)
            #expect(await carrier.carried() == ["a": .going])
            try await until("asked again") { store.requests.count == 2 }
            #expect(!store.requests[1].allowsCellularAccess)
        }
        let before = store.requests.count, next = store.carrier()
        _ = await next.carried()
        try await until("asked again") { store.requests.count == before + 1 }
        #expect(!store.requests[before].allowsCellularAccess)
    }

    /* The app starts anew. Fails if it forgets that the person allows mobile data, also where only the upload said so, or if the next account goes by their word. */
    @Test(arguments: [true, false]) func mobileDataStaysAllowed(said: Bool) async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        if said { await carrier.use(mobileData: true) }
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: true, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        let next = store.carrier()
        #expect(await next.carried() == ["a": .going])
        try await until("asked again") { store.requests.count == 2 }
        #expect(store.requests[1].allowsCellularAccess)
        await next.end()
        #expect(try FileManager.default.contentsOfDirectory(atPath: store.root.path).isEmpty)
    }

    /* Every part is there, and just then what was given can't be read, or not even what there is. Fails if it is called lost, and so given up at the server. */
    @Test(arguments: [true, false]) func whatCantBeReadIsNotLost(its: Bool) async throws {
        let store = Store(), carrier = store.carrier()
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1"]) }
        let path = its ? carrier.directory(for: "a").appendingPathComponent("carried.json").path : store.root.path
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: path)
        let next = store.carrier(), said = await next.carried()
        try FileManager.default.setAttributes([.posixPermissions: its ? 0o600 : 0o700], ofItemAtPath: path)
        #expect(said == (its ? ["a": .going] : nil))
        #expect(await next.carried() == ["a": .sent(["etag 1"])])
    }

    /* Another process signs somebody else in while iOS says what it has. Fails if the parts of the one before go on, also where the phone can't say what it has. */
    @Test(arguments: [true, false]) func aSessionReplacedAsIOSAnswersStopsWhatIsOnItsWay(readable: Bool) async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        if readable {
            carrier.whileListed = { store.who = "her" }
            await carrier.stopOthers()
        } else {
            store.who = "her"
            try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: store.root.path)
            #expect(await carrier.carried() == nil)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: store.root.path)
        }
        try await until("stopped") { await carrier.named().isEmpty }
    }

    /*
     * New addresses for five parts take three questions, two at a time. Meanwhile the session is replaced, an update is owed, or the
     * upload is let go of. Fails if the next question goes out all the same, or if parts that only wait for the update count as lost.
     */
    @Test(arguments: ["all", "session", "update", "let go of"]) func eachQuestionForAddressesIsAskedAnew(_ it: String) async throws {
        let store = Store(), carrier = store.carrier(), asked = Kept<[Int]>([]), clock = Kept(Date())
        carrier.now = { clock.value }
        store.answers = { $0.path.contains("old") ? 403 : 200 }
        store.renews = { parts in
            asked.change { $0.append(parts[0]) }
            if it == "session" { store.who = "her" }
            if it == "update" { store.outdated = true }
            if it == "let go of" { await carrier.forget("a") }
            return Dictionary(uniqueKeysWithValues: parts.prefix(2).map { ($0, store.url($0, "new/")) })
        }
        try store.seal("a", 1 ... 5, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 5, "old/"), mobileData: false, for: "me", asking: {})
        if it == "all" {
            try await until("sent") { await carrier.carried()?["a"] == .sent((1 ... 5).map { "etag \($0)" }) }
            #expect(asked.value == [1, 3, 5])
            return
        }
        try await until("asked") { !asked.value.isEmpty }
        try await Task.sleep(for: .milliseconds(200))
        #expect(asked.value == [1])
        guard it == "update" else { return }
        #expect(await carrier.carried() == ["a": .going])
        (store.outdated, store.renews) = (false, { parts in Dictionary(uniqueKeysWithValues: parts.map { ($0, store.url($0, "new/")) }) })
        try await until("sent") {
            clock.change { $0 += 1000 }
            return await carrier.carried()?["a"] == .sent((1 ... 5).map { "etag \($0)" })
        }
    }

    /* One part's file is gone. Fails if the others still go up, for an upload that is given up. */
    @Test func whatIsLostIsNotSentOn() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        #expect(await carrier.named().isEmpty || store.stopped == 1)
        try await until("stopped") { await carrier.named().isEmpty }
        #expect(await carrier.carried() == ["a": .lost([:])])
    }

    /* Two uploads need new addresses, and one is let go of while the other is asked about. Fails if the server is asked for it all the same, which would hold its room there. */
    @Test func nobodyAsksForWhatWasLetGoOf() async throws {
        let store = Store(), carrier = store.carrier(), asked = Kept<[[Int]]>([])
        store.slow = true
        store.answers = { $0.path.contains("old") ? 403 : nil }
        store.renews = { parts in asked.change { $0.append(parts) }; return Dictionary(uniqueKeysWithValues: parts.map { ($0, store.url($0)) }) }
        for (n, id) in [(1, "a"), (2, "b"), (3, "c")] {
            try store.seal(id, n ... n, carrier)
            try await carrier.carry(id, in: "s", urls: store.urls(n ... n, "old/"), mobileData: false, for: "me", asking: {})
            try await until("refused") { store.requests.count == n }
            try await Task.sleep(for: .milliseconds(50))
        }
        await carrier.forget("b")
        store.slow = false
        try await until("on their way") { store.requests.count == 5 }
        #expect(asked.value == [[1], [3]])
    }

    /* The server refuses the session as it is asked for new addresses. Fails if what iOS has of other photos goes on. */
    @Test func aQuestionThatIsRefusedStopsTheRest() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { $0.path.contains("old") ? 403 : nil }
        store.renews = { _ in store.who = nil; return nil }
        for id in ["a", "b"] { try store.seal(id, 1 ... 1, carrier) }
        try await carrier.carry("b", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1, "old/"), mobileData: false, for: "me", asking: {})
        try await until("stopped") { store.stopped == 1 }
        #expect(await carrier.carried() == ["a": .going, "b": .going])
    }

    /*
     * The server is slow to give new addresses. Fails if what the store says of other parts waits for it, or if iOS puts the app to
     * sleep before the answer, or is never told that the app is through.
     */
    @Test func aSlowServerHoldsUpNothingElse() async throws {
        let store = Store(), wake = PhotoCarrier.Wake(), carrier = store.carrier(wake)
        store.slow = true
        store.answers = { $0.path.contains("old") ? 403 : 200 }
        store.renews = { parts in Dictionary(uniqueKeysWithValues: parts.map { ($0, store.url($0)) }) }
        for id in ["a", "b"] { try store.seal(id, 1 ... 1, carrier) }
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1, "old/"), mobileData: false, for: "me", asking: {})
        try await until("refused") { store.requests.count == 1 }
        try await Task.sleep(for: .milliseconds(100))
        try await carrier.carry("b", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("b sent") { await carrier.carried() == ["a": .going, "b": .sent(["etag 1"])] }
        let said = Kept(0)
        wake.put { said.change { $0 += 1 } }
        async let first: Void = carrier.allHeard()
        try await Task.sleep(for: .milliseconds(200))
        #expect(said.value == 0)
        store.slow = false
        await first
        #expect(said.value == 1)
        try await until("a sent") { await carrier.carried()?["a"] == .sent(["etag 1"]) }

        try store.seal("c", 1 ... 1, carrier)
        store.slow = true
        carrier.patience = 0.2
        try await carrier.carry("c", in: "s", urls: store.urls(1 ... 1, "old/"), mobileData: false, for: "me", asking: {})
        try await until("refused") { store.requests.count == 4 }
        try await Task.sleep(for: .milliseconds(100))
        wake.put { said.change { $0 += 1 } }
        await carrier.allHeard()
        #expect(said.value == 2)
        store.slow = false
    }

    /* The phone is full, and what the store said of a part can't be written down. Fails if its file goes all the same: the next start would have to seal everything anew. */
    @Test func aPartThatCouldntBeNotedIsKept() async throws {
        let store = Store(), carrier = store.carrier()
        try store.seal("a", 1 ... 1, carrier)
        store.answers = { _ in nil }
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        carrier.store = { _, _ in throw CocoaError(.fileWriteOutOfSpace) }
        store.release()
        try await until("there") { await carrier.carried()?["a"] == .sent(["etag 1"]) }
        store.answers = { _ in 200 }
        let next = store.carrier()
        try await until("sent") { await next.carried()?["a"] == .sent(["etag 1"]) }
        #expect(store.requests.count == 2)
    }

    /* The app asks what became of an upload just as it is let go of. Fails if it is taken up again, and stays. */
    @Test func whatIsLetGoOfStaysAway() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        for n in 0 ..< 40 {
            let id = "\(n)"
            try store.seal(id, 1 ... 3, carrier)
            try await carrier.carry(id, in: "s", urls: store.urls(1 ... 3), mobileData: false, for: "me", asking: {})
            async let asked = carrier.carried()
            async let gone: Void = carrier.forget(id)
            _ = await (asked, gone)
            #expect(!store.left(id))
        }
        #expect(await carrier.carried() == [:])
    }

    /* The phone can't write down that mobile data was turned off. Fails if the next start sends over it by what is written there. */
    @Test func mobileDataThatCantBeTakenBackIsNotUsed() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: true, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 2 }
        carrier.store = { _, _ in throw CocoaError(.fileWriteOutOfSpace) }
        await carrier.use(mobileData: false)
        try await until("asked again") { store.requests.count == 4 }
        #expect(await store.carrier().carried() == ["a": .going])
        try await until("asked again") { store.requests.count == 6 }
        #expect(store.requests[2...].allSatisfy { !$0.allowsCellularAccess })
    }

    /* The next parts of a video, given under the same id. Fails if what the store still says of the last ones is taken for theirs. */
    @Test func anOldAnswerSaysNothingOfTheNextParts() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        try await until("on its way") { store.requests.count == 1 }
        let old = try #require(await carrier.named().first)
        await carrier.forget("a")
        try store.seal("a", 1 ... 1, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        await carrier.finished(old, from: store.url(1), status: 200, etag: "old", error: nil)
        #expect(await carrier.carried()?["a"] == .going)
    }

    /* Sealed, and the app was stopped before iOS had it. Fails if nobody hears of it: its files would stay for good. */
    @Test func whatWasNeverGivenIsLost() async throws {
        let store = Store()
        try store.seal("a", 1 ... 1, store.carrier())
        let next = store.carrier()
        #expect(await next.carried() == ["a": .lost([:])])
    }

    /* iOS woke the app. Fails if it is told that the app is through before what it had to say was dealt with. */
    @Test func iOSIsToldLast() async throws {
        let store = Store(), wake = PhotoCarrier.Wake(), carrier = store.carrier(wake)
        nonisolated(unsafe) var said: [String] = []
        carrier.whenHeard = { _ in
            try? await Task.sleep(for: .milliseconds(50))
            said.append("heard")
        }
        wake.put { said.append("done") }
        await carrier.allHeard()
        #expect(said == ["heard", "done"])
        await carrier.allHeard()
        #expect(said == ["heard", "done", "heard"])
    }

    /* iOS wakes the app once more while it still deals with the last time. Fails if it never hears that the app is through with one of them. */
    @Test func iOSHearsOfEachWake() async throws {
        let store = Store(), wake = PhotoCarrier.Wake(), carrier = store.carrier(wake), said = Kept<[String]>([])
        carrier.whenHeard = { _ in try? await Task.sleep(for: .milliseconds(100)) }
        wake.put { said.change { $0.append("first") } }
        async let first: Void = carrier.allHeard()
        try await Task.sleep(for: .milliseconds(30))
        wake.put { said.change { $0.append("second") } }
        await first
        #expect(said.value == ["first"])
        await carrier.allHeard()
        #expect(said.value == ["first", "second"])
        wake.put { said.change { $0.append("third") } }
        wake.put { said.change { $0.append("fourth") } }
        await carrier.allHeard()
        #expect(said.value.count == 4)
    }

    /* iOS wakes the app twice before it is through. Fails if the first wake waits as long as the second may: iOS gave it its time long before. */
    @Test func theFirstWakeSaysHowLong() async throws {
        let store = Store(), wake = PhotoCarrier.Wake(), carrier = store.carrier(wake, quiet: 5), ends = Kept<[Date]>([]), said = Kept(0)
        carrier.whenHeard = { until in ends.change { $0.append(until) } }
        let first = Date()
        wake.put { said.change { $0 += 1 } }
        try await Task.sleep(for: .milliseconds(600))
        wake.put { said.change { $0 += 1 } }
        await carrier.allHeard()
        #expect(said.value == 2)
        #expect(try #require(ends.value.first) < first.addingTimeInterval(carrier.limit + 0.5))
        // Of both nothing is left for the next.
        try await Task.sleep(for: .milliseconds(600))
        let third = Date()
        wake.put {}
        await carrier.allHeard()
        #expect(try #require(ends.value.last) >= third.addingTimeInterval(carrier.limit))
    }

    /* The addresses of a part ran out, and the app is locked by then, or the pass that gave it was stopped. Fails if nobody asks for new ones: what iOS has goes on. */
    @Test func newAddressesComeBehindTheLock() async throws {
        let store = Store(), carrier = store.carrier(), asked = Kept(0), online = Kept(false)
        store.answers = { $0.path.contains("new") ? 200 : 403 }
        store.renews = { parts in
            asked.change { $0 += 1 }
            try BackupTurn.current?.mayWork()
            return online.value ? store.urls(parts[0] ... parts[parts.count - 1], "new/") : nil
        }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("nobody answered") { asked.value == 1 }
        try await Task.sleep(for: .milliseconds(100))
        // Asked once more by a pass that wants to know what became of them.
        online.value = true
        carrier.now = { Date(timeIntervalSinceNow: 60) }
        try await BackupTurn.$current.withValue(BackupTurn { throw SessionOver(locked: true) }) {
            try await until("sent") { await carrier.carried()?["a"] == .sent(["etag 1", "etag 2"]) }
        }
    }

    /*
     * The app still runs off the screen as the last part gets through: iOS doesn't wake it for that, and has nothing left to wake
     * it for. Fails if nobody makes the next wave, or if each part before the last calls for one.
     */
    @Test func theLastPartIsHeardOf() async throws {
        let store = Store(), carrier = store.carrier(), heard = Kept(0)
        store.answers = { _ in nil }
        carrier.whenHeard = { _ in heard.change { $0 += 1 } }
        try store.seal("a", 1 ... 2, carrier)
        try await carrier.carry("a", in: "s", urls: store.urls(1 ... 2), mobileData: false, for: "me", asking: {})
        try await until("on their way") { store.requests.count == 2 }
        store.answers = { _ in 200 }
        try store.seal("b", 3 ... 3, carrier)
        try await carrier.carry("b", in: "s", urls: store.urls(3 ... 3), mobileData: false, for: "me", asking: {})
        try await until("one through") { await carrier.carried()?["b"] == .sent(["etag 3"]) }
        try await Task.sleep(for: .milliseconds(100))
        #expect(heard.value == 0)
        store.release()
        try await until("the last") { heard.value == 1 }
        try await Task.sleep(for: .milliseconds(100))
        #expect(heard.value == 1)
    }

    /* Forty uploads change their network, and are let go of. Fails if iOS is asked what it has once for each: that is most of the time it gives the app. */
    @Test func oneLookAtWhatIOSHasDoesForAll() async throws {
        let store = Store(), carrier = store.carrier()
        store.answers = { _ in nil }
        for id in 1 ... 40 {
            try store.seal("n\(id)", 1 ... 1, carrier)
            try await carrier.carry("n\(id)", in: "s", urls: store.urls(1 ... 1), mobileData: false, for: "me", asking: {})
        }
        try await until("on their way") { store.requests.count == 40 }
        var before = carrier.asked.withLock { $0 }
        await carrier.use(mobileData: true)
        #expect(carrier.asked.withLock { $0 } - before <= 2)
        try await until("anew") { store.requests.count == 80 }
        before = carrier.asked.withLock { $0 }
        await carrier.end()
        try await until("stopped") { store.stopped == 80 }
        // Each says that it was stopped.
        try await Task.sleep(for: .milliseconds(100))
        #expect(carrier.asked.withLock { $0 } - before <= 2)
        #expect(await carrier.carried() == [:])
    }

    /* Fails if a phone on power counts as low, one that doesn't say does, or one at a fifth doesn't. */
    @Test func aLowBatteryIsOneThatIsUsed() {
        #expect(BatteryState(level: 0.2).low)
        #expect(!BatteryState(level: 0.21).low)
        #expect(!BatteryState(level: 0.05, plugged: true).low && BatteryState(level: 0.05, plugged: true).charging)
        #expect(!BatteryState(level: -1).low)
    }
}
