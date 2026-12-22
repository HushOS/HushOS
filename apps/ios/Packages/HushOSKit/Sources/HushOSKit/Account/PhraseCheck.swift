import Foundation
import LocalAuthentication
import Observation

/*
 * That whoever holds the phone was asked. Reading the recovery phrase back from the account needs one
 * (Vault.recoveryPhrase), and only PhraseCheck makes them, so no screen can reach the words without the check.
 */
public struct PhrasePass: Sendable {
    fileprivate init() {}
}

/* What the phone's own check came back with: passed, not passed (or dismissed), or it can't be made here. */
public enum ScreenLockAnswer: Sendable { case passed, refused, unavailable }

/*
 * Before the recovery phrase is on screen: the phone's own check (Face ID, Touch ID or its passcode), every time.
 * `Words` is what is shown: the phrase with whatever goes beside it. One for each time a screen of words is opened.
 * Android's PhraseCheck.kt keeps the same rules.
 *
 * - Where the phone can't check (no passcode is set), the account's password is asked instead, so nobody is shut out
 *   of their own words. Words that are only in this phone's memory, with no session left to check a password with
 *   (`memoryOnly`), are shown then: not showing them would lose the account.
 * - Words made a moment ago (`madeIn`) are shown at once, while the app is still in the stay they were asked for in:
 *   the person has just proved who they are, and has to save them.
 * - The app leaving the screen ends all of it (`Foreground`): the words go, an answer under way opens nothing, a typed
 *   password is forgotten, and coming back asks.
 *
 * It protects the screen, not the key: the phone still holds what opens the words.
 */
@MainActor @Observable
public final class PhraseCheck<Words: Sendable> {
    public enum State {
        /* Nothing shown. `asks`: the screen asks by itself the next time it is in front; false once the person said no. */
        case closed(asks: Bool)
        case asking
        case password(pending: Bool, error: (any Error)?)
        case reading
        case failed(any Error)
        case shown(Words)
    }

    public private(set) var state = State.closed(asks: true)
    /* The password being typed: only until it is sent, or the app leaves the screen. */
    public var typed = ""

    @ObservationIgnored private var made: Foreground.Stay?
    @ObservationIgnored private var task: Task<Void, Never>?
    /* The vault whose words these are, for `own`. */
    @ObservationIgnored fileprivate var reads: Vault?
    private let foreground: Foreground
    private let memoryOnly: Bool
    private let system: @MainActor () async -> ScreenLockAnswer
    private let password: @MainActor (String) async throws -> Void
    private let read: @MainActor (PhrasePass) async throws -> Words

    /*
     * `madeIn`: the stay in which making the words was asked for, taken before the request went out. `password` proves
     * the password of the account the words are of, whoever is signed in by then.
     */
    public init(
        madeIn: Foreground.Stay? = nil, memoryOnly: Bool = false, foreground: Foreground = .shared,
        system: @escaping @MainActor () async -> ScreenLockAnswer = { await ScreenLock.ask(PhraseAskWords.ask) },
        password: @escaping @MainActor (String) async throws -> Void,
        read: @escaping @MainActor (PhrasePass) async throws -> Words
    ) {
        made = madeIn
        self.memoryOnly = memoryOnly
        self.foreground = foreground
        self.system = system
        self.password = password
        self.read = read
        foreground.onLeave(self) { [weak self] in self?.away() }
    }

    /* The screen is in front: asks, once, unless the person already answered. */
    public func present() {
        guard case .closed(asks: true) = state else { return }
        if let made, foreground.stands(made) { open() } else { ask() }
    }

    /* Asks the phone. The button's too, after a no. */
    public func ask() {
        guard case .closed = state else { return }
        step(.asking) { check, stay in
            let answer = await check.system()
            guard check.still(stay) else { return }
            switch answer {
            case .passed: check.open()
            case .refused: check.state = .closed(asks: false)
            case .unavailable: if check.memoryOnly { check.open() } else { check.state = .password(pending: false, error: nil) }
            }
        }
    }

    /* The typed password, on a phone that can't check. */
    public func answer() {
        guard case .password(pending: false, _) = state, !typed.isEmpty else { return }
        let sent = typed
        typed = ""
        step(.password(pending: true, error: nil)) { check, stay in
            do {
                try await check.password(sent)
                if check.still(stay) { check.open() }
            } catch {
                if check.still(stay) { check.state = .password(pending: false, error: error) }
            }
        }
    }

    /* The words couldn't be had after the check was passed: only they are asked for again. */
    public func retry() { if case .failed = state { open() } }

    /* Done with for good, as when the session it was for was replaced: the prompt goes, and nothing of it shows or asks again. */
    public func retire() {
        task?.cancel()
        made = nil
        typed = ""
        state = .closed(asks: false)
    }

    /* The app left the screen: whatever was under way or shown is over. */
    private func away() {
        task?.cancel()
        made = nil
        typed = ""
        if case .closed = state { return }
        state = .closed(asks: true)
    }

    private func open() {
        step(.reading) { check, stay in
            do {
                let words = try await check.read(PhrasePass())
                if check.still(stay) { check.state = .shown(words) }
            } catch {
                if check.still(stay) { check.state = .failed(error) }
            }
        }
    }

    /* Only one under way at a time. Each says at once what it is, and changes nothing once its stay is over. */
    private func step(_ now: State, _ work: @escaping @MainActor (PhraseCheck, Foreground.Stay) async -> Void) {
        let stay = foreground.stay
        guard foreground.stands(stay) else { return }
        state = now
        task = Task { await work(self, stay) }
    }

    private func still(_ stay: Foreground.Stay) -> Bool { !Task.isCancelled && foreground.stands(stay) }
}

/* Recovery words on screen, with what to record them as saved with. */
public struct OwnPhrase: Hashable, Sendable {
    public let phrase: String
    /* Which phrase it is: the check confirms these words, never a kit made since elsewhere. */
    public let version: UInt64
    /* Whether the server has them as saved. */
    public let confirmed: Bool
    /*
     * The session they were read under: they are recorded as saved, and their recovery key is read, under it and no
     * other, since another account can sign in through the Files app meanwhile. Nil for words with no session of theirs.
     */
    public let session: SharedKeychain.Session?

    public init(phrase: String, version: UInt64, confirmed: Bool = false, session: SharedKeychain.Session?) {
        (self.phrase, self.version, self.confirmed, self.session) = (phrase, version, confirmed, session)
    }
}

extension PhraseCheck where Words == OwnPhrase {
    /*
     * For the words of `vault`'s account, read back from it. `last`, the check there was, stands while it is that same
     * vault's; a session replaced since ends it, and the new one asks for itself.
     */
    public static func own(_ vault: Vault, after last: PhraseCheck?, foreground: Foreground = .shared,
                           system: @escaping @MainActor () async -> ScreenLockAnswer = { await ScreenLock.ask(PhraseAskWords.ask) }) -> PhraseCheck {
        if let last, last.reads === vault { return last }
        last?.retire()
        let check = PhraseCheck(foreground: foreground, system: system, password: { try await vault.checkPassword($0) }) { try await vault.recoveryPhrase($0) }
        check.reads = vault
        return check
    }

    /*
     * For words this phone has just made for `owner` and still holds, asked for in `stay`. `onlyHere`: no session came of
     * them, or nothing says they are the account's, so a phone that can't check shows them.
     *
     * Otherwise they are the account's, and shown only while the vault in use and the session stored are `owner`'s: the
     * app follows a sign-in from the Files app a moment after it. Once they aren't, or that session ended, `gone` says so,
     * with the session that ended if one did: the account can be asked for them again, and a screen with no other way out
     * must not stay.
     */
    public static func made(_ phrase: String, version: UInt64, of owner: AccountOwner, in stay: Foreground.Stay, onlyHere: Bool,
                            foreground: Foreground = .shared,
                            system: @escaping @MainActor () async -> ScreenLockAnswer = { await ScreenLock.ask(PhraseAskWords.ask) },
                            signedIn: @escaping @MainActor () -> SharedKeychain.Session? = { SharedKeychain.sessionInUse },
                            vault: @escaping @MainActor () -> Vault?,
                            gone: @escaping @MainActor (SharedKeychain.Session?) -> Void) -> PhraseCheck {
        func theirs() throws -> Vault {
            guard let vault = vault(), AccountOwner(vault.api.session) == owner, signedIn().map(AccountOwner.init) == owner else {
                gone(nil)
                throw AuthError.message("You’re signed in to another account.")
            }
            return vault
        }
        return PhraseCheck(madeIn: stay, memoryOnly: onlyHere, foreground: foreground, system: system, password: { typed in
            let vault = try theirs()
            do { try await vault.checkPassword(typed) } catch {
                if endsSession(error, current: vault.api.session) { gone(vault.api.session) }
                throw error
            }
        }) { _ in
            OwnPhrase(phrase: phrase, version: version, session: onlyHere ? nil : try theirs().api.session)
        }
    }
}

/*
 * The phone's own check: Face ID or Touch ID, or the passcode. The system's prompt; nothing of the face or finger
 * reaches HushOS.
 */
public enum ScreenLock {
    public static func ask(_ reason: String) async -> ScreenLockAnswer {
        let prompt = Prompt()
        return await withTaskCancellationHandler { await prompt.ask(reason) } onCancel: { prompt.end() }
    }

    /*
     * One system prompt, ended by whoever stops waiting for it. Asked and ended from different threads: its only stored
     * value never changes, and LAContext takes both calls from any thread.
     */
    private final class Prompt: @unchecked Sendable {
        private let context = LAContext()

        func ask(_ reason: String) async -> ScreenLockAnswer {
            await withCheckedContinuation { waiting in
                context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { passed, error in
                    waiting.resume(returning: passed ? .passed : error.map(ScreenLock.answer(to:)) ?? .refused)
                }
            }
        }

        func end() { context.invalidate() }
    }

    /*
     * What an ended prompt means. Dismissed or too many wrong tries is a no. What says the phone can't check at all
     * (no passcode is set) leads to the password instead.
     */
    static func answer(to error: any Error) -> ScreenLockAnswer {
        switch (error as? LAError)?.code {
        case .userCancel, .appCancel, .systemCancel, .userFallback, .authenticationFailed, .biometryLockout, .notInteractive, .invalidContext: .refused
        default: .unavailable
        }
    }
}

/* Said as on Android (PhraseAskWords): the button, and the system's prompt. */
public enum PhraseAskWords {
    public static let show = "Show recovery phrase"
    public static let ask = "Show your recovery phrase"
}
