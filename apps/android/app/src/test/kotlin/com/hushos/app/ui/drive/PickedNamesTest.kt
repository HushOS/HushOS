package com.hushos.app.ui.drive

import android.net.Uri
import android.os.Looper
import androidx.lifecycle.viewModelScope
import androidx.work.WorkManager
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.JobNames
import com.hushos.app.ui.drive.DriveViewModel.Conflict
import com.hushos.app.ui.drive.DriveViewModel.Outgoing
import com.hushos.app.ui.drive.DriveViewModel.Pick
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.IOException
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/* The names picked files are queued under, chosen on rows another device has changed since (DriveViewModel.upload). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-mdpi")
class PickedNamesTest {
    private val server = FakeDrive()
    private lateinit var model: DriveViewModel
    private val trips = server.folder(server.root, "Trips")
    private val elsewhere = server.folder(server.root, "Elsewhere")
    private val app get() = RuntimeEnvironment.getApplication()
    private val notices = ArrayList<String>()
    private val opened = AtomicInteger()

    @Before
    fun openTrips() {
        FamilyFixture.signIn(server, "picked-names-test")
        freshMirror()
        WorkManagerTestInitHelper.initializeTestWorkManager(app)
        server.file(trips, "Menu.txt", "theirs".toByteArray())
        server.file(elsewhere, "Plan.txt", "theirs".toByteArray())
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        listOf(trips, elsewhere).forEach { model.refresh(it) }
        eventually("both listed") { model.searchesEverything() && listOf(trips, elsewhere).all { model.state.value.folders[it]?.size == 1 } && model.state.value.loading.isEmpty() }
    }

    @After
    fun close() {
        server.beforeAnswer = null
        model.viewModelScope.cancel()
        server.close()
    }

    /* Lets the main thread run until `check` holds, noting each notice as it shows. */
    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 20_000
        while (true) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(20))
            if (::model.isInitialized) model.state.value.notice?.text?.let { if (notices.lastOrNull() != it) notices.add(it) }
            if (check()) return
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} ${model.state.value.error} ${queued()}")
            Thread.sleep(20)
        }
    }

    private fun picked(name: String, reading: () -> Unit = {}): Uri = Uri.parse("content://picked/${opened.get()}/${System.nanoTime()}/${Uri.encode(name)}").also { uri ->
        shadowOf(app.contentResolver).registerInputStreamSupplier(uri) { opened.incrementAndGet(); reading(); ByteArrayInputStream("mine".toByteArray()) }
    }

    private fun queued(): List<String> =
        WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().map { JobNames.of(app).get(it.id.toString()) ?: "?" }.sorted()

    private fun pending(folder: String) = model.state.value.pendingIn(folder).map { it.name }.sorted()

    /*
     * Another device added a file Notes.txt and a folder Plans to Trips since it was drawn. Picked files of both names: the
     * first goes up, and is drawn pending, as Notes (2).txt; the second keeps its name; one notice says so. Fails if Trips
     * ends with two files of one name, a folder's name counts, or the row shows the name that was picked.
     */
    @Test
    fun aNameTakenSinceItWasDrawnGetsTheNextFreeOne() {
        server.file(trips, "Notes.txt", "theirs".toByteArray())
        server.folder(trips, "Plans")
        val upload = model.upload(listOf(Outgoing(picked("Notes.txt"), "Notes.txt"), Outgoing(picked("Plans"), "Plans")), trips)
        eventually("queued and drawn") { upload.isCompleted && pending(trips).size == 2 }
        assertEquals(listOf("Notes (2).txt", "Plans"), queued())
        assertEquals(listOf("Notes (2).txt", "Plans"), pending(trips))
        assertEquals(listOf("That name was taken, so “Notes.txt” was added as “Notes (2).txt”."), notices)
    }

    /*
     * Two picks of one name are copied at the same time and come back to the main thread together. Fails if both are queued
     * as Notes.txt: neither has a row yet when the other's name is settled.
     */
    @Test
    fun twoPicksAtOnceNeverTakeOneName() {
        val both = CountDownLatch(2)
        val reading = { both.countDown(); both.await(20, TimeUnit.SECONDS); Unit }
        val uploads = List(2) { model.upload(listOf(Outgoing(picked("Notes.txt", reading), "Notes.txt")), trips) }
        eventually("both queued") { uploads.all { it.isCompleted } }
        assertEquals(listOf("Notes (2).txt", "Notes.txt"), queued())
    }

    /* Another account signs in (through a file picker) while the pick waits for the feed. Fails if its file is read or queued. */
    @Test
    fun aSessionReplacedWhileTheFolderCatchesUpQueuesNothing() {
        val (asked, held) = CountDownLatch(1) to CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) { asked.countDown(); held.await(20, TimeUnit.SECONDS) } }
        val upload = model.upload(listOf(Outgoing(picked("Notes.txt"), "Notes.txt")), trips)
        eventually("the feed is asked") { asked.count == 0L }
        replaceSession()
        held.countDown()
        eventually("decided") { upload.isCompleted }
        assertEquals(emptyList<String>() to 0, queued() to opened.get())
    }

    /* The same while the file is copied. Fails if the copy is queued as the next account's, or left in the cache. */
    @Test
    fun aSessionReplacedWhileAFileIsCopiedQueuesNothing() {
        val upload = model.upload(listOf(Outgoing(picked("Notes.txt", ::replaceSession), "Notes.txt")), trips)
        eventually("decided") { upload.isCompleted }
        assertEquals(1, opened.get())
        assertEquals(emptyList<String>(), queued())
        assertTrue("no copy left", app.cacheDir.resolve("staged").walkTopDown().none { it.isFile })
    }

    private fun replaceSession() = Shared.writeSession(app, Shared.session(app)!!.copy(token = "another", userId = "another"))

    /* No network, then a feed that never answers: the file is queued under its own name all the same. Fails if a pick is lost or waits on. */
    @Test
    fun aPickIsQueuedWhenItsFolderCantCatchUp() {
        server.beforeAnswer = { _, _ -> throw IOException("no network") }
        val offline = model.upload(listOf(Outgoing(picked("Notes.txt"), "Notes.txt")), trips)
        eventually("queued offline") { offline.isCompleted && pending(trips) == listOf("Notes.txt") }
        val held = CountDownLatch(1)
        server.beforeAnswer = { _, _ -> held.await(60, TimeUnit.SECONDS) }
        try {
            val slow = model.upload(listOf(Outgoing(picked("Later.txt"), "Later.txt")), trips)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(CATCH_UP_MS))
            eventually("queued with the feed still held") { slow.isCompleted }
            assertEquals(1L, held.count)
            assertEquals(listOf("Later.txt", "Notes.txt"), queued())
            assertEquals(emptyList<String>(), notices)
        } finally {
            held.countDown()
        }
    }

    /*
     * One pick with a free file and two to ask about, in two folders, each name then taken by another device: nothing is said
     * while its questions are open, and one notice counts all three once they are answered. A pick whose questions are
     * cancelled still says what became of its free file. Fails if a pick says a notice per upload or folder, or none.
     */
    @Test
    fun aPickSaysOneNoticeOnceItsQuestionsAreAnswered() {
        fun pick(free: String): List<DriveViewModel.Clash> {
            val pick = Pick(model.currentVault)
            fun sort(folder: String, vararg names: String) =
                model.sortPicked(names.map { picked(it) to it }, folder, "", model.state.value.folders.getValue(folder), HashSet(), pick)
            val (sent, menu) = sort(trips, free, "Menu.txt")
            val clashes = menu + sort(elsewhere, "Plan.txt").second
            server.file(trips, free, "theirs".toByteArray())
            pick.hold()
            val upload = model.upload(sent, trips, pick)
            eventually("the free file is queued") { upload.isCompleted }
            return clashes
        }
        val clashes = pick("Notes.txt")
        assertEquals(listOf("Notes (2).txt") to emptyList<String>(), queued() to notices)
        server.file(trips, "Menu (2).txt", "theirs".toByteArray())
        server.file(elsewhere, "Plan (2).txt", "theirs".toByteArray())
        model.uploadAnswered(clashes.zip(listOf("Menu (2).txt", "Plan (2).txt")) { clash, name -> clash to (Conflict.KEEP_BOTH to name) })
        eventually("said") { notices.isNotEmpty() }
        assertEquals(listOf("3 files were added under new names: theirs were taken."), notices)
        assertEquals(listOf("Menu (2) (2).txt", "Notes (2).txt", "Plan (2) (2).txt"), queued())

        val cancelled = pick("Route.txt")
        model.uploadAnswered(cancelled.map { it to (Conflict.SKIP to it.name) })
        eventually("said of the free file") { notices.size == 2 }
        assertEquals("That name was taken, so “Route.txt” was added as “Route (2).txt”.", notices.last())
    }
}
