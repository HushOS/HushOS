import HushOSCore
import HushOSKit
import SwiftUI

/*
 * The account's second step, for what can be typed: a code, a backup code, the recovery phrase. A passkey and
 * another device's approval aren't here yet, and the step says so when they are all an account has (SignInStep).
 */
struct StepView: View {
    @Environment(MacModel.self) private var model
    let pending: PendingSignIn
    @State private var step: SignInStep
    @State private var busy = false
    @FocusState private var focused: Bool

    init(pending: PendingSignIn) {
        self.pending = pending
        _step = State(initialValue: SignInStep(challenge: pending.challenge, passkeys: false, device: false))
    }

    var body: some View {
        VStack(spacing: 0) {
            WindowHeading(title: "One more step", detail: step.note.isEmpty ? nil : Text(step.note))
            Form {
                if !step.notice.isEmpty { Problem(text: step.notice) }
                if let method = step.shown {
                    Section {
                        field(method)
                        if !step.fieldError.isEmpty { Problem(text: step.hiddenFieldError) }
                    }
                } else {
                    Problem(text: step.nothingLeft)
                }
            }
            .formStyle(.grouped).scrollDisabled(true).fixedSize(horizontal: false, vertical: true)
            HStack {
                if !step.others.isEmpty {
                    Menu("Use another way") {
                        ForEach(step.others, id: \.self) { other in Button(other.use) { step.choose(other); focused = true } }
                    }
                    .fixedSize().disabled(busy)
                }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("Start again") { model.cancelStep() }.keyboardShortcut(.cancelAction).disabled(busy)
                if step.shown != nil {
                    MainButton(step.lost != nil ? StepWords.tryAgain : "Continue", action: submit).keyboardShortcut(.defaultAction).disabled(busy)
                }
            }
            .padding([.horizontal, .bottom], 20)
        }
        .onAppear { focused = true }
    }

    @ViewBuilder private func field(_ method: StepMethod) -> some View {
        switch method {
        case .totp:
            TextField(method.typed, text: Binding(get: { step.draft.totp }, set: { step.draft.totp = String($0.filter { StepDraft.digit($0) || $0 == " " }.prefix(7)) }), prompt: Text(verbatim: "000000"))
                .textContentType(.oneTimeCode).fontDesign(.monospaced).focused($focused).onSubmit(submit)
        case .backup:
            TextField(method.typed, text: Binding(get: { step.draft.backup }, set: { step.draft.backup = String($0.prefix(16)) }), prompt: Text(verbatim: "XXXXX-XXXXX"))
                .autocorrectionDisabled().fontDesign(.monospaced).focused($focused).onSubmit(submit)
        default:
            // Hidden as a password is: the words open the account, and a field that shows them is also spell-checked and learnt from.
            SecureField(method.typed, text: $step.draft.phrase, prompt: Text(verbatim: "24 words")).focused($focused).onSubmit(submit)
        }
    }

    private func submit() {
        guard !busy, let sending = step.press(), case .ready(let answer) = sending else { return }
        busy = true
        Task {
            do {
                try await model.answerStep(answer)
            } catch {
                if let over = step.failed(error, tried: sending.method, answer: answer) { model.cancelStep(over, token: pending.challenge.token) }
            }
            busy = false
        }
    }
}

private extension StepMethod {
    var typed: String {
        switch self {
        case .totp: "Code from your authenticator app"
        case .backup: "Backup code"
        case .phrase: "Recovery phrase"
        case .webauthn, .device: ""
        }
    }

    var use: String {
        switch self {
        case .totp: "Use your authenticator app"
        case .backup: "Use a backup code"
        case .phrase: "Use your recovery phrase"
        case .webauthn: "Use your passkey or security key"
        case .device: "Use another device"
        }
    }
}
