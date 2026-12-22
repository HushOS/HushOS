import HushOSKit
import SwiftUI
import UniformTypeIdentifiers
import VisionKit

/*
 * Forgot your password, in the app, with the web's words (apps/web routes/recover):
 * the email step, Check your inbox, the emailed link (which opens here), the kit
 * (scanned, chosen as a file, or typed), a new password, then the new phrase to save
 * and check. The link still works on the web too, on any device.
 */
struct RecoveryView: View {
    /* Which start of the reset screen this is (`AppModel.recoveryRun`). */
    let run: Int
    @Environment(AppModel.self) private var model
    @State private var step: Step = .email
    @State private var email = ""
    @State private var pending = false
    @State private var error = ""
    @State private var resent = false
    @State private var check: Task<Void, Never>?
    @State private var leaving = false

    enum Step: Equatable {
        case email, inbox(String), checking, linkFailed(String), kit(RecoveryEnrollment), done(AppModel.NewWords)

        static func == (a: Step, b: Step) -> Bool {
            switch (a, b) {
            case (.email, .email), (.checking, .checking): return true
            case let (.inbox(x), .inbox(y)), let (.linkFailed(x), .linkFailed(y)): return x == y
            case let (.kit(x), .kit(y)): return x == y
            case let (.done(x), .done(y)): return x.account.phrase == y.account.phrase
            default: return false
            }
        }
    }

    private var finished: Bool { if case .done = step { return true } else { return false } }
    /* The link is used up by now, and closing the reset would lose what it opened. */
    private var linkSpent: Bool { if case .kit = step { return true } else { return false } }

    var body: some View {
        NavigationStack {
            Group {
                switch step {
                case .email: emailStep
                case let .inbox(address): inbox(address)
                case .checking: checking
                case let .linkFailed(why): linkFailed(why)
                case let .kit(enrollment): RecoverKitStep(enrollment: enrollment) { step = .done($0) }
                case let .done(words):
                    let account = words.account
                    NewPhraseStep(words: words, model: model) {
                        // Signed in: the drive. Not signed in (the sign-in after the reset didn't happen): sign-in, told why.
                        if account.user != nil { model.wordsChecked(); model.recoveryDone() } else { Task { await model.recoveredSignedOut(account) } }
                    }
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if !finished {
                    // Not while a reset is out: its new words come back to this screen, and closed it would show them nowhere.
                    // Pressed at the same moment as Reset password, it comes second and asks nothing.
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { if linkSpent { leaving = !model.resetHolds } else { model.recoveryDone() } }.disabled(model.resetHolds) }
                }
            }
        }
        .alert("Leave the reset?", isPresented: $leaving) {
            Button("Stay", role: .cancel) {}
            // A reset begun meanwhile brings its new words back to this screen.
            Button("Leave") { if !model.resetHolds { model.recoveryDone() } }
        } message: { Text("You’ll need a new link.") }
        .interactiveDismissDisabled()
        .onAppear { if email.isEmpty { email = model.recoveryEmail.isEmpty ? model.lastEmail : model.recoveryEmail } }
        .onChange(of: model.recoveryLink, initial: true) { openLink() }
        .onDisappear { if !model.recovering { check?.cancel() } }
    }

    /*
     * The emailed link arrived (or opened the app): trade its token for the enrollment. In a task of its own, not the
     * view's: taking the place of an open sign-up, this screen goes and comes back once, which would end the view's
     * task with the link spent and nothing left to say so. A newer link ends it, and leaving the reset does (Cancel, or
     * a sign-up link in its place): both take the link away.
     */
    private func openLink() {
        // A screen the model has started over from (`recoveryRun`) is on its way out: the one-use link is the new screen's to spend.
        guard run == model.recoveryRun, let token = model.recoveryLink else { check?.cancel(); return }
        step = .checking
        // Asked about the reset this link replaces.
        leaving = false
        check?.cancel()
        check = Task {
            let next: Step
            do {
                next = .kit(try await Auth.verifyRecoveryLink(origin: model.origin, token: token))
            } catch {
                next = .linkFailed(ErrorWords.say(error, otherwise: "Please try again.") ?? "Please try again.")
            }
            guard !Task.isCancelled, run == model.recoveryRun, model.recoveryLink == token else { return }
            // Cleared only now: the same link opened again meanwhile is the one being checked, and works once.
            step = next
            model.recoveryLink = nil
        }
    }

    private var emailStep: some View {
        Form {
            Section {} header: {
                Text("You’ll need your recovery kit or its 24 words.")
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
            Section {
                TextField("name@example.com", text: $email)
                    .keyboardType(.emailAddress).textContentType(.username)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .onSubmit(send).alpineRow()
            } header: {
                FieldLabel("Email")
            }
            Section {
                Button(action: send) { Text(pending ? "Sending…" : "Send link").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle()).disabled(pending)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            }
        }
        .alpineGrouped()
        .navigationTitle("Reset your password")
    }

    private func send() {
        let address = email.trimmingCharacters(in: .whitespaces)
        guard address.contains("@") else { error = "Enter your email address."; return }
        pending = true
        error = ""
        Task {
            do {
                try await Auth.requestRecoveryEmail(origin: model.origin, email: address)
                if case .inbox = step { resent = true }
                step = .inbox(address)
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Please try again.") { self.error = words }
            }
            pending = false
        }
    }

    private func inbox(_ address: String) -> some View {
        Form {
            Section {} header: {
                Text("We sent a link to \(Text(address: address).fontWeight(.semibold)). It works once, for 30 minutes.")
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            if resent { Section { Text("New link sent to \(Text(address: address)).").foregroundStyle(Alpine.success).alpineRow() } }
            if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
            Section {
                Button(action: send) { Text(pending ? "Sending…" : "Send a new link").frame(maxWidth: .infinity) }
                    .buttonStyle(SecondaryCapsuleStyle()).disabled(pending)
                    .bareRow(bottom: 0)
                Button("Use another email") { resent = false; step = .email }
                    .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
                    .frame(maxWidth: .infinity).listRowBackground(Color.clear).listRowSeparator(.hidden)
            } footer: {
                Text("Not there? Check your spam folder.")
            }
        }
        .alpineGrouped()
        .navigationTitle("Check your inbox")
    }

    private var checking: some View {
        ProgressView()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Alpine.ground)
            .navigationTitle("Checking your link…")
    }

    private func linkFailed(_ why: String) -> some View {
        let otherFlow = why.contains("different account flow")
        let expired = why.range(of: "expired|invalid|used|not valid|no longer", options: [.regularExpression, .caseInsensitive]) != nil
        return Form {
            Section {} header: {
                Text(otherFlow ? "It creates an account. Open the newest email, or send a new one."
                     : expired ? "Links work once, for 30 minutes." : why)
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            Section {
                Button { step = .email } label: { Text("Send a new link").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            }
        }
        .alpineGrouped()
        .navigationTitle(otherFlow ? "This link is for something else" : expired ? "This link has expired" : "This link didn’t work")
    }
}

/*
 * "Use your recovery kit": scan the printed kit, choose the kit file, or type the 24 words;
 * then the new password. The kit is read on this phone and never uploaded.
 */
private struct RecoverKitStep: View {
    @Environment(AppModel.self) private var model
    let enrollment: RecoveryEnrollment
    let done: (AppModel.NewWords) -> Void

    private enum Source: Equatable { case kit(String), typed }
    @State private var source: Source?
    @State private var words: [String] = []
    @State private var typed = ""
    @State private var notKit = false
    @State private var choosingFile = false
    @State private var scanning = false
    /* Where in the words someone is typing; nil while nobody is. */
    @State private var cursor: Int?
    @State private var password = ""
    // Reset password was pressed: at all, and with the words as they are now (typing more clears it).
    @State private var tried = false
    @State private var triedWords = false
    @State private var pending = false
    @State private var error = ""
    // Where a failed submit scrolls, so the reason isn't left above the keyboard, out of sight.
    @State private var reveal: String?

    private var phraseProblem: String? {
        let phrase = TypedPhrase(typed)
        return phrase.problem(typingAt: cursor) ?? (triedWords ? phrase.refusal : nil)
    }

    private var passwordProblem: String? {
        password.isEmpty ? "Type a new password. At least \(SignupRules.passwordMin) characters." : SignupRules.password(password)
    }

    var body: some View {
        ScrollViewReader { proxy in form.onChange(of: reveal) {
            guard let reveal else { return }
            withAnimation { proxy.scrollTo(reveal, anchor: .center) }
            self.reveal = nil
        } }
    }

    private var form: some View {
        Form {
            if source == nil {
                Section {} header: {
                    Text("Your recovery kit first, then a new password.")
                        .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
                }
                if notKit {
                    Section { Text("That isn’t a HushOS recovery kit. Choose hushos-recovery-kit.txt, or type the words.").foregroundStyle(Alpine.danger).alpineRow() }
                }
                Section {
                    choice("qrcode.viewfinder", "Scan your kit") { scanning = true }
                    choice("doc.text", "Choose the kit file", "hushos-recovery-kit.txt") { choosingFile = true }
                    choice("character.cursor.ibeam", "Type the 24 words") { source = .typed; notKit = false }
                } footer: {
                    Text("It’s read on this phone and never uploaded.")
                }
            } else {
                if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() }.id("error") }
                if case let .kit(name) = source {
                    Section {
                        Label { Text("\(Text("24 of 24 words read").fontWeight(.semibold)) from \(name)") } icon: { Image(systemName: "checkmark.circle") }
                            .foregroundStyle(Alpine.success).alpineRow()
                        PhraseGrid(phrase: words.joined(separator: " ")).padding(.vertical, Alpine.Space.s2).alpineRow()
                        Button("Use a different kit") { source = nil; words = []; error = "" }.foregroundStyle(Alpine.primary).alpineRow()
                    }
                } else {
                    typing
                }
                Section {
                    PasswordField(label: "New password", text: $password, content: .newPassword, once: true, wrong: tried && passwordProblem != nil, submit: submit)
                        .disabled(pending).alpineRow().listRowSeparator(.hidden, edges: .bottom)
                    if tried, let passwordProblem { reason(passwordProblem).id("password") }
                } footer: {
                    if !tried || passwordProblem == nil { PasswordHint(password).text }
                }
                Section {
                    Button(action: submit) { Text(pending ? "Resetting…" : "Reset password").frame(maxWidth: .infinity) }
                        .buttonStyle(PrimaryCapsuleStyle()).disabled(pending)
                        .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
            }
        }
        .alpineGrouped()
        .navigationTitle(source == nil ? "Use your recovery kit" : "Choose a new password")
        .fileImporter(isPresented: $choosingFile, allowedContentTypes: [.plainText, .text, .data]) { result in
            guard case let .success(url) = result else { return }
            read(url)
        }
        .sheet(isPresented: $scanning) {
            KitScanner { found in
                scanning = false
                use(found.joined(separator: " "), from: "your kit’s code")
            }
        }
    }

    private var typing: some View {
        let phrase = TypedPhrase(typed)
        return Section {
            PhraseEntry(text: $typed, cursor: $cursor, wrong: phrase.wrong(typingAt: cursor))
                .frame(minHeight: 110)
                .onChange(of: typed) { error = ""; triedWords = false }
                .disabled(pending).alpineRow().listRowSeparator(phraseProblem == nil ? .automatic : .hidden, edges: .bottom)
            if let phraseProblem { reason(phraseProblem).id("phrase") }
            // The word at the cursor, completed from the BIP-39 list.
            let options = phrase.completions(at: cursor)
            if !options.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Alpine.Space.s2) {
                        ForEach(options, id: \.self) { word in
                            Button(word) { (typed, cursor) = phrase.completed(with: word, at: cursor) }
                                .font(.callout.monospaced().weight(.semibold)).foregroundStyle(Alpine.onTint)
                                .padding(.horizontal, 12).frame(minHeight: 32).background(Alpine.tint, in: Capsule()).buttonStyle(.plain)
                        }
                    }
                }
                .alpineRow()
            }
        } header: {
            HStack {
                FieldLabel("Recovery phrase")
                Spacer()
                Text("\(phrase.known) of \(Recovery.words) words").font(Theme.Text.footnote.monospacedDigit())
                    .foregroundStyle(phrase.valid ? Alpine.success : Alpine.inkMuted)
            }
            .textCase(nil)
        } footer: {
            Button("Use your recovery kit instead") { source = nil }
                .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.plain)
        }
        // Said as it appears, for someone who can't see it under the box.
        .onChange(of: phrase.problem(typingAt: cursor)) { _, problem in if let problem { AccessibilityNotification.Announcement(problem).post() } }
    }

    /* What is wrong with the box above it, in a row of its own: a list can't scroll to a line in a section's footer, only to its section. */
    private func reason(_ problem: String) -> some View {
        Text(problem).font(Theme.Text.footnote).foregroundStyle(Alpine.danger)
            // Right under its box: a row is 44pt high at least, and a list would centre this one in it.
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .listRowInsets(EdgeInsets(top: 0, leading: Alpine.Space.s4, bottom: Alpine.Space.s3, trailing: Alpine.Space.s4))
            .listRowSeparator(.hidden, edges: .top).alpineRow()
    }

    private func choice(_ symbol: String, _ title: String, _ detail: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: Alpine.Space.s3) {
                SettingsGlyph(symbol: symbol)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(Alpine.ink)
                    if let detail { Text(detail).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
            }
            .frame(minHeight: Theme.row).contentShape(Rectangle())
        }
        .buttonStyle(.plain).itemRow()
    }

    /*
     * Words read from a kit: used as they are when they can be a phrase. A kit changed by hand or damaged opens in the
     * word box instead, where the word that is wrong is named and can be put right.
     */
    private func use(_ text: String, from name: String) {
        notKit = false
        error = ""
        let phrase = TypedPhrase(text)
        if phrase.valid {
            words = phrase.words.map { $0.lowercased() }
            source = .kit(name)
        } else {
            typed = text
            source = .typed
        }
    }

    /* A kit is a few kilobytes; anything much larger isn't one. */
    private func read(_ url: URL) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        guard size < 64 * 1024, let data = try? Data(contentsOf: url), let line = Recovery.line(fromKit: String(decoding: data, as: UTF8.self)) else {
            notKit = true
            return
        }
        use(line, from: url.lastPathComponent)
    }

    /* Always answers: the reset, or what is missing, beside its box, brought into view and said aloud. */
    private func submit() {
        guard !pending else { return }
        tried = true
        triedWords = true
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        let typedPhrase = source == .typed ? TypedPhrase(typed) : nil
        if let refusal = typedPhrase?.refusal { return point(at: "phrase", refusal) }
        if let passwordProblem { return point(at: "password", passwordProblem) }
        let phrase = typedPhrase?.words ?? words
        pending = true
        error = ""
        // From the press, not from the request: leaving in between would close the screen over a reset still to go out.
        model.resetBegins()
        Task {
            do {
                done(try await model.recover(enrollment, password: password, phrase: phrase))
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Please try again.") { self.error = words }
                reveal = "error"
                pending = false
            }
        }
    }

    private func point(at place: String, _ problem: String) {
        reveal = place
        // After the keyboard's own words as it goes, which would cut it short.
        Task { try? await Task.sleep(for: .milliseconds(400)); AccessibilityNotification.Announcement(problem).post() }
    }
}

/* The camera on a printed kit: the numbered words (or a QR code holding the phrase), read live. */
private struct KitScanner: View {
    let found: ([String]) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
                    ScannerView(found: found)
                        .ignoresSafeArea()
                        .overlay(alignment: .bottom) {
                            Text("Hold your kit’s code inside the frame.")
                                .font(Theme.Text.callout).foregroundStyle(.white).multilineTextAlignment(.center)
                                .padding(Alpine.Space.s3).background(.black.opacity(0.6), in: Capsule()).padding(Alpine.Space.s6)
                        }
                } else {
                    EmptyStateView(title: "This phone can’t scan here",
                                   message: "Choose the kit file or type the 24 words instead.")
                }
            }
            .navigationTitle("Scan your kit")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}

private struct ScannerView: UIViewControllerRepresentable {
    let found: ([String]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(found: found) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.text(), .barcode(symbologies: [.qr])], qualityLevel: .accurate,
                                                recognizesMultipleItems: true, isHighFrameRateTrackingEnabled: false, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let found: ([String]) -> Void
        private var done = false
        // What each frame read, kept across frames: one frame rarely shows all 24 words clearly.
        private var tally = Recovery.ScanTally()
        init(found: @escaping ([String]) -> Void) { self.found = found }

        func dataScanner(_ scanner: DataScannerViewController, didUpdate _: [RecognizedItem], allItems: [RecognizedItem]) { look(allItems) }
        func dataScanner(_ scanner: DataScannerViewController, didAdd _: [RecognizedItem], allItems: [RecognizedItem]) { look(allItems) }

        private func look(_ items: [RecognizedItem]) {
            guard !done else { return }
            let text = items.map { item -> String in
                switch item {
                case let .text(text): return text.transcript
                case let .barcode(code): return code.payloadStringValue ?? ""
                @unknown default: return ""
                }
            }.joined(separator: "\n")
            guard let words = tally.add(text) else { return }
            done = true
            Task { @MainActor in found(words) }
        }
    }
}

/* After the reset: the new phrase, Save the kit, then the three-word check, as after Rotate account key. */
private struct NewPhraseStep: View {
    @Environment(AppModel.self) private var model
    let account: RecoveredAccount
    let finish: () -> Void
    @State private var saved = false
    @State private var checking: OwnPhrase?
    /* The words just made, shown at once; asked for like any others once the app was away. */
    @State private var check: PhraseCheck<OwnPhrase>
    /* The reset did not sign the app in: the words are shown from memory, in the web's panel and its words (`StepWords.newPhrase…`). */
    private var held: Bool { account.user == nil }

    init(words: AppModel.NewWords, model: AppModel, finish: @escaping () -> Void) {
        account = words.account
        self.finish = finish
        _check = State(initialValue: .made(account.phrase, version: account.recoveryVersion, of: account.owner, in: words.asked,
                                           onlyHere: account.user == nil || !account.certain, vault: { model.vault }, gone: { model.resetWordsWait(ended: $0) }))
    }

    var body: some View {
        Form {
            Section {} header: {
                // Nothing could say whether the reset was made (its reply was lost): the words are shown, and the old ones kept.
                Text(!account.certain ? StepWords.resetUncertain
                    : held ? StepWords.newPhraseAfterReset
                    : "Your old phrase no longer resets your password. Save these 24 words now, then destroy your old kit.")
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            PhraseSections(check: check) { words in
                Section {
                    PhraseGrid(phrase: words.phrase, columns: 3).padding(.vertical, Alpine.Space.s2).alpineRow()
                } footer: {
                    if held { Text(StepWords.newPhraseOnce) }
                }
                Section {
                    Button {
                        // The new recovery key came with the reset: with no session there is nothing to read it back with.
                        let recovery = try? JSONSerialization.jsonObject(with: account.recovery) as? [String: Any]
                        KitShare.present(phrase: account.phrase, email: account.email, accountId: account.userId, recovery: recovery)
                    } label: { Text("Save the kit").frame(maxWidth: .infinity) }
                        .buttonStyle(PrimaryCapsuleStyle())
                        .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
                SavedCheck(saved: $saved, title: held ? StepWords.newPhraseSaved : "Continue") { checking = words }
            }
        }
        .alpineGrouped()
        .navigationTitle(held ? StepWords.newPhraseTitle : "Your new recovery phrase")
        .phraseGate(check, inFront: checking == nil)
        .navigationDestination(item: $checking) { words in
            // With no session the check is only made here; it is recorded at the sign-in that follows.
            CheckWordsView(words: words, done: {
                if account.user != nil { NoticeCenter.shared.show("Recovery phrase saved") }
                finish()
            }, sessionEnded: { model.resetWordsWait(ended: $0) })
        }
    }
}

/*
 * Where the recovery phrase is typed: a text view with everything that would read, keep or
 * send what is typed turned off. No autocorrection, spelling, predictions (bar or inline),
 * smart punctuation or Writing Tools, so the keyboard neither learns the words nor offers
 * them elsewhere; the app refuses third-party keyboards (AppDelegate). The words are not a
 * password, so no secure entry: they have to be read back while typed.
 */
struct PhraseEntry: UIViewRepresentable {
    @Binding var text: String
    /* Where the cursor is, in UTF-16 units, while someone is typing here; nil once they've left. */
    var cursor: Binding<Int?> = .constant(nil)
    /* The words to underline as wrong. */
    var wrong: [NSRange] = []

    func makeUIView(context: Context) -> UITextView {
        let view = PhraseTextView()
        view.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .monospacedSystemFont(ofSize: 17, weight: .regular))
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(Alpine.ink)
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.autocapitalizationType = .none
        view.autocorrectionType = .no
        view.spellCheckingType = .no
        view.inlinePredictionType = .no
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.smartInsertDeleteType = .no
        view.keyboardType = .asciiCapable
        view.textContentType = nil
        view.writingToolsBehavior = .none
        view.allowedWritingToolsResultOptions = []
        view.dataDetectorTypes = []
        // Nor can the words be dragged into another app.
        view.textDragInteraction?.isEnabled = false
        view.accessibilityLabel = "Recovery phrase"
        view.delegate = context.coordinator
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        view.isEditable = context.environment.isEnabled
        // Never what was typed a moment ago (TypedEcho): it would take the letters typed since away again.
        if coordinator.echo.writes(text, over: view.text) {
            coordinator.writing = true
            view.text = text
            if let place = cursor.wrappedValue { view.selectedRange = NSRange(location: min(place, text.utf16.count), length: 0) }
            coordinator.writing = false
        }
        if view.text == text { coordinator.underline(wrong, in: view) }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite else { return nil }
        // As tall as its words, at any text size: no word is scrolled out of sight inside the box.
        let given = proposal.height.map { $0.isFinite ? $0 : 0 } ?? 0
        return CGSize(width: width, height: max(given, view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: PhraseEntry
        var echo = TypedEcho()
        var writing = false
        init(_ parent: PhraseEntry) { self.parent = parent }

        func textViewDidChange(_ view: UITextView) {
            echo.typed(view.text)
            parent.text = view.text
            moved(view)
        }

        func textViewDidChangeSelection(_ view: UITextView) { if !writing { moved(view) } }
        func textViewDidEndEditing(_ view: UITextView) { if parent.cursor.wrappedValue != nil { parent.cursor.wrappedValue = nil } }

        private func moved(_ view: UITextView) {
            // A selection is not a word being typed.
            let place = view.isFirstResponder && view.selectedRange.length == 0 ? view.selectedRange.location : nil
            if parent.cursor.wrappedValue != place { parent.cursor.wrappedValue = place }
        }

        /* Only colour and underline change, never the text or the selection; not while a keyboard is composing a letter. */
        func underline(_ wrong: [NSRange], in view: UITextView) {
            guard view.markedTextRange == nil else { return }
            let storage = view.textStorage
            let whole = NSRange(location: 0, length: storage.length)
            storage.beginEditing()
            storage.removeAttribute(.underlineStyle, range: whole)
            storage.addAttribute(.foregroundColor, value: UIColor(Alpine.ink), range: whole)
            for range in wrong where NSMaxRange(range) <= storage.length {
                storage.addAttributes([.foregroundColor: UIColor(Alpine.danger), .underlineStyle: NSUnderlineStyle.single.rawValue], range: range)
            }
            storage.endEditing()
            view.typingAttributes[.foregroundColor] = UIColor(Alpine.ink)
            view.typingAttributes[.underlineStyle] = nil
        }
    }
}

/* What a shown password's field offers (ShowablePasswordField), for the same reason: paste, select and delete, and no way out for the words. */
private final class PhraseTextView: UITextView {
    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        PasswordTextField.allowed.contains(action) && super.canPerformAction(action, withSender: sender)
    }
}
