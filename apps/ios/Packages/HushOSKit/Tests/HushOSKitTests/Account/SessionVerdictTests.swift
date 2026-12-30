import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What the server said of a session, shared by the app and its extensions, and the app's question whether the one in use still
 * stands (SessionWatch). Each fails on its defect.
 */
extension OnFakeDrive {
    @Suite struct SessionVerdictTests {
        private static func session(_ token: String = "a") -> SharedKeychain.Session { .init(origin: "https://hushos.test", token: token, userId: "u1") }

        private func shared<T>(_ body: () async throws -> T) async rethrows -> T {
            let home = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
            defer { try? FileManager.default.removeItem(at: home) }
            return try await SessionVerdicts.$home.withValue(home) { try await body() }
        }

        /*
         * The app last heard the session is good; then one of its extensions asks for a folder and gets a 401. The session is
         * suspended for every process: nothing opens under it, and the app's own vault, already made, sends nothing more.
         * Another session of the same account is another matter. Fails if the 401 stays with whoever heard it.
         */
        @Test func aRefusalAnExtensionHearsSuspendsTheSessionForTheAppToo() async throws {
            try await shared {
                let server = try FakeDrive()
                let vault = try await AttributesTests().readyVault(server)
                SessionVerdicts.record(.good, server.session)
                #expect(SharedKeychain.inUse(server.session) == server.session)
                var asked = 0
                server.onRequest = { _ in asked += 1 }
                server.intercept = { _, _, _ in (401, ["message": "Sign in to HushOS to see your files."]) }
                await #expect(throws: DriveAPIError.self) { _ = try await vault.listChildren(of: server.a) }
                #expect(SessionVerdicts.of(server.session) == .suspended && SharedKeychain.inUse(server.session) == nil)
                server.intercept = nil
                await #expect(throws: DriveAPIError.self) { _ = try await vault.createFolder(in: server.a, name: "New") }
                #expect(asked == 1, "a request went out under a suspended session")
                #expect(SharedKeychain.inUse(Self.session("next")) != nil)
            }
        }

        /*
         * A 401 is written, and gone again before anybody here looks: another process asked, and lifted it. In its place a folder that can
         * be written to and not looked into. Fails if it stands in this process then, where nobody would lift it.
         */
        @Test func aSuspensionThatWasWrittenIsntKeptHereToo() async throws {
            try await shared {
                let session = Self.session("written"), home = try #require(SessionVerdicts.home)
                try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
                try FileManager.default.setAttributes([.posixPermissions: 0o300], ofItemAtPath: home.path)
                defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: home.path) }
                SessionVerdicts.suspend(session)
                #expect(StandingNoes.of(session).suspensions.isEmpty)
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: home.path)
                #expect(SessionVerdicts.of(session) == .suspended)
            }
        }

        /* The session route as a server (or what is in front of it) answers: the host names what it says. */
        final class Route: URLProtocol {
            nonisolated(unsafe) static var meanwhile: (() -> Void)?
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                Self.meanwhile?()
                let host = request.url?.host() ?? ""
                if host.hasPrefix("silent") { return }
                let body = host.hasPrefix("good") ? #"{"user":{"id":"u1","name":"Maya","email":"maya@example.com"}}"# : host.hasPrefix("removed") ? #"{"user":null,"removed":true}"# : #"{"user":null}"#
                client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        private func ask(_ host: String, within: TimeInterval = 20) async -> (SharedKeychain.Session, Auth.SessionCheck?) {
            let session = SharedKeychain.Session(origin: "https://\(host).test", token: "t", userId: "u1")
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [Route.self]
            return (session, try? await Auth.checkSession(session, within: within, transport: configuration))
        }

        /*
         * An access gateway in front of the server answered a request with a 401: the session route then says the session is fine,
         * and it is in use again. The route's "ended" and "removed" are final, whatever is heard after. Without an
         * answer it stays suspended. Fails if any 401 is final (a gateway's signed people out for good), or if the route's word isn't.
         */
        @Test func onlyTheSessionRouteDecidesAndItsGoodAnswerLiftsA401() async throws {
            await shared {
                for (host, verdict) in [("good", SessionVerdict.good), ("ended", .ended), ("removed", .removed), ("silent", .suspended)] {
                    let session = SharedKeychain.Session(origin: "https://\(host).test", token: "t", userId: "u1")
                    SessionVerdicts.heard(403, session)
                    #expect(SessionVerdicts.of(session) == nil)
                    SessionVerdicts.heard(401, session)
                    SessionVerdicts.heard(401, session)
                    #expect(SessionVerdicts.of(session) == .suspended)
                    _ = await ask(host, within: host == "silent" ? 0.3 : 20)
                    #expect(SessionVerdicts.of(session) == verdict, "after \(host)")
                    if verdict == .ended || verdict == .removed {
                        SessionVerdicts.record(.good, session)
                        SessionVerdicts.suspend(session)
                        #expect(SessionVerdicts.of(session) == verdict)
                    }
                }
            }
        }

        /* A 401 that comes while the route's answer is on its way is newer than it: the session stays suspended until it is asked again. */
        @Test func a401HeardWhileTheAnswerIsOnItsWayStands() async throws {
            await shared {
                let session = SharedKeychain.Session(origin: "https://good.test", token: "t", userId: "u1")
                SessionVerdicts.suspend(session)
                // The stub runs outside this test's folder: noted into it by hand.
                let home = SessionVerdicts.home
                Route.meanwhile = { SessionVerdicts.$home.withValue(home) { SessionVerdicts.suspend(session) } }
                _ = await ask("good")
                Route.meanwhile = nil
                #expect(SessionVerdicts.of(session) == .suspended)
                _ = await ask("good")
                #expect(SessionVerdicts.of(session) == .good)
            }
        }

        /*
         * A file kept on this phone has come down, and the session is suspended before it is put together: nothing of it is written and
         * nothing is recorded, though this process's vault was made while it was good and no request is left to make. Lifted, it
         * lands. Fails if only the keychain's token is compared (Files heard the refusal, the queue kept the file all the same).
         */
        @Test func aKeepThatCameDownIsNotWrittenUnderASuspendedSession() async throws {
            try await shared {
                let home = FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)
                try await Offline.$home.withValue(home) {
                    let server = try FakeDrive()
                    let vault = try await AttributesTests().readyVault(server)
                    let item = try #require(await vault.item(server.f))
                    let plan = KeepPlan(nodeId: item.id, versionId: try #require(item.node.currentVersion?.id), name: item.name, chunkCount: 1, ranges: [:], url: "")
                    // What the background session left: the file's one piece.
                    let words = Data("ten bytes.".utf8)
                    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
                    try chunkEncrypt(content: try await vault.openVersion(item).content, index: 0, plaintext: words).write(to: home.appendingPathComponent("chunk-0"))
                    // Files were kept here before: the kept key is there, and no server is asked for it.
                    let accountKey = try randomBytes(length: 32)
                    await vault.adopt(accountKey: accountKey)
                    _ = try KeptStore(userId: server.session.userId).makeKey(accountKey: accountKey, served: try settingsKeyCreate(userId: server.session.userId, accountKey: accountKey).envelope)
                    try await vault.startKept()
                    SessionVerdicts.suspend(server.session)
                    await #expect(throws: DriveAPIError.self) { try await vault.assembleKeep(plan, from: home) { true } }
                    #expect(Offline.entries().isEmpty && !FileManager.default.fileExists(atPath: KeptStore.root().appendingPathComponent("drives").path))
                    SessionVerdicts.lift(SessionVerdicts.suspensions(server.session), server.session)
                    try await vault.assembleKeep(plan, from: home) { true }
                    #expect(Offline.entries().map(\.id) == [item.id] && Offline.entries().first.flatMap(Offline.bytes) == words)
                }
            }
        }

        // MARK: A launch

        private static let anna = SessionUser(id: "a", name: "Anna", email: "anna@example.com", credentialVersion: 1, role: "member")

        /*
         * The app starts asking about Anna's session; Ben signs in from Files before the answer comes. What was asked of Anna decides
         * nothing: Ben's session is looked at, and opened as Ben's. Fails if Anna's answer is acted on (Ben's files and keys were
         * wiped as another account's).
         */
        @Test @MainActor func anAnswerAboutTheLastSessionNeverDecidesForTheOneStoredSince() async {
            let (a, b) = (SharedKeychain.Session(origin: "https://h.test", token: "a", userId: "a"), SharedKeychain.Session(origin: "https://h.test", token: "b", userId: "b"))
            let ben = SessionUser(id: "b", name: "Ben", email: "ben@example.com", credentialVersion: 1, role: "member")
            for (answer, recorded) in [(Auth.SessionCheck.signedIn(Self.anna, nil), SessionVerdict.good), (.removed, .removed), (.ended, .ended), (nil, nil), (nil, .suspended)] as [(Auth.SessionCheck?, SessionVerdict?)] {
                var stored = a
                var verdicts: [String: SessionVerdict] = [:]
                let next = await SessionLaunch.decide(stored: { stored }, verdict: { verdicts[$0.token] }) { session, _ in
                    if session == a {
                        stored = b
                        verdicts["a"] = recorded
                        guard let answer else { throw URLError(.timedOut) }
                        return answer
                    }
                    verdicts["b"] = .good
                    return .signedIn(ben, nil)
                }
                #expect(next == .open(b, ben, nil))
            }
        }

        /*
         * Nothing is known of the session; while it is asked about, Files hears a 401, and then there is no network. Nothing opens:
         * sign-in, with the session and the phone's files left as they are. With nothing heard it opens as offline. Fails if a
         * launch without an answer always opens the drive (there is no vault under a suspended session: it stayed on its spinner).
         */
        @Test @MainActor func aLaunchWithoutAnAnswerGoesByWhatWasHeardMeanwhile() async {
            let session = Self.session()
            for heard in [true, false] {
                var verdict: SessionVerdict?
                let next = await SessionLaunch.decide(stored: { session }, verdict: { _ in verdict }) { _, _ in
                    if heard { verdict = .suspended }
                    throw URLError(.notConnectedToInternet)
                }
                #expect(next == (heard ? .signIn(session) : .open(session, nil, nil)))
            }
        }

        /*
         * A suspended session is asked about first, for a few seconds: good again, it opens; ended or removed, it doesn't; no answer,
         * sign-in. One last said to be good isn't waited for. Fails if a suspended session opens unasked, or is waited on for the usual wait.
         */
        @Test @MainActor func aSuspendedSessionIsAskedAboutBeforeAnythingShows() async {
            let session = Self.session()
            for (after, expected) in [(SessionVerdict.good, SessionLaunch.open(session, Self.anna, nil)), (.ended, .signIn(session)), (.removed, .wipe(session)), (.suspended, .signIn(session))] {
                var verdict = SessionVerdict.suspended
                var waits: [TimeInterval] = []
                let next = await SessionLaunch.decide(stored: { session }, verdict: { _ in verdict }) { _, limit in
                    waits.append(limit)
                    if after == .suspended { throw URLError(.timedOut) }
                    verdict = after
                    return after == .good ? .signedIn(Self.anna, nil) : after == .ended ? .ended : .removed
                }
                #expect(next == expected)
                #expect(waits == [SessionLaunch.patience] && SessionLaunch.patience <= 5)
            }
            let good = await SessionLaunch.decide(stored: { session }, verdict: { _ in .good }) { _, _ in Issue.record("asked first"); return .ended }
            #expect(good == .open(session, nil, nil))
        }

        /*
         * Files signs another account in and the app follows it before that account's check answers, its session last said to be
         * good (Files asked). The drive opens with that account's own address as the server last confirmed it, or none, never
         * the last account's. A session not said to be good shows none. Fails if Ben's drive shows
         * Anna's address (the app's last email went to whichever account opened next).
         */
        @Test func aDriveOpenedBeforeTheCheckShowsOnlyItsOwnAccountsAddress() throws {
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("last-email-\(UUID().uuidString)", isDirectory: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            let anna = SharedKeychain.Session(origin: "https://h.test", token: "a", userId: "a")
            let annaAgain = SharedKeychain.Session(origin: "https://h.test", token: "a2", userId: "a")
            let ben = SharedKeychain.Session(origin: "https://h.test", token: "b", userId: "b")
            LastEmail.confirm("anna@example.com", for: AccountOwner(anna), in: folder)
            #expect(LastEmail.placeholder(for: ben, verdict: .good, in: folder) == "")
            #expect(LastEmail.placeholder(for: annaAgain, verdict: .good, in: folder) == "anna@example.com")
            #expect(LastEmail.placeholder(for: anna, verdict: nil, in: folder) == "")
        }

        /*
         * Anna signs in; before the app takes her answer in, Files stores Ben's session, or a session for the same user id on
         * another server (another account). Her answer says nothing of that session: it isn't said good, and her address isn't
         * kept as its account's (its next drive opened from the device would show it). Her own session is. Fails if the
         * answer is filed under whatever session is stored when it lands, or matched by user id alone.
         */
        @Test func anAnswerAboutOneAccountIsNeverKeptForAnotherStoredMeanwhile() {
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("confirm-\(UUID().uuidString)", isDirectory: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            SessionVerdicts.$home.withValue(folder.appendingPathComponent("sessions", isDirectory: true)) {
                let anna = SessionUser(id: "A", name: "Anna", email: "anna@example.com", credentialVersion: 1, role: "member")
                let annas = SharedKeychain.Session(origin: "https://h.test", token: "a", userId: "a")
                let bens = SharedKeychain.Session(origin: "https://h.test", token: "b", userId: "b")
                let elsewhere = SharedKeychain.Session(origin: "https://other.test", token: "c", userId: "a")
                for other in [bens, elsewhere] {
                    #expect(!SessionVerdicts.confirm(anna, at: "https://h.test/", for: other, emails: folder))
                    #expect(SessionVerdicts.of(other) == nil)
                    #expect(LastEmail.placeholder(for: other, verdict: .good, in: folder) == "")
                }
                #expect(SessionVerdicts.confirm(anna, at: "https://h.test/", for: annas, emails: folder))
                #expect(SessionVerdicts.of(annas) == .good)
                #expect(LastEmail.placeholder(for: annas, verdict: .good, in: folder) == "anna@example.com")
            }
        }

        // MARK: The question

        @MainActor final class Phone {
            var stored: SharedKeychain.Session? = session()
            var answers: [Auth.SessionCheck?]
            var asked = 0
            var signIns = 0
            var verdict: SessionVerdict?
            var editorOpen = false
            var done: [String] = []
            /* Runs while the question is out. */
            var meanwhile: (() -> Void)?

            var locked = false
            private(set) var watch: SessionWatch!

            init(_ answers: [Auth.SessionCheck?]) {
                self.answers = answers
                watch = SessionWatch(.init(
                    check: { [unowned self] _ in
                        asked += 1
                        await Task.yield()
                        meanwhile?()
                        // Still out while whatever that began runs.
                        for _ in 0 ..< 10 { await Task.yield() }
                        guard !self.answers.isEmpty, let answer = self.answers.removeFirst() else { throw URLError(.timedOut) }
                        return answer
                    },
                    stored: { [unowned self] in stored }, verdict: { [unowned self] _ in verdict }, signIns: { [unowned self] in signIns }, editorOpen: { [unowned self] in editorOpen }, locked: { [unowned self] in locked },
                    stands: { [unowned self] _, user, _ in done.append("stands \(user.name)") },
                    ended: { [unowned self] _ in done.append("ended") },
                    removed: { [unowned self] _ in done.append("removed") },
                    replaced: { [unowned self] _ in done.append("replaced") }
                ))
            }
        }

        private static let maya = Auth.SessionCheck.signedIn(SessionUser(id: "u1", name: "Maya", email: "maya@example.com", credentialVersion: 1, role: "member"), nil)

        /* The phone was removed and the server says so, and then the connection goes: wiped on that one answer. Fails if it is asked again before it is believed. */
        @Test @MainActor func theFirstAnswerThatThisPhoneWasRemovedIsEnough() async {
            let phone = Phone([.removed, nil])
            await phone.watch.ask(Self.session())
            #expect(phone.done == ["removed"] && phone.asked == 1)
        }

        /*
         * The session ended while an editor is open, and nothing answers after: the drive stays under the editor, and closes as it
         * leaves, once, without asking again. Fails if the answer is dropped for the editor (closing it went back to the files),
         * or if the editor is closed under the person.
         */
        @Test @MainActor func aSessionThatEndedUnderAnEditorClosesTheDriveAsItLeaves() async {
            let phone = Phone([.ended])
            phone.editorOpen = true
            await phone.watch.ask(Self.session())
            #expect(phone.done.isEmpty)
            phone.editorOpen = false
            phone.watch.editorLeft()
            phone.watch.editorLeft()
            #expect(phone.done == ["ended"] && phone.asked == 1)
        }

        /* Signed in again before the editor left: that session is someone's, and its drive isn't closed for the old one's end. */
        @Test @MainActor func anotherSessionSinceIsNeverClosedForTheOldOnesEnd() async {
            let phone = Phone([.ended])
            phone.editorOpen = true
            await phone.watch.ask(Self.session())
            phone.stored = Self.session("next")
            phone.editorOpen = false
            phone.watch.editorLeft()
            #expect(phone.done.isEmpty)
        }

        /*
         * No answer at the launch: the question stays open, is asked again when the network is back, and is done with once
         * answered. Fails if one timeout gives up for the run (a phone removed meanwhile kept its drive; a good account kept
         * reading "Signed in"), or if an answered one is asked again at every look.
         */
        @Test @MainActor func aQuestionWithoutAnAnswerIsAskedAgainUntilThereIsOne() async {
            let phone = Phone([nil, nil, Self.maya])
            await phone.watch.ask(Self.session())
            #expect(phone.done.isEmpty)
            await phone.watch.again()
            await phone.watch.again()
            #expect(phone.done == ["stands Maya"] && phone.asked == 3)
            await phone.watch.again()
            #expect(phone.asked == 3)
        }

        /* Back on the network while the first request still hangs: asked again as soon as that one gives up, not at the next look. */
        @Test @MainActor func reconnectingWhileItIsOutAsksOnceMoreAfter() async {
            let phone = Phone([nil, .ended])
            phone.meanwhile = { [weak phone] in
                phone?.meanwhile = nil
                Task { await phone?.watch.again() }
            }
            await phone.watch.ask(Self.session())
            // The second request is the first's own afterthought: nothing else asks.
            for _ in 0 ..< 100 where phone.done.isEmpty { await Task.yield() }
            #expect(phone.done == ["ended"] && phone.asked == 2)
        }

        /*
         * The drive is to close once the editor over it leaves, for want of an answer; then the server says the session stands: the
         * editor leaves and the files stay. Refused again while that answer came, it isn't believed and is asked once more.
         * Fails if a lifted session still closes the drive, or if an answer older than the last 401 opens one.
         */
        @Test @MainActor func aGoodAnswerTakesBackWhatWasWaitingForTheEditorUnlessRefusedSince() async {
            let phone = Phone([nil, Self.maya, Self.maya])
            phone.editorOpen = true
            phone.verdict = .suspended
            await phone.watch.ask(Self.session())
            phone.watch.end(Self.session())
            // Still suspended as the answer lands: the first good one is older than a 401; the next is asked for with none since.
            phone.meanwhile = { [weak phone] in
                guard let phone else { return }
                phone.verdict = phone.asked >= 3 ? .good : .suspended
            }
            await phone.watch.again()
            #expect(phone.asked == 3 && phone.done == ["stands Maya"])
            phone.editorOpen = false
            phone.watch.editorLeft()
            #expect(phone.done == ["stands Maya"])
        }

        /*
         * The drive is open and the app asks behind it; while the question is out, Files or Finder asks too and records that the
         * session ended, or that this phone was removed. The app's own request then says it is signed in, or gets no answer at
         * all. The recorded end closes the drive at once, either way (the app's end of a session then does what it always did
         * with a recorded removal). Fails if the older answer is taken (the app's stands() refuses a session that is out, so the
         * drive stayed open on it with nobody left to close it), or if a request that failed leaves the drive open on it.
         */
        @Test(arguments: [SessionVerdict.ended, .removed], [true, false]) @MainActor func anEndAnotherProcessHeardClosesTheDriveAtOnce(heard: SessionVerdict, answered: Bool) async {
            let phone = Phone([answered ? Self.maya : nil])
            phone.meanwhile = { [weak phone] in phone?.verdict = heard }
            await phone.watch.ask(Self.session())
            #expect(phone.done == ["ended"])
        }

        /* The same behind the app lock, where no drive is open. Fails if what this phone kept waits for somebody to unlock it. */
        @Test(arguments: [true, false]) @MainActor func aRemovalFilesHeardOfWipesBehindTheLock(answered: Bool) async {
            let phone = Phone([answered ? Self.maya : nil])
            phone.locked = true
            phone.meanwhile = { [weak phone] in phone?.verdict = .removed }
            await phone.watch.ask(Self.session())
            #expect(phone.done == ["removed"])
        }

        /*
         * The drive is open and the app asks behind it; before the answer comes, Files stores another session (a sign-in there).
         * Whatever the answer, or none, it is about nobody: it signs nothing in and ends nothing, and the app is told, once, so
         * the drive still showing the last account follows the stored session now rather than the next time the app comes to
         * the front. Signed out instead (nothing stored), there is nothing to follow. Fails if a replacement goes unsaid, or if
         * an answer about the last session is acted on.
         */
        @Test(arguments: [true, false], [Self.maya, .ended, .removed, nil] as [Auth.SessionCheck?]) @MainActor func aSessionFilesStoredMeanwhileIsFollowedAtOnce(replaced: Bool, answer: Auth.SessionCheck?) async {
            let phone = Phone([answer])
            phone.meanwhile = { [weak phone] in phone?.stored = replaced ? Self.session("next") : nil }
            await phone.watch.ask(Self.session())
            if replaced {
                #expect(phone.done == ["replaced"])
                // Done with: coming back on screen asks nothing more about the last session.
                await phone.watch.again()
                #expect(phone.asked == 1 && phone.done == ["replaced"])
            } else {
                #expect(!phone.done.contains("replaced"))
            }
        }

        /* A sign-in begun while the question was out: whatever it answers is about nobody any more. */
        @Test @MainActor func anAnswerFromBeforeASignInDoesNothing() async {
            for answer in [Auth.SessionCheck.removed, .ended] {
                let phone = Phone([answer])
                phone.meanwhile = { [weak phone] in phone?.signIns += 1 }
                await phone.watch.ask(Self.session())
                #expect(phone.done.isEmpty)
            }
        }
    }
}
