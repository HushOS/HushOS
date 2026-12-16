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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/*
 * A new folder or upload from the moment it is drawn until its folder settles: every state the files list could draw is
 * recorded, and the new row must be in each of them, once. Through the plain handover (pending row, the create's answer,
 * the pull and the listing after it) and through a live sync's listing read before the write landed and drawn after it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-mdpi")
class WriteHandoverTest {
    private val server = FakeDrive()
    private lateinit var model: DriveViewModel
    private val trips = server.folder(server.root, "Trips")
    private val app get() = RuntimeEnvironment.getApplication()
    /* What the files list would draw of the folder watched, at each change of state: null while it isn't loaded. */
    private val drawn = java.util.Collections.synchronizedList(ArrayList<List<String>?>())

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "write-handover-test")
        freshMirror()
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(java.util.concurrent.Executors.newSingleThreadExecutor())
            .setTaskExecutor(SynchronousExecutor()).build())
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        // Each opening finished, its pull and listings too: a redraw of theirs still out would be the one a test holds.
        val opening = listOf(model.loadRoot(), model.refresh(server.root), model.refresh(trips))
        eventually("the drive is open") {
            opening.all { it.isCompleted } && model.state.value.folders[server.root]?.size == 1 && model.state.value.folders.containsKey(trips) &&
                model.searchesEverything()
        }
    }

    @After
    fun close() {
        model.redrawListed = null
        server.beforeAnswer = null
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

    /* Every state from now on, as FilesScreen draws `folder`: its rows, then what is pending in it. */
    private fun watch(folder: String) {
        model.viewModelScope.launch(Dispatchers.Unconfined) {
            model.state.collect { s -> drawn.add(s.folders[folder]?.let { rows -> rows.map { it.name } + s.pendingIn(folder).map { it.name } }) }
        }
    }

    /*
     * From the first state that drew `name` to the last, every one drew it: exactly once with `once`. An upload's row is
     * drawn twice for a moment on landing (the file and its pending row, until the relist after the pull), which this
     * leaves to the pending-row rework.
     */
    private fun assertNeverMissing(name: String, once: Boolean = true) {
        val seen = drawn.toList()
        val first = seen.indexOfFirst { it != null && name in it }
        if (first < 0) fail("$name was never drawn: $seen")
        seen.drop(first).forEachIndexed { at, rows ->
            val count = rows?.count { it == name } ?: 0
            if (count == 0 || (once && count != 1)) fail("$name drawn $count times in state ${first + at} of ${seen.size}: $rows\n${seen.drop(first)}")
        }
    }

    private fun names(folder: String) = model.state.value.folders[folder].orEmpty().map { it.name }
    private fun pending(folder: String) = model.state.value.pendingIn(folder).map { it.name }

    /* Holds the next feed pull after `after` is set, until the latch is let go. */
    private fun holdPullAfter(after: AtomicBoolean, held: CountDownLatch, pulling: AtomicBoolean) {
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path == "drive/folders") after.set(true)
            else if (after.get() && path.endsWith("/changes") && pulling.compareAndSet(false, true)) held.await(30, TimeUnit.SECONDS)
        }
    }

    /* The next redraw of `folder` holds once it has read its listings, until `go`; `read` says it has, `resumed` that it went on. */
    private fun holdNextRedraw(folder: String, read: CountDownLatch, go: CountDownLatch, resumed: AtomicBoolean) {
        model.redrawListed = { listed ->
            if (folder in listed) {
                model.redrawListed = null
                read.countDown()
                go.await(30, TimeUnit.SECONDS)
                resumed.set(true)
            }
        }
    }

    /*
     * The plain handover: a pending row before the server answers, the folder itself from the create's answer while the
     * pull after it is held, and the listing after the pull. Fails if any state between draws neither row, or both.
     */
    @Test
    fun aNewFolderIsDrawnInEveryStateFromSubmitToSettled() {
        val answer = CountDownLatch(1)
        val created = AtomicBoolean(false)
        val pulled = CountDownLatch(1)
        val pulling = AtomicBoolean(false)
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path == "drive/folders") { answer.await(30, TimeUnit.SECONDS); created.set(true) }
            else if (created.get() && path.endsWith("/changes") && pulling.compareAndSet(false, true)) pulled.await(30, TimeUnit.SECONDS)
        }
        watch(server.root)
        model.createFolder("Plans", server.root)
        eventually("drawn pending") { pending(server.root) == listOf("Plans") }
        answer.countDown()
        eventually("drawn as itself, the pull held") { "Plans" in names(server.root) && pulling.get() }
        pulled.countDown()
        eventually("the write settled") { !model.state.value.busy && model.state.value.creating.isEmpty() }
        repeat(10) { main(); Thread.sleep(20) }
        assertNeverMissing("Plans")
    }

    /*
     * A live sync reads the folder's listing just before the create's answer files the new folder, and draws it just after
     * the folder was drawn from that answer; the create's own pull is held meanwhile. Fails if that older listing takes the
     * new folder off the list until the pull's listing puts it back (the flicker the web showed).
     */
    @Test
    fun aListingReadBeforeTheCreateAnsweredDoesNotTakeTheFolderAway() {
        server.folder(server.root, "Other")
        val read = CountDownLatch(1)
        val go = CountDownLatch(1)
        val resumed = AtomicBoolean(false)
        holdNextRedraw(server.root, read, go, resumed)
        model.viewModelScope.launch { model.liveSync() }
        eventually("the live sync read its listing") { read.count == 0L }
        val created = AtomicBoolean(false)
        val pulled = CountDownLatch(1)
        val pulling = AtomicBoolean(false)
        holdPullAfter(created, pulled, pulling)
        watch(server.root)
        model.createFolder("Plans", server.root)
        try {
            eventually("drawn from the answer, its pull held") { "Plans" in names(server.root) && pulling.get() }
            assertEquals("the live sync's listing is still held", 1L, go.count)
            go.countDown()
            eventually("the live sync went on") { resumed.get() }
            repeat(10) { main(); Thread.sleep(20) }
        } finally {
            go.countDown()
            pulled.countDown()
        }
        eventually("the write settled") { !model.state.value.busy && model.state.value.creating.isEmpty() }
        assertNeverMissing("Plans")
        assertEquals(1, names(server.root).count { it == "Plans" })
    }

    /*
     * An upload into Trips lands while a live sync holds a listing of Trips read before it: the landing pulls the feed and
     * draws the file, its pending row goes, and only then does the older listing arrive. Fails if it takes the file away
     * (nothing would bring it back until Trips changed again).
     */
    @Test
    fun aListingReadBeforeAnUploadLandedDoesNotTakeTheFileAway() {
        server.folder(trips, "Maps")
        val read = CountDownLatch(1)
        val go = CountDownLatch(1)
        val resumed = AtomicBoolean(false)
        holdNextRedraw(trips, read, go, resumed)
        model.viewModelScope.launch { model.liveSync() }
        eventually("the live sync read its listing") { read.count == 0L }
        watch(trips)
        val staged = File(app.cacheDir, "staged-${System.nanoTime()}").apply { writeText("packing list") }
        val job = TransferQueue.upload(app, staged, "Notes.txt", "text/plain", trips, null)
        try {
            eventually("drawn pending in Trips") { pending(trips) == listOf("Notes.txt") }
            WorkManagerTestInitHelper.getTestDriver(app)!!.setAllConstraintsMet(job)
            val until = System.currentTimeMillis() + 15_000
            while (WorkManager.getInstance(app).getWorkInfoById(job).get()?.state != WorkInfo.State.SUCCEEDED) {
                if (System.currentTimeMillis() > until) throw AssertionError("the upload didn't land: ${WorkManager.getInstance(app).getWorkInfoById(job).get()}")
                Thread.sleep(20)
            }
            eventually("Trips drawn with the file") { "Notes.txt" in names(trips) && pending(trips).isEmpty() }
            go.countDown()
            eventually("the live sync went on") { resumed.get() }
            repeat(25) { main(); Thread.sleep(20) }
        } finally {
            go.countDown()
        }
        assertNeverMissing("Notes.txt", once = false)
        assertEquals(listOf("Notes.txt"), names(trips).filter { it == "Notes.txt" })
    }
}
