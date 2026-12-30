package com.hushos.app.ui.drive

import android.os.Looper
import androidx.lifecycle.viewModelScope
import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.freshMirror
import com.hushos.app.data.signOutEnded
import com.hushos.app.ui.freshCompose
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.height
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.verticalScroll
import kotlinx.coroutines.launch
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/*
 * What the person sees of a new folder and an upload before the server has them (PendingRow), and what is asked again once
 * they land: the app's view model over the real vault, FakeDrive and the test WorkManager, its main thread run only when the
 * test lets it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-mdpi")
class WritesShownTest {
    private val server = FakeDrive()
    private lateinit var model: DriveViewModel
    private val trips = server.folder(server.root, "Trips")
    private val elsewhere = server.folder(server.root, "Elsewhere")
    private val app get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "writes-shown-test")
        freshMirror()
        freshCompose()
        // Jobs run on a thread of their own, never inside WorkManager's task chain: a job asks the queue for its notice
        // (TransferQueue.active), which would wait behind the task that started it.
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(java.util.concurrent.Executors.newSingleThreadExecutor())
            .setTaskExecutor(SynchronousExecutor()).build())
        ShadowLog.clear()
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        model.refresh(server.root)
        eventually("the drive is open") { model.state.value.folders[server.root]?.size == 2 && model.searchesEverything() }
        // A job goes by a drive of its own here, as when the app's can't be brought up to date: the app hears of its file from the server.
        LiveVaults.app = null
    }

    @After
    fun close() {
        server.beforeAnswer = null
        server.dropReply = null
        server.extraRoutes = null
        model.viewModelScope.cancel()
        server.close()
    }

    private fun main() = shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(20))

    private fun eventually(what: String, within: Long = 15_000, check: () -> Boolean) {
        val until = System.currentTimeMillis() + within
        while (true) {
            main()
            if (check()) return
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} ${model.state.value.error}")
            Thread.sleep(20)
        }
    }

    // Of one state: a row may go from the one to the other between two reads of the model's.
    private fun DriveState.names(folder: String) = folders[folder].orEmpty().map { it.name }
    private fun DriveState.pending(folder: String) = pendingIn(folder).map { it.name }
    private fun names(folder: String) = model.state.value.names(folder)
    private fun pending(folder: String) = model.state.value.pending(folder)
    private fun marks() = ShadowLog.getLogsForTag("HushOS.write").map { it.msg.substringBefore(' ') }

    /*
     * The person creates a folder while the server takes its time: the row is there, pending, before any answer. The server
     * then refuses it: the pending row goes, no folder is drawn, and the alert says why. Fails if nothing is drawn until the
     * server answers, or if a refused folder's pending row stays.
     */
    @Test
    fun aNewFolderIsDrawnPendingBeforeTheServerAnswersAndGoesWhenRefused() {
        val held = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "POST" && path == "drive/folders") held.await(30, TimeUnit.SECONDS) }
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "folders")) 403 to JSONObject().put("code", "forbidden").put("message", "You can’t add folders here.") else null
        }
        model.createFolder("Plans", server.root)
        eventually("drawn pending") { pending(server.root) == listOf("Plans") }
        assertEquals("the server has not answered", 1L, held.count)
        assertFalse("Plans" in names(server.root))
        held.countDown()
        eventually("the pending row went") { pending(server.root).isEmpty() && model.state.value.error != null }
        assertFalse("Plans" in names(server.root))
        assertEquals(listOf("create:submitted", "create:failed"), marks())
    }

    /*
     * The server makes the folder, and the feed's answer after it is held: the folder is drawn as itself from the create's
     * own answer while the pull still waits, and the pending row is gone. Fails if the row waits for the sync.
     */
    @Test
    fun theConfirmedFolderIsDrawnBeforeTheSyncAnswers() {
        val created = AtomicBoolean(false)
        val pulling = AtomicBoolean(false)
        val held = CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path == "drive/folders") created.set(true)
            else if (created.get() && path.endsWith("/changes")) { pulling.set(true); held.await(30, TimeUnit.SECONDS) }
        }
        model.createFolder("Plans", server.root)
        try {
            eventually("drawn as itself", within = 10_000) { "Plans" in names(server.root) }
            // The pull after the write is on its way and held: the row came from no answer of the feed's.
            eventually("the sync asked the feed") { pulling.get() }
            assertEquals("the sync is still held", 1L, held.count)
            assertEquals(emptyList<String>(), pending(server.root))
            assertEquals(listOf("create:submitted", "create:confirmed"), marks())
        } finally {
            held.countDown()
        }
        eventually("the write finished") { !model.state.value.busy }
        assertEquals(listOf("Plans"), names(server.root).filter { it == "Plans" })
    }

    /* A file queued into Trips, as the add menu's upload queues it after naming it. */
    private fun queue(name: String): java.util.UUID {
        val staged = File(app.cacheDir, "staged-${System.nanoTime()}").apply { writeText("packing list") }
        return TransferQueue.upload(app, staged, name, "text/plain", trips, null)
    }

    /*
     * A file is queued into Trips while no network is there to send it: its row is drawn in Trips at once, pending, under the
     * name it was queued with, and nowhere else. Fails if nothing shows in the folder until the upload lands.
     */
    @Test
    fun aQueuedUploadIsDrawnPendingInItsFolder() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        queue("Notes.txt")
        eventually("drawn pending in Trips") { pending(trips) == listOf("Notes.txt") }
        assertEquals(emptyList<String>(), pending(server.root))
        assertFalse("Notes.txt" in names(trips))
        assertEquals(listOf("upload:queued"), marks())
    }

    /*
     * Three folders are on screen and an upload into Trips lands: the feed is pulled once and Trips is drawn with the file,
     * its pending row gone; the other folders are not each refreshed (a pull of the feed apiece). Fails if a landing
     * refreshes every folder drawn.
     */
    @Test
    fun aLandedUploadRedrawsOnlyItsFolder() {
        model.refresh(trips)
        model.refresh(elsewhere)
        eventually("both are listed") { model.state.value.folders.containsKey(trips) && model.state.value.folders.containsKey(elsewhere) }
        val job = queue("Notes.txt")
        eventually("drawn pending in Trips") { pending(trips) == listOf("Notes.txt") }
        // The job runs on its own thread; the main thread stays still until it ends, so nothing of the landing is seen before.
        WorkManagerTestInitHelper.getTestDriver(app)!!.setAllConstraintsMet(job)
        val until = System.currentTimeMillis() + 15_000
        while (WorkManager.getInstance(app).getWorkInfoById(job).get()?.state != WorkInfo.State.SUCCEEDED) {
            if (System.currentTimeMillis() > until) throw AssertionError("the upload didn't land: ${WorkManager.getInstance(app).getWorkInfoById(job).get()}")
            Thread.sleep(20)
        }
        val before = server.requests.size
        eventually("Trips drawn with the file") { model.state.value.let { "Notes.txt" in it.names(trips) && it.pending(trips).isEmpty() } }
        repeat(25) { main(); Thread.sleep(20) }
        val pulls = server.requests.drop(before).count { it.startsWith("GET") && it.contains("/changes") }
        assertEquals("the feed pulled once, no folder refreshed by itself", 1, pulls)
        assertNotNull(model.state.value.folders[elsewhere])
    }

    /*
     * Two copies of one name an earlier version left without their folder, and "Retry failed", while Files holds a file of that
     * name. Fails if one isn't sent, or anywhere but Files, each under a free name.
     */
    @Test
    fun aCopyWithoutAFolderIsRetriedIntoFiles() {
        val there = server.file(server.root, "Beach.jpg", "sand".toByteArray())
        model.refresh(server.root)
        eventually("Files is drawn") { "Beach.jpg" in names(server.root) }
        repeat(2) {
            val dir = File(app.filesDir, "queue/${java.util.UUID.randomUUID()}").apply { mkdirs() }
            File(dir, "content").writeText("sea")
            com.hushos.app.data.transfers.JobNames.of(app).put(dir.name, "Beach.jpg")
        }
        TransferQueue.startupSweep(app)
        eventually("their rows") { model.state.value.queued.count { it.failed && it.name == "Beach.jpg" } == 2 }
        model.state.value.queued.filter { it.failed }.forEach { it.retry!!() }
        fun jobs() = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().filter { !it.state.isFinished }.map { it.id }
        eventually("queued") { jobs().size == 2 }
        jobs().forEach(::land)
        assertEquals(listOf("Beach (2).jpg", "Beach (3).jpg", "Beach.jpg"), server.children(server.root).filter { it.kind == "file" }.map { server.record(it.id).name }.sorted())
        assertEquals("the file there is as it was", "Beach.jpg", server.record(there).name)
    }

    /* Runs `job` on the test WorkManager and waits, without letting the main thread run, until it succeeded. */
    private fun land(job: java.util.UUID) {
        WorkManagerTestInitHelper.getTestDriver(app)!!.setAllConstraintsMet(job)
        val until = System.currentTimeMillis() + 15_000
        while (WorkManager.getInstance(app).getWorkInfoById(job).get()?.state != WorkInfo.State.SUCCEEDED) {
            if (System.currentTimeMillis() > until) throw AssertionError("the upload didn't land: ${WorkManager.getInstance(app).getWorkInfoById(job).get()}")
            Thread.sleep(20)
        }
    }

    /*
     * An upload lands while the feed's pull after it is held; meanwhile the panel is cleared and WorkManager prunes the
     * finished job. The file's row stays in Trips until Trips is drawn with the file. Fails if the row goes with the panel's
     * row or the pruned job.
     */
    @Test
    fun aLandedUploadsRowOutlivesThePanelAndThePrune() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val job = queue("Notes.txt")
        eventually("drawn pending in Trips") { pending(trips) == listOf("Notes.txt") }
        land(job)
        val held = CountDownLatch(1)
        val pulling = AtomicBoolean(false)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) { pulling.set(true); held.await(30, TimeUnit.SECONDS) } }
        try {
            eventually("the pull after it is held") { pulling.get() }
            model.clearFinished()
            WorkManager.getInstance(app).pruneWork().result.get()
            eventually("the job is pruned") { WorkManager.getInstance(app).getWorkInfoById(job).get() == null }
            repeat(10) { main(); Thread.sleep(20) }
            assertEquals(listOf("Notes.txt"), pending(trips))
        } finally {
            held.countDown()
            server.beforeAnswer = null
        }
        eventually("Trips drawn with the file, its row gone") { model.state.value.let { "Notes.txt" in it.names(trips) && it.pending(trips).isEmpty() } }
    }

    /*
     * The row learns its node once the upload is begun. It lands, and the pull after it fails: Trips, listed again from what
     * this phone holds, hasn't the file yet, so its row stays. The next refresh brings the file and the row goes. Fails if
     * the row goes when the job ends whatever its folder shows, or never learns its node.
     */
    @Test
    fun aLandedUploadsRowStaysUntilItsFolderShowsIt() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val job = queue("Notes.txt")
        eventually("drawn pending in Trips") { pending(trips) == listOf("Notes.txt") }
        val completing = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/complete")) completing.await(30, TimeUnit.SECONDS) }
        WorkManagerTestInitHelper.getTestDriver(app)!!.setAllConstraintsMet(job)
        try {
            eventually("the row has its node") { model.state.value.adding.singleOrNull()?.node != null }
        } finally {
            completing.countDown()
            server.beforeAnswer = null
        }
        val node = model.state.value.adding.single().node!!
        // The main thread stays still until the job has landed; the app's pull after it then finds no connection.
        val until = System.currentTimeMillis() + 15_000
        while (WorkManager.getInstance(app).getWorkInfoById(job).get()?.state != WorkInfo.State.SUCCEEDED) {
            if (System.currentTimeMillis() > until) throw AssertionError("the upload didn't land")
            Thread.sleep(20)
        }
        assertEquals("the node the job made", trips, server.node(node).parentId)
        val down = AtomicBoolean(true)
        server.beforeAnswer = { _, path -> if (down.get() && path.endsWith("/changes")) throw java.io.IOException("dropped") }
        repeat(50) { main(); Thread.sleep(20) }
        assertEquals(listOf("Notes.txt"), pending(trips))
        assertFalse("Notes.txt" in names(trips))
        down.set(false)
        server.beforeAnswer = null
        model.refresh(trips)
        eventually("Trips drawn with the file, its row gone") { model.state.value.let { "Notes.txt" in it.names(trips) && it.pending(trips).isEmpty() } }
    }

    /*
     * A row drawn in a folder hides the pending row of the upload that made it, by its node, while a pending row of
     * another node or none, under the same name, stays. Fails if a published file shows twice, or if rows are matched by name.
     */
    @Test
    fun aPublishedNodeHidesItsPendingRowAndNoOther() {
        val drawn = model.state.value.folders.getValue(server.root).first { it.id == trips }
        val state = model.state.value.copy(adding = listOf(
            PendingRow("upload:a", server.root, "Other", folder = false, node = drawn.id),
            PendingRow("upload:b", server.root, drawn.name, folder = false, node = null),
            PendingRow("upload:c", server.root, drawn.name, folder = false, node = "00000000-0000-4000-8000-00000000000c"),
        ))
        assertEquals(listOf("upload:b", "upload:c"), state.pendingIn(server.root).map { it.key })
    }

    /*
     * The folders a landing lists again. A new version in a family folder may have gone to another family folder (another
     * member moved its file): every family folder drawn. A new file, or a new version outside a family: its own folder. A
     * job that names none: every folder. Fails if a family's new version lists only the folder it was queued from.
     */
    @Test
    fun aFamilysNewVersionListsEveryFamilyFolderDrawn() {
        val (a, b, c) = listOf("folder-a", "folder-b", "folder-c")
        val family = setOf(a, b)
        fun job(vararg tags: String) = WorkInfo(java.util.UUID.randomUUID(), WorkInfo.State.SUCCEEDED, setOf(TransferQueue.TAG, "kind:upload", *tags))
        val drawn = setOf(a, b, c)
        assertEquals(setOf(a, b), landingFolders(listOf(job(TransferQueue.INTO + a, "family:g")), drawn) { it in family })
        assertEquals(setOf(a), landingFolders(listOf(job(TransferQueue.INTO + a, "family:g", TransferQueue.ADDING)), drawn) { it in family })
        assertEquals(setOf(c), landingFolders(listOf(job(TransferQueue.INTO + c)), drawn) { it in family })
        assertEquals(null, landingFolders(listOf(job(TransferQueue.INTO + c), job()), drawn) { it in family })
    }

    /*
     * A folder is made in Elsewhere before Elsewhere's first listing: it is drawn at once over the loading rows, and stays
     * when the listing lands. The write lists the folder itself, after a pull held here until the row was looked at. Fails if
     * a folder made in a folder not listed yet is drawn nowhere until a later listing.
     */
    @Test
    fun aFolderMadeWhileItsFolderLoadsIsDrawnOverTheLoadingRows() {
        assertFalse(model.state.value.folders.containsKey(elsewhere))
        val sent = AtomicBoolean(false)
        val held = CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path == "drive/folders") sent.set(true)
            else if (sent.get() && path.endsWith("/changes")) held.await(30, TimeUnit.SECONDS)
        }
        try {
            val write = model.createFolder("Plans", elsewhere)
            eventually("drawn over the loading rows") { model.state.value.aheadOfFirst(elsewhere).map { it.name } == listOf("Plans") }
            assertEquals(emptyList<String>(), pending(elsewhere))
            held.countDown()
            eventually("the write is over") { write.isCompleted }
            assertEquals("in its listing", listOf("Plans"), names(elsewhere))
            assertEquals(emptyList<String>(), model.state.value.aheadOfFirst(elsewhere).map { it.name })
        } finally {
            held.countDown()
        }
    }

    /*
     * A pending row says it is on screen when it is drawn, never when the state comes to hold it: a new folder pending in a
     * folder that isn't on screen says nothing, and the row said once when composed. Fails if `row-shown` is said by the
     * model, or never by the row, or twice.
     */
    @Test
    fun rowShownIsSaidWhenTheRowIsDrawn() {
        val held = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "POST" && path == "drive/folders") held.await(30, TimeUnit.SECONDS) }
        try {
            model.createFolder("Plans", server.root)
            eventually("pending") { pending(server.root) == listOf("Plans") }
            repeat(10) { main(); Thread.sleep(10) }
            assertEquals("the model said nothing of it on screen", listOf("create:submitted"), marks())
        } finally {
            held.countDown()
            server.beforeAnswer = null
        }
        val row = PendingRow("folder:shown-" + java.util.UUID.randomUUID(), trips, "Plans", folder = true)
        fun said() = ShadowLog.getLogsForTag("HushOS.write").filter { it.msg.contains(row.key) }.map { it.msg.substringBefore(' ') }
        assertEquals(emptyList<String>(), said())
        val activity = org.robolectric.Robolectric.buildActivity(androidx.activity.ComponentActivity::class.java).setup().get()
        activity.setContent {
            com.hushos.app.ui.HushOSTheme {
                androidx.compose.foundation.layout.Column {
                    androidx.compose.material3.Text("Above")
                    PendingNodeRow(row)
                }
            }
        }
        try {
            eventually("said once drawn", within = 30_000) { said() == listOf("create:row-shown") }
        } catch (missing: AssertionError) {
            throw AssertionError("said ${said()}; every line: ${ShadowLog.getLogsForTag("HushOS.write").map { it.msg }}", missing)
        }
        repeat(20) { main(); Thread.sleep(10) }
        assertEquals("said once", listOf("create:row-shown"), said())
    }

    /*
     * An upload's span (WriteMarks) ends however the job ends: cancelled from the panel, or failed for good (its file gone).
     * Fails if only a clean landing closes it.
     */
    @Test
    fun anUploadsSpanEndsWhenItIsCancelledOrFails() {
        val cancelled = queue("Cancelled.txt")
        assertTrue(com.hushos.app.data.platform.WriteMarks.isOpen(cancelled.toString()))
        val file = WorkManager.getInstance(app).getWorkInfoById(cancelled).get()!!.tags.first { it.startsWith("file:") }.removePrefix("file:")
        TransferQueue.cancel(app, cancelled, file).get()
        assertFalse(com.hushos.app.data.platform.WriteMarks.isOpen(cancelled.toString()))

        val failing = queue("Gone.txt")
        val copy = File(WorkManager.getInstance(app).getWorkInfoById(failing).get()!!.tags.first { it.startsWith("file:") }.removePrefix("file:"))
        assertTrue(copy.delete())
        WorkManagerTestInitHelper.getTestDriver(app)!!.setAllConstraintsMet(failing)
        val until = System.currentTimeMillis() + 15_000
        while (WorkManager.getInstance(app).getWorkInfoById(failing).get()?.state != WorkInfo.State.FAILED) {
            if (System.currentTimeMillis() > until) throw AssertionError("the upload didn't fail")
            Thread.sleep(20)
        }
        assertFalse(com.hushos.app.data.platform.WriteMarks.isOpen(failing.toString()))
    }

    /* An upload into Trips landed while the app's pull after it finds no connection: its row is kept, its node known. */
    private fun landedWhileOffline(name: String = "Notes.txt", into: String = trips): Pair<java.util.UUID, AtomicBoolean> {
        val job = TransferQueue.upload(app, File(app.cacheDir, "staged-${System.nanoTime()}").apply { writeText("packing list") }, name, "text/plain", into, null)
        eventually("drawn pending") { pending(into) == listOf(name) }
        land(job)
        val down = AtomicBoolean(true)
        server.beforeAnswer = { _, path -> if (down.get() && path.endsWith("/changes")) throw java.io.IOException("dropped") }
        repeat(50) { main(); Thread.sleep(20) }
        assertEquals("kept while its folder can't be listed again", listOf(name), pending(into))
        assertNotNull(model.state.value.adding.single().node)
        return job to down
    }

    /*
     * A job that goes by the app's own drive lands its file while the app's pull after it finds no connection: Trips shows the file
     * all the same, in place of its row, and at no look neither or both. Fails if the file waits for the server to say what the app
     * has already, or if its row goes before the file is drawn.
     */
    @Test
    fun aFileSentThroughTheAppsDriveIsDrawnWithNoConnectionAfterIt() {
        LiveVaults.app = model.currentVault
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val job = queue("Notes.txt")
        eventually("drawn pending in Trips") { pending(trips) == listOf("Notes.txt") }
        land(job)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) throw java.io.IOException("dropped") }
        eventually("Trips shows the file, its row gone") {
            assertEquals(listOf("Notes.txt"), model.state.value.let { it.pending(trips) + it.names(trips) })
            model.state.value.let { "Notes.txt" in it.names(trips) && it.adding.isEmpty() }
        }
    }

    /*
     * The queue changes faster than the app gets through one look at it, while a file lands and Trips is drawn with it. Fails if
     * the file and its row show side by side until the queue comes to rest.
     */
    @Test
    fun aFileShowsOnceWhileTheQueueKeepsChanging() {
        LiveVaults.app = model.currentVault
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val job = queue("Notes.txt")
        eventually("drawn pending in Trips") { pending(trips) == listOf("Notes.txt") }
        land(job)
        model.refresh(trips)
        eventually("Trips shows the file") {
            com.hushos.app.data.transfers.FailedTransfers.changed()
            assertEquals(listOf("Notes.txt"), model.state.value.let { it.pending(trips) + it.names(trips) })
            "Notes.txt" in names(trips)
        }
    }

    /* Another session of the same account opens in this model (a sign-in again), as DriveViewModelTest does it. */
    private fun signInAgain() {
        val first = com.hushos.app.data.drive.Shared.session(app)!!
        val next = first.copy(token = "next-" + java.util.UUID.randomUUID())
        server.renewed.add(next.token)
        com.hushos.app.data.drive.Shared.writeSession(app, next)
        DriveViewModel::class.java.getDeclaredMethod("signedIn", com.hushos.app.data.account.SessionUser::class.java).apply { isAccessible = true }
            .invoke(model, com.hushos.app.data.account.SessionUser(first.userId, "", "", 0uL))
        main()
    }

    /*
     * A landed upload's row is kept while its folder can't be listed again; the queue is then emptied and another session
     * opens in this model. Nothing of the last session's rows is drawn, whatever the queue says next. Fails if the rows
     * outlive the session they were made in.
     */
    @Test
    fun aNewSessionDrawsNoneOfTheLastOnesUploadRows() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val (_, down) = landedWhileOffline()
        WorkManager.getInstance(app).pruneWork().result.get()
        down.set(false)
        server.beforeAnswer = null
        signInAgain()
        model.clearFinished()
        repeat(30) { main(); Thread.sleep(20) }
        assertEquals(emptyList<PendingRow>(), model.state.value.adding)
    }

    /*
     * A fast upload is first seen by the app already landed, while the pull after it is held: its row is drawn all the same,
     * under the node it landed as (the job's answer: its progress is gone once it ends), and goes once Trips shows the file.
     * Fails if a job first seen landed draws nothing, or its row has no node to be found by.
     */
    @Test
    fun aFastUploadFirstSeenLandedIsDrawnUnderItsNode() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val job = queue("Notes.txt")
        land(job)
        val held = CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) held.await(30, TimeUnit.SECONDS) }
        try {
            eventually("drawn though first seen landed") { model.state.value.let { it.pending(trips) == listOf("Notes.txt") && it.adding.single().node != null } }
            assertEquals("the node it landed as", trips, server.node(model.state.value.adding.single().node!!).parentId)
        } finally {
            held.countDown()
            server.beforeAnswer = null
        }
        eventually("Trips shows the file, its row gone") { model.state.value.let { "Notes.txt" in it.names(trips) && it.adding.isEmpty() } }
    }

    /*
     * An upload lands in Elsewhere, whose first listing hasn't come: its row stays until Elsewhere is listed, then goes with
     * the file shown. Fails if a row goes because its folder isn't listed yet.
     */
    @Test
    fun aLandedUploadsRowStaysInAFolderNotListedYet() {
        assertFalse(model.state.value.folders.containsKey(elsewhere))
        val job = TransferQueue.upload(app, File(app.cacheDir, "staged-${System.nanoTime()}").apply { writeText("packing list") }, "Notes.txt", "text/plain", elsewhere, null)
        eventually("drawn pending") { pending(elsewhere) == listOf("Notes.txt") }
        land(job)
        repeat(50) { main(); Thread.sleep(20) }
        assertEquals(listOf("Notes.txt"), pending(elsewhere))
        model.refresh(elsewhere)
        eventually("Elsewhere shows the file, its row gone") { model.state.value.let { "Notes.txt" in it.names(elsewhere) && it.adding.isEmpty() } }
    }

    /*
     * A row kept after its landing's pull failed goes once a sync's own redraw draws the file, not only hidden by it. Fails
     * if only a refresh of the folder retires it.
     */
    @Test
    fun aSyncThatDrawsTheFileRetiresItsRow() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val (_, down) = landedWhileOffline()
        down.set(false)
        server.beforeAnswer = null
        model.viewModelScope.launch { model.liveSync() }
        eventually("drawn by the sync, its row gone") { model.state.value.let { "Notes.txt" in it.names(trips) && it.adding.isEmpty() } }
    }

    /*
     * Another device moves the new file out of Trips before this phone listed Trips again: once a sync tells it so, the row
     * goes, though Trips will never show the file. Fails if a row waits for its folder whatever the feed said of its node.
     */
    @Test
    fun aRowGoesWhenTheFeedSaysItsFileMoved() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val (_, down) = landedWhileOffline()
        val node = model.state.value.adding.single().node!!
        server.moveAs(node, elsewhere)
        down.set(false)
        server.beforeAnswer = null
        model.viewModelScope.launch { model.liveSync() }
        eventually("its row gone") { model.state.value.adding.isEmpty() }
        assertFalse("Notes.txt" in names(trips))
    }

    /*
     * A folder made while its folder's first listing was out, then listed unreadable (another client wrote what this phone
     * can't open): it is the unreadable row alone, never also the copy made here. Fails if the row drawn ahead is kept beside it.
     */
    @Test
    fun aRowDrawnAheadOfTheFirstListingAndListedUnreadableIsNotKept() {
        val made = model.state.value.folders.getValue(server.root).first { it.id == trips }
        val begun = DriveState.stamp()
        val state = DriveState().withRow("folder", made)
        assertEquals(listOf(made.id), state.aheadOfFirst("folder").map { it.id })
        val after = state.with("folder", com.hushos.app.data.vault.Listed(emptyList(), listOf(made.node)), begun)
        assertEquals(emptyList<String>(), after.folders.getValue("folder").map { it.id })
        assertEquals(listOf(made.id), after.unread.getValue("folder").map { it.id })
    }

    /*
     * No pending row in a folder names a node: its rows are never read to find one (a large folder on every recomposition).
     * Fails if `pendingIn` walks the folder's rows when nothing needs them.
     */
    @Test
    fun pendingInReadsNoRowsWhenNoNodeIsKnown() {
        val walked = object : java.util.AbstractList<com.hushos.app.data.vault.Opened>() {
            override val size = 50_000
            override fun get(index: Int): com.hushos.app.data.vault.Opened = throw AssertionError("the folder's rows were read")
        }
        val state = DriveState(folders = mapOf("folder" to walked), adding = listOf(PendingRow("upload:a", "folder", "Notes.txt", folder = false)))
        assertEquals(listOf("upload:a"), state.pendingIn("folder").map { it.key })
    }

    /*
     * A row is said shown once while it stands, also after its write's span ended (an upload's job ends before its folder is
     * listed again); a new row for the key, after the last went, is said again. Fails if the span's end lets a row say it twice.
     */
    @Test
    fun rowShownIsSaidOnceWhileTheRowStands() {
        val marks = com.hushos.app.data.platform.WriteMarks
        val key = java.util.UUID.randomUUID().toString()
        fun shown() = ShadowLog.getLogsForTag("HushOS.write").count { it.msg.startsWith("upload:row-shown $key") }
        marks.began(marks.UPLOAD, key)
        marks.rowShown(marks.UPLOAD, key)
        marks.ended(marks.UPLOAD, "completed", key)
        marks.rowShown(marks.UPLOAD, key)
        assertEquals(1, shown())
        marks.rowRetired(key)
        marks.rowShown(marks.UPLOAD, key)
        assertEquals(2, shown())
    }

    /*
     * A pending row composed and measured but not placed (as a lazy list prefetches the row below its viewport) says
     * nothing; one placed in view says it is shown. Fails if `row-shown` is said when the row is composed rather than seen.
     */
    @Test
    fun rowShownWaitsUntilTheRowIsInView() {
        fun drawn(row: PendingRow, inView: Boolean) {
            val activity = org.robolectric.Robolectric.buildActivity(androidx.activity.ComponentActivity::class.java).setup().get()
            activity.setContent {
                com.hushos.app.ui.HushOSTheme {
                    androidx.compose.ui.layout.Layout(content = { PendingNodeRow(row) }) { measurables, constraints ->
                        val placeables = measurables.map { it.measure(constraints) }
                        layout(constraints.maxWidth, 200) { if (inView) placeables.forEach { it.place(0, 0) } }
                    }
                }
            }
            repeat(20) { main(); Thread.sleep(10) }
        }
        fun said(row: PendingRow) = ShadowLog.getLogsForTag("HushOS.write").filter { it.msg.contains(row.key) }.map { it.msg.substringBefore(' ') }
        val below = PendingRow("folder:below-" + java.util.UUID.randomUUID(), trips, "Plans", folder = true)
        drawn(below, inView = false)
        assertEquals(emptyList<String>(), said(below))
        val seen = PendingRow("folder:seen-" + java.util.UUID.randomUUID(), trips, "Plans", folder = true)
        drawn(seen, inView = true)
        assertEquals(listOf("create:row-shown"), said(seen))
    }

    /*
     * A job ends as uploaded on an earlier run's landed record, so its row has no node to be found by; the app's pull after
     * it finds no connection. Trips, listed from what this phone holds, is no news of the file: the row stays until a
     * listing after a pull that answered. Fails if a listing from the phone's own copy counts as one.
     */
    @Test
    fun aRowWithoutItsNodeWaitsForAListingAfterAnAnsweredPull() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val job = queue("Notes.txt")
        eventually("drawn pending") { pending(trips) == listOf("Notes.txt") }
        val upload = java.util.UUID.randomUUID().toString()
        com.hushos.app.data.transfers.Reservations.reserved(app, upload, server.workspace, job.toString(), System.currentTimeMillis(), null)
        com.hushos.app.data.transfers.Reservations.idle(upload)
        com.hushos.app.data.transfers.Reservations.completed(app, upload)
        land(job)
        val down = AtomicBoolean(true)
        server.beforeAnswer = { _, path -> if (down.get() && path.endsWith("/changes")) throw java.io.IOException("dropped") }
        repeat(50) { main(); Thread.sleep(20) }
        assertEquals(null, model.state.value.adding.single().node)
        assertEquals(listOf("Notes.txt"), pending(trips))
        down.set(false)
        server.beforeAnswer = null
        model.refresh(trips)
        eventually("its row gone after a listing that followed an answered pull") { model.state.value.adding.isEmpty() }
    }

    /*
     * Another device deletes the new file for good and moves Trips to the trash before this phone heard of any of it: the row
     * goes with the next sync. Fails if it waits for a listing that shows the file, which can never come.
     */
    @Test
    fun aRowGoesWithItsFolder() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val (_, down) = landedWhileOffline()
        server.purgeAs(model.state.value.adding.single().node!!)
        server.trash(trips)
        down.set(false)
        server.beforeAnswer = null
        model.viewModelScope.launch { model.liveSync() }
        eventually("its row gone") { model.state.value.adding.isEmpty() }
        assertFalse("Notes.txt" in names(trips))
    }

    /*
     * The server makes a folder and its answer is lost; while the app sends the create again, a live sync brings the folder.
     * It is drawn once, as itself. Fails if the pending row stands beside it under the same name.
     */
    @Test
    fun aFolderTheSyncBringsBeforeItsAnswerIsDrawnOnce() {
        val sent = java.util.concurrent.atomic.AtomicInteger()
        val again = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "POST" && path == "drive/folders" && sent.incrementAndGet() == 2) again.await(30, TimeUnit.SECONDS) }
        server.dropReply = { method, path -> method == "POST" && path == "drive/folders" && sent.get() == 1 }
        try {
            model.createFolder("Plans", server.root)
            eventually("sent again") { sent.get() == 2 }
            assertEquals(listOf("Plans"), pending(server.root))
            model.viewModelScope.launch { model.liveSync() }
            eventually("brought by the sync") { "Plans" in names(server.root) }
            assertEquals("the create is still unanswered", 1L, again.count)
            assertEquals(emptyList<String>(), pending(server.root))
        } finally {
            again.countDown()
            server.beforeAnswer = null
            server.dropReply = null
        }
        eventually("the write finished") { !model.state.value.busy && model.state.value.creating.isEmpty() }
        assertEquals(listOf("Plans"), names(server.root).filter { it == "Plans" })
    }

    /* A folder made in Elsewhere, not listed yet, while the pull after it is held: drawn over Elsewhere's loading rows. */
    private fun madeOverLoadingRows(then: () -> Unit) {
        val created = AtomicBoolean(false)
        val held = CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path == "drive/folders") created.set(true)
            else if (created.get() && path.endsWith("/changes")) held.await(30, TimeUnit.SECONDS)
        }
        try {
            model.createFolder("Plans", elsewhere)
            eventually("drawn over the loading rows") { model.state.value.aheadOfFirst(elsewhere).map { it.name } == listOf("Plans") }
            then()
        } finally {
            held.countDown()
            server.beforeAnswer = null
        }
    }

    /*
     * A folder drawn over its folder's loading rows is moved to the trash there and then: it goes at once, as from any list.
     * Fails if it stands, to be opened, until the folder is listed.
     */
    @Test
    fun aRowOverTheLoadingRowsGoesWhenItIsTrashed() = madeOverLoadingRows {
        model.trash(model.state.value.aheadOfFirst(elsewhere).single())
        eventually("gone once trashed") { model.state.value.aheadOfFirst(elsewhere).isEmpty() }
        assertFalse("not by a listing", model.state.value.folders.containsKey(elsewhere))
    }

    /*
     * Another session opens while a new folder, and another still being made, are drawn ahead of their folder's listing:
     * neither name is left in what the next session draws from. Fails if either outlives its session.
     */
    @Test
    fun aNewSessionKeepsNoRowDrawnAheadOfTheServer() = madeOverLoadingRows {
        val making = CountDownLatch(1)
        val pulls = server.beforeAnswer
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path == "drive/folders") { making.await(30, TimeUnit.SECONDS); throw java.io.IOException("dropped") }
            pulls?.invoke(method, path)
        }
        try {
            model.createFolder("Maps", elsewhere)
            eventually("drawn pending") { pending(elsewhere) == listOf("Maps") }
            signInAgain()
            assertEquals(emptyMap<String, List<DriveState.Ahead>>(), model.state.value.ahead)
            assertEquals(emptyList<PendingRow>(), model.state.value.creating)
        } finally {
            making.countDown()
        }
    }

    /*
     * A session ends and the same account signs in again with an upload still waiting for a network: its row is drawn again,
     * though the queue has nothing new to say. Fails if the row is missing until the upload moves.
     */
    @Test
    fun aWaitingUploadsRowComesBackWithItsAccount() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        queue("Notes.txt")
        eventually("drawn pending in Trips") { pending(trips) == listOf("Notes.txt") }
        repeat(10) { main(); Thread.sleep(20) }
        signInAgain()
        eventually("drawn pending again") { pending(trips) == listOf("Notes.txt") }
    }

    /*
     * When a listing says a landed file isn't in its folder: only once it was asked for after a pull that was itself asked
     * for after the landing. Fails if a pull or a listing already under way when the file landed takes its row.
     */
    @Test
    fun onlyAListingAskedForAfterALaterPullSettlesALandedRow() {
        val uploads = PendingUploads()
        val job = java.util.UUID.randomUUID()
        fun info(state: WorkInfo.State) = WorkInfo(job, state, setOf(TransferQueue.TAG, TransferQueue.ADDING, TransferQueue.INTO + trips))
        fun settled(listedAt: Long) = uploads.accounted(DriveState(folders = mapOf(trips to emptyList()), listedSince = mapOf(trips to listedAt))) { false }.size
        uploads.follow(listOf(info(WorkInfo.State.RUNNING)), { "Notes.txt" })
        val early = DriveState.stamp()
        uploads.follow(listOf(info(WorkInfo.State.SUCCEEDED)), { "Notes.txt" })
        uploads.pulled(early)
        assertEquals("the pull was asked for before it landed", 0, settled(DriveState.stamp()))
        val before = DriveState.stamp()
        uploads.pulled(DriveState.stamp())
        assertEquals("the listing was asked for before the pull answered", 0, settled(before))
        assertEquals(1, settled(DriveState.stamp()))
        assertEquals(emptyList<PendingRow>(), uploads.rows)
    }

    /*
     * The app starts with a job an earlier process queued already landed (its file moved or deleted elsewhere since, for all
     * this phone knows): no row, with its node or without. One seen running first has its row, and so has one this process
     * queued. Fails if an old landing shows as "Uploading" until the feed answers, which offline is never.
     */
    @Test
    fun aJobFirstSeenLandedFromAnEarlierProcessDrawsNothing() {
        val mine = java.util.UUID.randomUUID()
        val uploads = PendingUploads { it == mine }
        fun info(job: java.util.UUID, state: WorkInfo.State) = WorkInfo(job, state, setOf(TransferQueue.TAG, TransferQueue.ADDING, TransferQueue.INTO + trips))
        val (old, running) = java.util.UUID.randomUUID() to java.util.UUID.randomUUID()
        uploads.follow(listOf(info(old, WorkInfo.State.SUCCEEDED), info(running, WorkInfo.State.RUNNING), info(mine, WorkInfo.State.SUCCEEDED)), { "Notes.txt" })
        assertEquals(listOf("upload:$running", "upload:$mine"), uploads.rows.map { it.key })
        uploads.follow(listOf(info(old, WorkInfo.State.SUCCEEDED), info(running, WorkInfo.State.SUCCEEDED), info(mine, WorkInfo.State.SUCCEEDED)), { "Notes.txt" })
        assertEquals("still there after they landed", listOf("upload:$running", "upload:$mine"), uploads.rows.map { it.key })
    }

    /*
     * A landed row waits on Trips, which no pull names again, and the server says Trips is gone: its rows go, the pending one
     * with them, and it isn't asked for again. Fails if every live sync lists the folder again and the row never goes.
     */
    @Test
    fun aRowGoesWhenItsFoldersListingSaysItIsGone() {
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders.containsKey(trips) }
        val (_, down) = landedWhileOffline()
        server.moveAs(model.state.value.adding.single().node!!, elsewhere)
        // Gone as this phone heard it apart from the feed, so its listing is the server's to answer.
        model.currentVault!!.remove(server.workspace, trips)
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "GET" && segments == listOf("drive", "nodes", trips, "children")) 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.") else null
        }
        down.set(false)
        server.beforeAnswer = null
        model.viewModelScope.launch { model.liveSync() }
        eventually("its row gone") { model.state.value.adding.isEmpty() }
        assertFalse(model.state.value.folders.containsKey(trips))
    }

    /*
     * Signing out and in again leaves as many watchers of the drive's state as before. Fails if each session leaves one
     * behind, settling rows beside the next one's for as long as the app runs.
     */
    @Test
    fun aSessionsEndLeavesNoWatcherBehind() {
        val watchers = (model.state as kotlinx.coroutines.flow.MutableStateFlow<DriveState>).subscriptionCount
        val before = watchers.value
        val session = com.hushos.app.data.drive.Shared.session(app)!!
        model.signOut()
        eventually("signed out") { signOutEnded() }
        eventually("its watchers ended") { watchers.value < before }
        assertEquals(before - 1, watchers.value)
        com.hushos.app.data.drive.Shared.writeSession(app, session)
        signInAgain()
        eventually("watched again") { watchers.value >= before }
        assertEquals(before, watchers.value)
    }
}
