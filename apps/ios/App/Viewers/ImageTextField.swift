import HushOSKit
import SwiftUI
import UIKit

/*
 * A text typed where it is on the picture (docs/editing-design.md, "As built: marks that stay objects"). The field
 * holds the caret, the selection and whatever an input method composes; its own letters are clear, since the picture
 * under it draws the text as it is typed, in the font, size, colour and place the save gives it. So it lies exactly over
 * the text, turned or mirrored as the text and the picture are. Return is a line break; Done, over the keyboard, or a tap
 * elsewhere finishes.
 */
struct ImageTextField: UIViewRepresentable {
    /* What has been typed, its size and colour. */
    let text: String
    let size: Double
    let colour: UInt32
    /* From the text's own upright pixels, its first em box's corner at the origin, to the screen. */
    let transform: CGAffineTransform
    let onText: (String) -> String
    let onDone: () -> Void

    /* Letters smaller than this are laid out larger and brought down: the caret stays a caret. */
    private static let least = 12.0

    func makeUIView(context: Context) -> Holder {
        let holder = Holder()
        let field = holder.field
        field.delegate = context.coordinator
        field.backgroundColor = .clear
        field.textContainerInset = .zero
        field.textContainer.lineFragmentPadding = 0
        field.textContainer.lineBreakMode = .byClipping
        field.isScrollEnabled = false
        field.clipsToBounds = false
        field.adjustsFontForContentSizeCategory = false
        field.autocapitalizationType = .sentences
        field.textContentType = nil
        field.accessibilityLabel = ImageWords.text
        field.text = text
        let bar = UIToolbar(frame: CGRect(x: 0, y: 0, width: 320, height: 44))
        bar.items = [.flexibleSpace(), UIBarButtonItem(title: ImageWords.done, style: .done, target: context.coordinator, action: #selector(Coordinator.done))]
        // Outside SwiftUI, so it doesn't take the app's tint.
        bar.items?.last?.tintColor = UIColor(Alpine.primary)
        bar.sizeToFit()
        field.inputAccessoryView = bar
        lay(field)
        Task { @MainActor in
            field.becomeFirstResponder()
            field.selectedRange = NSRange(location: (field.text as NSString).length, length: 0)
        }
        return holder
    }

    func updateUIView(_ holder: Holder, context: Context) {
        context.coordinator.parent = self
        let field = holder.field
        // Never under an input method's composition: the text it is making is already here.
        if field.text != text, field.markedTextRange == nil {
            Self.put(text, in: field)
        }
        lay(field)
    }

    /* Another text in the field, as where not all that was typed is taken: the caret as far from the end as it was. */
    private static func put(_ text: String, in field: UITextView) {
        let fromEnd = (field.text as NSString).length - NSMaxRange(field.selectedRange)
        field.text = text
        field.selectedRange = NSRange(location: max(0, (text as NSString).length - fromEnd), length: 0)
    }

    /* The field's letters as large as the picture draws them, spaced to its width, and the field laid over them. */
    private func lay(_ field: UITextView) {
        let scale = hypot(transform.a, transform.b)
        let laidOut = max(Self.least, size * scale)
        let own = size / laidOut
        let font = ImageMarks.font(size: laidOut) as UIFont
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        let drawn = ImageMarks.width(of: text, size: size) / own
        let widest = lines.max { ImageMarks.width(of: String($0), size: laidOut) < ImageMarks.width(of: String($1), size: laidOut) } ?? ""
        let spacing = widest.isEmpty ? 0 : (drawn - ImageMarks.width(of: String(widest), size: laidOut)) / Double(widest.count)
        let step = laidOut * ImageEditing.lineHeight
        let paragraph = NSMutableParagraphStyle()
        paragraph.minimumLineHeight = step
        paragraph.maximumLineHeight = step
        paragraph.alignment = .left
        paragraph.baseWritingDirection = .leftToRight
        let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor.clear, .kern: spacing, .paragraphStyle: paragraph]
        field.typingAttributes = attributes
        if field.markedTextRange == nil {
            let at = field.selectedRange
            field.textStorage.setAttributes(attributes, range: NSRange(location: 0, length: field.textStorage.length))
            field.selectedRange = at
        }
        field.tintColor = UIColor(cgColor: ImageMarks.cgColour(colour))
        let bounds = CGRect(x: 0, y: 0, width: drawn + laidOut * 2, height: step * Double(max(1, lines.count)) + 2)
        // TextKit sits a line's letters at the bottom of its height; the picture puts the em box's top at the line's.
        let above = step - font.lineHeight - (laidOut - font.lineHeight) * (font.ascender / max(1, font.lineHeight))
        field.layer.anchorPoint = .zero
        field.transform = .identity
        field.bounds = bounds
        field.center = .zero
        field.transform = CGAffineTransform(translationX: 0, y: -above * own).scaledBy(x: own, y: own).concatenating(transform)
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ImageTextField
        init(_ parent: ImageTextField) { self.parent = parent }
        func textViewDidChange(_ field: UITextView) {
            let held = parent.onText(field.text)
            // None of it taken changes nothing that would draw the field again.
            if field.markedTextRange == nil, field.text != held { ImageTextField.put(held, in: field) }
        }
        @objc func done() { parent.onDone() }
    }

    /* As large as the picture's space; only the field itself takes a touch, the rest is the picture's. */
    final class Holder: UIView {
        // The editor's own: no suggestions, predictions or Writing Tools, and a Copy that is local-only and expires.
        let field = EditorTextView.protected()
        override init(frame: CGRect) {
            super.init(frame: frame)
            addSubview(field)
        }
        required init?(coder: NSCoder) { nil }
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
            let hit = super.hitTest(point, with: event)
            return hit === self ? nil : hit
        }
    }
}
