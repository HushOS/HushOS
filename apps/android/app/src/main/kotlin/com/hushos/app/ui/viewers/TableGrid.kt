package com.hushos.app.ui.viewers

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.FirstPage
import androidx.compose.material.icons.outlined.LastPage
import androidx.compose.material.icons.outlined.TableRows
import androidx.compose.material.icons.outlined.VerticalAlignBottom
import androidx.compose.material.icons.outlined.VerticalAlignTop
import androidx.compose.material.icons.outlined.ViewColumn
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hushos.app.data.editor.TableEditing
import com.hushos.app.data.editor.TextEditing
import com.hushos.app.ui.Alpine
import com.hushos.core.TableChange
import com.hushos.core.TableDocument
import com.hushos.core.TextFormat
import com.hushos.tokens.AlpineSpace
import kotlin.math.floor
import kotlinx.coroutines.launch

/*
 * The Table tab (docs/editing-design.md section 1, "Tables: CSV and TSV"; the web's table-grid.tsx, iOS's TableGridView): the
 * editor's text read as a grid by the core (TableDocument). The text stays the editor's buffer, under the grid: every edit
 * here is one change made to the buffer (TextEdit.tableEdit), so saving, the stale choices and drafts are the text editor's.
 * Rows are composed only as they scroll on screen (a lazy column, scrolled sideways as one); the row numbers and column
 * letters are the spreadsheet's. A tap edits a cell in a dialog (a value may hold line breaks). A tap on a row number or a
 * column letter opens its menu, and one held and dragged moves its row or column to where the line shows; a cell held has both,
 * inside Row and Column. The + after the last row and after the last column adds one there. Cells past a short row's end are drawn,
 * never written.
 */
private val CELL_WIDTH = 132.dp
private val ROW_HEIGHT = 44.dp
/* The letters' row, the row numbers' least width and the +: 48 dp to tap. */
private val HEADER = 48.dp

private data class CellAt(val row: Int, val column: Int)

private enum class Axis { ROW, COLUMN }

/* A row number or a column letter, and its place. */
private data class Header(val axis: Axis, val index: Int)

/* A row or column being dragged, the finger in the grid's frame, and the line nearest it. */
private data class TableDrag(val header: Header, val at: Offset, val boundary: Int) {
    val to: Int? get() = TableEditing.dropPlace(header.index, boundary)
}

/* A cell being typed into and what was typed, held by the editor's session (TextEdit.cellEdit) so a rotation keeps it. */
data class CellEdit(val row: Int, val column: Int, val value: String)

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TableGrid(doc: TableDocument, revision: Int, editable: Boolean, format: TextFormat, cellEdit: CellEdit?, onCellEdit: (CellEdit?) -> Unit,
              onEdit: ((TableDocument) -> TableChange?) -> Unit, onRefused: () -> Unit) {
    val alpine = Alpine.colors
    val rows = doc.rows().toInt()
    val columns = maxOf(doc.columns().toInt(), 1)
    var chosen by remember(doc) { mutableStateOf<CellAt?>(null) }
    var menuAt by remember { mutableStateOf<CellAt?>(null) }
    var headerMenu by remember { mutableStateOf<Header?>(null) }
    // Only to read: the cell whose whole value is shown, which its place in the grid cuts off.
    var reading by remember(doc) { mutableStateOf<CellAt?>(null) }

    /* The cell of a row or column an edit made or moved is chosen: in the place beside it the person was in. */
    fun choose(axis: Axis, index: Int, beside: Int?) {
        chosen = if (axis == Axis.ROW) CellAt(index, beside ?: chosen?.column ?: 0) else CellAt(beside ?: chosen?.row ?: 0, index)
    }
    fun insert(axis: Axis, at: Int, beside: Int? = null) {
        onEdit { if (axis == Axis.ROW) it.insertRow(at.toUInt()) else it.insertColumn(at.toUInt()) }
        choose(axis, at, beside)
    }
    fun move(axis: Axis, from: Int, to: Int, beside: Int? = null) {
        val fits = if (axis == Axis.ROW) doc.rowMoveFits(from.toUInt(), to.toUInt(), format) else doc.columnMoveFits(from.toUInt(), to.toUInt(), format)
        if (!fits) return onRefused()
        onEdit { if (axis == Axis.ROW) it.moveRow(from.toUInt(), to.toUInt()) else it.moveColumn(from.toUInt(), to.toUInt()) }
        choose(axis, to, beside)
    }
    /* A row's or a column's five edits, as menu items: the header's menu and, for both, a cell's. */
    val editItems = @Composable { axis: Axis, index: Int, beside: Int?, done: () -> Unit ->
        val row = axis == Axis.ROW
        val count = if (row) rows else columns
        EditItem(if (row) TableWords.ROW_ABOVE else TableWords.COLUMN_LEFT,
            if (row) Icons.Outlined.VerticalAlignTop else Icons.Outlined.FirstPage) { done(); insert(axis, index, beside) }
        EditItem(if (row) TableWords.ROW_BELOW else TableWords.COLUMN_RIGHT,
            if (row) Icons.Outlined.VerticalAlignBottom else Icons.Outlined.LastPage) { done(); insert(axis, index + 1, beside) }
        HorizontalDivider()
        EditItem(if (row) TableWords.ROW_UP else TableWords.MOVE_LEFT,
            if (row) Icons.Outlined.ArrowUpward else Icons.AutoMirrored.Outlined.ArrowBack, enabled = index > 0) { done(); move(axis, index, index - 1, beside) }
        EditItem(if (row) TableWords.ROW_DOWN else TableWords.MOVE_RIGHT,
            if (row) Icons.Outlined.ArrowDownward else Icons.AutoMirrored.Outlined.ArrowForward, enabled = index < count - 1) { done(); move(axis, index, index + 1, beside) }
        HorizontalDivider()
        EditItem(if (row) TableWords.DELETE_ROW else TableWords.DELETE_COLUMN, Icons.Outlined.Delete, danger = true) {
            done()
            chosen = null
            onEdit { if (row) it.removeRow(index.toUInt()) else it.removeColumn(index.toUInt()) }
        }
    }
    /* What a row number and a column letter answer: a tap opens the menu, and TalkBack has the moves as actions. */
    fun Modifier.header(header: Header): Modifier {
        if (!editable) return clearAndSetSemantics {}
        val (axis, index) = header
        val row = axis == Axis.ROW
        return clickable(role = Role.Button) { headerMenu = header }.semantics {
            contentDescription = if (row) TableWords.rowNamed(index) else TableWords.columnNamed(index)
            customActions = listOfNotNull(
                CustomAccessibilityAction(if (row) TableWords.ROW_UP else TableWords.MOVE_LEFT) { move(axis, index, index - 1); true }.takeIf { index > 0 },
                CustomAccessibilityAction(if (row) TableWords.ROW_DOWN else TableWords.MOVE_RIGHT) { move(axis, index, index + 1); true }
                    .takeIf { index < (if (row) rows else columns) - 1 },
            )
        }
    }

    if (rows == 0) {
        Column(Modifier.fillMaxSize().padding(top = AlpineSpace.S12), horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
            Text(TableWords.EMPTY, style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted)
            if (editable) OutlinedButton(onClick = { insert(Axis.ROW, 0) }) { Text(TableWords.INSERT_ROW) }
        }
    } else CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
        // Columns run A, B, C from the left whatever way the phone's language reads, as a spreadsheet's file is written.
        val horizontal = rememberScrollState()
        val list = rememberLazyListState()
        val haptics = LocalHapticFeedback.current
        val scope = rememberCoroutineScope()
        // Every size in whole pixels, as each cell is laid out: where a row or column starts is its place times its size.
        val density = LocalDensity.current
        // With larger text the columns and the row numbers widen, and rows grow by a line's height.
        val scale = with(density) { (14.sp.toDp() / 14.dp).coerceIn(1f, 2f) }
        val cellWidth = CELL_WIDTH * scale
        val rowHeight = ROW_HEIGHT + 20.dp * (scale - 1f)
        val numbers = maxOf(48f, rows.toString().length * 9 * scale + 20).dp
        val px = with(density) { Sizes(HEADER.roundToPx(), numbers.roundToPx(), rowHeight.roundToPx(), cellWidth.roundToPx()) }
        var viewport by remember { mutableStateOf(IntSize.Zero) }
        var drag by remember(doc, editable) { mutableStateOf<TableDrag?>(null) }
        /* How far down the grid is scrolled: the letters are the list's first item, a row's height each after it. */
        fun scrolled(): Int = if (list.firstVisibleItemIndex == 0) list.firstVisibleItemScrollOffset
            else px.header + (list.firstVisibleItemIndex - 1) * px.row + list.firstVisibleItemScrollOffset
        /* The row number or column letter at a point of the grid as it is scrolled, or null. */
        fun headerAt(at: Offset): Header? {
            if (at.y < px.header) {
                val column = floor((at.x + horizontal.value - px.numbers) / px.cell).toInt()
                return Header(Axis.COLUMN, column).takeIf { column in 0 until columns }
            }
            val row = floor((at.y + scrolled() - px.header) / px.row).toInt()
            return Header(Axis.ROW, row).takeIf { at.x + horizontal.value < px.numbers && row in 0 until rows }
        }
        /* The drag with the finger at `at`: the line nearest it, in the part of the grid that shows. */
        fun dragged(header: Header, at: Offset) = TableDrag(header, at, if (header.axis == Axis.ROW)
            TableEditing.boundary(at.y.coerceIn(px.header.toFloat(), maxOf(px.header, viewport.height).toFloat()) + scrolled() - px.header, px.row, rows)
            else TableEditing.boundary(at.x.coerceIn(0f, viewport.width.toFloat()) + horizontal.value - px.numbers, px.cell, columns))
        val drop by rememberUpdatedState { now: TableDrag -> now.to?.let { move(now.header.axis, now.header.index, it) } }
        // Held near an edge, a drag scrolls the grid toward it.
        LaunchedEffect(drag != null) {
            val edge = with(density) { 56.dp.toPx() }
            val fastest = with(density) { 12.dp.toPx() }
            while (drag != null) {
                withFrameNanos {}
                val now = drag ?: break
                val down = now.header.axis == Axis.ROW
                val by = if (down) TableEditing.edgeScroll(now.at.y, px.header.toFloat(), viewport.height.toFloat(), edge, fastest)
                    else TableEditing.edgeScroll(now.at.x, 0f, viewport.width.toFloat(), edge, fastest)
                if (by != 0f && (if (down) list.scrollBy(by) else horizontal.scrollBy(by)) != 0f) drag = drag?.let { dragged(it.header, it.at) }
            }
        }
        Box(Modifier.fillMaxSize().background(alpine.ground).clipToBounds().onSizeChanged { viewport = it }
            // A row number or a column letter held, then dragged: a finger that moves first scrolls the grid. Over the whole
            // grid, so the drag goes on when the row it began on has scrolled away.
            .pointerInput(doc, editable, rows, columns, px) {
                if (editable) awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    val header = headerAt(down.position) ?: return@awaitEachGesture
                    val released = withTimeoutOrNull(viewConfiguration.longPressTimeoutMillis) {
                        do {
                            val touch = awaitPointerEvent(PointerEventPass.Final).changes.singleOrNull { it.id == down.id }
                        } while (touch != null && touch.pressed && (touch.position - down.position).getDistance() <= viewConfiguration.touchSlop)
                    }
                    if (released != null) return@awaitEachGesture
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    drag = dragged(header, down.position)
                    try {
                        // Taken before the grid's scrolling and the header's tap see it. Dropped only by the finger lifting: a
                        // touch the system takes over ends as one let go already consumed, and drops nothing.
                        while (true) {
                            val touch = awaitPointerEvent(PointerEventPass.Initial).changes.firstOrNull { it.id == down.id } ?: break
                            if (touch.isConsumed) break
                            touch.consume()
                            if (!touch.pressed) {
                                drag?.let { drop(dragged(it.header, touch.position)) }
                                break
                            }
                            drag = drag?.let { dragged(it.header, touch.position) } ?: break
                        }
                    } finally {
                        drag = null
                    }
                }
            }) {
            val marked = drag?.header
            Box(Modifier.fillMaxSize().horizontalScroll(horizontal)) {
                val width = px.numbers + px.cell * columns + if (editable) px.header else 0
                LazyColumn(Modifier.width(with(density) { width.toDp() }).fillMaxSize(), state = list) {
                    stickyHeader {
                        Row(Modifier.background(alpine.surface)) {
                            Box(Modifier.size(numbers, HEADER))
                            for (column in 0 until columns) {
                                val header = Header(Axis.COLUMN, column)
                                Box(Modifier.size(cellWidth, HEADER).background(if (marked == header) alpine.tint else alpine.surface)
                                    .border(0.5.dp, alpine.rule).header(header).padding(start = AlpineSpace.S2), contentAlignment = Alignment.CenterStart) {
                                    Text(TableEditing.columnName(column), style = MaterialTheme.typography.labelMedium,
                                        color = if (chosen?.column == column) alpine.ink else alpine.inkMuted, modifier = Modifier.clearAndSetSemantics {})
                                    DropdownMenu(expanded = headerMenu == header, onDismissRequest = { headerMenu = null }) {
                                        editItems(Axis.COLUMN, column, null) { headerMenu = null }
                                    }
                                }
                            }
                            if (editable) Adder(TableWords.INSERT_COLUMN, Modifier.size(HEADER)) {
                                insert(Axis.COLUMN, columns)
                                // The + stays under the finger, with the new column beside it.
                                scope.launch { withFrameNanos {}; horizontal.scrollBy(px.cell.toFloat()) }
                            }
                        }
                    }
                    items(rows, key = { it }) { row ->
                        // Read when the row comes on screen, and again at each change.
                        val cells = remember(revision, row) { doc.row(row.toUInt()) }
                        val header = Header(Axis.ROW, row)
                        Row {
                            Box(Modifier.size(numbers, rowHeight).background(if (marked == header) alpine.tint else alpine.surface)
                                .border(0.5.dp, alpine.rule).header(header).padding(end = AlpineSpace.S2), contentAlignment = Alignment.CenterEnd) {
                                Text("${row + 1}", style = MaterialTheme.typography.bodySmall,
                                    color = if (chosen?.row == row) alpine.ink else alpine.inkMuted, modifier = Modifier.clearAndSetSemantics {})
                                DropdownMenu(expanded = headerMenu == header, onDismissRequest = { headerMenu = null }) {
                                    editItems(Axis.ROW, row, null) { headerMenu = null }
                                }
                            }
                            for (column in 0 until columns) {
                                val at = CellAt(row, column)
                                val cell = cells.getOrNull(column)
                                val isChosen = chosen == at
                                val isDragged = marked != null && (marked == header || marked == Header(Axis.COLUMN, column))
                                Box(Modifier.size(cellWidth, rowHeight)
                                    // A cell past the row's end is drawn, never written.
                                    .background(if (isDragged) alpine.tint else if (cell == null) alpine.rule.copy(alpha = 0.35f) else if (isChosen) alpine.tint else alpine.surface)
                                    .border(if (isChosen) 1.5.dp else 0.5.dp, if (isChosen) alpine.primary else alpine.rule)
                                    .combinedClickable(
                                        onClick = {
                                            chosen = at
                                            if (editable) onCellEdit(CellEdit(row, column, cell?.value.orEmpty())) else if (!cell?.value.isNullOrEmpty()) reading = at
                                        },
                                        onLongClick = { chosen = at; if (editable) menuAt = at },
                                    )
                                    .clearAndSetSemantics {
                                        contentDescription = "${TableEditing.columnName(column)}${row + 1}, ${cell?.value.orEmpty()}"
                                        role = Role.Button
                                        if (cell?.formula == true) stateDescription = TableEditing.FORMULA
                                    }
                                    .padding(horizontal = AlpineSpace.S2), contentAlignment = Alignment.CenterStart) {
                                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                        if (cell?.formula == true) Icon(Icons.Outlined.Warning, null, tint = alpine.warning, modifier = Modifier.size(14.dp))
                                        Text(cell?.value?.replace("\n", " ↵ ").orEmpty(), style = MaterialTheme.typography.bodyMedium, color = alpine.ink,
                                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    DropdownMenu(expanded = menuAt == at, onDismissRequest = { menuAt = null }) {
                                        CellMenu { axis ->
                                            editItems(axis, if (axis == Axis.ROW) row else column, if (axis == Axis.ROW) column else row) { menuAt = null }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (editable) item { Adder(TableWords.INSERT_ROW, Modifier.size(numbers, HEADER)) {
                        insert(Axis.ROW, rows)
                        scope.launch { withFrameNanos {}; list.scrollBy(px.row.toFloat()) }
                    } }
                }
            }
            // Where the dragged row or column would go.
            drag?.takeIf { it.to != null }?.let { now ->
                val line = with(density) { 2.dp.toPx() }
                Canvas(Modifier.fillMaxSize()) {
                    val right = (px.numbers + px.cell * columns - horizontal.value).toFloat().coerceAtMost(size.width)
                    val bottom = (px.header + px.row * rows - scrolled()).toFloat().coerceAtMost(size.height)
                    if (now.header.axis == Axis.ROW) {
                        val y = (px.header + now.boundary * px.row - scrolled()).toFloat()
                        drawRect(alpine.primary, Offset(0f, y - line / 2), Size(right, line))
                    } else {
                        val x = (px.numbers + now.boundary * px.cell - horizontal.value).toFloat()
                        drawRect(alpine.primary, Offset(x - line / 2, 0f), Size(line, bottom))
                    }
                }
            }
        }
    }
    reading?.let { at ->
        AlertDialog(
            onDismissRequest = { reading = null },
            title = { Text("${TableEditing.columnName(at.column)}${at.row + 1}") },
            text = { SelectionContainer(Modifier.verticalScroll(rememberScrollState())) { Text(doc.row(at.row.toUInt()).getOrNull(at.column)?.value.orEmpty()) } },
            confirmButton = { TextButton(onClick = { reading = null }) { Text(EditorWords.CLOSE) } },
        )
    }
    cellEdit?.let { at ->
        val whole = TextEditing.writable(at.value)
        AlertDialog(
            onDismissRequest = { onCellEdit(null) },
            title = { Text("${TableEditing.columnName(at.column)}${at.row + 1}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                    // As the Text tab's field: no suggestions, and nothing typed learned by the keyboard.
                    EditorInput {
                        OutlinedTextField(value = at.value, onValueChange = { onCellEdit(at.copy(value = TextEditing.lineFeeds(it).toString())) },
                            label = { Text(TableWords.VALUE) }, minLines = 3,
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                            modifier = Modifier.fillMaxWidth().heightIn(max = 240.dp))
                    }
                    // Half a character is never written (nor asked of the core): Done waits until it is fixed.
                    if (!whole) Text(EditorWords.HALF_CHARACTER, style = MaterialTheme.typography.bodySmall, color = alpine.danger)
                    else if (TableEditing.formula(at.value)) Text(TableEditing.FORMULA, style = MaterialTheme.typography.bodySmall, color = alpine.warning)
                }
            },
            confirmButton = {
                TextButton(enabled = whole, onClick = {
                    val keep = at.value
                    onCellEdit(null)
                    onEdit { it.set(at.row.toUInt(), at.column.toUInt(), keep) }
                }) { Text(TableWords.DONE) }
            },
            dismissButton = { TextButton(onClick = { onCellEdit(null) }) { Text(EditorWords.CANCEL) } },
        )
    }
}

/*
 * A field typed into as the editor's Text tab is (TextEditor.kt's EditText): no suggestions (TYPE_TEXT_FLAG_NO_SUGGESTIONS)
 * and no keyboard learning (IME_FLAG_NO_PERSONALIZED_LEARNING), so a cell's decrypted value never reaches the keyboard's
 * dictionary or history. Compose has no option for either, so the editor's attributes are amended on the way out.
 */
@OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)
@Composable
internal fun EditorInput(content: @Composable () -> Unit) {
    androidx.compose.ui.platform.InterceptPlatformTextInput(
        interceptor = { request, next ->
            next.startInputMethod(object : androidx.compose.ui.platform.PlatformTextInputMethodRequest by request {
                override fun createInputConnection(outAttributes: android.view.inputmethod.EditorInfo): android.view.inputmethod.InputConnection {
                    val connection = request.createInputConnection(outAttributes)
                    outAttributes.imeOptions = outAttributes.imeOptions or android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
                    outAttributes.inputType = outAttributes.inputType or android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
                    return connection
                }
            })
        },
        content = content,
    )
}

/* The grid's parts in whole pixels. */
private data class Sizes(val header: Int, val numbers: Int, val row: Int, val cell: Int)

/* One edit of a row or a column in a menu. */
@Composable
private fun EditItem(words: String, icon: ImageVector, enabled: Boolean = true, danger: Boolean = false, opens: Boolean = false, run: () -> Unit) {
    val colour = Alpine.colors.danger
    DropdownMenuItem(text = { Text(words) }, enabled = enabled, onClick = run, leadingIcon = { Icon(icon, null) },
        trailingIcon = if (opens) ({ Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null) }) else null,
        colors = if (danger) MenuDefaults.itemColors(textColor = colour, leadingIconColor = colour) else MenuDefaults.itemColors())
}

/*
 * A cell's menu: Row and Column, and then the edits of the one chosen in their place, as Android's own submenus open.
 */
@Composable
private fun CellMenu(edits: @Composable (Axis) -> Unit) {
    var inside by remember { mutableStateOf<Axis?>(null) }
    when (val axis = inside) {
        null -> {
            EditItem(TableWords.ROW, Icons.Outlined.TableRows, opens = true) { inside = Axis.ROW }
            EditItem(TableWords.COLUMN, Icons.Outlined.ViewColumn, opens = true) { inside = Axis.COLUMN }
        }
        else -> edits(axis)
    }
}

/* The + past the last row or column. */
@Composable
private fun Adder(words: String, modifier: Modifier, run: () -> Unit) {
    Box(modifier.clickable(role = Role.Button, onClick = run), contentAlignment = Alignment.Center) {
        Icon(Icons.Outlined.Add, words, tint = Alpine.colors.inkMuted, modifier = Modifier.size(20.dp))
    }
}

/* The Table tab's words, the web's (table-grid.tsx tableWords). */
object TableWords {
    const val TABLE = "Table"
    const val TEXT = "Text"
    const val ROW = "Row"
    const val COLUMN = "Column"
    const val INSERT_ROW = "Insert row"
    const val INSERT_COLUMN = "Insert column"
    const val ROW_ABOVE = "Insert row above"
    const val ROW_BELOW = "Insert row below"
    const val ROW_UP = "Move row up"
    const val ROW_DOWN = "Move row down"
    const val DELETE_ROW = "Delete row"
    const val COLUMN_LEFT = "Insert column left"
    const val COLUMN_RIGHT = "Insert column right"
    const val MOVE_LEFT = "Move column left"
    const val MOVE_RIGHT = "Move column right"
    const val DELETE_COLUMN = "Delete column"
    fun rowNamed(row: Int) = "Row ${row + 1}"
    fun columnNamed(column: Int) = "Column ${TableEditing.columnName(column)}"
    const val EMPTY = "This table has no rows."
    const val VALUE = "Cell value"
    const val DONE = "Done"
}
