import HushOSCore
import HushOSKit
import SwiftUI
import UIKit

/*
 * The Table tab (docs/editing-design.md section 1, "Tables: CSV and TSV"; the web's table-grid.tsx): the editor's text read as
 * a grid by the core (TableDocument). The text stays the text view's, under the grid: every edit here is handed back as one
 * change (TableChange) that the editor makes to the text view, so saving, the stale choices and drafts are the text editor's,
 * unchanged. Rows are drawn only as they scroll on screen (a lazy stack); the row numbers and column letters are the
 * spreadsheet's. A tap edits a cell in a sheet (a value may hold line breaks). A tap on a row number or a column letter opens
 * its menu, and one held and dragged moves its row or column to where the line shows; a cell held has both, inside
 * Row and Column. The + after the last row and after the last column adds one there. Cells past a short row's end are drawn,
 * never written.
 */
/* A cell typed into, for the editor to finish as Done would: the app is about to lock. */
@MainActor
final class CellTyping { var finish: (() -> Void)? }

struct TableGridView: View {
    let doc: TableDocument
    /* Moved on by every change: the rows on screen read the table again. */
    let revision: Int
    let editable: Bool
    /* How the session writes the file: what a move is held to (rowMoveFits, columnMoveFits). */
    let format: TextFormat
    let edit: (TableEditAction) -> Void
    /* A row or a column can't be moved where it was asked to: the table would be too large, and the text is as it was. */
    let refused: () -> Void
    var typing: CellTyping?

    @State private var chosen: TableCellAt?
    @State private var editing: TableCellAt?
    @State private var value = ""
    /* The row number or column letter tapped, whose menu is up. */
    @State private var menu = HeaderMenuAt()
    @State private var drag: TableDrag?
    @State private var position = ScrollPosition()
    @State private var scroll = TableScroll()

    @Environment(\.dynamicTypeSize) private var textSize
    /* The largest text the grid takes: beyond it a date's column would be wider than a phone. A cell tapped shows its value at any size. */
    private static let largest = DynamicTypeSize.accessibility2
    /* How much larger than usual the cells' text is: columns and row numbers widen with it, and rows by a line's height. */
    private var scale: CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(min(textSize, Self.largest)))
        return max(1, UIFontMetrics(forTextStyle: .callout).scaledValue(for: 100, compatibleWith: traits) / 100)
    }
    private var cellWidth: CGFloat { (132 * scale).rounded() }
    private var rowHeight: CGFloat { (40 + 21 * (scale - 1)).rounded() }
    /* The letters' row: 44 points to tap. */
    private static let headerHeight: CGFloat = 44

    var body: some View {
        let rows = Int(doc.rows())
        let columns = max(Int(doc.columns()), 1)
        let numbers = max(44, (CGFloat(String(rows).count) * 9 * scale + 20).rounded())
        Group {
            if rows == 0 {
                VStack(spacing: Alpine.Space.s4) {
                    Text(TableWords.empty).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                    if editable {
                        Button(TableWords.insertRow) { insert(.row, at: 0) }.buttonStyle(.bordered).controlSize(.large)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                grid(rows: rows, columns: columns, numbers: numbers).dynamicTypeSize(...Self.largest)
            }
        }
        .sheet(item: $editing) { at in
            CellSheet(at: at, value: $value, editable: editable) { keep in
                if keep { edit(.set(row: at.row, column: at.column, value: value)) }
                editing = nil
            }
            .onAppear {
                typing?.finish = editable ? {
                    edit(.set(row: at.row, column: at.column, value: value))
                    editing = nil
                } : nil
            }
            .onDisappear { typing?.finish = nil }
        }
    }

    private func grid(rows: Int, columns: Int, numbers: CGFloat) -> some View {
        ScrollView([.horizontal, .vertical]) {
            LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                Section {
                    ForEach(0 ..< rows, id: \.self) { row in
                        TableRowView(doc: doc, row: row, columns: columns, numbers: numbers, revision: revision,
                                     chosen: chosen, dragged: drag, cellWidth: cellWidth, height: rowHeight,
                                     open: open, menu: { cellMenu($0, rows: rows, columns: columns) },
                                     number: { number(row, of: rows, width: numbers) })
                    }
                    if editable { adder(.row, at: rows).frame(width: numbers, height: Self.headerHeight) }
                } header: {
                    letters(columns: columns, numbers: numbers)
                }
            }
        }
        .defaultScrollAnchor(.topLeading)
        .scrollPosition($position)
        // A scroll asked for lands here: a drag's line is worked out from where the grid really is, the last scroll of one
        // held still at an edge included.
        .onScrollGeometryChange(for: ScrollGeometry.self) { $0 } action: { _, now in
            scroll.geometry = now
            follow(rows: rows, columns: columns, numbers: numbers)
        }
        // A row number or a column letter held, then dragged: only there, so a cell held keeps its own menu.
        .gesture(TableReorder(
            begins: { editable && header(at: $0, rows: rows, columns: columns, numbers: numbers) != nil },
            began: { began(at: $0, rows: rows, columns: columns, numbers: numbers) },
            moved: { drag?.at = $0; follow(rows: rows, columns: columns, numbers: numbers) },
            // Where the finger lifted, which may be past where it was last told of.
            ended: {
                drag?.at = $0
                follow(rows: rows, columns: columns, numbers: numbers)
                drop()
            },
            cancelled: { drag = nil }
        ))
        .overlay(alignment: .topLeading) { marks(rows: rows, columns: columns, numbers: numbers) }
        // Held near an edge, a drag scrolls the grid toward it.
        .task(id: drag != nil) {
            while drag != nil, !Task.isCancelled {
                scrollOn(numbers: numbers)
                try? await Task.sleep(for: .milliseconds(16))
            }
        }
        .sensoryFeedback(.impact, trigger: drag != nil) { _, now in now }
        .onChange(of: editable) { _, now in if !now { drag = nil } }
        .background(Alpine.ground)
        // Columns run A, B, C from the left whatever way the app's language reads, as a spreadsheet's file is written.
        .environment(\.layoutDirection, .leftToRight)
        .accessibilityLabel(TableWords.grid)
    }

    // MARK: Row numbers and column letters

    private func letters(columns: Int, numbers: CGFloat) -> some View {
        HStack(spacing: 0) {
            Color.clear.frame(width: numbers, height: Self.headerHeight)
            ForEach(0 ..< columns, id: \.self) { column in
                // The padding inside the column's width, as each cell's is: letters and cells keep one stride.
                Text(TableEditing.columnName(column))
                    .font(Theme.Text.footnote.weight(.semibold))
                    .foregroundStyle(chosen?.column == column ? Alpine.ink : Alpine.inkMuted)
                    .padding(.leading, Alpine.Space.s2)
                    .frame(width: cellWidth, height: Self.headerHeight, alignment: .leading)
                    .background(drag?.marks(.column, column) == true ? Alpine.tint : Alpine.surface)
                    .border(Alpine.rule, width: 0.5)
                    .modifier(HeaderActions(axis: .column, index: column, count: columns, editable: editable,
                                            open: { openMenu(.column, column, numbers: numbers) }, move: move))
            }
            if editable { adder(.column, at: columns).frame(width: 44, height: Self.headerHeight) }
        }
        .background(Alpine.surface)
    }

    private func number(_ row: Int, of rows: Int, width: CGFloat) -> some View {
        Text("\(row + 1)")
            .font(Theme.Text.footnote.monospacedDigit())
            .foregroundStyle(chosen?.row == row ? Alpine.ink : Alpine.inkMuted)
            .frame(width: width - Alpine.Space.s2, height: rowHeight, alignment: .trailing)
            .padding(.trailing, Alpine.Space.s2)
            .background(drag?.marks(.row, row) == true ? Alpine.tint : Alpine.surface)
            .border(Alpine.rule, width: 0.5)
            .modifier(HeaderActions(axis: .row, index: row, count: rows, editable: editable,
                                    open: { openMenu(.row, row, numbers: width) }, move: move))
    }

    /* The + past the last row or column. */
    private func adder(_ axis: TableAxis, at: Int) -> some View {
        Button {
            insert(axis, at: at)
            // The + stays under the finger, with the new row or column beside it.
            guard let was = scroll.geometry else { return }
            let by = axis == .row ? CGSize(width: 0, height: rowHeight) : CGSize(width: cellWidth, height: 0)
            let most = CGPoint(x: was.contentSize.width + by.width - was.containerSize.width,
                               y: was.contentSize.height + by.height + was.contentInsets.bottom - was.containerSize.height)
            let to = CGPoint(x: max(0, min(was.contentOffset.x + by.width, most.x)), y: max(0, min(was.contentOffset.y + by.height, most.y)))
            Task { withAnimation { position.scrollTo(point: to) } }
        } label: {
            Image(systemName: "plus").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                .frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(axis == .row ? TableWords.insertRow : TableWords.insertColumn)
    }

    /* The menu of a row number or a column letter, at it. */
    private func openMenu(_ axis: TableAxis, _ index: Int, numbers: CGFloat) {
        let offset = scroll.offset
        let frame = axis == .row
            ? CGRect(x: -offset.x, y: Self.headerHeight + CGFloat(index) * rowHeight - offset.y, width: numbers, height: rowHeight)
            : CGRect(x: numbers + CGFloat(index) * cellWidth - offset.x, y: 0, width: cellWidth, height: Self.headerHeight)
        menu = HeaderMenuAt(opened: menu.opened + 1, frame: frame, axis: axis, index: index)
    }

    /* Its items, as it is put up. */
    private func headerItems() -> [[TableMenuItem]] {
        items(menu.axis, menu.index, of: menu.axis == .row ? Int(doc.rows()) : max(Int(doc.columns()), 1))
    }

    /* A row's or a column's five edits, in groups: insert, move, delete. */
    private func items(_ axis: TableAxis, _ index: Int, of count: Int, beside: Int? = nil) -> [[TableMenuItem]] {
        let row = axis == .row
        return [
            [
                TableMenuItem(words: row ? TableWords.rowAbove : TableWords.columnLeft, symbol: row ? "arrow.up.to.line" : "arrow.left.to.line") {
                    insert(axis, at: index, beside: beside)
                },
                TableMenuItem(words: row ? TableWords.rowBelow : TableWords.columnRight, symbol: row ? "arrow.down.to.line" : "arrow.right.to.line") {
                    insert(axis, at: index + 1, beside: beside)
                },
            ],
            [
                TableMenuItem(words: row ? TableWords.rowUp : TableWords.moveLeft, symbol: row ? "arrow.up" : "arrow.left", disabled: index == 0) {
                    move(axis, from: index, to: index - 1, beside: beside)
                },
                TableMenuItem(words: row ? TableWords.rowDown : TableWords.moveRight, symbol: row ? "arrow.down" : "arrow.right", disabled: index >= count - 1) {
                    move(axis, from: index, to: index + 1, beside: beside)
                },
            ],
            [
                TableMenuItem(words: row ? TableWords.deleteRow : TableWords.deleteColumn, symbol: "trash", destructive: true) {
                    chosen = nil
                    edit(row ? .removeRow(index) : .removeColumn(index))
                },
            ],
        ]
    }

    /* A cell's menu: its row's edits in one submenu and its column's in another. */
    @ViewBuilder private func cellMenu(_ at: TableCellAt, rows: Int, columns: Int) -> some View {
        Menu(TableWords.row, systemImage: "rectangle.split.1x2") { groups(items(.row, at.row, of: rows, beside: at.column)) }
        Menu(TableWords.column, systemImage: "rectangle.split.2x1") { groups(items(.column, at.column, of: columns, beside: at.row)) }
    }

    private func groups(_ groups: [[TableMenuItem]]) -> some View {
        ForEach(groups.indices, id: \.self) { group in
            Section { ForEach(groups[group]) { $0.button } }
        }
    }

    // MARK: Edits

    /* The cell of a row or column an edit made or moved is chosen: in the place beside it the person was in. */
    private func choose(_ axis: TableAxis, _ index: Int, beside: Int?) {
        chosen = axis == .row
            ? TableCellAt(row: index, column: beside ?? chosen?.column ?? 0)
            : TableCellAt(row: beside ?? chosen?.row ?? 0, column: index)
    }

    private func insert(_ axis: TableAxis, at: Int, beside: Int? = nil) {
        edit(axis == .row ? .insertRow(at: at) : .insertColumn(at: at))
        choose(axis, at, beside: beside)
    }

    private func move(_ axis: TableAxis, from: Int, to: Int) { move(axis, from: from, to: to, beside: nil) }
    private func move(_ axis: TableAxis, from: Int, to: Int, beside: Int?) {
        let fits = axis == .row
            ? doc.rowMoveFits(from: UInt32(from), to: UInt32(to), format: format)
            : doc.columnMoveFits(from: UInt32(from), to: UInt32(to), format: format)
        guard fits else { return refused() }
        edit(axis == .row ? .moveRow(from: from, to: to) : .moveColumn(from: from, to: to))
        choose(axis, to, beside: beside)
    }

    /* A tap: the cell is chosen and its value opens in the sheet. */
    private func open(_ at: TableCellAt) {
        chosen = at
        value = doc.value(row: UInt32(at.row), column: UInt32(at.column))
        // Only to read: the whole value, which its place in the grid cuts off.
        if editable || !value.isEmpty { editing = at }
    }

    // MARK: Dragging a row or a column

    /* The row number or column letter at a point of the grid as it is scrolled, or nil. */
    private func header(at point: CGPoint, rows: Int, columns: Int, numbers: CGFloat) -> (axis: TableAxis, index: Int)? {
        let x = point.x + scroll.offset.x, y = point.y + scroll.offset.y
        if point.y < Self.headerHeight {
            let column = Int(((x - numbers) / cellWidth).rounded(.down))
            return x >= numbers && column < columns ? (.column, column) : nil
        }
        let row = Int(((y - Self.headerHeight) / rowHeight).rounded(.down))
        return x < numbers && row < rows ? (.row, row) : nil
    }

    private func began(at point: CGPoint, rows: Int, columns: Int, numbers: CGFloat) {
        guard let on = header(at: point, rows: rows, columns: columns, numbers: numbers) else { return }
        drag = TableDrag(axis: on.axis, from: on.index, at: point)
        follow(rows: rows, columns: columns, numbers: numbers)
    }

    /* Where the drag would drop now: the line nearest the finger, in the part of the grid that shows. */
    private func follow(rows: Int, columns: Int, numbers: CGFloat) {
        guard var now = drag else { return }
        let size = scroll.geometry?.containerSize ?? .zero
        let along = now.axis == .row
            ? min(max(now.at.y, Self.headerHeight), size.height) + scroll.offset.y - Self.headerHeight
            : min(max(now.at.x, 0), size.width) + scroll.offset.x - numbers
        now.boundary = now.axis == .row
            ? TableEditing.boundary(at: along, size: rowHeight, count: rows)
            : TableEditing.boundary(at: along, size: cellWidth, count: columns)
        now.offset = scroll.offset
        if now != drag { drag = now }
    }

    /* Asks for the next scroll of a drag held near an edge; its line follows once that has landed. */
    private func scrollOn(numbers: CGFloat) {
        guard let now = drag, let geometry = scroll.geometry else { return }
        let size = geometry.containerSize
        var to = geometry.contentOffset
        if now.axis == .row {
            let most = geometry.contentSize.height + geometry.contentInsets.bottom - size.height
            to.y = min(max(to.y + TableEditing.edgeScroll(at: now.at.y, from: Self.headerHeight, to: size.height - geometry.contentInsets.bottom), 0), max(most, 0))
        } else {
            let most = geometry.contentSize.width - size.width
            to.x = min(max(to.x + TableEditing.edgeScroll(at: now.at.x, from: 0, to: size.width), 0), max(most, 0))
        }
        guard to != geometry.contentOffset else { return }
        position.scrollTo(point: to)
    }

    private func drop() {
        guard let now = drag else { return }
        drag = nil
        if let to = now.to { move(now.axis, from: now.from, to: to) }
    }

    /* Over the grid: the line where the dragged row or column would go, and the menu's anchor. */
    @ViewBuilder private func marks(rows: Int, columns: Int, numbers: CGFloat) -> some View {
        ZStack(alignment: .topLeading) {
            HeaderMenu(at: menu, items: headerItems).frame(width: menu.frame.width, height: menu.frame.height)
                .offset(x: menu.frame.minX, y: menu.frame.minY)
            if let drag, drag.to != nil {
                let width = numbers + CGFloat(columns) * cellWidth, height = Self.headerHeight + CGFloat(rows) * rowHeight
                if drag.axis == .row {
                    Alpine.primary.frame(width: width, height: 2)
                        .offset(x: -drag.offset.x, y: Self.headerHeight + CGFloat(drag.boundary) * rowHeight - drag.offset.y - 1)
                } else {
                    Alpine.primary.frame(width: 2, height: height - drag.offset.y)
                        .offset(x: numbers + CGFloat(drag.boundary) * cellWidth - drag.offset.x - 1)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .clipped()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

enum TableAxis { case row, column }

/* A row or column being dragged: where the finger is in the grid's frame, the line nearest it, how far the grid is scrolled. */
private struct TableDrag: Equatable {
    let axis: TableAxis
    let from: Int
    var at: CGPoint
    var boundary = 0
    var offset = CGPoint.zero

    var to: Int? { TableEditing.dropPlace(from: from, boundary: boundary) }
    func marks(_ axis: TableAxis, _ index: Int) -> Bool { self.axis == axis && from == index }
}

/* The grid's scroll as it is now: read when a finger or a menu asks, never drawn from, so a scroll redraws nothing. */
private final class TableScroll {
    var geometry: ScrollGeometry?
    var offset: CGPoint { geometry?.contentOffset ?? .zero }
}

/*
 * A touch held on a row number or a column letter, then moved. UIKit's long press, so a touch that moves first still scrolls
 * the grid, and one held anywhere else is the cell's own context menu.
 */
private struct TableReorder: UIGestureRecognizerRepresentable {
    let begins: (CGPoint) -> Bool
    let began: (CGPoint) -> Void
    let moved: (CGPoint) -> Void
    let ended: (CGPoint) -> Void
    let cancelled: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        let converter: CoordinateSpaceConverter
        var begins: (CGPoint) -> Bool = { _ in false }
        init(converter: CoordinateSpaceConverter) { self.converter = converter }

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool { begins(converter.localLocation) }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator(converter: converter) }

    func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
        let press = UILongPressGestureRecognizer()
        press.minimumPressDuration = 0.35
        press.delegate = context.coordinator
        return press
    }

    func updateUIGestureRecognizer(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        context.coordinator.begins = begins
    }

    func handleUIGestureRecognizerAction(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        switch recognizer.state {
        case .began: began(context.converter.localLocation)
        case .changed: moved(context.converter.localLocation)
        case .ended: ended(context.converter.localLocation)
        case .cancelled, .failed: cancelled()
        default: break
        }
    }
}

/* What a row number and a column letter answer: a tap opens the menu, and VoiceOver has the moves as actions. */
private struct HeaderActions: ViewModifier {
    let axis: TableAxis
    let index: Int
    let count: Int
    let editable: Bool
    let open: () -> Void
    let move: (TableAxis, Int, Int) -> Void

    func body(content: Self.Content) -> some View {
        if editable {
            content
                .contentShape(Rectangle())
                .onTapGesture(perform: open)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(axis == .row ? TableWords.rowNamed(index) : TableWords.columnNamed(index))
                .accessibilityAddTraits(.isButton)
                .accessibilityAction(.default, open)
                .accessibilityActions {
                    if index > 0 {
                        Button(axis == .row ? TableWords.rowUp : TableWords.moveLeft) { move(axis, index, index - 1) }
                    }
                    if index < count - 1 {
                        Button(axis == .row ? TableWords.rowDown : TableWords.moveRight) { move(axis, index, index + 1) }
                    }
                }
        } else {
            content.accessibilityHidden(true)
        }
    }
}

/* One item of a row's or a column's menu, for a context menu (SwiftUI) and the header's (UIKit). */
private struct TableMenuItem: Identifiable {
    let words: String
    let symbol: String
    var disabled = false
    var destructive = false
    let run: @MainActor () -> Void
    var id: String { words }

    @MainActor var button: some View {
        Button(words, systemImage: symbol, role: destructive ? .destructive : nil, action: run).disabled(disabled)
    }

    @MainActor var action: UIAction {
        UIAction(title: words, image: UIImage(systemName: symbol),
                 attributes: destructive ? .destructive : disabled ? .disabled : []) { _ in run() }
    }
}

/*
 * The menu last asked for: which time, at which row number or column letter of the grid as it is scrolled. Never its items:
 * they act on the grid, and kept in the grid's own state they would keep it, and the decrypted table, after the editor closed.
 */
private struct HeaderMenuAt {
    var opened = 0
    var frame = CGRect.zero
    var axis = TableAxis.row
    var index = 0
}

/*
 * The system's menu, opened by a tap on a row number or a column letter. SwiftUI's Menu opens as the finger lands, so one held
 * to be dragged would open it too: a button laid over the tapped one, never touched, is asked for its menu instead.
 */
private struct HeaderMenu: UIViewRepresentable {
    let at: HeaderMenuAt
    let items: () -> [[TableMenuItem]]

    final class Coordinator { var opened = 0 }
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .custom)
        button.showsMenuAsPrimaryAction = true
        button.isAccessibilityElement = false
        return button
    }

    func updateUIView(_ button: UIButton, context: Context) {
        guard at.opened != context.coordinator.opened else { return }
        context.coordinator.opened = at.opened
        button.menu = UIMenu(children: items().map { UIMenu(options: .displayInline, children: $0.map(\.action)) })
        // Once it is laid over the one tapped.
        DispatchQueue.main.async { button.performPrimaryAction() }
    }

    static func dismantleUIView(_ button: UIButton, coordinator: Coordinator) { button.menu = nil }
}

/* A table edit, which the editor makes against the table as its text is now. */
enum TableEditAction {
    case set(row: Int, column: Int, value: String)
    case insertRow(at: Int)
    case removeRow(Int)
    case moveRow(from: Int, to: Int)
    case insertColumn(at: Int)
    case removeColumn(Int)
    case moveColumn(from: Int, to: Int)

    /* The change it makes to `doc`'s text (and to `doc`), or nil when it changes nothing. */
    func change(in doc: TableDocument) -> TableChange? {
        switch self {
        case .set(let row, let column, let value):
            doc.set(row: UInt32(max(row, 0)), column: UInt32(max(column, 0)), value: value)
        case .insertRow(let at): doc.insertRow(at: UInt32(max(at, 0)))
        case .removeRow(let row): row < 0 ? nil : doc.removeRow(row: UInt32(row))
        case .moveRow(let from, let to): from < 0 || to < 0 ? nil : doc.moveRow(from: UInt32(from), to: UInt32(to))
        case .insertColumn(let at): doc.insertColumn(at: UInt32(max(at, 0)))
        case .removeColumn(let column): column < 0 ? nil : doc.removeColumn(column: UInt32(column))
        case .moveColumn(let from, let to): from < 0 || to < 0 ? nil : doc.moveColumn(from: UInt32(from), to: UInt32(to))
        }
    }
}

struct TableCellAt: Identifiable, Equatable {
    let row: Int
    let column: Int
    var id: String { "\(row)/\(column)" }
}

/* One row: its number and its cells, read from the table when it comes on screen (and again at each change). */
private struct TableRowView<Menu: View, Number: View>: View {
    let doc: TableDocument
    let row: Int
    let columns: Int
    let numbers: CGFloat
    let revision: Int
    let chosen: TableCellAt?
    let dragged: TableDrag?
    let cellWidth: CGFloat
    let height: CGFloat
    let open: (TableCellAt) -> Void
    let menu: (TableCellAt) -> Menu
    let number: () -> Number

    var body: some View {
        let cells = doc.row(row: UInt32(row))
        HStack(spacing: 0) {
            number()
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
        let isDragged = dragged?.marks(.row, at.row) == true || dragged?.marks(.column, at.column) == true
        return HStack(spacing: Alpine.Space.s1) {
            if cell?.formula == true {
                Image(systemName: "exclamationmark.triangle").font(.caption).foregroundStyle(Alpine.warning)
            }
            Text(shown).font(Theme.Text.callout).foregroundStyle(Alpine.ink).lineLimit(1)
        }
        .frame(width: cellWidth - Alpine.Space.s2 * 2, height: height, alignment: .leading)
        .padding(.horizontal, Alpine.Space.s2)
        // A cell past the row's end is drawn, never written.
        .background(isDragged ? Alpine.tint : cell == nil ? Alpine.rule.opacity(0.35) : isChosen ? Alpine.tint : Alpine.surface)
        .border(isChosen ? Alpine.primary : Alpine.rule, width: isChosen ? 1.5 : 0.5)
        .contentShape(Rectangle())
        .onTapGesture { open(at) }
        .contextMenu { menu(at).menuItems() }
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
                CellTextView(text: $value, editable: editable)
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
                ToolbarItem(placement: .cancellationAction) { Button(editable ? EditorWords.cancel : EditorWords.close) { done(false) } }
                if editable { ToolbarItem(placement: .confirmationAction) { Button(TableWords.done) { done(true) } } }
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
    let editable: Bool

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    func makeUIView(context: Context) -> EditorTextView {
        let view = EditorTextView.protected()
        view.backgroundColor = .clear
        view.text = text
        view.delegate = context.coordinator
        view.accessibilityLabel = TableWords.value
        view.isEditable = editable
        view.focusOnWindow = editable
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
    static let insertRow = "Insert row"
    static let insertColumn = "Insert column"
    static let rowAbove = "Insert row above"
    static let rowBelow = "Insert row below"
    static let rowUp = "Move row up"
    static let rowDown = "Move row down"
    static let deleteRow = "Delete row"
    static let columnLeft = "Insert column left"
    static let columnRight = "Insert column right"
    static let moveLeft = "Move column left"
    static let moveRight = "Move column right"
    static let deleteColumn = "Delete column"
    static func rowNamed(_ row: Int) -> String { "Row \(row + 1)" }
    static func columnNamed(_ column: Int) -> String { "Column \(TableEditing.columnName(column))" }
    static let grid = "Table"
    static let empty = "This table has no rows."
    static let value = "Cell value"
    static let done = "Done"
}
