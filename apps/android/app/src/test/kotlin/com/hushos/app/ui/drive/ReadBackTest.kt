package com.hushos.app.ui.drive

import android.os.Looper
import com.hushos.app.data.drive.KeptRows
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.RowUnread
import com.hushos.app.data.drive.keptBy
import com.hushos.app.data.drive.light
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.Collections

/* The rows a screen checks, read back from the mirror beside the main thread (ReadBack.kt). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ReadBackTest {
    private val scope = CoroutineScope(Dispatchers.Main)
    private val asked = Collections.synchronizedList(ArrayList<List<String>>())
    private var missing = setOf("3")
    private val kept = object : KeptRows {
        override fun kept(workspaceId: String, ids: Collection<String>): Map<String, NodeView> {
            assertFalse("never on the main thread", Looper.myLooper() == Looper.getMainLooper())
            asked.add(ids.toList())
            return ids.filter { it !in missing }.associateWith(::row)
        }
    }

    private fun row(id: String) = NodeView(id, "w", null, "file", 1uL, 1uL, "key", 1uL, "name $id", null, null, null, null, rawJson = "{}")

    @After
    fun end() = scope.cancel()

    private fun <T : Any> wait(value: () -> T?): T {
        val until = System.currentTimeMillis() + 5_000
        while (System.currentTimeMillis() < until) {
            value()?.let { return it }
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(5)
        }
        throw AssertionError("never came")
    }

    /*
     * All the rows of a frame are one read off the main thread. One that can't be read comes back as it was, so it is said to be
     * unchecked rather than waited for, and isn't asked for again until the person tries again. Fails if each row on screen is a
     * read of its own, if a failed one is read at every frame, or if Try again does nothing.
     */
    @Test
    fun aFramesRowsAreOneRead() {
        val rows = (0 until 40).map { row("$it").keptBy(kept).light() }
        val back = ReadBack(scope)
        rows.forEach { assertNull(back.of(it)) }
        val lost = wait { back.of(rows[3]) }
        assertFalse(lost.sealed.atHand)
        // Checked right here, on the main thread, it says so without another look.
        assertThrows(RowUnread::class.java) { lost.metadataEnvelope }
        assertEquals("name 4", back.of(rows[4])?.metadataEnvelope)
        rows.forEach { assertNotNull(back.of(it)) }
        assertEquals(listOf(rows.map { it.id }), asked)

        missing = emptySet()
        back.retry()
        assertNull(back.of(rows[3]))
        assertEquals("name 3", wait { back.of(rows[3]) }.metadataEnvelope)
        assertEquals(listOf("3"), asked.last())
    }
}
