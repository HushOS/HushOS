import FileProvider
import FileProviderUI
import HushOSKit
import SwiftUI
import UIKit

/*
 * Signing in from inside the Files app, when the session is gone: the same
 * OPAQUE flow the app runs, done here in the Rust core, and the result left in
 * the shared keychain for the File Provider extension. The main app is not
 * involved and need not be running.
 */
final class FileProviderUIController: FPUIActionExtensionViewController {
    /*
     * Each request ends once: the check below and a sign-in in the sheet can both finish it. Files
     * may hand this controller another request later, so every prepare starts a new one.
     */
    private var ended = false

    private func complete() {
        guard !ended else { return }
        ended = true
        extensionContext.completeRequest()
    }

    override func prepare(forError error: Error) {
        // Files may still have this sheet for a HushOS that was deleted, and no other process of ours has run since.
        NewInstallation.note()
        ended = false
        show(SignInView(onDone: { [weak self] in self?.complete() },
                        onCancel: { [weak self] in self?.cancel() }))
        // Files keeps its "Authentication Required" page (and its Authenticate button) after a sign-in
        // until the folder is opened again. Signed in already (from this sheet, or in the app): the
        // location is told so and the sheet ends at once, rather than asking for the password twice.
        Task { @MainActor [weak self] in
            // A suspended one too: this is the question that lifts it. One that is over answers so at once.
            // Nor one that a wipe is owed to.
            guard await NewInstallation.settle(), let session = SharedKeychain.session, !SharedKeychain.isLeaving(session),
                  FilesDomainOwner.admit(recorded: FilesDomainOwner.shared.read(), session: session) != nil,
                  case .signedIn = try? await Auth.checkSession(session)
            else { return }
            // A sign-in in the sheet meanwhile owns the location now: only the session checked is registered.
            guard let self, !self.ended, SharedKeychain.session == session else { return }
            await FilesDomain.register(for: AccountOwner(session))
            self.complete()
        }
    }

    override func prepare(forAction actionIdentifier: String, itemIdentifiers: [NSFileProviderItemIdentifier]) {
        ended = false
        cancel()
    }

    private func cancel() {
        guard !ended else { return }
        ended = true
        extensionContext.cancelRequest(withError: NSError(domain: FPUIErrorDomain, code: Int(FPUIExtensionErrorCode.userCancelled.rawValue)))
    }

    private func show<V: View>(_ view: V) {
        overrideUserInterfaceStyle = Appearance.current.style
        let host = UIHostingController(rootView: view)
        addChild(host)
        host.view.frame = self.view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}

/* The board's "Signing in from Files": one heading, one reason, the same fields and words as the app. */
struct SignInView: View {
    let onDone: () -> Void
    let onCancel: () -> Void
    @State private var email = ""
    @State private var password = ""
    @State private var showPassword = false
    @FocusState private var passwordFocused: Bool
    @State private var pending = false
    @State private var error = ""

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: Alpine.Space.s6) {
                    VStack(spacing: Alpine.Space.s3) {
                        Image("BrandMark").resizable().frame(width: 64, height: 64)
                            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous)).accessibilityHidden(true)
                        Text("Sign in to HushOS").font(.title2.weight(.bold)).foregroundStyle(Alpine.ink).accessibilityAddTraits(.isHeader)
                        Text("To see your files here and in other apps.").font(.subheadline).foregroundStyle(Alpine.inkMuted)
                    }
                    .multilineTextAlignment(.center).padding(.horizontal, Alpine.Space.s8).padding(.top, Alpine.Space.s4)

                    VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                        VStack(spacing: 0) {
                            row("Email") {
                                TextField("name@example.com", text: $email)
                                    .keyboardType(.emailAddress).textContentType(.username)
                                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                            }
                            Alpine.rule.frame(height: 1).padding(.leading, Alpine.Space.s4)
                            row("Password") {
                                HStack {
                                    // Always the secure field, which gets the system keyboard: an extension can't refuse
                                    // third-party keyboards, so the password is never typed into a plain field. The eye
                                    // only draws the characters over it.
                                    SecureField("Required", text: $password)
                                        .textContentType(.password).textInputAutocapitalization(.never).autocorrectionDisabled()
                                        .onSubmit { submit() }
                                        .focused($passwordFocused)
                                        .revealed(showPassword ? password : nil, placeholder: "Required", focused: passwordFocused)
                                    Button { showPassword.toggle() } label: {
                                        Image(systemName: showPassword ? "eye.slash" : "eye").foregroundStyle(Alpine.inkMuted).frame(width: 36, height: 36)
                                    }
                                    .buttonStyle(.plain).accessibilityLabel(showPassword ? "Hide password" : "Show password")
                                }
                            }
                        }
                        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(Alpine.edge))
                        if !error.isEmpty {
                            Text(error).font(.footnote).foregroundStyle(Alpine.danger).padding(.horizontal, Alpine.Space.s4)
                        }
                    }

                    Button(action: submit) {
                        Text(pending ? "Signing in…" : "Sign in").font(.body.weight(.semibold))
                            .foregroundStyle(Alpine.onPrimary).frame(maxWidth: .infinity, minHeight: 52)
                            .background(pending ? Alpine.primary.opacity(0.4) : Alpine.primary, in: Capsule())
                    }
                    .buttonStyle(.plain).disabled(pending)
                }
                .padding(.horizontal, Alpine.Space.s4)
            }
            .background(Alpine.ground.ignoresSafeArea())
            .navigationTitle("HushOS")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: onCancel) } }
        }
        .tint(Alpine.primary)
    }

    private func row(_ label: String, @ViewBuilder field: () -> some View) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            Text(label).foregroundStyle(Alpine.ink).frame(width: 84, alignment: .leading)
            field().foregroundStyle(Alpine.ink)
        }
        .padding(.horizontal, Alpine.Space.s4).frame(minHeight: 52)
    }

    private func submit() {
        guard !pending else { return }
        let address = email.trimmingCharacters(in: .whitespaces)
        guard !address.isEmpty else { error = "Enter your email address."; return }
        guard !password.isEmpty else { error = "Enter your password."; return }
        error = ""
        pending = true
        Task {
            do {
                guard let origin = SharedKeychain.config?.origin else {
                    throw AuthError.message("Open the HushOS app once on this iPhone, then sign in here.")
                }
                let user = try await Auth.signIn(origin: origin, email: address, password: password)
                // Another account signed in here: its location replaces the last one's (removed with everything
                // Files kept in it, pending changes included); the same account keeps its own.
                await FilesDomain.register(for: AccountOwner(userId: user.id, origin: origin))
                onDone()
            } catch {
                if let words = ErrorWords.say(error) { self.error = words }
            }
            pending = false
        }
    }
}
