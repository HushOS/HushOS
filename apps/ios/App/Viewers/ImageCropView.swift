import HushOSCore
import HushOSKit
import SwiftUI

/*
 * Choosing a crop in the image editor (docs/editing-design.md, "As built: a crop's shape"): the box over the picture with
 * a handle at each corner, and in the bar the ratios, Custom's two numbers while it is picked, Cancel and Apply.
 */
struct ImageCropStage: View {
    let crop: ImageCropping
    let preview: CGImage?
    let name: String
    /* A finger is on the box: false again however the gesture ended, one the system took away included. */
    @GestureState private var held = false
    @Environment(\.scenePhase) private var phase

    private static let space = "image-editor-canvas"
    private static let corners: [(MarkHandle, right: Bool, below: Bool)] = [
        (.northWest, false, false), (.northEast, true, false), (.southWest, false, true), (.southEast, true, true),
    ]

    var body: some View {
        GeometryReader { geometry in
            let frame = ImageStage.fitted((crop.width, crop.height), in: geometry.size)
            ZStack(alignment: .topLeading) {
                if let preview {
                    Image(decorative: preview, scale: 1)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: frame.width, height: frame.height)
                        .offset(x: frame.minX, y: frame.minY)
                        .accessibilityLabel(name)
                }
                overlay(frame)
            }
            .frame(width: geometry.size.width, height: geometry.size.height, alignment: .topLeading)
            .contentShape(Rectangle())
            .onTapGesture { putKeyboardAway() }
            .coordinateSpace(.named(Self.space))
        }
        .onChange(of: held) { _, held in if !held { crop.release() } }
        .background { ShiftKeys(listening: crop.now.pick == .free) { crop.shift($0) }.accessibilityHidden(true) }
        // A keyboard that speaks to another app says nothing here: let go of.
        .onChange(of: phase) { _, phase in if phase != .active { crop.shift(false) } }
    }

    /* A number's keyboard. While the box is free the keys are ShiftKeys': a Shift held through one drag counts in the next. */
    private func putKeyboardAway() {
        guard crop.now.pick == .custom else { return }
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    private func overlay(_ frame: CGRect) -> some View {
        let scale = frame.width / CGFloat(max(1, crop.width)), area = crop.area
        let box = CGRect(x: frame.minX + area.minX * scale, y: frame.minY + area.minY * scale, width: area.width * scale, height: area.height * scale)
        return ZStack(alignment: .topLeading) {
            Path { path in
                path.addRect(frame)
                path.addRect(box)
            }
            .fill(Color.black.opacity(0.5), style: FillStyle(eoFill: true))
            .allowsHitTesting(false)
            Rectangle()
                .strokeBorder(Color.white, lineWidth: 2)
                .frame(width: box.width, height: box.height)
                .contentShape(Rectangle())
                .offset(x: box.minX, y: box.minY)
                .gesture(drag(.move, frame))
                .accessibilityLabel(ImageWords.cropBox)
            ForEach(Self.corners, id: \.0) { handle, right, below in
                Circle()
                    .fill(Color.white)
                    .frame(width: 22, height: 22)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                    .offset(x: (right ? box.maxX : box.minX) - 22, y: (below ? box.maxY : box.minY) - 22)
                    .gesture(drag(handle, frame))
                    .accessibilityHidden(true)
            }
        }
    }

    private func drag(_ handle: MarkHandle, _ frame: CGRect) -> some Gesture {
        let unit = frame.width > 0 ? CGFloat(crop.width) / frame.width : 1
        func full(_ point: CGPoint) -> CGPoint { CGPoint(x: (point.x - frame.minX) * unit, y: (point.y - frame.minY) * unit) }
        return DragGesture(coordinateSpace: .named(Self.space))
            .updating($held) { _, held, _ in held = true }
            .onChanged { value in
                crop.drag(handle, from: full(value.startLocation), to: full(value.location))
            }
            .onEnded { _ in
                crop.release()
                // Not before: the picture moves down as the keyboard goes, and would from under the finger.
                putKeyboardAway()
            }
    }
}

/*
 * A keyboard's Shift, told as it goes down and up: SwiftUI's drags don't carry it, and it counts without a finger moving.
 * Its view takes the keys while the box is free (nothing else then wants them), and one it loses is let go of.
 */
private struct ShiftKeys: UIViewRepresentable {
    let listening: Bool
    let told: (Bool) -> Void

    func makeUIView(context: Context) -> Listener { Listener() }

    func updateUIView(_ view: Listener, context: Context) {
        view.told = told
        view.listening = listening
        // After this update, when a number's field that has the keys may be gone.
        Task { @MainActor in view.listen() }
    }

    final class Listener: UIView {
        var told: (Bool) -> Void = { _ in }
        var listening = false
        private var down: Set<UIKeyboardHIDUsage> = [] { didSet { if down.isEmpty != oldValue.isEmpty { told(!down.isEmpty) } } }

        override var canBecomeFirstResponder: Bool { true }

        func listen() {
            if listening { if !isFirstResponder { becomeFirstResponder() } } else if isFirstResponder { resignFirstResponder() }
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { listen() }
        }

        override func resignFirstResponder() -> Bool {
            down = []
            return super.resignFirstResponder()
        }

        private func shifts(_ presses: Set<UIPress>) -> [UIKeyboardHIDUsage] {
            presses.compactMap { $0.key?.keyCode }.filter { $0 == .keyboardLeftShift || $0 == .keyboardRightShift }
        }

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            down.formUnion(shifts(presses))
            super.pressesBegan(presses, with: event)
        }

        override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            down.subtract(shifts(presses))
            super.pressesEnded(presses, with: event)
        }

        override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            down.subtract(shifts(presses))
            super.pressesCancelled(presses, with: event)
        }
    }
}

struct ImageCropBar: View {
    let crop: ImageCropping
    let cancel: () -> Void
    let apply: () -> Void

    private static let picks: [(CropPick, String)] = [
        (.free, "Free"), (.square, "Square"), (.fourThree, "4:3"), (.threeTwo, "3:2"), (.sixteenNine, "16:9"), (.custom, "Custom"),
    ]

    var body: some View {
        HStack(spacing: Alpine.Space.s2) {
            Menu {
                Group {
                    Picker(ImageWords.ratio, selection: Binding(get: { crop.now.pick }, set: { crop.pick($0) })) {
                        ForEach(Self.picks, id: \.0) { pick, name in Text(name).tag(pick) }
                    }
                }.menuItems()
            } label: { HeaderWord(text: Self.picks.first { $0.0 == crop.now.pick }?.1 ?? "") }
                .accessibilityLabel(ImageWords.ratio)
            if crop.now.pick == .custom {
                HStack(spacing: Alpine.Space.s1) {
                    number(ImageWords.width, crop.now.across, wrong: crop.now.acrossWrong) { crop.type(across: $0) }
                    Text(verbatim: ":").foregroundStyle(Alpine.inkMuted).fixedSize().accessibilityHidden(true)
                    number(ImageWords.height, crop.now.down, wrong: crop.now.downWrong) { crop.type(down: $0) }
                }
                Button { crop.swap() } label: { HeaderIcon(symbol: "arrow.left.arrow.right") }
                    .accessibilityLabel(ImageWords.swapRatio)
            }
            Spacer(minLength: 0)
            Button(action: cancel) { HeaderIcon(symbol: "xmark") }.accessibilityLabel(EditorWords.cancel)
            Button(ImageWords.apply, action: apply).fontWeight(.semibold)
        }
        // Another number is typed over the one there, not into it.
        .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidBeginEditingNotification)) { note in
            let field = note.object as? UITextField
            Task { @MainActor in field?.selectAll(nil) }
        }
    }

    private func number(_ name: String, _ text: String, wrong: Bool, set: @escaping (String) -> Void) -> some View {
        TextField("", text: Binding(get: { text }, set: set))
            .keyboardType(.decimalPad)
            .multilineTextAlignment(.center)
            .monospacedDigit()
            .frame(width: 50, height: 34)
            .background(Alpine.surface, in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(wrong ? Alpine.danger : Alpine.field, lineWidth: wrong ? 2 : 1) }
            .accessibilityLabel(name)
    }
}
