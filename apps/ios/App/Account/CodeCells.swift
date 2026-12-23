import HushOSKit
import SwiftUI

/*
 * Six cells over one field, for a code that is all digits: the email's at sign-up, the authenticator app's. The keyboard
 * offers the code, a paste keeps its digits, and VoiceOver meets a single field. The field's own text is see-through,
 * never hidden, or none of that would reach it. The caller holds the code and decides whether the sixth digit sends it.
 */
struct CodeCells: View {
    let label: String
    let code: String
    /* What the field holds now, however it was typed or pasted; hands back what the caller kept of it. `code` can't say: here it is still the one the view was drawn with. */
    let type: (String) -> String
    var submit: () -> Void = {}
    /* What was wrong with it, and how many times that was said: each one shakes the cells and takes the cursor back. */
    var wrong = ""
    var refusals = 0
    var checking = false
    var right = false
    /* The one field its page asks for: it has the cursor as the page opens. */
    var focus = true
    /* Blurred while the screen is recorded or mirrored: a code in a recording outlives the moment (ScreenCapture). */
    var secret = false
    /* Raised to put the cursor back for another reason: a new code was sent. */
    var refocus = 0
    @Environment(\.accessibilityReduceMotion) private var still
    @FocusState private var focused: Bool
    @State private var text = ""
    @State private var capture = ScreenCapture.shared
    @ScaledMetric(relativeTo: .title2) private var height = 56.0
    static let digits = 6

    var body: some View {
        let shown = Array(code)
        ZStack {
            HStack(spacing: Alpine.Space.s2) {
                ForEach(0 ..< Self.digits, id: \.self) { place in
                    let next = focused && place == min(shown.count, Self.digits - 1) && !checking
                    let edge = right ? Alpine.success : !wrong.isEmpty ? Alpine.danger : next ? Alpine.primary : Alpine.field
                    Text(place < shown.count ? String(shown[place]) : " ")
                        .font(.title2.monospacedDigit().weight(.semibold)).minimumScaleFactor(0.5).lineLimit(1)
                        .foregroundStyle(right ? Alpine.success : Alpine.ink)
                        .blur(radius: secret && capture.active ? 10 : 0)
                        .frame(maxWidth: .infinity, minHeight: min(height, 84))
                        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous))
                        .overlay { RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous).strokeBorder(edge, lineWidth: next || right ? 2 : 1) }
                        .scaleEffect(right && !still ? 1.04 : 1)
                }
            }
            .opacity(checking && !right ? 0.6 : 1)
            .accessibilityHidden(true)
            TextField("", text: $text)
                .keyboardType(.numberPad).textContentType(.oneTimeCode)
                .foregroundStyle(.clear).tint(.clear)
                .focused($focused)
                .onSubmit(submit)
                .frame(maxWidth: .infinity, minHeight: min(height, 84)).contentShape(Rectangle())
                .accessibilityLabel(label)
        }
        .modifier(Shake(turns: still ? 0 : CGFloat(refusals)))
        .animation(still ? nil : .linear(duration: 0.36), value: refusals)
        .animation(still ? nil : .snappy(duration: 0.3), value: right)
        .sensoryFeedback(.error, trigger: refusals)
        .sensoryFeedback(.success, trigger: right) { _, right in right }
        // Back with some digits typed before: the next one goes after them.
        .onAppear { text = code; if focus { focused = true } }
        .onChange(of: text) {
            let kept = type(text)
            if text != kept { text = kept }
        }
        .onChange(of: code) { if text != code { text = code } }
        .onChange(of: refusals) {
            focused = true
            if !wrong.isEmpty { AccessibilityNotification.Announcement(wrong).post() }
        }
        .onChange(of: refocus) { focused = true }
        .onChange(of: checking) { if checking { AccessibilityNotification.Announcement("Checking the code").post() } }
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
