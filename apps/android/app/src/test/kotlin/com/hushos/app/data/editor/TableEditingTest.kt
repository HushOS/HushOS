package com.hushos.app.data.editor

import android.text.SpannableStringBuilder
import com.hushos.core.LineEnding
import com.hushos.core.TableChange
import com.hushos.core.TableDialect
import com.hushos.core.TableDocument
import com.hushos.core.TextEncoding
import com.hushos.core.TextFormat
import com.hushos.core.tableEncode
import com.hushos.core.tableFormula
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/*
 * Tables on the phone (TableEditing.kt), held to the web's verdicts (fixtures/table-edit-cases.json): which files open as
 * which table; each edit's change, made to the EditText's own buffer in UTF-16 units, gives exactly the table's text; and a
 * save of an edited table through the session's SaveState writes the fixture's bytes, every untouched cell and line break as
 * it was.
 */
@RunWith(RobolectricTestRunner::class)
class TableEditingTest {
    private val cases = JSONObject(java.io.File("../../../crates/hushos-core/fixtures/table-edit-cases.json").readText())

    private fun bytes(parts: JSONArray): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        for (i in 0 until parts.length()) {
            val part = parts.getJSONObject(i)
            val one = if (part.has("hex")) {
                val hex = part.getString("hex")
                ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
            } else part.getString("utf8").toByteArray(Charsets.UTF_8)
            repeat(part.optInt("repeat", 1)) { out.write(one) }
        }
        return out.toByteArray()
    }

    private fun word(ending: LineEnding) = if (ending == LineEnding.CRLF) "crlf" else "lf"

    private fun run(doc: TableDocument, op: String, args: JSONArray, from: Int = 0): TableChange? {
        val at = { index: Int -> args.getInt(from + index).toUInt() }
        return when (op) {
            "set" -> doc.set(at(0), at(1), args.getString(from + 2))
            "insertRow" -> doc.insertRow(at(0))
            "removeRow" -> doc.removeRow(at(0))
            "insertColumn" -> doc.insertColumn(at(0))
            "removeColumn" -> doc.removeColumn(at(0))
            "moveRow" -> doc.moveRow(at(0), at(1))
            "moveColumn" -> doc.moveColumn(at(0), at(1))
            else -> error(op)
        }
    }

    @Test fun everyFileOpensAsTheFixtureSays() {
        val list = cases.getJSONArray("open")
        assertTrue(list.length() >= 25)
        for (i in 0 until list.length()) {
            val case = list.getJSONObject(i)
            val name = case.getString("name")
            val mime = if (case.has("mime")) case.getString("mime") else null
            val data = bytes(case.getJSONArray("bytes"))
            val started = System.nanoTime()
            val found = TableEditing.open(case.getString("file"), mime, data)
            if (case.has("withinMs")) {
                // A file that must fall back to Text is read without indexing its cells: quickly.
                val took = (System.nanoTime() - started) / 1_000_000
                assertTrue("$name: opened in $took ms", took <= case.getLong("withinMs"))
            }
            if (case.isNull("table")) {
                assertNull(name, found)
                continue
            }
            val expected = case.getJSONObject("table")
            assertNotNull(name, found)
            found!!
            assertEquals(name, expected.getString("delimiter"), found.dialect.delimiter)
            assertEquals(name, expected.getString("quote"), found.dialect.quote)
            assertEquals(name, expected.getString("recordBreak"), word(found.dialect.recordBreak))
            assertEquals(name, expected.getString("cellBreak"), word(found.dialect.cellBreak))
            assertEquals(name, expected.getBoolean("breaksKept"), found.dialect.breaksKept)
            assertEquals(name, expected.getBoolean("byName"), found.byName)
            assertEquals(name, expected.getBoolean("fits"), found.fits)
            assertEquals(name, expected.getInt("rows"), found.rows.toInt())
            assertEquals(name, expected.getInt("columns"), found.columns.toInt())
        }
    }

    @Test fun everyFormulaVerdictIsTheFixtures() {
        val list = cases.getJSONArray("formulas")
        for (i in 0 until list.length()) {
            val case = list.getJSONObject(i)
            assertEquals(case.getString("value"), case.getBoolean("formula"), tableFormula(case.getString("value")))
        }
    }

    /* Each edit's change, made to the EditText's buffer as the app makes it (UTF-16 ranges), is the table's own text. */
    @Test fun everyEditChangesTheBufferAsTheFixtureSays() {
        val list = cases.getJSONArray("edits")
        for (i in 0 until list.length()) {
            val case = list.getJSONObject(i)
            val name = case.getString("name")
            val text = case.getString("text")
            val dialect = TableDialect(case.getString("delimiter"), case.getString("quote"), LineEnding.LF, LineEnding.LF, true)
            val doc = TableDocument(text, dialect)
            val change = run(doc, case.getString("op"), case.getJSONArray("args"))
            if (case.isNull("change")) assertNull(name, change)
            else {
                val expected = case.getJSONObject("change")
                assertEquals(name, TableChange(expected.getInt("from").toUInt(), expected.getInt("to").toUInt(), expected.getString("insert")), change)
            }
            val buffer = SpannableStringBuilder(text)
            change?.let { TableEditing.apply(it, buffer) }
            assertEquals(name, case.getString("after"), buffer.toString())
            assertEquals(name, case.getString("after"), doc.text())
        }
    }

    /* Through the session's own SaveState, as the editor saves: an edited table is the fixture's bytes, an untouched one its own. */
    @Test fun everySaveWritesWhatTheFixtureSays() {
        val list = cases.getJSONArray("saves")
        assertTrue(list.length() >= 8)
        for (i in 0 until list.length()) {
            val case = list.getJSONObject(i)
            val name = case.getString("name")
            val original = bytes(case.getJSONArray("bytes"))
            val state = TextEditing.SaveState.opening(original)!!
            val table = TableEditing.open(case.getString("file"), null, original)!!
            assertArrayEquals(name, original, state.bytes(state.text, table.dialect))
            var text = state.text
            val ops = case.getJSONArray("ops")
            for (o in 0 until ops.length()) {
                val op = ops.getJSONArray(o)
                val change = run(TableDocument(text, table.dialect), op.getString(0), op, from = 1)
                assertNotNull(name, change)
                text = TableEditing.applied(change!!, text)
            }
            assertArrayEquals(name, bytes(case.getJSONArray("saved")), state.bytes(text, table.dialect))
        }
    }

    /* The text editor's own encoder would rewrite an Excel file's LF inside a cell as CRLF on any edit: the table's never does. */
    @Test fun anExcelFileKeepsTheLineBreakInsideACell() {
        val original = "id,note\r\n1,\"one\ntwo\"\r\n2,x\r\n".toByteArray()
        val state = TextEditing.SaveState.opening(original)!!
        val table = TableEditing.open("notes.csv", null, original)!!
        val edited = state.text.replace("2,x", "2,y")
        assertArrayEquals("id,note\r\n1,\"one\r\ntwo\"\r\n2,y\r\n".toByteArray(), state.bytes(edited))
        assertArrayEquals("id,note\r\n1,\"one\ntwo\"\r\n2,y\r\n".toByteArray(), state.bytes(edited, table.dialect))
    }

    /*
     * A drag: the line nearest the finger, and the place a row dropped there takes. Dropped at either side of itself it stays;
     * past itself, the rows it passed have moved up. One off puts a row beside where its line was drawn.
     */
    @Test fun aDraggedRowDropsAtTheLineNearestTheFinger() {
        val lines = listOf(-30f, 0f, 19f, 21f, 59f, 61f, 159f, 900f).map { TableEditing.boundary(it, 40, 4) }
        assertEquals(listOf(0, 0, 0, 1, 1, 2, 4, 4), lines)
        val rows = listOf("a", "b", "c", "d")
        for (from in rows.indices) for (boundary in 0..rows.size) {
            val to = TableEditing.dropPlace(from, boundary)
            assertEquals(boundary == from || boundary == from + 1, to == null)
            if (to == null) continue
            val moved = rows.toMutableList().apply { add(to, removeAt(from)) }
            val before = rows.take(boundary) - rows[from]
            assertEquals(before + rows[from], moved.take(before.size + 1))
        }
    }

    /* A drag scrolls the grid toward the edge it nears, not between them, and no faster far past one. */
    @Test fun aDragScrollsTowardTheEdgeItNears() {
        val speed = { at: Float -> TableEditing.edgeScroll(at, 48f, 600f, 56f, 12f) }
        assertEquals(0f, speed(300f), 0f)
        assertTrue(speed(590f) > speed(560f) && speed(560f) > 0)
        assertTrue(speed(50f) < 0)
        assertEquals(speed(600f), speed(5000f), 0f)
        assertEquals(speed(48f), speed(-5000f), 0f)
    }

    /* A move past 8 MiB, as text or as the file a save would write, is refused: the app asks first. */
    @Test fun everyColumnMoveFitsAsTheFixtureSays() = everyMoveFits("columnMoves", TableDocument::columnMoveFits, TableDocument::moveColumn)
    @Test fun everyRowMoveFitsAsTheFixtureSays() = everyMoveFits("rowMoves", TableDocument::rowMoveFits, TableDocument::moveRow)

    private fun everyMoveFits(section: String, asked: (TableDocument, UInt, UInt, TextFormat) -> Boolean, made: (TableDocument, UInt, UInt) -> TableChange?) {
        val list = cases.getJSONArray(section)
        val verdicts = mutableSetOf<Boolean>()
        for (i in 0 until list.length()) {
            val case = list.getJSONObject(i)
            val name = case.getString("name")
            val parts = case.getJSONArray("text")
            val text = (0 until parts.length()).joinToString("") { parts.getJSONObject(it).getString("text").repeat(parts.getJSONObject(it).optInt("repeat", 1)) }
            val (from, to) = case.getJSONArray("args").let { it.getInt(0).toUInt() to it.getInt(1).toUInt() }
            val file = case.getJSONObject("file")
            val ending = { key: String -> if (file.getString(key) == "crlf") LineEnding.CRLF else LineEnding.LF }
            val encoding = mapOf("utf-8" to TextEncoding.UTF8, "utf-8-bom" to TextEncoding.UTF8_BOM, "utf-16le" to TextEncoding.UTF16_LE,
                "utf-16be" to TextEncoding.UTF16_BE).getValue(file.getString("encoding"))
            val format = TextFormat(encoding, ending("lineEnding"), false)
            val dialect = TableDialect(",", "\"", ending("recordBreak"), ending("cellBreak"), file.getBoolean("breaksKept"))
            val doc = TableDocument(text, dialect)
            val fits = case.getBoolean("fits").also { verdicts += it }
            assertEquals(name, fits, asked(doc, from, to, format))
            if (!fits) continue
            assertNotNull(name, made(doc, from, to))
            assertEquals(name, case.getInt("bytes"), doc.text().toByteArray().size)
            assertEquals(name, case.getInt("saved"), tableEncode(format, dialect, doc.text()).size)
        }
        assertEquals(setOf(true, false), verdicts)
    }

    /* Whether a text, as it is after an edit, still shows as a table: rows, width and size, counted without indexing it. */
    @Test fun everyTextFitsAsTheFixtureSays() {
        val list = cases.getJSONArray("fits")
        assertTrue(list.length() >= 8)
        for (i in 0 until list.length()) {
            val case = list.getJSONObject(i)
            val parts = case.getJSONArray("text")
            val text = (0 until parts.length()).joinToString("") { parts.getJSONObject(it).getString("text").repeat(parts.getJSONObject(it).optInt("repeat", 1)) }
            val dialect = TableDialect(case.getString("delimiter"), case.getString("quote"), LineEnding.LF, LineEnding.LF, true)
            assertEquals(case.getString("name"), case.getBoolean("fits"), com.hushos.core.tableFits(text, dialect, case.getInt("maxColumns").toUInt()))
        }
    }

    @Test fun columnNamesRunAToZThenAA() {
        assertEquals(listOf("A", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA"), listOf(0, 25, 26, 27, 51, 52, 701, 702).map(TableEditing::columnName))
    }

    /* A restored draft's table is its own: none for a draft of plain text, whatever the version open now opened as. */
    @Test fun aRestoredDraftBringsItsOwnDialectOrNone() {
        val opened = TableEditing.open("prices.csv", null, "a,b\nc,d\n".toByteArray())!!
        assertNull(TableEditing.restored(null, opened))
        val own = TableDialect(";", "\"", LineEnding.CRLF, LineEnding.CRLF, true)
        assertEquals(own, TableEditing.restored(own, opened)!!.dialect)
        assertEquals(own, TableEditing.restored(own, null)!!.dialect)
    }

    /*
     * Half a character (a surrogate without its pair, typed in the Text tab or a cell) never reaches the core, whose string
     * conversion would throw on the main thread: no grid for it, and no formula verdict.
     */
    @Test fun halfACharacterNeverReachesTheCore() {
        val dialect = TableDialect(",", "\"", LineEnding.LF, LineEnding.LF, true)
        assertTrue(TableEditing.fits("a,b\nc,d\n", dialect))
        assertEquals(false, TableEditing.fits("a,\uD83D\nc,d\n", dialect))
        assertEquals(false, TableEditing.formula("=SUM(\uD83D)"))
        assertTrue(TableEditing.formula("=SUM(A1)"))
    }
}
