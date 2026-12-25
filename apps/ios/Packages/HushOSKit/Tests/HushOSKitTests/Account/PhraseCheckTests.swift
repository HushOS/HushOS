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
        /* Whether the app is on screen: left and come back to by the test. */
        let front = Foreground()
        private(set) var passwords: [String] = []

        func check(madeIn: Foreground.Stay? = nil, memoryOnly: Bool = false) -> PhraseCheck<String> {
            PhraseCheck(madeIn: madeIn, memoryOnly: memoryOnly, foreground: front,
                        system: { (try? await self.lock.next()) ?? .refused },
                        password: { self.passwords.append($0); try await self.password.next() },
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

    /* What is to come is waited for, however busy the Mac is. */
    static func until(_ what: String, _ condition: @MainActor () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(60)
        while !condition(), ContinuousClock.now < end { try await Task.sleep(for: .milliseconds(1)) }
        try #require(condition(), "never \(what)")
    }

    /* Everything on the main actor that was ready to run has run: before saying that nothing came. */
    static func settle() async { for _ in 0 ..< 50 { await Task.yield() } }

    func shown(_ check: PhraseCheck<String>) -> String? { if case let .shown(words) = check.state { words } else { nil } }
    func closed(_ check: PhraseCheck<String>) -> Bool? { if case let .closed(asks) = check.state { asks } else { nil } }
    func asksPassword(_ check: PhraseCheck<String>) -> Bool { if case .password(pending: false, _) = check.state { true } else { false } }

    func failed(_ check: PhraseCheck<String>) -> Bool { if case .failed = check.state { true } else { false } }

    @Test func nothingIsReadBeforeThePhoneSaysYes() async throws {
        let phone = Phone(), check = phone.check()
        await Self.settle()
        #expect(phone.lock.asked == 0, "asked before the page was in front")
        check.present()
        try await Self.until("asked the phone") { phone.lock.asked == 1 }
        #expect(phone.account.asked == 0)
        try await phone.lock.give(.success(.passed))
        try await phone.account.give(.success(Self.words))
        try await Self.until("shown") { shown(check) == Self.words }
    }

    @Test func aNoShowsNothingAndDoesNotAskAgainByItself() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.refused))
        try await Self.until("closed") { closed(check) == false }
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
        try await Self.until("asked for the password") { asksPassword(check) }
        #expect(phone.account.asked == 0, "shown to anyone on a phone with no passcode")
        check.typed = "not it"
        check.answer()
        #expect(check.typed.isEmpty, "a sent password stayed in the field")
        try await phone.password.give(.failure(AuthError.message("That password isn’t right. Check it and try again.")))
        try await Self.until("said that the password is wrong") { if case .password(pending: false, .some) = check.state { true } else { false } }
        #expect(phone.account.asked == 0)
        check.typed = "the password"
        check.answer()
        try await phone.password.give(.success(()))
        try await phone.account.give(.success(Self.words))
        try await Self.until("shown") { shown(check) == Self.words }
        #expect(phone.passwords == ["not it", "the password"])
    }

    @Test func theWordsGoWhenTheAppLeavesTheScreenAndComingBackAsks() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.passed))
        try await phone.account.give(.success(Self.words))
        try await Self.until("shown") { shown(check) == Self.words }
        phone.front.left()
        #expect(closed(check) == true)
        phone.front.entered()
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
        // And back in front before they land: the app being on screen again is not the person who asked.
        phone.front.left()
        phone.front.entered()
        try await phone.account.give(.success(Self.words))
        #expect(closed(check) == true)
    }

    /*
     * The phone's yes came for somebody who then put the phone down. It opens nothing for whoever picks it up, before
     * the prompt they get themselves or while it is up.
     */
    @Test func aYesFromBeforeTheAppLeftOpensNothing() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await Self.until("asked the phone") { phone.lock.asked == 1 }
        phone.front.left()
        #expect(closed(check) == true)
        phone.front.entered()
        check.present()
        try await Self.until("asked again") { phone.lock.asked == 2 }
        try await phone.lock.give(.success(.passed))
        guard case .asking = check.state else { Issue.record("an old yes counted: \(check.state)"); return }
        #expect(phone.account.asked == 0)
        try await phone.lock.give(.success(.refused))
        try await Self.until("closed") { closed(check) == false }
    }

    /* A right password answered while the app is away: nobody may be there any more, so it is asked again. */
    @Test func aPasswordProvedWhileAwayOpensNothing() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.unavailable))
        try await Self.until("asked for the password") { asksPassword(check) }
        check.typed = "the password"
        check.answer()
        try await Self.until("checked the password") { phone.password.asked == 1 }
        phone.front.left()
        phone.front.entered()
        try await phone.password.give(.success(()))
        #expect(closed(check) == true)
        #expect(phone.account.asked == 0)
    }

    /* Typed and not sent, then the phone put down: the next person must not find it in the field, ready to send. */
    @Test func aTypedPasswordIsForgottenWhenTheAppLeaves() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.unavailable))
        try await Self.until("asked for the password") { asksPassword(check) }
        check.typed = "the password"
        phone.front.left()
        #expect(check.typed.isEmpty)
    }

    @Test func wordsJustMadeAreShownOnceWithoutAsking() async throws {
        let phone = Phone(), check = phone.check(madeIn: phone.front.stay)
        check.present()
        guard case .reading = check.state else { Issue.record("a second present would read again: \(check.state)"); return }
        try await phone.account.give(.success(Self.words))
        try await Self.until("shown") { shown(check) == Self.words }
        #expect(phone.lock.asked == 0)
        phone.front.left()
        phone.front.entered()
        check.present()
        try await Self.until("asked the phone") { phone.lock.asked == 1 }
        #expect(phone.account.asked == 1, "new words came back without a check")
    }

    /* A sign-up or a rotation takes seconds: put down meanwhile, the words it made are for nobody in particular. */
    @Test func wordsAskedForBeforeTheAppLeftAreNotShownWithoutAsking() async throws {
        let phone = Phone(), asked = phone.front.stay
        phone.front.left()
        let away = phone.front.stay
        phone.front.entered()
        for stay in [asked, away] {
            let check = phone.check(madeIn: stay), before = phone.lock.asked
            check.present()
            try await Self.until("asked the phone") { phone.lock.asked == before + 1 }
            #expect(phone.account.asked == 0)
        }
    }

    /* The words on their way as the app leaves were the one free look: coming back asks. */
    @Test func newWordsStillOnTheirWayAsTheAppLeavesAreNotShown() async throws {
        let phone = Phone(), check = phone.check(madeIn: phone.front.stay)
        check.present()
        phone.front.left()
        #expect(closed(check) == true)
        phone.front.entered()
        await Self.settle()
        if phone.account.asked > 0 { try await phone.account.give(.success(Self.words)) }
        #expect(closed(check) == true)
        check.present()
        try await Self.until("asked the phone") { phone.lock.asked == 1 }
    }

    /* New words with no session behind them exist nowhere else: a phone that can't check must still show them. */
    @Test func wordsOnlyInMemoryAreNeverWithheldForWantOfAPasscode() async throws {
        let phone = Phone(), check = phone.check(memoryOnly: true)
        check.present()
        try await phone.lock.give(.success(.unavailable))
        try await phone.account.give(.success(Self.words))
        try await Self.until("shown") { shown(check) == Self.words }
        // But a phone that can check does, and a no is a no.
        phone.front.left()
        phone.front.entered()
        check.present()
        try await phone.lock.give(.success(.refused))
        try await Self.until("closed") { closed(check) == false }
        #expect(phone.account.asked == 1)
    }

    @Test func wordsThatCouldNotBeHadAreAskedForAgainOnlyWhileInFront() async throws {
        let phone = Phone(), check = phone.check()
        check.present()
        try await phone.lock.give(.success(.passed))
        try await phone.account.give(.failure(URLError(.notConnectedToInternet)))
        try await Self.until("said that the words couldn’t be had") { failed(check) }
        check.retry()
        try await phone.account.give(.failure(URLError(.notConnectedToInternet)))
        try await Self.until("said that the words couldn’t be had") { failed(check) }
        #expect(phone.lock.asked == 1, "asked the phone again for a lost connection")
        // Put away meanwhile, Try again is no way round the check.
        phone.front.left()
        phone.front.entered()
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
