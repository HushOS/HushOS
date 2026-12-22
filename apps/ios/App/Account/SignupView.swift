import HushOSKit
import SwiftUI

/*
 * Create an account, in the app, with the web's words (apps/web routes/register): the email and
 * the terms, Check your inbox, the emailed link (which opens here), then a name and a password.
 * The keys are made on this phone (Auth.register over the core's accountCreate). Once signed
 * in, the recovery kit comes next (FirstKitView), and the drive opens once it is checked. No
 * plans, prices or codes anywhere here: those stay on the web.
 */
struct SignupView: View {
    @Environment(AppModel.self) private var model
    @State private var step: Step = .email
    @State private var email = ""
    @State private var agreed = false
    @State private var tried = false
    @State private var pending = false
    @State private var error = ""
    @State private var resent = false
    /* Account creation under way: Cancel can't leave it running underneath (it would sign in after the screen is gone). */
    @State private var creating = false
    /* The sign-up link last opened here: the same one again leaves the flow it started alone (openLink). */
    @State private var handledToken: String?

    enum Step: Equatable { case email, inbox(String), checking, linkFailed(String), details(SignupEnrollment), created }

    var body: some View {
        NavigationStack {
            Group {
                switch step {
                case .email: emailStep
                case let .inbox(address): inbox(address)
                case .checking: checking
                case let .linkFailed(why): linkFailed(why)
                case let .details(enrollment): SignupDetails(enrollment: enrollment, pending: $creating) { step = .created }
                case .created: created
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if step != .checking && !creating {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.signupDone() } }
                }
            }
        }
        .interactiveDismissDisabled()
        .task(id: model.signupLink) { await openLink() }
    }

    /* The emailed link arrived (or opened the app): trade its token for the enrollment. */
    private func openLink() async {
        guard let token = model.signupLink else { return }
        // The same link again (opened twice, or after it worked): its token is spent, so the flow it started stands.
        var failed = false
        if case .linkFailed = step { failed = true }
        if token == handledToken, !failed { model.signupLink = nil; return }
        handledToken = token
        step = .checking
        // Cleared only once the check is done: clearing it first changes the task's id and cancels this request.
        defer { if model.signupLink == token { model.signupLink = nil } }
        do {
            step = .details(try await Auth.verifySignupLink(origin: model.origin, token: token))
        } catch is CancellationError {
        } catch {
            step = .linkFailed(ErrorWords.say(error, otherwise: "Please try again.") ?? "Please try again.")
        }
    }

    private var emailProblem: String? { SignupRules.email(email) }

    /* "I agree to the Terms of Service and Privacy Policy", the two names links, as the web's consent field has it. */
    private var agreement: AttributedString {
        func link(_ words: String, _ url: URL?) -> AttributedString {
            var piece = AttributedString(words)
            piece.link = url
            piece.inlinePresentationIntent = .stronglyEmphasized
            piece.underlineStyle = .single
            piece.foregroundColor = Alpine.primary
            return piece
        }
        return AttributedString("I agree to the ") + link("Terms of Service", Auth.termsURL(origin: model.origin))
            + AttributedString(" and ") + link("Privacy Policy", Auth.privacyURL(origin: model.origin))
    }
    private var agreeProblem: String? { SignupRules.agreed(agreed) }

    private var emailStep: some View {
        Form {
            Section {} header: {
                VStack(alignment: .leading, spacing: Alpine.Space.s1) {
                    Text("We’ll email you a link to confirm it’s you.")
                    if let host = model.selfHostedName { Text("On \(host)") }
                }
                .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
            Section {
                TextField("Email", text: $email, prompt: Text("Email"))
                    .keyboardType(.emailAddress).textContentType(.username)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .onSubmit(send).alpineRow()
                    // Fixed while its link is on the way: the inbox, and its Send a new link, name the address sent to.
                    .disabled(pending)
            } footer: {
                if tried, let emailProblem { Text(emailProblem).foregroundStyle(Alpine.danger) }
            }
            Section {
                // The web's consent row: the mark agrees, the two names open the server's own pages (?app=1, which link to
                // nothing that sells). One row, not the sentence and then the same two names again.
                HStack(alignment: .top, spacing: Alpine.Space.s3) {
                    Button { agreed.toggle() } label: {
                        // Round, as iOS's own agree rows are (Reminders, Apple's terms); 44pt to tap, laid out at its own size.
                        Image(systemName: agreed ? "checkmark.circle.fill" : "circle").font(.title3)
                            .foregroundStyle(agreed ? Alpine.primary : Alpine.field)
                            .padding(10).contentShape(Rectangle()).padding(-10)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("I agree to the Terms of Service and Privacy Policy")
                    .accessibilityAddTraits(agreed ? .isSelected : [])
                    Text(agreement).foregroundStyle(Alpine.ink).frame(maxWidth: .infinity, alignment: .leading)
                        .environment(\.openURL, OpenURLAction { url in PolicyLinks.present(url); return .handled })
                }
                .padding(.vertical, Alpine.Space.s1)
                .frame(minHeight: Theme.control)
                .alpineRow()
            } footer: {
                if tried, let agreeProblem { Text(agreeProblem).foregroundStyle(Alpine.danger) }
            }
            Section {
                Button(action: send) { Text(pending ? "Sending…" : "Send link").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle()).disabled(pending)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
                Button("Already have an account? Sign in") { model.signupDone() }
                    .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
                    .frame(maxWidth: .infinity, minHeight: Theme.control).listRowBackground(Color.clear).listRowSeparator(.hidden)
            }
        }
        .alpineGrouped()
        .navigationTitle("Create your account")
    }

    private func send() {
        tried = true
        guard emailProblem == nil, agreeProblem == nil, !pending else { return }
        let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
        pending = true
        error = ""
        Task {
            do {
                let origin = model.origin
                try await Auth.requestSignupEmail(origin: origin, email: address)
                // Kept as this phone's server once its link is on the way: if the app is stopped while the person reads
                // their mail, the link still opens sign-up here, not as another server's. A link never sets it.
                // Only while it is still the server chosen: a request left behind for another doesn't overwrite it.
                if model.origin == origin { try? SharedKeychain.write(SharedKeychain.configAccount, SharedKeychain.Config(origin: origin)) }
                // Only the steps that sent it take the answer: a link opened meanwhile has moved on, and mustn't be sent back.
                switch step {
                case .email: step = .inbox(address)
                case .inbox: resent = true; step = .inbox(address)
                default: break
                }
            } catch {
                if case .email = step, let words = ErrorWords.say(error, otherwise: "Please try again.") { self.error = words }
                else if case .inbox = step, let words = ErrorWords.say(error, otherwise: "Please try again.") { self.error = words }
            }
            pending = false
        }
    }

    private func inbox(_ address: String) -> some View {
        Form {
            Section {} header: {
                Text("We sent a link to \(Text(address).fontWeight(.semibold)). Open it to carry on. It works once, for 30 minutes.")
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            if resent { Section { Text("New link sent to \(address).").foregroundStyle(Alpine.success).alpineRow() } }
            if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
            Section {
                Button(action: send) { Text(pending ? "Sending…" : "Send a new link").frame(maxWidth: .infinity) }
                    .buttonStyle(SecondaryCapsuleStyle()).disabled(pending)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
                // Not while a link is on its way: its answer would take the flow back to the inbox from the new address.
                Button("Use another email") { resent = false; step = .email }
                    .disabled(pending)
                    .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(pending ? Alpine.inkMuted : Alpine.primary)
                    .frame(maxWidth: .infinity, minHeight: Theme.control).listRowBackground(Color.clear).listRowSeparator(.hidden)
            } footer: {
                Text("Not there? Check your spam folder. The link opens HushOS on this phone, or the web anywhere else.")
            }
        }
        .alpineGrouped()
        .navigationTitle("Check your inbox")
    }

    private var checking: some View {
        VStack(spacing: Alpine.Space.s3) {
            ProgressView()
            Text("This only takes a moment.").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Alpine.ground)
        .navigationTitle("Checking your link…")
    }

    private func linkFailed(_ why: String) -> some View {
        let otherFlow = why.contains("different account flow")
        let expired = why.range(of: "expired|invalid|used|not valid|no longer", options: [.regularExpression, .caseInsensitive]) != nil
        return Form {
            Section {} header: {
                Text(otherFlow ? "It resets a password rather than creating an account. Open the newest email, or ask for a new link here."
                     : expired ? "Links work once, for 30 minutes. Send yourself a new one and open the newest email." : why)
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            Section {
                Button { step = .email } label: { Text("Send a new link").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
            }
        }
        .alpineGrouped()
        .navigationTitle(otherFlow ? "This link is for something else" : expired ? "This link has expired" : "This link didn’t work")
    }

    /* The account exists but the sign-in after it didn't happen: sign in, and the kit comes first. */
    private var created: some View {
        Form {
            Section {} header: {
                Text("Sign in with your new password to carry on. You’ll save your recovery kit next.")
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            Section {
                Button { model.signupDone() } label: { Text("Sign in").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
            }
        }
        .alpineGrouped()
        .navigationTitle("Your account is ready")
    }
}

/* Name and password, the web's "Set up your account". The password stays in this view's memory only. */
private struct SignupDetails: View {
    @Environment(AppModel.self) private var model
    let enrollment: SignupEnrollment
    @Binding var pending: Bool
    let createdWithoutSignIn: () -> Void
    @State private var name = ""
    @State private var password = ""
    @State private var confirm = ""
    @State private var tried = false
    @State private var error = ""

    private var nameProblem: String? { SignupRules.name(name) }
    private var passwordProblem: String? { SignupRules.password(password) }
    private var confirmProblem: String? { SignupRules.confirm(password, confirm) }

    var body: some View {
        Form {
            Section {} header: {
                Text("Your email is confirmed: \(Text(enrollment.email).fontWeight(.semibold))")
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
            }
            if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
            Section {
                // Labelled like the password rows below it (PasswordField's 90pt label), not a bare placeholder.
                HStack {
                    Text("Name").foregroundStyle(Alpine.ink).frame(width: 90, alignment: .leading)
                    TextField("Name", text: $name, prompt: Text("Required")).textContentType(.name).textInputAutocapitalization(.words)
                }
                .disabled(pending).alpineRow()
            } footer: {
                if tried, let nameProblem { Text(nameProblem).foregroundStyle(Alpine.danger) } else { Text("Shown to people you share with.") }
            }
            Section {
                PasswordField(label: "Password", text: $password, content: .newPassword).disabled(pending).alpineRow()
                // "Repeat", as Change password says it: "Confirm password" wraps in the label's column.
                PasswordField(label: "Repeat", text: $confirm, content: .newPassword).disabled(pending).alpineRow()
            } footer: {
                if tried, let passwordProblem { Text(passwordProblem).foregroundStyle(Alpine.danger) }
                else if tried || (!confirm.isEmpty && confirm.utf16.count >= password.utf16.count), let confirmProblem { Text(confirmProblem).foregroundStyle(Alpine.danger) }
                else { PasswordHint(password).text }
            }
            Section {
                Button(action: submit) { Text(pending ? "Creating your account…" : "Create account").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle()).disabled(pending)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
            }
        }
        .alpineGrouped()
        .navigationTitle("Set up your account")
    }

    private func submit() {
        tried = true
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        guard nameProblem == nil, passwordProblem == nil, confirmProblem == nil, !pending else { return }
        pending = true
        error = ""
        Task {
            do {
                // Signed in, the model closes this screen and the kit shows; only a missed sign-in comes back here.
                if try await !model.createAccount(enrollment, name: name.trimmingCharacters(in: .whitespacesAndNewlines), password: password) {
                    createdWithoutSignIn()
                }
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Please try again.") { self.error = words }
            }
            pending = false
        }
    }
}

/*
 * The new account's recovery kit, before the drive (the web's /setup/recovery-key): the words read
 * back from the account, Save the kit, Copy is left out (the web's kit and check are the way), "I’ve
 * saved…", then three words picked back. No way past it but the check; the server's own answer
 * (saved already, on the web) lets the drive open too.
 */
struct FirstKitView: View {
    @Environment(AppModel.self) private var model
    /* Words made just now are shown at once; the same words at a later start, or after the app was away, ask. */
    @State private var check: PhraseCheck<OwnPhrase>?
    @State private var saved = false
    @State private var checking: OwnPhrase?
    /* The vault the words were asked of. */
    @State private var askedOf: Vault?

    var body: some View {
        NavigationStack {
            Form {
                Section {} header: {
                    Text("If you forget your password, these words are the only way back into your account.")
                        .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
                }
                PhraseSections(check: check) { words in
                    let phrase = words.phrase
                    Section { PhraseGrid(phrase: phrase, columns: 3).padding(.vertical, Alpine.Space.s2).alpineRow() }
                    Section {
                        // Not filled: the screen's one filled button is Continue, below.
                        Button {
                            KitShare.present(phrase: phrase, email: model.user?.email ?? "", accountId: model.user?.id ?? "", as: words.session)
                        } label: { Text("Save the kit").frame(maxWidth: .infinity) }
                            .buttonStyle(SecondaryCapsuleStyle())
                            .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
                    } footer: {
                        Text("Print it, save it to Files, or write the words down, and keep it somewhere safe.")
                    }
                    SavedCheck(saved: $saved, title: "Continue") { checking = words }
                }
            }
            .alpineGrouped()
            .navigationTitle("Save your recovery kit")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(item: $checking) { words in
                CheckWordsView(words: words, done: {
                    NoticeCenter.shared.show("Recovery phrase saved")
                    model.wordsChecked()
                }, sessionEnded: { model.sessionLost(ended: $0) })
            }
            // Under a reset's screen, which shows the same words, it asks for nothing until that has gone.
            .phraseGate(check, inFront: checking == nil && !model.recovering)
            // Again when the session is replaced (a sign-in from the Files app): the words are that session's.
            .task(id: model.vault.map { ObjectIdentifier($0).hashValue } ?? 0) { await prepare() }
        }
    }

    private func prepare() async {
        check?.retire()
        check = nil
        // The words being picked back were the last session's, and can't be recorded under it any more.
        if model.vault !== askedOf { (askedOf, checking, saved) = (model.vault, nil, false) }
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
