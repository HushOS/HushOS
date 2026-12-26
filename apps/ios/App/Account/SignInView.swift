import HushOSKit
import SwiftUI

/*
 * Sign in (DESIGN.md): the mark with the gear at the end of its row, "Sign in to HushOS", the server named under it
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
    @Environment(\.dynamicTypeSize) private var size
    /* The password is a UIKit field, which SwiftUI's focus can't reach: its focus is kept here. */
    @State private var passwordFocused = false

    private enum Field { case email, password }

    var body: some View {
        NavigationStack {
            form
                // No bar here: the gear is all it would hold, and it stands beside the mark. The pages pushed from here have theirs.
                .toolbarVisibility(.hidden, for: .navigationBar)
                .navigationDestination(isPresented: $showingServer) { SelfHostingView().environment(model) }
                // The account's second step, after the password: on this stack, so Back is "start again".
                .navigationDestination(isPresented: Binding(get: { model.pendingStep != nil }, set: { if !$0 { model.cancelStep(model.stepNotice) } })) {
                    if let pending = model.pendingStep { SignInStepView(pending: pending).environment(model).id(pending.challenge.token) }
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
                    VStack(alignment: .leading, spacing: 18) {
                        HStack {
                            Image("BrandMark").resizable().frame(width: 44, height: 44)
                                .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous)).accessibilityHidden(true)
                            Spacer()
                            // In the lock screen's place: back to it, and the server is this account's.
                            if model.byPassword {
                                Button("Cancel") { model.backToLock() }.font(.body.weight(.semibold)).foregroundStyle(pending ? Alpine.inkMuted : Alpine.primary).buttonStyle(.plain)
                                    .frame(minHeight: Theme.control)
                                    // What is on its way would sign in all the same, and turn the lock off.
                                    .disabled(pending)
                            } else {
                                gear
                            }
                        }
                        Text("Sign in to HushOS").font(Theme.Text.titleLarge).foregroundStyle(Alpine.ink).accessibilityAddTraits(.isHeader)
                    }

                    if let host = model.selfHostedName {
                        Text("Signing in to \(Text(host).foregroundStyle(Alpine.ink).fontWeight(.semibold))").font(.body).foregroundStyle(Alpine.inkMuted)
                    }

                    // Opened from a family invitation while signed out: it opens once signed in (the web's join page says the same).
                    if model.invitationWaiting {
                        Text("Use the email address the invitation was sent to.")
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
                             ? "This iPad was removed from your account. Sign in again."
                             : "This iPhone was removed from your account. Sign in again.")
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
                            // The server's words to a version it no longer serves are the app's own (AppUpdate).
                            if formError == AppUpdate.words {
                                Button("Update") { openURL(AppUpdate.page) }
                                    .font(.body.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.plain)
                                    .frame(minHeight: Theme.control).padding(.vertical, -Alpine.Space.s3)
                            }
                        }
                        .foregroundStyle(Alpine.danger)
                        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
                        .background(Alpine.dangerSoft, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                        .highContrastEdge(RoundedRectangle(cornerRadius: 20, style: .continuous))
                        .accessibilityElement(children: .contain)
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
                                        Image(systemName: showPassword ? "eye.slash" : "eye").foregroundStyle(Alpine.inkMuted).frame(minWidth: 36, minHeight: 36)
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

                    VStack(spacing: Alpine.Space.s3) {
                        Button(action: submit) {
                            Text(pending ? "Signing in…" : "Sign in").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(PrimaryCapsuleStyle(height: 52))
                        .disabled(pending)
                        // Sign-up runs here in the app, against the server above (SignupView); nothing on the way names plans or prices.
                        // Not in the lock screen's place: somebody is signed in, and its emailed link would be refused.
                        if !model.byPassword {
                            Button { model.startSignup() } label: { Text("Create an account").frame(maxWidth: .infinity) }
                                .buttonStyle(SecondaryCapsuleStyle(height: 52))
                        }
                        Button("Forgot your password?") { model.startRecovery(email: email) }
                            .font(.body.weight(.semibold)).foregroundStyle(Alpine.primary).frame(minHeight: Theme.control)
                    }
                    // Pinned under the form, they would take a sixth of the screen at these sizes.
                    if size.isAccessibilitySize { PolicyLinks().frame(maxWidth: .infinity) }
                }
                .padding(.horizontal, Alpine.Space.s4).padding(.top, Alpine.Space.s2).padding(.bottom, Alpine.Space.s4)
            }
            .scrollDismissesKeyboard(.interactively)

            if !size.isAccessibilitySize { PolicyLinks().padding(.bottom, Alpine.Space.s2) }
        }
        .background(Alpine.ground.ignoresSafeArea())
        .onAppear { if email.isEmpty { email = model.lastEmail } }
        // Learnt while this screen was already up (a reset that ended signed out): the address is filled then too.
        .onChange(of: model.lastEmail) { if email.isEmpty { email = model.lastEmail } }
        .onChange(of: email) { clearErrors() }
        // Emptied by a step that sent the person back here: what it said stays until they type.
        .onChange(of: password) { _, typed in if !typed.isEmpty { clearErrors() } }
    }

    /* The glass and size of a button in the system's bar, which this page doesn't have. */
    private var gear: some View {
        Button { showingServer = true } label: {
            Image(systemName: "gearshape").font(.system(size: 19, weight: .medium)).foregroundStyle(Alpine.primary)
                .frame(width: 44, height: 44).contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        .highContrastEdge(Circle())
        .accessibilityLabel("Self-hosting")
    }

    private func fieldRow(_ label: String, error: Bool, @ViewBuilder field: () -> some View) -> some View {
        let large = size.isAccessibilitySize
        // Over its field when the text is too large to stand beside it.
        let row = large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: Alpine.Space.s3))
        return row {
            Text(label).foregroundStyle(error ? Alpine.danger : Alpine.ink).frame(width: large ? nil : 84, alignment: .leading)
            field().foregroundStyle(Alpine.ink)
        }
        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, large ? Alpine.Space.s2 : 0)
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
 * signs in to. Changed from sign-in only; signed in, Settings › Advanced shows it read-only,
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
                Text(readOnly ? "Sign out to change it" : "Only if you run your own HushOS server.").foregroundStyle(Alpine.inkMuted)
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
