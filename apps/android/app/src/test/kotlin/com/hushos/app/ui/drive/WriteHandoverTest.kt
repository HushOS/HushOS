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
import com.hushos.app.data.drive.sync
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.Listed
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.json.JSONObject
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

    /* Every state from now on, as FilesScreen draws `folder`: its rows, then what is pending in it. */
    private fun watch(folder: String) {
        model.viewModelScope.launch(Dispatchers.Unconfined) {
            model.state.collect { s -> drawn.add(s.folders[folder]?.let { rows -> rows.map { it.name } + s.pendingIn(folder).map { it.name } }) }
        }
    }

    /*
     * From the first state that drew `name` to the last, every one drew it, exactly once.
     */
    private fun assertNeverMissing(name: String) {
        val seen = drawn.toList()
        val first = seen.indexOfFirst { it != null && name in it }
        if (first < 0) fail("$name was never drawn: $seen")
        seen.drop(first).forEachIndexed { at, rows ->
            val count = rows?.count { it == name } ?: 0
            if (count != 1) fail("$name drawn $count times in state ${first + at} of ${seen.size}: $rows\n${seen.drop(first)}")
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

    /* The folders the held redraw had listed when it stopped, in order. */
    private val listedBeforeHold = java.util.Collections.synchronizedList(ArrayList<String>())

    /*
     * The next redraw holds once it has listed `folder` (null: whichever it lists first), until `go`: before it lists the
     * next, and before it draws any. `read` says it has.
     */
    private fun holdNextRedraw(folder: String?, read: CountDownLatch, go: CountDownLatch) {
        val seen = ArrayList<String>()
        model.redrawListed = { listed ->
            seen.add(listed)
            if (folder == null || listed == folder) {
                model.redrawListed = null
                listedBeforeHold.addAll(seen)
                read.countDown()
                go.await(30, TimeUnit.SECONDS)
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
        holdNextRedraw(server.root, read, go)
        val live = model.viewModelScope.launch { model.liveSync() }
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
            // Its older listing drawn, before the create's own pull is let go: nothing else lists the folder meanwhile.
            eventually("the live sync ended") { live.isCompleted }
            assertEquals("the create's pull is still held", 1L, pulled.count)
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
        holdNextRedraw(trips, read, go)
        val live = model.viewModelScope.launch { model.liveSync() }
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
            eventually("the live sync ended, its older listing drawn") { live.isCompleted }
        } finally {
            go.countDown()
        }
        assertNeverMissing("Notes.txt")
        assertEquals(listOf("Notes.txt"), names(trips).filter { it == "Notes.txt" })
    }

    /*
     * A redraw lists the top folder and Trips one after the other; between the two, the second is listed by itself and
     * drawn, and a change to it reaches this phone's catalogue with nothing drawing it (as a shared folder's change, which
     * no feed of this account brings). The redraw's listing of it, asked for after all that, holds the change. Fails if it
     * counts as begun when the redraw began, older than the one drawn, and isn't drawn.
     */
    @Test
    fun aRedrawsLaterListingIsDrawnOverOneDrawnWhileItsEarlierListingsRan() {
        // Both folders are redrawn: Trips changed, and the top folder holds Trips.
        server.folder(trips, "Maps")
        val read = CountDownLatch(1)
        val go = CountDownLatch(1)
        holdNextRedraw(null, read, go)
        val live = model.viewModelScope.launch { model.liveSync() }
        val second: String
        try {
            eventually("the redraw listed its first folder") { read.count == 0L }
            val first = listedBeforeHold.single()
            second = if (first == trips) server.root else trips
            val refreshed = model.refresh(second)
            eventually("the second folder listed by itself") { refreshed.isCompleted && second !in model.state.value.loading }
            server.folder(second, "Tickets")
            assertTrue(second in model.currentVault!!.sync().orEmpty())
            assertTrue("Tickets" !in names(second))
        } finally {
            go.countDown()
        }
        eventually("the live sync ended") { live.isCompleted }
        assertTrue("the redraw's own listing is drawn: ${names(second)}", "Tickets" in names(second))
    }

    /* A folder Grace shares with this account, listed by the server (not the catalogue), with one file in it. */
    private fun sharedFolder(): String {
        val shared = server.folder(server.graceRoot, "Shared")
        server.file(shared, "t.txt", "theirs".toByteArray())
        server.shareWithMe(shared)
        server.pinGrace()
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        val listed = model.refresh(shared)
        eventually("the share is listed") { listed.isCompleted && names(shared) == listOf("t.txt") }
        return shared
    }

    /*
     * The first of two listings of a shared folder is held at the server and then answered by the given status; the second,
     * asked for after it, is answered at once. `first` runs once the second refresh ended, before the first is let go.
     */
    private fun twoListings(folder: String, firstStatus: Int, secondStatus: Int, first: () -> Unit) {
        val asked = java.util.concurrent.atomic.AtomicInteger()
        val which = ThreadLocal<Int>()
        val held = CountDownLatch(1)
        val firstAsked = CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path == "drive/nodes/$folder/children") {
                val n = asked.incrementAndGet()
                which.set(n)
                if (n == 1) { firstAsked.countDown(); held.await(30, TimeUnit.SECONDS) }
            } else which.remove()
        }
        val gone = 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
        server.extraRoutes = { _, _, _, _ ->
            when (which.get()) {
                1 -> if (firstStatus == 404) gone else null
                2 -> if (secondStatus == 404) gone else null
                else -> null
            }
        }
        try {
            val one = model.refresh(folder)
            eventually("the first listing is asked for") { firstAsked.count == 0L }
            val two = model.refresh(folder)
            eventually("the second refresh ended") { two.isCompleted }
            first()
            held.countDown()
            eventually("the first refresh ended") { one.isCompleted }
        } finally {
            held.countDown()
        }
    }

    /*
     * A listing of a shared folder that the server answers "gone" late, after a listing begun later drew the folder (it is
     * back, restored meanwhile). Fails if the older answer takes the folder's rows away.
     */
    @Test
    fun aLateGoneAnswerDoesNotTakeAwayANewerListing() {
        val shared = sharedFolder()
        twoListings(shared, firstStatus = 404, secondStatus = 200) {
            assertEquals(listOf("t.txt"), names(shared))
        }
        assertEquals("the newer listing stays drawn", listOf("t.txt"), model.state.value.folders[shared]?.map { it.name })
        assertNull("an out-of-date answer raises no alert", model.state.value.error)
    }

    /*
     * A listing of a shared folder begun before the server said the folder is gone, answered after that: the folder was
     * taken off by the newer answer. Fails if the older listing draws it again.
     */
    @Test
    fun aListingBegunBeforeTheFolderWentDoesNotBringItBack() {
        val shared = sharedFolder()
        twoListings(shared, firstStatus = 200, secondStatus = 404) {
            assertNull("the newer answer took it away", model.state.value.folders[shared])
        }
        assertNull("not drawn again by the older listing", model.state.value.folders[shared])
    }

    /*
     * A folder made here is drawn from the create's answer; a listing begun before that has the folder, but couldn't open it
     * (a changed record), so lists it among what doesn't open. Fails if the folder is also kept as a row that can be opened.
     */
    @Test
    fun aRowTheListingCouldNotOpenIsNotKeptAsOneThatCan() {
        val made = model.state.value.folders[server.root]!!.single { it.name == "Trips" }
        val begun = DriveState.stamp()
        val drawn = DriveState(folders = mapOf("f" to emptyList())).withRow("f", made)
        assertEquals(listOf("Trips"), drawn.folders["f"]?.map { it.name })
        val after = drawn.with("f", Listed(emptyList(), listOf(made.node)), begun)
        assertEquals(emptyList<String>(), after.folders["f"]?.map { it.name })
        assertEquals(listOf(made.id), after.unread["f"]?.map { it.id })
    }

    /*
     * The server refused this account's drive while a folder of it was being listed: that listing, landing after, isn't drawn,
     * neither what opened nor what didn't. One begun since is, and so is another workspace's (a family's, a share's) whenever
     * it was begun. Fails if a listing from before the refusal puts the drive back on the screen.
     */
    @Test
    fun aListingBegunBeforeTheDriveWasRefusedIsNotDrawn() {
        val row = model.state.value.folders[server.root]!!.single { it.name == "Trips" }
        val own = row.node.workspaceId
        val begun = DriveState.stamp()
        val refused = DriveState(ownWorkspace = own, folders = mapOf("f" to listOf(row))).withoutDrive(own, emptySet(), DriveState.stamp())
        assertNull(refused.folders["f"])
        assertNull("drawn from before the refusal", refused.with("f", Listed(listOf(row)), begun).folders["f"])
        assertNull("said from before the refusal", refused.with("f", Listed(emptyList(), listOf(row.node)), begun).unread["f"])
        assertEquals(listOf("Trips"), refused.with("f", Listed(listOf(row)), DriveState.stamp()).folders["f"]?.map { it.name })
        val another = DriveState(ownWorkspace = "another").withoutDrive("another", emptySet(), DriveState.stamp())
        assertEquals(listOf("Trips"), another.with("f", Listed(listOf(row)), begun).folders["f"]?.map { it.name })
    }

    /*
     * A listing with nothing drawn ahead of it, or nothing it lacks, is drawn as it came: the same list, not a copy built
     * row by row. Fails if an ordinary refresh rebuilds every folder's rows.
     */
    @Test
    fun aListingWithNothingToKeepIsDrawnAsItCame() {
        val row = model.state.value.folders[server.root]!!.single { it.name == "Trips" }
        val plain = Listed(listOf(row))
        assertSame(plain.rows, DriveState().with("f", plain, DriveState.stamp()).folders["f"])
        val begun = DriveState.stamp()
        val ahead = DriveState(folders = mapOf("f" to emptyList())).withRow("f", row)
        val holding = Listed(listOf(row))
        assertSame("the listing has the row drawn ahead", holding.rows, ahead.with("f", holding, begun).folders["f"])
    }
}
