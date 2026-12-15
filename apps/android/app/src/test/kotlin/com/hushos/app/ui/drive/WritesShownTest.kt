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
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.freshMirror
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
    }

    @After
    fun close() {
        server.beforeAnswer = null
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

    private fun names(folder: String) = model.state.value.folders[folder].orEmpty().map { it.name }
    private fun pending(folder: String) = model.state.value.pendingIn(folder).map { it.name }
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
        eventually("Trips drawn with the file") { "Notes.txt" in names(trips) && pending(trips).isEmpty() }
        repeat(25) { main(); Thread.sleep(20) }
        val pulls = server.requests.drop(before).count { it.startsWith("GET") && it.contains("/changes") }
        assertEquals("the feed pulled once, no folder refreshed by itself", 1, pulls)
        assertNotNull(model.state.value.folders[elsewhere])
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
        eventually("Trips drawn with the file, its row gone") { "Notes.txt" in names(trips) && pending(trips).isEmpty() }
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
        eventually("Trips drawn with the file, its row gone") { "Notes.txt" in names(trips) && pending(trips).isEmpty() }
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
     * when the listing lands. Fails if a folder made in a folder not listed yet is drawn nowhere until a later listing.
     */
    @Test
    fun aFolderMadeWhileItsFolderLoadsIsDrawnOverTheLoadingRows() {
        assertFalse(model.state.value.folders.containsKey(elsewhere))
        model.createFolder("Plans", elsewhere)
        eventually("drawn over the loading rows") { model.state.value.aheadOfFirst(elsewhere).map { it.name } == listOf("Plans") }
        assertEquals(emptyList<String>(), pending(elsewhere))
        model.refresh(elsewhere)
        eventually("in its listing") { "Plans" in names(elsewhere) }
        assertEquals(emptyList<String>(), model.state.value.aheadOfFirst(elsewhere).map { it.name })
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
}
