import Foundation
import LocalAuthentication
import Testing
@testable import HushOSKit

/*
 * When the recovery phrase may be read, and when it is put away. Android's PhraseCheckTest holds it to the same rules.
 * The prompt itself is the system's, seen in the Simulator.
 */
@MainActor @Suite struct PhraseCheckTests {
    static let words = "abandon ability able"

    /* What the check asks for, each answered by the test when it chooses to. */
    @MainActor final class Phone {
        let lock = Answers<ScreenLockAnswer>()
        let password = Answers<Void>()
        let account = Answers<String>()

        func check(justMade: Bool = false, memoryOnly: Bool = false) -> PhraseCheck<String> {
            PhraseCheck(justMade: justMade, memoryOnly: memoryOnly,
                        system: { (try? await self.lock.next()) ?? .refused },
                        password: { _ in try await self.password.next() },
                        read: { _ in try await self.account.next() })
        }
    }

    @MainActor final class Answers<Value: Sendable> {
        private(set) var asked = 0
        private var waiting: [CheckedContinuation<Value, any Error>] = []

        func next() async throws -> Value {
            asked += 1
            return try await withCheckedThrowingContinuation { waiting.append($0) }
        }

        func give(_ result: Result<Value, any Error>) async throws {
            try await PhraseCheckTests.until("asked for") { !self.waiting.isEmpty }
            waiting.removeFirst().resume(with: result)
            await PhraseCheckTests.settle()
        }
    }

    static func until(_ what: String, _ condition: @MainActor () -> Bool) async throws {
        for _ in 0 ..< 2000 where !condition() { await Task.yield() }
        try #require(condition(), "never \(what)")
    }

    /* Everything on the main actor that was ready to run has run. */
    static func settle() async { for _ in 0 ..< 50 { await Task.yield() } }

    func shown(_ check: PhraseCheck<String>) -> String? { if case let .shown(words) = check.state { words } else { nil } }
    func closed(_ check: PhraseCheck<String>) -> Bool? { if case let .closed(asks) = check.state { asks } else { nil } }
    func asksPassword(_ check: PhraseCheck<String>) -> Bool { if case .password(pending: false, _) = check.state { true } else { false } }

    @Test func nothingIsReadBeforeThePhoneSaysYes() async throws {
        let phone = Phone(), check = phone.check()
        await Self.settle()
        #expect(phone.lock.asked == 0, "asked before the page was in front")
        check.present()
        try await Self.until("asked the phone") { phone.lock.asked == 1 }
        #expect(phone.account.asked == 0)
        try await phone.lock.give(.success(.passed))
        try await phone.account.give(.success(Self.words))
        #expect(shown(check) == Self.words)
    }

    @Test func aNoShowsNothingAndDoesNotAskAgainByItself() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.refused))
        #expect(closed(check) == false)
        check.present()
        await Self.settle()
        #expect(phone.lock.asked == 1, "a dismissed prompt came straight back")
        check.ask()
        try await phone.lock.give(.success(.refused))
        #expect(phone.lock.asked == 2)
        #expect(phone.account.asked == 0)
    }

    @Test func aPhoneWithoutAPasscodeAsksForThePasswordAndAWrongOneShowsNothing() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.unavailable))
        #expect(asksPassword(check))
        #expect(phone.account.asked == 0, "shown to anyone on a phone with no passcode")
        check.answer("not it")
        try await phone.password.give(.failure(AuthError.message("That password isn’t right. Check it and try again.")))
        guard case .password(pending: false, .some) = check.state else { Issue.record("a wrong password said nothing: \(check.state)"); return }
        #expect(phone.account.asked == 0)
        check.answer("the password")
        try await phone.password.give(.success(()))
        try await phone.account.give(.success(Self.words))
        #expect(shown(check) == Self.words)
    }

    @Test func theWordsGoWhenTheAppLeavesTheScreenAndComingBackAsks() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.passed))
        try await phone.account.give(.success(Self.words))
        check.away()
        #expect(closed(check) == true)
        check.present()
        try await Self.until("asked the phone again") { phone.lock.asked == 2 }
        #expect(phone.account.asked == 1, "read again without a check")
    }

    /* The words were on their way from the server as the app was put away: they must not come up behind it. */
    @Test func wordsThatArriveWhileAwayAreNotShown() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.passed))
        try await Self.until("read") { phone.account.asked == 1 }
        check.away()
        try await phone.account.give(.success(Self.words))
        #expect(closed(check) == true)
    }

    /* A right password answered while the app is away: nobody may be there any more, so it is asked again. */
    @Test func aPasswordProvedWhileAwayOpensNothing() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.unavailable))
        check.answer("the password")
        try await Self.until("checked the password") { phone.password.asked == 1 }
        check.away()
        try await phone.password.give(.success(()))
        #expect(asksPassword(check))
        #expect(phone.account.asked == 0)
    }

    @Test func wordsJustMadeAreShownOnceWithoutAsking() async throws {
        let phone = Phone(), check = phone.check(justMade: true)
        check.present()
        try await phone.account.give(.success(Self.words))
        #expect(shown(check) == Self.words)
        #expect(phone.lock.asked == 0)
        check.away()
        check.present()
        try await Self.until("asked the phone") { phone.lock.asked == 1 }
        #expect(phone.account.asked == 1, "new words came back without a check")
    }

    /* New words with no session behind them exist nowhere else: a phone that can't check must still show them. */
    @Test func wordsOnlyInMemoryAreNeverWithheldForWantOfAPasscode() async throws {
        let phone = Phone(), check = phone.check(memoryOnly: true)
        check.present()
        try await phone.lock.give(.success(.unavailable))
        try await phone.account.give(.success(Self.words))
        #expect(shown(check) == Self.words)
        // But a phone that can check does, and a no is a no.
        check.away()
        check.present()
        try await phone.lock.give(.success(.refused))
        #expect(closed(check) == false)
        #expect(phone.account.asked == 1)
    }

    @Test func wordsThatCouldNotBeHadAreAskedForAgainOnlyWhileInFront() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.passed))
        try await phone.account.give(.failure(URLError(.notConnectedToInternet)))
        check.retry()
        try await phone.account.give(.failure(URLError(.notConnectedToInternet)))
        #expect(phone.lock.asked == 1, "asked the phone again for a lost connection")
        // Put away meanwhile, Try again is no way round the check.
        check.away()
        check.retry()
        await Self.settle()
        #expect(phone.account.asked == 2)
        #expect(closed(check) == true)
    }

    /* Too many wrong tries is a no, never the way to the password form; a phone with no passcode is. */
    @Test func onlyAPhoneThatCannotCheckLeadsToThePassword() {
        for no in [LAError.Code.userCancel, .systemCancel, .appCancel, .authenticationFailed, .biometryLockout] {
            #expect(ScreenLock.answer(to: LAError(no)) == .refused, "\(no)")
        }
        #expect(ScreenLock.answer(to: LAError(.passcodeNotSet)) == .unavailable)
    }
}
