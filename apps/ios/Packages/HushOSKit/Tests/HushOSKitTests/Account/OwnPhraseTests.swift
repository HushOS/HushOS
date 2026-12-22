import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

extension OnFakeDrive {
    /*
     * Whose recovery words are on screen. Another account can sign in through the Files app while they are, and shares
     * this process: its session must neither show the first one's words, nor record its own phrase as saved by them.
     */
    @MainActor @Suite struct OwnPhraseTests {
        let mine = UUID().uuidString.lowercased(), other = UUID().uuidString.lowercased()
        let root: Data
        let kept: (phrase: String, envelope: RecoveryEnvelope)
        let server: StepServer
        let front = Foreground()

        init() throws {
            root = try randomBytes(length: 32)
            let made = try recoveryCreate(userId: mine, accountKey: root, recoveryVersion: 4, keyVersion: 1)
            kept = (made.phrase, made.envelope)
            server = StepServer(200, json: ["recovery": Auth.json(made.envelope), "confirmed": false, "success": true])
            StepServer.current = server
        }

        func done() { Auth.testSession = nil; Auth.testTransport = nil; StepServer.current = nil }

        /* A vault of `userId`, with a session of its own (a token no other test has used). */
        func vault(_ userId: String) async -> Vault {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [StepServerProtocol.self]
            Auth.testTransport = configuration
            let session = SharedKeychain.Session(origin: "https://words.test", token: UUID().uuidString, userId: userId)
            let vault = Vault(api: DriveAPI(session: session, configuration: configuration), session: session, account: CopyEpoch())
            await vault.adopt(accountKey: root)
            return vault
        }

        func until(_ what: String, _ condition: @MainActor () -> Bool) async throws {
            for _ in 0 ..< 500 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
            try #require(condition(), "never \(what)")
        }

        func shown(_ check: PhraseCheck<OwnPhrase>) -> OwnPhrase? { if case let .shown(words) = check.state { words } else { nil } }
        func failed(_ check: PhraseCheck<OwnPhrase>) -> Bool { if case .failed = check.state { true } else { false } }

        /* Read, then recorded as saved, with another account signed in by the time they were picked back out of the kit. */
        @Test func wordsAreRecordedAsSavedForTheAccountTheyAreOf() async throws {
            defer { done() }
            let vault = await vault(mine)
            let check = PhraseCheck.own(vault, after: nil, foreground: front, system: { .passed })
            Auth.testSession = await self.vault(other).api.session
            check.present()
            try await until("shown") { shown(check) != nil }
            let words = try #require(shown(check))
            #expect(words.phrase == kept.phrase)
            try await Auth.confirmRecovery(recoveryVersion: words.version, as: #require(words.session))
            let sent = try #require(server.requests.last)
            #expect(sent.path == "/api/auth/recovery-key/confirm")
            #expect(sent.body["recoveryVersion"] as? Int == 4)
            for request in server.requests {
                #expect(request.headers["Cookie"]?.contains(vault.api.session.token) == true, "\(request.path) went out as the other account")
            }
        }

        @Test func wordsJustMadeAreShownOnlyWhileTheirAccountIsTheOneOpen() async throws {
            defer { done() }
            let owner = AccountOwner(userId: mine, origin: "https://words.test")
            var open: Vault? = await vault(mine)
            var stored = open?.api.session
            var gone: [SharedKeychain.Session?] = []
            func made(_ answer: ScreenLockAnswer = .passed, onlyHere: Bool = false) -> PhraseCheck<OwnPhrase> {
                .made("the new words", version: 5, of: owner, in: front.stay, onlyHere: onlyHere, foreground: front, system: { answer }, signedIn: { stored }, vault: { open }, gone: { gone.append($0) })
            }
            let theirs = made()
            theirs.present()
            try await until("shown") { shown(theirs) != nil }
            #expect(shown(theirs)?.session == open?.api.session)
            // The Files app has stored another account's session, and the app hasn't followed it yet.
            stored = await vault(other).api.session
            let early = made()
            early.present()
            try await until("answered") { failed(early) || shown(early) != nil }
            #expect(shown(early) == nil, "shown to whoever signed in through the Files app")
            #expect(gone == [nil])
            // Their own is stored again, and the app is still on the other one.
            (stored, open) = (open?.api.session, await vault(other))
            gone = []
            let between = made()
            between.present()
            try await until("answered") { failed(between) || shown(between) != nil }
            #expect(shown(between) == nil, "shown while the app was on another account")
            #expect(gone == [nil])
            // Another account is the one open: at once, and after the app was away, on its phone's own say-so.
            stored = open?.api.session
            gone = []
            let late = made()
            late.present()
            try await until("answered") { failed(late) || shown(late) != nil }
            #expect(shown(late) == nil)
            #expect(gone == [nil])
            // Nor does its password open them, on a phone that can't check: it is not even tried.
            let before = server.requests.count
            let typed = made(.unavailable)
            typed.ask()
            try await until("the password was asked for") { if case .password = typed.state { true } else { false } }
            typed.typed = "the other account's password"
            typed.answer()
            try await until("refused") { if case .password(pending: false, .some) = typed.state { true } else { shown(typed) != nil } }
            #expect(shown(typed) == nil)
            #expect(gone == [nil, nil])
            #expect(server.requests.count == before)
            // Words nothing says are the account's are only here: shown whoever is signed in, and recorded for nobody.
            let held = made(onlyHere: true)
            held.present()
            try await until("shown") { shown(held) != nil }
            #expect(shown(held)?.session == nil)
            #expect(gone.count == 2)
        }

        /* On a phone that can't check, a session that ended leaves a password field nothing typed can pass: the screen is told, and which session. */
        @Test func aSessionThatEndedUnderWordsJustMadeIsSaid() async throws {
            defer { done() }
            let vault = await vault(mine)
            var gone: [SharedKeychain.Session?] = []
            let check = PhraseCheck<OwnPhrase>.made("the new words", version: 5, of: AccountOwner(vault.api.session), in: front.stay, onlyHere: false,
                                                    foreground: front, system: { .unavailable }, signedIn: { vault.api.session }, vault: { vault }, gone: { gone.append($0) })
            check.ask()
            try await until("the password was asked for") { if case .password = check.state { true } else { false } }
            server.status = 500
            check.typed = "the password"
            check.answer()
            try await until("refused") { if case .password(pending: false, .some) = check.state { true } else { false } }
            #expect(gone.isEmpty, "a server's trouble took the words away")
            (server.status, server.body) = (401, Data(#"{"message":"Sign in first."}"#.utf8))
            check.typed = "the password"
            check.answer()
            try await until("said") { !gone.isEmpty }
            #expect(gone == [vault.api.session])
            #expect(shown(check) == nil)
        }

        /* An exchange left unfinished counts as a wrong password there, and warns the account's owner. */
        @Test func aPasswordCheckIsFinishedWithTheServer() async throws {
            defer { done() }
            let session = await vault(mine).api.session
            func check() async throws {
                try await Devices.checkPassword("the password", as: session) { ["attemptToken": "attempt", "finishLoginRequest": "proof of \($0)"] }
            }
            try await check()
            let sent = try #require(server.requests.last)
            #expect(server.requests.count == 1)
            #expect((sent.method, sent.path) == ("POST", "/api/auth/recovery-key"))
            #expect(sent.body as? [String: String] == ["attemptToken": "attempt", "finishLoginRequest": "proof of the password"])
            #expect(sent.headers["Cookie"]?.contains(session.token) == true)
            // An older server has no such route: the password was proved on this phone, as before it.
            (server.status, server.body) = (404, Data("NOT_FOUND".utf8))
            try await check()
            // Every other refusal keeps the words closed.
            for status in [400, 403, 429, 500, 503] {
                (server.status, server.body) = (status, Data(#"{"message":"Not now."}"#.utf8))
                await #expect(throws: AuthError.message("Not now."), "\(status)") { try await check() }
            }
            (server.status, server.body) = (401, Data(#"{"message":"Sign in first."}"#.utf8))
            await #expect(throws: AuthError.sessionEnded(session: session.tag)) { try await check() }
        }

        @Test func aReplacedSessionEndsTheCheckThereWas() async throws {
            defer { done() }
            let first = await vault(mine), second = await vault(mine)
            var waiting: [CheckedContinuation<ScreenLockAnswer, Never>] = []
            let phone: @MainActor () async -> ScreenLockAnswer = { await withCheckedContinuation { waiting.append($0) } }
            let old = PhraseCheck.own(first, after: nil, foreground: front, system: phone)
            old.present()
            try await until("asked") { waiting.count == 1 }
            // Drawn again with nothing replaced: the same check, still asking.
            #expect(PhraseCheck.own(first, after: old, foreground: front, system: phone) === old)
            if case .asking = old.state {} else { Issue.record("asking again for nothing") }
            let new = PhraseCheck.own(second, after: old, foreground: front, system: phone)
            #expect(new !== old)
            // The answer to the old session's prompt lands now: it opens nothing, there or here.
            waiting.removeFirst().resume(returning: .passed)
            try await Task.sleep(for: .milliseconds(100))
            #expect(shown(old) == nil)
            #expect(server.requests.isEmpty)
            if case .closed(asks: true) = new.state {} else { Issue.record("the new session's words did not ask for themselves") }
            // And words already on screen go with their session.
            new.present()
            try await until("asked") { waiting.count == 1 }
            waiting.removeFirst().resume(returning: .passed)
            try await until("shown") { shown(new) != nil }
            _ = PhraseCheck.own(first, after: new, foreground: front, system: phone)
            #expect(shown(new) == nil)
        }
    }
}
