import HushOSKit
import SwiftUI

/* Sign in. Making an account and recovering one are on the web for now. */
struct SignInView: View {
    @Environment(MacModel.self) private var model
    @State private var email = ""
    @State private var password = ""
    @State private var shown = false
    @State private var problem = ""
    @State private var showingServer = false
    @FocusState private var focus: Field?

    private enum Field { case email, password }

    var body: some View {
        VStack(spacing: 0) {
            WindowHeading(title: "Sign in to HushOS", detail: model.selfHostedName.map { Text("On \($0)") })
            Form {
                if !said.isEmpty { Problem(text: said) }
                Section {
                    TextField("Email", text: $email, prompt: Text(verbatim: "name@example.com"))
                        .textContentType(.username).autocorrectionDisabled()
                        .focused($focus, equals: .email).onSubmit { focus = .password }
                    HStack(spacing: 6) {
                        Group {
                            // Shown, it is an ordinary field: nothing corrects it or learns from it.
                            if shown { TextField("Password", text: $password, prompt: Text("Required")).autocorrectionDisabled() } else { SecureField("Password", text: $password, prompt: Text("Required")) }
                        }
                        .textContentType(.password).focused($focus, equals: .password).onSubmit(submit)
                        Button(action: reveal) { Image(systemName: shown ? "eye.slash" : "eye") }
                            .buttonStyle(.borderless)
                            .help(shown ? "Hide password" : "Show password").accessibilityLabel(shown ? "Hide password" : "Show password")
                    }
                }
            }
            .formStyle(.grouped).scrollDisabled(true).fixedSize(horizontal: false, vertical: true)

            HStack {
                Menu("More") {
                    Button("Create an account") { model.openWeb("/register") }
                    Button("Forgot your password?") { model.openWeb("/recover") }
                    Divider()
                    Button("Use your own server…") { showingServer = true }
                }
                .fixedSize().disabled(pending)
                Spacer()
                if pending { ProgressView().controlSize(.small) }
                MainButton("Sign in", action: submit).keyboardShortcut(.defaultAction)
                    .disabled(pending || email.trimmingCharacters(in: .whitespaces).isEmpty || password.isEmpty)
            }
            .padding([.horizontal, .bottom], 20)
        }
        .sheet(isPresented: $showingServer) { ServerView() }
        .onAppear {
            if email.isEmpty { email = model.lastEmail }
            focus = email.isEmpty ? .email : .password
        }
        .onChange(of: email) { problem = "" }
        .onChange(of: password) { _, typed in if !typed.isEmpty { problem = "" } }
    }

    private var pending: Bool { model.signingIn }
    private var said: String { problem.isEmpty ? model.notice : problem }

    /* Another field takes the first one's place, and the cursor with it once it is there. */
    private func reveal() {
        let typing = focus == .password
        shown.toggle()
        if typing { Task { focus = .password } }
    }

    private func submit() {
        let address = email.trimmingCharacters(in: .whitespaces)
        guard !pending, !address.isEmpty, !password.isEmpty else { return }
        problem = ""
        Task {
            do {
                try await model.signIn(email: address, password: password)
                // Kept when macOS still holds the last account's files: the same press goes again.
                if model.state == .signedIn || model.pendingStep != nil { password = "" }
                shown = false
            } catch {
                if let words = ErrorWords.say(error) { problem = words }
            }
        }
    }
}

/* Which HushOS server this Mac signs in to. */
private struct ServerView: View {
    @Environment(MacModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var problem = ""

    var body: some View {
        Form {
            Section {
                TextField("Server address", text: $address, prompt: Text(verbatim: "https://hush.example.org")).autocorrectionDisabled().onSubmit(save)
                if !problem.isEmpty { Problem(text: problem) }
            } footer: {
                Text("Only if you or your organisation runs a HushOS server.").foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped).frame(width: 420).fixedSize(horizontal: false, vertical: true)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            if model.origin != MacModel.defaultOrigin {
                ToolbarItem(placement: .destructiveAction) { Button("Use hushos.com") { model.choose(MacModel.defaultOrigin); dismiss() } }
            }
            ToolbarItem(placement: .confirmationAction) {
                MainButton("Save", action: save).disabled(address.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .onAppear { address = model.origin }
        .onChange(of: address) { problem = "" }
    }

    private func save() {
        switch ServerAddress.checked(address) {
        case .success(let origin): model.choose(origin); dismiss()
        case .failure(let why): problem = why.message
        }
    }
}
