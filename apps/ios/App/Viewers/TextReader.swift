import HushOSKit
import SwiftUI
import UIKit

/*
 * Text and code to read, and a CSV or TSV as the editor's table, drawn in the app: QuickLook shows a table too small to read
 * and in another process, where a swipe never reaches the app. `failed`: the copy isn't what its name says, or is too large.
 */
struct TextReader: View {
    let url: URL
    let name: String
    let mime: String?
    /* It is drawn as a table. */
    let table: () -> Void
    let failed: () -> Void
    @State private var shown: TextReading.Shown?

    var body: some View {
        Group {
            switch shown {
            case .words(let text): ReadOnlyText(text: text)
            case .table(let doc, let format): TableGridView(doc: doc, revision: 0, editable: false, format: format, edit: { _ in }, refused: {})
            case nil: ProgressView().tint(Alpine.primary).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: url) {
            shown = nil
            let read = await TextReading.read(fileAt: url, name: name, mime: mime)
            guard !Task.isCancelled else { return }
            guard let read else { return failed() }
            shown = read
            if case .table = read { table() }
        }
    }
}

/* The editor's text view, only to read: the same type, and its Copy stays on this phone. */
private struct ReadOnlyText: UIViewRepresentable {
    let text: String

    func makeUIView(context: Context) -> EditorTextView {
        let view = EditorTextView.protected()
        view.backgroundColor = UIColor(Alpine.ground)
        view.alwaysBounceVertical = true
        view.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        view.isEditable = false
        view.accessibilityLabel = "Text, read only"
        view.text = text
        return view
    }

    func updateUIView(_ view: EditorTextView, context: Context) {
        if view.text != text { view.text = text }
    }
}
