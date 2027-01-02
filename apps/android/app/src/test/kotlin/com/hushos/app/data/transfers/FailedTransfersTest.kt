package com.hushos.app.data.transfers

import com.hushos.app.data.TransferQueue
import com.hushos.app.data.account.AccountStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/*
 * A failed transfer stays on the app's own record, whatever WorkManager prunes, until it is
 * retried, made room for (which sends it again) or removed; it goes with the account.
 */
class FailedTransfersTest {
    private lateinit var files: File
    private lateinit var record: FailedTransfers
    private lateinit var staged: File

    @Before
    fun setUp() {
        files = Files.createTempDirectory("failed").toFile()
        record = FailedTransfers(File(files, FailedTransfers.FILE))
        staged = File(files, "queue/job-1/content").also { it.parentFile!!.mkdirs(); it.writeText("the file") }
    }

    private fun upload(id: String, reason: String = TransferQueue.NO_ROOM) = FailedTransfer(
        id, TransferQueue.UPLOAD, "Board pack, v7 final.pdf", reason, 1_000L, staged.path, "application/pdf", "folder-1", null,
    )

    @Test
    fun aFailureIsKeptWithWhatRetryNeedsAcrossReads() {
        record.record(upload("job-1"))
        // A fresh reader (another launch, after a reboot) sees the same failure and can send it again.
        val again = FailedTransfers(File(files, FailedTransfers.FILE)).all().single()
        assertEquals(upload("job-1"), again)
        assertFalse(again.sourceGone())
    }

    /* What didn't fit is what the server is asked to set aside: sealed, with room for a picture's thumbnail. Fails if it is the file's own size. */
    @Test
    fun itsSizeIsTheRoomItAsksFor() {
        staged.writeBytes(ByteArray(100))
        assertEquals(com.hushos.core.contentLayout(com.hushos.core.contentSuite(), 100uL, 0u).ciphertextSize.toLong(), upload("job-1").size())
        val picture = upload("job-1").copy(name = "beach.jpg", mime = "image/jpeg").size()!!
        assertTrue(picture >= com.hushos.core.contentLayout(com.hushos.core.contentSuite(), 100uL, 65_536u).ciphertextSize.toLong())
    }

    @Test
    fun retriedMadeRoomForOrRemovedTakesItOffTheList() {
        record.record(upload("job-1"))
        record.record(upload("job-2", "Couldn’t reach HushOS."))
        record.forget("job-1")
        assertEquals(listOf("job-2"), record.all().map { it.id })
        record.forget("job-2")
        assertTrue(record.all().isEmpty())
    }

    @Test
    fun recordingTheSameJobAgainReplacesIt() {
        record.record(upload("job-1"))
        record.record(upload("job-1", "Couldn’t reach HushOS."))
        assertEquals("Couldn’t reach HushOS.", record.all().single().reason)
    }

    /*
     * One upload fails while another's Retry takes its own row off the list, each through an instance of its own, as every
     * caller has. The new failure's row stays. Fails if a change can begin from a list another is about to replace.
     */
    @Test
    fun aFailureWhileAnotherRowGoesIsKept() {
        record.record(upload("retried"))
        record.record(upload("older"))
        val failing = Thread { FailedTransfers(File(files, FailedTransfers.FILE)).record(upload("just failed")) }
        FailedTransfers.beforeWrite = {
            FailedTransfers.beforeWrite = null
            failing.start()
            failing.join(500)
        }
        try {
            record.forget("retried")
        } finally {
            FailedTransfers.beforeWrite = null
        }
        failing.join(10_000)
        assertEquals(listOf("older", "just failed"), record.all().map { it.id })
    }

    /*
     * Rows come and go while the list is read over and over: a row that was there all along is in every read. Fails if a
     * read can find the list cut short, as the sweep would then delete the copies of the uploads it names.
     */
    @Test
    fun aReadNeverFindsTheListHalfWritten() {
        record.record(upload("kept"))
        val writing = Thread {
            val other = FailedTransfers(File(files, FailedTransfers.FILE))
            repeat(3_000) { other.record(upload("other")); other.forget("other") }
        }.apply { start() }
        var reads = 0
        var missing = 0
        while (writing.isAlive) { reads++; if (!record.has("kept")) missing++ }
        assertEquals("reads without the row, of $reads", 0, missing)
    }

    /*
     * The list is there and can't be read as another upload fails: that change fails, and what was on the list is still
     * there. Fails if a list that can't be read is taken for an empty one and written over.
     */
    @Test
    fun aListThatCannotBeReadIsNotWrittenOver() {
        val list = File(files, FailedTransfers.FILE)
        record.record(upload("older"))
        assertTrue(list.setReadable(false, false))
        try {
            assertThrows(java.io.IOException::class.java) { record.record(upload("just failed")) }
            assertThrows(java.io.IOException::class.java) { record.forget("older") }
        } finally {
            list.setReadable(true, false)
        }
        assertEquals(listOf("older"), record.all().map { it.id })
    }

    @Test
    fun anUploadWhoseCopyIsGoneAsksForTheFileAgain() {
        record.record(upload("job-1"))
        staged.delete()
        assertTrue(record.all().single().sourceGone())
    }

    @Test
    fun namesAndReasonsWithTabsOrNewlinesSurvive() {
        val odd = upload("job-1").copy(name = "a\tb\nc.txt", reason = "line one\nline two")
        record.record(odd)
        assertEquals(odd, record.all().single())
    }

    @Test
    fun theRecordGoesWithTheAccount() {
        val store = AccountStore(files, File(files, "cache"), File(files, "no_backup"))
        store.claim("alice")
        record.record(upload("job-1"))
        store.claim("bob")
        assertTrue(record.all().isEmpty())
        assertFalse(File(files, FailedTransfers.FILE).exists())
    }
}
