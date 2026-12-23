package com.hushos.app.data.transfers

import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferNotices
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.freshMirror
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * What becomes of an upload's copy on the phone once its job is missing: TransferQueue.upload leaves the disk as it does on a
 * phone, WorkManager forgets everything (its jobs never written, or pruned), and the next start's sweep finds the copies.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WaitingCopiesTest {
    private val server = FakeDrive()
    private val trips = server.folder(server.root, "Trips")
    private val app get() = RuntimeEnvironment.getApplication()
    private val queue get() = File(app.filesDir, "queue")

    @Before
    fun signIn() {
        Resumable.pause = {}
        FamilyFixture.signIn(server, "waiting-copies-test")
        freshMirror()
        restarted()
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /* The process ends and starts again, and WorkManager has no job of it. */
    private fun restarted() {
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(Executors.newSingleThreadExecutor())
            .setTaskExecutor(SynchronousExecutor()).build())
        WaitingCopies.forgetClaims()
    }

    private fun queued(name: String = "Notes.txt", folder: String = trips): File {
        val staged = File(app.cacheDir, "staged-${System.nanoTime()}").apply { writeText("packing list") }
        return File(queue, TransferQueue.upload(app, staged, name, "text/plain", folder, null).toString())
    }

    /* As 1.16.0 left one: the copy and its name, and nothing of where it goes. */
    private fun queuedByAnEarlierVersion(): File = queued("Beach.jpg").also { File(it, WaitingCopies.NOTE).delete() }

    private fun sweep() = TransferQueue.sweep(app, jobs())
    private fun jobs() = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get()
    private fun waiting() = jobs().filter { !it.state.isFinished }.map { it.id }
    private fun rows() = FailedTransfers.of(app).all()
    private fun names(folder: String) = server.children(folder).map { server.record(it.id).name }
    private fun begins() = server.requests.count { it == "POST /api/drive/uploads" }

    /* Lets `job` run on the test WorkManager until it is in one of `states`. */
    private fun run(job: UUID, vararg states: WorkInfo.State) {
        WorkManagerTestInitHelper.getTestDriver(app)!!.setAllConstraintsMet(job)
        val until = System.currentTimeMillis() + 15_000
        while (true) {
            val info = WorkManager.getInstance(app).getWorkInfoById(job).get()!!
            if (info.state in states && (info.state.isFinished || info.runAttemptCount > 0)) return
            if (System.currentTimeMillis() > until) throw AssertionError("the job is $info")
            Thread.sleep(20)
        }
    }

    /*
     * The phone dies before WorkManager has the job of a file just picked. Fails if its copy is deleted, if two looks at the
     * queue send it twice, or if it goes anywhere but the folder it was picked for.
     */
    @Test
    fun aCopyWhoseJobWasNeverWrittenGoesWhereItWasMeantToOnce() {
        val dir = queued()
        restarted()
        sweep()
        // One that read WorkManager's list before the first gave the copy its job.
        TransferQueue.sweep(app, emptyList())
        run(waiting().single(), WorkInfo.State.SUCCEEDED)
        assertEquals(listOf("Notes.txt"), names(trips))
        assertFalse(dir.exists())
        assertEquals(emptyList<FailedTransfer>(), rows())
    }

    /*
     * An upload arrives, its answer is lost, and with it the job. Fails if the file is sent again, or said to have failed.
     */
    @Test
    fun aCopyWhoseUploadArrivedIsNotSentAgain() {
        queued()
        server.dropReply = { method, path -> method == "POST" && path.endsWith("/complete") }
        run(waiting().single(), WorkInfo.State.ENQUEUED)
        server.dropReply = null
        assertEquals("it arrived", listOf("Notes.txt"), names(trips))
        val before = begins()
        restarted()
        sweep()
        run(waiting().single(), WorkInfo.State.SUCCEEDED)
        assertEquals("sent again", before, begins())
        assertEquals(listOf("Notes.txt"), names(trips))
        assertEquals(emptyList<FailedTransfer>(), rows())
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
    }

    /*
     * The phone dies between an upload's landing and its copy's deletion. Fails if the copy gets a job or a row, or stays, or
     * if the ledger keeps the landing for good.
     */
    @Test
    fun aLandedUploadsCopyGoesWithoutAJobOrARow() {
        val dir = queued()
        val upload = "00000000-0000-4000-8000-0000000000bb"
        Reservations.reserved(app, upload, server.root, dir.name, System.currentTimeMillis(), null)
        Reservations.idle(upload)
        Reservations.completed(app, upload)
        restarted()
        sweep()
        assertFalse(dir.exists())
        assertEquals(emptyList<UUID>(), waiting())
        assertEquals(emptyList<FailedTransfer>(), rows())
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
    }

    /* The phone loses power with half a copy on the disk. Fails if that half is sent as the file, or goes without a word. */
    @Test
    fun aCopyCutShortIsNeverSentAndIsSaid() {
        val dir = queued()
        File(dir, WaitingCopies.COPY).writeText("packing")
        restarted()
        sweep()
        assertEquals(emptyList<UUID>(), waiting())
        val row = rows().single()
        assertEquals("Notes.txt" to true, row.name to row.sourceGone())
        assertFalse(dir.exists())
    }

    /* A copy of an account that isn't here any more. Fails if it is sent into the account signed in now, or shown to it. */
    @Test
    fun anotherAccountsCopyIsNeitherSentNorShown() {
        val dir = queued()
        WaitingCopies.write(dir, WaitingCopies.note(dir)!!.copy(account = "account:somebody-else"))
        restarted()
        sweep()
        assertEquals(emptyList<UUID>(), waiting())
        assertEquals(emptyList<FailedTransfer>(), rows())
        assertFalse(dir.exists())
    }

    /*
     * An upload is cancelled, and a failed one dismissed, on a disk that lets go of neither copy before the phone dies. Fails
     * if one of them is sent or listed at the next start.
     */
    @Test
    fun aCancelledAndADismissedUploadDoNotComeBack() {
        val cancelled = queued()
        val dismissed = queued("Menu.txt")
        listOf(cancelled, dismissed).forEach { assertTrue(it.setWritable(false)) }
        try {
            TransferQueue.cancel(app, UUID.fromString(cancelled.name), File(cancelled, WaitingCopies.COPY).path).get()
            val failed = FailedTransfer(dismissed.name, TransferQueue.UPLOAD, "Menu.txt", "Couldn’t reach HushOS.", 1L, File(dismissed, WaitingCopies.COPY).path, "text/plain", trips)
            FailedTransfers.of(app).record(failed)
            TransferQueue.dismiss(app, failed)
            assertEquals("both copies are still on the disk", 2, queue.listFiles()!!.count { File(it, WaitingCopies.COPY).isFile })
            restarted()
            sweep()
            assertEquals(emptyList<UUID>(), waiting())
            assertEquals(emptyList<FailedTransfer>(), rows())
        } finally {
            queue.listFiles()!!.forEach { it.setWritable(true) }
        }
        sweep()
        assertEquals("what was left goes at the next look", 0, queue.list()!!.size)
    }

    /*
     * A copy 1.16.0 left behind says nothing of its folder. Fails if it is deleted, sent anywhere unasked, or offered a Retry
     * where nobody knows the account's own files (a notification).
     */
    @Test
    fun aCopyOfAnEarlierVersionWaitsForARetry() {
        val dir = queuedByAnEarlierVersion()
        restarted()
        sweep()
        assertEquals(emptyList<UUID>(), waiting())
        val row = rows().single()
        assertEquals(listOf("Beach.jpg", TransferQueue.NO_FOLDER, dir.name), listOf(row.name, row.reason, row.ledgerKey))
        assertFalse(TransferNotices.canRetry(row))
        assertTrue(TransferQueue.retry(app, row.copy(folder = server.root)))
        run(waiting().single(), WorkInfo.State.SUCCEEDED)
        assertEquals(1, names(server.root).count { it == "Beach.jpg" })
        assertEquals(emptyList<FailedTransfer>(), rows())
    }

    /*
     * The folder went while the copy waited, on another device: the upload ends with a row. Fails if it is tried again for
     * ever, if the file lands anywhere unasked, or if its Retry can't save it in Files.
     */
    @Test
    fun aCopyWhoseFolderIsGoneIsSavedInFilesOnlyByItsRetry() {
        val gone = server.folder(server.root, "Plans")
        val dir = queued(folder = gone)
        server.bury(gone)
        restarted()
        sweep()
        run(waiting().single(), WorkInfo.State.FAILED)
        assertEquals(0, begins())
        assertTrue("its copy is kept", File(dir, WaitingCopies.COPY).isFile)
        val row = rows().single()
        assertEquals(TransferQueue.FOLDER_GONE, row.reason)
        assertEquals("the row says the file is what's gone", TransferQueue.FOLDER_GONE, TransferQueue.reasonWords(row.reason))
        assertFalse("the notification's Retry doesn't know your folder", TransferNotices.canRetry(row))
        assertTrue(TransferQueue.retry(app, row.copy(folder = server.root)))
        run(waiting().single(), WorkInfo.State.SUCCEEDED)
        assertEquals(1, names(server.root).count { it == "Notes.txt" })
    }

    /*
     * A file arrived in a folder without the phone hearing of it, and went with that folder. Fails if its Retry into Files takes
     * that for having sent it: the copy here would go, and the file be nowhere.
     */
    @Test
    fun aFileRetriedIntoFilesIsSentThoughAnEarlierTryArrived() {
        val gone = server.folder(server.root, "Plans")
        val dir = queued(folder = gone)
        server.dropReply = { method, path -> method == "POST" && path.endsWith("/complete") }
        run(waiting().single(), WorkInfo.State.ENQUEUED)
        server.dropReply = null
        assertEquals("it arrived", listOf("Notes.txt"), names(gone))
        server.bury(gone)
        restarted()
        assertTrue(TransferQueue.retry(app, FailedTransfer(dir.name, TransferQueue.UPLOAD, "Notes.txt", TransferQueue.FOLDER_GONE, 0, File(dir, WaitingCopies.COPY).path,
            "text/plain", server.root)))
        run(waiting().single(), WorkInfo.State.SUCCEEDED)
        assertEquals(1, names(server.root).count { it == "Notes.txt" })
    }

    /* The disk refuses `file` while `body` runs: something is in its way that no write replaces. */
    private fun refusing(file: File, body: () -> Unit) {
        assertTrue(file.mkdirs())
        try { body() } finally { assertTrue(file.delete()) }
    }

    private val rowsWritten get() = File(app.filesDir, FailedTransfers.STAGED)

    /*
     * The disk refuses the note of a picked file being queued, then the row that says so, then lets both be written. Fails if
     * the copy goes though nothing was queued, or the place kept for the file goes before its row is there.
     */
    @Test
    fun aFileTheDiskRefusesToQueueIsNeverGoneUnsaid() {
        val (id, account) = UUID.randomUUID() to Reservations.generation
        val session = com.hushos.app.data.drive.Shared.session(app)
        assertTrue(TransferQueue.expect(app, id, "Notes.txt", trips, null, null, session, account))
        val staged = File(app.cacheDir, "staged-note").apply { writeText("packing list") }
        refusing(File(queue, "$id/${WaitingCopies.NOTE}.next")) {
            org.junit.Assert.assertThrows(TransferQueue.NotQueued::class.java) { TransferQueue.upload(app, staged, "Notes.txt", "text/plain", trips, null, id = id) }
        }
        assertEquals("packing list" to emptyList<UUID>(), staged.readText() to waiting())
        refusing(rowsWritten) {
            assertFalse("said to have a row", TransferQueue.notAdded(app, id, "Notes.txt", account))
            sweep()
        }
        assertEquals(emptyList<FailedTransfer>(), rows())
        sweep()
        assertEquals("Notes.txt" to true, rows().single().let { it.name to it.sourceGone() })
        assertEquals(0, queue.list()!!.size)
    }

    /* A note is there and can't be read for now. Fails if its copy is taken for one that says nothing of its folder. */
    @Test
    fun aNoteThatCantBeReadIsReadLater() {
        val note = File(queued(), WaitingCopies.NOTE)
        restarted()
        assertTrue(note.setReadable(false, false))
        try { sweep() } finally { note.setReadable(true, false) }
        assertEquals(emptyList<FailedTransfer>() to emptyList<UUID>(), rows() to waiting())
        sweep()
        run(waiting().single(), WorkInfo.State.SUCCEEDED)
        assertEquals(listOf("Notes.txt"), names(trips))
    }

    /*
     * One upload landed, one is cancelled and a failed one dismissed, on a disk that lets go of neither a copy nor its
     * folder's name. Fails if one of them is sent again, or what says it is over goes before its copy; or if the cancelled
     * one, its row refused by the disk too, is sent by a look before or after a restart, or offers a Retry once it has a row.
     */
    @Test
    fun aCopyTheDiskKeepsKeepsWhatSaysItIsOver() {
        val (landed, cancelled, dismissed) = listOf("Landed.txt", "Cancelled.txt", "Dismissed.txt").map(::queued)
        val upload = "00000000-0000-4000-8000-0000000000bb"
        Reservations.reserved(app, upload, server.root, landed.name, System.currentTimeMillis(), null)
        Reservations.idle(upload)
        Reservations.completed(app, upload)
        val failed = FailedTransfer(dismissed.name, TransferQueue.UPLOAD, "Dismissed.txt", "Couldn’t reach HushOS.", 1L, File(dismissed, WaitingCopies.COPY).path, "text/plain", trips)
        FailedTransfers.of(app).record(failed)
        val locked = listOf(landed, cancelled, dismissed, queue)
        locked.forEach { assertTrue(it.setWritable(false)) }
        try {
            TransferQueue.cancel(app, UUID.fromString(cancelled.name), File(cancelled, WaitingCopies.COPY).path).get()
            TransferQueue.dismiss(app, failed)
            restarted()
            repeat(2) { sweep() }
            assertEquals(emptyList<UUID>(), waiting())
            assertEquals(listOf("Cancelled.txt", "Dismissed.txt"), rows().map { it.name }.sorted())
            assertTrue(Reservations.landed(app, landed.name))
            val row = rows().single { it.name == "Cancelled.txt" }
            assertFalse(TransferNotices.canRetry(row))
            assertFalse("a cancelled upload was sent", TransferQueue.retry(app, row.copy(folder = trips, file = File(dismissed, WaitingCopies.COPY).path)))
        } finally {
            locked.forEach { it.setWritable(true) }
        }
        val unsaid = queued("Unsaid.txt")
        val shut = listOf(unsaid, queue)
        shut.forEach { assertTrue(it.setWritable(false)) }
        try {
            refusing(rowsWritten) { TransferQueue.cancel(app, UUID.fromString(unsaid.name), File(unsaid, WaitingCopies.COPY).path).get() }
            TransferQueue.sweep(app, emptyList())
            assertEquals("held", listOf("Cancelled.txt", "Dismissed.txt") to emptyList<UUID>(), rows().map { it.name }.sorted() to waiting())
            restarted()
            sweep()
            assertEquals(emptyList<UUID>(), waiting())
            assertTrue("never offered again", rows().single { it.name == "Unsaid.txt" }.sourceGone())
        } finally {
            shut.forEach { it.setWritable(true) }
        }
        sweep()
        rows().forEach { TransferQueue.dismiss(app, it) }
        sweep()
        assertEquals(Triple(0, emptyList<FailedTransfer>(), emptyList<Reservations.Record>()), Triple(queue.list()!!.size, rows(), Reservations.all(app)))
    }

    /*
     * Photos taken in the app whose screen went before the queue had them, one still held by its screen and one just written.
     * Fails if the first is gone without a row or can't be sent from it, or if either of the others is taken from its screen.
     */
    @Test
    fun aPhotoNobodyHoldsAnyMoreGetsARow() {
        val taken = TransferQueue.taken(app).apply { mkdirs() }
        val (left, held, fresh) = listOf("Left.jpg", "Held.jpg", "Fresh.jpg").map { File(taken, it).apply { writeText("sea") } }
        listOf(left, held).forEach { assertTrue(it.setLastModified(1_000L)) }
        WaitingCopies.claim(held)
        queue.mkdirs()
        assertTrue(queue.setWritable(false))
        try { sweep() } finally { queue.setWritable(true) }
        assertTrue("no room for it yet", left.isFile)
        sweep()
        assertEquals(listOf("Fresh.jpg", "Held.jpg"), taken.list()!!.sorted())
        val row = rows().single()
        assertEquals(Triple("Left.jpg", TransferQueue.NO_FOLDER, "sea"), Triple(row.name, row.reason, File(row.file!!).readText()))
        assertTrue(fresh.isFile)
    }

    /*
     * The disk lets go of nothing in the photos' folder, so one stays there once the queue has it. Fails if a later look takes
     * it in again, if it stays once it can go, or if a look at the queue asks for the next one.
     */
    @Test
    fun aPhotoTheDiskKeepsIsTakenInOnce() {
        val photo = TransferQueue.capture(app, "Left.jpg").apply { parentFile!!.mkdirs(); writeText("sea"); assertTrue(setLastModified(1_000L)) }
        val looks = FailedTransfers.changes.value
        val locked = listOf(photo, photo.parentFile!!)
        locked.forEach { assertTrue(it.setWritable(false)) }
        try { repeat(3) { sweep() } } finally { locked.forEach { it.setWritable(true) } }
        assertEquals(listOf("Left.jpg") to 1, rows().map { it.name } to queue.list()!!.size)
        assertEquals(looks, FailedTransfers.changes.value)
        assertEquals("sea", photo.readText())
        assertTrue(photo.setLastModified(System.currentTimeMillis()))
        sweep()
        assertEquals(Triple(false, listOf("Left.jpg"), 1), Triple(photo.exists(), rows().map { it.name }, queue.list()!!.size))
    }
}
