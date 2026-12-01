import HushOSCore
import HushOSKit
import SwiftUI
import UIKit

/*
 * The Table tab (docs/editing-design.md section 1, "Tables: CSV and TSV"; the web's table-grid.tsx): the editor's text read as
 * a grid by the core (TableDocument). The text stays the text view's, under the grid: every edit here is handed back as one
 * change (TableChange) that the editor makes to the text view, so saving, the stale choices and drafts are the text editor's,
 * unchanged. Rows are drawn only as they scroll on screen (a lazy stack); the row numbers and column letters are the
 * spreadsheet's. A tap edits a cell in a sheet (a value may hold line breaks); a long press offers the row's and the
 * column's edits, as the Row and Column menus above the grid do for the cell chosen last. Cells past a short row's end are
 * drawn, never written.
 */
struct TableGridView: View {
    let doc: TableDocument
    /* Moved on by every change: the rows on screen read the table again. */
    let revision: Int
    let editable: Bool
    let edit: (TableEditAction) -> Void

    @State private var chosen: TableCellAt?
    @State private var editing: TableCellAt?
    @State private var value = ""

    private static let cellWidth: CGFloat = 132
    private static let rowHeight: CGFloat = 40

    var body: some View {
        let rows = Int(doc.rows())
        let columns = max(Int(doc.columns()), 1)
        let numbers = max(40, CGFloat(String(rows).count) * 9 + 20)
        VStack(spacing: 0) {
            bar(rows: rows)
            if rows == 0 {
                Text(TableWords.empty).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView([.horizontal, .vertical]) {
                    LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                        Section {
                            ForEach(0 ..< rows, id: \.self) { row in
                                TableRowView(doc: doc, row: row, columns: columns, numbers: numbers, revision: revision,
                                             chosen: chosen, cellWidth: Self.cellWidth, height: Self.rowHeight,
                                             open: open, menu: { cellMenu($0) })
                            }
                        } header: {
                            letters(columns: columns, numbers: numbers)
                        }
                    }
                }
                .background(Alpine.ground)
                .accessibilityLabel(TableWords.grid)
            }
        }
        .sheet(item: $editing) { at in
            CellSheet(at: at, value: $value, editable: editable) { keep in
                if keep { edit(.set(row: at.row, column: at.column, value: value)) }
                editing = nil
            }
        }
    }

    /* The Row and Column menus, for the cell chosen last (none chosen: the first row or column, or the end). */
    private func bar(rows: Int) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            Menu(TableWords.row) {
                Button(TableWords.rowAbove, systemImage: "arrow.up.to.line") { edit(.insertRow(at: chosen?.row ?? 0)) }
                Button(TableWords.rowBelow, systemImage: "arrow.down.to.line") { edit(.insertRow(at: (chosen?.row ?? rows - 1) + 1)) }
                Button(TableWords.deleteRow, systemImage: "trash", role: .destructive) {
                    edit(.removeRow(chosen?.row ?? rows - 1))
                }.disabled(rows == 0)
            }
            Menu(TableWords.column) {
                let last = max(Int(doc.columns()) - 1, 0)
                Button(TableWords.columnLeft, systemImage: "arrow.left.to.line") { edit(.insertColumn(at: chosen?.column ?? 0)) }
                    .disabled(rows == 0)
                Button(TableWords.columnRight, systemImage: "arrow.right.to.line") { edit(.insertColumn(at: (chosen?.column ?? last) + 1)) }
                    .disabled(rows == 0)
                Button(TableWords.deleteColumn, systemImage: "trash", role: .destructive) {
                    edit(.removeColumn(chosen?.column ?? last))
                }.disabled(doc.columns() == 0)
            }
            if let chosen {
                Text("\(TableEditing.columnName(chosen.column))\(chosen.row + 1)")
                    .font(Theme.Text.footnote.monospacedDigit()).foregroundStyle(Alpine.inkMuted)
            }
            Spacer(minLength: 0)
        }
        .disabled(!editable)
        .tint(Alpine.primary)
        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s2)
        .background(Alpine.surface)
    }

    private func letters(columns: Int, numbers: CGFloat) -> some View {
        HStack(spacing: 0) {
            Color.clear.frame(width: numbers, height: 32)
            ForEach(0 ..< columns, id: \.self) { column in
                // The padding inside the column's width, as each cell's is: letters and cells keep one stride.
                Text(TableEditing.columnName(column))
                    .font(Theme.Text.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                    .padding(.leading, Alpine.Space.s2)
                    .frame(width: Self.cellWidth, height: 32, alignment: .leading)
                    .border(Alpine.rule, width: 0.5)
            }
        }
        .background(Alpine.surface)
        .accessibilityHidden(true)
    }

    /* A tap: the cell is chosen and its value opens in the sheet. */
    private func open(_ at: TableCellAt) {
        chosen = at
        value = doc.value(row: UInt32(at.row), column: UInt32(at.column))
        if editable { editing = at }
    }

    @ViewBuilder private func cellMenu(_ at: TableCellAt) -> some View {
        Button(TableWords.rowAbove, systemImage: "arrow.up.to.line") { chosen = at; edit(.insertRow(at: at.row)) }
        Button(TableWords.rowBelow, systemImage: "arrow.down.to.line") { chosen = at; edit(.insertRow(at: at.row + 1)) }
        Button(TableWords.columnLeft, systemImage: "arrow.left.to.line") { chosen = at; edit(.insertColumn(at: at.column)) }
        Button(TableWords.columnRight, systemImage: "arrow.right.to.line") { chosen = at; edit(.insertColumn(at: at.column + 1)) }
        Button(TableWords.deleteRow, systemImage: "trash", role: .destructive) { chosen = nil; edit(.removeRow(at.row)) }
        Button(TableWords.deleteColumn, systemImage: "trash", role: .destructive) { chosen = nil; edit(.removeColumn(at.column)) }
    }
}

/* A table edit, which the editor makes against the table as its text is now. */
enum TableEditAction {
    case set(row: Int, column: Int, value: String)
    case insertRow(at: Int)
    case removeRow(Int)
    case insertColumn(at: Int)
    case removeColumn(Int)

    /* The change it makes to `doc`'s text (and to `doc`), or nil when it changes nothing. */
    func change(in doc: TableDocument) -> TableChange? {
        switch self {
        case .set(let row, let column, let value):
            doc.set(row: UInt32(max(row, 0)), column: UInt32(max(column, 0)), value: value)
        case .insertRow(let at): doc.insertRow(at: UInt32(max(at, 0)))
        case .removeRow(let row): row < 0 ? nil : doc.removeRow(row: UInt32(row))
        case .insertColumn(let at): doc.insertColumn(at: UInt32(max(at, 0)))
        case .removeColumn(let column): column < 0 ? nil : doc.removeColumn(column: UInt32(column))
        }
    }
}

struct TableCellAt: Identifiable, Equatable {
    let row: Int
    let column: Int
    var id: String { "\(row)/\(column)" }
}

/* One row: its number and its cells, read from the table when it comes on screen (and again at each change). */
private struct TableRowView<Menu: View>: View {
    let doc: TableDocument
    let row: Int
    let columns: Int
    let numbers: CGFloat
    let revision: Int
    let chosen: TableCellAt?
    let cellWidth: CGFloat
    let height: CGFloat
    let open: (TableCellAt) -> Void
    let menu: (TableCellAt) -> Menu

    var body: some View {
        let cells = doc.row(row: UInt32(row))
        HStack(spacing: 0) {
            Text("\(row + 1)")
                .font(Theme.Text.footnote.monospacedDigit()).foregroundStyle(Alpine.inkMuted)
                .frame(width: numbers - Alpine.Space.s2, height: height, alignment: .trailing)
                .padding(.trailing, Alpine.Space.s2)
                .background(Alpine.surface)
                .border(Alpine.rule, width: 0.5)
                .accessibilityHidden(true)
            ForEach(0 ..< columns, id: \.self) { column in
                let at = TableCellAt(row: row, column: column)
                let cell = column < cells.count ? cells[column] : nil
                cellView(cell, at: at)
            }
        }
    }

    private func cellView(_ cell: TableCell?, at: TableCellAt) -> some View {
        let shown = cell?.value.replacingOccurrences(of: "\n", with: " ↵ ") ?? ""
        let isChosen = chosen == at
        return HStack(spacing: Alpine.Space.s1) {
            if cell?.formula == true {
                Image(systemName: "exclamationmark.triangle").font(.caption).foregroundStyle(Alpine.warning)
            }
            Text(shown).font(Theme.Text.callout).foregroundStyle(Alpine.ink).lineLimit(1)
        }
        .frame(width: cellWidth - Alpine.Space.s2 * 2, height: height, alignment: .leading)
        .padding(.horizontal, Alpine.Space.s2)
        // A cell past the row's end is drawn, never written.
        .background(cell == nil ? Alpine.rule.opacity(0.35) : isChosen ? Alpine.tint : Alpine.surface)
        .border(isChosen ? Alpine.primary : Alpine.rule, width: isChosen ? 1.5 : 0.5)
        .contentShape(Rectangle())
        .onTapGesture { open(at) }
        .contextMenu { menu(at) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(TableEditing.columnName(at.column))\(at.row + 1), \(cell?.value ?? "")")
        .accessibilityHint(cell?.formula == true ? TableEditing.formula : "")
        .accessibilityAddTraits(.isButton)
    }
}

/* A cell's value in a sheet: the system's text editor (line breaks allowed), Cancel and Done. */
private struct CellSheet: View {
    let at: TableCellAt
    @Binding var value: String
    let editable: Bool
    let done: (Bool) -> Void

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: Alpine.Space.s3) {
                // The editor's own protected text view: what is typed or copied here is treated as in the Text tab.
                CellTextView(text: $value)
                    .padding(Alpine.Space.s2)
                    .background(Alpine.surface, in: RoundedRectangle(cornerRadius: Alpine.Radius.control))
                    .frame(minHeight: 120)
                if tableFormula(value: value) {
                    Label(TableEditing.formula, systemImage: "exclamationmark.triangle")
                        .font(Theme.Text.footnote).foregroundStyle(Alpine.warning)
                }
                Spacer(minLength: 0)
            }
            .padding(Alpine.Space.s4)
            .background(Alpine.ground.ignoresSafeArea())
            .navigationTitle("\(TableEditing.columnName(at.column))\(at.row + 1)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(EditorWords.cancel) { done(false) } }
                ToolbarItem(placement: .confirmationAction) { Button(TableWords.done) { done(true) }.disabled(!editable) }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

/*
 * A cell's value in the editor's protected text view (EditorTextView.protected: no autocorrection, predictions or Writing
 * Tools, a local-only Copy that expires). A line break typed or pasted goes in as LF, as in the Text tab.
 */
private struct CellTextView: UIViewRepresentable {
    @Binding var text: String

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    func makeUIView(context: Context) -> EditorTextView {
        let view = EditorTextView.protected()
        view.backgroundColor = .clear
        view.text = text
        view.delegate = context.coordinator
        view.accessibilityLabel = TableWords.value
        view.focusOnWindow = true
        return view
    }

    func updateUIView(_ view: EditorTextView, context: Context) {
        if !TextEditing.same(view.text, text) { view.text = text }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var text: Binding<String>
        init(text: Binding<String>) { self.text = text }

        func textViewDidChange(_ textView: UITextView) { text.wrappedValue = textView.text }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard TextEditing.hasCarriageReturn(text) else { return true }
            guard let start = textView.position(from: textView.beginningOfDocument, offset: range.location),
                  let end = textView.position(from: start, offset: range.length),
                  let replaced = textView.textRange(from: start, to: end) else { return false }
            textView.replace(replaced, withText: TextEditing.lineFeeds(text))
            self.text.wrappedValue = textView.text
            return false
        }
    }
}

/* The Table tab's words, the web's (table-grid.tsx tableWords). */
enum TableWords {
    static let table = "Table"
    static let text = "Text"
    static let row = "Row"
    static let column = "Column"
    static let rowAbove = "Insert row above"
    static let rowBelow = "Insert row below"
    static let deleteRow = "Delete row"
    static let columnLeft = "Insert column left"
    static let columnRight = "Insert column right"
    static let deleteColumn = "Delete column"
    static let grid = "Table"
    static let empty = "This table has no rows."
    static let value = "Cell value"
    static let done = "Done"
}
