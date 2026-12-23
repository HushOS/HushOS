package com.hushos.app.ui.viewers

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import com.hushos.app.data.editor.MarkdownDocument
import com.hushos.app.data.editor.TableEditing
import com.hushos.app.data.editor.TextEditing
import com.hushos.app.ui.Alpine
import com.hushos.core.TableDocument
import com.hushos.core.TextFormat
import com.hushos.tokens.AlpineSpace

/*
 * Text and code to read, and a CSV or TSV as a table: what a tap opens (ImageViewer's TEXT pages). The bytes are read as the
 * editor reads them (TextEditing, TableEditing), never into an editor: Edit opens that. iOS's TextReader does the same.
 */
object Reader {
    sealed interface Shown {
        /* The text in pieces (`pieces`), each laid out only as it scrolls on screen. */
        data class Words(val pieces: List<String>) : Shown
        data class Table(val doc: TableDocument, val format: TextFormat) : Shown
    }

    /*
     * Whether a file of this name, type and size opens to read here: what the editor opens, up to its limit, less what
     * is better shown another way (Markdown has its own reader, an SVG is a picture).
     */
    fun takes(name: String, mime: String?, size: Long?): Boolean =
        (size ?: 0L) <= TextEditing.LIMIT && !MarkdownDocument.handles(name, mime) && !isSvg(name, mime) && TextEditing.opens(name, mime)

    private fun isSvg(name: String, mime: String?) =
        mime?.lowercase()?.substringBefore(';')?.trim() == "image/svg+xml" || name.endsWith(".svg", ignoreCase = true)

    /* What the bytes show as; null when they aren't text this phone reads, or the table is past what the grid draws. */
    fun read(name: String, mime: String?, bytes: ByteArray): Shown? = when (val open = TextEditing.open(bytes)) {
        // A zero character is never text, whatever the name says (UTF-16 with its byte order mark is read as such before).
        is TextEditing.Open.ReadOnly -> open.text?.takeUnless { '\u0000' in it }?.let { Shown.Words(pieces(it)) }
        is TextEditing.Open.Editable -> {
            val table = TableEditing.open(name, mime, bytes)
            when {
                table == null -> Shown.Words(pieces(open.text))
                table.fits && TableEditing.fits(open.text, table.dialect) -> Shown.Table(TableDocument(open.text, table.dialect), open.format)
                else -> null
            }
        }
    }

    /* The most lines and characters laid out as one piece: a long file never lays out more than what is on screen. */
    const val PIECE_LINES = 40
    const val PIECE_CHARS = 4000

    /*
     * `text` cut at line breaks into pieces that, one under the other, read as it does. A line longer than a piece (a file
     * written on one line) is cut within it, never inside a character.
     */
    fun pieces(text: String): List<String> {
        fun lineEnd(at: Int) = text.indexOf('\n', at).let { if (it < 0) text.length else it }
        val pieces = ArrayList<String>()
        var from = 0
        while (true) {
            var end = lineEnd(from)
            if (end - from > PIECE_CHARS) {
                val cut = from + PIECE_CHARS - if (text[from + PIECE_CHARS - 1].isHighSurrogate()) 1 else 0
                pieces.add(text.substring(from, cut))
                from = cut
                continue
            }
            var lines = 1
            while (end < text.length && lines < PIECE_LINES) {
                val next = lineEnd(end + 1)
                if (next - from > PIECE_CHARS) break
                end = next
                lines++
            }
            pieces.add(text.substring(from, end))
            if (end == text.length) return pieces
            from = end + 1
        }
    }
}

@Composable
internal fun ReaderShown(shown: Reader.Shown) = when (shown) {
    is Reader.Shown.Words -> ReaderText(shown.pieces)
    is Reader.Shown.Table -> TableGrid(shown.doc, revision = 0, editable = false, format = shown.format, cellEdit = null, onCellEdit = {}, onEdit = {}, onRefused = {})
}

/* Text to read: monospaced and wrapped, as the editor shows it, and selected with a long press. */
@Composable
private fun ReaderText(pieces: List<String>) {
    val style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace)
    SelectionContainer {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S3)) {
            items(pieces) { Text(it, style = style, color = Alpine.colors.ink) }
        }
    }
}
