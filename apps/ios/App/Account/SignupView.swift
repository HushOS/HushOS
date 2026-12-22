import HushOSKit
import SwiftUI

/*
 * Create an account, in the app, with the web's steps and words (apps/web routes/register): the email, the code it
 * brings (or its link, which opens here), then a name and a password. The rules are HushOSKit's `SignupFlow`; the keys
 * are made on this phone (Auth.register over the core's accountCreate). Signed in, the recovery kit comes next
 * (FirstKitView), and the drive opens once it is kept. No plans, prices or invite codes anywhere here: those stay on
 * the web.
 */
struct SignupView: View {
    @Environment(AppModel.self) private var model
    @State private var flow: SignupFlow?

    var body: some View {
        NavigationStack {
            Group { if let flow { SignupSteps(flow: flow) } }
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if let flow, flow.step != .openingLink, !flow.creating {
                        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { flow.close(); model.signupDone() } }
                    }
                }
        }
        .interactiveDismissDisabled()
        .onAppear {
            guard flow == nil else { return }
            // Kept as this phone's server once its email is on the way: if the app is stopped while the person reads
            // their mail, the link still opens sign-up here, not as another server's. A link never sets it. Only while
            // it is still the server chosen: a request left behind for another doesn't overwrite it.
            flow = SignupFlow { [weak model] origin in
                if model?.origin == origin { try? SharedKeychain.write(SharedKeychain.configAccount, SharedKeychain.Config(origin: origin)) }
            }
            openLink()
        }
        .onChange(of: model.signupLink) { openLink() }
        .onChange(of: model.signingUp) { if !model.signingUp { flow?.end() } }
        // Only once it is over: two full screens changing places can take this one away and bring it back.
        .onDisappear { if !model.signingUp { flow?.end() } }
    }

    /* The emailed link arrived (or opened the app). */
    private func openLink() {
        guard let flow, let token = model.signupLink else { return }
        model.signupLink = nil
        let origin = model.origin
        Task { await flow.openLink(token, origin: origin) }
    }
}

/* The page of the step the flow is at. One slides in from the side it lies on: ahead from the right, back from the left. */
private struct SignupSteps: View {
    let flow: SignupFlow
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var shown = SignupFlow.Step.email
    @State private var back = false
    @State private var email = ""

    var body: some View {
        ZStack {
            switch shown {
            case .email: EmailStep(flow: flow, email: $email).transition(slide)
            case .code: CodeStep(flow: flow).transition(slide)
            case .inbox: InboxStep(flow: flow).transition(slide)
            case .openingLink: OpeningLink().transition(.opacity)
            case .linkFailed(let why): LinkFailed(why: why) { flow.leave() }.transition(slide)
            case .details(let enrollment): DetailsStep(flow: flow, enrollment: enrollment).id(flow.form).transition(slide)
            case .created: Created().transition(slide)
            }
        }
        .background(Alpine.ground.ignoresSafeArea())
        .onAppear { shown = flow.step }
        .onChange(of: flow.step) { old, new in
            back = Self.place(new) < Self.place(old)
            withAnimation(still ? nil : .snappy(duration: 0.35)) { shown = new }
        }
    }

    private var slide: AnyTransition {
        .asymmetric(insertion: .move(edge: back ? .leading : .trailing), removal: .move(edge: back ? .trailing : .leading))
    }

    private static func place(_ step: SignupFlow.Step) -> Int {
        switch step {
        case .email: 0
        case .code, .inbox, .openingLink, .linkFailed: 1
        case .details: 2
        case .created: 3
        }
    }
}

/* The page's name and its line, under where the sign-up stands of its four steps (none for a kit shown at a later sign-in). */
struct SignupHeader: View {
    var step: Int?
    let title: String
    var text: Text? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s4) {
            if let step {
                HStack(spacing: 6) {
                    ForEach(1 ... 4, id: \.self) { part in
                        Capsule().fill(part <= step ? Alpine.primary : Alpine.ink.opacity(0.14)).frame(height: 4)
                    }
                }
                .accessibilityElement()
                .accessibilityLabel("Step \(step) of 4")
            }
            VStack(alignment: .leading, spacing: Alpine.Space.s1) {
                Text(title).font(Theme.Text.titleLarge).foregroundStyle(Alpine.ink).accessibilityAddTraits(.isHeader)
                if let text { text.font(.body).foregroundStyle(Alpine.inkMuted) }
            }
            // A form's header offers less height than a second line needs, and the title would end in dots.
            .fixedSize(horizontal: false, vertical: true)
        }
        .textCase(nil)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension Text {
    /*
     * An email address, kept on one line where it fits. The system puts a hyphen into a long word at a line's end, and an
     * address would read as another one: joiners between the characters stop it. A screen reader gets the address alone.
     */
    init(address: String) {
        self = Text(verbatim: address.map(String.init).joined(separator: "\u{2060}")).accessibilityLabel(Text(verbatim: address))
    }
}

/* A button of its own under a form's rows. */
private extension View {
    func bareRow() -> some View {
        listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
    }

    func quietAction() -> some View {
        font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
            .frame(maxWidth: .infinity, minHeight: Theme.control).listRowBackground(Color.clear).listRowSeparator(.hidden)
    }
}

/* What went wrong, over the page; read out when it appears. */
private struct Problem: View {
    let said: String
    var body: some View {
        if !said.isEmpty {
            Section { Text(said).foregroundStyle(Alpine.danger).alpineRow() }
                .onAppear { AccessibilityNotification.Announcement(said).post() }
                .onChange(of: said) { AccessibilityNotification.Announcement(said).post() }
        }
    }
}

// MARK: 1. The email

private struct EmailStep: View {
    let flow: SignupFlow
    @Binding var email: String
    @Environment(AppModel.self) private var model
    @State private var tried = false

    private var problem: String? { SignupRules.email(email) }
    private var pending: Bool { flow.doing == .sending }

    /* The two names are links, to the server's own pages (?app=1, which link to nothing that sells). */
    private var agreement: AttributedString {
        func link(_ words: String, _ url: URL?) -> AttributedString {
            var piece = AttributedString(words)
            piece.link = url
            piece.underlineStyle = .single
            piece.foregroundColor = Alpine.primary
            return piece
        }
        return AttributedString("By continuing you agree to the ") + link("Terms", Auth.termsURL(origin: model.origin))
            + AttributedString(" and ") + link("Privacy Policy", Auth.privacyURL(origin: model.origin)) + AttributedString(".")
    }

    var body: some View {
        Form {
            Section {} header: {
                SignupHeader(step: 1, title: "Create your account", text: Text(model.selfHostedName.map { "We’ll email you a code.\nOn \($0)" } ?? "We’ll email you a code."))
            }
            Problem(said: flow.failed)
            Section {
                TextField("Email", text: $email, prompt: Text("Email"))
                    .keyboardType(.emailAddress).textContentType(.username)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.continue).onSubmit(send).alpineRow()
                    // Fixed while its email is on the way: the next page names the address sent to.
                    .disabled(pending)
            } footer: {
                if tried, let problem { Text(problem).foregroundStyle(Alpine.danger) }
            }
            Section {
                Button(action: send) { Text(pending ? "Sending…" : "Continue").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle()).disabled(pending).bareRow()
            } footer: {
                Text(agreement).frame(maxWidth: .infinity, alignment: .leading)
                    .environment(\.openURL, OpenURLAction { url in PolicyLinks.present(url); return .handled })
            }
            Section { Button("Already have an account? Sign in") { model.signupDone() }.disabled(pending).quietAction() }
        }
        .alpineGrouped()
    }

    private func send() {
        tried = true
        guard problem == nil else { return }
        let (address, origin) = (email.trimmingCharacters(in: .whitespacesAndNewlines), model.origin)
        Task { await flow.send(to: address, origin: origin) }
    }
}

// MARK: 2. The code, or the link

private struct CodeStep: View {
    let flow: SignupFlow

    var body: some View {
        Form {
            Section {} header: {
                SignupHeader(step: 2, title: "Enter the code", text: Text("We sent it to \(Text(address: flow.address).fontWeight(.semibold).foregroundStyle(Alpine.ink)). The link in that email works too."))
            }
            if flow.resent { Section { Text("New code sent to \(Text(address: flow.address)).").foregroundStyle(Alpine.success).alpineRow() } }
            Problem(said: flow.failed)
            Section {
                // Clear of the row's round corners, which would cut the outer cells, and their shake.
                CodeField(flow: flow).padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s2)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
            } header: {
                FieldLabel("Code from the email")
            } footer: {
                if !flow.wrong.isEmpty { Text(flow.wrong).foregroundStyle(Alpine.danger) }
            }
            if !flow.failed.isEmpty, flow.code.count == SignupFlow.digits {
                Section {
                    Button { Task { await flow.check() } } label: { Text("Try again").frame(maxWidth: .infinity) }
                        .buttonStyle(PrimaryCapsuleStyle()).disabled(flow.doing != nil).bareRow()
                }
            }
            EmailAgain(flow: flow, send: "Send a new code")
        }
        .alpineGrouped()
    }
}

/* Another email, or another address; under the code and under the inbox. */
private struct EmailAgain: View {
    let flow: SignupFlow
    let send: String

    private var again: some View {
        Button { Task { await flow.sendAgain() } } label: {
            Text(flow.doing == .sending ? "Sending…" : send).frame(minHeight: Theme.control).contentShape(Rectangle())
        }
        .disabled(flow.doing != nil).opacity(flow.doing == .sending ? 0.6 : 1)
    }

    private var other: some View {
        Button { flow.leave() } label: { Text("Use another email").frame(minHeight: Theme.control).contentShape(Rectangle()) }
    }

    var body: some View {
        Section {
            // Side by side, one under the other when the text is too large for that.
            ViewThatFits(in: .horizontal) {
                HStack { again; Spacer(minLength: Alpine.Space.s4); other }
                VStack(alignment: .leading, spacing: Alpine.Space.s4) { again; other }
            }
            .buttonStyle(.plain)
            .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
            .padding(.horizontal, Alpine.Space.s4)
            .bareRow()
        } footer: {
            Text("Not there? Check your spam folder.")
        }
    }
}

/*
 * Six cells over one field: the keyboard offers the code from Mail, a paste keeps its digits, and VoiceOver meets a
 * single field. The field's own text is see-through, never hidden, or none of that would reach it.
 */
private struct CodeField: View {
    let flow: SignupFlow
    @Environment(\.accessibilityReduceMotion) private var still
    @FocusState private var focused: Bool
    @State private var text = ""
    @ScaledMetric(relativeTo: .title2) private var height = 56.0

    var body: some View {
        let digits = Array(flow.code)
        ZStack {
            HStack(spacing: Alpine.Space.s2) {
                ForEach(0 ..< SignupFlow.digits, id: \.self) { place in
                    let next = focused && place == min(digits.count, SignupFlow.digits - 1) && flow.doing != .checking
                    let edge = flow.right ? Alpine.success : !flow.wrong.isEmpty ? Alpine.danger : next ? Alpine.primary : Alpine.field
                    Text(place < digits.count ? String(digits[place]) : " ")
                        .font(.title2.monospacedDigit().weight(.semibold)).minimumScaleFactor(0.5).lineLimit(1)
                        .foregroundStyle(flow.right ? Alpine.success : Alpine.ink)
                        .frame(maxWidth: .infinity, minHeight: min(height, 84))
                        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous))
                        .overlay { RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous).strokeBorder(edge, lineWidth: next || flow.right ? 2 : 1) }
                        .scaleEffect(flow.right && !still ? 1.04 : 1)
                }
            }
            .opacity(flow.doing == .checking && !flow.right ? 0.6 : 1)
            .accessibilityHidden(true)
            TextField("", text: $text)
                .keyboardType(.numberPad).textContentType(.oneTimeCode)
                .foregroundStyle(.clear).tint(.clear)
                .focused($focused)
                .frame(maxWidth: .infinity, minHeight: min(height, 84)).contentShape(Rectangle())
                .accessibilityLabel("Code from the email")
        }
        .modifier(Shake(turns: still ? 0 : CGFloat(flow.refusals)))
        .animation(still ? nil : .linear(duration: 0.36), value: flow.refusals)
        .animation(still ? nil : .snappy(duration: 0.3), value: flow.right)
        .sensoryFeedback(.error, trigger: flow.refusals)
        .sensoryFeedback(.success, trigger: flow.right) { _, right in right }
        // Back from a link that failed, with some digits typed before it: the next one goes after them.
        .onAppear { (text, focused) = (flow.code, true) }
        .onChange(of: text) {
            if flow.type(text) { Task { await flow.check() } }
            if text != flow.code { text = flow.code }
        }
        .onChange(of: flow.code) { if text != flow.code { text = flow.code } }
        .onChange(of: flow.refusals) {
            focused = true
            AccessibilityNotification.Announcement(flow.wrong).post()
        }
        .onChange(of: flow.doing) { if flow.doing == .checking { AccessibilityNotification.Announcement("Checking the code").post() } }
        .onChange(of: flow.resent) {
            guard flow.resent else { return }
            focused = true
            AccessibilityNotification.Announcement("New code sent to \(flow.address).").post()
        }
    }
}

/* Side to side and back, once for each whole turn. */
private struct Shake: GeometryEffect {
    var turns: CGFloat
    var animatableData: CGFloat { get { turns } set { turns = newValue } }
    func effectValue(size _: CGSize) -> ProjectionTransform {
        ProjectionTransform(CGAffineTransform(translationX: 8 * sin(turns * .pi * 6), y: 0))
    }
}

/* Only the link will do: the server sent no code, or the code was given up on. */
private struct InboxStep: View {
    let flow: SignupFlow

    var body: some View {
        Form {
            Section {} header: {
                SignupHeader(step: 2, title: "Check your inbox", text: Text("We sent a link to \(Text(address: flow.address).fontWeight(.semibold).foregroundStyle(Alpine.ink)). Open it to carry on."))
            }
            if !flow.note.isEmpty { Section { Text(flow.note).foregroundStyle(Alpine.ink).alpineRow() } }
            if flow.resent { Section { Text("New link sent to \(Text(address: flow.address)).").foregroundStyle(Alpine.success).alpineRow() } }
            Problem(said: flow.failed)
            EmailAgain(flow: flow, send: "Send a new link")
        }
        .alpineGrouped()
        .onAppear { if !flow.note.isEmpty { AccessibilityNotification.Announcement(flow.note).post() } }
    }
}

private struct OpeningLink: View {
    var body: some View {
        ProgressView().accessibilityLabel("Checking your link")
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Alpine.ground)
            .navigationTitle("Checking your link…")
    }
}

private struct LinkFailed: View {
    let why: String
    let again: () -> Void

    var body: some View {
        let problem = SignupLinkProblem(why)
        Form {
            Section {} header: {
                SignupHeader(step: 2, title: problem.title, text: Text(problem.detail))
            }
            Section {
                Button(action: again) { Text("Send a new link").frame(maxWidth: .infinity) }.buttonStyle(PrimaryCapsuleStyle()).bareRow()
            }
        }
        .alpineGrouped()
    }
}

/* The account exists but the sign-in after it didn't happen: sign in, and the kit comes first. */
private struct Created: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Form {
            Section {} header: {
                SignupHeader(title: "Your account is ready", text: Text("Sign in with your new password. You’ll save your recovery kit next."))
            }
            Section {
                Button { model.signupDone() } label: { Text("Sign in").frame(maxWidth: .infinity) }.buttonStyle(PrimaryCapsuleStyle()).bareRow()
            }
        }
        .alpineGrouped()
    }
}

// MARK: 3. The name and password

/* The password stays in this view's memory only. Typed once: Show is written out beside it, as on the web. */
private struct DetailsStep: View {
    let flow: SignupFlow
    let enrollment: SignupEnrollment
    @Environment(AppModel.self) private var model
    @State private var name = ""
    @State private var password = ""
    @State private var passwordFocused = false
    @State private var tried = false
    @State private var error = ""

    private var nameProblem: String? { SignupRules.name(name) }
    private var passwordProblem: String? { SignupRules.password(password) }

    var body: some View {
        ScrollViewReader { page in form(page) }
    }

    private func form(_ page: ScrollViewProxy) -> some View {
        Form {
            Section {} header: {
                SignupHeader(step: 3, title: "Your name and password", text: Text("Your email is confirmed: \(Text(address: enrollment.email).fontWeight(.semibold).foregroundStyle(Alpine.ink))"))
            }
            if !flow.note.isEmpty { Section { Text(flow.note).foregroundStyle(Alpine.ink).alpineRow() } }
            Problem(said: error)
            Section {
                TextField("Name", text: $name, prompt: Text("Name")).textContentType(.name).textInputAutocapitalization(.words)
                    .submitLabel(.next)
                    // Off the screen, as at a large text size, the password isn't there to take the focus.
                    .onSubmit { page.scrollTo("password"); passwordFocused = true }.disabled(flow.creating).alpineRow()
            } footer: {
                if tried, let nameProblem { Text(nameProblem).foregroundStyle(Alpine.danger) } else { Text("Shown to people you share with.") }
            }
            Section {
                PasswordField(label: "Password", text: $password, content: .newPassword, once: true, wrong: tried && passwordProblem != nil, focused: $passwordFocused, submit: submit)
                    .disabled(flow.creating).alpineRow().id("password")
            } footer: {
                if tried, let passwordProblem { Text(passwordProblem).foregroundStyle(Alpine.danger) } else { PasswordHint(password).text }
            }
            Section {
                Button(action: submit) { Text(flow.creating ? "Creating your account…" : "Create account").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle()).disabled(flow.creating).bareRow()
            }
        }
        .alpineGrouped()
        .onChange(of: flow.note) { if !flow.note.isEmpty { AccessibilityNotification.Announcement(flow.note).post() } }
    }

    private func submit() {
        tried = true
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        guard nameProblem == nil, passwordProblem == nil, !flow.creating else { return }
        flow.creating = true
        error = ""
        Task {
            do {
                // Signed in, the model closes this screen and the kit shows; only a missed sign-in comes back here.
                if try await !model.createAccount(enrollment, name: name.trimmingCharacters(in: .whitespacesAndNewlines), password: password) {
                    flow.created()
                }
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Please try again.") { self.error = words }
            }
            flow.creating = false
        }
    }
}
