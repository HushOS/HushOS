package com.hushos.app.ui

import com.hushos.app.ui.drive.Notice
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/*
 * The app's one notice on screen (DriveState.notice), as NoticeQueue keeps it: an until-read notice is never lost to the
 * next one. Fails if a notice that stays until read is replaced unread, or doesn't come back after a passing one.
 */
class NoticeQueueTest {
    private var shown: Notice? = null
    private val queue = NoticeQueue { shown = it }
    private var next = 0L
    private fun notice(text: String) = Notice(++next, text, {}, "OK")

    @Test
    fun untilReadNoticesWaitTheirTurnAndComeBackAfterAPassingOne() {
        queue.untilRead(notice("first"))
        queue.untilRead(notice("second"))
        assertEquals("first", shown?.text)
        // A passing notice covers the first for its moment, then the first is back, unread.
        val passing = Notice(++next, "Invitation sent", null, "Undo")
        queue.passing(passing)
        assertEquals("Invitation sent", shown?.text)
        queue.expire(passing.id)
        assertEquals("first", shown?.text)
        queue.dismiss()
        assertEquals("second", shown?.text)
        queue.dismiss()
        assertNull(shown)
    }

    /*
     * A notice kept on disk until read (a family call's end) is read only when the person closes it: never while it waits
     * behind another, nor when a passing notice covers it for a moment, nor by a late close of a notice no longer shown.
     * Fails if it is dropped from disk unseen.
     */
    @Test
    fun aNoticeIsReadOnlyWhenItIsClosed() {
        val read = mutableListOf<String>()
        fun kept(text: String) = Notice(++next, text, {}, "OK") { read += text }
        queue.untilRead(kept("first"))
        queue.untilRead(kept("second"))
        val passing = Notice(++next, "Invitation sent", null, "Undo")
        queue.passing(passing)
        queue.expire(passing.id)
        assertEquals(emptyList<String>(), read)
        // A close of a notice no longer shown (the passing one, closed late) reads nothing.
        queue.dismiss(passing.id)
        assertEquals(emptyList<String>(), read)
        queue.dismiss()
        assertEquals(listOf("first"), read)
        queue.dismiss()
        assertEquals(listOf("first", "second"), read)
    }

    /*
     * Sharing is stopped for three people, and each one's key change fails the same way: the sheet's own notice covers the
     * first, and each is said again behind it. One is to be read, then nothing. A notice whose reading is kept always comes.
     * Fails if the person has to close the same words three times.
     */
    @Test
    fun theSameWordsWaitToBeReadOnce() {
        queue.untilRead(notice("unfinished"))
        queue.passing(Notice(++next, "Stopped", null))
        repeat(2) { queue.untilRead(notice("unfinished")) }
        queue.dismiss()
        assertEquals("unfinished", shown?.text)
        queue.untilRead(notice("unfinished"))
        queue.dismiss()
        assertNull(shown)
        val read = mutableListOf<Long>()
        repeat(2) { id -> queue.untilRead(Notice(++next, "kept", {}, "OK") { read += id.toLong() }) }
        repeat(2) { queue.dismiss() }
        assertEquals(listOf(0L, 1L), read)
    }

    @Test
    fun passingNoticesReplaceEachOtherAndAStaleExpiryChangesNothing() {
        val a = Notice(++next, "a", null, "Undo")
        val b = Notice(++next, "b", null, "Undo")
        queue.passing(a)
        queue.passing(b)
        queue.expire(a.id)
        assertEquals("b", shown?.text)
        queue.untilRead(notice("kept"))
        queue.clear()
        assertNull(shown)
        queue.dismiss()
        assertNull(shown)
    }
}
