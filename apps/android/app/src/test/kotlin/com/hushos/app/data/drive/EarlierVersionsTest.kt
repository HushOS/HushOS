package com.hushos.app.data.drive

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/* Remove earlier versions, for the whole drive: what each batch asks for, and what is said when it doesn't get to the end. */
class EarlierVersionsTest {
    /* The times at which the drive's earlier versions were replaced, ten bytes each; deleted two at a time, up to the time given. */
    private class Drive(vararg replaced: Long, val tells: Boolean = true) {
        val there = replaced.sorted().toMutableList()
        val asked = ArrayList<String?>()
        var onBatch: (Int) -> Unit = {}
        /* The batch, by its number, that lands and loses its answer. */
        var losesAnswer = 0

        fun figures() = StorageBreakdown(0, 0, 0, 0, if (tells) there.size * 10L else null,
            if (!tells) StorageBreakdown.UpTo.Unsaid else there.lastOrNull()?.let { StorageBreakdown.UpTo.Time("$it") } ?: StorageBreakdown.UpTo.None)

        fun batch(shown: RemovalShown): Result<EmptyTrashResult> {
            val upTo = shown.upTo
            asked += upTo
            onBatch(asked.size)
            val going = there.filter { upTo == null || it <= upTo.toLong() }
            there.removeAll(going.take(2))
            // None of them are counted by `remaining`, as where all are of files in the Trash.
            return if (asked.size == losesAnswer) Result.failure(Unreachable()) else Result.success(EmptyTrashResult(minOf(going.size, 2), 0, if (tells) maxOf(going.size - 2, 0) else null))
        }

        fun remove(stands: () -> Boolean = { true }) = runBlocking { EarlierVersions.remove(RemovalShown.of(figures(), 0, false)!!, stands, { batch(it) }, { figures() }) }
    }

    /*
     * Somebody saves over a file while its drive's earlier versions go, a batch at a time: what they replaced wasn't counted by the
     * question, and stays. Fails if a batch asks for whatever is there, or the rest is left where the older figure says none is.
     */
    @Test
    fun aVersionReplacedSinceTheQuestionStays() {
        val drive = Drive(1, 2, 3, 4, 5)
        drive.onBatch = { if (it == 2) drive.there.add(9) }
        assertEquals(EarlierVersions.Removed.All, drive.remove())
        assertEquals(listOf("5", "5", "5"), drive.asked)
        assertEquals(listOf(9L), drive.there)
    }

    /* A batch without an answer isn't sent again: the figures say whether it was the last one, or how much is left. */
    @Test
    fun withoutAnAnswerTheFiguresSayWhatIsLeft() {
        val last = Drive(1, 2, 3).apply { losesAnswer = 2 }
        assertEquals(EarlierVersions.Removed.All, last.remove())
        assertEquals(2, last.asked.size)
        val some = Drive(1, 2, 3, 4, 5).apply { losesAnswer = 2 }
        val left = some.remove() as EarlierVersions.Removed.Left
        assertEquals(10L, left.bytes)
        assertTrue(left.why is Unreachable)
        assertEquals(2, some.asked.size)
    }

    /* Signed out while it goes: no further batch, and nothing to say. */
    @Test
    fun nothingMoreIsAskedOnceTheSessionIsOver() {
        var on = true
        val drive = Drive(1, 2, 3, 4, 5).apply { onBatch = { on = false } }
        assertEquals(EarlierVersions.Removed.Over, drive.remove { on })
        assertEquals(1, drive.asked.size)
    }

    /* A server from before the figures: asked for whatever is there, once at least, since it has no figure for files in the Trash. */
    @Test
    fun anOlderServerIsAskedAsBefore() {
        val drive = Drive(1, 2, tells = false)
        assertEquals(EarlierVersions.Removed.All, drive.remove())
        assertEquals(1, drive.asked.size)
        assertNull(drive.asked.single())
    }
}
