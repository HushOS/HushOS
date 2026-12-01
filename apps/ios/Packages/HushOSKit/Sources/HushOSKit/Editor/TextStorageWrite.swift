#if canImport(UIKit)
import UIKit

/*
 * Text written into an editor's text view as it is, into its storage, never through the text input system: on an iPhone
 * that had been typed in, `replace(_:withText:)` turned a table's straight quotes into curly ones (smartQuotesType off),
 * and a table change, a draft restored or a version opened is the file's own text, byte for byte. A replacement is one
 * step of the view's undo (redo too) and is told to its delegate as typing is; a version set in its place is neither.
 */
@MainActor public enum TextStorageWrite {
    /* `range` (UTF-16 units, as the view counts them) replaced by `text`, as one step of undo. */
    public static func replace(_ view: UITextView, _ range: NSRange, with text: String) {
        let storage = view.textStorage
        guard NSMaxRange(range) <= storage.length else { return }
        let before = storage.attributedSubstring(from: range).string
        put(view, range, text)
        let written = NSRange(location: range.location, length: (text as NSString).length)
        view.selectedRange = NSRange(location: NSMaxRange(written), length: 0)
        // Held on the storage, not the view: the view drops the undo actions aimed at itself when its storage is written.
        view.undoManager?.registerUndo(withTarget: view.textStorage) { [weak view] _ in
            MainActor.assumeIsolated {
                if let view { replace(view, written, with: before) }
            }
        }
        view.delegate?.textViewDidChange?(view)
    }

    /* The whole text set in place of what the view held (a version opened): nothing to undo back to, nothing told. */
    public static func set(_ view: UITextView, _ text: String) {
        put(view, NSRange(location: 0, length: view.textStorage.length), text)
        view.selectedRange = NSRange(location: 0, length: 0)
    }

    private static func put(_ view: UITextView, _ range: NSRange, _ text: String) {
        var attributes = view.typingAttributes
        if attributes[.font] == nil, let font = view.font { attributes[.font] = font }
        if attributes[.foregroundColor] == nil, let color = view.textColor { attributes[.foregroundColor] = color }
        let storage = view.textStorage
        storage.beginEditing()
        storage.replaceCharacters(in: range, with: NSAttributedString(string: text, attributes: attributes))
        storage.endEditing()
    }
}
#endif
