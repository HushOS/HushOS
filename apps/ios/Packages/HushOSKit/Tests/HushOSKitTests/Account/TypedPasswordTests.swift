import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/* A server of a few routes: what each was sent, and what it answers. */
final class ScriptedServer: @unchecked Sendable {
    typealias Reply = (status: Int, body: [String: Any], headers: [String: String])
    nonisolated(unsafe) static var current: ScriptedServer?

    private let lock = NSLock()
    private var heard: [(path: String, body: [String: Any], cookie: String)] = []
    private let answer: (String, [String: Any], Int) -> Reply

    /* `answer`: the path, its body, and how many requests that path has had, this one included. */
    init(_ answer: @escaping (_ path: String, _ body: [String: Any], _ nth: Int) -> Reply) { self.answer = answer }

    func sent(to path: String) -> [[String: Any]] { lock.withLock { heard.filter { $0.path == path }.map(\.body) } }
    /* Every path asked, in order. */
    var paths: [String] { lock.withLock { heard.map(\.path) } }
    /* The session cookie of each request to `path`. */
    func cookies(to path: String) -> [String] { lock.withLock { heard.filter { $0.path == path }.map(\.cookie) } }

    fileprivate func reply(to path: String, _ body: [String: Any], cookie: String) -> Reply {
        let nth = lock.withLock {
            heard.append((path, body, cookie))
            return heard.count { $0.path == path }
        }
        return answer(path, body, nth)
    }

    static func ok(_ body: [String: Any], cookie: String? = nil) -> Reply { (200, body, cookie.map { ["Set-Cookie": $0] } ?? [:]) }
    static func refused(_ status: Int, _ message: String, code: String? = nil) -> Reply {
        (status, ["message": message].merging(code.map { ["code": $0] } ?? [:]) { $1 }, [:])
    }

    /* Every request of `Auth` goes to it while `run` does. */
    func whileServing<T>(as session: SharedKeychain.Session? = nil, _ run: () async throws -> T) async rethrows -> T {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ScriptedServerProtocol.self]
        (Self.current, Auth.testSession, Auth.testTransport) = (self, session, configuration)
        defer { (Self.current, Auth.testSession, Auth.testTransport) = (nil, nil, nil) }
        return try await run()
    }
}

final class ScriptedServerProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        var data = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while case let read = stream.read(&buffer, maxLength: buffer.count), read > 0 { data.append(buffer, count: read) }
            stream.close()
        }
        let body = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let reply: ScriptedServer.Reply = ScriptedServer.current?.reply(to: request.url!.path, body, cookie: request.value(forHTTPHeaderField: "Cookie") ?? "") ?? (500, [:], [:])
        let headers = reply.headers.merging(["Content-Type": "application/json"]) { $1 }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: headers)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: (try? JSONSerialization.data(withJSONObject: reply.body)) ?? Data())
        client?.urlProtocolDidFinishLoading(self)
    }
}

extension OnFakeDrive {
    /*
     * A password over 128 characters on an account the web made when its boxes cut it there, or that took the whole.
     * What the core makes of either is crates/hushos-core's test; here it is what the phone sends, and after what.
     */
    @Suite struct TypedPasswordTests {
        static let long = String(repeating: "long enough to be cut ", count: 7) + "🙂"
        static let held = String(long.prefix(128))
        let me = UUID().uuidString.lowercased()

        func session() -> SharedKeychain.Session { .init(origin: "https://typed.test", token: UUID().uuidString, userId: me) }

        /* Stands in for the core's own check, which needs a real server's reply: this is the account's password, and no other. */
        func opening<T: Sendable>(_ password: String, key: Data = Data(repeating: 7, count: 64), _ run: () async throws -> T) async rethrows -> T {
            try await TypedPassword.$finishLogin.withValue({ tried, _, response in
                guard tried.precomposedStringWithCanonicalMapping == password else { return nil }
                return LoginFinish(request: "finish of \(response)", sessionKey: Data(), exportKey: key, serverStaticPublicKey: "")
            }, operation: run)
        }

        /* Each start has its own attempt, and a confirmation is taken only with the one its finish belongs to. */
        func server(limitedAt limited: Int? = nil) -> ScriptedServer {
            ScriptedServer { path, body, nth in
                if path == "/api/auth/devices/reauth" {
                    if nth == limited { return ScriptedServer.refused(429, "Too many attempts. Please try again in 15 minutes.") }
                    return ScriptedServer.ok(["attemptToken": "attempt \(nth)", "loginResponse": "\(nth)"])
                }
                let nth = (body["attemptToken"] as? String)?.dropFirst("attempt ".count) ?? ""
                return body["finishLoginRequest"] as? String == "finish of \(nth)" ? ScriptedServer.ok(["success": true]) : ScriptedServer.refused(401, "No.")
            }
        }
        let start = "/api/auth/devices/reauth"

        @Test func theWholeOfItIsTriedFirstAndTheCutOneSecond() async throws {
            for (password, tries) in [(Self.long, 1), (Self.held, 2)] {
                let server = server()
                try await server.whileServing(as: session()) {
                    try await opening(password) { try await Devices.remove("other", password: Self.long) }
                }
                #expect(server.sent(to: start).count == tries)
                #expect(server.sent(to: "/api/auth/devices/other").count == 1)
            }
        }

        /*
         * Before App lock goes on: what a sign-in brings has to open to the account key this phone holds. Fails if a lock is turned on
         * over the last copy of a key the password doesn't bring back, or on a server's bare yes.
         */
        @Test func appLockNeedsAPasswordThatBringsThisPhonesKey() async throws {
            let export = try randomBytes(length: 64), key = try randomBytes(length: 32), asked = session()
            let pair = try deviceRemember(userId: me, accountKey: key, keyVersion: 1, credentialVersion: 1, deviceKeyId: UUID().uuidString.lowercased())
            func answer(_ export: Data, _ key: Data) throws -> [String: Any] {
                let sealed = try accountSeal(userId: me, exportKey: export, accountKey: key, keyVersion: 1, credentialVersion: 1)
                return ["envelope": ["envelopeVersion": sealed.envelopeVersion, "keyVersion": 1, "credentialVersion": 1, "wrappingSalt": sealed.wrappingSalt,
                                     "wrappingNonce": sealed.wrappingNonce, "encryptedKey": sealed.encryptedKey] as [String: Any]]
            }
            func proves(_ answer: [String: Any], pair: DeviceMemory?) async -> Bool {
                let server = ScriptedServer { path, _, nth in
                    ScriptedServer.ok(path == "/api/auth/two-step/reauth" ? ["attemptToken": "attempt \(nth)", "loginResponse": "\(nth)"] : answer)
                }
                return await server.whileServing(as: asked) {
                    await opening(Self.held, key: export) {
                        (try? await TwoStep.proveSignIn(password: Self.held, twoStep: nil, as: asked, pair: pair)) == AccountOwner(asked)
                    }
                }
            }
            let (ours, another, unopened) = try (answer(export, key), answer(export, randomBytes(length: 32)), answer(randomBytes(length: 64), key))
            #expect(await proves(ours, pair: pair))
            #expect(await !proves(another, pair: pair), "another key")
            #expect(await !proves(unopened, pair: pair), "one the password doesn't open")
            #expect(await !proves(ours, pair: nil), "nothing to seal")
            #expect(await !proves(["success": true], pair: pair))
        }

        @Test func aWrongOneIsTriedAgainOnlyWhenTheWebWouldHaveCutIt() async throws {
            for (typed, tries) in [("not the password", 1), (String(repeating: "w", count: 128), 1), (String(repeating: "w", count: 129), 2)] {
                let server = server()
                await server.whileServing(as: session()) {
                    await #expect(throws: AuthError.message("That password isn’t right. Check it and try again.")) {
                        try await opening(Self.held) { try await Devices.remove("other", password: typed) }
                    }
                }
                #expect(server.sent(to: start).count == tries)
                #expect(server.sent(to: "/api/auth/devices/other").isEmpty)
            }
        }

        @Test func aLimitSaysNothingOfThePasswordAndIsNotTriedAgain() async throws {
            for limited in [1, 2] {
                let server = server(limitedAt: limited)
                await server.whileServing(as: session()) {
                    await #expect(throws: AuthError.message("Too many attempts. Please try again in 15 minutes.")) {
                        try await opening(Self.held) { try await Devices.remove("other", password: Self.long) }
                    }
                }
                #expect(server.sent(to: start).count == limited)
            }
        }

        /* The server counts a start that is never finished as a guess, and warns the owner at the sixth. */
        @Test func confirmedAgainItTakesOneTryWhileThisSessionLasts() async throws {
            let server = server()
            func tries(_ session: SharedKeychain.Session, _ typed: String = Self.long) async throws -> Int {
                let before = server.sent(to: start).count
                try await server.whileServing(as: session) {
                    try await opening(Self.held) { try? await Devices.remove("other", password: typed) }
                }
                return server.sent(to: start).count - before
            }
            let first = session()
            #expect(try await tries(first) == 2)
            #expect(try await tries(first) == 1)
            // A wrong one is still tried both ways: what is remembered only says which goes first.
            #expect(try await tries(first, String(repeating: "w", count: 200)) == 2)
            // Signed out and in again, or another account: nothing is known.
            #expect(try await tries(session()) == 2)
        }

        /* Another account can sign in through the Files app at any moment: a second try under its session would ask it for this one's password. */
        @Test func bothTriesAreMadeInTheSessionThePasswordIsFor() async throws {
            let (mine, another) = (session(), session())
            // The words' check, asked for the session they were read under while another is stored.
            let words = server()
            try await words.whileServing(as: another) {
                try await opening(Self.held) { try await Devices.checkPassword(Self.long, as: mine) }
            }
            #expect(words.cookies(to: start).map { $0.contains(mine.token) } == [true, true])
            // Rotate account key, with the other account signing in while the first answer is out.
            let rotation = ScriptedServer { _, _, _ in
                Auth.testSession = another
                return ScriptedServer.ok(["loginResponse": "1"])
            }
            await rotation.whileServing(as: mine) {
                await #expect(throws: AuthError.message("That isn’t your password.")) {
                    try await opening("neither") { _ = try await Auth.rotateKeysKit(as: mine, email: "maya@example.org", password: Self.long) }
                }
            }
            #expect(rotation.cookies(to: "/api/auth/security/start").map { $0.contains(mine.token) } == [true, true])
        }

        /*
         * A method removed under words that say the step stays on, when the others went elsewhere meanwhile: the server
         * is told what was said, its refusal is told apart, and only the press after it turns the step off.
         */
        @Test func removingTheOnlyMethodLeftIsRefusedUntilThePersonWasToldWhatItDoes() async throws {
            let said = "This is your only method now, so removing it turns two-step sign-in off."
            let server = ScriptedServer { path, body, nth in
                if path == "/api/auth/two-step/reauth" { return ScriptedServer.ok(["attemptToken": "attempt \(nth)", "loginResponse": "\(nth)"]) }
                if body["stepStays"] as? Bool == true { return ScriptedServer.refused(409, said, code: "last-method") }
                return ScriptedServer.ok(["removed": true, "on": false])
            }
            try await server.whileServing(as: session()) {
                try await opening(Self.held) {
                    await #expect(throws: StepError.refused(.lastMethod, said)) {
                        try await TwoStep.removeMethod("m", password: Self.held, twoStep: nil, stepStays: true)
                    }
                    let on = try await TwoStep.removeMethod("m", password: Self.held, twoStep: nil, stepStays: false)
                    #expect(!on)
                }
            }
        }

        /*
         * More files came in to the account's folders than was told. Fails if a first answer turns their links off, if the one after the
         * refusal doesn't, or if it goes by any other list than the refusal's.
         */
        @Test func theLinksGoOffOnlyOnceTheAccountsDeletionWasAskedAgain() async throws {
            let first = WaitingTold(linkId: "l1", files: 2, until: "2026-12-30T10:11:12.123456Z"), second = WaitingTold(linkId: "l1", files: 3, until: "2026-12-30T10:11:12.123457Z")
            // Refused both times: an account that did go is owed a wipe of this device.
            let server = ScriptedServer { path, _, nth in
                if path == "/api/auth/delete/start" { return ScriptedServer.ok(["attemptToken": "attempt \(nth)", "loginResponse": "\(nth)"]) }
                return (409, ["code": "files-waiting", "message": "More files came in.", "data": ["waiting": [second].wire]], [:])
            }
            var asked = AskedLoss()
            asked.read(.of([first]), try: asked.tries)
            for _ in 0 ..< 2 {
                let (told, endLinks) = (asked.told, asked.endsLinks)
                let refusal = await server.whileServing(as: session()) {
                    await #expect(throws: FilesWaiting.self) {
                        try await opening(Self.long) { try await Auth.deleteAccount(password: Self.long, waiting: told, endLinks: endLinks) }
                    }
                }
                asked.refused(try #require(refusal))
            }
            let sent = server.sent(to: "/api/auth/delete/finish")
            #expect(sent.map { $0["waiting"] as? NSArray } == [[first].wire as NSArray, [second].wire as NSArray])
            #expect(sent.map { $0["endLinks"] as? Bool } == [nil, true])
        }

        /* Every other change the password is typed for: none of it reaches the account signed in since. */
        @Test func anAccountSignedInMeanwhileIsAskedNothingAndChangedNothing() async throws {
            let (another, typed) = (session(), Self.long)
            let changes: [(String, @Sendable () async throws -> Void)] = [
                ("/api/auth/delete/start", { try await Auth.deleteAccount(password: typed) }),
                ("/api/auth/devices/reauth", { try await Devices.remove("other", password: typed) }),
                ("/api/auth/devices/reauth", { try await Devices.removeOthers(password: typed) }),
                ("/api/auth/two-step/reauth", { _ = try await TwoStep.startAuthenticator(password: typed) }),
                ("/api/auth/two-step/reauth", { _ = try await TwoStep.removeMethod("m", password: typed, twoStep: nil, stepStays: true) }),
                ("/api/auth/two-step/reauth", { _ = try await TwoStep.startKey(password: typed) }),
                ("/api/auth/two-step/reauth", { _ = try await TwoStep.newBackupCodes(password: typed, twoStep: nil) }),
                ("/api/auth/two-step/reauth", { _ = try await TwoStep.startDevice(password: typed) }),
            ]
            // A session each: one that has met the cut form tries that first, and once.
            for (index, (start, change)) in changes.enumerated() {
                let mine = session()
                let server = ScriptedServer { _, _, nth in
                    Auth.testSession = another
                    return ScriptedServer.ok(["attemptToken": "attempt \(nth)", "loginResponse": "\(nth)"])
                }
                await server.whileServing(as: mine) {
                    await #expect(throws: SignedOutMeanwhile(), "change \(index)") { try await opening(Self.held) { try await change() } }
                }
                #expect(server.paths == [start, start], "change \(index)")
                #expect(server.cookies(to: start).allSatisfy { $0.contains(mine.token) }, "change \(index)")
            }
            let mine = session()
            let (server, result) = try await self.change(to: "a new password for this", as: mine, meanwhile: another)
            #expect(throws: SignedOutMeanwhile()) { try result.get() }
            #expect(server.paths == ["/api/auth/security/start", "/api/auth/security/start"])
            #expect(server.cookies(to: "/api/auth/security/start").allSatisfy { $0.contains(mine.token) })
        }

        /* The app's own sign-in after a change asks before its second try too whether the phone is still that session's. */
        @Test func theAppsOwnSignInMakesNoSecondTryOnceItsSessionIsNotThePhones() async throws {
            let (mine, another) = (session(), session())
            let server = ScriptedServer { _, _, nth in
                Auth.testSession = another
                return ScriptedServer.ok(["attemptToken": "attempt \(nth)", "loginResponse": "\(nth)"])
            }
            await server.whileServing(as: mine) {
                await #expect(throws: SignedOutMeanwhile()) {
                    try await opening(Self.held) { _ = try await Auth.startSignIn(origin: mine.origin, email: "maya@example.org", password: Self.long, by: .change(mine)) }
                }
            }
            #expect(server.paths == ["/api/auth/login/start"])
        }

        /* The account of `held`, as `security/start` hands it over, and what `security/finish` was sent. `meanwhile`: signed in while the first answer is out. */
        func change(to new: String, as mine: SharedKeychain.Session? = nil, meanwhile: SharedKeychain.Session? = nil) async throws -> (server: ScriptedServer, result: Result<Void, Error>) {
            let key = try randomBytes(length: 64)
            let account = try accountCreate(userId: me, exportKey: key, identityV3: false).envelope
            // The server's half of a registration, two points; any that aren't the phone's own will do.
            let point = try base64urlDecode(value: opaqueStartRegistration(password: "another").request)
            let me = me
            let server = ScriptedServer { path, _, nth in
                if let meanwhile { Auth.testSession = meanwhile }
                guard path == "/api/auth/security/start" else { return ScriptedServer.ok(["success": true]) }
                return ScriptedServer.ok([
                    "userId": me, "attemptToken": "attempt \(nth)", "loginResponse": "\(nth)", "registrationResponse": base64urlEncode(bytes: point + point),
                    "envelope": [
                        "envelopeVersion": account.envelopeVersion, "keyVersion": account.keyVersion, "credentialVersion": account.credentialVersion,
                        "wrappingSalt": account.wrappingSalt, "wrappingNonce": account.wrappingNonce, "encryptedKey": account.encryptedKey,
                    ],
                ])
            }
            var result: Result<Void, Error> = .success(())
            let asked = mine ?? session()
            await server.whileServing(as: asked) {
                do { try await opening(Self.held, key: key) { try await Auth.changePassword(as: asked, current: Self.long, new: new) } } catch { result = .failure(error) }
            }
            return (server, result)
        }

        @Test func aNewPasswordIsSetWithTheTryThatOpenedTheAccount() async throws {
            let (server, _) = try await change(to: "a new password for this")
            // This process may not write the keychain (MacKeychainTests), so the change is judged by what the server was sent.
            let sent = try #require(server.sent(to: "/api/auth/security/finish").first)
            // Sealed again from the envelope the second try's key opened: with the first's it would not have got here.
            #expect(server.sent(to: "/api/auth/security/start").count == 2)
            #expect(sent["attemptToken"] as? String == "attempt 2")
            #expect(sent["finishLoginRequest"] as? String == "finish of 2")
            #expect((sent["envelope"] as? [String: Any])?["credentialVersion"] as? Int == 2)
        }

        @Test func itsOwnCutFormIsNoNewPasswordAndNothingIsSent() async throws {
            let (server, result) = try await change(to: Self.held)
            #expect(throws: AuthError.message("Choose a password you haven’t used here.")) { try result.get() }
            #expect(server.sent(to: "/api/auth/security/finish").isEmpty)
        }
    }
}
