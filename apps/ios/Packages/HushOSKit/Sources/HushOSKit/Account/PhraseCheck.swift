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
 * - Words made a moment ago (`justMade`) are shown at once: the person has just proved who they are, and has to save them.
 * - The words go when the app leaves the screen (`away`), those too, and coming back asks.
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

    @ObservationIgnored private var made: Bool
    @ObservationIgnored private var task: Task<Void, Never>?
    private let memoryOnly: Bool
    private let system: @MainActor () async -> ScreenLockAnswer
    private let password: @MainActor (String) async throws -> Void
    private let read: @MainActor (PhrasePass) async throws -> Words

    public init(
        justMade: Bool = false, memoryOnly: Bool = false,
        system: @escaping @MainActor () async -> ScreenLockAnswer = { await ScreenLock.ask(PhraseAskWords.ask) },
        password: @escaping @MainActor (String) async throws -> Void = { try await Devices.checkPassword($0) },
        read: @escaping @MainActor (PhrasePass) async throws -> Words
    ) {
        made = justMade
        self.memoryOnly = memoryOnly
        self.system = system
        self.password = password
        self.read = read
    }

    /* The screen is in front: asks, once, unless the person already answered. */
    public func present() {
        guard case .closed(asks: true) = state else { return }
        if made { step { await $0.open() } } else { ask() }
    }

    /* Asks the phone. The button's too, after a no. */
    public func ask() {
        guard case .closed = state else { return }
        state = .asking
        step { check in
            let answer = await check.system()
            guard !Task.isCancelled else { return }
            switch answer {
            case .passed: await check.open()
            case .refused: check.state = .closed(asks: false)
            case .unavailable: if check.memoryOnly { await check.open() } else { check.state = .password(pending: false, error: nil) }
            }
        }
    }

    /* The account's password, on a phone that can't check. */
    public func answer(_ typed: String) {
        guard case .password(pending: false, _) = state, !typed.isEmpty else { return }
        state = .password(pending: true, error: nil)
        step { check in
            do {
                try await check.password(typed)
            } catch {
                if !Task.isCancelled { check.state = .password(pending: false, error: error) }
                return
            }
            if !Task.isCancelled { await check.open() }
        }
    }

    /* The words couldn't be had after the check was passed: only they are asked for again. */
    public func retry() {
        guard case .failed = state else { return }
        step { await $0.open() }
    }

    /* The app left the screen. */
    public func away() {
        made = false
        switch state {
        case .shown, .reading, .failed:
            task?.cancel()
            state = .closed(asks: true)
        case .password(pending: true, _):
            task?.cancel()
            state = .password(pending: false, error: nil)
        case .password, .closed, .asking: break
        }
    }

    private func open() async {
        state = .reading
        do {
            let words = try await read(PhrasePass())
            if !Task.isCancelled { state = .shown(words) }
        } catch {
            if !Task.isCancelled { state = .failed(error) }
        }
    }

    /* Only one under way at a time: each begins from a state in which none is. */
    private func step(_ work: @escaping @MainActor (PhraseCheck) async -> Void) {
        task = Task { await work(self) }
    }
}

/*
 * The phone's own check: Face ID or Touch ID, or the passcode. The system's prompt; nothing of the face or finger
 * reaches HushOS.
 */
public enum ScreenLock {
    public static func ask(_ reason: String) async -> ScreenLockAnswer {
        let context = LAContext()
        return await withTaskCancellationHandler {
            do {
                return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) ? .passed : .refused
            } catch {
                return answer(to: error)
            }
        } onCancel: { context.invalidate() }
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
