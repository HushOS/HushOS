import HushOSKit
import SwiftUI

/*
 * Sign in (DESIGN.md): "Welcome back" with the gear beside it, the server named under it
 * only when it isn't HushOS's own, one message above the fields when the server says
 * no, and a line under them when one is empty. The gear opens Self-hosting › Server address;
 * Forgot opens the reset in the app (RecoveryView); Create an account runs sign-up in the app
 * (SignupView), with no plans or prices anywhere on the way (App Review 3.1.3(f)).
 * The privacy policy and terms are a tap away before signing in (5.1.1(i)).
 */
struct SignInView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var email = ""
    @State private var password = ""
    @State private var showPassword = false
    @State private var pending = false
    @State private var formError = ""
    @State private var fieldError: Field?
    @State private var showingServer = false
    @FocusState private var focus: Field?
    /* The password is a UIKit field, which SwiftUI's focus can't reach: its focus is kept here. */
    @State private var passwordFocused = false

    private enum Field { case email, password }

    var body: some View {
        NavigationStack {
            form
                // The system bar: the large title with the gear beside it, as every screen carries its actions.
                .navigationTitle("Welcome back")
                .toolbarTitleDisplayMode(.inlineLarge)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { showingServer = true } label: { HeaderIcon(symbol: "gearshape") }
                            .accessibilityLabel("Self-hosting")
                    }
                }
                .navigationDestination(isPresented: $showingServer) { SelfHostingView() }
                // The account's second step, after the password: on this stack, so Back is "start again".
                .navigationDestination(isPresented: Binding(get: { model.pendingStep != nil }, set: { if !$0 { model.cancelStep(model.stepNotice) } })) {
                    if let pending = model.pendingStep { SignInStepView(pending: pending).id(pending.challenge.token) }
                }
        }
        // Back from a step: the password is asked for again (nothing of the old one is kept), with why if the step ended.
        .onChange(of: model.pendingStep == nil) { _, back in
            guard back else { return }
            password = ""
            formError = model.stepNotice
            model.stepNotice = ""
        }
    }

    private var form: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: Alpine.Space.s6) {
                    if let host = model.selfHostedName {
                        Text("Signing in to \(Text(host).foregroundStyle(Alpine.ink).fontWeight(.semibold))").font(.body).foregroundStyle(Alpine.inkMuted)
                            .padding(.horizontal, Alpine.Space.s1)
                    }

                    // Opened from a family invitation while signed out: it opens once signed in (the web's join page says the same).
                    if model.invitationWaiting {
                        Text("You’re invited to a family. Sign in with the email address the invitation was sent to.")
                            .font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
                            .background(Alpine.tint, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                            .highContrastEdge(RoundedRectangle(cornerRadius: 20, style: .continuous))
                            .accessibilityAddTraits(.isStaticText)
                    }

                    // Removed from the account on another device: say that, not "signed out".
                    if model.removedNotice {
                        Text(UIDevice.current.userInterfaceIdiom == .pad
                             ? "This iPad was removed from your account. Sign in again to use it."
                             : "This iPhone was removed from your account. Sign in again to use it.")
                            .font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
                            .background(Alpine.tint, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                            .highContrastEdge(RoundedRectangle(cornerRadius: 20, style: .continuous))
                            .accessibilityAddTraits(.isStaticText)
                    }

                    if !formError.isEmpty {
                        // The icon sits on the first line's baseline at the text's size, so it lines up with that
                        // line however many lines the message takes.
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Image(systemName: "exclamationmark.circle").font(Theme.Text.callout.weight(.semibold))
                            Text(formError).font(Theme.Text.callout).frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .foregroundStyle(Alpine.danger)
                        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
                        .background(Alpine.dangerSoft, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                        .highContrastEdge(RoundedRectangle(cornerRadius: 20, style: .continuous))
                        .accessibilityElement(children: .combine)
                    }

                    VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                        VStack(spacing: 0) {
                            fieldRow("Email", error: fieldError == .email) {
                                TextField("name@example.com", text: $email)
                                    .keyboardType(.emailAddress).textContentType(.username)
                                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                                    .submitLabel(.next).focused($focus, equals: .email)
                                    .onSubmit { passwordFocused = true }
                            }
                            Theme.divider.frame(height: 1).padding(.leading, Alpine.Space.s4)
                            fieldRow("Password", error: fieldError == .password) {
                                HStack {
                                    ShowablePasswordField(
                                        label: "Password", placeholder: "Required", text: $password, shown: showPassword, returnKey: .go,
                                        focused: $passwordFocused
                                    ) { submit() }
                                    Button {
                                        showPassword.toggle()
                                    } label: {
                                        Image(systemName: showPassword ? "eye.slash" : "eye").foregroundStyle(Alpine.inkMuted).frame(width: 36, height: 36)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(showPassword ? "Hide password" : "Show password")
                                }
                            }
                        }
                        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
                        .alpineCardEdge(RoundedRectangle(cornerRadius: 26, style: .continuous))

                        if let fieldError {
                            Label(fieldError == .email ? "Enter your email address." : "Enter your password.", systemImage: "exclamationmark.circle")
                                .font(Theme.Text.footnote).foregroundStyle(Alpine.danger)
                                .padding(.horizontal, Alpine.Space.s4)
                        }
                    }

                    // Sign-up runs here in the app, against the server above (SignupView); nothing on the way names plans or prices.
                    HStack(spacing: Alpine.Space.s1) {
                        Text("New to HushOS?").foregroundStyle(Alpine.inkMuted)
                        Button("Create an account") { model.startSignup() }
                            .fontWeight(.semibold).foregroundStyle(Alpine.primary).frame(minHeight: Theme.control)
                    }
                    .font(Theme.Text.callout)
                    .padding(.horizontal, Alpine.Space.s4)
                }
                .padding(.horizontal, Alpine.Space.s4).padding(.top, Alpine.Space.s2)
            }
            .scrollDismissesKeyboard(.interactively)

            VStack(spacing: Alpine.Space.s2) {
                Button(action: submit) {
                    Text(pending ? "Signing in…" : "Sign in").font(.body.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 52)
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(pending)
                Button("Forgot your password?") { model.startRecovery(email: email) }
                    .font(.body.weight(.semibold)).foregroundStyle(Alpine.primary).frame(minHeight: Theme.control)
                PolicyLinks()
            }
            .padding(.horizontal, Alpine.Space.s4).padding(.top, Alpine.Space.s3).padding(.bottom, Alpine.Space.s4)
        }
        .background(Alpine.ground.ignoresSafeArea())
        .onAppear { if email.isEmpty { email = model.lastEmail } }
        // Learnt while this screen was already up (a reset that ended signed out): the address is filled then too.
        .onChange(of: model.lastEmail) { if email.isEmpty { email = model.lastEmail } }
        .onChange(of: email) { clearErrors() }
        // Emptied by a step that sent the person back here: what it said stays until they type.
        .onChange(of: password) { _, typed in if !typed.isEmpty { clearErrors() } }
    }

    private func fieldRow(_ label: String, error: Bool, @ViewBuilder field: () -> some View) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            Text(label).foregroundStyle(error ? Alpine.danger : Alpine.ink).frame(width: 84, alignment: .leading)
            field().foregroundStyle(Alpine.ink)
        }
        .padding(.horizontal, Alpine.Space.s4)
        .frame(minHeight: 52)
    }

    private func clearErrors() {
        formError = ""
        fieldError = nil
    }

    private func submit() {
        guard !pending else { return }
        let address = email.trimmingCharacters(in: .whitespaces)
        guard !address.isEmpty else { fieldError = .email; focus = .email; return }
        guard !password.isEmpty else { fieldError = .password; passwordFocused = true; return }
        clearErrors()
        pending = true
        Task {
            do {
                try await model.signIn(email: address, password: password, by: .person)
                password = ""
            } catch {
                if let words = ErrorWords.say(error) { formError = words }
            }
            pending = false
        }
    }
}

/*
 * Self-hosting › Server address (DESIGN.md): the HushOS server this app
 * signs in to. Changed from sign-in only; signed in, Account › Advanced shows it read-only,
 * since the session, keys and kept files all belong to the server it was opened on.
 */
struct SelfHostingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var readOnly = false
    @State private var address = ""
    @State private var problem: String?

    var body: some View {
        List {
            Section {
                TextField("https://hush.example.org", text: $address)
                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .foregroundStyle(readOnly ? Alpine.inkMuted : Alpine.ink)
                    .disabled(readOnly)
                    .onChange(of: address) { problem = nil }
                    .onSubmit(save)
                    .alpineRow()
                if let problem {
                    Label(problem, systemImage: "exclamationmark.circle").font(Theme.Text.footnote).foregroundStyle(Alpine.danger).alpineRow()
                }
            } header: {
                FieldLabel("Server address")
            } footer: {
                Text(readOnly ? "Use this only if you or your organisation runs your own HushOS server. Sign out to change it."
                              : "Use this only if you or your organisation runs your own HushOS server.")
            }
            if !readOnly {
                Section {
                    // Literally hushos.com on every build, as on Android; developers type their local address.
                    Button("Use hushos.com") {
                        model.origin = "https://hushos.com"
                        address = "https://hushos.com"
                        problem = nil
                    }
                    .foregroundStyle(Alpine.primary).alpineRow()
                    .disabled(model.origin == "https://hushos.com" && address == "https://hushos.com")
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Self-hosting")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !readOnly { ToolbarItem(placement: .confirmationAction) { Button("Save", action: save).disabled(address.trimmingCharacters(in: .whitespaces).isEmpty) } }
        }
        .onAppear { address = model.origin }
    }

    private func save() {
        switch ServerAddress.checked(address) {
        case .success(let origin):
            model.origin = origin
            dismiss()
        case .failure(let why):
            problem = why.message
        }
    }
}
