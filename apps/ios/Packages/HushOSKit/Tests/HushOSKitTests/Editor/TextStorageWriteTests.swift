#if canImport(UIKit)
import Testing
import UIKit
@testable import HushOSKit

/*
 * TextStorageWrite: what a table change, a restored draft and an opened version put in the editor's text view is the text
 * itself, with smart punctuation switched on and the view taking the keyboard, the conditions the input system's
 * `replace(_:withText:)` curls quotes and joins dashes under (`"a"; 'b' -- "c"` came back as `"a”; ’b’ — “c”`). A
 * replacement is one step of the window's undo and redo, as in the app; a version set is none.
 */
@MainActor @Suite(.serialized) struct TextStorageWriteTests {
    /* A turn of the run loop, as the app has between a person's actions: undo groups close, registration comes back on. */
    private func turn() { RunLoop.main.run(until: Date().addingTimeInterval(0.2)) }

    private func typed(_ text: String) -> (UITextView, UIWindow) {
        let view = UITextView(usingTextLayoutManager: true)
        view.smartQuotesType = .yes
        view.smartDashesType = .yes
        view.smartInsertDeleteType = .yes
        view.autocorrectionType = .yes
        view.frame = CGRect(x: 0, y: 0, width: 320, height: 480)
        let window = UIWindow(frame: view.frame)
        window.addSubview(view)
        window.makeKeyAndVisible()
        _ = view.becomeFirstResponder()
        view.text = text
        turn()
        view.undoManager?.removeAllActions()
        return (view, window)
    }

    private let quoted = "Name;Note\n\"Two\nlines\";'it''s' -- \"Crisp; green\"\n"

    @Test func aReplacementIsTheTextAsWrittenQuotesAndDashesAll() {
        let (view, window) = typed("Name;Note\nx\n")
        defer { window.isHidden = true }
        TextStorageWrite.replace(view, NSRange(location: 10, length: 1), with: "\"Two\nlines\";'it''s' -- \"Crisp; green\"")
        turn()
        #expect(view.text == quoted)
    }

    @Test func aRestoredWholeTextIsOneStepOfUndoAndRedo() throws {
        let (view, window) = typed("before\n")
        defer { window.isHidden = true }
        let undo = try #require(view.undoManager)
        TextStorageWrite.replace(view, NSRange(location: 0, length: 7), with: quoted)
        turn()
        #expect(view.text == quoted)
        undo.undo()
        #expect(view.text == "before\n")
        turn()
        undo.redo()
        #expect(view.text == quoted)
    }

    @Test func aVersionSetIsItsTextWithNothingToUndo() throws {
        let (view, window) = typed("theirs before\n")
        defer { window.isHidden = true }
        TextStorageWrite.set(view, quoted)
        turn()
        #expect(view.text == quoted)
        #expect(try #require(view.undoManager).canUndo == false)
    }
}
#endif
