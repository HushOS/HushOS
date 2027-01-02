package com.hushos.app.ui.drive

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.setContent
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.SaveableStateRegistry
import androidx.core.app.ActivityOptionsCompat
import androidx.lifecycle.viewModelScope
import androidx.work.WorkManager
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.freshMirror
import com.hushos.app.data.signOutEnded
import com.hushos.app.data.transfers.FailedTransfers
import com.hushos.app.data.transfers.JobNames
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.WaitingCopies
import com.hushos.app.data.vault.OwedPhoto
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.freshCompose
import com.hushos.app.data.transfers.UploadPlace
import com.hushos.app.ui.HushOSTheme
import com.hushos.app.ui.drive.DriveViewModel.Conflict
import com.hushos.app.ui.drive.DriveViewModel.Outgoing
import com.hushos.app.ui.drive.DriveViewModel.Pick
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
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
        freshCompose()
        WorkManagerTestInitHelper.initializeTestWorkManager(app)
        server.file(trips, "Menu.txt", "theirs".toByteArray())
        server.file(elsewhere, "Plan.txt", "theirs".toByteArray())
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        val start = model.loadRoot()
        listOf(trips, elsewhere).forEach { model.refresh(it) }
        // The top folder too: a listing builds the catalogue without it, and until it is known no folder counts as this
        // drive's own, so a file picked for one is sent at once instead of queued. And the start to its end: it draws every
        // folder there is once more, over what a test drew.
        eventually("open, both listed") {
            start.isCompleted && model.state.value.rootId != null && model.searchesEverything() &&
                listOf(trips, elsewhere).all { model.state.value.folders[it]?.size == 1 } && model.state.value.loading.isEmpty()
        }
    }

    @After
    fun close() {
        server.beforeAnswer = null
        model.viewModelScope.cancel()
        server.close()
    }

    /*
     * Lets the main thread run until `check` holds, noting each notice as it shows. The clock stands still while a pick waits
     * for its folder, so a slow machine never uses the wait up.
     */
    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 20_000
        while (true) {
            val waits = ::model.isInitialized && model.state.value.transfers.any { it.waiting }
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(if (waits) 0 else 20))
            if (::model.isInitialized) model.state.value.notice?.text?.let { if (notices.lastOrNull() != it) notices.add(it) }
            if (check()) return
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} ${model.state.value.error} ${queued()} $notices")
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

    /*
     * A feed that never answers: the file waits on the panel from the start, and is queued under its own name all the same.
     * Then no network, and then known to be offline, when nothing is asked first. Fails if a pick shows nothing while it
     * waits, is lost, waits on, or waits for a server known to be out of reach.
     */
    @Test
    fun aPickIsQueuedWhenItsFolderCantCatchUp() {
        val held = CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) held.await(60, TimeUnit.SECONDS) }
        try {
            val slow = model.upload(listOf(Outgoing(picked("Later.txt"), "Later.txt")), trips)
            assertEquals(listOf("Later.txt" to true), model.state.value.transfers.map { it.name to it.waiting })
            assertEquals(0, opened.get())
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(CATCH_UP_MS))
            eventually("queued with the feed still held") { slow.isCompleted }
            assertEquals(1L, held.count)
            assertTrue("its wait is over", model.state.value.transfers.isEmpty())
            server.file(trips, "Late.txt", "theirs".toByteArray())
        } finally {
            held.countDown()
        }
        // The late answer is taken in before the network goes: landing after it, it would say that the server is reachable again.
        eventually("the late answer is in") { model.state.value.folders.getValue(trips).any { it.name == "Late.txt" } }
        server.beforeAnswer = { _, _ -> throw IOException("no network") }
        val offline = model.upload(listOf(Outgoing(picked("Notes.txt"), "Notes.txt")), trips)
        eventually("queued offline") { offline.isCompleted && model.state.value.unreachable }
        val asked = AtomicInteger()
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) asked.incrementAndGet() }
        val known = model.upload(listOf(Outgoing(picked("Route.txt"), "Route.txt")), trips)
        eventually("queued and drawn") { known.isCompleted && pending(trips).size == 3 }
        assertEquals(0, asked.get())
        assertEquals(listOf("Later.txt", "Notes.txt", "Route.txt"), queued())
        assertEquals(emptyList<String>(), notices)
    }

    /*
     * A sync ends well with a record still to pay, whose answer takes its time; meanwhile a pick finds no network. Then the
     * record is paid. Fails if that sync only then says the server is within reach: its answer is older than the lost network.
     */
    @Test
    fun aRecordPaidLateLeavesALaterOfflineLine() {
        val menu = model.state.value.folders.getValue(trips).single()
        val owed = Vault(app, DriveApi(Shared.session(app)!!)).owedPhotos
        owed.add(OwedPhoto(menu.node.workspaceId, menu.id, menu.node.currentVersion!!.id, "sealed", System.currentTimeMillis()))
        val (asked, held) = CountDownLatch(1) to CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/metadata")) { asked.countDown(); held.await(60, TimeUnit.SECONDS) } }
        try {
            model.refresh(trips, pulled = true)
            eventually("the record is being paid") { asked.count == 0L }
            server.beforeAnswer = { _, _ -> throw IOException("no network") }
            val offline = model.upload(listOf(Outgoing(picked("Notes.txt"), "Notes.txt")), trips)
            eventually("queued offline") { offline.isCompleted && model.state.value.unreachable }
        } finally {
            held.countDown()
        }
        eventually("paid") { owed.all().isEmpty() }
        repeat(25) {
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue("the offline line is gone, though nothing answered since", model.state.value.unreachable)
            Thread.sleep(20)
        }
    }

    /* A pick into a folder not on screen (Files' top, from Home). Fails if its names go unchecked, or the folder is drawn by it. */
    @Test
    fun aFolderNotOnScreenIsCheckedToo() {
        val undrawn = server.folder(server.root, "Undrawn")
        server.file(undrawn, "Notes.txt", "theirs".toByteArray())
        model.refresh(server.root)
        eventually("known") { model.state.value.folders[server.root]?.any { it.id == undrawn } == true }
        val upload = model.upload(listOf(Outgoing(picked("Notes.txt"), "Notes.txt")), undrawn)
        eventually("queued") { upload.isCompleted }
        assertEquals(listOf("Notes (2).txt") to false, queued() to (undrawn in model.state.value.folders))
    }

    /*
     * The screen goes while the first of two picked files is copied, and the app goes on. Fails if the next look at the queue
     * says nothing of either, or adds an empty file. In a pick after that, one the other app no longer gives has a row and the other goes up.
     */
    @Test
    fun aPickWhoseScreenWentIsSaid() {
        val copying = CountDownLatch(1)
        val stopped = CountDownLatch(1)
        val upload = model.upload(listOf(Outgoing(picked("One.txt") { copying.countDown(); stopped.await(20, TimeUnit.SECONDS) }, "One.txt"), Outgoing(picked("Two.txt"), "Two.txt")), trips)
        eventually("copying") { copying.count == 0L }
        upload.cancel()
        TransferQueue.sweep(app, emptyList())
        assertEquals("still being copied", emptyList<String>(), FailedTransfers.of(app).all().map { it.name })
        stopped.countDown()
        eventually("over") { upload.isCompleted }
        TransferQueue.sweep(app, emptyList())
        fun rows() = FailedTransfers.of(app).all().map { it.name to it.sourceGone() }.sortedBy { it.first }
        assertEquals(listOf("One.txt" to true, "Two.txt" to true), rows())
        val next = model.upload(listOf(Outgoing(picked("Gone.txt") { throw java.io.FileNotFoundException() }, "Gone.txt"), Outgoing(picked("Here.txt"), "Here.txt")), trips)
        eventually("done") { next.isCompleted }
        assertEquals(listOf("Gone.txt" to true, "One.txt" to true, "Two.txt" to true) to listOf("Here.txt"), rows() to queued())
    }

    private val queue get() = java.io.File(app.filesDir, "queue")

    /* The disk takes nothing new for the queue, nor a row, while `body` runs. */
    private fun onAFullDisk(body: () -> Unit) {
        val row = java.io.File(app.filesDir, FailedTransfers.STAGED).apply { assertTrue(mkdirs()) }
        queue.mkdirs()
        assertTrue(queue.setWritable(false))
        try { body() } finally { queue.setWritable(true); row.delete() }
    }

    private fun taken(name: String) = TransferQueue.capture(app, name).apply { parentFile!!.mkdirs(); writeText("sea") }
    private fun copies() = queue.walkTopDown().filter { it.name == WaitingCopies.COPY && it.isFile }.map { it.readText() }.sorted().toList()

    /* The server ends the session, and the same account signs in again after `between`. */
    private fun sessionEndsAndComesBack(between: () -> Unit) {
        val session = Shared.session(app)!!
        DriveViewModel::class.java.getDeclaredMethod("leaveSession").apply { isAccessible = true }.invoke(model)
        between()
        Shared.writeSession(app, session)
    }

    /* The session ends while "Scan 1.pdf" is copied, and comes back once it is whole. */
    private fun endedWhileScanning(meanwhile: () -> Unit) {
        val copying = CountDownLatch(1)
        val go = CountDownLatch(1)
        val upload = model.uploadScan(scan({ copying.countDown(); go.await(20, TimeUnit.SECONDS) }), trips, name = "Scan 1.pdf")
        eventually("copying") { copying.count == 0L }
        sessionEndsAndComesBack {
            meanwhile()
            go.countDown()
            eventually("over") { upload.isCompleted && TransferQueue.taken(app).list()!!.isEmpty() }
        }
    }

    /* A shared scan of 100 000 bytes, `midway` run once most of it is on the disk, then `end`. */
    private fun scan(midway: () -> Unit, end: () -> Int = { -1 }): Uri = Uri.parse("content://scanner/${System.nanoTime()}").also { uri ->
        shadowOf(app.contentResolver).registerInputStreamSupplier(uri) {
            object : java.io.InputStream() {
                private var at = 0
                override fun read(): Int { if (at == 80_000) midway(); return if (at++ < 100_000) 1 else end() }
            }
        }
    }
    private fun failed() = model.state.value.transfers.filter { it.failed }

    /*
     * A photo is taken with no room to queue it, then there is room, and Retry. Fails if the photo is gone (it is nowhere
     * else), if nothing says so, or if its Retry goes under a second name because the first was never let go of.
     */
    @Test
    fun aPhotoTheQueueRefusesStaysForItsRetry() {
        val photo = taken("Photo 1.jpg")
        onAFullDisk {
            val upload = model.uploadTaken(photo, trips)
            eventually("tried") { upload.isCompleted }
        }
        assertEquals(listOf("Photo 1.jpg" to TransferQueue.NOT_KEPT), failed().map { it.name to it.message })
        assertEquals("sea" to emptyList<String>(), photo.readText() to queued())
        failed().single().retry!!()
        eventually("queued") { queued().isNotEmpty() }
        assertEquals(listOf("Photo 1.jpg") to emptyList<String>(), queued() to failed().map { it.name })
        assertTrue("the queue has it", !photo.exists() && queue.walkTopDown().any { it.isFile && it.readText() == "sea" })
        // Removed by the person: only then does one go without an upload.
        val other = taken("Photo 2.jpg")
        onAFullDisk { val upload = model.uploadTaken(other, trips); eventually("tried") { upload.isCompleted } }
        failed().single().dismiss!!()
        assertTrue(!other.exists())
    }

    /*
     * A scan can't be moved out of the scanner's own place. Fails if the scanner's file goes with nothing in its stead, or if a
     * sign-out, which takes it, doesn't count it.
     */
    @Test
    fun aScanTheDiskRefusesStaysForItsRetry() {
        val scan = java.io.File(app.cacheDir, "scanner/1.pdf").apply { parentFile!!.mkdirs(); writeText("receipt") }
        val inTheWay = TransferQueue.taken(app).apply { deleteRecursively(); writeText("") }
        val upload = model.uploadScan(Uri.fromFile(scan), trips)
        eventually("tried") { upload.isCompleted }
        assertEquals("receipt" to 1, scan.readText() to failed().size)
        inTheWay.delete()
        assertEquals(1, unsent())
        failed().single().retry!!()
        eventually("queued") { queued().size == 1 }
        assertEquals("once, now that the queue has it", 1, unsent())
        assertTrue(!scan.exists() && queue.walkTopDown().any { it.isFile && it.readText() == "receipt" })
    }

    /*
     * The app locks over a scan the disk refused, and still refuses. Fails if the scan is left with the scanner, where nobody looks for
     * it, if a sign-out doesn't count it meanwhile, or if it hasn't its row with Retry again after the unlock.
     */
    @Test
    fun aScanTheDiskRefusesIsThereAfterALock() {
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val scan = java.io.File(app.cacheDir, "scanner/1.pdf").apply { parentFile!!.mkdirs(); writeText("receipt") }
        val inTheWay = TransferQueue.taken(app).apply { deleteRecursively(); writeText("") }
        try {
            onAFullDisk {
                val upload = model.uploadScan(Uri.fromFile(scan), trips, name = "Scan 1.pdf")
                eventually("tried") { upload.isCompleted }
                assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
                lock.lock(app)
                eventually("locked") { model.state.value.gate == Gate.LOCKED }
                repeat(20) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(20) }
                assertEquals("receipt" to 0, scan.readText() to failed().size)
                assertTrue(lock.unlock(app, name, key))
                eventually("its row is back") { model.state.value.gate == Gate.SIGNED_IN && failed().map { it.name } == listOf("Scan 1.pdf") }
            }
            inTheWay.delete()
            assertEquals(1, unsent())
            model.loadRoot()
            model.refresh(trips)
            eventually("listed") { model.state.value.folders[trips]?.size == 1 }
            failed().single().retry!!()
            eventually("queued") { queue.walkTopDown().any { it.isFile && it.readText() == "receipt" } }
            assertTrue(!scan.exists())
        } finally { lock.forget() }
    }

    /*
     * There is room again as the app locks, but the disk doesn't let go of the scanner's file. Fails if the scan, safe in the queue by
     * then, has a second row over an empty file.
     */
    @Test
    fun aScanTheLockHandedOverHasOneRow() {
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val folder = java.io.File(app.cacheDir, "scanner").apply { mkdirs() }
        val scan = java.io.File(folder, "1.pdf").apply { writeText("receipt") }
        val inTheWay = TransferQueue.taken(app).apply { deleteRecursively(); writeText("") }
        try {
            onAFullDisk { model.uploadScan(Uri.fromFile(scan), trips, name = "Scan 1.pdf").let { eventually("tried") { it.isCompleted } } }
            inTheWay.delete()
            assertTrue(folder.setWritable(false))
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            lock.lock(app)
            eventually("handed over") { model.state.value.gate == Gate.LOCKED && copies() == listOf("receipt") && scan.length() == 0L }
            assertTrue(lock.unlock(app, name, key))
            eventually("open") { model.state.value.gate == Gate.SIGNED_IN }
            repeat(20) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(20) }
            assertEquals(emptyList<String>() to 1, failed().map { it.name } to unsent())
        } finally { folder.setWritable(true); lock.forget() }
    }

    /*
     * The app locks while a scan is being copied, and only then the disk refuses it. Fails if nobody asks the queue for it any more: with
     * the app stopped before the unlock, nothing would know of it.
     */
    @Test
    fun aScanRefusedAfterTheLockIsHandedOverToo() {
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val scan = java.io.File(app.cacheDir, "scanner/1.pdf").apply { parentFile!!.mkdirs(); writeText("receipt") }
        TransferQueue.taken(app).apply { deleteRecursively(); writeText("") }
        val (copying, go) = CountDownLatch(1) to CountDownLatch(1)
        shadowOf(app.contentResolver).registerInputStreamSupplier(Uri.fromFile(scan)) { copying.countDown(); go.await(20, TimeUnit.SECONDS); scan.inputStream() }
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            val upload = model.uploadScan(Uri.fromFile(scan), trips, name = "Scan 1.pdf")
            eventually("copying") { copying.count == 0L }
            lock.lock(app)
            eventually("locked") { model.state.value.gate == Gate.LOCKED }
            repeat(10) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(20) }
            go.countDown()
            eventually("handed over, still locked") { upload.isCompleted && copies() == listOf("receipt") }
            assertEquals(Gate.LOCKED, model.state.value.gate)
        } finally { lock.forget() }
    }

    /*
     * The app locked with Google's scanner open, and the scan is finished then. Fails if it is lost for want of an open drive: the
     * scanner has it nowhere else.
     */
    @Test
    fun aScanFinishedBehindTheLockIsThereAfterIt() {
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val scan = java.io.File(app.cacheDir, "scanner/1.pdf").apply { parentFile!!.mkdirs(); writeText("receipt") }
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            lock.lock(app)
            eventually("locked") { model.state.value.gate == Gate.LOCKED && model.currentVault == null }
            val upload = model.uploadScan(Uri.fromFile(scan), trips, name = "Scan 1.pdf")
            eventually("kept") { upload.isCompleted && copies() == listOf("receipt") }
            assertTrue(lock.unlock(app, name, key))
            eventually("its row") { model.state.value.gate == Gate.SIGNED_IN && toRetry() == listOf("Scan 1.pdf") }
        } finally { lock.forget() }
    }

    /*
     * A scan comes back behind the lock, and the app is unlocked while it is still being copied. Fails if nobody is told of it: its account
     * is noted as it comes back, not looked for once it is whole.
     */
    @Test
    fun aScanStillCopiedAtTheUnlockHasItsRow() {
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val copying = CountDownLatch(2)
        val go = CountDownLatch(1)
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            lock.lock(app)
            eventually("locked") { model.state.value.gate == Gate.LOCKED && model.currentVault == null }
            // One for a folder, and one whose folder nobody remembers.
            val uploads = listOf("Scan 1.pdf" to trips, "Scan 2.pdf" to null).map { (scanned, into) -> model.uploadScan(scan({ copying.countDown(); go.await(20, TimeUnit.SECONDS) }), into, name = scanned) }
            eventually("copying") { copying.count == 0L }
            assertTrue(lock.unlock(app, name, key))
            eventually("open") { model.state.value.gate == Gate.SIGNED_IN }
            go.countDown()
            eventually("their rows") { uploads.all { it.isCompleted } && toRetry().sorted() == listOf("Scan 1.pdf", "Scan 2.pdf") }
        } finally { go.countDown(); lock.forget() }
    }

    /* Two scans the disk refused, of one name, retried at once. Fails if one takes the other's place, or its name. */
    @Test
    fun twoScansRetriedAtOnceBothArrive() {
        val inTheWay = TransferQueue.taken(app).apply { deleteRecursively(); writeText("") }
        val scans = listOf("receipt", "warranty").map { text -> java.io.File(app.cacheDir, "scanner/$text.pdf").apply { parentFile!!.mkdirs(); writeText(text) } }
        val tried = scans.map { model.uploadScan(Uri.fromFile(it), trips, name = "Scan 1.pdf") }
        eventually("tried") { tried.all { it.isCompleted } }
        inTheWay.delete()
        assertEquals(2, failed().size)
        failed().forEach { it.retry!!() }
        eventually("queued") { queued().size == 2 }
        assertEquals(listOf("Scan 1 (2).pdf", "Scan 1.pdf") to listOf("receipt", "warranty"), queued() to copies())
    }

    /* The queue is looked at while a scan is copied, by a process that knows nothing of it, and the scan then breaks off. Fails if half of one is taken for a scan. */
    @Test
    fun halfAScanIsNoScan() {
        val upload = model.uploadScan(scan({
            WaitingCopies.forgetClaims()
            TransferQueue.taken(app).listFiles()!!.forEach { assertTrue(it.length() > 0 && it.setLastModified(1_000L)) }
            TransferQueue.sweep(app, emptyList())
        }, end = { throw IOException("gone") }), trips)
        eventually("over") { upload.isCompleted && notices.isNotEmpty() }
        assertEquals(Triple(emptyList<String>(), emptyList<String>(), emptyList<String>()), Triple(FailedTransfers.of(app).all().map { it.name }, copies(), TransferQueue.taken(app).list()!!.toList()))
    }

    /*
     * The session ends while a scan is copied, a photo's row waiting for its Retry, and the same account signs in again. Fails if
     * either is gone, or has no row.
     */
    @Test
    fun whatWasTakenWaitsForTheAccountToComeBack() {
        val photo = taken("Photo 1.jpg")
        onAFullDisk { val upload = model.uploadTaken(photo, trips); eventually("tried") { upload.isCompleted } }
        endedWhileScanning {}
        TransferQueue.sweep(app, emptyList())
        assertEquals(listOf("Photo 1.jpg", "Scan 1.pdf"), FailedTransfers.of(app).all().map { it.name }.sorted())
        assertEquals(2 to emptyList<String>(), copies().size to queued())
    }

    /* The account is wiped instead. Fails if the scan is there for whoever signs in next. */
    @Test
    fun whatWasTakenGoesWithTheAccount() {
        endedWhileScanning { com.hushos.app.data.transfers.Reservations.wipe(app.filesDir) }
        TransferQueue.sweep(app, emptyList())
        assertEquals(emptyList<String>() to emptyList<String>(), FailedTransfers.of(app).all().map { it.name } to copies())
    }

    /* An upload is cancelled and the disk keeps its copy. Fails if its row offers a Retry, which "Retry failed" would press. */
    @Test
    fun aCancelledUploadOnlyOffersRemove() {
        val upload = model.upload(listOf(Outgoing(picked("Notes.txt"), "Notes.txt")), trips)
        eventually("queued") { upload.isCompleted && model.state.value.queued.any { it.name == "Notes.txt" } }
        val shut = queue.listFiles()!!.toList() + queue
        shut.forEach { assertTrue(it.setWritable(false)) }
        try {
            model.state.value.queued.single { it.name == "Notes.txt" }.cancel!!()
            eventually("listed") { model.state.value.queued.any { it.failed } }
        } finally {
            shut.forEach { it.setWritable(true) }
        }
        val row = model.state.value.queued.single { it.failed }
        assertEquals(listOf("Notes.txt", TransferQueue.CANCELLED, null), listOf(row.name, row.message, row.retry))
        row.dismiss!!()
        eventually("removed") { model.state.value.queued.none { it.failed } && copies().isEmpty() }
    }

    /* A copy whose folder nobody knows is retried, and its session ends while Files is read. Fails if it is queued with no account, or its row goes. */
    @Test
    fun aRetryWhoseSessionEndsWaitsForTheAccount() {
        val dir = java.io.File(queue, java.util.UUID.randomUUID().toString()).apply { mkdirs() }
        java.io.File(dir, WaitingCopies.COPY).writeText("sea")
        JobNames.of(app).put(dir.name, "Beach.jpg")
        TransferQueue.startupSweep(app)
        eventually("its row") { model.state.value.queued.any { it.failed && it.retry != null } }
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) { asked.countDown(); answer.await(20, TimeUnit.SECONDS) } }
        model.state.value.queued.single { it.failed }.retry!!()
        eventually("Files is being read") { asked.count == 0L }
        sessionEndsAndComesBack {
            answer.countDown()
            repeat(25) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(200)); Thread.sleep(20) }
        }
        assertEquals(emptyList<String>() to listOf("Beach.jpg"), queued() to FailedTransfers.of(app).all().map { it.name })
    }

    /*
     * Another app shares a file while HushOS is locked, or it locks with the sheet open. Fails if that is taken for a phone that is
     * offline: the last folder's name shows, and Save does nothing and says nothing.
     */
    @Test
    fun aLockedPhoneOffersNoFolderToSaveInto() {
        com.hushos.app.data.drive.Places.used(app, com.hushos.app.data.drive.Places.Folder(server.root, "Taxes"))
        val lock = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        fun share() = SaveViewModel(app).also {
            it.start(android.content.Intent(android.content.Intent.ACTION_SEND).putExtra(android.content.Intent.EXTRA_STREAM, picked("One.txt")))
        }
        val key = com.hushos.core.randomBytes(32u)
        assertTrue(com.hushos.app.data.account.AppLock.turnOn(app, Shared.session(app)!!, lock, key))
        // It locks while the sheet looks for its folder: at the sheet's own first request, not at one of the app's.
        server.beforeAnswer = { _, path -> if (path.startsWith("drive/")) com.hushos.app.data.account.AppLock.lock(app) }
        val looking = share()
        var offered = false
        val watch = androidx.compose.runtime.snapshots.Snapshot.registerGlobalWriteObserver { if (looking.folder != null) offered = true }
        try { eventually("looked") { looking.phase == SaveViewModel.Phase.LOCKED } } finally { watch.dispose() }
        assertFalse("the last folder showed on a locked phone", offered)
        server.beforeAnswer = null
        assertTrue(com.hushos.app.data.account.AppLock.unlock(app, lock, key))
        val open = share()
        eventually("opened") { open.folder != null && open.canSave }
        // One nobody touches, and one whose save, gone wrong meanwhile, ends on a locked phone.
        val idle = share()
        val saving = share()
        eventually("opened") { listOf(idle, saving).all { it.folder != null && it.canSave } }
        assertTrue(saving.items.single().copy!!.delete())
        saving.save()
        com.hushos.app.data.account.AppLock.lock(app)
        open.save()
        val shut = share()
        val sheets = listOf(looking, open, shut, idle, saving)
        try {
            for (sheet in sheets) {
                eventually("asked for the check") { sheet.phase == SaveViewModel.Phase.LOCKED }
                assertNull(sheet.folder)
            }
            assertEquals(emptyList<String>(), queued())
            assertTrue("what was shared went with the lock", open.canSave && open.items.single().copy!!.isFile)
            // Opened in HushOS itself: the sheet goes on.
            assertTrue(com.hushos.app.data.account.AppLock.unlock(app, lock, key))
            eventually("went on") { idle.phase == SaveViewModel.Phase.READY && idle.folder != null }
        } finally { com.hushos.app.data.account.AppLock.forget(); sheets.forEach { it.viewModelScope.cancel() } }
    }

    /*
     * `names`, One.txt alone if none, shared to a sheet while App lock is on, in `body`. What a lock closes on another thread is closed where `body` runs
     * `closing`, so it comes as late as a slow phone would have it; `unlock` is the phone's check, passed.
     */
    private inner class SharedUnderLock(val sheet: SaveViewModel, val closing: ArrayList<() -> Unit>, val unlock: () -> Unit) {
        fun lock() = com.hushos.app.data.account.AppLock.lock(app)
        fun close() { closing.toList().forEach { it() }; closing.clear() }
        /* What the sheet shows of the drive. */
        val shown get() = listOfNotNull(sheet.folder?.name, sheet.root?.name) + sheet.families.map { it.name }
        fun opened() = eventually("opened") { sheet.folder != null && sheet.canSave }
        /* Whatever the sheet had under way has ended; its look at the lock goes on for ever. */
        fun settled() = eventually("nothing under way") { sheet.viewModelScope.coroutineContext.job.children.count() == 1 }
        fun saved() = sheet.phase == SaveViewModel.Phase.DONE || sheet.phase == SaveViewModel.Phase.ASK
    }
    private fun sharedUnderLock(vararg names: String = arrayOf("One.txt"), body: SharedUnderLock.() -> Unit) {
        val lock = com.hushos.app.data.account.AppLock
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val key = com.hushos.core.randomBytes(32u)
        val aside = lock.aside
        val closing = ArrayList<() -> Unit>()
        // What asks the server from here on is the sheet.
        model.viewModelScope.cancel()
        assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
        lock.aside = { closing += it }
        val sheet = SaveViewModel(app)
        try {
            sheet.start(android.content.Intent(android.content.Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(android.content.Intent.EXTRA_STREAM, ArrayList(names.map { picked(it) })))
            SharedUnderLock(sheet, closing) { assertTrue(lock.unlock(app, name, key)) }.body()
        } finally {
            server.beforeAnswer = null
            lock.aside = aside
            closing.forEach { it() }
            lock.forget()
            sheet.viewModelScope.cancel()
        }
    }

    /*
     * Save is pressed right after the app locked, its drive not closed yet. Fails if the file is queued, if the sheet still shows a
     * folder, or if what was shared isn't there to be saved after the unlock.
     */
    @Test
    fun aSaveAfterTheLockIsRefusedAndGoesOnAfterTheUnlock() = sharedUnderLock {
        opened()
        lock()
        assertEquals("before anything else runs", SaveViewModel.Phase.LOCKED to emptyList<String>(), sheet.phase to shown)
        sheet.save()
        settled()
        assertEquals(SaveViewModel.Phase.LOCKED to emptyList<String>(), sheet.phase to queued())
        assertEquals("mine", sheet.items.single().copy!!.readText())
        close()
        unlock()
        opened()
        sheet.save()
        eventually("saved") { saved() }
        assertEquals(listOf("One.txt"), queued())
    }

    /* The press right as the time runs out, which nobody looked at yet. Fails if only a lock somebody else made counts. */
    @Test
    fun aSaveWhoseTimeRanOutIsRefused() = sharedUnderLock {
        opened()
        val lock = com.hushos.app.data.account.AppLock
        val clock = lock.clock
        var now = 1_000L
        lock.clock = { now }
        try {
            assertTrue("it has some time left", lock.left(app)!! > 0)
            now += 3_600_000L
            sheet.save()
            assertEquals(SaveViewModel.Phase.LOCKED, sheet.phase)
            settled()
            assertEquals(emptyList<String>(), queued())
        } finally {
            lock.clock = clock
            // It is back, for the tests after this one too.
            unlock()
        }
    }

    /*
     * Save is pressed, and the app locks and closes the drive before the file is handed over. Fails if the file isn't queued, or if
     * the sheet, done, comes back: locked, or open again after the unlock.
     */
    @Test
    fun aSaveBeforeTheLockIsQueued() = sharedUnderLock {
        opened()
        sheet.save()
        assertEquals(SaveViewModel.Phase.SAVING, sheet.phase)
        lock()
        close()
        eventually("saved") { saved() }
        assertEquals(listOf("One.txt"), queued())
        val done = sheet.phase
        unlock()
        settled()
        assertEquals(done, sheet.phase)
        assertEquals(listOf("One.txt"), queued())
    }

    /*
     * Two files of one name: the first is queued, and as the app locks the disk refuses the second, which goes on after the unlock.
     * Fails if it is queued under the first one's name, which the folder doesn't show yet.
     */
    @Test
    fun aSecondFileOfOneNameKeepsItsOwnOverALock() = sharedUnderLock("One.txt", "One.txt") {
        opened()
        settled()
        val refused = java.util.concurrent.atomic.AtomicBoolean()
        // The sheet notes each file as the queue has it, before it hands over the next.
        val watch = androidx.compose.runtime.snapshots.Snapshot.registerGlobalWriteObserver {
            if (!refused.get() && queued().size == 1 && refused.compareAndSet(false, true)) { queue.setWritable(false); lock() }
        }
        try {
            sheet.save()
            settled()
        } finally {
            watch.dispose()
            queue.setWritable(true)
        }
        assertEquals(SaveViewModel.Phase.LOCKED to listOf("One.txt"), sheet.phase to queued())
        close()
        unlock()
        eventually("saved") { saved() }
        assertEquals(listOf("One (2).txt", "One.txt"), queued())
    }

    /* The app locks right before the folder that was found is shown. Fails if a locked phone has it, for however short. */
    @Test
    fun aFolderFoundBeforeTheLockIsNotShownAfterIt() = aFolderFoundBefore { lock() }

    /* The same by another thread, of which the sheet hears only behind the folder. */
    @Test
    fun aFolderFoundBeforeAnotherThreadLocksIsNotShown() = aFolderFoundBefore { Thread { lock() }.apply { start(); join() } }

    private fun aFolderFoundBefore(locks: SharedUnderLock.() -> Unit) = sharedUnderLock {
        // One step of the main thread at a time, so that it stops with the folder still to come.
        val main = shadowOf(Looper.getMainLooper())
        val until = System.currentTimeMillis() + 20_000
        while (sheet.root == null && System.currentTimeMillis() < until) if (main.isIdle) Thread.sleep(5) else main.runOneTask()
        assertEquals("the folder is still to come", listOf("Files"), shown)
        // Its answer waits for the main thread.
        while (main.isIdle && System.currentTimeMillis() < until) Thread.sleep(5)
        locks()
        repeat(200) {
            assertNull(sheet.folder)
            if (!main.isIdle) main.runOneTask()
            Thread.sleep(2)
        }
        assertEquals(SaveViewModel.Phase.LOCKED to emptyList<String>(), sheet.phase to shown)
    }

    /*
     * Opened after an unlock, the sheet still asks for the families as the app locks again. Fails if it only hears of that lock once
     * they answered: the folder shows until then.
     */
    @Test
    fun aSecondLockIsSeenWhileTheFamiliesAreAskedFor() = sharedUnderLock {
        opened()
        lock()
        close()
        eventually("locked") { sheet.phase == SaveViewModel.Phase.LOCKED }
        val (asked, go) = CountDownLatch(1) to CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.startsWith("groups")) { asked.countDown(); go.await(60, TimeUnit.SECONDS) } }
        try {
            unlock()
            eventually("open, its families asked for") { sheet.folder != null && asked.count == 0L }
            lock()
            eventually("locked again") { sheet.phase == SaveViewModel.Phase.LOCKED }
            assertEquals("before they answered", 1L, go.count)
            assertEquals(emptyList<String>(), shown)
        } finally { go.countDown() }
    }

    /*
     * Three files are shared, and Android empties the cache of one before Save. Fails if the sheet closes without a word, if
     * the others aren't added, or if they can be added a second time.
     */
    @Test
    fun aSharedFileThatWentIsSaid() {
        val files = listOf("One.txt", "Two.txt", "Three.txt").map { picked(it) }
        val sheet = SaveViewModel(app)
        sheet.start(android.content.Intent(android.content.Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(android.content.Intent.EXTRA_STREAM, ArrayList(files)))
        eventually("copied") { sheet.folder != null && sheet.items.size == 3 && sheet.items.all { it.copy != null } }
        assertTrue(sheet.items[1].copy!!.delete())
        sheet.save()
        eventually("saved") { sheet.phase != SaveViewModel.Phase.SAVING }
        assertEquals("“${sheet.items[1].name}” wasn’t added. Free up some space, then add it again.", sheet.problem)
        assertEquals(Triple(SaveViewModel.Phase.READY, 2, false), Triple(sheet.phase, queued().size, sheet.canSave))
        sheet.viewModelScope.cancel()
    }

    /*
     * Three picked files on a full disk: the first stops coming halfway, and only the last gets a row, some room being back.
     * Fails if that isn't said, if the number leaves out the one with a row, or if half a copy stays and takes the rest's room.
     */
    @Test
    fun aPickTheDiskHasNoRoomForIsSaid() {
        val half = Uri.parse("content://picked/half")
        shadowOf(app.contentResolver).registerInputStreamSupplier(half) {
            object : java.io.InputStream() {
                private var left = 100_000
                override fun read(): Int = if (left-- > 0) 1 else throw IOException("No space left on device")
            }
        }
        var staged = listOf("not looked")
        val next = picked("Next.txt") { staged = app.cacheDir.resolve("staged").walkTopDown().filter { it.length() > 4_096 && it.isFile }.map { it.path }.toList() }
        val last = picked("Last.txt") { app.filesDir.resolve(FailedTransfers.STAGED).delete(); throw java.io.FileNotFoundException() }
        onAFullDisk {
            val upload = model.upload(listOf(Outgoing(half, "Half.mov"), Outgoing(next, "Next.txt"), Outgoing(last, "Last.txt")), trips)
            eventually("tried") { upload.isCompleted && notices.isNotEmpty() }
        }
        assertEquals(emptyList<String>(), staged)
        assertEquals(listOf("Last.txt"), FailedTransfers.of(app).all().map { it.name })
        assertEquals(listOf("3 files weren’t added. Free up some space, then add them again."), notices)
        assertEquals(emptyList<String>(), queued())
    }

    /* The account's files are wiped while its picked file is copied, in vain. Fails if a row then names it to the next account. */
    @Test
    fun aFileThatDidNotComeInBeforeASignOutIsNotNamedAfterIt() {
        val upload = model.upload(listOf(Outgoing(picked("Salary.txt") { com.hushos.app.data.transfers.Reservations.wipe(app.filesDir); FailedTransfers.of(app).forgetWhere { true }; throw java.io.FileNotFoundException() }, "Salary.txt")), trips)
        eventually("over") { upload.isCompleted }
        assertEquals(emptyList<String>(), FailedTransfers.of(app).all().map { it.name })
    }

    /* A Replace goes up under the name it replaces, saying nothing. Fails if that name counts as taken, by its own file. */
    @Test
    fun aReplacementKeepsItsName() {
        val upload = model.upload(listOf(Outgoing(picked("Menu.txt"), "Menu.txt", model.state.value.folders.getValue(trips).single())), trips)
        eventually("queued") { upload.isCompleted }
        assertEquals(listOf("Menu.txt") to emptyList<String>(), queued() to notices)
    }

    /* A drawing has no date taken. Fails if someone who adds it on Photos isn't told it isn't there, or someone adding it to a folder is. */
    @Test
    fun photosTellsWhatItLeavesOut() {
        fun add(fromPhotos: Boolean, vararg names: String) {
            val then = queued().size + names.size
            model.uploadPicked(names.map { picked(it) }, trips, "Trips", UploadPlace.OWN, fromPhotos) { _, _ -> }
            eventually("queued") { queued().size == then && model.state.value.transfers.none { it.waiting } }
        }
        add(fromPhotos = false, "Plan.png")
        add(fromPhotos = true, "Beach.jpg")
        assertEquals(emptyList<String>(), notices)
        add(fromPhotos = true, "Drawing.png", "Pier.jpg")
        eventually("told") { notices.isNotEmpty() }
        assertEquals(listOf("1 photo has no date, so it’ll only show in My files."), notices)
    }

    /* Two drawings of one name, added on Photos at once. Fails if anything is waited for between a name being settled and taken. */
    @Test
    fun twoAddedOnPhotosAtOnceGetTwoNames() {
        val uploads = List(2) { model.upload(listOf(Outgoing(picked("Plan.png"), "Plan.png")), trips, Pick(model.currentVault, UploadPlace.OWN, fromPhotos = true)) }
        eventually("queued") { uploads.all { it.isCompleted } }
        assertEquals(listOf("Plan (2).png", "Plan.png"), queued())
    }

    /*
     * Three drawings added on Photos, two of names that are taken: one is skipped and one kept beside. Fails if the skipped one
     * is counted among those Photos won't have, or the other isn't.
     */
    @Test
    fun photosCountsNothingThatWasSkipped() {
        for (name in listOf("Map.png", "Sign.png")) server.file(trips, name, "theirs".toByteArray())
        model.refresh(trips)
        eventually("listed") { model.state.value.folders.getValue(trips).map { it.name }.containsAll(listOf("Map.png", "Sign.png")) }
        var asked = emptyList<DriveViewModel.Clash>()
        model.uploadPicked(listOf("Map.png", "Sign.png", "Plan.png").map { picked(it) }, trips, "Trips", UploadPlace.OWN, fromPhotos = true) { clashes, _ -> clashes.first().pick.hold(); asked = clashes }
        eventually("asked") { asked.size == 2 }
        model.uploadAnswered(asked.zip(listOf(Conflict.SKIP to "Map.png", Conflict.KEEP_BOTH to "Sign (2).png")))
        eventually("told") { notices.isNotEmpty() }
        assertEquals(listOf("2 photos have no date, so they’ll only show in My files."), notices)
    }

    /*
     * One pick with a free file and two to ask about, in two folders, each name then taken by another device: nothing is said
     * while its questions are open, and one notice counts all three once they are answered. A pick whose questions are
     * cancelled still says what became of its free file. Fails if a pick says a notice per upload or folder, or none.
     */
    @Test
    fun aPickSaysOneNoticeOnceItsQuestionsAreAnswered() {
        fun pick(free: String): List<DriveViewModel.Clash> {
            val pick = Pick(model.currentVault, UploadPlace.OWN)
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

    /* What a screen opens to pick from, noted. */
    private class Pickers : ActivityResultRegistryOwner {
        val opened = ArrayList<Int>()
        override val activityResultRegistry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?) { opened.add(requestCode) }
        }
    }

    /* The add menu as a screen holds it, its pickers answered by `answer`. */
    private inner class Menu(folder: String?, name: String = "") {
        private val saved = SaveableStateRegistry(null) { true }
        /* What Android would keep of the screen now. */
        fun kept() = saved.performSave().values.toList().toString()
        private val pickers = Pickers()
        private var shown by mutableStateOf(true)
        /* The folder on screen, and its name. */
        var at by mutableStateOf(folder to name)
        lateinit var adder: Adder

        init {
            Robolectric.buildActivity(ComponentActivity::class.java).setup().get().setContent {
                HushOSTheme {
                    val state by model.state.collectAsState()
                    CompositionLocalProvider(LocalActivityResultRegistryOwner provides pickers, LocalSaveableStateRegistry provides saved) { if (shown) adder = addInto(model, state, at.first, at.second) }
                }
            }
            eventually("composed") { ::adder.isInitialized }
        }

        fun answer(launch: () -> Unit, result: Any) = answer(open(launch), result)
        fun open(launch: () -> Unit): Int { launch(); return pickers.opened.last() }
        fun answer(request: Int, result: Any) { pickers.activityResultRegistry.dispatchResult(request, result) }

        fun leave() {
            shown = false
            repeat(5) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(20)) }
        }
    }

    /*
     * Android stopped the app while its picker was open on Files' top folder; the picked file comes back as the drive is only
     * opening, its top folder not known yet. It goes up there once it is. One whose session ends first goes nowhere, the next
     * sign-in's drive included. Fails if a picked file is dropped without a word, or added to a drive it wasn't picked for.
     */
    @Test
    fun aPickThatComesBackBeforeTheDriveIsOpenWaitsForIt() {
        val session = Shared.session(app)!!
        fun restart() {
            model.viewModelScope.cancel()
            model = DriveViewModel(app)
            eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
            assertEquals("its drive isn't open yet", null, model.state.value.rootId)
            Menu(null).let { it.answer(it.adder.pickFiles, listOf(picked("Notes.txt"))) }
        }
        restart()
        model.signOut()
        eventually("signed out") { model.state.value.gate == Gate.SIGNED_OUT && signOutEnded() }
        val again = session.copy(token = "again-" + java.util.UUID.randomUUID())
        server.renewed.add(again.token)
        FamilyFixture.signIn(server, "picked-names-again")
        Shared.writeSession(app, again)
        DriveViewModel::class.java.getDeclaredMethod("signedIn", com.hushos.app.data.account.SessionUser::class.java).apply { isAccessible = true }
            .invoke(model, com.hushos.app.data.account.SessionUser(session.userId, "", "", 0uL))
        model.loadRoot()
        eventually("the next drive is open") { model.searchesEverything() }
        assertEquals(emptyList<String>(), queued())

        restart()
        model.loadRoot()
        eventually("queued and drawn at the top") { pending(server.root) == listOf("Notes.txt") }
        assertEquals(listOf("Notes.txt"), queued())
    }

    /*
     * The drive never opens after the app came back with a picked file and a photo: after a minute that is said, the photo,
     * which is nowhere else, has a row, and neither goes up later by itself. Fails if they wait on unsaid, or the photo goes.
     */
    @Test
    fun whatWasPickedIsGivenUpAloudWhenTheDriveNeverOpens() {
        model.viewModelScope.cancel()
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        Menu(null).let { it.answer(it.adder.pickFiles, listOf(picked("Notes.txt"))) }
        val photo = taken("Photo.jpg")
        val from = model.currentVault
        model.intoFolder(null, dropped = { model.leaveTaken(photo, from) }) { model.uploadTaken(photo, it) }
        repeat(3) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(20)) }
        assertTrue("kept while it waits", photo.exists())
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(TOP_FOLDER_MS))
        assertEquals("Your files didn’t open, so nothing was added. Try again.", model.state.value.notice?.text)
        eventually("its row") { FailedTransfers.of(app).all().map { it.name to java.io.File(it.file!!).readText() } == listOf("Photo.jpg" to "sea") }
        model.loadRoot()
        eventually("the drive opens after all") { model.searchesEverything() }
        assertEquals(emptyList<String>(), queued())
    }

    /*
     * The drive is drawn from the phone and can't catch up with the server (no network): a picked folder isn't merged into
     * rows that may be out of date, and that is said. Fails if the pick is gone without a word.
     */
    @Test
    fun aFolderPickedBeforeTheDriveCaughtUpSaysItWasNotAdded() {
        model.viewModelScope.cancel()
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) throw IOException("no network") }
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        model.refresh(trips)
        eventually("drawn from the phone") { model.state.value.folders[trips]?.size == 1 && model.state.value.loading.isEmpty() }
        Robolectric.buildContentProvider(PickedTrips::class.java).create("picked.trips")
        val upload = model.uploadFolder(DocumentsContract.buildTreeDocumentUri("picked.trips", "Trips"), trips, "Trips") { _, _ -> }
        eventually("decided") { upload.isCompleted }
        eventually("said") { notices == listOf("You’re offline. Try again once you’re connected.") }
        assertEquals(emptyList<String>(), queued())
    }

    /* The screen is left as its question opens (before a frame draws it). Fails if its pick never says that its free file went up under a new name. */
    @Test
    fun leavingWithAQuestionOpenStillSaysTheNotice() {
        val menu = Menu(trips)
        server.file(trips, "Notes.txt", "theirs".toByteArray())
        menu.answer(menu.adder.pickFiles, listOf(picked("Notes.txt"), picked("Menu.txt")))
        menu.leave()
        eventually("said") { notices == listOf("That name was taken, so “Notes.txt” was added as “Notes (2).txt”.") }
    }

    /*
     * A picked folder's question comes once the screen has gone: Trips, with a Menu.txt to ask about and a Notes.txt whose
     * name an upload on its way there has. Fails if the question, which nobody can answer, keeps the pick from its notice.
     */
    @Test
    fun aQuestionThatComesAfterTheScreenWentStillSaysTheNotice() {
        val menu = Menu(server.root)
        val first = model.upload(listOf(Outgoing(picked("Notes.txt"), "Notes.txt")), trips)
        eventually("on its way") { first.isCompleted }
        Robolectric.buildContentProvider(PickedTrips::class.java).create("picked.trips")
        val tree = DocumentsContract.buildTreeDocumentUri("picked.trips", "Trips")
        for (name in PickedTrips.FILES) shadowOf(app.contentResolver).registerInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, name), ByteArrayInputStream("mine".toByteArray()))
        val held = CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) held.await(20, TimeUnit.SECONDS) }
        menu.answer(menu.adder.pickFolder, tree)
        menu.leave()
        held.countDown()
        eventually("said") { notices == listOf("That name was taken, so “Notes.txt” was added as “Notes (2).txt”.") }
        assertEquals(listOf("Notes (2).txt", "Notes.txt"), queued())
    }

    /*
     * Two files for a folder in Grace's drive, and the server fails: both keep a row with Retry, though the app closes and
     * opens again, and each goes there once it is pressed. Fails if the first's failure loses the second, if either goes by
     * itself, or if a sign-out says less than two.
     */
    @Test
    fun filesForSomebodyElsesFolderWaitForThePersonOverAStop() {
        val shared = graces()
        server.extraRoutes = { method, path, _, _ -> if (method == "POST" && path == listOf("drive", "uploads")) 500 to org.json.JSONObject().put("message", "No.") else null }
        val upload = model.upload(listOf("One.txt", "Two.txt").map { Outgoing(picked(it), it) }, shared)
        eventually("both have a row") { upload.isCompleted && toRetry() == listOf("One.txt", "Two.txt") }
        assertEquals(emptyList<String>(), queued())

        server.extraRoutes = null
        model.viewModelScope.cancel()
        WaitingCopies.forgetClaims()
        reopened(shared)
        eventually("both rows are back") { toRetry().size == 2 }
        assertEquals(2, unsent())
        assertEquals(0, server.children(shared).size)
        model.state.value.queued.forEach { it.retry!!() }
        eventually("both arrived") { namesIn(shared) == listOf("One.txt", "Two.txt") && toRetry().isEmpty() }
        assertEquals(0, unsent())
    }

    private fun unsent() = kotlinx.coroutines.runBlocking { model.unsentFiles() }
    private fun toRetry() = model.state.value.queued.filter { it.failed && it.retry != null }.map { it.name }.sorted()
    private fun namesIn(folder: String) = server.children(folder).map { server.record(it.id).name }.sorted()
    private fun begun() = server.requests.count { it.startsWith("POST") && it.endsWith("drive/uploads") }

    /* A folder in Grace's drive, shared with this account, and on screen. */
    private fun graces(): String = server.folder(server.graceRoot, "Shared").also { shared ->
        server.shareWithMe(shared)
        server.pinGrace()
        listed(shared)
    }

    private fun listed(shared: String) {
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        // To its end: it draws the folder twice, and the second would come over what a test draws.
        val listing = model.refresh(shared)
        eventually("the share is listed") { listing.isCompleted && model.state.value.folders[shared] != null }
    }

    /* The app's screen again, in the same process: what the one before still holds stays held. */
    private fun reopened(shared: String) {
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        listed(shared)
    }

    /* This phone learns that this person's own drive has a folder of that id as well, which a look by its id finds first. */
    private fun alsoOwn(folder: String) = model.currentVault!!.nodes.run { row(server.graceWorkspace, folder)!!.let { put(it.copy(node = it.node.copy(workspaceId = server.workspace)), key(it)!!) } }

    /*
     * Files for the folder of Grace's that is on screen, and by the time they are picked, or their question is answered, this
     * phone holds one of this person's own by its id. Fails if one of them, or a picked folder, goes into the own drive.
     */
    @Test
    fun whatIsPickedGoesIntoTheFolderThatWasOnScreen() {
        val shared = graces()
        val nodes = model.currentVault!!.nodes
        val into = java.util.Collections.synchronizedList(ArrayList<String>())
        server.extraRoutes = { method, path, _, body ->
            if (method == "POST" && (path.last() == "uploads" || path.last() == "folders")) { into.add(body.optString("workspaceId").ifEmpty { path.joinToString("/") }); 500 to org.json.JSONObject().put("message", "No.") } else null
        }
        fun inGraces(count: Int) = into.size == count && into.all { server.graceWorkspace in it }

        val menu = Menu(shared)
        menu.answer({ menu.adder.pickFiles(); alsoOwn(shared) }, listOf(picked("Notes.txt")))
        eventually("the picked file") { toRetry() == listOf("Notes.txt") }
        assertTrue("$into", inGraces(1) && queued().isEmpty())

        nodes.forget(server.workspace, shared)
        val pick = Pick(model.currentVault, model.uploadPlace(shared)).apply { hold() }
        alsoOwn(shared)
        model.uploadAnswered(listOf(DriveViewModel.Clash(picked("Menu.txt"), "Menu.txt", shared, "", null, pick) to (Conflict.KEEP_BOTH to "Menu (2).txt")))
        eventually("the answered one") { toRetry().size == 2 }
        assertTrue("$into", inGraces(2) && queued().isEmpty())

        nodes.forget(server.workspace, shared)
        val place = model.uploadPlace(shared)
        alsoOwn(shared)
        Robolectric.buildContentProvider(PickedTrips::class.java).create("picked.trips")
        val folder = model.uploadFolder(DocumentsContract.buildTreeDocumentUri("picked.trips", "Trips"), shared, "Shared", place) { _, _ -> }
        eventually("the picked folder") { folder.isCompleted }
        assertTrue("$into", inGraces(3))
    }

    /*
     * A picker opened in Trips has not answered when another is opened in Elsewhere. Fails if one folder is taken for both, if a
     * folder's name is written into what Android saves of the screen, or if where a picker was opened stays there once it answered.
     */
    @Test
    fun eachPickerKeepsTheFolderItWasOpenedIn() {
        val menu = Menu(trips, "Trips")
        val files = menu.open { menu.adder.pickFiles() }
        // Pressed twice: two pickers are open.
        menu.open { menu.adder.pickFiles() }
        menu.at = elsewhere to "Elsewhere"
        eventually("the other folder") { shadowOf(Looper.getMainLooper()).isIdle }
        val photos = menu.open { menu.adder.pickPhotos() }
        val saved = menu.kept()
        assertTrue(saved, trips in saved && elsewhere in saved && "Trips" !in saved && "Elsewhere" !in saved)
        menu.answer(files, listOf(picked("Notes.txt")))
        menu.answer(photos, listOf(picked("Sea.jpg")))
        eventually("both queued and drawn") { pending(trips).size + pending(elsewhere).size == 2 }
        assertEquals(listOf("Notes.txt") to listOf("Sea.jpg"), pending(trips) to pending(elsewhere))
        val after = menu.kept()
        assertTrue(after, trips !in after && elsewhere !in after)

        // The second picker answers too, with nothing noted any more. Fails if that goes into the folder on screen, or nowhere without a word.
        menu.answer(files, listOf(picked("Late.txt")))
        eventually("said") { model.state.value.notice?.text == "Nothing was added. Try again." }
        assertEquals(2, queued().size)
        val scan = java.io.File(app.cacheDir, "scan.pdf").apply { writeText("page") }
        model.uploadScan(Uri.fromFile(scan), null, name = "Scan 1.pdf")
        eventually("a row for the scan") { FailedTransfers.of(app).all().map { it.name to java.io.File(it.file!!).readText() } == listOf("Scan 1.pdf" to "page") }
        assertEquals(2, queued().size)
    }

    /*
     * Files for an empty folder of Grace's, whose names are asked for. Fails if nothing says they are on their way meanwhile, or if
     * they are gone without a word when the app goes; or if a phone known to be offline waits for an answer.
     */
    @Test
    fun aPickIsKeptWhileItsNamesAreAskedFor() {
        val shared = graces()
        val place = model.uploadPlace(shared)
        val (asked, held) = CountDownLatch(1) to CountDownLatch(1)
        fun asks(path: String) = shared in path && path.endsWith("children")
        server.beforeAnswer = { _, path -> if (asks(path)) { asked.countDown(); held.await(20, TimeUnit.SECONDS) } }
        drawn { it.copy(unreachable = true) }
        var before: Int? = null
        fun questions() = server.requests.count { asks(it) }
        val quiet = questions()
        val offline = model.uploadPicked(emptyList(), shared, "Shared", place) { _, _ -> before = questions() }
        eventually("offline") { offline.isCompleted }
        assertEquals(quiet, before)

        drawn { it.copy(unreachable = false) }
        model.uploadPicked(listOf(picked("Notes.txt")), shared, "Shared", place) { _, _ -> }
        eventually("asked") { asked.count == 0L }
        assertEquals(listOf("Notes.txt"), model.state.value.transfers.filter { it.waiting }.map { it.name })
        model.viewModelScope.cancel()
        held.countDown()
        eventually("a row says it wasn't added") { TransferQueue.startupSweep(app); FailedTransfers.of(app).all().map { it.name } == listOf("Notes.txt") }
    }

    /* A pick looks at names twice, and neither look is answered. Fails if it waits five seconds for each. */
    @Test
    fun aPickWaitsForNamesOnceInAll() {
        val pick = Pick(model.currentVault, UploadPlace.OWN)
        var ended = 0
        model.viewModelScope.launch { repeat(2) { pick.within { awaitCancellation() }; ended++ } }
        // Half a second either side: what else runs in this process can move the looper's clock a little meanwhile.
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(CATCH_UP_MS - 500))
        assertEquals(0, ended)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(1_000))
        assertEquals(2, ended)
    }

    /*
     * Files is asked for a copy whose folder is gone, while what is drawn by its top folder's id is Grace's. Fails if that keeps
     * the own names from being read, and the copy takes one that is there.
     */
    @Test
    fun aCopyForFilesIsNamedByFilesOwnRows() {
        server.file(server.root, "Beach.jpg", "sand".toByteArray())
        // Drawn with it first: no list of Files begun earlier is drawn after that.
        model.refresh(server.root)
        eventually("Files is drawn") { model.state.value.folders[server.root]?.any { it.name == "Beach.jpg" } == true }
        val dir = java.io.File(queue, java.util.UUID.randomUUID().toString()).apply { mkdirs() }
        java.io.File(dir, "content").writeText("sea")
        JobNames.of(app).put(dir.name, "Beach.jpg")
        TransferQueue.startupSweep(app)
        eventually("its row") { toRetry() == listOf("Beach.jpg") }
        val hers = model.state.value.folders.getValue(server.root).filter { it.isFolder }.map { it.copy(node = it.node.copy(workspaceId = server.graceWorkspace)) }
        assertTrue(hers.isNotEmpty())
        drawn { it.copy(folders = it.folders + (server.root to hers)) }
        model.state.value.queued.first { it.failed }.retry!!()
        // The wait's five seconds don't pass meanwhile.
        val until = System.currentTimeMillis() + 20_000
        while (queued().isEmpty() && System.currentTimeMillis() < until) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(5) }
        assertEquals(listOf("Beach (2).jpg"), queued())
    }

    /* A folder picked for Grace's, while this person's own of the same id came on screen. Fails if hers is drawn over it. */
    @Test
    fun aPickedFolderIsNeverDrawnOverAnotherDrives() {
        val shared = graces()
        server.folder(shared, "Lisbon")
        val place = model.uploadPlace(shared)
        val own = model.state.value.folders.getValue(trips)
        drawn { it.copy(folders = it.folders + (shared to own)) }
        Robolectric.buildContentProvider(PickedTrips::class.java).create("picked.trips")
        val folder = model.uploadFolder(DocumentsContract.buildTreeDocumentUri("picked.trips", "Trips"), shared, "Shared", place) { _, _ -> }
        eventually("the picked folder") { folder.isCompleted }
        assertTrue("made in hers", "Trips" in namesIn(shared))
        assertEquals(own.map { it.id }, model.state.value.folders.getValue(shared).map { it.id })
    }

    /*
     * A sync lists the folder on screen again, one of Grace's, which was drawn from her drive before that or since (`late`).
     * Fails if rows of another drive are drawn in it.
     */
    private fun aSyncRedraws(late: Boolean) {
        val shared = graces()
        server.folder(shared, "Lisbon")
        val hers = model.refresh(shared)
        eventually("hers") { hers.isCompleted && model.state.value.folders[shared]?.size == 1 }
        val drawn = model.state.value.folders.getValue(shared)
        val sameId = "GET drive/nodes/$shared/children"
        server.extraRoutes = { method, path, query, _ ->
            if ("$method ${path.joinToString("/")}" == sameId && query["workspaceId"] == server.graceWorkspace) 500 to org.json.JSONObject().put("message", "No.") else null
        }
        server.ownFolder(shared, "Mine")
        val mine = server.file(shared, "Mine.txt", "mine".toByteArray())
        if (late) drawn { it.copy(folders = it.folders + (shared to it.folders.getValue(trips))) }
        val asked = java.util.concurrent.atomic.AtomicBoolean()
        model.redrawListed = { id -> if (id == shared) { asked.set(true); if (late) drawn { it.copy(folders = it.folders + (shared to drawn)) } } }
        val sync = model.viewModelScope.launch { model.liveSync() }
        eventually("redrawn") { sync.isCompleted && asked.get() }
        model.redrawListed = null
        assertNotNull("this phone has the own one too", model.currentVault!!.nodes.row(server.workspace, mine))
        assertEquals(drawn.map { it.id }, model.state.value.folders.getValue(shared).map { it.id })
    }

    @Test
    fun aSyncListsAFolderInTheDriveItIsDrawnFrom() = aSyncRedraws(late = false)

    @Test
    fun aSyncThatEndsLateDrawsNothingOfAnotherDrive() = aSyncRedraws(late = true)

    private val hersAsked = AtomicInteger()

    /* Grace's folder, drawn empty from her drive, and then this person's own of the same id, which has a file. Hers isn't answered for. */
    private fun emptyOfHers(): String {
        val shared = graces()
        assertEquals(emptyList<String>(), inside(shared))
        server.extraRoutes = { method, path, query, _ ->
            if (method == "GET" && path == listOf("drive", "nodes", shared, "children") && query["workspaceId"] == server.graceWorkspace) {
                hersAsked.incrementAndGet()
                500 to org.json.JSONObject().put("message", "No.")
            } else null
        }
        server.ownFolder(shared, "Mine")
        server.file(shared, "Mine.txt", "mine".toByteArray())
        return shared
    }

    private fun inside(folder: String) = model.state.value.folders[folder]?.map { it.name }

    /* This phone has the own one by now, and still asked for hers, and draws it. */
    private fun stillHers(shared: String) {
        assertNotNull("this phone has the own one too", model.currentVault!!.nodes.row(server.workspace, shared))
        assertTrue("hers was asked for", hersAsked.getAndSet(0) > 0)
        assertEquals(emptyList<String>(), inside(shared))
    }

    /* Fails if an empty folder no longer says whose it is, and the own one's file is drawn in it. */
    @Test
    fun aSyncListsAnEmptyFolderInTheDriveItIsDrawnFrom() {
        val shared = emptyOfHers()
        val sync = model.viewModelScope.launch { model.liveSync() }
        eventually("synced") { sync.isCompleted }
        stillHers(shared)
    }

    /* The same for a pull. */
    @Test
    fun aPullListsAFolderInTheDriveItIsDrawnFrom() {
        val shared = emptyOfHers()
        pull(shared)
        stillHers(shared)
        // The device holds the own one now.
        pull(shared)
        stillHers(shared)
        // Nor is hers gone once the own one is in the Trash.
        server.trash(shared)
        pull(shared)
        stillHers(shared)
    }

    /*
     * The own one is opened, or pulled: the folder on the screen says whose it is, whatever is drawn. Fails if hers is asked for
     * again, or stays.
     */
    @Test
    fun aFolderIsListedInTheDriveItIsOpenedIn() {
        val shared = emptyOfHers()
        assertTrue("hers isn't what was opened", model.state.value.toLoad(shared, server.workspace))
        for (pulled in listOf(false, true)) {
            val asked = model.refresh(shared, pulled = pulled, opened = server.workspace)
            eventually("listed") { asked.isCompleted }
            assertEquals(listOf("Mine.txt"), inside(shared))
            assertEquals(0, hersAsked.get())
            assertFalse(model.state.value.toLoad(shared, server.workspace))
        }
        // Nor does what landed go back to hers.
        landed(shared)
        assertEquals(listOf("Mine.txt"), inside(shared))
        assertEquals(0, hersAsked.get())
        // And hers, though this phone has the own one: it isn't answered for, and nothing of the own one stands in for it.
        // Until she answers it loads, or the screen would ask for it again.
        val answers = server.extraRoutes
        val loads = java.util.concurrent.atomic.AtomicBoolean()
        server.extraRoutes = { method, path, query, body -> answers?.invoke(method, path, query, body)?.also { loads.set(shared in model.state.value.loading) } }
        val hers = model.refresh(shared, opened = server.graceWorkspace)
        eventually("listed") { hers.isCompleted }
        assertTrue("hers was asked for", hersAsked.get() > 0)
        assertTrue(loads.get())
        assertEquals(null, inside(shared))
    }

    /* Hers was asked for, and the own one opened before she answered. Fails if her answer is drawn, or counted as the own one's failure. */
    @Test
    fun anAnswerForAnotherDriveSaysNothingOfTheFolderThatWasOpenedSince() {
        val shared = graces()
        server.folder(shared, "Lisbon")
        for (gone in listOf(false, true)) {
            drawn { it.copy(folders = emptyMap(), drives = emptyMap(), asked = emptyMap(), failedFolders = emptySet()) }
            val swapped = java.util.concurrent.atomic.AtomicBoolean()
            server.extraRoutes = { method, path, query, _ ->
                if (method != "GET" || path != listOf("drive", "nodes", shared, "children") || query["workspaceId"] != server.graceWorkspace) null
                else {
                    if (swapped.compareAndSet(false, true)) drawn { it.openedIn(shared, server.workspace) }
                    if (gone) 404 to org.json.JSONObject().put("code", "not-found").put("message", "This item no longer exists.") else null
                }
            }
            val hers = model.refresh(shared, opened = server.graceWorkspace)
            eventually("hers") { hers.isCompleted }
            assertTrue("hers was asked for", swapped.get())
            assertEquals(null, inside(shared))
            assertFalse(shared in model.state.value.failedFolders)
        }
    }

    /* The same for what an upload landed in. */
    @Test
    fun aLandingListsAFolderInTheDriveItIsDrawnFrom() {
        val shared = emptyOfHers()
        val sync = model.viewModelScope.launch { model.liveSync() }
        eventually("synced") { sync.isCompleted }
        hersAsked.set(0)
        landed(shared)
        stillHers(shared)
    }

    /* As afterLanding has it: the folders uploads landed in, listed again. */
    private fun landed(folder: String) {
        val listing = model.viewModelScope.launch { model.relistLanded(listOf(folder)) }
        eventually("listed again") { listing.isCompleted }
    }

    /*
     * Hers is asked for, and by the time the server answers the own one is drawn there, empty. Fails if hers is drawn over it,
     * or an answer that hers is gone takes it off.
     */
    private fun anAnswerThatComesLate(gone: Boolean, ask: (String) -> Unit) {
        val shared = graces()
        server.folder(shared, "Lisbon")
        val listing = model.refresh(shared)
        eventually("hers") { listing.isCompleted && model.state.value.folders[shared]?.size == 1 }
        val swapped = java.util.concurrent.atomic.AtomicBoolean()
        server.extraRoutes = { method, path, query, _ ->
            if (method != "GET" || path != listOf("drive", "nodes", shared, "children") || query["workspaceId"] != server.graceWorkspace) null
            else {
                if (swapped.compareAndSet(false, true)) drawn { it.copy(folders = it.folders + (shared to emptyList()), unread = it.unread - shared, drives = it.drives + (shared to server.workspace)) }
                if (gone) 404 to org.json.JSONObject().put("code", "not-found").put("message", "This item no longer exists.") else null
            }
        }
        ask(shared)
        assertTrue("hers was asked for", swapped.get())
        assertEquals(emptyList<String>(), inside(shared))
    }

    private fun pull(folder: String) { val pull = model.refresh(folder); eventually("pulled") { pull.isCompleted } }

    @Test
    fun aPullThatEndsLateDrawsNothingOfAnotherDrive() = anAnswerThatComesLate(gone = false, ::pull)

    @Test
    fun aPullThatEndsLateTakesNothingOfAnotherDriveOff() = anAnswerThatComesLate(gone = true, ::pull)

    @Test
    fun aLandingThatEndsLateDrawsNothingOfAnotherDrive() = anAnswerThatComesLate(gone = false, ::landed)

    @Test
    fun aLandingThatEndsLateTakesNothingOfAnotherDriveOff() = anAnswerThatComesLate(gone = true, ::landed)

    /* The shortcut for uploading opens Trips over Files' top and then the picker. Fails if the file goes to the folder shown before. */
    @Test
    fun aShortcutAddsToTheFolderItOpened() {
        val pickers = Pickers()
        val stack = FolderStack(model::openedThrough)
        lateinit var showing: (List<com.hushos.app.data.vault.Opened>, String?) -> Unit
        Robolectric.buildActivity(ComponentActivity::class.java).setup().get().setContent {
            HushOSTheme {
                val state by model.state.collectAsState()
                CompositionLocalProvider(LocalActivityResultRegistryOwner provides pickers) {
                    val top = stack.top?.item
                    showing = rememberShowing(stack, addInto(model, state, top?.id ?: state.rootId, "", top))
                }
            }
        }
        eventually("Files' top") { runCatching { showing }.isSuccess }
        showing(listOf(model.currentVault!!.item(trips)!!), "UPLOAD_FILES")
        eventually("its picker") { pickers.opened.isNotEmpty() }
        pickers.activityResultRegistry.dispatchResult(pickers.opened.single(), listOf(picked("Notes.txt")))
        eventually("queued and drawn") { pending(trips) + pending(server.root) == listOf("Notes.txt") }
        assertEquals(listOf("Notes.txt"), pending(trips))
    }

    /*
     * What is drawn by the id of Grace's folder are this person's own files by now. Fails if a picked name is asked about for one
     * of those, or not for the one Grace's folder has, or if a free name is numbered for one of those.
     */
    @Test
    fun namesAreComparedWithTheFolderTheyGoInto() {
        val shared = graces()
        server.file(shared, "Notes.txt", "hers".toByteArray())
        val place = model.uploadPlace(shared)
        drawn { it.copy(folders = it.folders + (shared to it.folders.getValue(trips))) }
        server.extraRoutes = { method, path, _, _ -> if (method == "POST" && path.last() == "uploads") 500 to org.json.JSONObject().put("message", "No.") else null }
        var asked: List<DriveViewModel.Clash>? = null
        model.uploadPicked(listOf(picked("Notes.txt"), picked("Menu.txt")), shared, "Shared", place) { found, _ -> asked = found }
        eventually("asked and tried") { asked != null && toRetry().isNotEmpty() }
        assertEquals(listOf("Notes.txt" to server.graceWorkspace), asked!!.map { it.name to it.replaces?.node?.workspaceId })
        assertEquals(listOf("Menu.txt"), toRetry())

        val photo = model.uploadTaken(taken("Menu.txt"), shared, place)
        eventually("the photo") { photo.isCompleted && toRetry().size == 2 }
        assertEquals(listOf("Menu.txt", "Menu.txt"), toRetry())
    }

    @Suppress("UNCHECKED_CAST")
    private fun drawn(change: (DriveState) -> DriveState) =
        (DriveViewModel::class.java.getDeclaredField("_state").apply { isAccessible = true }.get(model) as kotlinx.coroutines.flow.MutableStateFlow<DriveState>).let { it.value = change(it.value) }

    /* A folder made in Grace's folder, whose id one of this person's own has. Fails if the list drawn after it is asked for in the own drive. */
    @Test
    fun aPickedFoldersOwnFolderIsListedWhereItWasMade() {
        val shared = graces()
        server.folder(shared, "Lisbon")
        model.refresh(shared)
        eventually("a row of hers") { model.state.value.folders[shared]?.size == 1 }
        val place = model.uploadPlace(shared)
        alsoOwn(shared)
        val asked = java.util.Collections.synchronizedSet(HashSet<String?>())
        server.extraRoutes = { method, path, query, _ -> if (method == "GET" && shared in path) asked.add(query["workspaceId"]); null }
        Robolectric.buildContentProvider(PickedTrips::class.java).create("picked.trips")
        val folder = model.uploadFolder(DocumentsContract.buildTreeDocumentUri("picked.trips", "Trips"), shared, "Shared", place) { _, _ -> }
        eventually("the picked folder") { folder.isCompleted }
        assertEquals(setOf<String?>(server.graceWorkspace), asked)
        assertEquals(listOf("Lisbon", "Trips"), model.state.value.folders[shared]!!.map { it.name })
    }

    /*
     * Where files are being added, by the screen. Fails if a list drawn of another drive's folder of the same id is taken for the
     * one that was opened, or if it is another once the camera had the phone and Android stopped the app.
     */
    @Test
    fun theScreenSaysWhereFilesGo() {
        val row = model.currentVault!!.item(trips)!!
        fun place(folder: String? = "f", opened: String? = null, drawn: String? = null, mine: String? = "Mine") =
            UploadPlace.of(folder, "root", opened?.let { row.copy(node = row.node.copy(workspaceId = it)) }, drawn, mine) { if (it == "ours") "family" else null }
        val family = UploadPlace(family = TransferQueue.Family("family", "ours"))
        assertEquals(List(4) { UploadPlace.OWN }, listOf(place(folder = null, mine = null), place("root", drawn = "sams"), place(opened = "mine", drawn = "sams"), place(drawn = "MINE")))
        assertEquals(UploadPlace(share = "sams"), place(opened = "sams", drawn = "mine"))
        // Sam's folder has the id of the own drive's top one.
        assertEquals(UploadPlace(share = "sams"), place("root", opened = "sams"))
        assertEquals(family, place(drawn = "Ours"))
        for (at in listOf(UploadPlace.OWN, UploadPlace(share = "sams"), family)) assertEquals(at, UploadPlace.of(at.saved()))
    }

    /*
     * One pick for two folders of Grace's drive. While the second folder's file is copied, this phone lets go of the rows it
     * knew (a key change does that). Fails if the first folder's file is sent before the second's is kept, for then a stop
     * loses that one, or if the second goes looking for its folder in this person's own drive.
     */
    @Test
    fun everyFolderOfAPickIsKeptBeforeTheFirstFileIsSent() {
        val inner = twoIn(graces())
        var early = -1
        fun soon(check: () -> Boolean) { val until = System.currentTimeMillis() + 1_500; while (!check() && System.currentTimeMillis() < until) Thread.sleep(20) }
        pickFor(inner, {}) {
            soon { copies().isNotEmpty() }
            soon { begun() > 0 }
            early = begun()
            model.currentVault!!.nodes.forgetRows()
        }
        eventually("both arrived") { inner.map(::namesIn) == listOf(listOf("One.txt"), listOf("Two.txt")) }
        assertEquals(0, early)
    }

    /* Two folders in `shared`, on screen. */
    private fun twoIn(shared: String): List<String> {
        val inner = listOf("Lisbon", "Porto").map { server.folder(shared, it) }
        model.refresh(shared)
        eventually("both are there") { model.state.value.folders[shared]?.size == 2 }
        inner.forEach { model.refresh(it) }
        eventually("both listed") { inner.all { model.state.value.folders[it] != null } }
        return inner
    }

    /* One pick of One.txt for the first of `folders` and Two.txt for the second, each reading as told while it is copied. */
    private fun pickFor(folders: List<String>, one: () -> Unit, two: () -> Unit) {
        val pick = Pick(model.currentVault, model.uploadPlace(folders[0])).apply { hold() }
        val files = listOf(picked("One.txt", one) to "One.txt", picked("Two.txt", two) to "Two.txt")
        model.uploadAnswered(folders.zip(files) { folder, (uri, name) -> DriveViewModel.Clash(uri, name, folder, "", null, pick) to (Conflict.KEEP_BOTH to name) })
    }

    /* Whether something comes to wait for the queue in `step`. Runs nothing on the main thread. */
    private fun blockedIn(step: String): Boolean {
        val until = System.currentTimeMillis() + 10_000
        while (System.currentTimeMillis() < until) {
            if (Thread.getAllStackTraces().any { (thread, trace) -> thread.state == Thread.State.BLOCKED && trace.any { it.methodName == step } }) return true
            Thread.sleep(20)
        }
        return false
    }

    /*
     * The screen goes as the queue takes in the first of two files, the second still being copied. The next screen sends the first
     * again, and only then does the copying end. Fails if that takes the first away from who has it now: a row with Retry beside
     * a file on its way.
     */
    @Test
    fun aScreenThatEndsLateLeavesAloneWhatTheNextOneSends() {
        val shared = graces()
        val inner = twoIn(shared)
        val old = model.viewModelScope
        val (copied, asked, answer) = List(3) { CountDownLatch(1) }
        // Its first use sweeps under the lock held below, on the main thread.
        model.currentVault!!.families
        var waited = false
        pickFor(inner, {
            val held = CountDownLatch(1)
            kotlin.concurrent.thread { Reservations.whileAccount(Reservations.generation) { held.countDown(); waited = blockedIn("takeIn"); old.cancel() } }
            held.await()
        }) { copied.await(20, TimeUnit.SECONDS) }
        eventually("the screen went") { !old.coroutineContext[kotlinx.coroutines.Job]!!.isActive }
        assertTrue("while the queue took it in", waited)
        reopened(shared)
        eventually("its row") { toRetry() == listOf("One.txt") }
        server.beforeAnswer = { method, path -> if (method == "POST" && path == "drive/uploads") { asked.countDown(); answer.await(20, TimeUnit.SECONDS) } }
        model.state.value.queued.single { it.retry != null }.retry!!()
        eventually("asked") { asked.count == 0L }
        copied.countDown()
        eventually("the second is said, to be picked again") { model.state.value.queued.any { it.name == "Two.txt" && it.failed } }
        assertEquals(emptyList<String>(), toRetry())
        answer.countDown()
        eventually("arrived") { namesIn(inner[0]) == listOf("One.txt") }
    }

    /*
     * An upload into a folder inside Grace's landed, its answer lost, and the app started again with nothing of hers open. Fails
     * if its Retry, which finds it there, then says "It’s no longer here" for having looked in this person's own drive.
     */
    @Test
    fun aRetryThatFindsItsFileThereSaysNothingOfTheFolder() {
        val inner = twoIn(graces()).first()
        server.dropReply = { _, path -> path.endsWith("/complete") || path.endsWith("/abort") }
        val upload = model.upload(listOf(Outgoing(picked("One.txt"), "One.txt")), inner)
        eventually("its row") { upload.isCompleted && toRetry() == listOf("One.txt") }
        server.dropReply = null
        model.viewModelScope.cancel()
        WaitingCopies.forgetClaims()
        model = DriveViewModel(app)
        eventually("signed in, its row") { model.state.value.gate == Gate.SIGNED_IN && toRetry() == listOf("One.txt") }
        assertEquals(null, model.state.value.error)
        model.state.value.queued.single().retry!!()
        eventually("done") { model.state.value.error != null || (unsent() == 0 && model.state.value.transfers.none { !it.done } && !model.state.value.busy) }
        assertEquals(null to listOf("One.txt"), model.state.value.error to namesIn(inner))
    }

    /*
     * The screen goes while the server is asked about the first of two files, and comes back before it says no. Fails if the new
     * screen shows neither, or only the one that was asked about.
     */
    @Test
    fun whatStopsOnAScreenThatWentHasItsRowOnTheNextOne() {
        val shared = graces()
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "POST" && path == "drive/uploads") { asked.countDown(); answer.await(20, TimeUnit.SECONDS) } }
        server.extraRoutes = { method, path, _, _ -> if (method == "POST" && path == listOf("drive", "uploads")) 500 to org.json.JSONObject().put("message", "No.") else null }
        model.upload(listOf("One.txt", "Two.txt").map { Outgoing(picked(it), it) }, shared)
        eventually("asked") { asked.count == 0L }
        model.viewModelScope.cancel()
        reopened(shared)
        assertEquals("still under way", emptyList<String>(), toRetry())
        answer.countDown()
        eventually("both have a row") { toRetry() == listOf("One.txt", "Two.txt") }
    }

    /*
     * The screen goes in the very moment the queue takes a photo in for Grace's folder, and again as its Retry takes it back.
     * Fails if the next screen has no row for it: nobody would send it until the app starts afresh.
     */
    @Test
    fun aScreenThatGoesAsTheQueueHandsOverLosesNothing() {
        val shared = graces()
        val photo = taken("Photo 1.jpg")
        fun goesDuring(step: String, start: () -> Unit) {
            val (busy, go) = CountDownLatch(1) to CountDownLatch(1)
            // What both steps wait for.
            val holder = kotlin.concurrent.thread { Reservations.whileAccount(Reservations.generation) { busy.countDown(); go.await(20, TimeUnit.SECONDS) } }
            busy.await()
            start()
            // The press alone gets it there. The main thread stands still meanwhile: what else it has to do may want the same lock.
            assertTrue("in $step", blockedIn(step))
            val old = model.viewModelScope
            old.cancel()
            go.countDown()
            holder.join()
            eventually("over") { old.coroutineContext[kotlinx.coroutines.Job]!!.isCompleted }
            reopened(shared)
            eventually("its row, after $step") { toRetry() == listOf("Photo 1.jpg") }
        }
        goesDuring("takeIn") { model.uploadTaken(photo, shared) }
        goesDuring("takeHeld") { model.state.value.queued.single().retry!!() }
        assertEquals(0 to 1, begun() to unsent())
        model.state.value.queued.single().retry!!()
        eventually("arrived") { namesIn(shared) == listOf("Photo 1.jpg") }
    }
}

/* Another app's folder Trips, with two files in it. */
class PickedTrips : ContentProvider() {
    override fun query(uri: Uri, projection: Array<String>?, selection: String?, selectionArgs: Array<String>?, sortOrder: String?): Cursor {
        val columns = projection ?: arrayOf(Document.COLUMN_DISPLAY_NAME)
        val names = if (uri.lastPathSegment == "children") FILES else listOf(uri.lastPathSegment!!)
        return MatrixCursor(columns).apply { for (name in names) addRow(columns.map { if (it == Document.COLUMN_MIME_TYPE) "text/plain" else name }) }
    }

    override fun onCreate() = true
    override fun getType(uri: Uri) = "text/plain"
    override fun insert(uri: Uri, values: ContentValues?) = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?) = 0

    companion object { val FILES = listOf("Notes.txt", "Menu.txt") }
}
