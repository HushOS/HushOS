package com.hushos.app.data.transfers

import com.hushos.app.UnconfinedScopes
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferNotices
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.UploadWorker
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.sync
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyGuardKept
import com.hushos.app.data.vault.oweFamilyGuard
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID

/*
 * The upload worker itself (UploadWorker, through WorkManager's test executor and driver) against FakeDrive with a family:
 * how a job starts (a landed row ends it before its file is looked at; an unreadable ledger retries), how it ends (landed is
 * a success; a removal ends the family's other jobs, then its own, settling through the ledger; a clean landing leaves no
 * landed row), and a Retry's real enqueue that takes the failed job's reservation over.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class UploadWorkerTest {
    /* Every unconfined scope this test made ends with it (UnconfinedScopes). */
    @After
    fun cancelUnconfinedScopes() = UnconfinedScopes.cancelAll()

    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val app get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        // A completion whose answer is lost is asked for again at once here: how long it waits is UploadFinishTest's.
        Resumable.pause = {}
        FamilyFixture.signIn(server, "upload-worker-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build())
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        File(app.filesDir, Reservations.FILE).setReadable(true)
        Reservations.forgetHeld()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private val familyOf get() = TransferQueue.Family(family.groupId, family.workspaceId)

    /* A queued upload's copy, where TransferQueue.upload moves it: its job's own folder in the queue. */
    private fun staged(id: UUID): File = File(app.filesDir, "queue/$id/content").apply { parentFile!!.mkdirs(); writeText("packing list") }

    /* The job as WorkManager would start it: its id, input and tags from the request TransferQueue queues. */
    private fun worker(id: UUID, file: File): UploadWorker {
        val request = TransferQueue.uploadRequest(id, file, "text/plain", family.rootId, null, familyOf, session = TransferQueue.accountTag(Shared.session(app)!!))
        JobNames.of(app).put(id.toString(), "Notes.txt")
        return TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
    }

    private fun run(worker: UploadWorker): ListenableWorker.Result = runBlocking { worker.doWork() }
    /* A queued job run to its failure, which WorkManager then has heard of: until it has, a Retry leaves the file to that job. */
    private fun runToItsFailure(id: UUID) {
        assertTrue(run(queuedWorker(id)) is ListenableWorker.Result.Failure)
        WorkManager.getInstance(app).cancelWorkById(id).result.get()
    }

    /*
     * The server serves this version no more while a file waits to go up: it waits for the update with its copy, which may be the
     * only one, and goes up once the server answers again. Fails if the refusal ends it, if it says anything of its own, if it is
     * sent while the server still refuses, or if the panel's look at the old job lists it a second time.
     */
    @Test
    fun anUploadTheServerIsTooNewForWaitsForTheUpdate() {
        com.hushos.app.data.platform.AppUpdate.load(app)
        val session = Shared.session(app)!!
        val id = UUID.randomUUID()
        val file = staged(id)
        val request = TransferQueue.uploadRequest(id, file, "text/plain", server.root, null, session = TransferQueue.accountTag(session))
        JobNames.of(app).put(id.toString(), "Notes.txt")
        val worker = TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
        server.tooOld = true
        run(worker)
        TransferQueue.goOn(app)
        assertTrue("its copy is kept", file.exists())
        assertEquals(listOf(id.toString() to com.hushos.app.data.platform.Problems.UPDATE), FailedTransfers.of(app).all().map { it.id to it.reason })

        server.tooOld = false
        com.hushos.app.data.platform.AppUpdate.ask(session.origin)
        TransferQueue.goOn(app)
        assertTrue("its copy goes along", file.exists())
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        val again = WorkManager.getInstance(app).getWorkInfosByTag("ledger:$id").get().single()
        val old = WorkInfo(id, WorkInfo.State.FAILED, request.tags, androidx.work.workDataOf("message" to com.hushos.app.data.platform.Problems.UPDATE))
        fun looked(vararg jobs: WorkInfo) = TransferQueue.recordUnrecordedFailures(app, jobs.toList(), emptySet(), Reservations.generation) { "Notes.txt" }
        looked(old, again)
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        looked(old)
        assertEquals("a list from before the new job made a row again", emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
    }

    /* What waits for the update, `n` files' rows as their uploads left them. */
    private fun waitingForTheUpdate(n: Int, kind: String = TransferQueue.UPLOAD): List<FailedTransfer> = List(n) {
        val id = UUID.randomUUID()
        FailedTransfer(id.toString(), kind, "Notes $it.txt", com.hushos.app.data.platform.Problems.UPDATE, 1L, staged(id).path, "text/plain", server.root,
            node = family.rootId.takeIf { kind == TransferQueue.KEEP }, waits = kind == TransferQueue.UPLOAD).also(FailedTransfers.of(app)::record)
    }
    private fun jobs(row: FailedTransfer) = WorkManager.getInstance(app).getWorkInfosByTag("ledger:${row.ledgerKey}").get()

    /*
     * The process dies after a waiting file has its new job and before its row is gone. Fails if the app's next look at what
     * waits, or a press on Retry, sends the file a second time, or if the row stays beside the job.
     */
    @Test
    fun aFileThatHasItsNewJobIsNotSentTwice() {
        for (again in listOf<(FailedTransfer) -> Unit>({ TransferQueue.goOn(app) }, { assertTrue(TransferQueue.retry(app, it)) })) {
            val row = waitingForTheUpdate(1).single()
            WorkManager.getInstance(app).enqueue(TransferQueue.uploadRequest(UUID.randomUUID(), File(row.file!!), row.mime, row.folder!!, null,
                ledger = row.ledgerKey, session = TransferQueue.accountTag(Shared.session(app)!!)))
            again(row)
            assertEquals(1, jobs(row).size)
            assertFalse(FailedTransfers.of(app).has(row.id))
            FailedTransfers.of(app).record(row)
            TransferQueue.recordUnrecordedFailures(app, jobs(row), emptySet(), Reservations.generation) { row.name }
            assertFalse("a row beside its job", FailedTransfers.of(app).has(row.id))
        }
    }

    /*
     * The process dies after a waiting file has its new job and before its row is gone, and that job fails for a reason of its own:
     * with its row written, or, on a full disk, without. Fails if what waited goes on beside or after it without the person, if the
     * copy has two rows or none, or if a Retry then sends nothing.
     */
    @Test
    fun aFileWhoseNewJobFailedWaitsForThePerson() {
        val account = TransferQueue.accountTag(Shared.session(app)!!)
        for (written in listOf(true, false)) {
            val row = waitingForTheUpdate(1).single()
            val request = TransferQueue.uploadRequest(UUID.randomUUID(), File(row.file!!), row.mime, UUID.randomUUID().toString(), null, ledger = row.ledgerKey, session = account, after = row.id)
            WorkManager.getInstance(app).enqueue(request)
            JobNames.of(app).put(request.id.toString(), row.name)
            if (!written) FailedTransfers.beforeWrite = { throw java.io.IOException("No space left on device") }
            // One that breaks off is a failure to WorkManager too, and says nothing.
            val ended = try {
                runCatching { run(TestListenableWorkerBuilder<UploadWorker>(app).setId(request.id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()) }.getOrNull()
            } finally { FailedTransfers.beforeWrite = null }
            assertEquals("$ended", written, ended is ListenableWorker.Result.Failure)
            val info = WorkInfo(request.id, WorkInfo.State.FAILED, request.tags, ended?.outputData ?: androidx.work.Data.EMPTY)
            if (!written) TransferQueue.recordUnrecordedFailures(app, listOf(WorkInfo(UUID.fromString(row.id), WorkInfo.State.FAILED, setOf("ledger:${row.id}", account)), info), emptySet(), Reservations.generation) { row.name }
            assertEquals("$written", listOf(request.id.toString() to false), FailedTransfers.of(app).all().map { it.id to it.waits })
            TransferQueue.goOn(app)
            assertEquals("sent again by itself", 1, jobs(row).size)
            WorkManager.getInstance(app).cancelWorkById(request.id).result.get()
            fun sending() = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().count { !it.state.isFinished }
            val before = sending()
            assertTrue(TransferQueue.retry(app, FailedTransfers.of(app).all().single()))
            assertEquals("the person's Retry sent nothing", before + 1, sending())
        }
    }

    /*
     * What waited has its new job and no row any more, and that job breaks off without a word. Fails if its row doesn't know
     * where the copy was going, so that Retry has nothing to send.
     */
    @Test
    fun aJobThatBrokeOffAfterItsRowWentCanBeSentAgain() {
        val family = TransferQueue.Family(this.family.groupId, this.family.workspaceId)
        for (to in listOf(null, family)) {
            val row = waitingForTheUpdate(1).single()
            val request = TransferQueue.uploadRequest(UUID.randomUUID(), File(row.file!!), null, row.folder!!, "n-old", to, ledger = row.ledgerKey, session = TransferQueue.accountTag(Shared.session(app)!!), after = row.id)
            WaitingCopies.write(File(row.file!!).parentFile!!, WaitingCopies.Note(null, row.name, File(row.file!!).length(), "text/plain", row.folder, "n-old", to))
            FailedTransfers.of(app).forget(row.id)
            TransferQueue.recordUnrecordedFailures(app, listOf(WorkInfo(request.id, WorkInfo.State.FAILED, request.tags)), emptySet(), Reservations.generation) { row.name }
            val now = FailedTransfers.of(app).all().single()
            assertEquals(listOf(request.id.toString(), row.folder, "n-old", "text/plain", to?.groupId, to?.workspaceId),
                listOf(now.id, now.folder, now.replacing, now.mime, now.family, now.familyWorkspace))
            assertFalse(now.waits)
            assertTrue(TransferQueue.retryUpload(now) { _, ledger -> assertEquals(row.ledgerKey, ledger) })
            FailedTransfers.of(app).forget(now.id)
        }
    }

    /*
     * The same for a copy 1.16.0 left, which wrote no note beside it: the job it was sent on from says where to, over however many
     * tries. Fails if that is lost. Known by none of them, its Retry saves it in Files; fails if it has nothing to send.
     */
    @Test
    fun aCopyWithoutANoteGoesWhereItsFirstJobSaid() {
        val family = TransferQueue.Family(this.family.groupId, this.family.workspaceId)
        val account = TransferQueue.accountTag(Shared.session(app)!!)
        val copy = staged(UUID.randomUUID())
        fun job(after: WorkInfo?, said: androidx.work.Data = androidx.work.Data.EMPTY): WorkInfo {
            val request = TransferQueue.uploadRequest(UUID.randomUUID(), copy, "text/plain", server.root, "n-old", family, ledger = "first", session = account, after = after?.id?.toString())
            return WorkInfo(request.id, WorkInfo.State.FAILED, request.tags, said)
        }
        val first = job(null, androidx.work.workDataOf("message" to "No.", "file" to copy.path, "mime" to "text/plain", "folder" to server.root, "replacing" to "n-old",
            "family" to family.groupId, "familyWorkspace" to family.workspaceId, "ledger" to "first"))
        val second = job(first)
        val third = job(second)
        fun looked(vararg jobs: WorkInfo): FailedTransfer {
            FailedTransfers.of(app).forgetWhere { true }
            TransferQueue.recordUnrecordedFailures(app, jobs.toList(), emptySet(), Reservations.generation) { "Notes.txt" }
            return FailedTransfers.of(app).all().single()
        }
        for (now in listOf(looked(first, second) to second, looked(third, second, first) to third)) {
            assertEquals(listOf(now.second.id.toString(), copy.path, server.root, "n-old", family.groupId, family.workspaceId, "first"),
                listOf(now.first.id, now.first.file, now.first.folder, now.first.replacing, now.first.family, now.first.familyWorkspace, now.first.ledgerKey))
            assertFalse("not by itself, nor in Files", now.first.waits || TransferQueue.savesInFiles(now.first.reason))
        }
        val lost = looked(third)
        assertTrue(TransferQueue.savesInFiles(lost.reason))
        assertEquals(TransferQueue.Retry.SENT, TransferQueue.retryOutcome(app, lost.copy(folder = server.root)))
    }

    /*
     * A Retry was cancelled and the app stopped before its copy went. Fails if the copy goes up by itself once WorkManager has
     * forgotten both jobs, or if no row holds it, or that row offers to send it.
     */
    @Test
    fun aCancelledFileStillHereIsNeverSentByItself() {
        val row = waitingForTheUpdate(1).single()
        val account = TransferQueue.accountTag(Shared.session(app)!!)
        val copy = File(row.file!!)
        WaitingCopies.write(copy.parentFile!!, WaitingCopies.Note(account, row.name, copy.length(), row.mime, row.folder, null, null))
        val next = TransferQueue.uploadRequest(UUID.randomUUID(), copy, row.mime, row.folder!!, null, ledger = row.ledgerKey, session = account, after = row.id)
        FailedTransfers.of(app).forget(row.id)
        val first = WorkInfo(UUID.fromString(row.id), WorkInfo.State.FAILED, setOf("ledger:${row.id}", "file:${row.file}", account))
        TransferQueue.recordUnrecordedFailures(app, listOf(first, WorkInfo(next.id, WorkInfo.State.CANCELLED, next.tags)), emptySet(), Reservations.generation) { row.name }
        TransferQueue.sweep(app, emptyList<WorkInfo>())
        assertEquals(0, jobs(row).size)
        assertTrue(FailedTransfers.of(app).all().single().cancelled)
    }

    /* The next start: WorkManager still lists both jobs. Fails if the first one's row is made anew, to go again at the next look, over and over. */
    @Test
    fun aFileWhoseNewJobWasCancelledGetsNoRowAgain() {
        val row = waitingForTheUpdate(1).single()
        val account = TransferQueue.accountTag(Shared.session(app)!!)
        val next = TransferQueue.uploadRequest(UUID.randomUUID(), File(row.file!!), row.mime, row.folder!!, null, ledger = row.ledgerKey, session = account, after = row.id)
        FailedTransfers.of(app).forget(row.id)
        assertTrue(File(row.file!!).delete())
        val first = WorkInfo(UUID.fromString(row.id), WorkInfo.State.FAILED, setOf("ledger:${row.id}", "file:${row.file}", account))
        TransferQueue.recordUnrecordedFailures(app, listOf(first, WorkInfo(next.id, WorkInfo.State.CANCELLED, next.tags)), emptySet(), Reservations.generation) { row.name }
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
    }

    /*
     * The same, looked at by the app's next start before anything else wrote a row (`goOn`). Fails if the file goes out again
     * after the job it went on in was cancelled.
     */
    @Test
    fun aFileWhoseNewJobWasCancelledIsNotSentAgain() {
        val row = waitingForTheUpdate(1).single()
        val request = TransferQueue.uploadRequest(UUID.randomUUID(), File(row.file!!), row.mime, row.folder!!, null, ledger = row.ledgerKey, session = TransferQueue.accountTag(Shared.session(app)!!), after = row.id)
        WorkManager.getInstance(app).enqueue(request).result.get()
        WorkManager.getInstance(app).cancelWorkById(request.id).result.get()
        TransferQueue.goOn(app)
        assertEquals(1, jobs(row).size)
        assertEquals("its copy is still here", listOf(true), FailedTransfers.of(app).all().map { it.cancelled })
        FailedTransfers.of(app).record(row)
        assertTrue(File(row.file!!).delete())
        TransferQueue.goOn(app)
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
    }

    /* The account leaves the phone while its files are being sent again. Fails if one of them goes out after that, under whoever is here next. */
    @Test
    fun nothingGoesOnOnceItsAccountLeft() {
        val rows = waitingForTheUpdate(3)
        FailedTransfers.beforeWrite = { FailedTransfers.beforeWrite = null; Reservations.wipe(app.filesDir) }
        try { TransferQueue.goOn(app) } finally { FailedTransfers.beforeWrite = null }
        assertEquals(1, rows.sumOf { jobs(it).size })
    }

    /*
     * Rows with the update's words that nothing said to send again: a kept file's look, which may have been taken off this phone
     * since, and an upload 1.16.0 gave up on, whose line has no mark. Fails if either goes by itself, or the upload loses its Retry.
     */
    @Test
    fun onlyWhatWaitsForTheUpdateGoesOnByItself() {
        val (kept, old) = listOf(waitingForTheUpdate(1, TransferQueue.KEEP).single(), waitingForTheUpdate(1).single())
        val list = File(app.filesDir, FailedTransfers.FILE)
        list.writeText(list.readLines().joinToString("\n") { if (old.id in it) it.substringBeforeLast("\t") else it })
        TransferQueue.goOn(app)
        assertEquals(listOf(kept.id, old.id), FailedTransfers.of(app).all().map { it.id })
        assertEquals(0, WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().size)
        assertTrue(TransferQueue.retry(app, FailedTransfers.of(app).all().last()))
        assertEquals(1, jobs(old).size)
    }

    /*
     * The process dies after a waiting upload's row is written and before WorkManager hears that its job failed, so that job runs
     * again. Fails if the app's next look at what waits, or a press on Retry, puts a second one beside it, or if the row is still
     * there once the job sent the file.
     */
    @Test
    fun aJobThatRunsAgainIsTheOnlyOneToSendItsFile() {
        val row = waitingForTheUpdate(1).single()
        val request = TransferQueue.uploadRequest(UUID.fromString(row.id), File(row.file!!), row.mime, row.folder!!, null, session = TransferQueue.accountTag(Shared.session(app)!!))
        WorkManager.getInstance(app).enqueue(request)
        TransferQueue.goOn(app)
        assertTrue(TransferQueue.retry(app, row))
        assertEquals(listOf(row.id), jobs(row).map { it.id.toString() })
        fun looked(state: WorkInfo.State) = TransferQueue.recordUnrecordedFailures(app, listOf(WorkInfo(request.id, state, request.tags)), emptySet(), Reservations.generation) { row.name }
        looked(WorkInfo.State.RUNNING)
        assertTrue("gone before the job said how it goes", FailedTransfers.of(app).has(row.id))
        looked(WorkInfo.State.SUCCEEDED)
        assertFalse("sent, and still listed as failed", FailedTransfers.of(app).has(row.id))
        FailedTransfers.of(app).record(row)
        assertEquals(ListenableWorker.Result.success()::class, run(worker(request.id, File(row.file!!)))::class)
        assertFalse("sent, and still listed as failed", FailedTransfers.of(app).has(row.id))
    }

    /*
     * The server stops serving this version after it listed the families and before this upload's own was read. Fails if the file
     * is given up on, where any other upload waits for the update.
     */
    @Test
    fun aFamilysUploadRefusedOnTheWayWaitsForTheUpdateToo() {
        com.hushos.app.data.platform.AppUpdate.load(app)
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (segments.size > 1 && segments[0] == "groups") {
                server.tooOld = true
                426 to org.json.JSONObject().put("message", "Update HushOS.").put("code", "unsupported")
            } else inner(method, segments, query, body)
        }
        val id = UUID.randomUUID()
        run(worker(id, staged(id)))
        server.extraRoutes = inner
        server.tooOld = false
        assertEquals(listOf(id.toString() to true), FailedTransfers.of(app).all().map { it.id to it.waits })
        com.hushos.app.data.platform.AppUpdate.ask(Shared.session(app)!!.origin)
        TransferQueue.goOn(app)
        assertEquals(1, WorkManager.getInstance(app).getWorkInfosByTag("ledger:$id").get().size)
    }

    /*
     * A 426 to one upload alone, from the server and from something in front of it. Fails if the file waits in silence for an
     * update nobody asked for, or if the whole app is taken for too old.
     */
    @Test
    fun oneUploadRefusedDoesNotWaitForAnUpdate() {
        com.hushos.app.data.platform.AppUpdate.load(app)
        val inner = server.extraRoutes!!
        fun reason(code: String?): String {
            server.extraRoutes = { method, segments, query, body ->
                if (method == "POST" && segments == listOf("drive", "uploads")) 426 to org.json.JSONObject().put("message", "Update HushOS to upload.").put("code", code)
                else inner(method, segments, query, body)
            }
            val id = UUID.randomUUID()
            run(worker(id, staged(id)))
            server.extraRoutes = inner
            return FailedTransfers.of(app).all().single { it.id == id.toString() }.reason
        }
        assertEquals("The transfer failed.", reason(null))
        assertEquals(com.hushos.app.data.platform.Problems.UPDATE_TO_FINISH, reason("unsupported"))
        assertFalse(com.hushos.app.data.platform.AppUpdate.owed(Shared.session(app)!!.origin))
    }

    private fun records() = Reservations.all(app)
    private fun begins() = server.requests.count { it == "POST /api/drive/uploads" }

    /* The process killed mid-upload, as a test can: nothing after it runs. */
    private class Killed : Error()

    /* A run that died with its upload reserved, under `job`: its record is left on the ledger. */
    private fun leftReserved(job: UUID) {
        assertThrows(Killed::class.java) {
            FamilyUploads.upload(Vault.fromShared(app)!!, family.groupId, family.workspaceId, File(app.cacheDir, "k-$job").apply { writeText("packing list") },
                "Notes.txt", "text/plain", family.rootId, null, job.toString()) { throw Killed() }
        }
        assertEquals(1, records().count { it.job == job.toString() })
    }

    /* The completion's answer lost, then every later one answered 401 (the session gone): the job fails signed out. Undone by the returned call. */
    private fun completionLandsThenSignedOut(): () -> Unit {
        var lost = false
        server.dropReply = { method, path -> (method == "POST" && path.endsWith("/complete") && !lost).also { if (it) lost = true } }
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (lost && method == "POST" && segments.lastOrNull() == "complete") 401 to org.json.JSONObject().put("message", "Sign in")
            else inner(method, segments, query, body)
        }
        return { server.dropReply = null; server.extraRoutes = inner }
    }

    /*
     * A queued upload into My files starts during an outage: its vault opens the workspace saved on the phone, and the write
     * needs the server's first, which can't be had. Nothing was sent, and the outage passes: the job retries, its copy
     * kept, rather than failing for good (which would leave the person's only copy to be swept). Fails if a write refused
     * before sending for want of the network is taken as a refusal.
     */
    @Test
    fun anUploadThatCantConfirmTheWorkspaceInAnOutageRetries() {
        Vault.fromShared(app)!!.loadWorkspace()
        val id = UUID.randomUUID()
        val file = staged(id)
        val request = TransferQueue.uploadRequest(id, file, "text/plain", server.root, null, session = TransferQueue.accountTag(Shared.session(app)!!))
        JobNames.of(app).put(id.toString(), "Notes.txt")
        val worker = TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
        server.dropReply = { _, path -> path == "drive/workspace" }
        val result = try { run(worker) } finally { server.dropReply = null }
        assertEquals(ListenableWorker.Result.retry(), result)
        assertTrue("its copy is kept for the retry", file.exists())
        assertEquals("nothing was begun", 0, begins())
    }

    /* A job queued into My files, as WorkManager would start it. */
    private fun ownWorker(folder: String): UploadWorker {
        val id = UUID.randomUUID()
        val request = TransferQueue.uploadRequest(id, staged(id), "text/plain", folder, null, session = TransferQueue.accountTag(Shared.session(app)!!))
        JobNames.of(app).put(id.toString(), "Notes.txt")
        return TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
    }

    private fun landedAs(result: ListenableWorker.Result) = (result as ListenableWorker.Result.Success).outputData.getString(com.hushos.app.data.UploadOutput.NODE)!!

    /*
     * With the app open, a job goes by the app's tree instead of a copy of the drive of its own, at the server's head: into a folder
     * another device made since, which the screens are told of with the app's next sync. Fails if the job builds the drive again, if
     * it goes by the tree as the app last read it, or if the screens never hear what the job's reading brought.
     */
    @Test
    fun aJobGoesByTheOpenAppsTreeBroughtUpToDate() {
        freshMirror()
        val open = Vault.fromShared(app)!!.also { it.buildCatalogue() }
        com.hushos.app.data.LiveVaults.app = open
        try {
            val made = server.folder(server.root, "Made elsewhere")
            val node = landedAs(run(ownWorker(made)))
            assertEquals("Notes.txt", open.item(node)?.name)
            assertTrue(open.sync()!!.containsAll(setOf(made, node)))
            // A family's job checks the family itself, never as the app: the app's vault takes no word of it.
            val id = UUID.randomUUID()
            assertTrue(run(worker(id, staged(id))) is ListenableWorker.Result.Success)
            assertEquals(null, open.familyJudge)
        } finally {
            com.hushos.app.data.LiveVaults.app = null
        }
    }

    /* The app's tree can't be brought up to date now: the job reads the drive itself, and never uploads by what the app last read. */
    @Test
    fun aJobNeverGoesByAnOpenAppsTreeThatIsBehind() {
        freshMirror()
        val open = Vault.fromShared(app)!!.also { it.buildCatalogue() }
        com.hushos.app.data.LiveVaults.app = open
        val made = server.folder(server.root, "Made elsewhere")
        val before = server.requests.size
        var refused = 0
        val inner = server.extraRoutes!!
        // No changes until somebody opens the drive afresh.
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "changes" && server.requests.drop(before).none { it.endsWith("/drive/workspace") }) 500.also { refused++ } to org.json.JSONObject().put("message", "Not now.")
            else inner(method, segments, query, body)
        }
        try {
            val node = landedAs(run(ownWorker(made)))
            assertTrue("the app's reading was refused", refused > 0)
            assertEquals(null, open.item(node))
        } finally {
            server.extraRoutes = inner
            com.hushos.app.data.LiveVaults.app = null
        }
    }

    /*
     * An upload reads this account's keys to sign with, and gets no answer, or a busy server's: it is tried again with its copy kept,
     * and lands once they are answered. Fails if that is taken for a refusal, which ends the upload and leaves it to the person; or if
     * a session the server says is over is waited for too, and an upload of an account that signed out goes on asking.
     */
    @Test
    fun anUploadThatCantReadItsKeysForNowRetries() {
        val id = UUID.randomUUID()
        val file = staged(id)
        val request = TransferQueue.uploadRequest(id, file, "text/plain", server.root, null, session = TransferQueue.accountTag(Shared.session(app)!!))
        JobNames.of(app).put(id.toString(), "Notes.txt")
        fun job() = run(TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build())
        server.dropReply = { _, path -> path == "auth/identity" }
        assertEquals("no answer", ListenableWorker.Result.retry(), job())
        server.dropReply = null
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (segments == listOf("auth", "identity")) 503 to org.json.JSONObject() else inner(method, segments, query, body)
        }
        assertEquals("a busy server", ListenableWorker.Result.retry(), job())
        server.extraRoutes = inner
        assertTrue("its copy is kept", file.exists())
        assertEquals("nothing was begun", 0, begins())
        server.extraRoutes = { method, segments, query, body ->
            if (segments == listOf("auth", "identity")) 401 to org.json.JSONObject() else inner(method, segments, query, body)
        }
        assertTrue("signed out by the server", job() is ListenableWorker.Result.Failure)
        assertEquals(listOf("Sign in again to finish this."), FailedTransfers.of(app).all().map { it.reason })
        server.extraRoutes = inner
        val session = Shared.session(app)!!
        Shared.clearSession(app)
        val asked = server.requests.size
        assertTrue("signed out here", job() is ListenableWorker.Result.Failure)
        assertEquals("nobody is asked", asked, server.requests.size)
        Shared.writeSession(app, session)
        assertTrue(job() is ListenableWorker.Result.Success)
    }

    /*
     * The app's session ends while a job waits for the app's tree: the job stops with it, its copy kept, and sends nothing. Fails if
     * the job opens the drive again by itself, under a session the app has just closed.
     */
    @Test
    fun aJobEndsWithTheAppsSession() {
        freshMirror()
        val open = Vault.fromShared(app)!!.also { it.buildCatalogue() }
        com.hushos.app.data.LiveVaults.app = open
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "changes" && !open.closed) open.close()
            inner(method, segments, query, body)
        }
        val before = server.requests.size
        try {
            assertEquals(ListenableWorker.Result.retry(), run(ownWorker(server.root)))
            assertEquals("nothing was begun", 0, begins())
            assertTrue("nor the drive opened again", server.requests.drop(before).none { it.endsWith("/drive/workspace") })
        } finally {
            server.extraRoutes = inner
            com.hushos.app.data.LiveVaults.app = null
        }
    }

    private val lockId = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")

    /* App lock on for this test, with the key it opens under. */
    private fun withAppLock(body: (key: ByteArray) -> Unit) {
        val key = com.hushos.core.randomBytes(32u)
        val goOn = AppLock.goOn
        AppLock.goOn = { it() }
        try { assertTrue(AppLock.turnOn(app, Shared.session(app)!!, lockId, key)); body(key) } finally { AppLock.forget(); AppLock.goOn = goOn }
    }

    private fun waitsForTheUnlock(id: String) {
        assertEquals(listOf(id to com.hushos.app.data.WAITS_FOR_UNLOCK), FailedTransfers.of(app).all().map { it.id to it.reason })
        TransferQueue.goOn(app)
        assertEquals("sent, or its row gone, while still locked", listOf(id), FailedTransfers.of(app).all().map { it.id })
    }

    /*
     * A file queued with nothing of it sealed yet, and the app locked: it waits with its copy, and goes up after the unlock by itself.
     * Fails if the job opens the drive for itself, if it asks the server for anything, or if the person has to send it again.
     */
    @Test
    fun aFileNotSealedYetWaitsForTheUnlock() = withAppLock { key ->
        val worker = ownWorker(server.root)
        val id = worker.id.toString()
        AppLock.lock(app)
        val asked = server.requests.size
        assertTrue(run(worker) is ListenableWorker.Result.Failure)
        assertEquals(asked, server.requests.size)
        waitsForTheUnlock(id)
        assertTrue(File(app.filesDir, "queue/$id/content").exists())

        assertTrue(AppLock.unlock(app, lockId, key))
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        landedAs(run(queuedWorker(WorkManager.getInstance(app).getWorkInfosByTag("ledger:$id").get().single().id)))
        org.junit.Assert.assertNotNull(server.child(server.root, "Notes.txt").version)
    }

    /* An upload waiting for a key change is locked and unlocked. Fails if that gives it its half hour afresh, or if a failure's Retry has none. */
    @Test
    fun aLockLeavesTheKeyChangesHalfHourAsItWas() = withAppLock { key ->
        val worker = ownWorker(server.root)
        val file = File(app.filesDir, "queue/${worker.id}/content")
        SaveRecord.of(file).waitsSince(7L)
        AppLock.lock(app)
        assertTrue(run(worker) is ListenableWorker.Result.Failure)
        assertEquals(7L, SaveRecord.of(file).keyChangeSince)
        assertTrue(AppLock.unlock(app, lockId, key))
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        assertEquals(7L, SaveRecord.of(file).keyChangeSince)
    }

    /*
     * Locked while a file is being kept, and unlocked before WorkManager heard that the job ended. Fails if it is queued behind that
     * job, with which it would fail, or not at all once it failed, or once more after the person stopped it.
     */
    @Test
    fun aKeepGoesOnOnlyOnceItsJobIsOver() = withAppLock { key -> for (stopped in listOf(true, false)) {
        val file = server.file(server.root, "zebra $stopped.txt", "one".toByteArray())
        TransferQueue.keep(app, file, "zebra $stopped.txt", workspaceId = server.workspace)
        fun jobs() = WorkManager.getInstance(app).getWorkInfosByTag("node:$file").get()
        val first = jobs().single()
        val worker = androidx.work.testing.TestListenableWorkerBuilder<com.hushos.app.data.KeepWorker>(app).setId(first.id).setTags(first.tags.toList())
            .setInputData(TransferQueue.keepRequest(file, false, null, workspaceId = server.workspace).workSpec.input).build()
        AppLock.lock(app)
        assertTrue(runBlocking { worker.doWork() } is ListenableWorker.Result.Failure)
        assertTrue(AppLock.unlock(app, lockId, key))
        assertEquals(listOf(first.id), jobs().map { it.id })
        assertEquals(listOf(first.id.toString()), FailedTransfers.of(app).all().map { it.id })
        if (stopped) WorkManager.getInstance(app).cancelWorkById(first.id).result.get()
        else WorkManager.getInstance(app).let { work ->
            // By name: WorkManager's own database isn't on this classpath.
            val dao = work.javaClass.getMethod("getWorkDatabase").invoke(work).let { it.javaClass.getMethod("workSpecDao").apply { isAccessible = true }.invoke(it) }
            dao.javaClass.getMethod("setState", WorkInfo.State::class.java, String::class.java).apply { isAccessible = true }.invoke(dao, WorkInfo.State.FAILED, first.id.toString())
        }
        TransferQueue.goOn(app)
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        assertEquals(if (stopped) 0 else 1, jobs().count { !it.state.isFinished })
    } }

    /* The app locks as the first part of a file goes to the store. */
    private fun lockedOnTheWay(job: () -> ListenableWorker.Result): ListenableWorker.Result {
        server.beforeAnswer = { method, path -> if (method == "PUT" && "/parts/" in path) AppLock.lock(app) }
        return try { job() } finally { server.beforeAnswer = null }
    }

    /* A new file of the own drive has all it needs by then. Fails if the lock cuts it off, or sends it a second time later. */
    @Test
    fun aFileBeingSealedIsFinishedOverTheLock() = withAppLock { key ->
        // Its row is opened after the unlock, so the job names none.
        assertTrue(lockedOnTheWay { run(ownWorker(server.root)) } is ListenableWorker.Result.Success)
        assertTrue(AppLock.isLocked(app))
        assertNotNull(server.child(server.root, "Notes.txt").version)
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        assertTrue(AppLock.unlock(app, lockId, key))
        assertEquals(1, begins())
    }

    /*
     * A new version signs the name again and a family's file asks the family again, which takes keys the lock took. Fails if either
     * lands half done, is dropped, or stays behind after the unlock.
     */
    @Test
    fun aNewVersionAndAFamilysFileBeginAgainAtTheUnlock() = withAppLock { key ->
        freshMirror()
        val plan = server.file(server.root, "Plan.txt", ByteArray(64) { 1 })
        val before = server.node(plan).version!!.id
        val version = TransferQueue.upload(app, File(app.cacheDir, "plan").apply { writeText("mine") }, "Plan.txt", "text/plain", server.root, plan)
        val familys = UUID.randomUUID()
        for ((id, job) in listOf(version to { run(queuedWorker(version)) }, familys to { run(worker(familys, staged(familys))) })) {
            val held = server.node(plan).version!!.id
            assertTrue(lockedOnTheWay(job) is ListenableWorker.Result.Failure)
            assertEquals("nothing landed over the lock", held, server.node(plan).version!!.id)
            WorkManager.getInstance(app).cancelWorkById(id).result.get()
            waitsForTheUnlock(id.toString())
            assertTrue(AppLock.unlock(app, lockId, key))
            landedAs(run(queuedWorker(WorkManager.getInstance(app).getWorkInfosByTag("ledger:$id").get().single { !it.state.isFinished }.id)))
        }
        assertTrue(server.node(plan).version!!.id != before)
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
    }

    /*
     * A queued family upload meets another job's check that takes longer than the write's wait: the job goes back in the
     * queue with its copy and no failed row, and its next run lands the file once the check has ended. Fails if a check that
     * is merely slow ends an upload for good.
     */
    @Test
    fun aCheckLongerThanTheWaitLeavesTheUploadQueuedUntilItEnds() {
        val id = UUID.randomUUID()
        val file = staged(id)
        val checker = Vault.fromShared(app)!!
        checker.guardWaitMs = 50
        val running = checker.oweFamilyGuard(family.groupId)
        assertEquals(ListenableWorker.Result.retry(), run(worker(id, file)))
        assertTrue("its copy is kept for the retry", file.exists())
        assertEquals("nothing was begun", 0, begins())
        assertEquals(emptyList<String>(), FailedTransfers.of(app).all().map { it.id })
        checker.familyGuardKept(running)
        assertTrue(run(worker(id, file)) is ListenableWorker.Result.Success)
        assertEquals(1, begins())
    }

    /*
     * A job whose upload landed in an earlier run (its landed row) ends as uploaded at its start, before its copy is
     * looked at: a copy gone meanwhile doesn't fail it. Fails if the worker's start skips the landed row.
     */
    @Test
    fun aLandedRowEndsTheJobAtItsStart() {
        val id = UUID.randomUUID()
        val file = staged(id)
        Reservations.reserved(app, "00000000-0000-4000-8000-0000000000bb", family.workspaceId, id.toString(), System.currentTimeMillis(), null)
        Reservations.idle("00000000-0000-4000-8000-0000000000bb")
        Reservations.completed(app, "00000000-0000-4000-8000-0000000000bb")
        assertTrue(Reservations.landed(app, id.toString()))
        file.delete()
        assertEquals(ListenableWorker.Result.success(), run(worker(id, file)))
        assertEquals(0, begins())
        assertEquals("the landed row outlived the job's end", emptyList<Reservations.Record>(), records())
    }

    /*
     * The ledger is there but can't be read when the job starts: it runs again later, reserving nothing, and the ledger is
     * intact. Fails if the start's read throws out of the worker or a begin goes out.
     */
    @Test
    fun anUnreadableLedgerAtTheStartRetries() {
        val id = UUID.randomUUID()
        leftReserved(UUID.randomUUID())
        val kept = records()
        val reserved = begins()
        assertTrue(File(app.filesDir, Reservations.FILE).setReadable(false))
        val result = run(worker(id, staged(id)))
        File(app.filesDir, Reservations.FILE).setReadable(true)
        assertEquals(ListenableWorker.Result.retry(), result)
        assertEquals(reserved, begins())
        assertEquals(kept, records())
    }

    /*
     * The completion lands and its answer is lost: the run is the network's (retry), its record kept. The next run's sweep
     * hears "already finished" and the job ends as uploaded: a success, nothing sent again, its copy and rows gone. Fails
     * if a landed upload ends as a failure.
     */
    @Test
    fun aCompletionWhoseAnswerWasLostEndsAsASuccessOnTheNextRun() {
        val id = UUID.randomUUID()
        val file = staged(id)
        server.dropReply = { method, path -> method == "POST" && path.endsWith("/complete") }
        assertEquals(ListenableWorker.Result.retry(), run(worker(id, file)))
        server.dropReply = null
        assertEquals(1, records().count { it.job == id.toString() })
        val reserved = begins()
        assertEquals(ListenableWorker.Result.success(), run(worker(id, file)))
        assertEquals("a landed upload was sent again", reserved, begins())
        assertEquals(emptyList<Reservations.Record>(), records())
        assertFalse(file.parentFile!!.exists())
    }

    /*
     * Another page answers the completion (a Wi-Fi sign-in, with a 200), or nothing does: the job waits for the connection
     * and goes on by itself. Fails if the upload is taken for done, or ends as a failure.
     */
    @Test
    fun aCompletionAnsweredByAnotherPageGoesOnByItself() {
        val inner = server.extraRoutes!!
        for (answered in listOf("<!doctype html><title>Sign in</title>", "")) {
            val id = UUID.randomUUID()
            val file = staged(id)
            val page = object : org.json.JSONObject() { override fun toString() = answered }
            server.extraRoutes = { method, segments, query, body ->
                if (method == "POST" && segments.lastOrNull() == "complete") 200 to page else inner(method, segments, query, body)
            }
            assertEquals(ListenableWorker.Result.retry(), run(worker(id, file)))
            assertEquals(1, records().count { it.job == id.toString() })
            assertTrue(file.exists())
            server.extraRoutes = inner
            assertTrue(run(worker(id, file)) is ListenableWorker.Result.Success)
            assertEquals(emptyList<Reservations.Record>(), records())
        }
    }

    /*
     * The family removed this account while a job had an upload reserved (its abort unanswered by the run's first sweep).
     * The job ends the family's other queued uploads (cancelled, said), then its own: its reservation settled through the
     * ledger, its copy gone, the removal said. Fails if either end is skipped.
     */
    @Test
    fun aRemovalEndsTheFamilysOtherJobsThenItsOwn() {
        val other = TransferQueue.upload(app, File(app.cacheDir, "other.txt").apply { writeText("menu") }, "Menu.txt", "text/plain", family.rootId, null, familyOf)
        val id = UUID.randomUUID()
        val file = staged(id)
        leftReserved(id)
        var drop = true
        server.beforeAnswer = { _, path -> if (drop && path.endsWith("/abort")) { drop = false; throw java.io.IOException("dropped") } }
        family.listed = false
        family.notMember = true
        val told = FailedTransfers.changes.value
        val result = run(worker(id, file))
        assertTrue("a job's end of the family didn't tell the panel", FailedTransfers.changes.value > told)
        assertTrue("a removal wasn't a failure: $result", result is ListenableWorker.Result.Failure)
        assertEquals(FamilyWords.NOT_IN_FAMILY, result.outputData.getString("message"))
        assertEquals("the job's own reservation wasn't settled", emptyList<Reservations.Record>(), records())
        assertFalse("the job's own copy was kept", file.parentFile!!.exists())
        assertEquals(WorkInfo.State.CANCELLED, WorkManager.getInstance(app).getWorkInfoById(other).get()!!.state)
        assertEquals(FamilyWords.NOT_IN_FAMILY, FailedTransfers.of(app).all().single { it.id == other.toString() }.reason)
    }

    /* A clean landing: a success, and the landed row its completion wrote is gone. Fails if the job's end leaves it. */
    @Test
    fun aCleanLandingLeavesNoLandedRow() {
        val id = UUID.randomUUID()
        assertTrue(run(worker(id, staged(id))) is ListenableWorker.Result.Success)
        assertEquals(1, begins())
        assertEquals(emptyList<Reservations.Record>(), records())
    }

    /*
     * Retry's real enqueue: the completion lands, its answer is lost, then the session is gone (401) and the job fails.
     * Retry queues a new job in WorkManager that has taken the failed job's reservation over; run there, it ends as
     * uploaded and sends nothing again. Fails if the queued job doesn't own the reservation.
     */
    @Test
    fun aRetryQueuesAJobThatOwnsTheFailedJobsReservation() {
        val id = UUID.randomUUID()
        val signIn = completionLandsThenSignedOut()
        val failedResult = run(worker(id, staged(id)))
        assertTrue("a signed-out completion didn't fail the job: $failedResult", failedResult is ListenableWorker.Result.Failure)
        val failed = FailedTransfers.of(app).all().single { it.id == id.toString() }
        signIn()
        assertTrue(TransferQueue.retry(app, failed))
        assertTrue(FailedTransfers.of(app).all().none { it.id == id.toString() })
        val queued = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().single { it.id != id && !it.state.isFinished }.id
        // The reservation stays under the failed job's key, which the queued job carries.
        assertEquals(listOf(id.toString()), records().map { it.job })
        // Run as WorkManager would start it: the request Retry queued (its tags as stored), the failed job's copy and folder.
        val expected = TransferQueue.uploadRequest(queued, File(failed.file!!), failed.mime, failed.folder!!, failed.replacing, familyOf, failed.ledgerKey,
            TransferQueue.accountTag(Shared.session(app)!!), after = failed.id)
        assertEquals(expected.tags, WorkManager.getInstance(app).getWorkInfoById(queued).get()!!.tags)
        val retried = TestListenableWorkerBuilder<UploadWorker>(app).setId(queued).setInputData(expected.workSpec.input).setTags(expected.tags.toList()).build()
        val reserved = begins()
        assertEquals(ListenableWorker.Result.success(), run(retried))
        assertEquals("a retried upload that had landed was sent again", reserved, begins())
        assertEquals(emptyList<Reservations.Record>(), records())
    }

    /* A family's file whose folder is gone: its row, its copy, and the job that failed as WorkManager still lists it. */
    private fun folderGone(id: UUID = UUID.randomUUID()): Pair<FailedTransfer, WorkInfo> {
        val request = TransferQueue.uploadRequest(id, staged(id), "text/plain", family.rootId, null, familyOf, session = TransferQueue.accountTag(Shared.session(app)!!))
        val output = androidx.work.Data.Builder().putAll(request.workSpec.input).putString("message", TransferQueue.FOLDER_GONE).build()
        val entry = WorkInfo(id, WorkInfo.State.FAILED, request.tags, output)
        return FailedTransfer.fromWork(entry, "Notes.txt").also(FailedTransfers.of(app)::record) to entry
    }

    private fun retriedIntoFiles(row: FailedTransfer) =
        assertTrue(TransferQueue.retry(app, row.copy(folder = server.root, family = null, familyWorkspace = null)))

    /* The upload waiting for Files, by its job: its file is there to be sent, and nothing says it failed. */
    private fun assertWaitsForFiles() {
        val job = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.INTO + server.root).get().single()
        assertEquals(WorkInfo.State.ENQUEUED, job.state)
        val copy = File(job.tags.single { it.startsWith("file:") }.removePrefix("file:"))
        assertTrue("the only copy went with the family", copy.isFile)
        assertEquals("packing list", copy.readText())
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
    }

    /*
     * A family's file is retried into Files while WorkManager still lists the job that failed, and then the person leaves the
     * family. Fails if the failure is listed again: as the family's, it would take the only copy with it.
     */
    @Test
    fun aFileRetriedIntoFilesIsNotItsFamilysAnyMore() {
        val (row, entry) = folderGone()
        retriedIntoFiles(row)
        TransferQueue.recordUnrecordedFailures(app, listOf(entry), emptySet(), Reservations.generation) { "Notes.txt" }
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!) { _, _ -> Reservations.Abort.RELEASED }
        assertWaitsForFiles()
    }

    /* The same with the family left as Retry is pressed: its failed files are being ended already. */
    @Test
    fun aFamilyLeftAsItsFileIsRetriedIntoFilesLeavesTheFile() {
        val id = UUID.randomUUID()
        leftReserved(id)
        val (row, _) = folderGone(id)
        var pressed = false
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!) { _, _ ->
            if (!pressed) { pressed = true; retriedIntoFiles(row) }
            Reservations.Abort.RELEASED
        }
        assertTrue(pressed)
        assertWaitsForFiles()
        assertFalse("said to have arrived", File(app.filesDir, TransferNotices.OUTCOMES).exists())
    }

    /* What the panel reads when it is told the rows changed: the list as it is at that moment. */
    private fun readWhenTold(): () -> List<FailedTransfer>? {
        var seen: List<FailedTransfer>? = null
        UnconfinedScopes.create().launch {
            FailedTransfers.changes.drop(1).first()
            seen = FailedTransfers.of(app).all()
        }
        return { seen }
    }

    /*
     * #251 review 9: a family whose only uploads had failed already (their WorkManager jobs pruned) ends. Their copies go
     * and their rows say the removal, and the panel is told after the rows are written, so it never keeps the old reason
     * or a Retry with nothing behind it. Fails if the end doesn't tell the panel, or tells it before the rows changed.
     */
    @Test
    fun aFamilyWhoseUploadsHadFailedTellsThePanelOnceItsRowsChanged() {
        val id = UUID.randomUUID()
        val copy = staged(id)
        FailedTransfers.of(app).record(FailedTransfer(id.toString(), TransferQueue.UPLOAD, "Notes.txt", "The transfer failed.", 0L, file = copy.path,
            mime = "text/plain", folder = family.rootId, family = family.groupId.lowercase(), familyWorkspace = family.workspaceId))
        val seen = readWhenTold()
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!) { _, _ -> Reservations.Abort.RELEASED }
        val told = seen()
        assertNotNull("the panel wasn't told the family's rows changed", told)
        val row = told!!.single { it.id == id.toString() }
        assertEquals(FamilyWords.NOT_IN_FAMILY, row.reason)
        assertEquals(null, row.file)
        assertFalse(copy.parentFile!!.exists())
    }

    /*
     * #251 review 9: a queued family upload ends; by the time its job is cancelled (what WorkManager tells the panel), its
     * row already says the removal. Fails if a cancellation can be seen before its row is written.
     */
    @Test
    fun aQueuedFamilyUploadsRowIsWrittenBeforeItsJobIsCancelled() {
        val other = TransferQueue.upload(app, File(app.cacheDir, "other.txt").apply { writeText("menu") }, "Menu.txt", "text/plain", family.rootId, null, familyOf)
        Reservations.reserved(app, "00000000-0000-4000-8000-0000000000cc", family.workspaceId, other.toString(), System.currentTimeMillis(), null)
        Reservations.idle("00000000-0000-4000-8000-0000000000cc")
        var cancelledWithoutRow = false
        var cancelled = 0
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!, null, { true }, { _, _ -> Reservations.Abort.RELEASED }) { id ->
            cancelled++
            if (FailedTransfers.of(app).all().none { it.id == id.toString() && it.reason == FamilyWords.NOT_IN_FAMILY }) cancelledWithoutRow = true
            WorkManager.getInstance(app).cancelWorkById(id)
        }
        assertEquals(1, cancelled)
        assertFalse("a job was cancelled before its row said why", cancelledWithoutRow)
        assertEquals(WorkInfo.State.CANCELLED, WorkManager.getInstance(app).getWorkInfoById(other).get()!!.state)
    }

    /* A job as WorkManager starts the one a Retry queued: the request it built (checked against the tags it stored). */
    private fun queuedRetry(queued: UUID, failed: FailedTransfer): UploadWorker {
        val expected = TransferQueue.uploadRequest(queued, File(failed.file!!), failed.mime, failed.folder!!, failed.replacing, familyOf, failed.ledgerKey,
            TransferQueue.accountTag(Shared.session(app)!!), after = failed.id)
        assertEquals(expected.tags, WorkManager.getInstance(app).getWorkInfoById(queued).get()!!.tags)
        return TestListenableWorkerBuilder<UploadWorker>(app).setId(queued).setInputData(expected.workSpec.input).setTags(expected.tags.toList()).build()
    }

    /*
     * #251 review 10, item 1: the process dies in a Retry before its job was queued. The row is still there; the next
     * Retry's job holds the failed job's reservation all the same, and ends as uploaded without sending the file again.
     * Fails if a Retry that died leaves the reservation where a later Retry doesn't look.
     */
    @Test
    fun aRetryThatDiedBeforeItWasQueuedIsRetriedWithoutSendingTwice() {
        val id = UUID.randomUUID()
        val signIn = completionLandsThenSignedOut()
        assertTrue(run(worker(id, staged(id))) is ListenableWorker.Result.Failure)
        signIn()
        val failed = FailedTransfers.of(app).all().single { it.id == id.toString() }
        assertThrows(Killed::class.java) { TransferQueue.retryUpload(failed) { _, _ -> throw Killed() } }
        assertTrue(FailedTransfers.of(app).has(id.toString()))
        assertTrue(TransferQueue.retry(app, failed))
        val queued = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().single { it.id != id && !it.state.isFinished }.id
        val reserved = begins()
        assertEquals(ListenableWorker.Result.success(), run(queuedRetry(queued, failed)))
        assertEquals("a retried upload was sent twice", reserved, begins())
        assertEquals(emptyList<Reservations.Record>(), records())
    }

    /*
     * #251 review 10, item 2: a job ends as uploaded from its landed row (its completion's answer lost), and WorkManager
     * stops it during that end, so it runs again. The rerun ends as uploaded too, never "pick it again" for the copy the
     * first end deleted. Fails if that end deletes anything before the success is kept.
     */
    @Test
    fun aLandedEndStoppedPartWayStillEndsTheRerunAsUploaded() {
        val id = UUID.randomUUID()
        val file = staged(id)
        server.dropReply = { method, path -> method == "POST" && path.endsWith("/complete") }
        assertEquals(ListenableWorker.Result.retry(), run(worker(id, file)))
        server.dropReply = null
        assertEquals(ListenableWorker.Result.success(), run(worker(id, file)))
        val reserved = begins()
        assertEquals("a rerun after a stop didn't end as uploaded", ListenableWorker.Result.success(), run(worker(id, file)))
        assertEquals(reserved, begins())
    }

    /* As above for a clean landing: stopped during its end, the rerun ends as uploaded and sends nothing. */
    @Test
    fun aCleanLandingStoppedPartWayStillEndsTheRerunAsUploaded() {
        val id = UUID.randomUUID()
        val file = staged(id)
        assertTrue(run(worker(id, file)) is ListenableWorker.Result.Success)
        assertEquals("the landed row outlived its job", emptyList<Reservations.Record>(), records())
        assertEquals("a rerun after a stop didn't end as uploaded", ListenableWorker.Result.success(), run(worker(id, file)))
        assertEquals(1, begins())
    }

    /*
     * A retried job that fails again keeps the key it ran under on its row, so the next Retry still holds the first job's
     * reservation. Fails if a failed row drops the carried key.
     */
    @Test
    fun aFailedRetryKeepsTheFirstJobsKeyOnItsRow() {
        val first = UUID.randomUUID().toString()
        val id = UUID.randomUUID()
        val gone = File(app.filesDir, "queue/$id/content")
        val request = TransferQueue.uploadRequest(id, gone, "text/plain", family.rootId, null, familyOf, first)
        val result = runBlocking { TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build().doWork() }
        assertTrue(result is ListenableWorker.Result.Failure)
        assertEquals(first, FailedTransfers.of(app).all().single { it.id == id.toString() }.ledgerKey)
    }

    /*
     * A family ends while a retried upload of it is queued: the reservation it holds under the first job's key is settled
     * through the ledger. Fails if endFamily looks under the queued job's own id.
     */
    @Test
    fun aFamilysEndSettlesAQueuedRetrysReservationUnderItsKey() {
        val first = UUID.randomUUID()
        leftReserved(first)
        val failed = FailedTransfer(first.toString(), TransferQueue.UPLOAD, "Notes.txt", "The transfer failed.", 0L,
            file = File(app.cacheDir, "retry.txt").apply { writeText("packing list") }.path, mime = "text/plain", folder = family.rootId,
            family = family.groupId.lowercase(), familyWorkspace = family.workspaceId)
        assertTrue(TransferQueue.retry(app, failed))
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!) { uploadId, workspaceId -> Vault.fromShared(app)!!.api.abortUpload(uploadId, workspaceId) }
        assertEquals("a queued retry's reservation was left behind", emptyList<Reservations.Record>(), records())
    }

    /*
     * #251 final round, item 2: a family upload's job failed and the app has no row of it, so the panel builds one from
     * what WorkManager kept. That row keeps its family, folder workspace and ledger key: its Retry opens the family, and a
     * removal of the family finds it. Fails if a rebuilt row loses its family.
     */
    @Test
    fun aRowRebuiltFromAFailedJobKeepsItsFamily() {
        val id = UUID.randomUUID()
        val request = TransferQueue.uploadRequest(id, File(app.filesDir, "queue/$id/content"), "text/plain", family.rootId, null, familyOf, "first")
        val result = runBlocking { TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build().doWork() }
        val output = (result as ListenableWorker.Result.Failure).outputData
        FailedTransfers.of(app).forget(id.toString())
        val rebuilt = FailedTransfer.fromWork(WorkInfo(id, WorkInfo.State.FAILED, request.tags, output), "Notes.txt")
        assertEquals(family.groupId.lowercase(), rebuilt.family)
        assertEquals(family.workspaceId.lowercase(), rebuilt.familyWorkspace)
        assertEquals("first", rebuilt.ledgerKey)
        FailedTransfers.of(app).record(rebuilt)
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!) { _, _ -> Reservations.Abort.RELEASED }
        assertEquals("a removal missed the rebuilt row", FamilyWords.NOT_IN_FAMILY, FailedTransfers.of(app).all().single { it.id == id.toString() }.reason)
    }

    /*
     * #251 final round, item 3: an account's removal is still cleaning up (blocked on an abort) when another account signs
     * in and queues an upload into the same family, with a failed one of that family on its panel. The old cleanup stops:
     * the new account's upload stays queued and its row keeps its words and copy. Fails if a cleanup goes on once its
     * session is no longer the one signed in.
     */
    @Test
    fun aRemovalStillRunningWhenAnotherAccountSignsInLeavesItsUploadsAlone() {
        val first = Shared.session(app)!!
        val mine = TransferQueue.upload(app, File(app.cacheDir, "mine.txt").apply { writeText("menu") }, "Menu.txt", "text/plain", family.rootId, null, familyOf)
        Reservations.reserved(app, "00000000-0000-4000-8000-0000000000dd", family.workspaceId, mine.toString(), System.currentTimeMillis(), null)
        Reservations.idle("00000000-0000-4000-8000-0000000000dd")
        val inAbort = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val cleanup = Thread {
            TransferQueue.endFamily(app, family.groupId, first) { _, _ ->
                inAbort.countDown()
                release.await(10, java.util.concurrent.TimeUnit.SECONDS)
                Reservations.Abort.RELEASED
            }
        }.apply { start() }
        assertTrue(inAbort.await(10, java.util.concurrent.TimeUnit.SECONDS))
        // Another account signs in and uses the same family.
        Shared.writeSession(app, Shared.Session(server.origin, "another-token", UUID.randomUUID().toString(), "sam@example.org"))
        val theirs = TransferQueue.upload(app, File(app.cacheDir, "theirs.txt").apply { writeText("plan") }, "Plan.txt", "text/plain", family.rootId, null, familyOf)
        val theirCopy = staged(UUID.randomUUID())
        val theirFailed = FailedTransfer(UUID.randomUUID().toString(), TransferQueue.UPLOAD, "Trip.txt", "The transfer failed.", 0L, file = theirCopy.path,
            mime = "text/plain", folder = family.rootId, family = family.groupId.lowercase(), familyWorkspace = family.workspaceId)
        FailedTransfers.of(app).record(theirFailed)
        release.countDown()
        cleanup.join(10_000)
        assertEquals(WorkInfo.State.ENQUEUED, WorkManager.getInstance(app).getWorkInfoById(theirs).get()!!.state)
        assertEquals("the old account's removal rewrote the new account's row", theirFailed, FailedTransfers.of(app).all().single { it.id == theirFailed.id })
        assertTrue("the old account's removal deleted the new account's copy", theirCopy.exists())
    }

    /*
     * As above, for a job another account queued (still in WorkManager): a removal ends only its own account's jobs. Fails
     * if a cleanup lists the family's jobs without their account.
     */
    @Test
    fun aRemovalEndsOnlyItsOwnAccountsJobs() {
        val first = Shared.session(app)!!
        Shared.writeSession(app, first.copy(token = "another-token", userId = UUID.randomUUID().toString()))
        val earlier = TransferQueue.upload(app, File(app.cacheDir, "earlier.txt").apply { writeText("plan") }, "Plan.txt", "text/plain", family.rootId, null, familyOf)
        Shared.writeSession(app, first)
        TransferQueue.endFamily(app, family.groupId, first) { _, _ -> Reservations.Abort.RELEASED }
        assertEquals(WorkInfo.State.ENQUEUED, WorkManager.getInstance(app).getWorkInfoById(earlier).get()!!.state)
    }

    /*
     * #251 final round, item 4: an upload waited out a key change for its half hour and failed; its Retry meets the change
     * still running, waits a half hour of its own, then lands. Fails if the failure leaves its wait on the upload's record,
     * and the Retry gives up at its first look.
     */
    @Test
    fun aRetriedUploadsKeyChangeWaitIsItsOwn() {
        val id = UUID.randomUUID()
        val file = staged(id)
        SaveRecord.beside(file).waitsSince(1L)
        var refusing = true
        var refused = 0
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (refusing && method == "POST" && segments == listOf("drive", "uploads")) {
                refused++
                409 to org.json.JSONObject().put("code", "rotating").put("message", "This folder’s keys are changing. Try again in a moment.")
            } else inner(method, segments, query, body)
        }
        assertTrue(run(worker(id, file)) is ListenableWorker.Result.Failure)
        assertEquals(1, refused)
        assertEquals(FamilyUploads.GAVE_UP, FailedTransfers.of(app).all().single { it.id == id.toString() }.reason)
        val landed = TransferQueue.runUpload(app, Vault.fromShared(app)!!, id.toString(), file, "Notes.txt", "text/plain", family.rootId, null,
            familyOf, SaveRecord.beside(file), pause = { refusing = false }, waiting = {}, progress = {})
        assertNotNull(landed)
        assertEquals(2, refused)
    }

    /* The job TransferQueue queued under `id`, as WorkManager would start it: with the input it stored, which its WorkInfo doesn't show. */
    private fun queuedWorker(id: UUID): UploadWorker {
        // Its database's supertype is on no class path here.
        val works = WorkManager.getInstance(app).let { it.javaClass.getMethod("getWorkDatabase").invoke(it)!! }
        val specs = works.javaClass.getMethod("workSpecDao").apply { isAccessible = true }.invoke(works)!!
        val spec = specs.javaClass.getMethod("getWorkSpec", String::class.java).apply { isAccessible = true }.invoke(specs, id.toString()) as androidx.work.impl.model.WorkSpec
        val tags = WorkManager.getInstance(app).getWorkInfoById(id).get()!!.tags
        return TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(spec.input).setTags(tags.toList()).build()
    }

    /*
     * A queued replacement fails, another device saves a newer version of the file, and its Retry never writes over that one:
     * neither the version the person chose, nor, for a job that says none, the one its first look found, is lost with the
     * failure. Fails if the Retry replaces whatever the server holds.
     */
    @Test fun aReplacementsChosenVersionOutlivesItsFailureAndItsRetry() = aRetryNeverReplacesANewerVersion(said = true)
    @Test fun theVersionAFirstLookFoundOutlivesItsFailureAndItsRetry() = aRetryNeverReplacesANewerVersion(said = false)

    private fun aRetryNeverReplacesANewerVersion(said: Boolean) {
        freshMirror()
        val file = server.file(server.root, "Plan.txt", ByteArray(64) { 1 })
        val chosen = server.node(file).version!!.id
        val id = TransferQueue.upload(app, File(app.cacheDir, "plan").apply { writeText("mine") }, "Plan.txt", "text/plain", server.root, file, replacingVersion = chosen.takeIf { said })
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments == listOf("drive", "uploads")) 400 to org.json.JSONObject().put("code", "invalid").put("message", "Refused.") else inner(method, segments, query, body)
        }
        runToItsFailure(id)
        server.extraRoutes = inner
        val sent = begins()
        assertEquals(1, sent)
        server.newVersion(file, "theirs".toByteArray())
        val theirs = server.node(file).version!!.id
        val row = FailedTransfers.of(app).all().single { it.id == id.toString() }
        val before = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().map { it.id }.toSet()
        assertTrue(TransferQueue.retry(app, row))
        val again = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().single { it.id !in before }
        assertTrue(run(queuedWorker(again.id)) is ListenableWorker.Result.Failure)
        assertEquals("the other person's version was replaced", theirs, server.node(file).version!!.id)
        assertEquals(FamilyUploads.VERSION_MOVED, FailedTransfers.of(app).all().single().reason)
        assertEquals(sent, begins())
    }

    /*
     * A queued replacement whose record can't be read any more, the file at a newer version by then: the job fails in words
     * that say what to do, and nothing is sent, on its Retry either. Fails if it goes over whatever the server holds.
     */
    @Test
    fun aReplacementWhoseRecordCannotBeReadIsNeverSent() {
        freshMirror()
        val file = server.file(server.root, "Plan.txt", ByteArray(64) { 1 })
        val id = TransferQueue.upload(app, File(app.cacheDir, "plan").apply { writeText("mine") }, "Plan.txt", "text/plain", server.root, file, replacingVersion = server.node(file).version!!.id)
        server.newVersion(file, "theirs".toByteArray())
        File(app.filesDir, "queue/$id/${SaveRecord.NAME}").writeText("{}")
        runToItsFailure(id)
        val row = FailedTransfers.of(app).all().single()
        assertEquals(SaveRecord.UNREADABLE, row.reason)
        val before = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().map { it.id }.toSet()
        assertTrue(TransferQueue.retry(app, row))
        val again = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().single { it.id !in before }
        assertTrue(run(queuedWorker(again.id)) is ListenableWorker.Result.Failure)
        assertEquals(0, begins())
    }

    /*
     * The version the person chose can't be written down (a full disk): nothing is queued, and who queued it is told and has
     * the file still. Fails if it goes up over whatever version is there, or the file goes.
     */
    @Test
    fun anUploadWhoseVersionCannotBeKeptIsNotQueued() {
        val file = server.file(server.root, "Plan.txt", ByteArray(64) { 1 })
        SaveRecord.beforeWrite = { throw java.io.IOException("No space left on device") }
        val mine = File(app.cacheDir, "plan").apply { writeText("mine") }
        try {
            assertThrows(TransferQueue.NotQueued::class.java) {
                TransferQueue.upload(app, mine, "Plan.txt", "text/plain", server.root, file, replacingVersion = server.node(file).version!!.id)
            }
        } finally {
            SaveRecord.beforeWrite = null
        }
        assertEquals(emptyList<File>(), File(app.filesDir, "queue").walkTopDown().filter { it.isFile }.toList())
        assertEquals("mine", mine.readText())
        assertEquals(emptyList<WorkInfo>(), WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get())
    }

    /*
     * The account signs out, and another signs in, while an upload's begin is being refused for a key change: the wait is not
     * written into the next account's files, and nothing more is sent. Fails if the wait is kept outside the queue the sign-out
     * empties, or makes its folder there again.
     */
    @Test
    fun aWaitThatBeginsAsTheAccountLeavesWritesNothingForTheNextOne() {
        val id = UUID.randomUUID()
        val request = TransferQueue.uploadRequest(id, staged(id), "text/plain", server.root, null, null, session = TransferQueue.accountTag(Shared.session(app)!!))
        JobNames.of(app).put(id.toString(), "Plan.txt")
        val job = TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
        val inner = server.extraRoutes!!
        // A second begin, which must never come, is refused for good, so a job that went on ends and is seen.
        var refused = 0
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments == listOf("drive", "uploads")) {
                if (refused++ == 0) 409 to org.json.JSONObject().put("code", "rotating").put("message", "Keys are changing.")
                else 400 to org.json.JSONObject().put("code", "invalid").put("message", "Invalid upload.")
            } else inner(method, segments, query, body)
        }
        var left = false
        server.beforeAnswer = { method, path ->
            if (!left && method == "POST" && path == "drive/uploads") {
                left = true
                Shared.clearSession(app)
                AccountStore(app.filesDir, app.cacheDir, app.noBackupFilesDir).wipe()
                Shared.writeSession(app, Shared.Session(server.origin, "another-token", UUID.randomUUID().toString(), "sam@example.org"))
            }
        }
        run(job)
        assertTrue(left)
        assertFalse("the old account's upload was written for the new one", File(app.filesDir, "queue").exists())
        assertEquals(1, begins())
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
    }

    /*
     * #251 last pass: a job's account signs out, and another signs in, while the job's abort is on its way (its first
     * sweep). The job finds the family gone and ends, but writes nothing for the account that left: the new account's
     * failed list and notifications have nothing of it. Fails if a job writes its row or notice after its account left.
     */
    @Test
    fun aRemovedJobWhoseAccountLeftWritesNothingForTheNextOne() = accountLeavesMidJob(removed = true)

    /* As above for a job that fails another way (its account's family state gone with the wipe): no row, no notice. */
    @Test
    fun aFailedJobWhoseAccountLeftWritesNothingForTheNextOne() = accountLeavesMidJob(removed = false)

    private fun accountLeavesMidJob(removed: Boolean) {
        org.robolectric.Shadows.shadowOf(app).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
        val notices = org.robolectric.Shadows.shadowOf(app.getSystemService(android.app.NotificationManager::class.java))
        val id = UUID.randomUUID()
        val file = staged(id)
        leftReserved(id)
        if (removed) {
            family.listed = false
            family.notMember = true
        } else {
            // Its begin refused for good once it gets there: a failure that is said, not the network's.
            val inner = server.extraRoutes!!
            server.extraRoutes = { method, segments, query, body ->
                if (method == "POST" && segments == listOf("drive", "uploads")) 400 to org.json.JSONObject().put("code", "invalid").put("message", "Invalid upload.")
                else inner(method, segments, query, body)
            }
        }
        val inAbort = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        var held = false
        server.beforeAnswer = { _, path ->
            if (!held && path.endsWith("/abort")) { held = true; inAbort.countDown(); release.await(10, java.util.concurrent.TimeUnit.SECONDS) }
        }
        val job = worker(id, file)
        var result: ListenableWorker.Result? = null
        val running = Thread { result = run(job) }.apply { start() }
        assertTrue(inAbort.await(10, java.util.concurrent.TimeUnit.SECONDS))
        // Sign-out (its session cleared, the account's files wiped), then another account signs in.
        Shared.clearSession(app)
        AccountStore(app.filesDir, app.cacheDir, app.noBackupFilesDir).wipe()
        Shared.writeSession(app, Shared.Session(server.origin, "another-token", UUID.randomUUID().toString(), "sam@example.org"))
        val before = notices.allNotifications.size
        release.countDown()
        running.join(30_000)
        assertNotNull("the job didn't end", result)
        assertEquals("the old account's job wrote a row for the new one", emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        assertEquals("the old account's job posted a notice to the new one", before, notices.allNotifications.size)
        assertFalse(File(app.filesDir, TransferNotices.OUTCOMES).exists())
    }

    /*
     * #251 final check, P1: the account signs out while a removal's cleanup is writing a row. The write finishes before
     * the wipe or doesn't happen: once the sign-out is through, no failed-transfers file is left. Fails if a cleanup writes
     * a row outside the lock a wipe holds.
     */
    @Test
    fun aSignOutDuringACleanupsWriteLeavesNoFile() {
        val session = Shared.session(app)!!
        TransferQueue.upload(app, File(app.cacheDir, "menu.txt").apply { writeText("menu") }, "Menu.txt", "text/plain", family.rootId, null, familyOf)
        var signingOut: Thread? = null
        TransferQueue.beforeCleanupWrite = {
            if (signingOut == null) signingOut = Thread {
                Shared.clearSession(app)
                AccountStore(app.filesDir, app.cacheDir, app.noBackupFilesDir).wipe()
            }.apply { start(); join(500) }
        }
        try {
            TransferQueue.endFamily(app, family.groupId, session) { _, _ -> Reservations.Abort.RELEASED }
        } finally {
            TransferQueue.beforeCleanupWrite = null
        }
        signingOut!!.join(10_000)
        assertFalse("a cleanup's row outlived the sign-out", File(app.filesDir, FailedTransfers.FILE).exists())
    }

    /*
     * The sweep comes while the list of failed uploads can't be read: the copy an old one keeps for its Retry stays, its job
     * long forgotten by WorkManager, and the panel's look for failures not listed yet goes on. Dismissed, the copy goes. Fails if a list that can't be read is taken for an empty one, or ends the
     * panel's watch.
     */
    @Test
    fun aSweepThatCannotReadTheListDeletesNoCopy() {
        val id = UUID.randomUUID().toString()
        val copy = File(app.filesDir, "queue/$id/content").apply { parentFile!!.mkdirs(); writeText("the only copy") }
        copy.parentFile!!.setLastModified(System.currentTimeMillis() - 2 * 86_400_000L)
        FailedTransfers.of(app).record(FailedTransfer(id, TransferQueue.UPLOAD, "Scan.pdf", "Couldn’t reach HushOS.", 1L, copy.path, "application/pdf", family.rootId))
        val list = File(app.filesDir, FailedTransfers.FILE)
        assertTrue(list.setReadable(false, false))
        try {
            val unlisted = androidx.work.WorkInfo(UUID.randomUUID(), androidx.work.WorkInfo.State.FAILED, setOf(TransferQueue.TAG, "kind:${TransferQueue.UPLOAD}"))
            TransferQueue.recordUnrecordedFailures(app, listOf(unlisted), emptySet(), Reservations.generation) { "Menu.txt" }
            TransferQueue.sweep(app, inUse = emptySet())
        } finally {
            list.setReadable(true, false)
        }
        assertTrue("the copy went with a list nobody could read", copy.isFile)
        TransferQueue.dismiss(app, FailedTransfers.of(app).all().single())
        assertFalse(copy.isFile)
    }

    /*
     * The account signs out as a Retry takes its row off the list, another failed upload still on it. Once the sign-out is
     * through, no list is left. Fails if a Retry writes the list outside the lock a wipe holds: the account's file names
     * would then be there for the next one.
     */
    @Test
    fun aSignOutDuringARetrysLastWriteLeavesNoFile() {
        fun failed(name: String): FailedTransfer {
            val id = UUID.randomUUID().toString()
            val copy = File(app.filesDir, "queue/$id/content").apply { parentFile!!.mkdirs(); writeText(name) }
            return FailedTransfer(id, TransferQueue.UPLOAD, name, "Couldn’t reach HushOS.", 1L, copy.path, "text/plain", family.rootId)
        }
        val retried = failed("Menu.txt")
        FailedTransfers.of(app).record(retried)
        FailedTransfers.of(app).record(failed("Guests.txt"))
        val signingOut = Thread {
            Shared.clearSession(app)
            AccountStore(app.filesDir, app.cacheDir, app.noBackupFilesDir).wipe()
        }
        FailedTransfers.beforeWrite = {
            FailedTransfers.beforeWrite = null
            signingOut.start()
            signingOut.join(500)
        }
        try {
            assertEquals(TransferQueue.Retry.SENT, TransferQueue.retryOutcome(app, retried))
        } finally {
            FailedTransfers.beforeWrite = null
        }
        signingOut.join(10_000)
        assertFalse("a Retry's list outlived the sign-out", File(app.filesDir, FailedTransfers.FILE).exists())
    }

    /*
     * #251 final check, P2: the account's session ends and the same account signs in again (its files kept). Its queued
     * job is still its own and lands. Another account's sign-in never runs it: the job does nothing, and its output keeps
     * what a Retry needs. Fails if a job is tied to the session rather than the account, or a refusal drops its inputs.
     */
    @Test
    fun aJobRunsForItsAccountAfterItSignsInAgainAndNeverForAnother() {
        val first = Shared.session(app)!!
        val id = UUID.randomUUID()
        val job = worker(id, staged(id))
        server.renewed.add("renewed-token")
        Shared.writeSession(app, first.copy(token = "renewed-token"))
        assertTrue("the same account's job didn't run after it signed in again", run(job) is ListenableWorker.Result.Success)
        assertEquals(1, begins())
        val other = UUID.randomUUID()
        val theirs = worker(other, staged(other))
        Shared.writeSession(app, first.copy(token = "another-token", userId = UUID.randomUUID().toString()))
        val refused = run(theirs)
        assertTrue(refused is ListenableWorker.Result.Failure)
        assertEquals("another account ran the job", 1, begins())
        val output = (refused as ListenableWorker.Result.Failure).outputData
        assertEquals(family.rootId, output.getString("folder"))
        assertEquals(family.workspaceId.lowercase(), output.getString("familyWorkspace"))
        assertEquals(other.toString(), output.getString("ledger"))
        assertTrue(FailedTransfers.of(app).all().none { it.id == other.toString() })
    }

    /*
     * #251 final check, P3: the written ledger can't be moved over the old one. The old one stays exactly as it was and
     * the write fails. A ledger with a line that doesn't parse (a write torn some other way) reads as unreadable, never
     * as fewer records. Fails if a refused move copies over the live ledger, or a torn line is skipped.
     */
    @Test
    fun aLedgerIsReplacedWholeOrNotAtAll() {
        val now = System.currentTimeMillis()
        Reservations.reserved(app, "00000000-0000-4000-8000-0000000000e1", family.workspaceId, "a", now, null)
        Reservations.reserved(app, "00000000-0000-4000-8000-0000000000e2", family.workspaceId, "b", now, null)
        Reservations.idle("00000000-0000-4000-8000-0000000000e1")
        Reservations.idle("00000000-0000-4000-8000-0000000000e2")
        val ledger = File(app.filesDir, Reservations.FILE)
        val before = ledger.readText()
        Reservations.rename = { _, _ -> false }
        try {
            assertThrows(java.io.IOException::class.java) {
                Reservations.reserved(app, "00000000-0000-4000-8000-0000000000e3", family.workspaceId, "c", now, null)
            }
            Reservations.settled(app, "00000000-0000-4000-8000-0000000000e2")
            assertEquals("a refused move changed the live ledger", before, ledger.readText())
        } finally {
            Reservations.rename = { from, to -> from.renameTo(to) }
            Reservations.forgetHeld()
        }
        ledger.appendText("00000000-0000-4000-8000-0000000000e4\t" + family.workspaceId)
        assertThrows(Reservations.LedgerUnreadable::class.java) { Reservations.all(app) }
    }

    /* A queued family upload as TransferQueue.upload leaves it, and its worker as WorkManager would start it. */
    private fun queued(): Pair<UUID, UploadWorker> {
        val id = TransferQueue.upload(app, File(app.cacheDir, "q-${UUID.randomUUID()}").apply { writeText("packing list") }, "Notes.txt", "text/plain",
            family.rootId, null, familyOf)
        return id to worker(id, File(app.filesDir, "queue/$id/content"))
    }

    private fun realAbort(uploadId: String, workspaceId: String) = Vault.fromShared(app)!!.api.abortUpload(uploadId, workspaceId)

    /*
     * Upload polish, item 2: a queued upload's completion landed but its answer was lost, and the family removes this
     * account before the job runs again. The removal's settle hears "already finished": the job ends as uploaded, with no
     * failure row, its job cancelled and its copy and records gone. Fails if a removal fails an upload that landed.
     */
    @Test
    fun aRemovalEndsAQueuedUploadThatLandedAsUploaded() {
        val (id, job) = queued()
        server.dropReply = { method, path -> method == "POST" && path.endsWith("/complete") }
        assertEquals(ListenableWorker.Result.retry(), run(job))
        server.dropReply = null
        assertEquals(1, records().count { it.job == id.toString() })
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!, abort = ::realAbort)
        assertTrue("a landed upload was failed by the removal", FailedTransfers.of(app).all().none { it.id == id.toString() })
        assertEquals(WorkInfo.State.CANCELLED, WorkManager.getInstance(app).getWorkInfoById(id).get()!!.state)
        assertFalse(File(app.filesDir, "queue/$id").exists())
        assertEquals(emptyList<Reservations.Record>(), records())
    }

    /*
     * As above for a queued job that WorkManager stopped after its upload landed (its LandedJobs mark), and a failed row
     * whose upload landed after all (a landed row under its ledger key): both end as uploaded, no row says the removal.
     */
    @Test
    fun aRemovalEndsAMarkedJobAndALandedFailedRowAsUploaded() {
        val (marked, _) = queued()
        LandedJobs.of(app).mark(marked.toString())
        Reservations.reserved(app, "00000000-0000-4000-8000-0000000000f1", family.workspaceId, "landed-key", System.currentTimeMillis(), null)
        Reservations.idle("00000000-0000-4000-8000-0000000000f1")
        Reservations.completed(app, "00000000-0000-4000-8000-0000000000f1")
        val failed = FailedTransfer(UUID.randomUUID().toString(), TransferQueue.UPLOAD, "Trip.txt", "Sign in again to finish this.", 0L,
            file = staged(UUID.randomUUID()).path, mime = "text/plain", folder = family.rootId, family = family.groupId.lowercase(),
            familyWorkspace = family.workspaceId, ledger = "landed-key")
        FailedTransfers.of(app).record(failed)
        var failedOnCancel = false
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!, null, { true }, { _, _ -> Reservations.Abort.RELEASED }) { id ->
            // Never said as failed, even for a moment: no removal row by the time its job is cancelled.
            if (FailedTransfers.of(app).has(id.toString())) failedOnCancel = true
            WorkManager.getInstance(app).cancelWorkById(id)
        }
        assertFalse("a job marked landed was said as failed", failedOnCancel)
        val rows = FailedTransfers.of(app).all()
        assertTrue("a job marked landed was failed by the removal", rows.none { it.id == marked.toString() })
        assertTrue("a failed row whose upload landed still says it failed", rows.none { it.id == failed.id })
        assertEquals(emptyList<Reservations.Record>(), records())
    }

    /*
     * The worker's own removal: its first sweep's abort gets no answer, the family is gone, and its own settle then hears
     * "already finished". The job ends as uploaded, not failed. Fails if the worker ignores the landed answer.
     */
    @Test
    fun aRemovedJobWhoseUploadLandedEndsAsUploaded() {
        val (id, job) = queued()
        server.dropReply = { method, path -> method == "POST" && path.endsWith("/complete") }
        assertEquals(ListenableWorker.Result.retry(), run(job))
        server.dropReply = null
        // Every abort unanswered until the job asks about its family: the run's first sweep learns nothing, and the landing is
        // heard only by the removal's own settle.
        var asked = false
        server.beforeAnswer = { _, path ->
            if (path.startsWith("groups")) asked = true
            if (!asked && path.endsWith("/abort")) throw java.io.IOException("dropped")
        }
        family.listed = false
        family.notMember = true
        assertEquals("a removed job whose upload landed wasn't ended as uploaded", ListenableWorker.Result.success(), run(worker(id, File(app.filesDir, "queue/$id/content"))))
        assertTrue("the run never asked about its family", asked)
        assertTrue(FailedTransfers.of(app).all().none { it.id == id.toString() })
    }

    /*
     * #268 review, item 1: a family ends while a queued upload's abort gets no clear answer the first time it is settled,
     * then "already finished" when its job is dropped. The second answer counts: the job ends as uploaded, its removal row
     * replaced. Fails if the drop's landing is thrown away.
     */
    @Test
    fun aLandingHeardOnlyByTheSecondSettleEndsAsUploaded() {
        val (id, _) = queued()
        Reservations.reserved(app, "00000000-0000-4000-8000-0000000000f2", family.workspaceId, id.toString(), System.currentTimeMillis(), null)
        Reservations.idle("00000000-0000-4000-8000-0000000000f2")
        var asked = 0
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!) { _, _ ->
            if (++asked == 1) Reservations.Abort.PENDING else Reservations.Abort.COMPLETED
        }
        assertEquals(2, asked)
        assertTrue("a landing the second settle heard was failed", FailedTransfers.of(app).all().none { it.id == id.toString() })
        assertTrue(LandedJobs.of(app).has(id.toString()))
        assertEquals(emptyList<Reservations.Record>(), records())
    }

    /*
     * #268 review, item 2: a failed job whose upload landed after all ends as uploaded when its family ends, while
     * WorkManager still lists its FAILED entry. The panel's rebuild of rows from that entry never brings the failure back,
     * and the mark that says so outlives the day while the entry is still listed. Fails if a landed job's row reappears.
     */
    @Test
    fun aLandedJobsFailedEntryNeverBringsItsRowBack() {
        val id = UUID.randomUUID()
        Reservations.reserved(app, "00000000-0000-4000-8000-0000000000f3", family.workspaceId, id.toString(), System.currentTimeMillis(), null)
        Reservations.idle("00000000-0000-4000-8000-0000000000f3")
        Reservations.completed(app, "00000000-0000-4000-8000-0000000000f3")
        val request = TransferQueue.uploadRequest(id, staged(id), "text/plain", family.rootId, null, familyOf, session = TransferQueue.accountTag(Shared.session(app)!!))
        FailedTransfers.of(app).record(FailedTransfer(id.toString(), TransferQueue.UPLOAD, "Notes.txt", "Sign in again to finish this.", 0L,
            file = File(app.filesDir, "queue/$id/content").path, mime = "text/plain", folder = family.rootId, family = family.groupId.lowercase(),
            familyWorkspace = family.workspaceId))
        TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!) { _, _ -> Reservations.Abort.RELEASED }
        assertTrue(FailedTransfers.of(app).all().none { it.id == id.toString() })
        // The change signal: the panel rebuilds rows from WorkManager's FAILED entries it has no row of.
        val failedEntry = WorkInfo(id, WorkInfo.State.FAILED, request.tags, androidx.work.Data.Builder().putAll(request.workSpec.input).putString("message", "x").build())
        TransferQueue.recordUnrecordedFailures(app, listOf(failedEntry), emptySet(), Reservations.generation) { "Notes.txt" }
        assertTrue("a landed job's failure came back from WorkManager", FailedTransfers.of(app).all().none { it.id == id.toString() })
        // A day on, while WorkManager still lists it, the mark stays.
        LandedJobs.of(app).sweep(now = System.currentTimeMillis() + 3 * 24 * 60 * 60 * 1000L, keep = setOf(id.toString()))
        assertTrue(LandedJobs.of(app).has(id.toString()))
    }
}
