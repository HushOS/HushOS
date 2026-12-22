package com.hushos.app.data.editor

import com.hushos.core.TableChange
import com.hushos.core.TableDialect
import com.hushos.core.TableOpened
import com.hushos.core.tableEncode
import com.hushos.core.tableFits
import com.hushos.core.tableFormula
import com.hushos.core.tableOpen
import kotlin.math.roundToInt

/*
 * Tables on the phone (docs/editing-design.md section 1, "Tables: CSV and TSV"; the web's lib/editor/table-edit.ts, iOS's
 * TableEditing.swift): a CSV or TSV opens with Table beside Text, both over the same text. The core reads the dialect once
 * when the file opens (the delimiter, the quote, each line break) and holds the table (TableDocument, table_edit.rs, held to
 * the web by fixtures/table-edit-cases.json). Every table edit is one change to the editor's buffer, so saving, the stale
 * choices and drafts stay the text editor's; a save writes the text in the dialect's line breaks (Excel's CRLF rows with LF
 * inside quoted cells kept as they are).
 */
object TableEditing {
    /* What the editor says of a table past 100,000 rows or 8 MiB, in the web's words. */
    const val TOO_LARGE = "This table is too large to show as a table. Edit it as text."
    /* What the editor says of a row's or a column's move that would take the table past that, in the web's words. */
    const val MOVE_TOO_LARGE = "This can’t be moved there. The table would be too large."
    /* What a formula-looking cell says, in the web's words. */
    const val FORMULA = "Other spreadsheet apps may run this as a formula."
    /*
     * The most columns the phone's grid draws: its rows are composed only as they scroll on screen, but each row composes
     * every cell it has. Past this, Text edits the file.
     */
    const val COLUMNS_DRAWN = 256u

    /* The table these bytes open as (they opened for editing), or null for a file of another kind, or text that isn't one. */
    fun open(name: String, mime: String?, bytes: ByteArray): TableOpened? = tableOpen(name, mime, bytes)

    /* Whether `text`, as it is now, is within what this phone's grid shows: counted by the core without indexing it. */
    fun fits(text: String, dialect: TableDialect): Boolean =
        // Half a character never reaches the core (it would throw in the call, on the main thread): no grid for it.
        TextEditing.writable(text) && tableFits(text, dialect, COLUMNS_DRAWN)

    /* Whether a value may be run as a formula elsewhere (the core's verdict); half a character is asked of nobody. */
    fun formula(value: String): Boolean = TextEditing.writable(value) && tableFormula(value)

    /*
     * The table a restored draft opens as: the draft's own dialect (its limits asked again of its text), or none for a draft
     * kept without one (plain text, or kept before tables), whatever the version open now is: a save then writes the draft's
     * text as plain text in the draft's format, never in another version's dialect.
     */
    fun restored(dialect: TableDialect?, current: TableOpened?): TableOpened? =
        dialect?.let { TableOpened(it, current?.byName ?: true, true, 0u, 0u) }

    /* Column letters as spreadsheets name them: A to Z, then AA, AB and on. */
    fun columnName(column: Int): String {
        val name = StringBuilder()
        var left = column + 1
        while (left > 0) {
            name.insert(0, 'A' + (left - 1) % 26)
            left = (left - 1) / 26
        }
        return name.toString()
    }

    /*
     * Where a row or a column dragged in the grid would go (the web's lib/editor/table-place.ts). A boundary is the line before
     * a row or column: 0 before the first, `count` after the last. All are `size` long, the first one starting at 0.
     */
    fun boundary(along: Float, size: Int, count: Int): Int = (along / size).roundToInt().coerceIn(0, count)

    /* The place a row or column dropped at a boundary takes, or null when that is where it is. */
    fun dropPlace(from: Int, boundary: Int): Int? = (if (boundary > from) boundary - 1 else boundary).takeIf { it != from }

    /*
     * How far the grid scrolls in a frame while a drag is at `along`, between its edges `start` and `end`: `fastest` at an edge
     * and past it, nothing farther than `edge` from both.
     */
    fun edgeScroll(along: Float, start: Float, end: Float, edge: Float, fastest: Float): Float {
        fun into(distance: Float) = ((edge - distance) / edge).coerceIn(0f, 1f)
        return (into(end - along) - into(along - start)) * fastest
    }

    /* A change, in UTF-16 units as Kotlin's strings and Android's Editable count them, made to `buffer` in place. */
    fun apply(change: TableChange, buffer: android.text.Editable) {
        buffer.replace(change.from.toInt(), change.to.toInt(), change.insert)
    }

    /* The same made to a string. */
    fun applied(change: TableChange, text: String): String =
        text.substring(0, change.from.toInt()) + change.insert + text.substring(change.to.toInt())
}

/*
 * What a save writes for `text` in a table's session: the bytes last opened or saved while the text is still theirs, else
 * the text in the session's encoding and the dialect's line breaks (each row's and each cell's kept). Without a table, the
 * text editor's own bytes(text). Throws HalfCharacter for a text that can't be written as it is.
 */
fun TextEditing.SaveState.bytes(text: CharSequence, table: TableDialect?): ByteArray = when {
    table == null -> bytes(text)
    TextEditing.same(text, this.text) -> bytes
    !TextEditing.writable(text) -> throw TextEditing.HalfCharacter()
    else -> tableEncode(format, table, text.toString())
}
