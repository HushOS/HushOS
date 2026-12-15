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
        assertEquals(listOf("create:submitted", "create:row-shown", "create:failed"), marks())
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
            assertEquals(listOf("create:submitted", "create:row-shown", "create:confirmed"), marks())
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
        assertEquals(listOf("upload:queued", "upload:row-shown"), marks())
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
}
