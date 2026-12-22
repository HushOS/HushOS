import HushOSKit
import SwiftUI

/*
 * Where a form shows the recovery phrase: `content` once the check is passed; until then the wait, the button that asks
 * again, or the password on a phone that can't check.
 */
struct PhraseSections<Words: Sendable, Content: View>: View {
    /* Nil while the screen is still finding out whether there are words to show. */
    let check: PhraseCheck<Words>?
    @ViewBuilder let content: (Words) -> Content

    var body: some View {
        if let check { sections(check) } else { waiting }
    }

    private var waiting: some View { Section { ProgressView().frame(maxWidth: .infinity).alpineRow() } }

    @ViewBuilder private func sections(_ check: PhraseCheck<Words>) -> some View {
        switch check.state {
        case let .shown(words):
            content(words)
        case .asking, .reading:
            waiting
        case .closed:
            button(PhraseAskWords.show) { check.ask() }
        case let .password(pending, error):
            if let error, let words = ErrorWords.say(error) { Section { Text(words).foregroundStyle(Alpine.danger).alpineRow() } }
            Section { PasswordField(label: "Password", text: Bindable(check).typed, content: nil).disabled(pending).alpineRow() }
            button(PhraseAskWords.show) { check.answer() }.disabled(pending || check.typed.isEmpty)
        case let .failed(error):
            Section { Text(ErrorWords.say(error, otherwise: "Your recovery phrase didn’t open. Try again.") ?? "Your recovery phrase didn’t open. Try again.").foregroundStyle(Alpine.danger).alpineRow() }
            button("Try again") { check.retry() }
        }
    }

    private func button(_ title: String, action: @escaping () -> Void) -> some View {
        Section {
            Button(action: action) { Text(title).frame(maxWidth: .infinity) }
                .buttonStyle(PrimaryCapsuleStyle())
                .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
        }
    }
}

extension View {
    /*
     * Has `check` ask when the words' screen is in front. They go by themselves when the app leaves it (`Foreground`), as
     * the kit's share sheet does (`SceneDelegate`). `inFront` is false while the three-word check covers them.
     */
    func phraseGate<Words: Sendable>(_ check: PhraseCheck<Words>?, inFront: Bool) -> some View {
        modifier(PhraseGate(check: check, inFront: inFront))
    }
}

private struct PhraseGate<Words: Sendable>: ViewModifier {
    let check: PhraseCheck<Words>?
    let inFront: Bool
    @Environment(\.scenePhase) private var phase

    func body(content: Self.Content) -> some View {
        content
            .onChange(of: phase, initial: true) { present() }
            .onChange(of: inFront) { present() }
            .onChange(of: check.map(ObjectIdentifier.init)) { present() }
    }

    private func present() { if phase == .active, inFront { check?.present() } }
}
