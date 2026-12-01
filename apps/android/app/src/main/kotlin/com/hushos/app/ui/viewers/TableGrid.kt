package com.hushos.app.ui.viewers

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hushos.app.data.editor.TableEditing
import com.hushos.app.data.editor.TextEditing
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardCapitalization
import com.hushos.app.ui.Alpine
import com.hushos.core.TableChange
import com.hushos.core.TableDocument
import com.hushos.tokens.AlpineSpace

/*
 * The Table tab (docs/editing-design.md section 1, "Tables: CSV and TSV"; the web's table-grid.tsx, iOS's TableGridView): the
 * editor's text read as a grid by the core (TableDocument). The text stays the editor's buffer, under the grid: every edit
 * here is one change made to the buffer (TextEdit.tableEdit), so saving, the stale choices and drafts are the text editor's.
 * Rows are composed only as they scroll on screen (a lazy column, scrolled sideways as one); the row numbers and column
 * letters are the spreadsheet's. A tap edits a cell in a dialog (a value may hold line breaks); a long press offers the
 * row's and the column's edits, as the Row and Column menus above the grid do for the cell chosen last. Cells past a short
 * row's end are drawn, never written.
 */
private val CELL_WIDTH = 132.dp
private val ROW_HEIGHT = 44.dp

private data class CellAt(val row: Int, val column: Int)

/* A cell being typed into and what was typed, held by the editor's session (TextEdit.cellEdit) so a rotation keeps it. */
data class CellEdit(val row: Int, val column: Int, val value: String)

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TableGrid(doc: TableDocument, revision: Int, editable: Boolean, cellEdit: CellEdit?, onCellEdit: (CellEdit?) -> Unit,
              onEdit: ((TableDocument) -> TableChange?) -> Unit) {
    val alpine = Alpine.colors
    val rows = doc.rows().toInt()
    val columns = maxOf(doc.columns().toInt(), 1)
    var chosen by remember(doc) { mutableStateOf<CellAt?>(null) }
    var menuAt by remember { mutableStateOf<CellAt?>(null) }
    val numbers = maxOf(40, rows.toString().length * 9 + 20).dp
    val horizontal = rememberScrollState()
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().background(alpine.surface).padding(horizontal = AlpineSpace.S2),
            verticalAlignment = Alignment.CenterVertically) {
            val last = maxOf(doc.columns().toInt() - 1, 0)
            BarMenu(TableWords.ROW, editable, listOf(
                TableWords.ROW_ABOVE to { onEdit { it.insertRow((chosen?.row ?: 0).toUInt()) } },
                TableWords.ROW_BELOW to { onEdit { it.insertRow(((chosen?.row ?: (rows - 1)) + 1).toUInt()) } },
                TableWords.DELETE_ROW to { if (rows > 0) onEdit { it.removeRow((chosen?.row ?: (rows - 1)).toUInt()) } },
            ))
            BarMenu(TableWords.COLUMN, editable && rows > 0, listOf(
                TableWords.COLUMN_LEFT to { onEdit { it.insertColumn((chosen?.column ?: 0).toUInt()) } },
                TableWords.COLUMN_RIGHT to { onEdit { it.insertColumn(((chosen?.column ?: last) + 1).toUInt()) } },
                TableWords.DELETE_COLUMN to { onEdit { it.removeColumn((chosen?.column ?: last).toUInt()) } },
            ))
            chosen?.let { Text("${TableEditing.columnName(it.column)}${it.row + 1}", style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted) }
        }
        if (rows == 0) {
            Text(TableWords.EMPTY, style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted,
                textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(top = 48.dp))
            return@Column
        }
        Box(Modifier.fillMaxSize().background(alpine.ground).horizontalScroll(horizontal)) {
            LazyColumn(Modifier.width(numbers + CELL_WIDTH * columns).fillMaxSize()) {
                stickyHeader {
                    Row(Modifier.background(alpine.surface).clearAndSetSemantics {}) {
                        Box(Modifier.size(numbers, 32.dp))
                        for (column in 0 until columns) Text(TableEditing.columnName(column), style = MaterialTheme.typography.labelMedium,
                            color = alpine.inkMuted, modifier = Modifier.size(CELL_WIDTH, 32.dp).border(0.5.dp, alpine.rule).padding(start = AlpineSpace.S2, top = 8.dp))
                    }
                }
                items(rows, key = { it }) { row ->
                    // Read when the row comes on screen, and again at each change.
                    val cells = remember(revision, row) { doc.row(row.toUInt()) }
                    Row {
                        Text("${row + 1}", style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted, textAlign = TextAlign.End,
                            modifier = Modifier.size(numbers, ROW_HEIGHT).background(alpine.surface).border(0.5.dp, alpine.rule)
                                .padding(end = AlpineSpace.S2, top = 12.dp).clearAndSetSemantics {})
                        for (column in 0 until columns) {
                            val at = CellAt(row, column)
                            val cell = cells.getOrNull(column)
                            val isChosen = chosen == at
                            Box(Modifier.size(CELL_WIDTH, ROW_HEIGHT)
                                // A cell past the row's end is drawn, never written.
                                .background(if (cell == null) alpine.rule.copy(alpha = 0.35f) else if (isChosen) alpine.tint else alpine.surface)
                                .border(if (isChosen) 1.5.dp else 0.5.dp, if (isChosen) alpine.primary else alpine.rule)
                                .combinedClickable(
                                    onClick = {
                                        chosen = at
                                        if (editable) onCellEdit(CellEdit(row, column, cell?.value.orEmpty()))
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
                                    val item = @Composable { words: String, change: (TableDocument) -> TableChange? ->
                                        DropdownMenuItem(text = { Text(words) }, onClick = { menuAt = null; onEdit(change) })
                                    }
                                    item(TableWords.ROW_ABOVE) { it.insertRow(row.toUInt()) }
                                    item(TableWords.ROW_BELOW) { it.insertRow((row + 1).toUInt()) }
                                    item(TableWords.COLUMN_LEFT) { it.insertColumn(column.toUInt()) }
                                    item(TableWords.COLUMN_RIGHT) { it.insertColumn((column + 1).toUInt()) }
                                    item(TableWords.DELETE_ROW) { chosen = null; it.removeRow(row.toUInt()) }
                                    item(TableWords.DELETE_COLUMN) { chosen = null; it.removeColumn(column.toUInt()) }
                                }
                            }
                        }
                    }
                }
            }
        }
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

/* A menu in the bar (Row, Column): its edits act on the cell chosen last. */
@Composable
private fun BarMenu(label: String, enabled: Boolean, items: List<Pair<String, () -> Unit>>) {
    var open by remember { mutableStateOf(false) }
    Box {
        TextButton(onClick = { open = true }, enabled = enabled) {
            Text(label, fontWeight = FontWeight.SemiBold)
            Icon(Icons.Outlined.KeyboardArrowDown, null, modifier = Modifier.size(18.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            items.forEach { (words, run) ->
                DropdownMenuItem(text = { Text(words) }, onClick = { open = false; run() },
                    leadingIcon = if (words.startsWith("Delete")) ({ Icon(Icons.Outlined.Delete, null) }) else null)
            }
        }
    }
}

/* The Table tab's words, the web's (table-grid.tsx tableWords). */
object TableWords {
    const val TABLE = "Table"
    const val TEXT = "Text"
    const val ROW = "Row"
    const val COLUMN = "Column"
    const val ROW_ABOVE = "Insert row above"
    const val ROW_BELOW = "Insert row below"
    const val DELETE_ROW = "Delete row"
    const val COLUMN_LEFT = "Insert column left"
    const val COLUMN_RIGHT = "Insert column right"
    const val DELETE_COLUMN = "Delete column"
    const val EMPTY = "This table has no rows."
    const val VALUE = "Cell value"
    const val DONE = "Done"
}
