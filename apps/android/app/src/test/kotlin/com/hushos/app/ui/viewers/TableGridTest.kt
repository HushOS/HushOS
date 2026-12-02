package com.hushos.app.ui.viewers

import android.os.Looper
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.AndroidViewConfiguration
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.ViewConfiguration
import androidx.compose.ui.unit.LayoutDirection
import com.hushos.core.LineEnding
import com.hushos.core.TableDialect
import com.hushos.core.TableDocument
import com.hushos.core.TextEncoding
import com.hushos.core.TextFormat
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowChoreographer
import java.time.Duration

/*
 * The table's grid under a finger, as the window hands it touches: a row number held and dragged moves its row when the finger
 * lifts and only then, and the grid is where its touches say it is whatever way the phone's language reads. One pixel is one dp
 * here: the letters are 48 high, the row numbers 48 wide, a cell 132 by 44.
 */
@RunWith(RobolectricTestRunner::class)
@Config(qualifiers = "w412dp-h900dp-mdpi")
class TableGridTest {
    private class Grid(text: String, direction: LayoutDirection = LayoutDirection.Ltr,
                       private val format: TextFormat = TextFormat(TextEncoding.UTF8, LineEnding.LF, false), breaksKept: Boolean = true) {
        val doc = TableDocument(text, TableDialect(",", "\"", format.lineEnding, format.lineEnding, breaksKept))
        val opened = mutableListOf<CellEdit?>()
        var refused = 0
        private var revision by mutableIntStateOf(0)
        private val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        private var downAt = 0L
        /* A press counts as held at once for a drag and never for a tap: Compose times it by the real clock, not the test's. */
        private var hold = 60_000L
        private val presses = object : ViewConfiguration by AndroidViewConfiguration(android.view.ViewConfiguration.get(activity)) {
            override val longPressTimeoutMillis get() = hold
        }

        init {
            // A frame every 16 ms of the test's clock: otherwise the next comes at once, and a drag, which asks for each, never idles.
            ShadowChoreographer.setPaused(true)
            ShadowChoreographer.setFrameDelay(Duration.ofMillis(16))
            activity.setContent {
                CompositionLocalProvider(LocalLayoutDirection provides direction, LocalViewConfiguration provides presses) {
                    TableGrid(doc, revision, editable = true, format = format, cellEdit = null, onCellEdit = { opened += it },
                        onEdit = { change -> if (change(doc) != null) revision++ }, onRefused = { refused++ })
                }
            }
            pass(100)
        }

        fun pass(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

        fun touch(action: Int, x: Float, y: Float) {
            if (action == MotionEvent.ACTION_DOWN) downAt = SystemClock.uptimeMillis()
            // From the grid's corner, which the window's title bar is above.
            val corner = IntArray(2).also { activity.findViewById<View>(android.R.id.content).getLocationInWindow(it) }
            val event = MotionEvent.obtain(downAt, SystemClock.uptimeMillis(), action, corner[0] + x, corner[1] + y, 0)
            activity.window.decorView.dispatchTouchEvent(event)
            event.recycle()
            pass(20)
        }

        fun tap(x: Float, y: Float) {
            touch(MotionEvent.ACTION_DOWN, x, y)
            touch(MotionEvent.ACTION_UP, x, y)
            pass(400)
        }

        /* Held, then moved in steps: the finger is still down after it. */
        fun drag(fromX: Float, fromY: Float, toX: Float, toY: Float) {
            hold = 50
            touch(MotionEvent.ACTION_DOWN, fromX, fromY)
            // A drag keeps a frame loop going: short passes, so the test's clock and Compose's both get there.
            repeat(10) {
                Thread.sleep(30)
                pass(16)
            }
            hold = 60_000L
            for (step in 1..5) touch(MotionEvent.ACTION_MOVE, fromX + (toX - fromX) * step / 5, fromY + (toY - fromY) * step / 5)
        }
    }

    private val rowY = { row: Int -> 48f + 44f * row + 22f }
    private val columnX = { column: Int -> 48f + 132f * column + 66f }

    @Test fun aRowDraggedMovesWhenTheFingerLifts() {
        val grid = Grid("a,1\nb,2\nc,3\nd,4\n")
        grid.drag(20f, rowY(1), 20f, rowY(3) + 15f)
        assertEquals("a,1\nb,2\nc,3\nd,4\n", grid.doc.text())
        grid.touch(MotionEvent.ACTION_UP, 20f, rowY(3) + 15f)
        assertEquals("a,1\nc,3\nd,4\nb,2\n", grid.doc.text())
    }

    /* Dropped where the finger lifted, wherever it was last told of: here a row farther on than its last move. */
    @Test fun aRowDropsWhereTheFingerLifts() {
        val grid = Grid("a,1\nb,2\nc,3\nd,4\n")
        grid.drag(20f, rowY(0), 20f, rowY(1) + 10f)
        grid.touch(MotionEvent.ACTION_UP, 20f, rowY(2) + 10f)
        assertEquals("b,2\nc,3\na,1\nd,4\n", grid.doc.text())
    }

    /* The same drag, taken over by the system (a call, a gesture) once it is past other rows: the file is as it was. */
    @Test fun aDragTheSystemTakesOverMovesNothing() {
        val grid = Grid("a,1\nb,2\nc,3\nd,4\n")
        grid.drag(20f, rowY(1), 20f, rowY(3) + 15f)
        grid.touch(MotionEvent.ACTION_CANCEL, 20f, rowY(3) + 15f)
        grid.pass(200)
        assertEquals("a,1\nb,2\nc,3\nd,4\n", grid.doc.text())
        // And the next drag is one of its own.
        grid.drag(20f, rowY(0), 20f, rowY(1) + 15f)
        grid.touch(MotionEvent.ACTION_UP, 20f, rowY(1) + 15f)
        assertEquals("b,2\na,1\nc,3\nd,4\n", grid.doc.text())
    }

    /* Columns run from the left in a right-to-left language too: each cell, letter and number is where it is drawn. */
    @Test fun theGridRunsFromTheLeftWhateverWayTheLanguageReads() {
        for (direction in LayoutDirection.entries) {
            val grid = Grid("a,1\nb,2\nc,3\nd,4\n", direction)
            grid.tap(columnX(0), rowY(1))
            grid.tap(columnX(1), rowY(2))
            assertEquals("$direction", listOf(CellEdit(1, 0, "b"), CellEdit(2, 1, "3")), grid.opened)
            grid.drag(columnX(0), 24f, columnX(1) + 40f, 24f)
            grid.touch(MotionEvent.ACTION_UP, columnX(1) + 40f, 24f)
            assertEquals("$direction", "1,a\n2,b\n3,c\n4,d\n", grid.doc.text())
            grid.drag(20f, rowY(3), 20f, rowY(0) - 15f)
            grid.touch(MotionEvent.ACTION_UP, 20f, rowY(0) - 15f)
            assertEquals("$direction", "4,d\n1,a\n2,b\n3,c\n", grid.doc.text())
        }
    }

    /* A column that can't be moved there (the table would be past 8 MiB) is refused out loud, and the text is as it was. */
    @Test fun aColumnMoveThatWouldBeTooLargeIsRefusedAndChangesNothing() {
        val wide = "a,\n"
        val fits = Grid(wide + "b\n")
        fits.drag(columnX(0), 24f, columnX(1) + 40f, 24f)
        fits.touch(MotionEvent.ACTION_UP, columnX(1) + 40f, 24f)
        assertEquals(0, fits.refused)
        assertEquals(",a\n,b\n", fits.doc.text())
        // 99,998 rows of one cell, each a byte longer for the move: from just under 8 MiB to past it.
        val text = wide + ("b".repeat(82) + "\n").repeat(99_998)
        val full = Grid(text)
        full.drag(columnX(0), 24f, columnX(1) + 40f, 24f)
        full.touch(MotionEvent.ACTION_UP, columnX(1) + 40f, 24f)
        assertEquals(1, full.refused)
        assertEquals(true, full.doc.text() == text)
        // Half of that fits as text and not as the UTF-16 file it would be saved as: one the editor wouldn't open again.
        val half = wide + ("b".repeat(82) + "\n").repeat(49_999)
        for ((encoding, refused) in listOf(TextEncoding.UTF8 to 0, TextEncoding.UTF16_LE to 1)) {
            val wider = Grid(half, format = TextFormat(encoding, LineEnding.LF, false))
            wider.drag(columnX(0), 24f, columnX(1) + 40f, 24f)
            wider.touch(MotionEvent.ACTION_UP, columnX(1) + 40f, 24f)
            assertEquals("$encoding", refused, wider.refused)
            assertEquals("$encoding", refused == 1, wider.doc.text() == half)
        }
    }

    /* A row's too: in a file of mixed line breaks each is written as CRLF from the first edit on, here past 8 MiB or not. */
    @Test fun aRowMoveThatWouldBeTooLargeIsRefusedAndChangesNothing() {
        for ((last, refused) in listOf(1_022 to 0, 1_023 to 1)) {
            // 8 MiB as saved with every break a CRLF, or a byte more.
            val text = "a\n" + "b".repeat(1_019) + "\n" + ("c".repeat(1_022) + "\n").repeat(8_190) + "d".repeat(last) + "\n"
            val grid = Grid(text, format = TextFormat(TextEncoding.UTF8, LineEnding.CRLF, true), breaksKept = false)
            grid.drag(20f, rowY(0), 20f, rowY(1) + 15f)
            grid.touch(MotionEvent.ACTION_UP, 20f, rowY(1) + 15f)
            assertEquals("$last", refused, grid.refused)
            assertEquals("$last", refused == 1, grid.doc.text() == text)
        }
    }
}
