package com.hushos.app.data.vault

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.core.CoreException
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList

/* Files sent in content suite 4, by an account with version 3 keys, through the real vault and core against FakeDrive. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SignedUploadsTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val rename = Reservations.rename
    private val pause = Resumable.pause
    /* A folder and a file in it from before the account had its keys. */
    private lateinit var written: Pair<String, String>

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "signed-uploads-test")
        freshMirror()
        Resumable.pause = {}
        written = server.folder(server.root, "Before").let { it to server.file(it, "Notes.bin", ByteArray(5)) }
        server.upgradeMyKeys()
        server.contentSuites = listOf(3, 4)
    }

    @After
    fun close() {
        Reservations.rename = rename
        Resumable.pause = pause
        server.close()
    }

    private val vault by lazy { Vault.fromShared(app)!!.also { it.listChildren(server.root) } }
    private fun file(size: Int) = File(app.cacheDir, "signed-${System.nanoTime()}.bin").apply { writeBytes(ByteArray(size) { (it * 31).toByte() }) }
    private fun send(file: File, job: String = "a-job", replacing: Opened? = null, progress: (Float) -> Unit = {}) =
        vault.upload(file, "Notes.bin", null, server.root, replacing, job = job, progress = progress)
    private fun files() = server.children(server.root).filter { it.kind == "file" }
    private fun begins() = server.requests.count { it == "POST /api/drive/uploads" }
    private fun line() = Reservations.all(app).single()
    private fun queued() = TransferQueue.upload(app, file(5), "Notes.bin", null, server.root, null).let { it to File(app.filesDir, "queue/$it/content") }

    /* Signed, its bytes refused by the store, the cancel's answer lost, and the server knows nothing of it since. */
    private fun signedAndGone(file: File, job: String = "a-job") {
        server.storeStatus = { method, _ -> if (method == "PUT") 503 else null }
        server.dropReply = { _, path -> path.endsWith("/abort") }
        assertThrows(Exception::class.java) { send(file, job) }
        server.storeStatus = null
        server.dropReply = null
        server.forgetUploads()
    }

    /* A file of one part, and one of three: each is a file in suite 4, its parts taken by the store only as they were told of. */
    @Test
    fun aNewFileIsWrittenInSuiteFour() {
        for (size in listOf(5, (16 shl 20) + 5)) {
            val made = send(file(size), job = "job-$size")
            assertEquals(4u, server.node(made.id).version!!.suite)
        }
        assertEquals(2, files().size)
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app).filter { !it.landed })
    }

    /* The completion's answer never comes, and the server finishes the file by itself: the next try finds it there. */
    @Test
    fun oneThatLandedUnheardIsNotSentAgain() {
        server.dropReply = { _, path -> path.endsWith("/complete") }
        val file = file(5)
        assertThrows(Exception::class.java) { send(file) }
        server.dropReply = null
        assertThrows(Reservations.Landed::class.java) { send(file) }
        assertEquals(1, files().size)
        assertEquals(1, begins())
    }

    /* Signed, finished by the server and deleted for good since: nothing sends it again without the person. */
    @Test
    fun oneThatMayHaveBeenAFileIsNotSentAgain() {
        val file = file(5)
        signedAndGone(file)
        // Nor by another run, however often.
        repeat(2) { assertThrows(Reservations.Unsure::class.java) { send(file) } }
        assertEquals(1, begins())
        assertEquals(0, files().size)
    }

    /* Its row's Retry sends it once more, and nothing that goes on by itself does. */
    @Test
    fun onlyThePersonSendsItOnceMore() {
        androidx.work.testing.WorkManagerTestInitHelper.initializeTestWorkManager(app)
        val (job, copy) = queued()
        signedAndGone(copy, job.toString())
        assertThrows(Reservations.Unsure::class.java) { send(copy, job = job.toString()) }
        val row = com.hushos.app.data.transfers.FailedTransfer(java.util.UUID.randomUUID().toString(), TransferQueue.UPLOAD, "Notes.bin", "Not sent.", 1L,
            file = copy.path, folder = server.root, ledger = job.toString())
        androidx.work.WorkManager.getInstance(app).cancelWorkById(job).result.get()
        // Its notification has no Retry, which would say nothing of it.
        assertTrue(com.hushos.app.data.TransferNotices.canRetry(row))
        assertFalse(com.hushos.app.data.TransferNotices.canRetry(row.copy(reason = com.hushos.app.data.platform.Problems.say(Reservations.Unsure(), "Not sent."))))
        // What goes again by itself, and one that an older notification still offers.
        for (again in listOf({ TransferQueue.retryOutcome(app, row, pressed = false) }, { TransferQueue.retry(app, row) })) {
            again()
            androidx.work.WorkManager.getInstance(app).cancelAllWork().result.get()
            assertThrows(Reservations.Unsure::class.java) { send(copy, job = job.toString()) }
        }
        assertEquals(TransferQueue.Retry.SENT, TransferQueue.retryOutcome(app, row))
        send(copy, job = job.toString())
        assertEquals(2, begins())
        assertEquals(1, files().size)
    }

    /* The person's Retry lets go of none that wasn't looked for: this one may be there. */
    @Test
    fun retryLeavesOneNobodyLookedFor() {
        val file = file(5)
        signedAndGone(file)
        server.falseReply = { _, path -> if (path.endsWith("/versions")) 500 to JSONObject() else null }
        assertThrows(Unreachable::class.java) { send(file) }
        Reservations.sendAnew(app, "a-job")
        assertTrue(line().file!!.mayBeThere)
        assertThrows(Unreachable::class.java) { send(file) }
        assertEquals(1, begins())
    }

    /* Stopped once it was signed, and nobody can say what became of it: why it stopped is what is thrown, and the line stays. */
    @Test
    fun whyItStoppedIsSaidWhateverLettingGoMeets() {
        server.falseReply = { _, path -> if (path.endsWith("/versions")) 500 to JSONObject() else null }
        val stopped = assertThrows(IllegalStateException::class.java) {
            send(file(5)) { done -> if (done == 1f) { server.forgetUploads(); throw IllegalStateException("Stopped.") } }
        }
        assertEquals("Stopped.", stopped.message)
        assertTrue(line().file!!.mayBeThere)
    }

    /* A signed line goes once its time is over and nothing here could send the file again; while its copy waits, it stays. */
    @Test
    fun aLineNobodyCanUseGoesInTheEnd() {
        signedAndGone(file(5))
        val copy = File(app.filesDir, "queue/a-job").apply { mkdirs() }
        val then = line().expiresAt + Reservations.GRACE_MS
        val clock = Reservations.now
        val settle = { Reservations.settleAll(app) { _, _ -> Reservations.Abort.GONE }; Reservations.all(app).size }
        try {
            Reservations.now = { then - 1 }
            copy.deleteRecursively()
            assertEquals(1, settle())
            Reservations.now = { then }
            copy.mkdirs()
            assertEquals(1, settle())
            copy.deleteRecursively()
            assertEquals(0, settle())
        } finally {
            Reservations.now = clock
        }
    }

    /* Stopped as its last byte went, and the server was faster: it is there, and said to be. */
    @Test
    fun oneTheServerFinishedFirstIsThere() {
        val made = send(file(5)) { done -> if (done == 1f) { server.finishSigned(); throw IllegalStateException("Stopped.") } }
        assertEquals(files().single().id, made.id)
        assertTrue(line().landed)
    }

    /* Every byte of it is there and only its end wasn't answered: cancelled while it waits for its next try, it never turns up. */
    @Test
    fun aCancelledOneThatWaitsNeverTurnsUp() {
        androidx.work.testing.WorkManagerTestInitHelper.initializeTestWorkManager(app)
        val (job, copy) = queued()
        server.extraRoutes = { _, segments, _, _ -> if (segments.last() == "complete") 503 to JSONObject().put("code", "unavailable").put("message", "Away.") else null }
        assertThrows(Exception::class.java) { send(copy, job = job.toString()) }
        server.extraRoutes = null
        assertTrue(line().file!!.mayBeThere)
        TransferQueue.cancel(app, job, copy.path).get()
        assertEquals(0, server.finishSigned())
        assertEquals(0, files().size)
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
    }

    /* Stopped while it waits to ask for its end again: it isn't asked for any more, and nothing turns up. */
    @Test
    fun oneStoppedWhileItWaitsIsNotFinished() {
        var stopped = false
        server.extraRoutes = { _, segments, _, _ ->
            if (segments.last() == "complete" && !stopped) 503 to JSONObject().put("code", "unavailable").put("message", "Away.") else null
        }
        Resumable.pause = { stopped = true }
        assertThrows(com.hushos.app.data.transfers.JobStopped::class.java) { send(file(5)) { if (stopped) throw com.hushos.app.data.transfers.JobStopped() } }
        assertTrue(stopped)
        assertEquals(0, files().size)
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
    }

    /* Stopped as the last answer of its run came: let go of there, and not left for a next run that never comes. */
    @Test
    fun oneStoppedAtItsLastTryIsLetGoOf() {
        val asked = java.util.concurrent.atomic.AtomicInteger()
        server.extraRoutes = { _, segments, _, _ ->
            if (segments.last() == "complete") { asked.incrementAndGet(); 503 to JSONObject().put("code", "unavailable").put("message", "Away.") } else null
        }
        assertThrows(Exception::class.java) { send(file(5), job = "one") }
        val last = asked.getAndSet(0)
        assertThrows(com.hushos.app.data.transfers.JobStopped::class.java) { send(file(5), job = "two") { if (asked.get() == last) throw com.hushos.app.data.transfers.JobStopped() } }
        assertEquals("one", line().job)
    }

    /* Stopped while its begin was on its way: the part, with which the server could finish it, never leaves. */
    @Test
    fun oneStoppedAsItBeginsIsNeverSent() {
        val puts = java.util.concurrent.atomic.AtomicInteger()
        server.storeStatus = { method, _ -> if (method == "PUT") puts.incrementAndGet(); null }
        assertThrows(com.hushos.app.data.transfers.JobStopped::class.java) { send(file(5)) { if (begins() > 0) throw com.hushos.app.data.transfers.JobStopped() } }
        assertEquals(0, puts.get())
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
    }

    /* An answer to its end that doesn't say that it is a file counts for nothing: it stays noted, and its copy is kept. */
    @Test
    fun anEndThatSaysNothingIsNone() {
        server.extraRoutes = { _, segments, _, _ -> if (segments.last() == "complete") 200 to JSONObject() else null }
        // Asked again by a later run, like any end that wasn't answered.
        assertThrows(Unreachable::class.java) { send(file(5)) }
        assertFalse(Reservations.landed(app, "a-job"))
        assertEquals(0, files().size)
    }

    /* A new version that landed unheard is this job's own: its next run finds that, and doesn't take it for somebody else's. */
    @Test
    fun aNewVersionThatLandedUnheardIsItsOwn() {
        val (folder, id) = written
        val copy = File(app.filesDir, "queue/a-job/content").apply { parentFile!!.mkdirs(); writeBytes(ByteArray(9)) }
        fun run() = TransferQueue.runUpload(app, Vault.fromShared(app)!!, "a-job", copy, "Notes.bin", null, folder, id, null,
            com.hushos.app.data.transfers.SaveRecord.beside(copy), pause = {}, waiting = {}, progress = {})
        server.extraRoutes = { _, segments, _, _ -> if (segments.last() == "complete") 503 to JSONObject().put("code", "unavailable").put("message", "Away.") else null }
        assertThrows(Exception::class.java) { run() }
        server.extraRoutes = null
        assertEquals(1, server.finishSigned())
        server.forgetUploads()
        assertThrows(Reservations.Landed::class.java) { run() }
        assertEquals(1, begins())
    }

    /* The phone couldn't note it, and nobody answered that it is let go of: the job comes again, and lets go of it then. */
    @Test
    fun oneThatCouldntBeNotedIsLetGoOfLater() {
        server.dropReply = { _, path ->
            if (path.endsWith("/uploads")) Reservations.rename = { _, _ -> false }
            path.endsWith("/abort")
        }
        assertThrows(Unreachable::class.java) { send(file(5)) }
        server.dropReply = null
        assertThrows(com.hushos.app.data.drive.PhoneFull::class.java) { send(file(5)) }
        assertEquals(0, server.finishSigned())
        assertEquals(0, files().size)
    }

    /* A family manager's pause at its end is waited out: the file's bytes go once. */
    @Test
    fun aPauseAtItsEndIsWaitedOut() {
        val asked = java.util.concurrent.atomic.AtomicInteger()
        server.extraRoutes = { _, segments, _, _ ->
            if (segments.last() == "complete" && asked.incrementAndGet() <= 2) 403 to JSONObject().put("code", "held").put("message", "Paused.") else null
        }
        send(file(5))
        assertEquals(3, asked.get())
        assertEquals(1, begins())
    }

    /* Its folder got new keys on the way: let go of, and for the run to wait for them and send it again. */
    @Test
    fun newKeysOnTheWayAreWaitedFor() {
        server.beforeAnswer = { _, path -> if (path.endsWith("/complete")) server.node(server.root).keyEpoch++ }
        assertThrows(com.hushos.app.data.drive.KeyChangeConflict::class.java) { send(file(5)) }
        assertEquals(0, files().size)
    }

    /* A new version: the file keeps its id, and its name is signed again with both halves. */
    @Test
    fun aNewVersionIsWrittenInSuiteFour() {
        val (folder, id) = written
        val first = vault.listChildren(folder).single { it.id == id }
        val made = vault.upload(file(9), "Notes.bin", null, folder, first, job = "a-job")
        assertEquals(id, made.id)
        assertEquals(4u, server.node(id).version!!.suite)
        assertEquals(9L, vault.item(vault.workspaceId, id)!!.metadata.size?.toLong())
        assertEquals(1, server.children(folder).size)
    }

    /* Many files ask the server once what it takes; one it refused has it asked before the next. */
    @Test
    fun whatTheServerTakesIsAskedOnceInAWhile() {
        val asks = { server.requests.count { it.endsWith("/drive/capabilities") } }
        send(file(5), job = "one")
        send(file(5), job = "two")
        assertEquals(1, asks())
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.last() == "uploads") 409 to JSONObject().put("code", "unsupported").put("message", "Update HushOS to upload.") else null
        }
        assertThrows(Exception::class.java) { send(file(5), job = "three") }
        server.extraRoutes = null
        send(file(5), job = "four")
        assertEquals(2, asks())
    }

    /* Keys before version 3 write as they did, whatever the server takes: suite 3, nothing more asked, no second half. */
    @Test
    fun earlierKeysWriteAsBefore() {
        server.close()
        val before = FakeDrive()
        try {
            FamilyFixture.signIn(before, "signed-uploads-before")
            freshMirror()
            before.contentSuites = listOf(3, 4)
            val own = Vault.fromShared(app)!!.also { it.listChildren(before.root) }
            own.upload(file(5), "Notes.bin", null, before.root, null, job = "a-job")
            assertTrue(before.requests.none { it.endsWith("/drive/capabilities") })
            val begun = before.begins.single()
            assertEquals(3, begun.getInt("contentSuite"))
            assertTrue(!begun.has("halves") && !begun.has("parts"))
        } finally {
            before.close()
        }
    }

    /* Where the phone can't write down that the file may be there, the signature doesn't leave it. */
    @Test
    fun nothingIsSignedThatCantBeNoted() {
        val signed = CopyOnWriteArrayList<JSONObject>()
        val unsigned = CopyOnWriteArrayList<JSONObject>()
        server.extraRoutes = { method, segments, _, body ->
            if (method == "POST" && segments.lastOrNull() == "parts") {
                (if (body.has("versionSignature")) signed else unsigned).add(body)
                // The disk is full from the second part on.
                Reservations.rename = { _, _ -> false }
            }
            null
        }
        assertThrows(com.hushos.app.data.drive.PhoneFull::class.java) { send(file((16 shl 20) + 5)) }
        assertEquals(1, unsigned.size)
        assertEquals(0, signed.size)
        assertEquals(0, server.finishSigned())
        assertEquals(0, files().size)
    }

    /* Version 3 keys at a server that doesn't take suite 4, or can't be asked: nothing is sent, in no suite. */
    @Test
    fun itNeverFallsBackToSuiteThree() {
        server.contentSuites = listOf(3)
        assertThrows(CoreException::class.java) { send(file(5)) }
        server.contentSuites = null
        assertThrows(CoreException::class.java) { send(file(5)) }
        server.beforeAnswer = { _, path -> if (path.endsWith("/capabilities")) throw java.io.IOException("No line.") }
        assertThrows(Unreachable::class.java) { send(file(5)) }
        assertTrue(files().isEmpty() && begins() == 0)
    }
}
