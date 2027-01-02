package com.hushos.app.data.drive

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/* Remove earlier versions, for the whole drive: what each batch asks for, and what is said when it doesn't get to the end. */
class EarlierVersionsTest {
    /* The times at which the drive's earlier versions were replaced, ten bytes each; deleted `limit` at a time, up to the time given. */
    private class Drive(vararg replaced: Long, val tells: Boolean = true, val limit: Int = 2) {
        val there = replaced.sorted().toMutableList()
        val asked = ArrayList<String?>()
        var onBatch: (Int) -> Unit = {}
        /* The batch, by its number, that lands and loses its answer. */
        var losesAnswer = 0
        var failure: Exception = Unreachable()
        /* Whether the figures can't be read again either. */
        var silent = false
        /* What happens before the figures are read again. */
        var beforeFigures: () -> Unit = {}

        fun figures() = StorageBreakdown(0, 0, 0, 0, if (tells) there.size * 10L else null,
            if (!tells) StorageBreakdown.UpTo.Unsaid else there.lastOrNull()?.let { StorageBreakdown.UpTo.Time(at(it)) } ?: StorageBreakdown.UpTo.None)

        private fun at(time: Long) = java.time.Instant.ofEpochSecond(time).toString()

        fun batch(shown: RemovalShown): Result<EmptyTrashResult> {
            val upTo = shown.upTo
            asked += upTo
            onBatch(asked.size)
            val going = there.filter { upTo == null || at(it) <= upTo }
            there.removeAll(going.take(limit))
            // None of them are counted by `remaining`, as where all are of files in the Trash.
            return if (asked.size == losesAnswer) Result.failure(failure) else Result.success(EmptyTrashResult(minOf(going.size, limit), 0, if (tells) maxOf(going.size - limit, 0) else null))
        }

        fun remove(stands: () -> Boolean = { true }) = runBlocking { EarlierVersions.remove(RemovalShown.of(figures(), 0, false)!!, stands, { batch(it) }, { beforeFigures(); if (silent) null else figures() }) }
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
        assertEquals(List(3) { "1970-01-01T00:00:05Z" }, drive.asked)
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

    /*
     * The last batch lands without an answer, and somebody saves over a file before the figures are read: what is there then isn't
     * what was asked about. Nor is anything known where the figures can't be read either. Fails if that is said to have failed, with
     * its size, or to be done. A refusal took nothing, and says so.
     */
    @Test
    fun whatCameSinceIsNeverSaidToBeLeft() {
        val lost = Drive(1, 2, 3).apply { losesAnswer = 2; beforeFigures = { there.add(9) } }
        assertEquals(EarlierVersions.Removed.Unsure, lost.remove())
        assertEquals(2, lost.asked.size)
        assertEquals(EarlierVersions.Removed.Unsure, Drive(1, 2, 3).apply { losesAnswer = 2; silent = true }.remove())
        val refused = Drive(1, 2, 3).apply { losesAnswer = 2; failure = ApiError(403, "No"); beforeFigures = { there.add(9) } }
        assertNull((refused.remove() as EarlierVersions.Removed.Left).bytes)
    }

    /*
     * The same with what each server and what is in between can say. Fails if a busy server's or a proxy's number is taken for a
     * refusal, if an answer nobody can read is, or if "not found" or "not supported" leaves it open whether anything went.
     */
    @Test
    fun onlyAServersNoIsARefusal() {
        fun ends(with: Exception) = Drive(1, 2, 3).apply { losesAnswer = 2; failure = with; beforeFigures = { there.add(9) } }.remove()
        for (none in listOf(ApiError(408, "Later").apply { silent = true }, ApiError(429, "Later").apply { silent = true }, ApiError(403, "Sign in to the Wi-Fi").apply { silent = true },
            ApiError(503, "Later").apply { silent = true }, UnreadAnswer(org.json.JSONException("No value for purged"))))
            assertEquals("$none", EarlierVersions.Removed.Unsure, ends(none))
        for (no in listOf(NotFound("Not found.", said = true), ApiError(501, "Not supported.", "unsupported"), ApiError(403, "No.", "forbidden")))
            assertEquals("$no", no, (ends(no) as? EarlierVersions.Removed.Left)?.why)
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

    /* It says nothing of those of files in the Trash: a full batch may have left some. Fails if 200 of 201 are taken for all. */
    @Test
    fun anOlderServerIsAskedUntilABatchIsntFull() {
        val drive = Drive(*LongArray(201) { it + 1L }, tells = false, limit = 200)
        assertEquals(EarlierVersions.Removed.All, drive.remove())
        assertEquals(2 to emptyList<Long>(), drive.asked.size to drive.there.toList())
    }
}
