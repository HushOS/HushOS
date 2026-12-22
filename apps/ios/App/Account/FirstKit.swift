import HushOSKit
import SwiftUI

/*
 * The new account's recovery kit, before the drive (the web's /setup/recovery-key): the words read back from the
 * account, and two ways to keep them. Save the kit goes through the share sheet, and once something took it Continue
 * goes in. I’ll write them down asks for three words back first, since nothing here can see paper. Copy is in the menu,
 * and counts as neither: a clipboard isn't a place to keep them. The server's own answer (saved already, on the web)
 * lets the drive open too.
 *
 * The words are behind the phone's check (`PhraseCheck`), but for the ones made a moment ago. Continue isn't: it shows
 * nothing, so someone whose kit is saved isn't asked again only to go on.
 */
struct FirstKitView: View {
    /* Which words were taken, and the session they are recorded as saved under. Never the words: they go when the app leaves the screen. */
    private struct Taken { let session: SharedKeychain.Session, version: UInt64 }

    @Environment(AppModel.self) private var model
    /* Words made just now are shown at once; the same words at a later start, or after the app was away, ask. */
    @State private var check: PhraseCheck<OwnPhrase>?
    /* The vault the words were asked of. */
    @State private var askedOf: Vault?
    @State private var taken: Taken?
    @State private var checking: OwnPhrase?
    @State private var error = ""
    @State private var copied = false
    @State private var entering = false

    private var words: OwnPhrase? { if case let .shown(words) = check?.state { words } else { nil } }
    /* A kit replaced since (on the web) is not that one. */
    private var saved: Taken? { taken.flatMap { words == nil || words?.version == $0.version ? $0 : nil } }
    /* The words were put away by leaving, after a kit was taken: asking for them again is offered, not made. */
    private var away: Bool { if saved != nil, case .closed = check?.state { true } else { false } }

    var body: some View {
        NavigationStack {
            Form {
                Section {} header: {
                    let why = Text("These 24 words get you back in if you forget your password. HushOS can’t recover them for you.")
                    SignupHeader(step: model.signedUpHere ? 4 : nil, title: "Save your recovery kit", text: why)
                }
                if !away {
                    PhraseSections(check: check) { words in
                        Section { PhraseGrid(phrase: words.phrase, columns: 3).padding(.vertical, Alpine.Space.s2).alpineRow() }
                    }
                }
                if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
                if words != nil || saved != nil { ways }
            }
            .alpineGrouped()
            .navigationBarTitleDisplayMode(.inline)
            // An empty bar hides itself, and the menu would not come back with the words.
            .toolbarVisibility(.visible, for: .navigationBar)
            .toolbar {
                if let words {
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Button { copy(words.phrase) } label: { Label("Copy words", systemImage: "doc.on.doc") }
                            if saved != nil { Button { save(words) } label: { Label("Save the kit again", systemImage: "square.and.arrow.up") } }
                        } label: {
                            Image(systemName: copied ? "checkmark" : "ellipsis")
                        }
                        .accessibilityLabel(copied ? "Copied" : "Other ways")
                    }
                }
            }
            .navigationDestination(item: $checking) { words in
                CheckWordsView(words: words, done: kept, sessionEnded: { model.sessionLost(ended: $0) })
            }
            // Under a reset's screen, which shows the same words, it asks for nothing until that has gone; nor on its own way out, once they are saved there.
            .phraseGate(check, inFront: checking == nil && saved == nil && !model.recovering && model.wordsWaiting)
            // Again when the session is replaced (a sign-in from the Files app): the words are that session's.
            .task(id: model.vault.map { ObjectIdentifier($0).hashValue } ?? 0) { await prepare() }
        }
    }

    private var ways: some View {
        Section {
            if let saved {
                let button = Button { enter(saved) } label: { Text(entering ? "Opening HushOS…" : "Continue").frame(maxWidth: .infinity) }
                // One filled button a screen: the password's own, while it is asked for.
                Group { if words != nil || away { button.buttonStyle(PrimaryCapsuleStyle()) } else { button.buttonStyle(SecondaryCapsuleStyle()) } }
                    .disabled(entering).bareRow(bottom: Alpine.Space.s2)
            } else if let words {
                Button { save(words) } label: { Text("Save the kit").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle()).bareRow(bottom: Alpine.Space.s2)
            }
            if away {
                Button { check?.ask() } label: { Text(PhraseAskWords.show).frame(maxWidth: .infinity) }
                    .buttonStyle(SecondaryCapsuleStyle()).disabled(entering).bareRow(bottom: 0)
            }
            if let words {
                Button { checking = words } label: { Text("I’ll write them down").frame(maxWidth: .infinity) }
                    .buttonStyle(SecondaryCapsuleStyle()).disabled(entering).bareRow(bottom: 0)
            }
        } footer: {
            if words != nil { Text("Save it or write it down, and keep it somewhere safe.") }
        }
    }

    private func save(_ words: OwnPhrase) {
        guard let session = words.session else { return }
        KitShare.present(phrase: words.phrase, email: model.user?.email ?? "", accountId: model.user?.id ?? "", as: session) {
            // Another account signed in meanwhile (the Files app): what was taken is not a kit of its words.
            guard model.vault === askedOf else { return }
            withAnimation(.snappy(duration: 0.25)) { taken = Taken(session: session, version: words.version) }
            AccessibilityNotification.Announcement("Kit saved").post()
        }
    }

    /* On this phone only, and gone after two minutes, as the recovery phrase's own sheet copies it. */
    private func copy(_ phrase: String) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": phrase]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
        copied = true
        Task { try? await Task.sleep(for: .seconds(1.6)); copied = false }
    }

    private func kept() {
        NoticeCenter.shared.show("Recovery phrase saved")
        model.wordsChecked()
    }

    /* The kit is somewhere: recorded as the check records it, then in. */
    private func enter(_ saved: Taken) {
        entering = true
        error = ""
        Task {
            defer { entering = false }
            do {
                try await Auth.confirmRecovery(recoveryVersion: saved.version, as: saved.session)
                kept()
            } catch AuthError.sessionEnded {
                // The session ended under this screen: back to sign-in, the words still marked as waiting.
                model.sessionLost(ended: saved.session)
            } catch {
                self.error = "Couldn’t record that. Check your connection and try again."
            }
        }
    }

    private func prepare() async {
        check?.retire()
        check = nil
        // The words being picked back or saved were the last session's, and can't be recorded under it any more.
        if model.vault !== askedOf { (askedOf, checking, taken, error) = (model.vault, nil, nil, "") }
        let model = model
        // One vault for all of it: another account's sign-in from Files makes a check of its own.
        guard let vault = model.vault else { return }
        // Checked already (on the web, or before this phone was stopped): nothing waits.
        if let key = try? await Self.minding(model, { try await Auth.recoveryKey(as: vault.api.session) }), key.confirmed { model.wordsChecked(); return }
        // The session ended: sign-in is on screen, and nobody is asked for a check first.
        guard !Task.isCancelled, model.state == .signedIn else { return }
        check = PhraseCheck(madeIn: model.takePhraseMade(), password: { typed in
            try await Self.minding(model) { try await vault.checkPassword(typed) }
        }) { pass in
            try await Self.minding(model) {
                let words = try await vault.recoveryPhrase(pass)
                if words.confirmed { model.wordsChecked() }
                return words
            }
        }
    }

    /*
     * The session ended under this screen (it stands in for the drive, so the drive's own signed-out alert isn't here):
     * back to sign-in, the words still marked as waiting, so they come first after it. Unless a sign-in has replaced
     * that session since: then Try again uses the new one.
     */
    private static func minding<T>(_ model: AppModel, _ work: @MainActor () async throws -> T) async throws -> T {
        do { return try await work() } catch {
            if case AuthError.sessionEnded(let tag) = error, tag == nil || tag == SharedKeychain.session?.tag { model.sessionLost() }
            throw error
        }
    }
}
