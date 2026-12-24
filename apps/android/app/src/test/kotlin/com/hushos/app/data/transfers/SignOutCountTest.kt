package com.hushos.app.data.transfers

import androidx.work.Configuration
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.freshMirror
import java.io.File
import java.util.concurrent.Executors
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/* How many files the sign-out question says will be lost (TransferQueue.unsent): each one that is nowhere else, once. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SignOutCountTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "sign-out-count-test")
        freshMirror()
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(Executors.newSingleThreadExecutor())
            .setTaskExecutor(SynchronousExecutor()).build())
        WaitingCopies.forgetClaims()
        assertEquals("nothing is left of another test", 0, TransferQueue.unsent(app))
    }

    @After
    fun close() = server.close()

    private fun queued(): File {
        val staged = File(app.cacheDir, "staged-${System.nanoTime()}").apply { writeText("packing list") }
        return File(app.filesDir, "queue/${TransferQueue.upload(app, staged, "Notes.txt", "text/plain", server.root, null)}")
    }

    private fun photo(suffix: String = ""): File =
        File(TransferQueue.capture(app, "Photo.jpg").path + suffix).apply { parentFile!!.mkdirs(); writeText("a photo") }

    private fun target(node: String) = WriteBacks.Target("w-count", node, "Budget.txt", "text/plain", server.root)
    private fun edit(node: String) = WriteBacks.personalEdit(app, target(node), null).apply { writeText("an edit") }

    @Test
    fun aQueuedFileCountsUntilItIsUploadedOrRemoved() {
        val (waiting, landed, removed) = List(3) { queued() }
        assertEquals(3, TransferQueue.unsent(app))
        // Landed, and the phone stopped the app before its copy went.
        assertTrue(LandedJobs.of(app).mark(landed.name))
        // Removed, and the disk has let go of its name only.
        assertTrue(WaitingCopies.retire(removed) != null)
        assertTrue(File(waiting, WaitingCopies.COPY).isFile)
        assertEquals(1, TransferQueue.unsent(app))
    }

    @Test
    fun aPhotoCountsOnceWhetherQueuedOrNot() {
        val taken = photo()
        // Half a copy: its original is still there.
        photo(TransferQueue.PART)
        assertEquals(1, TransferQueue.unsent(app))
        // Queued, and the phone stopped the app before the photo itself went.
        val dir = File(app.filesDir, "queue/${TransferQueue.captureJob(taken)}").apply { mkdirs() }
        taken.copyTo(File(dir, WaitingCopies.COPY))
        assertEquals(1, TransferQueue.unsent(app))
    }

    @Test
    fun aFileSavedTwiceInAnotherAppCountsOnce() {
        assertTrue(WriteBacks.save(app, Reservations.generation, target("n-one"), edit("n-one")) != null)
        assertEquals("kept in its slot", 1, TransferQueue.unsent(app))
        // Closed on a full phone: not in the slot, on the disk all the same.
        WriteBacks.close(edit("n-one"), 9)
        assertEquals("the same file again", 1, TransferQueue.unsent(app))
        WriteBacks.close(edit("n-two"), 1)
        assertEquals("another file", 2, TransferQueue.unsent(app))
        // One still open in the other app holds no save yet.
        val open = edit("n-three")
        assertEquals(2, TransferQueue.unsent(app))
        // Its close failed at every step, and a row holds it under the name it had.
        assertTrue(TransferQueue.stagingFailed(app, target("n-three"), open, Exception("The save wasn't kept."), Reservations.generation, 1))
        assertEquals(3, TransferQueue.unsent(app))
    }

    /* The slot's numbers can't be read, so its save was taken out of it (`rescued-<id>`), and later a closed one of the same file was set aside. */
    @Test
    fun aSaveTakenOutOfItsSlotStillCountsOnce() {
        val slot = WriteBacks.slotOf("w-count", "n-one")
        fun rebuilt() {
            File(app.filesDir, "${WriteBacks.NUMBERS}/$slot").writeText("not the numbers")
            WriteBacks.forgetReservedHere()
            TransferQueue.reconcileEdits(app, startup = true)
        }
        assertTrue(WriteBacks.save(app, Reservations.generation, target("n-one"), edit("n-one")) != null)
        rebuilt()
        assertEquals("in no slot any more", 0, WriteBacks.dir(app, slot).listFiles().orEmpty().count { it.name.endsWith(".bin") })
        assertEquals(1, TransferQueue.unsent(app))
        // The phone stopped the app before its row was written.
        FailedTransfers.of(app).forgetWhere { true }
        assertEquals(1, TransferQueue.unsent(app))
        WriteBacks.close(edit("n-one"), 9)
        assertEquals("the same file again", 1, TransferQueue.unsent(app))
    }

    /* A save in its slot whose numbers, or whose own description, can't be read. Fails if that is taken for no save. */
    @Test
    fun aSlotThatCannotBeReadIsNotNothing() {
        val slot = WriteBacks.slotOf("w-count", "n-one")
        assertTrue(WriteBacks.save(app, Reservations.generation, target("n-one"), edit("n-one")) != null)
        val numbers = File(app.filesDir, "${WriteBacks.NUMBERS}/$slot")
        val said = numbers.readText()
        numbers.writeText("not the numbers")
        assertThrows(java.io.IOException::class.java) { TransferQueue.unsent(app) }
        numbers.writeText(said)
        assertEquals(1, TransferQueue.unsent(app))
        val notes = WriteBacks.dir(app, slot).listFiles().orEmpty().filter { it.name.endsWith(".json") }
        assertTrue(notes.isNotEmpty())
        notes.forEach { it.writeText("{") }
        assertThrows(java.io.IOException::class.java) { TransferQueue.unsent(app) }
        // Over, and only not tidied yet.
        numbers.writeText("9 9 0")
        assertEquals(0, TransferQueue.unsent(app))
    }

    /* A disk that doesn't say what is there. Fails if that is taken for nothing to lose. */
    @Test
    fun whatCannotBeCountedIsNotNothing() {
        queued()
        val places = listOf("queue", TransferQueue.TAKEN, WriteBacks.EDITS).map { File(app.filesDir, it).apply { mkdirs() } }
        for (place in places) {
            assertTrue(place.setReadable(false))
            try { assertThrows(place.name, java.io.IOException::class.java) { TransferQueue.unsent(app) } } finally { place.setReadable(true) }
        }
        assertEquals(1, TransferQueue.unsent(app))
        assertEquals(listOf("Files that haven’t been uploaded will be lost.", null, "1 file that hasn’t been uploaded will be lost."),
            listOf(null, 0, 1).map { com.hushos.app.ui.account.UnsentFiles(it).words })
    }
}
