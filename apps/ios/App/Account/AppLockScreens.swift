import HushOSKit
import SwiftUI
import UIKit

/*
 * The app lock on screen (docs/phone-lock-design.md 8). The lock screen has a window of its own, above sheets and notices and
 * beneath the app switcher's cover: it is up before the app is seen again, whatever was open, and nothing beneath it can be
 * touched or read out.
 */
@MainActor
enum LockWindow {
    private static var window: UIWindow?
    private static weak var model: AppModel?
    private static let gate = LockGate()

    static func install(_ model: AppModel) {
        self.model = model
        AppLock.shared.onChange { _ in Task { @MainActor in look() } }
        look()
    }

    private static var wanted: Bool {
        guard let model, !model.byPassword, model.state != .signedOut, model.state != .deleted else { return false }
        switch AppLock.shared.state {
        case .covered, .locked: return true
        // The keychain doesn't answer: as it was, or locked where the app found it so.
        case .unknown: return window?.isHidden == false || model.state == .locked
        case .off, .open: return model.state == .locked
        }
    }

    static func look() {
        let shown = isUp
        guard wanted != shown else { return gate.ask() }
        if shown {
            window?.isHidden = true
            main?.makeKey()
        } else {
            guard let window = window ?? made() else { return }
            self.window = window
            gate.begin()
            window.makeKeyAndVisible()
            gate.ask()
        }
    }

    private static var main: UIWindow? { window?.windowScene?.windows.first { $0.windowLevel == .normal } }

    private static func made() -> UIWindow? {
        guard let model, let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return nil }
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: LockScreen(gate: gate).environment(model).tint(Alpine.primary))
        host.view.backgroundColor = UIColor(Alpine.ground)
        host.view.accessibilityViewIsModal = true
        window.rootViewController = host
        // Above the notices (.alert + 1); the app switcher's cover, of the same level and shown later, goes over it.
        window.windowLevel = .alert + 2
        return window
    }

    /* The app left the screen: its time runs, and it locks when that is over, while iOS lets it. */
    static func left() {
        gate.begin()
        let time = BackgroundTime("app lock")
        away?.cancel()
        away = Task {
            defer { time.end() }
            guard let rest = await AppLock.shared.left() else { return }
            // Longer than iOS waits for: it stops the app meanwhile, and this goes on whenever the app runs again.
            if rest >= .seconds(20) { time.end() }
            guard (try? await Task.sleep(for: rest, clock: .continuous)) != nil else { return }
            await AppLock.shared.settle()
        }
    }
    private static var away: Task<Void, Never>?

    /* Before anything of the app is seen again. */
    static func entered() {
        away?.cancel()
        look()
        Task {
            let state = await AppLock.shared.entered()
            // Turned off meanwhile by a sign-in from Files.
            model?.lockSays(state)
            // What an app had open in Files until now.
            if AppLock.shared.isOn { await FilesDomain.dropCopies(tries: [.zero]) }
        }
    }

    static func active() { gate.ask(active: true) }
    static var isUp: Bool { window?.isHidden == false }
}

/* The phone's check: asked for once by itself each time the lock screen appears, and after that on a press. */
@MainActor @Observable
final class LockGate {
    private(set) var asking = false
    /* The phone has no key for it any more: only a sign-in goes on. */
    private(set) var gone = false
    @ObservationIgnored private var asked = false
    /* The lock last asked for: a later one has a key of its own. */
    @ObservationIgnored private var lock: String?

    func begin() {
        asked = false
        if let id = AppLock.shared.lockId, id != lock { (lock, gone) = (id, false) }
    }

    /* `active`: said by the scene itself, which hears it before the app's own state has changed. */
    func ask(pressed: Bool = false, active: Bool = UIApplication.shared.applicationState == .active) {
        guard !asking, pressed || !asked && !gone, active, LockWindow.isUp else { return }
        asked = true
        asking = true
        Task {
            defer { asking = false }
            guard let id = AppLock.shared.lockId else { return LockWindow.look() }
            switch await LockKeychain.read(id, reason: "Unlock HushOS") {
            case .key(let key): gone = !AppLock.shared.unlock(id: id, key: key)
            case .gone: gone = true
            case .refused: gone = false
            }
        }
    }
}

private struct LockScreen: View {
    @Environment(AppModel.self) private var model
    let gate: LockGate
    @State private var discarding = false

    var body: some View {
        ScrollView {
            VStack(spacing: Alpine.Space.s3) {
                Image("BrandMark").resizable().frame(width: 72, height: 72)
                    .clipShape(RoundedRectangle(cornerRadius: 21, style: .continuous))
                    .accessibilityLabel("HushOS").padding(.bottom, Alpine.Space.s6)
                if gate.gone {
                    Text("This phone can’t unlock HushOS any more. Sign in with your password.")
                        .font(.body).foregroundStyle(Alpine.ink).multilineTextAlignment(.center)
                    Button { instead() } label: { Text("Use your password").frame(maxWidth: .infinity) }.buttonStyle(PrimaryCapsuleStyle())
                } else {
                    Button { gate.ask(pressed: true) } label: { Text("Unlock").frame(maxWidth: .infinity) }
                        .buttonStyle(PrimaryCapsuleStyle()).disabled(gate.asking)
                    Button("Use your password") { instead() }
                        .font(.body.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.plain)
                        .frame(minHeight: Theme.control).disabled(gate.asking)
                }
            }
            .frame(maxWidth: 360).padding(.horizontal, Alpine.Space.s6)
            .frame(maxWidth: .infinity).containerRelativeFrame(.vertical)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(Alpine.ground.ignoresSafeArea())
        .alert("Discard your changes?", isPresented: $discarding) {
            Button("Discard", role: .destructive) { Task { await model.signInInstead() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("What you haven’t saved will be lost.")
        }
    }

    private func instead() {
        Task {
            // Tried once more: only what still can't be put away is asked about.
            if await AppLock.shared.settle() == .covered { discarding = true } else { await model.signInInstead() }
        }
    }
}

extension LockAfter {
    var words: String {
        switch self {
        case .atOnce: "At once"
        case .one: "After 1 minute"
        default: "After \(rawValue) minutes"
        }
    }
}

/*
 * Settings › Sign-in and security › App lock: the switch, and how long HushOS may be away before it asks. Turning it on proves
 * first that the person could sign in again: with the phone's passcode turned off, that is the only way back.
 */
struct AppLockView: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var on = AppLock.shared.isOn
    @State private var canAsk = LockKeychain.canAsk
    @State private var after = LockAfterChoice.load()
    @State private var asking = false
    @State private var busy = false
    @State private var readable: [Offline.Entry] = []
    @State private var checkingWords = false
    @State private var proving = false
    /* Two-step sign-in went off while the sheet was open. */
    @State private var lookAgain = false
    /* What another app saved into Files while the lock was on: sent once it is off. */
    @State private var waiting = 0

    var body: some View {
        List {
            Section {
                Toggle(isOn: Binding(get: { on }, set: { turn($0) })) { Text("App lock").foregroundStyle(Alpine.ink) }
                    .tint(Alpine.primaryFill).disabled(busy || !on && !canAsk).alpineRow()
            } footer: {
                if !on, !canAsk { Text("Set a passcode on this \(UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone") first") }
                if on, waiting > 0 { Text(waiting == 1 ? "1 file in Files is waiting. Turn App lock off to send it." : "\(waiting) files in Files are waiting. Turn App lock off to send them.") }
            }
            if on {
                Section("Ask again") {
                    ForEach(LockAfter.allCases, id: \.self) { one in
                        Button {
                            if LockAfterChoice.save(one) { after = one } else { NoticeCenter.shared.show(Self.full) }
                        } label: {
                            HStack {
                                Text(one.words).foregroundStyle(Alpine.ink)
                                Spacer()
                                if one == after { Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(Alpine.primary) }
                            }
                            .contentShape(Rectangle())
                        }
                        .accessibilityAddTraits(one == after ? .isSelected : []).alpineRow()
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .animation(.default, value: on)
        .navigationTitle("App lock")
        .screenChrome(title: "App lock")
        // The phone's own settings may have changed it.
        .onChange(of: scenePhase) { _, phase in if phase == .active { canAsk = LockKeychain.canAsk } }
        .task(id: on && scenePhase == .active) { if on { waiting = await FilesDomain.waiting(sure: false) ?? 0 } }
        .alert("Turn on App lock?", isPresented: $asking) {
            Button("Cancel", role: .cancel) {}
            Button("Turn on") { Task { await lookFirst() } }
        } message: {
            Text("HushOS files won’t open in the Files app.")
        }
        .alert(readable.count == 1 ? "A file isn’t encrypted yet" : "Some files aren’t encrypted yet", isPresented: Binding(get: { !readable.isEmpty }, set: { if !$0 { readable = [] } })) {
            Button("Remove from this phone", role: .destructive) {
                let going = readable
                Task { for file in going { await store.removeKept(file.keptID, in: nil) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(readable.count == 1
                ? "\(Self.named(readable.map(\.name))). Free up some space and restart HushOS, or remove it from this phone. It stays in HushOS."
                : "\(Self.named(readable.map(\.name))). Free up some space and restart HushOS, or remove them from this phone. They stay in HushOS.")
        }
        .sheet(isPresented: $checkingWords, onDismiss: { Task { await prove(asked: true) } }) { RecoveryPhraseSheet().environment(store) }
        .sheet(isPresented: $proving, onDismiss: { if lookAgain { lookAgain = false; Task { await prove(asked: false) } } }) {
            TurnOnLockSheet(again: { lookAgain = true }) { on = true }
        }
    }

    private static let full = "This couldn’t be saved. Free up some space, then try again."

    /* Names of files, the first few. */
    private static func named(_ names: [String]) -> String {
        let shown = names.prefix(3).map { "“\($0)”" }.joined(separator: ", ")
        return names.count > 3 ? "\(shown) and \(names.count - 3) more" : shown
    }

    private func turn(_ to: Bool) {
        if to { asking = true } else { Task { await turnOff() } }
    }

    private func lookFirst() async {
        busy = true
        defer { busy = false }
        guard let left = await Offline.apart({ Offline.readableKept() }) else {
            return NoticeCenter.shared.show("Files kept on this phone couldn’t be checked. Restart HushOS and try again.")
        }
        guard left.isEmpty else { return readable = left }
        if let words = await Self.filesWait() { return NoticeCenter.shared.show(words) }
        await prove(asked: false)
    }

    /* Why the lock can't come on yet: Files could no longer send what it has. Nil: nothing waits. */
    fileprivate static func filesWait() async -> String? {
        guard let waiting = await FilesDomain.waiting(sure: true) else { return "The Files app couldn’t be checked. Try again." }
        guard waiting > 0 else { return nil }
        return waiting == 1 ? "1 file in Files hasn’t uploaded yet. Try again once it has." : "\(waiting) files in Files haven’t uploaded yet. Try again once they have."
    }

    /* With no second step, three of the recovery words first, if nobody ever checked them (`asked`: they just were, or it was closed). */
    private func prove(asked: Bool) async {
        busy = true
        defer { busy = false }
        do {
            if try await TwoStep.status()?.on == true { return proving = true }
            if try await Auth.recoveryKey().confirmed { proving = true } else if !asked { checkingWords = true }
        } catch {
            NoticeCenter.shared.show(ErrorWords.say(error) ?? AuthError.unreachable)
        }
    }

    private func turnOff() async {
        guard let id = AppLock.shared.lockId else { return on = AppLock.shared.isOn }
        busy = true
        defer { busy = false }
        switch await LockKeychain.read(id, reason: "Turn off App lock") {
        case .key(let key):
            let off = await AppLock.shared.turnOff(id: id, key: key)
            on = !off
            NoticeCenter.shared.show(off ? "App lock is off" : "App lock couldn’t be turned off. Free up some space, then try again.")
        case .refused: break
        // The phone has no passcode any more: a sign-in is what turns it off.
        case .gone: await AppLock.shared.lock()
        }
    }
}

/* The password and, with two-step sign-in on, the second step: what a new sign-in would ask for. Then the phone's own check. */
private struct TurnOnLockSheet: View {
    let again: () -> Void
    let done: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var step = StepUpModel(.twoStep, lasting: true)
    @State private var password = ""
    @State private var tried = false
    @State private var pending = false
    @State private var error = ""

    var body: some View {
        NavigationStack {
            Form {
                SheetIntro(text: "If you turn off this \(UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "phone")’s passcode, your password is the only way back in.", closer: 7)
                ConfirmPassword(password: $password, tried: tried)
                StepUpSections(step: step, disabled: pending)
                FormProblem(text: error)
                primaryRow(pending ? "Turning on" : "Turn on", disabled: pending) { submit() }
            }
            .alpineGrouped()
            // 16pt between the sentence, the field and the button: the list adds 4 of its own.
            .listSectionSpacing(Alpine.Space.s3)
            .scrollDismissesKeyboard(.interactively)
            .stepSheetTitle("Turn on App lock")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(pending) } }
            .interactiveDismissDisabled(pending)
            .task { await step.prepare() }
        }
    }

    private func submit() {
        tried = true
        guard !password.isEmpty else { return }
        let sending: StepSending?
        do { sending = try step.prove() } catch { if !(error is StepUp.Unready) { self.error = ErrorWords.say(error) ?? "" }; return }
        pending = true
        error = ""
        Task {
            defer { pending = false }
            let owner: AccountOwner
            do {
                let twoStep = try await step.answer(sending)
                owner = try await TwoStep.proveSignIn(password: password, twoStep: twoStep)
            } catch {
                // Turned off elsewhere since the step was asked for: begun again, with the recovery phrase looked at.
                if sending != nil, (try? await TwoStep.status())?.on == false { again(); return dismiss() }
                if let words = await step.failed(error) { self.error = words }
                return
            }
            // By the password alone: two-step is off, also where it was on a moment ago, and then the recovery phrase has to be known.
            if sending == nil {
                do { guard try await Auth.recoveryKey().confirmed else { again(); return dismiss() } } catch { return self.error = ErrorWords.say(error) ?? AuthError.unreachable }
            }
            await turnOn(owner)
            // The step was spent on the proof: the next press needs one of its own.
            if sending != nil, AppLock.shared.state == .off { await step.renew() }
        }
    }

    private func turnOn(_ owner: AccountOwner) async {
        guard let id = LockKeychain.make() else { return error = Self.notOn }
        switch await LockKeychain.read(id, reason: "Turn on App lock") {
        case .key(let key):
            // Minutes may have gone since it was first asked.
            if let words = await AppLockView.filesWait() { return error = words }
            guard await AppLock.shared.turnOn(for: owner, id: id, key: key) else { return error = Self.notOn }
            password = ""
            done()
            NoticeCenter.shared.show("App lock is on")
            // The app left while this was going on: its time runs from then.
            if AppLock.shared.isAway { LockWindow.left() }
            // The lock's own look at them, for what is to be said of it. An app may have one open just now.
            Task { if let words = FilesDomain.stillOpens(await FilesDomain.dropCopies()) { NoticeCenter.shared.show(words, untilRead: true, overLock: true) } }
            dismiss()
        case .refused: break
        case .gone: error = Self.notOn
        }
    }

    private static let notOn = "App lock couldn’t be turned on. Free up some space, then try again."
}
