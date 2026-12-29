import HushOSKit
import LinkPresentation
import SwiftUI
import UIKit

/*
 * Two-step sign-in (docs/two-step-design.md 3 to 7 and 12), as the web has it: the step a sign-in
 * stops at, the step a security change asks for, and the sheets of Settings › Two-step sign-in, where a
 * passkey or security key, an authenticator app or approving on another device is set up, renamed or
 * removed, and the backup codes are shown once and made again (its pages: TwoStepPages.swift). Codes
 * are checked on the server; the recovery phrase is signed on this iPhone and never leaves it; a
 * passkey or security key is asked by the system's sheet (PasskeySheet), only when a button is
 * pressed. The words are the web's and the server's own.
 */

/* MARK: The answer's field */

private extension StepMethod {
    var label: String {
        switch self {
        case .totp: "Code from your authenticator app"
        case .backup: "Backup code"
        case .phrase: "Recovery phrase"
        case .webauthn: "Passkey or security key"
        case .device: "Another device"
        }
    }

    var symbol: String {
        switch self {
        case .totp: "iphone"
        case .backup: "key"
        case .phrase: "text.document"
        case .webauthn: "touchid"
        case .device: "laptopcomputer.and.iphone"
        }
    }

    /* The press that asks another device. */
    static let askAnother = "Use another device"
}

/* The other ways to answer a step inside a form, behind one row: opened, they are rows of their own, each with what it needs. */
private struct OtherWays: View {
    let others: [StepMethod]
    var disabled = false
    let choose: (StepMethod) -> Void
    @State private var open = false

    var body: some View {
        if !others.isEmpty {
            if open {
                ForEach(others, id: \.self) { other in
                    Button { open = false; choose(other) } label: { WayRow(symbol: other.symbol, title: other.name, note: other.needs) }
                        .buttonStyle(.plain).disabled(disabled).alpineRow()
                }
            }
            Button(open ? "Back" : "Use another way") { withAnimation { open.toggle() } }
                .foregroundStyle(Alpine.primary).disabled(disabled).alpineRow()
        }
    }
}

/* The one field a step's answer is typed in: a backup code or the phrase. The app's code has six cells (CodeCells); a passkey or security key has none. */
struct StepField: View {
    let method: StepMethod
    @Binding var draft: StepDraft
    /* Where a word of the phrase is being typed; nil while none is. */
    @Binding var cursor: Int?
    var submit: (() -> Void)?
    @FocusState private var focused: Bool
    var focus = false
    // While the screen is recorded, mirrored or AirPlayed, what is typed is blurred: a code or a phrase in a
    // recording outlives the moment, and a mirrored screen is someone else's (ScreenCapture). The field still works.
    @State private var capture = ScreenCapture.shared

    var body: some View {
        Group {
            switch method {
            case .backup:
                TextField("XXXXX-XXXXX", text: Binding(get: { draft.backup }, set: { draft.backup = String($0.prefix(16)) }))
                    .keyboardType(.asciiCapable).textInputAutocapitalization(.characters)
                    .kerning(1)
            case .phrase:
                // The field the recovery screens type the phrase in (PhraseEntry): no predictions, spelling, smart
                // punctuation or Writing Tools, so the keyboard neither learns the words nor offers them elsewhere.
                PhraseEntry(text: $draft.phrase, cursor: $cursor).frame(minHeight: 112)
            case .totp, .webauthn, .device:
                // Typed in cells of its own, or nothing to type: the step's own button asks the key, or the other device.
                EmptyView()
            }
        }
        .font(.body.monospaced()).foregroundStyle(Alpine.ink)
        .blur(radius: capture.active ? 10 : 0)
        .autocorrectionDisabled()
        .focused($focused)
        .submitLabel(.go)
        .onSubmit { submit?() }
        .accessibilityLabel(method.label)
        .onAppear { if focus { focused = true } }
        // Another method is another field: it takes the cursor once it is on screen, not in the update that makes it.
        .onChange(of: method) {
            cursor = nil
            if focus { Task { @MainActor in focused = true } }
        }
    }
}

/* What is under the field: the complaint about it, or what to type; and for the phrase, how many words so far. */
private struct StepNote: View {
    let method: StepMethod
    let draft: StepDraft
    let problem: String
    var cursor: Int?
    // A sentence about the phrase can name a word of it: blurred while the field is (StepField).
    @State private var capture = ScreenCapture.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            let phrase = method == .phrase ? TypedPhrase(draft.phrase) : nil
            if let phrase {
                Text("\(phrase.known) of 24 words").monospacedDigit().foregroundStyle(phrase.valid ? Alpine.success : Alpine.inkMuted)
            }
            // The label and the field say what to type: nothing beneath but what was wrong with it.
            // What the last press came to stands until something is typed; before one, a word that isn't a recovery word is named already.
            let wrong = problem.isEmpty ? phrase?.problem(typingAt: cursor) ?? "" : problem
            if !wrong.isEmpty { Text(wrong).foregroundStyle(Alpine.danger).blur(radius: phrase != nil && capture.active ? 10 : 0) }
        }
        .font(Theme.Text.footnote)
    }
}

/* The step's fields inside a form that changes the account: under the form's own fields, answered with the same press. */
struct StepUpSections: View {
    @Bindable var step: StepUpModel
    var disabled = false
    @State private var cursor: Int?

    var body: some View {
        if step.step.asked {
            if let method = step.step.shown {
                Section {
                    if method == .webauthn {
                        // No field: the form's own button asks the key when it is pressed.
                        if !step.step.problem.isEmpty { StepNote(method: method, draft: step.step.draft, problem: step.step.problem).alpineRow() }
                    } else if method == .device {
                        // No field either: the other device is asked on a press, and the form's own button sends the change once it approved.
                        if step.asking.idle && !step.step.deviceApproved {
                            Button(StepMethod.askAnother) { step.askDevice() }.foregroundStyle(Alpine.primary).disabled(disabled).alpineRow()
                        } else {
                            DeviceAskView(model: step.asking, inlineAgain: true) { step.askDevice() }.disabled(disabled).alpineRow()
                        }
                    } else if method != .totp {
                        StepField(method: method, draft: Binding(get: { step.step.draft }, set: { step.step.draft = $0; step.step.typed() }), cursor: $cursor)
                            .disabled(disabled).alpineRow()
                    }
                    OtherWays(others: step.step.others, disabled: disabled) { step.choose($0) }
                } header: {
                    VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                        Text("This needs your second step too.")
                            .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).textCase(nil)
                        // The usual way is not on offer, or a newer HushOS has more: one line, never why.
                        if !step.step.note.isEmpty {
                            Text(step.step.note).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).textCase(nil)
                        }
                        FieldLabel(method.label)
                        // On the ground, above the card of the other ways: a clear row in that card would cut its corners off.
                        if method == .totp { cells }
                    }
                    .padding(.top, Alpine.Space.s2)
                    .accessibilityElement(children: .contain)
                } footer: {
                    if method == .device {
                        // Only what the server said of the request, or why it could not be made.
                        if !step.step.problem.isEmpty { Text(step.step.problem).foregroundStyle(Alpine.danger) }
                    } else if method != .webauthn, method != .totp {
                        StepNote(method: method, draft: step.step.draft, problem: step.step.problem, cursor: cursor)
                    }
                }
            } else {
                Section { Text(step.step.nothingLeft).foregroundStyle(Alpine.danger).alpineRow() }
            }
        }
    }

    /* The app's code. The form's own button sends it: a change to the account is never made by a digit. */
    private var cells: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s2) {
            CodeCells(
                label: StepMethod.totp.label, code: step.step.draft.totp,
                type: {
                    let next = StepDraft.code($0)
                    // Only what was typed takes the complaint away: the cells emptied by a refusal are the news.
                    if next != step.step.draft.totp { step.step.draft.totp = next; step.step.typed() }
                    return next
                },
                wrong: step.step.problem, refusals: step.step.refusals, focus: false, secret: true
            )
            .disabled(disabled)
            if !step.step.problem.isEmpty { StepNote(method: .totp, draft: step.step.draft, problem: step.step.problem) }
        }
        .textCase(nil)
    }
}

/*
 * A change's step, for the forms: asked for when the form opens if the account has one, proved with
 * the change, and after a refusal either explained beside its field or asked for afresh.
 */
@Observable
@MainActor
final class StepUpModel {
    var step: StepUp
    /* The request to another device, when that is how this step is answered (DeviceApproval.swift). */
    let asking = DeviceAskModel()

    /* Only what can be answered again counts (App lock): no backup code and no other device. */
    private let lasting: Bool

    init(_ purpose: StepPurpose, lasting: Bool = false) {
        step = StepUp(purpose: purpose)
        self.lasting = lasting
    }

    /* The form opened: an account with the step sees its fields from the start. Quiet when that can't be told; the change's own refusal asks then. */
    func prepare() async {
        guard !step.asked, let status = try? await TwoStep.status(), status.on else { return }
        if let challenge = try? await TwoStep.challenge(step.purpose) { take(challenge) }
    }

    /* A step to answer: a request made for the one before it is let go, and another device is offered only with a key to ask it with. */
    private func take(_ challenge: StepChallenge?, keep: Bool = false, spent: Bool = false) {
        asking.stop()
        var challenge = challenge
        if lasting { challenge?.methods.removeAll { $0 == .backup || $0 == .device } }
        step.take(challenge, keep: keep, spent: spent, passkeys: Passkeys.usableNow, device: !lasting && DeviceApprovals.ownKey != nil)
    }

    /* Use another way. Choosing another device is the press that asks it; choosing anything else lets a request go. */
    func choose(_ method: StepMethod) {
        step.choose(method)
        if method == .device { askDevice() } else { asking.stop() }
    }

    /*
     * Asks another device to approve this step, with this iPhone's own device key. Only from a
     * press: opening a form never sends a prompt. Once it approved, the form's own button sends
     * the change with that request.
     */
    func askDevice() {
        guard let challenge = step.challenge, step.shown == .device, let wire = ApprovalWire.current, let key = DeviceApprovals.ownKey else { return }
        let token = challenge.token
        step.typed()
        asking.begin(
            .init(wire: wire, token: token, purpose: step.purpose.rawValue, key: key),
            approved: { [weak self] answer, _ in
                if case .device(let requestId) = answer.proof { self?.step.approved(ApprovedRequest(token: token, requestId: requestId)) }
            },
            failed: { [weak self] error in
                Task { @MainActor in
                    // Could not be asked: the server's words beside the step, with the other ways still there.
                    guard let self, let words = await self.failed(error) else { return }
                    self.step.say(words)
                }
            }
        )
    }

    /*
     * What the change is about to carry, decided on the press; a passkey or security key is not
     * asked yet. With another device as the way, there is nothing to carry until it approved: the
     * press asks it, if nothing has yet, and the change waits.
     */
    func prove() throws -> StepSending? {
        if step.asked, step.shown == .device, !step.deviceApproved {
            if asking.idle { askDevice() }
            throw StepUp.Unready()
        }
        return try step.prove()
    }

    /*
     * The step's answer, as the change goes out. A passkey or security key is asked here, by the
     * system's sheet, and so only ever on the form's own button. Closed, it throws `KeyUnused`:
     * nothing was sent, and `failed` puts the words beside the step.
     */
    func answer(_ sending: StepSending?) async throws -> StepAnswer? {
        try await sending?.answer(key: PasskeySheet.assert)
    }

    /* This step was taken by a proof whose change then didn't come: another one. Not to be had now, the next press says so. */
    func renew() async { if let challenge = try? await TwoStep.challenge(step.purpose) { take(challenge, keep: true, spent: true) } }

    /* After a failed change: nil when the step's own fields say what happened, else the words for the form. */
    func failed(_ error: Error) async -> String? {
        switch step.failed(error) {
        case .notStep:
            return ErrorWords.say(error)
        case .again:
            // The request the change carried is no longer its answer. `step-pending`: the approval had not landed, and
            // the wait goes on. Anything else ended the request: it can be asked again.
            if asking.phase == .approved, !step.deviceApproved {
                if case StepError.refused(.pending, _) = error { asking.resume() } else { asking.stop() }
            }
            return nil
        case .renew:
            do {
                take(try await TwoStep.challenge(step.purpose), keep: true)
                return nil
            } catch {
                return ErrorWords.say(error)
            }
        }
    }
}

/* MARK: Signing in */

/*
 * The second step of a sign-in: the password was right, and the account asks for its passkey or
 * security key, a code, a backup code or the recovery phrase before anything is handed over. It
 * opens on the way the server put first (the account's default); the others are behind Use another
 * way. A wrong answer stays here; a step that is over goes back to the password with why; a reply
 * that never arrived offers the same answer again. Nothing leaves the person on a screen that can
 * no longer be answered. What is offered and what each failure means is HushOSKit's `SignInStep`.
 */
struct SignInStepView: View {
    @Environment(AppModel.self) private var model
    let pending: PendingSignIn
    @State private var step: SignInStep
    @State private var cursor: Int?
    @State private var busy = false
    /* The request to another device, while that is the way on screen. */
    @State private var asking = DeviceAskModel()
    /* The usual way has been started for this step (`start`). */
    @State private var started = false
    /* Use another way: the list of the others is the page. */
    @State private var choosing = false

    init(pending: PendingSignIn) {
        self.pending = pending
        _step = State(initialValue: SignInStep(challenge: pending.challenge, passkeys: Passkeys.usable(for: pending.origin), device: pending.deviceKey != nil))
    }

    /* With one way left there is nothing to choose: never a list with no way back out of it. */
    private var listing: Bool { choosing && !step.others.isEmpty }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Alpine.Space.s4) {
                SignupHeader(title: listing ? "Use another way" : step.shown?.title ?? StepWords.oneMore, text: listing ? nil : step.shown?.detail.map { Text($0) })
                    .padding(.horizontal, Alpine.Space.s1)
                if !step.notice.isEmpty {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Image(systemName: "exclamationmark.circle").font(Theme.Text.callout.weight(.semibold))
                        Text(step.notice).font(Theme.Text.callout).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .foregroundStyle(Alpine.warning)
                    .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
                    .background(Alpine.warningSoft, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .highContrastEdge(RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .accessibilityElement(children: .combine)
                }
                if listing { ways } else { answer }
                // One row under it: the other ways at the start, Start again at the end, or at the start when it stands alone.
                ViewThatFits(in: .horizontal) {
                    HStack { if offersOthers { another; Spacer(minLength: Alpine.Space.s4); again } else { again; Spacer(minLength: 0) } }
                    VStack(alignment: .leading, spacing: 0) { another; again }
                }
                .buttonStyle(.plain).disabled(busy)
                .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
                .padding(.horizontal, Alpine.Space.s1)
            }
            .padding(.horizontal, Alpine.Space.s4).padding(.top, Alpine.Space.s2).padding(.bottom, Alpine.Space.s4)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Alpine.ground.ignoresSafeArea())
        .onAppear(perform: start)
        // A refusal, or a way taken away, puts the list away: the field it shows is the news.
        .onChange(of: step.refusals) { choosing = false }
        .onChange(of: step.methods) { choosing = false }
        .navigationBarTitleDisplayMode(.inline)
        // Back from a way picked in the list is that list; from the list, the way it was opened over; from the way the step opened on, the password.
        .navigationBarBackButtonHidden(busy || listing || step.picked)
        .toolbar {
            if listing || step.picked, !busy { ToolbarItem(placement: .topBarLeading) { Button("Back", systemImage: "chevron.backward") { back() }.tint(.primary) } }
        }
        // Left (answered, started again, timed out): nothing goes on asking behind a screen that is gone.
        .onDisappear { asking.stop() }
    }

    private var offersOthers: Bool { !step.others.isEmpty && !listing }

    @ViewBuilder private var another: some View {
        if offersOthers {
            Button { choosing = true } label: { Text("Use another way").frame(minHeight: Theme.control).contentShape(Rectangle()) }
        }
    }

    private var again: some View {
        Button { model.cancelStep() } label: { Text("Start again").frame(minHeight: Theme.control).contentShape(Rectangle()) }
    }

    private func back() {
        if listing {
            choosing = false
        } else {
            // The way is left, so a request it made to another device goes too; coming back to that way asks nothing by itself.
            asking.stop()
            step.unpick()
            choosing = true
        }
    }

    /* The other ways, in the server's order, each with what it needs. A request made to another device goes on meanwhile. */
    private var ways: some View {
        VStack(spacing: 0) {
            ForEach(step.others, id: \.self) { other in
                Button { choosing = false; choose(other) } label: {
                    WayRow(symbol: other.symbol, title: other.name, note: other.needs)
                        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3).frame(minHeight: 60)
                }
                .buttonStyle(.plain).disabled(busy)
                if other != step.others.last { Divider().overlay(Theme.divider).padding(.leading, 58) }
            }
        }
        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .alpineCardEdge(RoundedRectangle(cornerRadius: 26, style: .continuous))
    }

    /* The way on screen: its field, or its panel, and the button where it has one. */
    @ViewBuilder private var answer: some View {
        // The usual way is not on offer, or a newer HushOS has more: one line, never why.
        if !step.note.isEmpty { Text(step.note).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).padding(.horizontal, Alpine.Space.s1) }
        if let method = step.shown {
            VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                switch method {
                case .device:
                    if step.deviceApproved, asking.idle {
                        // Approved, and the answer that carried it got no verdict: the button sends the same one again.
                        ApprovedLine().padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s4)
                    } else {
                        // Nothing is typed here: the other device's QR code, then the code to type there.
                        DeviceAskView(model: asking, inlineAgain: false) { askDevice() }
                    }
                case .webauthn:
                    // A passkey or security key has no field: the button below asks it.
                    EmptyView()
                case .totp:
                    CodeCells(
                        label: method.label, code: step.draft.totp, type: { if !busy, step.typed(code: $0) { submit() }; return step.draft.totp }, submit: { submit() },
                        wrong: step.fieldError, refusals: step.refusals, checking: busy, secret: true
                    )
                    // On the edge of the title and the links under it.
                    .padding(.horizontal, Alpine.Space.s1)
                case .backup, .phrase:
                    StepField(method: method, draft: $step.draft, cursor: $cursor, submit: { submit() }, focus: true)
                        .disabled(busy)
                        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
                        .frame(minHeight: 52)
                        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
                        .alpineCardEdge(RoundedRectangle(cornerRadius: 26, style: .continuous))
                }
                if method == .phrase || !step.fieldError.isEmpty {
                    StepNote(method: method, draft: step.draft, problem: step.fieldError, cursor: cursor).padding(.horizontal, Alpine.Space.s1)
                }
            }
            if pressable(method) {
                Button(action: { submit() }) {
                    Text(action).font(.body.weight(.semibold)).frame(maxWidth: .infinity)
                }
                .buttonStyle(PrimaryCapsuleStyle(height: 52))
                .disabled(busy)
            }
        } else {
            // Nothing this build knows was offered: update. The ways ran out after refusals: updating would not help.
            Text(step.nothingLeft).font(Theme.Text.callout).foregroundStyle(Alpine.danger).padding(.horizontal, Alpine.Space.s1)
        }
    }

    /*
     * Whether the way has a button now. Another device has none while it is asked: its approval signs in. Nor has the
     * app's code, which its sixth digit sends, until one that was sent got no verdict: Try again.
     */
    private func pressable(_ method: StepMethod) -> Bool {
        switch method {
        case .device: !(step.lost == nil && (asking.out || asking.phase == .approved))
        case .totp: !busy && step.draft.totp.count == CodeCells.digits
        case .webauthn, .backup, .phrase: true
        }
    }

    /* The one button: it sends what was typed, or asks the key or the other device. */
    private var action: String {
        if busy { return "Checking" }
        if step.lost != nil { return StepWords.tryAgain }
        switch step.shown {
        case .webauthn: return StepMethod.webauthn.title
        case .totp: return StepWords.tryAgain
        case .device:
            if case .ended = asking.phase { return StepWords.askAgain }
            if !asking.idle { return StepWords.askWaiting }
            // An approval is held: the same answer goes again, and the other device is not asked for another.
            return step.sendsAgain ? StepWords.tryAgain : StepMethod.askAnother
        default: return "Continue"
        }
    }

    /*
     * Use another way. Choosing another device is the press that asks it, unless an approval is
     * still held for this step: the button sends that again. Choosing anything else lets a request go.
     */
    private func choose(_ method: StepMethod) {
        step.choose(method)
        if method != .device { asking.stop() } else if !step.sendsAgain { askDevice() }
    }

    /*
     * Asks another device, with the key this sign-in holds for it (the phone's own, or the one made
     * for this sign-in): as the step opens on it, or from a press. Once approved the step is answered with the request,
     * and the app is signed in; a request that ended stays on screen with Ask again.
     */
    private func askDevice() {
        guard !busy, step.shown == .device, let key = pending.deviceKey else { return }
        step.asking()
        asking.begin(
            .init(wire: .signIn(origin: pending.origin), token: pending.challenge.token, purpose: "login", key: key.publicKey),
            approved: { answer, _ in
                // The approval is the step's from here: an answer that gets no verdict is offered again, not asked for again.
                step.approved(answer)
                busy = true
                defer { busy = false }
                try await model.answerStep(.ready(answer))
            },
            failed: { error in
                // Could not be asked (the server's words, and the other ways), or the approval's answer failed: the step keeps
                // the approval unless it refused it (`SignInStep.failed`), and a lost reply's answer goes again as it went.
                if let over = step.failed(error, tried: .device, answer: asking.answer) {
                    model.cancelStep(over, token: pending.challenge.token)
                }
            }
        )
    }

    /* `quiet`: the sheet the step opened by itself. Closed, it says nothing: the button asks again. */
    private func submit(quiet: Bool = false) {
        // Another device is asked, or asked again, from here; an approval it already gave goes the usual road below, as it went.
        if step.shown == .device, !step.sendsAgain {
            askDevice()
            return
        }
        // The press decides what goes. For a passkey or security key the system's sheet opens from here.
        guard !busy, let sending = step.press() else { return }
        let before = step
        busy = true
        Task {
            var sent: StepAnswer?
            do {
                try await model.answerStep(sending) { sent = $0 }
            } catch {
                // A sheet that was closed sent nothing and keeps the step; a lost reply keeps the answer to send again.
                if let over = step.failed(error, tried: sending.method, answer: sent) {
                    model.cancelStep(over, token: pending.challenge.token)
                } else if quiet, sent == nil, step.methods == before.methods {
                    // The sheet that opened by itself was closed: nothing to say about it.
                    step = before
                }
            }
            busy = false
        }
    }

    /* The usual way starts by itself, once for each step: the key's sheet, or the request to another device. */
    private func start() {
        guard !started else { return }
        started = true
        switch step.shown {
        case .webauthn: submit(quiet: true)
        case .device: askDevice()
        default: break
        }
    }
}

/* MARK: The sheets of Settings › Two-step sign-in (its pages are in TwoStepPages.swift) */

/* The password, asked again before any change to the step. */
struct ConfirmPassword: View {
    @Binding var password: String
    let tried: Bool

    var body: some View {
        Section {
            PasswordField(label: "Password", text: $password, content: nil).alpineRow()
        } footer: {
            if tried && password.isEmpty { Text("Enter your password.").foregroundStyle(Alpine.danger) }
        }
    }
}

struct FormProblem: View {
    let text: String
    var body: some View {
        if !text.isEmpty { Section { Text(text).foregroundStyle(Alpine.danger).alpineRow() } }
    }
}

/* A sheet's opening words, as the other account sheets say theirs. */
struct SheetIntro: View {
    let text: String
    var body: some View {
        // A sheet whose title says it all has no opening words, and no empty section in their place.
        if !text.isEmpty { Section {} header: { Text(text).font(Theme.Text.callout).foregroundStyle(Alpine.ink).textCase(nil).padding(.bottom, -7) } }
    }
}

extension View {
    /* A sheet that asks for the password: 16pt between its sentence, its fields and its button. The list adds 4 of its own, and 7 under the sentence (`SheetIntro`). */
    func passwordSheet() -> some View { alpineGrouped().listSectionSpacing(Alpine.Space.s3) }

    /*
     * A sheet's title in its bar. These are questions and instructions ("Remove this passkey or
     * security key?"), longer than a bar's title usually is: it shrinks to fit before it is cut off.
     */
    func stepSheetTitle(_ title: String) -> some View {
        navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text(title).font(.headline).foregroundStyle(Alpine.ink).lineLimit(1).minimumScaleFactor(0.7)
                        .accessibilityAddTraits(.isHeader)
                }
            }
    }
}

/* The offer to remove the other devices when the step is turned on, as every method's setup makes it. */
private struct RemoveOthersOffer: View {
    @Binding var ticked: Bool
    let offer: OthersOffer
    let disabled: Bool

    var body: some View {
        if offer.shown {
            Section {
                Button { ticked.toggle() } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        Image(systemName: ticked ? "checkmark.circle.fill" : "circle").font(.title2)
                            .foregroundStyle(ticked ? Alpine.primary : Alpine.inkMuted).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(offer.title).foregroundStyle(Alpine.ink)
                            Text(offer.note).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .disabled(disabled).alpineRow()
                .accessibilityRepresentation { Toggle("\(offer.title). \(offer.note)", isOn: $ticked).disabled(disabled) }
            }
        }
    }
}

/* The removal of other devices, which runs behind the backup codes and never holds them or their sheet. */
private typealias RemovingOthers = DeviceSetup.Removing

/*
 * A sheet whose backup codes are on screen, or on their way: they are shown this once, so it isn't swiped away, and the app lock
 * leaves it open behind the lock screen.
 */
private struct StaysUp: ViewModifier {
    @MainActor final class Held { var now = false, end: (() -> Void)? }
    let held: Bool
    @State private var state = Held()

    func body(content: Self.Content) -> some View {
        content.interactiveDismissDisabled(held)
            .onChange(of: held, initial: true) { state.now = held }
            .onAppear { if state.end == nil { state.end = AppLock.shared.keepsWork { [state] in await !state.now } } }
            .onDisappear { state.end?(); state.end = nil }
    }
}

private extension View {
    func staysUp(while held: Bool) -> some View { modifier(StaysUp(held: held)) }
}

/* The backup codes a first method came with: shown once, with how the removal of the other devices behind them is going. */
private struct TurnedOnCodes: View {
    let codes: [String]
    let email: String
    let removing: RemovingOthers
    let done: () -> Void

    var body: some View {
        BackupCodesList(codes: codes, email: email, intro: StepWords.codesIntro, done: done)
        if removing == .running {
            Section {} footer: { Text("Removing your other devices") }
        } else if removing == .failed {
            Section {} footer: { Text(StepWords.othersNotRemoved).foregroundStyle(Alpine.danger) }
        }
    }
}

@MainActor func primaryRow(_ title: String, disabled: Bool, action: @escaping () -> Void) -> some View {
    Section {
        Button(action: action) { Text(title).frame(maxWidth: .infinity) }
            .buttonStyle(PrimaryCapsuleStyle()).disabled(disabled)
            .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
    }
}

/* This phone only, and gone in two minutes (the pasteboard's own expiry, as the recovery phrase's copy sets): not Universal Clipboard, not every app that reads the board later. */
@MainActor private func copyBriefly(_ text: String) {
    UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
}

/* The ten codes, shown once: to save wherever the person keeps such things, to copy, or to write down. */
private struct BackupCodesList: View {
    let codes: [String]
    let email: String
    let intro: String
    let done: () -> Void
    @State private var capture = ScreenCapture.shared
    /* Saved or copied: nobody has to say they wrote them down. */
    @State private var kept = false

    var body: some View {
        SheetIntro(text: intro)
        Section {
            if capture.active {
                Label("Hidden while your screen is recorded or shared.", systemImage: "eye.slash")
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).alpineRow()
            } else {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: Alpine.Space.s2), count: 2), alignment: .leading, spacing: Alpine.Space.s2) {
                    ForEach(codes, id: \.self) { code in
                        Text(code).font(.body.monospaced()).foregroundStyle(Alpine.ink).lineLimit(1).minimumScaleFactor(0.7)
                            .padding(.horizontal, Alpine.Space.s2).padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Alpine.ground, in: RoundedRectangle(cornerRadius: Alpine.Radius.control))
                    }
                }
                .padding(.vertical, Alpine.Space.s2)
                .accessibilityElement(children: .contain).accessibilityLabel("Backup codes")
                .alpineRow()
            }
        }
        BareSection {
            VStack(spacing: Alpine.Space.s3) {
            // The share sheet without its own Copy: that one puts the codes on the general pasteboard for good, where
            // every app reads them and Universal Clipboard carries them to other devices. Copy above is the only way
            // they reach the clipboard, on this phone only and for two minutes (`copyBriefly`).
                Button { CodesShare.present(TwoStep.codesNote(codes, email: email)) { kept = true } } label: { Text("Save the codes").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                Button {
                    copyBriefly(codes.joined(separator: "\n"))
                    kept = true
                    NoticeCenter.shared.show("Backup codes copied. Cleared from the clipboard in two minutes.")
                } label: { Text("Copy").frame(maxWidth: .infinity) }
                    .buttonStyle(SecondaryCapsuleStyle())
                Button(kept ? "Done" : "I wrote them down", action: done)
                    .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).frame(minHeight: 44)
            }
        }
    }
}

/* The backup codes as a note, through the share sheet (Save to Files, Print, a password manager), never its Copy, and not into HushOS, where nobody signing in can read them. */
@MainActor
enum CodesShare {
    /* What the sheet may not do with them. */
    static let excluded: [UIActivity.ActivityType] = [.copyToPasteboard]
    private static let title = "HushOS backup codes"

    private static func about(_ key: UIActivityItemsConfigurationMetadataKey) -> Any? {
        if key == .title { return title }
        guard key == .linkPresentationMetadata else { return nil }
        let shown = LPLinkMetadata()
        shown.title = title
        // Without one the sheet draws an empty grid in its place.
        shown.iconProvider = UIImage(named: "BrandMark").map(NSItemProvider.init(object:))
        return shown
    }

    /* `saved`: something took them; closed without a choice, or put into HushOS itself, nothing did (`RecoveryKit.kept`). */
    static func present(_ note: String, saved: @escaping () -> Void) {
        let item = NSItemProvider(object: note as NSString)
        item.suggestedName = title + ".txt"
        // Marked as a recovery kit is, so Save to HushOS isn't offered for them either.
        item.registerDataRepresentation(forTypeIdentifier: RecoveryKit.mark, visibility: .all) { done in done(Data(), nil); return nil }
        // Named by hand, for the sheet's own heading and as a mail's subject: an item provider brings neither.
        let named = UIActivityItemsConfiguration(itemProviders: [item])
        named.metadataProvider = { about($0) }
        named.perItemMetadataProvider = { _, key in about(key) }
        let sheet = UIActivityViewController(activityItemsConfiguration: named)
        sheet.excludedActivityTypes = excluded
        sheet.completionWithItemsHandler = { activity, completed, _, _ in
            if completed, RecoveryKit.kept(by: activity?.rawValue, app: Bundle.main.bundleIdentifier ?? "com.hushos.app") { saved() }
        }
        TextPrompt.topController()?.present(sheet, animated: true)
    }
}

/*
 * Adding an authenticator app: the password (and the step, once it is on), the key to add to the
 * app, a code from the app to confirm, and, when it is the account's first method, the backup codes.
 */
struct AuthenticatorSheet: View {
    /* `on`: the account's first method, which turns the step on. `add`: an app beside its keys. `replace`: a new app for the old. */
    enum Mode: String { case on, add, replace }

    let mode: Mode
    let email: String
    let done: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var step = StepUpModel(.twoStep)
    @State private var password = ""
    @State private var tried = false
    @State private var pending = false
    @State private var error = ""
    /* No app opened the key's link: this page's own complaint, until a code is typed. The request's stays until the next press. */
    @State private var unopened = false
    @State private var app: TotpEnrolment?
    @State private var code = ""
    /* The server's words for the last code, until another is typed; and how many it refused. */
    @State private var refused = ""
    @State private var refusals = 0
    /* How many other devices are signed in, for the words only: nil until the list answers, or when it doesn't. */
    @State private var others: Int?
    @State private var signOutOthers = true
    @State private var codes: [String]?
    @State private var removing = RemovingOthers.no
    @State private var capture = ScreenCapture.shared

    private var replacing: Bool { mode == .replace }

    private var codeReady: Bool { code.count == CodeCells.digits }

    /* What is wrong with the code, beneath its cells. */
    private var codeProblem: String { tried && !codeReady ? "Enter the 6-digit code the app shows." : refused }

    var body: some View {
        NavigationStack {
            Form {
                if let codes {
                    TurnedOnCodes(codes: codes, email: email, removing: removing) {
                        // The codes' sheet no longer says it: closing it does, once.
                        done("Two-step sign-in is on.")
                        dismiss()
                    }
                } else if let app {
                    Section {
                        if let link = app.link {
                            Button("Open in authenticator app") {
                                AppLock.shared.goingOut()
                                openURL(link) { opened in
                                    if !opened { unopened = true }
                                }
                            }
                            .foregroundStyle(Alpine.primary).alpineRow()
                        }
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Or type this key into the app").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                                if capture.active {
                                    Text("Hidden while your screen is recorded or shared.").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                                } else {
                                    // Not selectable: the system's own Copy would put the key on a clipboard nothing clears. Copy key does.
                                    Text(app.grouped).font(.callout.monospaced()).foregroundStyle(Alpine.ink)
                                }
                            }
                            Spacer()
                            Button("Copy key") {
                                copyBriefly(app.secret)
                                NoticeCenter.shared.show("Key copied. Cleared from the clipboard in two minutes.")
                            }
                            .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless)
                        }
                        .alpineRow()
                    }
                    Section {
                        CodeCells(
                            label: "Code from your authenticator app", code: code,
                            type: { let next = StepDraft.code($0); if next != code { (code, refused, unopened) = (next, "", false) }; return next },
                            wrong: codeProblem, refusals: refusals, checking: pending, focus: false, secret: true
                        )
                        .disabled(pending)
                        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s2)
                        .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
                    } header: {
                        FieldLabel("Code from your authenticator app")
                    } footer: {
                        if !codeProblem.isEmpty { Text(codeProblem).foregroundStyle(Alpine.danger) }
                    }
                    FormProblem(text: unopened ? "No app here opened it. Type the key into your authenticator app." : error)
                    primaryRow(pending ? "Checking" : mode == .replace ? "Replace app" : mode == .on ? "Turn on" : "Add app", disabled: pending) { confirm() }
                } else {
                    ConfirmPassword(password: $password, tried: tried)
                    StepUpSections(step: step, disabled: pending)
                    // Offered whenever the step is being turned on; never beside a key or for a new app.
                    if mode == .on { RemoveOthersOffer(ticked: $signOutOthers, offer: OthersOffer(listed: others), disabled: pending) }
                    FormProblem(text: error)
                    primaryRow(pending ? "Checking" : "Continue", disabled: pending) { start() }
                }
            }
            .passwordSheet()
            .scrollDismissesKeyboard(.interactively)
            .stepSheetTitle(title)
            .toolbar { if codes == nil { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(pending) } } }
            .staysUp(while: codes != nil || pending)
            // Once the step is on (a new app, or an app beside a key) it is needed from the start: its fields are there when the sheet opens.
            .task { if mode != .on { await step.prepare() } }
            .task { if mode == .on { others = (try? await Devices.list())?.filter { !$0.current }.count } }
        }
    }

    private var title: String {
        if codes != nil { return "Save your backup codes" }
        if app != nil { return replacing ? "Add your new authenticator app" : "Add your authenticator app" }
        return replacing ? "Replace your authenticator app?" : "Add an authenticator app"
    }

    private func start() {
        tried = true
        guard !password.isEmpty else { return }
        let sending: StepSending?
        do { sending = try step.prove() } catch { if !(error is StepUp.Unready) { self.error = ErrorWords.say(error) ?? "" }; return }
        pending = true
        error = ""
        Task {
            do {
                // A passkey or security key is asked here, on this press.
                let twoStep = try await step.answer(sending)
                app = try await TwoStep.startAuthenticator(password: password, twoStep: twoStep)
                tried = false
            } catch {
                if let words = await step.failed(error) { self.error = words }
            }
            pending = false
        }
    }

    private func confirm() {
        guard let app else { return }
        tried = true
        guard codeReady else { return }
        pending = true
        (error, refused, unopened) = ("", "", false)
        Task {
            do {
                guard case .turnedOn(let made) = try await TwoStep.confirmAuthenticator(id: app.id, code: code) else {
                    // Turning the step on always comes back with the codes. An answer without them is not the
                    // server's answer to that: nothing is claimed, and the settings behind are read again.
                    if mode == .on { throw StepError.lost(StepWords.lostTurnedOn) }
                    // The server answers the same for a new app and for one added beside a key.
                    done(replacing ? "Authenticator app replaced." : "Authenticator app added.")
                    dismiss()
                    return
                }
                // The codes first: they are shown once, and nothing that follows may cost them.
                codes = made
                done("")
                // Then the other devices, which signed in before the step was on: removed whenever the box is ticked,
                // whatever the list said (the server removes none when there are none). It runs behind the codes and
                // never holds them or this sheet: Done closes it meanwhile, and a failure is then a notice.
                // Only when turning the step on: a new app, or one beside a key, never removes a device, whatever the box last said.
                if signOutOthers && mode == .on {
                    removing = .running
                    let typed = password
                    Task {
                        do {
                            try await Devices.removeOthers(password: typed)
                            removing = .no
                            done("")
                        } catch {
                            removing = .failed
                            NoticeCenter.shared.show(StepWords.othersNotRemoved, important: true)
                        }
                    }
                }
                password = ""
            } catch {
                switch AppCodeOutcome.after(error) {
                case .over(let said)?:
                    (self.app, code, tried, self.error) = (nil, "", false, said)
                case .wrong(let said)?:
                    (code, tried, refused) = ("", false, said)
                    refusals += 1
                case .failed(let said)?:
                    self.error = said
                case nil:
                    break
                }
                // Any failure but the set-up's end may hide a change that went through (a lost reply, a dropped
                // connection, a gateway's 502): the settings behind are read again to show which.
                if self.app != nil { done("") }
            }
            pending = false
        }
    }
}

/*
 * Removing a method: the password and the step itself. The account's only method is not removed but
 * turned off, with the step; any other leaves the rest as they are.
 */
struct RemoveMethodSheet: View {
    let method: TwoStepStatus.Method
    /* The account's only method: removing it turns the step off. */
    let last: Bool
    let done: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var step = StepUpModel(.twoStep)
    @State private var password = ""
    @State private var tried = false
    @State private var pending = false
    @State private var error = ""
    /* The server said it is the only method now: the others were removed somewhere else since this opened. */
    @State private var onlyMethod = false

    /* What this removal does: turns the step off. Said, and only then sent without `stepStays`. */
    private var turnsOff: Bool { last || onlyMethod }
    private var app: Bool { method.kind == "totp" }
    /* Approve on another device: turned off, never "removed", whether or not it is the last method. */
    private var device: Bool { method.kind == "device" }

    private var title: String {
        if turnsOff { return "Turn off two-step sign-in?" }
        if device { return "Turn off \(StepKind.device.words)?" }
        return app ? "Remove your authenticator app?" : "Remove this passkey or security key?"
    }

    private var intro: String {
        if turnsOff { return "Your password alone will sign you in. Your backup codes stop working." }
        if device { return "Your other devices will no longer approve your sign-ins." }
        if app { return "Its codes will stop working for sign-in." }
        return "\(method.name.flatMap { $0.isEmpty ? nil : $0 } ?? "This key") will stop working for sign-in."
    }

    private var action: String {
        if turnsOff || device { return pending ? "Turning off" : "Turn off" }
        return pending ? "Removing" : "Remove"
    }

    var body: some View {
        NavigationStack {
            Form {
                SheetIntro(text: intro)
                ConfirmPassword(password: $password, tried: tried)
                StepUpSections(step: step, disabled: pending)
                FormProblem(text: error)
                Section {
                    Button { submit() } label: {
                        Text(action)
                            .foregroundStyle(pending ? Theme.offInk : Alpine.onFill).frame(maxWidth: .infinity)
                            .capsuleLabel(Theme.control)
                            .background(pending ? Theme.quiet : Alpine.dangerFill, in: Capsule())
                    }
                    .buttonStyle(.plain).disabled(pending)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
            }
            .passwordSheet()
            .scrollDismissesKeyboard(.interactively)
            .stepSheetTitle(title)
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
            do {
                // A passkey or security key is asked here, on this press; closed, nothing is sent and nothing was removed.
                let twoStep = try await step.answer(sending)
                let on = try await TwoStep.removeMethod(method.id, password: password, twoStep: twoStep, stepStays: !turnsOff)
                // What is said follows the server's answer: the step is off only when it says so.
                done(TwoStep.removedWords(kind: method.kind, on: on))
                dismiss()
            } catch let unused as KeyUnused {
                // Nothing was sent: there is nothing behind to read again.
                _ = await step.failed(unused)
            } catch {
                // Any failure may hide a removal that went through (a lost reply, a dropped connection, a gateway's 502): the
                // settings behind are read again, so they never keep saying On on a guess.
                done("")
                // Nothing was removed: the sheet says what it does now, and waits for another press.
                if case StepError.refused(.lastMethod, _) = error { onlyMethod = true }
                if let words = await step.failed(error) { self.error = words }
            }
            pending = false
        }
    }
}

/*
 * Adding a passkey or security key: the password (and the step, once it is on), then the key
 * itself, asked by the system's sheet on the press of Add, with a name for it if the person wants
 * one. The account's first method turns the step on, and its backup codes follow.
 */
struct KeySheet: View {
    /* The account has no method yet: this key turns the step on. */
    let first: Bool
    let email: String
    let done: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var step = StepUpModel(.twoStep)
    @State private var password = ""
    @State private var tried = false
    @State private var pending = false
    @State private var error = ""
    /* What the key is asked, with the registration token its answer goes back with: good for one answer. */
    @State private var started: KeyCreation?
    @State private var name = ""
    @State private var others: Int?
    @State private var signOutOthers = true
    @State private var codes: [String]?
    @State private var removing = RemovingOthers.no

    private var title: String {
        if codes != nil { return "Save your backup codes" }
        return started != nil ? "Add your passkey" : "Add a passkey"
    }

    var body: some View {
        NavigationStack {
            Form {
                if let codes {
                    TurnedOnCodes(codes: codes, email: email, removing: removing) {
                        // The codes' sheet no longer says it: closing it does, once.
                        done("Two-step sign-in is on.")
                        dismiss()
                    }
                } else if started != nil {
                    SheetIntro(text: "Your phone asks for your fingerprint, face or security key next.")
                    Section {
                        TextField("Security key", text: Binding(get: { name }, set: { name = Self.fitted($0); error = "" }))
                            .autocorrectionDisabled().disabled(pending).alpineRow()
                    } header: {
                        FieldLabel("Name")
                    } footer: {
                        Text("Optional.")
                    }
                    FormProblem(text: error)
                    // The system's sheet opens on this press, and only on it.
                    primaryRow(pending ? "Waiting for your key" : first ? "Add and turn on" : "Add", disabled: pending) { add() }
                } else {
                    ConfirmPassword(password: $password, tried: tried)
                    StepUpSections(step: step, disabled: pending)
                    // Offered whenever the step is being turned on.
                    if first { RemoveOthersOffer(ticked: $signOutOthers, offer: OthersOffer(listed: others), disabled: pending) }
                    FormProblem(text: error)
                    primaryRow(pending ? "Checking" : "Continue", disabled: pending) { start() }
                }
            }
            .passwordSheet()
            .scrollDismissesKeyboard(.interactively)
            .stepSheetTitle(title)
            .toolbar { if codes == nil { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(pending) } } }
            .staysUp(while: codes != nil || pending)
            // Once the step is on it is needed from the start: its fields are there when the sheet opens.
            .task { if !first { await step.prepare() } }
            .task { if first { others = (try? await Devices.list())?.filter { !$0.current }.count } }
        }
    }

    /* No more than the 40 characters a name may have, counted as the server counts them. */
    private static func fitted(_ typed: String) -> String {
        var name = typed
        while name.unicodeScalars.count > 40 { name.removeLast() }
        return name
    }

    private func start() {
        tried = true
        guard !password.isEmpty else { return }
        let sending: StepSending?
        do { sending = try step.prove() } catch { if !(error is StepUp.Unready) { self.error = ErrorWords.say(error) ?? "" }; return }
        pending = true
        error = ""
        Task {
            do {
                // With a key already on the account, the step may itself be answered by one: asked here, on this press.
                let twoStep = try await step.answer(sending)
                started = try await TwoStep.startKey(password: password, twoStep: twoStep)
                tried = false
            } catch {
                if let words = await step.failed(error) { self.error = words }
            }
            pending = false
        }
    }

    private func add() {
        guard let started else { return }
        if let problem = TwoStep.nameProblem(name, required: false) { error = problem; return }
        pending = true
        error = ""
        Task {
            do {
                let registration = try await PasskeySheet.make(started)
                let added = try await TwoStep.addKey(started, name: name, registration: registration)
                guard !added.backupCodes.isEmpty else {
                    // Turning the step on always comes back with the codes. An answer without them is not the
                    // server's answer to that: nothing is claimed, and the settings behind are read again.
                    if first { throw StepError.lost(StepWords.lostTurnedOn) }
                    done("Passkey or security key added.")
                    dismiss()
                    return
                }
                // The codes first: they are shown once, and nothing that follows may cost them.
                codes = added.backupCodes
                done("")
                // Then the other devices, which signed in before the step was on, as the authenticator app's setup removes them.
                if signOutOthers && first {
                    removing = .running
                    let typed = password
                    Task {
                        do {
                            try await Devices.removeOthers(password: typed)
                            removing = .no
                            done("")
                        } catch {
                            removing = .failed
                            NoticeCenter.shared.show(StepWords.othersNotRemoved, important: true)
                        }
                    }
                }
                password = ""
            } catch let unused as KeyUnused {
                // The sheet was closed, or no key answered: nothing was sent, and the same setup still stands.
                error = unused.message
            } catch {
                // Anything the server answered ends the setup (a registration is good for one answer), and any failure may
                // hide a key that was added: back to the password with why, and the settings behind are read again.
                self.started = nil
                tried = false
                done("")
                if let words = ErrorWords.say(error) { self.error = words }
            }
            pending = false
        }
    }
}

/*
 * Turning on Approve on another device: which of the account's devices is to approve, the password
 * (and the step, once it is on), then one real approval from that device and the code it then
 * shows, typed here. The account's first method turns the step on: its backup codes follow, and
 * the other devices are offered for removal, all but this one and the one that approved.
 *
 * The list alone proves nothing: a device's name and kind are its own words, and someone with the
 * password can sign in as "Maya’s iPhone". So none is ever chosen for the person, this iPhone
 * shows no code and no QR code for the request, and the approval is not enough: the device that
 * approved draws a code and shows it, and it is typed here. A device they are not holding shows
 * nothing to type. This iPhone has nothing to check the code against (it is in nothing the
 * server sends here), so it goes as typed and the server compares, once: a wrong one ends that
 * request, and the same device is asked again for a new code.
 *
 * What may be sent when, and when the sheet may close, is HushOSKit's `DeviceSetup`: nothing goes
 * out with no device chosen, nothing on the approval alone, and nothing closes the sheet over a
 * confirmation that is out.
 */
struct DeviceMethodSheet: View {
    let email: String
    let done: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var step = StepUpModel(.twoStep)
    @State private var setup: DeviceSetup
    @State private var password = ""
    @State private var tried = false
    @State private var pending = false
    @State private var error = ""
    @State private var asking = DeviceAskModel()
    /* The code the approving device shows, as it is typed here. */
    @State private var code = ""
    /* The typed code is with the server, which alone can check it. */
    @State private var checking = false
    /* How many other devices are signed in, for the words only: nil until the list answers, or when it doesn't. */
    @State private var others: Int?

    /* `first`: the account has no method yet, so this turns the step on. `approvers`: the devices that could approve, as the settings listed them. */
    init(first: Bool, approvers: [TwoStepStatus.Approver], email: String, done: @escaping (String) -> Void) {
        self.email = email
        self.done = done
        _setup = State(initialValue: DeviceSetup(first: first, approvers: approvers))
    }

    /* The chosen device is being asked, or its approval confirmed. */
    private var asked: Bool { setup.started != nil || setup.confirming }

    private var title: String {
        if setup.codes != nil { return "Save your backup codes" }
        if asked, let chosen = setup.chosen { return StepWords.approveOn(chosen.shownName) }
        return setup.first ? StepKind.device.words : "Turn on \(StepKind.device.words)?"
    }

    var body: some View {
        NavigationStack {
            Form {
                if let codes = setup.codes {
                    TurnedOnCodes(codes: codes, email: email, removing: setup.removing) {
                        setup.done()
                        done("")
                        dismiss()
                    }
                } else if asked, setup.awaitsCode || setup.confirming {
                    // That device approved: it now shows the code it drew, and it is typed here. Nothing was sent on the approval.
                    ApprovalCodeField(label: StepWords.codeOn(setup.chosen?.shownName ?? ""), typed: $code, disabled: checking) { error = "" }
                    FormProblem(text: error)
                    primaryRow(checking ? "Checking" : setup.first ? StepWords.turnOn : StepWords.add, disabled: checking || approvalCodeNormalize(typed: code) == nil) { confirm() }
                } else if asked, asking.idle {
                    // The server said the code typed was not that device's: that request is over, and the setup stands.
                    FormProblem(text: error)
                    primaryRow(StepWords.askAgain, disabled: false) { ask() }
                } else if asked {
                    // No code and no QR code here, at any point: the code is the other device's to show.
                    Section { DeviceAskView(model: asking, inlineAgain: true, approver: setup.chosen?.shownName ?? "") { ask() }.alpineRow() }
                    FormProblem(text: error)
                } else {
                    approverChoice
                    ConfirmPassword(password: $password, tried: tried)
                    StepUpSections(step: step, disabled: pending)
                    // Offered, ticked, whenever this turns the step on, as the authenticator app's setup offers it.
                    if setup.first { RemoveOthersOffer(ticked: $setup.removeOthers, offer: OthersOffer(listed: others, keepsApprover: true), disabled: pending) }
                    FormProblem(text: error)
                    primaryRow(pending ? "Checking" : "Continue", disabled: pending) { start() }
                }
            }
            .passwordSheet()
            .scrollDismissesKeyboard(.interactively)
            .stepSheetTitle(title)
            .toolbar {
                if setup.codes == nil {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { if setup.close() { dismiss() } }.disabled(pending || !setup.mayClose) }
                }
            }
            // Never over a confirmation that is out, or codes not yet put away: the step could be on with nobody having seen them.
            .staysUp(while: pending || !setup.mayClose)
            // Once the step is on it is needed from the start: its fields are there when the sheet opens.
            .task { if !setup.first { await step.prepare() } }
            .task { if setup.first { others = (try? await Devices.list())?.filter { !$0.current }.count } }
            .onDisappear {
                asking.stop()
                setup.close()
            }
        }
    }

    /* The account's devices that could approve, as a single choice. None is chosen for the person, even when there is one. */
    private var approverChoice: some View {
        Section {
            ForEach(setup.approvers) { device in
                let on = setup.chosenId == device.id
                let line = device.line { DayWords.day($0) }
                Button { setup.choose(device.id) } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(device.shownName).foregroundStyle(Alpine.ink)
                            if !line.isEmpty { Text(line).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                        }
                        Spacer(minLength: 0)
                        if on { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Alpine.primary) }
                    }
                    .contentShape(Rectangle())
                }
                .disabled(pending)
                .accessibilityAddTraits(on ? .isSelected : [])
                .alpineRow()
            }
        } header: {
            FieldLabel(StepWords.approverHeading)
        } footer: {
            if tried && setup.chosen == nil { Text(StepWords.chooseApprover).foregroundStyle(Alpine.danger) }
        }
    }

    private func start() {
        tried = true
        // No device chosen: the press says so under the list, and does nothing else.
        guard setup.chosen != nil, !password.isEmpty else { return }
        let sending: StepSending?
        do { sending = try step.prove() } catch { if !(error is StepUp.Unready) { self.error = ErrorWords.say(error) ?? "" }; return }
        pending = true
        error = ""
        Task {
            do {
                // A passkey or security key is asked here, on this press.
                let twoStep = try await step.answer(sending)
                try await setup.begin(password: password, twoStep: twoStep)
                tried = false
                // Continue was the press: the chosen device is asked now.
                ask()
            } catch {
                if let words = await step.failed(error) { self.error = words }
            }
            pending = false
        }
    }

    /* Asks the chosen device to approve the pending method. Its approval sends nothing: the code it then shows is asked for. Ask again asks the same device. */
    private func ask() {
        guard let wire = ApprovalWire.current, let key = DeviceApprovals.ownKey, let request = try? setup.request(wire: wire, key: key) else {
            back(ErrorWords.generic)
            return
        }
        error = ""
        code = ""
        asking.begin(
            request,
            // Half of it: the setup keeps the request, and the field for that device's code comes up.
            approved: { _, ask in setup.approved(by: ask) },
            failed: { error in
                // The server would not ask the device (its own words, as for a request that named none): back to the password with why.
                back(ErrorWords.say(error))
            }
        )
    }

    /* The setup is over without the method: back to the password with why. Any failure may hide a method that was turned on, so the settings behind are read again. */
    private func back(_ words: String?) {
        asking.stop()
        setup.failed()
        tried = false
        code = ""
        done("")
        if let words { error = words }
    }

    /*
     * Turn on, or Add: the code goes with the confirmation as it was typed, and the server says
     * whether it is the approving device's. The confirmation is marked as out before it goes, and
     * its answer is the setup's to keep: neither this task nor the sheet holds the backup codes.
     * The other devices go behind them, and a failure there is a notice.
     */
    private func confirm() {
        guard !checking else { return }
        checking = true
        error = ""
        let typed = code
        let passwordTyped = password
        Task {
            defer { checking = false }
            while true {
                do {
                    let confirmed = try await setup.confirm(typed: typed, password: passwordTyped, removal: { removed in
                        if removed { done("") } else { NoticeCenter.shared.show(StepWords.othersNotRemoved, important: true) }
                    })
                    code = ""
                    switch confirmed {
                    case .turnedOn:
                        password = ""
                        done("")
                    case .added:
                        done(StepWords.deviceOn)
                        dismiss()
                    }
                    return
                } catch StepError.refused(.pending, _) {
                    // The approval had not landed where the confirmation went: nothing changed, and the same one goes again.
                    try? await Task.sleep(for: .seconds(2))
                } catch StepError.refused(.deviceCode, let message) {
                    // One try for a request, and the server's words for it. The setup dropped that request and nothing
                    // else: Ask again makes another to the same device, under the same token, for a new code.
                    asking.stop()
                    code = ""
                    error = message.isEmpty ? ErrorWords.generic : message
                    return
                } catch {
                    // Let go meanwhile: nothing was confirmed, and there is nothing to say.
                    if ErrorWords.isCancellation(error) { return }
                    // Any other refusal, in the server's words, or a lost reply, which says so.
                    back(ErrorWords.say(error))
                    return
                }
            }
        }
    }
}

/* A key's name: shown in the list only, changed by any session, with no password. */
struct RenameKeySheet: View {
    let method: TwoStepStatus.Method
    let done: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var pending = false
    @State private var error = ""

    init(method: TwoStepStatus.Method, done: @escaping (String) -> Void) {
        self.method = method
        self.done = done
        _name = State(initialValue: method.name ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    PromptField(text: Binding(get: { name }, set: { name = $0; error = "" }), original: method.name ?? "",
                                placeholder: "Security key", selectStem: false, invalid: !error.isEmpty, submit: save)
                        .disabled(pending).alpineRow()
                } header: {
                    FieldLabel("Name")
                } footer: {
                    if !error.isEmpty { Text(error).foregroundStyle(Alpine.danger) }
                }
                primaryRow("Save name", disabled: pending) { save() }
            }
            .alpineGrouped()
            .scrollDismissesKeyboard(.interactively)
            .stepSheetTitle("Rename passkey or security key")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(pending) } }
            .interactiveDismissDisabled(pending)
        }
    }

    private func save() {
        guard !pending else { return }
        if let problem = TwoStep.nameProblem(name, required: true) { error = problem; return }
        pending = true
        error = ""
        Task {
            do {
                try await TwoStep.renameMethod(method.id, name: name)
                done("")
                dismiss()
            } catch {
                // The server's rules for a name are the server's to say.
                if let words = ErrorWords.say(error) { self.error = words }
                // A lost reply may hide a name that was saved: the list behind is read again.
                if case StepError.lost = error { done("") }
            }
            pending = false
        }
    }
}

/* A new set of ten, which replaces the old one: the password and the step, then the codes once. */
struct NewCodesSheet: View {
    let email: String
    let done: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var step = StepUpModel(.twoStep)
    @State private var password = ""
    @State private var tried = false
    @State private var pending = false
    @State private var error = ""
    @State private var codes: [String]?

    var body: some View {
        NavigationStack {
            Form {
                if let codes {
                    BackupCodesList(codes: codes, email: email, intro: StepWords.newCodesIntro) {
                        done("")
                        dismiss()
                    }
                } else {
                    SheetIntro(text: "The codes you have now stop working.")
                    ConfirmPassword(password: $password, tried: tried)
                    StepUpSections(step: step, disabled: pending)
                    FormProblem(text: error)
                    primaryRow(pending ? "Making" : "Make new codes", disabled: pending) { submit() }
                }
            }
            .passwordSheet()
            .scrollDismissesKeyboard(.interactively)
            .stepSheetTitle(codes == nil ? "Make new backup codes?" : "Save your new backup codes")
            .toolbar { if codes == nil { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(pending) } } }
            .staysUp(while: codes != nil || pending)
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
            do {
                // A passkey or security key is asked here, on this press.
                let twoStep = try await step.answer(sending)
                codes = try await TwoStep.newBackupCodes(password: password, twoStep: twoStep)
                password = ""
                done("")
            } catch {
                // New codes may have been made whatever the failure: how many are left is read again.
                done("")
                if let words = await step.failed(error) { self.error = words }
            }
            pending = false
        }
    }
}
