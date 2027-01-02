package com.hushos.app.ui.drive

import kotlinx.coroutines.Job
import com.hushos.app.data.drive.VersionKeep
import com.hushos.app.data.drive.keepVersions
import com.hushos.app.data.drive.RemovalShown
import com.hushos.app.data.drive.StorageBreakdown
import com.hushos.app.data.drive.TrashShown
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.viewModelScope
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.freshMirror
import com.hushos.app.data.servesFiles
import com.hushos.app.data.signOutEnded
import com.hushos.app.data.account.SessionUser
import com.hushos.app.data.photos.photoKeeper
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.copyKept
import com.hushos.app.data.drive.keptCopy
import com.hushos.app.data.drive.saveTags
import com.hushos.app.data.drive.sync
import com.hushos.app.data.drive.tags
import com.hushos.app.data.trust.addContact
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.ui.freshCompose
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn

/*
 * The app's own view model over the real vault and FakeDrive, on a main thread that runs only when a test lets it: what
 * lands between a read and the screen.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-mdpi")
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class DriveViewModelTest {
    private val server = FakeDrive()
    private lateinit var model: DriveViewModel
    private val trips = server.folder(server.root, "Trips")
    private val photo = server.file(trips, "Trip.txt", "photo".toByteArray())

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "drive-view-model-test")
        freshMirror()
        freshCompose()
        val app = RuntimeEnvironment.getApplication()
        WorkManagerTestInitHelper.initializeTestWorkManager(app)
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        model.refresh(server.root)
        eventually("the drive is open") { model.state.value.folders[server.root]?.size == 1 && model.searchesEverything() }
    }

    @After
    fun close() {
        model.viewModelScope.cancel()
        server.close()
    }

    private fun main() = shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(20))

    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 20_000
        while (true) {
            main()
            if (check()) return
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} ${model.state.value.error}")
            Thread.sleep(20)
        }
    }

    /* A private suspending read of the model begun on the main thread, its answer left waiting for that thread; over once the job is. */
    private fun begin(name: String, vararg args: Any): kotlinx.coroutines.Job {
        // One that answers a Result has a hash after its name.
        val method = DriveViewModel::class.java.declaredMethods.single { it.name.substringBefore('-') == name }.apply { isAccessible = true }
        val job = model.viewModelScope.launch { suspendCoroutineUninterceptedOrReturn<Any?> { next -> method.invoke(model, *args, next) } }
        Thread.sleep(700)
        return job
    }

    /*
     * Recent and an open folder are being read when the person signs out; the answers land after it. Nothing of that account's
     * names is in what the next one starts from. Fails if an answer is shown to whoever is there when it lands.
     */
    @Test
    fun whatWasBeingReadAtASignOutIsShownToNobody() {
        server.file(trips, "Salary.txt", "new".toByteArray())
        begin("loadRecents")
        begin("redraw", listOf(server.root, trips))
        model.signOut()
        eventually("signed out") { signOutEnded() }
        repeat(20) { main(); Thread.sleep(20) }
        val after = model.state.value
        assertEquals(emptyList<String>(), (after.recents + after.latest + after.folders.values.flatten()).map { it.name })
    }

    /* A sign-in asks Android for the runs of a backup that is on, whatever session it was chosen under. */
    @Test
    fun aSignInHasPhotoBackupRunAgain() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val folder = android.provider.DocumentsContract.buildTreeDocumentUri("photos.test", "camera")
        assertTrue(Shared.writePhotoBackup(app, server.userId, com.hushos.app.data.photos.BackupChoice(listOf(folder), false)))
        fun jobs() = androidx.work.WorkManager.getInstance(app).getWorkInfosByTag(com.hushos.app.data.photos.PhotoBackup.TAG).get().count { !it.state.isFinished }
        assertEquals(0, jobs())
        model = DriveViewModel(app)
        eventually("every hour, and now") { jobs() == 2 }
    }

    /*
     * A start on a slow line, where the server had Photos switched on. Fails if the photos this phone kept wait for its answer
     * about the drive.
     */
    @Test
    fun aStartOpensTheKeptPhotosBeforeTheServerAnswers() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        com.hushos.app.data.drive.Mirror.shared(app).putPhotos(true, "photos-on:${server.userId}")
        val let = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, asks -> if (!asks.startsWith("auth")) let.await(30, java.util.concurrent.TimeUnit.SECONDS) }
        try {
            model = DriveViewModel(app)
            eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
            model.loadRoot()
            eventually("the photos are open") { model.currentVault?.photoKeeper?.index != null }
        } finally {
            let.countDown()
            server.beforeAnswer = null
        }
    }

    /*
     * The app starts on its Trash (a link) while the server doesn't answer: what the phone kept of it is listed, to look at.
     * Fails if the Trash is asked for before the drive has read the phone's copy, and shows nothing until the server answers.
     */
    @Test
    fun aStartOnTheTrashListsWhatThePhoneKept() {
        server.trash(photo)
        model.refreshTrash(pulled = true)
        eventually("in the Trash") { model.state.value.trashes[TrashPlace.Mine]?.let { it.loaded && it.list.rows.size == 1 } == true }
        model.viewModelScope.cancel()
        val let = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, asks -> if (asks.substringBefore('?').substringAfterLast('/') in setOf("changes", "trash")) let.await(30, java.util.concurrent.TimeUnit.SECONDS) }
        try {
            model = DriveViewModel(RuntimeEnvironment.getApplication())
            eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
            model.refreshTrash()
            eventually("the kept rows") { model.state.value.trashes[TrashPlace.Mine]?.rows?.map { it.item.name } == listOf("Trip.txt") }
            assertEquals("not what the server says", false, model.state.value.trashes[TrashPlace.Mine]?.loaded)
        } finally {
            let.countDown()
        }
        eventually("the server's") { model.state.value.trashes[TrashPlace.Mine]?.loaded == true }
    }

    /*
     * This phone kept Trip.txt in the Trash, another device put it back since, and the server hasn't answered for the Trash
     * yet when it is asked to be emptied (its question looks at no list). What goes is the server's to
     * say: nothing this phone kept is asked to be deleted, restored or deleted by hand, and "Trash emptied" is said only once
     * nothing is left. Fails if a kept row is taken for one in the Trash.
     */
    @Test
    fun emptyingBeforeTheTrashWasReadIsTheServersToDo() {
        server.trash(photo)
        model.refreshTrash(pulled = true)
        eventually("in the Trash") { model.state.value.trashes[TrashPlace.Mine]?.let { it.loaded && it.rows.size == 1 } == true }
        model.viewModelScope.cancel()
        val let = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, asks -> if (asks.substringBefore('?').substringAfterLast('/') in setOf("changes", "trash")) let.await(30, java.util.concurrent.TimeUnit.SECONDS) }
        var left = 1
        server.extraRoutes = { method, parts, _, _ ->
            if (method == "POST" && parts.takeLast(2) == listOf("trash", "empty")) 200 to org.json.JSONObject().put("purged", 0).put("remaining", left) else null
        }
        val before = server.requests.size
        fun sent() = server.requests.drop(before).filter { it.startsWith("DELETE") || it.endsWith("/restore") || it.endsWith("/trash/empty") }
            .map { it.substringBefore(' ') + " " + it.substringAfterLast('/') }
        try {
            model = DriveViewModel(RuntimeEnvironment.getApplication())
            eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
            model.refreshTrash()
            eventually("the kept row") { model.state.value.trashes[TrashPlace.Mine]?.rows?.size == 1 }
            val kept = model.state.value.trashes.getValue(TrashPlace.Mine).rows
            model.purgeTrash(TrashPlace.Mine, kept)
            model.restoreTrash(TrashPlace.Mine, kept)
            server.putBack(photo)
            val emptying = model.emptyOwnTrash(TrashShown.EVERYTHING)
            eventually("asked for") { sent().isNotEmpty() }
            let.countDown()
            eventually("over") { emptying.isCompleted }
            assertEquals(listOf("POST empty"), sent())
            assertEquals("Some items are still in the Trash. Try again.", model.state.value.notice?.text)
            left = 0
            model.emptyOwnTrash(TrashShown.EVERYTHING).let { again -> eventually("over again") { again.isCompleted } }
            assertEquals("Trash emptied", model.state.value.notice?.text)
            assertEquals(listOf("POST empty", "POST empty"), sent())
        } finally {
            let.countDown()
            server.extraRoutes = null
        }
    }

    /*
     * The storage-full sheet empties the Trash while the Trash's first list is still on its way, and nothing answers after
     * that. The Trash is read, and empty. Fails if it goes on as unread, or if that first list, from before, puts back what went.
     */
    @Test
    fun anEmptiedTrashStaysEmptyWhateverWasAskedBefore() {
        server.trash(photo)
        model.refreshTrash(pulled = true)
        eventually("in the Trash") { model.state.value.trashes[TrashPlace.Mine]?.loaded == true }
        model.viewModelScope.cancel()
        val (asked, let) = List(2) { java.util.concurrent.CountDownLatch(1) }
        val lists = java.util.concurrent.atomic.AtomicInteger()
        val listed = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, asks ->
            when (asks.substringBefore('?').substringAfterLast('/')) {
                "changes" -> throw java.io.IOException("cut off")
                "trash" -> if (lists.incrementAndGet() == 1) { asked.countDown(); let.await(30, java.util.concurrent.TimeUnit.SECONDS); listed.countDown() } else throw java.io.IOException("cut off")
            }
        }
        server.extraRoutes = { method, parts, _, _ ->
            if (method == "POST" && parts.takeLast(2) == listOf("trash", "empty")) 200 to org.json.JSONObject().put("purged", 1).put("remaining", 0) else null
        }
        try {
            model = DriveViewModel(RuntimeEnvironment.getApplication())
            eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
            model.refreshTrash()
            eventually("asked for, the kept row shown") { asked.count == 0L && model.state.value.trashes[TrashPlace.Mine]?.rows?.size == 1 }
            val emptying = model.emptyOwnTrash(TrashShown.EVERYTHING)
            eventually("over") { emptying.isCompleted }
            fun shown() = model.state.value.trashes[TrashPlace.Mine]?.let { it.loaded to it.rows.map { row -> row.item.name } }
            assertEquals(true to emptyList<String>(), shown())
            let.countDown()
            assertTrue(listed.await(30, java.util.concurrent.TimeUnit.SECONDS))
            settle()
            assertEquals("the list from before", true to emptyList<String>(), shown())
        } finally {
            let.countDown()
            server.beforeAnswer = null
            server.extraRoutes = null
        }
    }

    /*
     * The tag list this phone kept, before the server's answer: a tag in it is looked at, never renamed or removed. Then a tag
     * is removed only from as many items as the question said: another device put it on one more meanwhile, so nothing is
     * removed, and the number is right for the next question. Fails if either is saved.
     */
    @Test
    fun aTagIsRemovedOnlyFromWhatTheQuestionCounted() {
        val vault = model.currentVault!!
        val stored = org.json.JSONObject()
        fun saved(change: (com.hushos.app.data.drive.TagRegistry) -> Unit): com.hushos.app.data.drive.TagRegistry =
            kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { vault.saveTags(change = change) }
        var let: java.util.concurrent.CountDownLatch? = null
        var puts = 0
        server.beforeAnswer = { method, asks -> if (method == "GET" && asks.endsWith("/documents/tags")) let?.await(30, java.util.concurrent.TimeUnit.SECONDS) }
        server.extraRoutes = { method, parts, _, body ->
            if (parts.takeLast(2) != listOf("documents", "tags")) null else {
                if (method == "PUT") {
                    puts++
                    stored.put("kind", "tags").put("version", body.getInt("version") + 1).put("envelope", body.getString("envelope")).put("updatedAt", "")
                }
                200 to org.json.JSONObject().put("document", if (stored.has("kind")) org.json.JSONObject(stored.toString()) else org.json.JSONObject.NULL)
            }
        }
        try {
            lateinit var beach: com.hushos.app.data.drive.Tag
            saved { beach = it.add("Beach"); it.assign(photo, listOf(beach.id)) }
            kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { vault.tags() }
            let = java.util.concurrent.CountDownLatch(1)
            model.refreshTags()
            eventually("the kept list") { model.state.value.tags.tags.size == 1 }
            assertEquals(false, model.tagsRead(null))
            model.changeTag(null) { it.rename(beach.id, "Sea") }
            model.removeTag(null, beach.id, 1)
            settle()
            let!!.countDown()
            let = null
            eventually("the server's list") { model.tagsRead(null) }
            settle()
            assertEquals("changed from the phone's copy", 1 to listOf("Beach"), puts to model.state.value.tags.tags.map { it.name })

            saved { it.assign(trips, listOf(beach.id)) }
            model.removeTag(null, beach.id, 1)
            eventually("said") { model.state.value.error?.body == "“Beach” is on 2 items now. Nothing was removed." }
            eventually("counted again") { model.state.value.tags.nodesWith(beach.id).size == 2 }
            assertEquals(2, puts)
            model.clearError()
            model.removeTag(null, beach.id, 2)
            eventually("removed") { model.state.value.tags.tags.isEmpty() }
        } finally {
            let?.countDown()
            server.extraRoutes = null
        }
    }

    /*
     * The server refuses this account's drive while its lists are on screen, one listing read before the refusal still on its
     * way: the folders' rows, Recent, search and the Trash let go of it, that listing isn't drawn, and Files offers to try
     * again. Once the server has the drive again, trying does it. Fails if a row of it stays, or comes back with a late answer.
     */
    @Test
    fun aRefusedDriveLeavesTheScreens() {
        model.refresh(trips)
        model.refreshRecents()
        model.refreshTrash()
        eventually("all of it shown") {
            model.state.value.let { it.folders[trips]?.size == 1 && it.recents.isNotEmpty() && it.trashes[TrashPlace.Mine]?.loaded == true && it.loading.isEmpty() }
        }
        // Both folders listed, and drawn only once the refusal has left the screens.
        val listed = java.util.concurrent.CountDownLatch(1)
        val refused = java.util.concurrent.CountDownLatch(1)
        model.redrawListed = { if (it == trips) { listed.countDown(); refused.await(30, java.util.concurrent.TimeUnit.SECONDS) } }
        val redraw = begin("redraw", listOf(server.root, trips))
        assertTrue(listed.await(30, java.util.concurrent.TimeUnit.SECONDS))
        model.redrawListed = null
        refuseDrive()
        hearRefusal()
        refused.countDown()
        eventually("the listing is over") { redraw.isCompleted }
        val after = model.state.value
        assertEquals(emptyList<String>(), (after.recents + after.latest + after.folders.values.flatten()).map { it.name })
        assertEquals(null to false, after.trashes[TrashPlace.Mine]?.list to (after.recentsRead == true))
        assertEquals("search", emptyList<String>(), model.searchable().map { it.name })

        model.refresh(server.root)
        eventually("Files says so") { server.root in model.state.value.failedFolders }
        server.extraRoutes = null
        model.refresh(server.root)
        eventually("open again") { model.state.value.folders[server.root]?.map { it.name } == listOf("Trips") }
    }

    /* The server has no drive for this account until `extraRoutes` goes. */
    private fun refuseDrive() {
        server.extraRoutes = { _, segments, _, _ ->
            if (segments.lastOrNull() in listOf("workspace", "changes", "children")) 404 to org.json.JSONObject().put("message", "No").put("code", "not-found") else null
        }
    }

    private fun hearRefusal() {
        val vault = model.currentVault!!
        assertTrue(kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { runCatching { vault.refreshWorkspace() } }.isFailure)
        settle()
    }

    /*
     * Files and Trips can't be opened while the server refuses the drive, and Trips is trashed on another device meanwhile. Try
     * again, once the drive is served: Files comes back, and Trips still says it couldn't be opened, whoever asks for it (the
     * Move picker, still open on it). Fails if what the device's tree lists of a folder in the Trash is put on screen, for a
     * moment even.
     */
    @Test
    fun aFolderTrashedWhileTheDriveWasRefusedStaysAway() {
        refuseDrive()
        hearRefusal()
        listOf(server.root, trips).forEach { model.refresh(it) }
        eventually("both say so") { model.state.value.failedFolders.containsAll(listOf(server.root, trips)) }
        server.trash(trips)
        server.extraRoutes = null
        model.loadAgain()
        eventually("Files is back") { model.state.value.let { it.folders.containsKey(server.root) && it.loading.isEmpty() && !it.unloaded } }
        settle()
        assertEquals(null to true, model.state.value.let { it.folders[trips]?.map { row -> row.name } to (trips in it.failedFolders) })
        var drawn = false
        val watch = model.viewModelScope.launch(kotlinx.coroutines.Dispatchers.Unconfined) { model.state.collect { if (trips in it.folders) drawn = true } }
        model.refresh(trips)
        settle()
        watch.cancel()
        assertEquals("asked for by itself", false to true, drawn to (trips in model.state.value.failedFolders))
    }

    /* Holds back the server's answer to `path`'s last part until `let` goes. */
    private fun heldBack(path: String): Pair<java.util.concurrent.CountDownLatch, java.util.concurrent.CountDownLatch> {
        val (asked, let) = List(2) { java.util.concurrent.CountDownLatch(1) }
        server.beforeAnswer = { _, asks -> if (asks.substringBefore('?').endsWith("/$path")) { asked.countDown(); let.await(30, java.util.concurrent.TimeUnit.SECONDS) } }
        return asked to let
    }

    /*
     * The drive is refused and served once more while what waited for it is still being read: the Trash, read before that, is
     * let go of and has to be read again. Fails if it stays on rows that never come, since that reading was under way.
     */
    @Test
    fun whatTheDriveLetGoOfWhileItWasReadAgainIsReadOnceMore() {
        refuseDrive()
        hearRefusal()
        server.extraRoutes = null
        val (asked, let) = heldBack("storage")
        try {
            model.loadAgain()
            eventually("the Trash is back, the figures on their way") { asked.count == 0L && model.state.value.trashes[TrashPlace.Mine]?.loaded == true }
            refuseDrive()
            hearRefusal()
            assertEquals(null to true, model.state.value.let { it.trashes[TrashPlace.Mine] to it.unloaded })
            server.extraRoutes = null
            begin("sync", false, false)
            eventually("served again") { !model.state.value.unloaded }
        } finally {
            let.countDown()
        }
        eventually("the Trash again") { model.state.value.trashes[TrashPlace.Mine]?.loaded == true }
    }

    /*
     * One account's drive is being read again when it signs out and the next session opens. Fails if that session's own Try
     * again waits for the one before it, or if a folder of the account before is asked for in it.
     */
    @Test
    fun anAccountsReadingAgainIsItsOwn() {
        val app = RuntimeEnvironment.getApplication()
        refuseDrive()
        hearRefusal()
        model.refresh(trips)
        eventually("it says so") { trips in model.state.value.failedFolders }
        server.extraRoutes = null
        // Not the feed's own request: one pull at a time for the whole process (Mirror.feedLock) would hold the next session's too.
        val (asked, let) = heldBack("storage")
        try {
            model.loadAgain()
            eventually("the first is under way") { asked.count == 0L }
            val first = Shared.session(app)!!
            model.signOut()
            eventually("signed out") { signOutEnded() && model.state.value.gate == Gate.SIGNED_OUT }
            server.beforeAnswer = null
            // The sign-out took the account's key off the phone; a sign-in brings it back.
            Shared.writeDevice(app, com.hushos.core.deviceRemember(server.userId, server.accountKey, 1uL, 1uL, java.util.UUID.randomUUID().toString()))
            signedInAgain(first)
            model.resumed()
            eventually("the next session opens") { model.state.value.gate == Gate.SIGNED_IN }
            settle()
            val figures = figuresAsked()
            model.loadAgain()
            eventually("its own goes ahead") { figuresAsked() > figures }
        } finally {
            let.countDown()
        }
        settle()
        assertEquals("a folder of the account before", false to false, model.state.value.let { (trips in it.folders) to (trips in it.failedFolders) })
    }

    /*
     * Remove earlier versions. The last batch lands and its answer is lost: the figures are read again, and nothing is left, so it is
     * done, and shown so. Then a sign-out while a batch is out: nothing more of it is asked, and nothing said. Fails if a batch is
     * sent again without an answer, asks for more than the question counted, or goes on after the session. For what didn't fit, it goes
     * again once none is left, and only then: what waited as it was asked, not what failed since, and nothing into somebody else's drive.
     */
    @Test
    fun removingEarlierVersionsEndsWithThemOrWithTheSession() {
        val there = java.util.concurrent.atomic.AtomicInteger(3)
        val sent = java.util.concurrent.CopyOnWriteArrayList<String>()
        val upTo = "2026-12-01T00:00:00.123456Z"
        // The server takes no more of them.
        val stuck = java.util.concurrent.atomic.AtomicBoolean(false)
        server.extraRoutes = { _, parts, _, body ->
            when {
                parts.first() == "drive" && parts.last() == "storage" -> 200 to there.get().let { left ->
                    org.json.JSONObject().put("trashBytes", "0").put("trashItems", 0).put("supersededBytes", "0").put("supersededVersions", 0)
                        .put("removableBytes", "${left * 10}").put("removableUpTo", if (left == 0) org.json.JSONObject.NULL else upTo)
                }
                parts.last() == "discard-superseded" -> { sent += body.getString("upTo"); 200 to
                    if (stuck.get()) org.json.JSONObject().put("purged", 0).put("remaining", 0).put("removable", there.get())
                    else org.json.JSONObject().put("purged", 1).put("remaining", 0).put("removable", there.decrementAndGet()) }
                else -> null
            }
        }
        server.dropReply = { _, path -> path.endsWith("discard-superseded") && there.get() == 0 }
        fun remove(forRoom: Set<String>? = null): Job {
            model.refreshStorage()
            eventually("the figures") { model.state.value.storage?.removableBytes == there.get() * 10L }
            val shown = RemovalShown.of(model.state.value.storage, 0, false)!!
            val run = model.removeEarlierVersions(shown, forRoom)!!
            // Tapped again meanwhile: nothing of its own.
            assertEquals(null to true, model.removeEarlierVersions(shown) to model.state.value.removingVersions)
            return run
        }
        val first = remove()
        eventually("over") { first.isCompleted }
        assertEquals("Earlier versions removed" to false, model.state.value.let { it.notice?.text to it.removingVersions })
        assertEquals(List(3) { upTo }, sent.toList())
        assertEquals(0L, model.state.value.storage?.removableBytes)
        val again = ArrayList<String>()
        val waiting = listOf("waiting", "since", "theirs").map { id ->
            TransferItem(id, "upload", "film.mov", 0f, failed = true, message = com.hushos.app.data.TransferQueue.NO_ROOM, retry = { again += id }, intoShare = id == "theirs")
        }
        model.updateState { it.copy(transfers = waiting) }
        for ((left, sentAgain) in listOf(true to emptyList<String>(), false to listOf("waiting"))) {
            there.set(3)
            stuck.set(left)
            val room = remove(forRoom = setOf("waiting", "theirs"))
            eventually("over") { room.isCompleted }
            assertEquals("$left", sentAgain, again.toList())
        }
        there.set(3)
        sent.clear()
        val (asked, let) = heldBack("discard-superseded")
        try {
            val second = remove()
            eventually("a batch is out") { asked.count == 0L }
            model.signOut()
            eventually("signed out") { signOutEnded() && model.state.value.gate == Gate.SIGNED_OUT }
            let.countDown()
            eventually("over") { second.isCompleted }
            settle()
            assertEquals(1 to false, sent.size to model.state.value.removingVersions)
            assertEquals(null to null, model.state.value.let { it.notice to it.error })
        } finally {
            let.countDown()
        }
    }

    /* A server that keeps versions for as long as somebody chose, as the routes of it do; `sent`: each change as it was asked for. */
    private inner class KeepsVersions(@Volatile var chosen: String, @Volatile var on: Boolean = true) {
        @Volatile var now: String = chosen
        @Volatile var mayChoose = true
        @Volatile var goes: org.json.JSONObject? = org.json.JSONObject().put("versions", 12).put("bytes", "0")
        val sent = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String>>()
        val read = java.util.concurrent.atomic.AtomicInteger()

        init {
            val before = server.extraRoutes
            server.extraRoutes = { method, parts, query, body ->
                when {
                    parts == listOf("drive", "capabilities") -> 200 to org.json.JSONObject().put("keepVersions", on)
                    parts.takeLast(2) == listOf("version-time", "shorter") -> 200 to org.json.JSONObject().put("goes", goes ?: org.json.JSONObject.NULL)
                    parts.lastOrNull() != "version-time" -> before?.invoke(method, parts, query, body)
                    method == "GET" -> { read.incrementAndGet(); 200 to says() }
                    else -> {
                        sent += body.getString("keep") to body.getString("shown")
                        if (body.getString("shown") != chosen) 409 to org.json.JSONObject().put("code", "stale").put("message", "How long versions are kept has changed. Choose again.")
                        else { chosen = body.getString("keep"); if (VersionKeep.of(chosen) > VersionKeep.of(now)) now = chosen; 200 to says() }
                    }
                }
            }
        }

        private fun says() = org.json.JSONObject().put("chosen", chosen).put("now", now).put("changesAt", org.json.JSONObject.NULL).put("goesAt", org.json.JSONObject.NULL).put("mayChoose", mayChoose)
    }

    private fun timeRow() = page { val state by model.state.collectAsState(); com.hushos.app.ui.account.KeepVersions(model, state, server.workspace) }.also { model.refreshVersionTime(server.workspace) }
    /* From the row's menu, a pop-up no test here reaches into. */
    private fun pick(keep: VersionKeep) { eventually("free to pick") { model.state.value.versionTimes[server.workspace]?.time != null && model.state.value.versionPick == null }; model.pickVersionTime(server.workspace, keep) }
    private val keptNow get() = model.state.value.versionTimes[server.workspace]?.time?.chosen?.says

    /*
     * The page says 30 days, and another device chose 10 years since. Fails if 1 year is taken for longer and saved without the
     * question, if Cancel saves it, or if the save isn't held to what the question was asked by.
     */
    @Test
    fun whetherATimeDeletesIsAskedAsItIsPicked() {
        val there = KeepsVersions("30 days")
        val page = timeRow()
        eventually("the row") { page.named("Keep versions") != null }
        there.chosen = "10 years"; there.now = "10 years"
        pick(VersionKeep.YEAR)
        eventually("asked") { page.named("Keep versions for 1 year?") != null }
        assertTrue(page.named("12 versions older than 1 year go from tomorrow. This can’t be undone.") != null)
        page.press("Cancel")
        assertEquals(emptyList<Any>() to null, there.sent.toList() to model.state.value.versionPick)
        pick(VersionKeep.YEAR); page.press("Keep for 1 year")
        eventually("saved") { keptNow == "1 year" && model.state.value.versionPick == null }
        assertEquals(listOf("1 year" to "10 years"), there.sent.toList())
        // And longer again than what is chosen, but shorter than what is kept until tomorrow: nothing that counts goes unasked.
        there.now = "10 years"; there.chosen = "30 days"; there.goes = null
        pick(VersionKeep.YEAR)
        eventually("asked") { page.named("Versions older than 1 year go from tomorrow. This can’t be undone.") != null }
        page.press("Keep for 1 year")
        eventually("saved") { model.state.value.versionPick == null }
        assertEquals("held to what was chosen, not to what counts", "1 year" to "30 days", there.sent.last())
    }

    /*
     * A hotel's page answers in the server's place, then the server is back; then the time can't be read again; then the session turns
     * out to be over as what goes is counted. Fails if that page is taken for a server that keeps none longer, if an old time is shown
     * as if it were today's, or if the question is asked in a session that has ended.
     */
    @Test
    fun whatIsNoAnswerAboutTheTimeIsNotTakenForOne() {
        val there = KeepsVersions("1 year")
        val answers = server.extraRoutes!!
        var hotel = "capabilities"
        server.extraRoutes = { method, parts, query, body ->
            if (parts.last() == hotel) (if (hotel == "shorter") 401 else 404) to org.json.JSONObject() else answers(method, parts, query, body)
        }
        val page = timeRow()
        settle()
        assertEquals(null, model.state.value.keepsVersions)
        hotel = ""
        model.refreshVersionTime(server.workspace)
        eventually("the row") { page.named("Keep versions") != null }
        hotel = "version-time"
        model.refreshVersionTime(server.workspace)
        eventually("it is said") { page.named("Couldn’t load how long versions are kept.") != null }
        assertTrue("and what was read stays", page.named("Keep versions") != null)
        hotel = "shorter"
        pick(VersionKeep.MONTH)
        eventually("signed out") { model.state.value.gate == Gate.SIGNED_OUT }
        settle()
        assertEquals(null to emptyList<Any>(), model.state.value.versionPick to there.sent.toList())
    }

    /* The page is left with the question open. Fails if it is there on the next page, or if its save still goes out. */
    @Test
    fun aQuestionGoesWithItsPage() {
        val there = KeepsVersions("1 year")
        val open = androidx.compose.runtime.mutableStateOf(true)
        page { val state by model.state.collectAsState(); if (open.value) com.hushos.app.ui.account.KeepVersions(model, state, server.workspace) }
        model.refreshVersionTime(server.workspace)
        pick(VersionKeep.MONTH)
        eventually("asked") { model.state.value.versionPick?.asks != null }
        val asked = model.state.value.versionPick!!
        open.value = false
        eventually("gone") { model.state.value.versionPick == null }
        model.answerVersionPick(asked, save = true)
        settle()
        assertEquals(emptyList<Any>(), there.sent.toList())
    }

    /* Another device changes it while the question is open. Fails if the same is sent again by itself, or if the row goes on saying what was. */
    @Test
    fun aTimeThatChangedUnderTheQuestionIsReadAgainAndNotSentAgain() {
        val there = KeepsVersions("1 year")
        val page = timeRow()
        pick(VersionKeep.MONTH)
        eventually("asked") { page.named("Keep versions for 30 days?") != null }
        there.chosen = "10 years"; there.now = "10 years"
        page.press("Keep for 30 days")
        eventually("read again") { keptNow == "10 years" && model.state.value.versionPick == null }
        settle()
        assertEquals(listOf("30 days" to "1 year"), there.sent.toList())
        assertTrue("it is said", model.state.value.error != null)
    }

    /* The answer to a save is lost, then the save itself. Fails if either is sent twice, or if one that was saved is said to have failed. */
    @Test
    fun aTimeWhoseAnswerWasLostIsReadAndNotSentAgain() {
        val there = KeepsVersions("1 year")
        val page = timeRow()
        eventually("the row") { page.named("Keep versions") != null }
        server.dropReply = { method, path -> method == "PUT" && path.endsWith("/version-time") }
        pick(VersionKeep.DECADE)
        eventually("saved") { keptNow == "10 years" && model.state.value.versionPick == null }
        settle()
        assertEquals(listOf("10 years" to "1 year") to null, there.sent.toList() to model.state.value.error)
        // Kept for what it was after all.
        server.dropReply = { method, path -> (method == "PUT" && path.endsWith("/version-time")).also { if (it) there.chosen = "10 years" } }
        pick(VersionKeep.MONTH); page.press("Keep for 30 days")
        eventually("over") { model.state.value.versionPick == null }
        settle()
        assertEquals(2 to "10 years", there.sent.size to keptNow)
    }

    /* The person signs out with the question open. Fails if it is there after it, or if its save goes out then, or without the page's leave. */
    @Test
    fun nothingIsKeptForLessAfterASignOut() {
        val there = KeepsVersions("1 year")
        val page = timeRow()
        pick(VersionKeep.MONTH)
        eventually("asked") { model.state.value.versionPick?.asks != null }
        val asked = model.state.value.versionPick!!
        val vault = model.currentVault!!
        // Whoever asks as it goes out says no: the page's leave, which ends with the session.
        assertTrue(runCatching { vault.keepVersions(asked.asks!!) { false } }.isFailure)
        model.signOut()
        eventually("signed out") { signOutEnded() && model.state.value.gate == Gate.SIGNED_OUT }
        model.answerVersionPick(asked, save = true)
        settle()
        assertEquals(emptyList<Any>() to null, there.sent.toList() to model.state.value.versionPick)
    }

    /*
     * The question about a family's folders is open as a check of the family gets no answer, and again as the family closes. Fails if
     * it is saved without an accepted check, or if the question, or what was read of the family, stays when it went.
     */
    @Test
    fun aFamilysTimeGoesWithTheFamily() {
        val family = FamilyFixture(server).also { it.storePin(it.pin(listOf(it.r1, it.r2))) }
        val there = KeepsVersions("1 year")
        model.currentVault!!.memory.generation.incrementAndGet()
        eventually("no check is under way") { model.families.syncing[family.groupId] != true }
        val check = model.viewModelScope.launch { model.families.refreshFamily(family.summary) }
        eventually("the family is checked") { check.isCompleted }
        val at = model.families.shown[family.groupId]!!.areas.first().workspaceId
        model.refreshVersionTime(at)
        eventually("read") { model.state.value.versionTimes[at]?.time != null }
        fun asked(): VersionPick {
            model.pickVersionTime(at, VersionKeep.MONTH)
            eventually("asked") { model.state.value.versionPick?.asks != null }
            return model.state.value.versionPick!!
        }
        val accepted = model.families.states.getValue(family.groupId)
        val unchecked = asked()
        model.families.states[family.groupId] = com.hushos.app.data.families.FamilyState.Failed(com.hushos.app.data.families.FamilyWords.NO_ANSWER, transient = true)
        model.answerVersionPick(unchecked, save = true)
        eventually("over") { model.state.value.versionPick == null }
        assertEquals(emptyList<Any>(), there.sent.toList())
        model.families.states[family.groupId] = accepted
        val asked = asked()
        family.notMember = true
        val removed = model.viewModelScope.launch { model.families.refreshFamily(family.summary) }
        eventually("the family went") { removed.isCompleted && model.families.shown[family.groupId] == null }
        assertEquals(null to null, model.state.value.versionPick to model.state.value.versionTimes[at])
        model.answerVersionPick(asked, save = true)
        settle()
        assertEquals(emptyList<Any>(), there.sent.toList())
    }

    /*
     * A file's versions on a server that keeps none longer, and on one that does. Fails if anything else is said where nothing changed, or
     * if 30 days are said, or counted, where they are kept for a year.
     */
    @Test
    fun theVersionsSheetSaysHowLongTheyStay() {
        val item = model.state.value.folders[server.root]!!.first().let { _ -> model.refresh(trips); eventually("listed") { model.state.value.folders[trips] != null }; model.state.value.folders[trips]!!.single() }
        val there = KeepsVersions("1 year", on = false)
        val sheet = page { val state by model.state.collectAsState(); com.hushos.app.ui.drive.VersionsSheet(model, state, item) {} }
        eventually("as before") { sheet.named("Older versions stay here for 30 days.") != null }
        assertEquals("nothing more is asked", 0, there.read.get())
        there.on = true
        model.updateState { it.copy(keepsVersions = null) }
        eventually("nothing is said that isn't known") { sheet.named("Older versions stay here for 30 days.") == null }
        model.refreshVersionTime(server.workspace)
        eventually("as it is kept") { sheet.named("Versions are kept for 30 days, then one a month for 1 year, while there’s room.") != null }
        assertEquals(1, there.read.get())
    }

    /*
     * The storage figures are asked for twice, and the first answer comes last, with what was true before; then one is
     * here as the person signs out, and waits for the screen. Fails if the older figures take the newer ones' place, where they would
     * stay, or if an account's are left for the next.
     */
    @Test
    fun anOlderAnswerAboutStorageNeverReplacesANewerOne() {
        settle()
        val asks = java.util.concurrent.atomic.AtomicInteger()
        val let = java.util.concurrent.CountDownLatch(1)
        fun figures(removable: Int) = org.json.JSONObject().put("trashBytes", "0").put("trashItems", 0).put("supersededBytes", "0").put("supersededVersions", 0)
            .put("removableBytes", "$removable").put("removableUpTo", "2026-12-01T00:00:00.123456Z")
        // Held before it is answered: the second ask is the first to have one.
        val answers = java.util.concurrent.ConcurrentLinkedQueue(listOf(30, 0, 50))
        server.extraRoutes = { _, parts, _, _ -> if (parts.first() == "drive" && parts.last() == "storage") 200 to figures(answers.poll() ?: 70) else null }
        server.beforeAnswer = { _, path ->
            if (path.substringBefore('?').endsWith("/storage") && asks.incrementAndGet() == 1) let.await(30, java.util.concurrent.TimeUnit.SECONDS)
        }
        try {
            val first = model.refreshStorage()
            eventually("the first is out") { asks.get() == 1 }
            val second = model.refreshStorage()
            eventually("the second's") { second.isCompleted && model.state.value.storage?.removableBytes == 30L }
            let.countDown()
            eventually("the first's") { first.isCompleted }
            assertEquals(30L, model.state.value.storage?.removableBytes)
            val last = model.refreshStorage()
            Thread.sleep(700)
            assertEquals("answered, and not shown yet", 3 to false, asks.get() to last.isCompleted)
            model.signOut()
            eventually("signed out") { signOutEnded() && model.state.value.gate == Gate.SIGNED_OUT && last.isCompleted }
            assertNull(model.state.value.storage)
        } finally {
            let.countDown()
        }
    }

    /* A screen whose dialogs open: these tests run without the libraries' own strings, and Material's dialog asks for one. */
    class Wordless : ComponentActivity() {
        override fun onCreate(savedInstanceState: android.os.Bundle?) {
            super.onCreate(savedInstanceState)
            turned?.let { setContent(content = it) }
        }

        private val none by lazy {
            val real = super.getResources()
            @Suppress("DEPRECATION")
            object : android.content.res.Resources(real.assets, real.displayMetrics, real.configuration) {
                override fun getText(id: Int): CharSequence = try { super.getText(id) } catch (_: NotFoundException) { "" }
            }
        }

        override fun getResources(): android.content.res.Resources = none

        companion object {
            /* What the next one draws from its start, as after a turn. */
            var turned: (@androidx.compose.runtime.Composable () -> Unit)? = null
        }
    }

    /* What a page of `activity` and its questions show, each in a window of its own. */
    private inner class Page(private val activity: ComponentActivity) {
        private fun all(node: androidx.compose.ui.semantics.SemanticsNode): List<androidx.compose.ui.semantics.SemanticsNode> = listOf(node) + node.children.flatMap(::all)

        private fun roots(): List<androidx.compose.ui.node.RootForTest> {
            val roots = ArrayList<androidx.compose.ui.node.RootForTest>()
            fun look(view: android.view.View) {
                if (view is androidx.compose.ui.node.RootForTest) roots += view
                if (view is android.view.ViewGroup) repeat(view.childCount) { look(view.getChildAt(it)) }
            }
            look(activity.window.decorView)
            org.robolectric.shadows.ShadowDialog.getShownDialogs().filter { it.isShowing }.forEach { look(it.window!!.decorView) }
            // Nothing is drawn here, and a list composes its rows as it is laid out for that.
            return roots.onEach { it.measureAndLayoutForTest() }
        }

        fun named(text: String): androidx.compose.ui.semantics.SemanticsNode? {
            return roots().flatMap { all(it.semanticsOwner.rootSemanticsNode) }
                // A question's before the page's under it.
                .lastOrNull { node -> node.config.getOrElseNullable(androidx.compose.ui.semantics.SemanticsProperties.Text) { null }?.any { it.text == text } == true }
        }

        fun press(text: String) {
            eventually(text) { named(text)?.config?.contains(androidx.compose.ui.semantics.SemanticsProperties.Disabled) == false }
            named(text)!!.config[androidx.compose.ui.semantics.SemanticsActions.OnClick].action!!.invoke()
            settle()
        }

        /* Into its fields, in their order. */
        fun type(vararg texts: String) {
            val fields = roots().flatMap { all(it.semanticsOwner.unmergedRootSemanticsNode) }.filter { it.config.contains(androidx.compose.ui.semantics.SemanticsActions.SetText) }
            assertEquals(texts.size, fields.size)
            fields.zip(texts).forEach { (field, text) -> field.config[androidx.compose.ui.semantics.SemanticsActions.SetText].action!!.invoke(androidx.compose.ui.text.AnnotatedString(text)) }
            settle()
        }
    }

    /*
     * Not enough room. Each way asks before it deletes, and Remove takes what its question showed though the figures moved on while
     * it was open. Fails if a tap on either deletes at once, if what was replaced since goes with the rest, if removing is offered
     * where it is known to free nothing, or if a Trash emptied elsewhere leaves no way but deleting more.
     */
    @Test
    fun makingRoomAsksBeforeItDeletes() {
        val shown = "2026-12-01T00:00:00Z"
        val upTo = java.util.concurrent.atomic.AtomicReference(shown)
        val frees = java.util.concurrent.atomic.AtomicReference("0")
        val trashed = java.util.concurrent.atomic.AtomicInteger(1)
        val sent = java.util.concurrent.CopyOnWriteArrayList<String>()
        server.extraRoutes = { _, parts, _, body ->
            when {
                parts.first() == "drive" && parts.last() == "storage" -> 200 to org.json.JSONObject().put("trashBytes", "${4096 * trashed.get()}").put("trashItems", trashed.get())
                    .put("supersededBytes", "0").put("supersededVersions", 0).put("removableBytes", frees.get()).put("removableUpTo", upTo.get())
                parts == listOf("auth", "storage") -> 200 to org.json.JSONObject().put("storage", org.json.JSONObject().put("quotaBytes", "8192").put("usedBytes", "${4096 + 4096 * trashed.get()}").put("availableBytes", "${4096 - 4096 * trashed.get()}"))
                parts.last() == "discard-superseded" -> { sent += body.getString("upTo"); 200 to org.json.JSONObject().put("purged", 1).put("remaining", 0).put("removable", 0) }
                parts.takeLast(2) == listOf("trash", "empty") -> { sent += "trash"; 200 to org.json.JSONObject().put("purged", 1).put("remaining", 0) }
                else -> null
            }
        }
        val waiting = TransferItem("waiting", "upload", "film.mov", 0f, failed = true, message = com.hushos.app.data.TransferQueue.NO_ROOM)
        val activity = Robolectric.buildActivity(Wordless::class.java).setup().get()
        activity.setContent {
            val state by model.state.collectAsState()
            com.hushos.app.ui.HushOSTheme { com.hushos.app.ui.StorageFull(model, state, listOf(waiting)) {} }
        }
        val page = Page(activity)
        page.press("Empty Trash")
        assertTrue("asked", page.named("Empty the Trash?") != null)
        page.press("Cancel")
        eventually("the plan is read") { model.state.value.allowance != null }
        settle()
        assertEquals("it frees nothing", null, page.named("Remove earlier versions"))
        frees.set("2048")
        model.refreshStorage()
        page.press("Remove earlier versions")
        assertTrue("asked", page.named("Remove earlier versions?") != null)
        assertEquals("deleted before the answer", emptyList<String>(), sent.toList())
        upTo.set("2026-12-09T00:00:00Z")
        model.refreshStorage()
        eventually("the figures moved on") { (model.state.value.storage?.removableUpTo as? com.hushos.app.data.drive.StorageBreakdown.UpTo.Said)?.text == upTo.get() }
        page.press("Remove")
        eventually("it went") { sent.isNotEmpty() && !model.state.value.removingVersions }
        assertEquals(listOf(shown), sent.toList())
        page.press("Empty Trash")
        page.press("Empty Trash")
        eventually("emptied") { "trash" in sent }
        // Another device emptied it since. There may be room now, whatever else could go.
        assertEquals("with something in the Trash", null, page.named("Try again"))
        trashed.set(0)
        page.press("Empty Trash")
        eventually("nothing in it") { page.named("The Trash is empty.") != null }
        page.press("Cancel")
        eventually("what is free now") { model.state.value.allowance?.free == 4096L }
        eventually("tried again without deleting") { page.named("Try again") != null && page.named("Remove earlier versions") != null }
    }

    /* One link with files that wait, as the counts route says it, on a folder that is in the Trash itself. */
    private fun waitsIn(folder: String, files: Int, link: String = java.util.UUID.randomUUID().toString(), until: String = "2026-12-30T10:11:12.123456Z", trashed: Boolean = true) =
        org.json.JSONObject().put("linkId", link).put("workspaceId", server.workspace).put("nodeId", folder).put("path", org.json.JSONArray().put(folder))
            .put("trashed", org.json.JSONArray(if (trashed) listOf(folder) else emptyList<String>())).put("files", files).put("until", until)
    private fun counts(vararg links: org.json.JSONObject) = 200 to org.json.JSONObject().put("links", org.json.JSONArray(links.toList()))
    private fun toldOf(link: org.json.JSONObject) = """[{"linkId":"${link["linkId"]}","files":${link["files"]},"until":"${link["until"]}"}]"""
    private fun filesWaiting(link: org.json.JSONObject, message: String = "More files came in.", planStopped: Boolean = false) = 409 to org.json.JSONObject().put("code", "files-waiting").put("message", message)
        .put("data", org.json.JSONObject().put("waiting", org.json.JSONArray().put(org.json.JSONObject().put("linkId", link["linkId"]).put("files", link["files"]).put("until", link["until"])))
            .apply { if (planStopped) put("planStopped", true) })
    private fun sameJson(expected: String, sent: Any?) = assertEquals(org.json.JSONArray(expected).let { all -> List(all.length()) { all.getJSONObject(it).toMap() } },
        (sent as org.json.JSONArray).let { all -> List(all.length()) { all.getJSONObject(it).toMap() } })
    private fun org.json.JSONObject.toMap() = keys().asSequence().associateWith { get(it) }

    /* A screen of the app in a page of its own, for its questions. */
    private fun page(content: @androidx.compose.runtime.Composable () -> Unit) = Page(Robolectric.buildActivity(Wordless::class.java).setup().get().apply { setContent { com.hushos.app.ui.HushOSTheme { content() } } })

    /*
     * My files' Trash is emptied in batches, and more files come in through a link after the first. Fails if the emptying goes on by
     * itself, if a batch doesn't carry what was said and the mark it was said by, if `until` comes back as another text, if the next
     * question doesn't say the new number, that more came, and what went, or if its answer carries anything of the one before.
     */
    @Test
    fun moreFilesCameInWhileTheTrashWasEmptied() {
        val folder = server.folder(server.root, "Inbox").also(server::trash)
        val (before, after) = waitsIn(folder, 3) to waitsIn(folder, 5, until = "2026-12-30T10:11:12.123457Z")
        val now = java.util.concurrent.atomic.AtomicReference(before)
        val figures = java.util.concurrent.atomic.AtomicReference(12 to "4711")
        val asked = java.util.concurrent.CopyOnWriteArrayList<Map<String, String>>()
        val sent = java.util.concurrent.CopyOnWriteArrayList<org.json.JSONObject>()
        val refuses = java.util.concurrent.atomic.AtomicBoolean(true)
        server.extraRoutes = { _, parts, query, body ->
            when {
                parts == listOf("drive", "capabilities") -> 200 to org.json.JSONObject().put("addLinks", true)
                parts.takeLast(2) == listOf("waiting", "counts") -> { if ("trash" in query) asked += query; counts(now.get()) }
                parts.first() == "drive" && parts.last() == "storage" -> figures.get().let { (items, upTo) ->
                    200 to org.json.JSONObject().put("trashBytes", "${items * 1_000_000}").put("trashItems", items).put("supersededBytes", "0").put("supersededVersions", 0)
                        .put("removableBytes", "0").put("removableUpTo", org.json.JSONObject.NULL).put("trashUpTo", upTo)
                }
                parts.takeLast(2) == listOf("trash", "empty") -> {
                    sent += org.json.JSONObject(body.toString())
                    if (sent.size == 2 && refuses.get()) { now.set(after); figures.set(11 to "4799"); filesWaiting(after) }
                    else 200 to org.json.JSONObject().put("purged", 1).put("remaining", if (sent.size % 2 == 1) 1 else 0)
                }
                else -> null
            }
        }
        val page = page { val state by model.state.collectAsState(); com.hushos.app.ui.TrashScreen(model, state) }
        model.refreshTrash(pulled = true)
        fun says(items: Int) = TrashShown.of(StorageBreakdown(items * 1_000_000L, items, 0, 0, 0, StorageBreakdown.UpTo.None, StorageBreakdown.UpTo.Said(""))).says
        page.press("Empty Trash")
        eventually("asked") { page.named(says(12)) != null && page.named(com.hushos.app.data.drive.AddLinkWords.lost(3)!!) != null }
        page.press("Empty Trash")
        eventually("asked again") { page.named(says(11)) != null && page.named(com.hushos.app.data.drive.AddLinkWords.lost(5)!!) != null }
        assertTrue(page.named("More files came in. 1 item is already deleted.") != null)
        settle()
        assertEquals("nothing goes by itself", 2, sent.size)
        for (body in sent) { assertEquals("4711", body.getString("upTo")); sameJson(toldOf(before), body.get("waiting")) }
        refuses.set(false)
        page.press("Empty Trash")
        eventually("over") { sent.size == 4 && model.state.value.trashes[TrashPlace.Mine]?.emptying == null }
        for (body in sent.drop(2)) { assertEquals("4799", body.getString("upTo")); sameJson(toldOf(after), body.get("waiting")) }
        assertEquals(listOf("4711", "4799"), asked.map { it["upTo"] })
        assertEquals(setOf(server.workspace), asked.map { it["trash"] }.toSet())
    }

    /*
     * Two folders are deleted from the Trash, and more files came in to the first meanwhile. Fails if the second one stays for it, if
     * the question isn't about the first alone with what the server said, if another takes its place unanswered, if its answer carries another
     * list, or if it opens, or anything is deleted, where the Trash isn't on screen any more.
     */
    @Test
    fun moreFilesCameInToARowOfTheTrash() {
        val (full, other) = listOf("Inbox", "Other").map { server.folder(server.root, it).also(server::trash) }
        val (before, after) = waitsIn(full, 1) to waitsIn(full, 3, until = "2026-12-31T00:00:00.000001Z")
        val sent = java.util.concurrent.CopyOnWriteArrayList<Pair<String, org.json.JSONObject>>()
        val refuses = java.util.concurrent.atomic.AtomicBoolean(true)
        server.extraRoutes = { method, parts, _, body ->
            when {
                parts == listOf("drive", "capabilities") -> 200 to org.json.JSONObject().put("addLinks", true)
                parts.takeLast(2) == listOf("waiting", "counts") -> counts(before)
                method == "DELETE" && parts.dropLast(1) == listOf("drive", "nodes") -> {
                    sent += parts.last() to org.json.JSONObject(body.toString())
                    if (parts.last() == full && refuses.get()) filesWaiting(after) else null
                }
                else -> null
            }
        }
        val shows = androidx.compose.runtime.mutableStateOf(true)
        val asking = com.hushos.app.ui.sharing.AskingAgain<TrashAgain>()
        val page = page { val state by model.state.collectAsState(); if (shows.value) com.hushos.app.ui.TrashScreen(model, state) }
        model.refreshTrash(pulled = true)
        fun rows() = model.state.value.trashes[TrashPlace.Mine]?.rows.orEmpty()
        eventually("both are listed, and why one stays") { rows().size == 2 && model.addLinks.waitingIn(rows().single { it.item.id == full }) == 1 }
        // As the page asks it, of two picked rows.
        asking.on = TrashPlace.Mine
        val told = listOf(com.hushos.core.WaitingTold(before.getString("linkId"), 1u, before.getString("until")))
        model.purgeTrash(TrashPlace.Mine, rows().sortedBy { it.item.id != full }, told, asking)
        eventually("asked again") { asking.question != null }
        assertEquals(listOf(full, other), sent.map { it.first })
        for ((_, body) in sent) sameJson(toldOf(before), body.get("waiting"))
        val again = asking.question as TrashAgain.Rows
        assertEquals(Triple(listOf(full), 1, true), Triple(again.rows.map { it.item.id }, again.again.gone, again.again.since))
        assertTrue("one question took another's place", !asking.ask(TrashPlace.Mine, TrashAgain.Everything(null, again.again, emptySet())) && asking.question === again)
        // From the page itself, which says one number and then the next.
        sent.clear()
        page.press("Inbox")
        page.press("Delete forever")
        eventually("asked") { page.named(com.hushos.app.data.drive.AddLinkWords.lost(1)!!) != null }
        page.press("Delete forever")
        eventually("asked again") { page.named(com.hushos.app.data.drive.AddLinkWords.lost(3)!!) != null && page.named("More files came in.") != null }
        settle()
        assertEquals("nothing goes by itself", 1, sent.size)
        page.press("Delete forever")
        eventually("sent") { sent.size == 2 }
        sameJson(toldOf(after), sent[1].second.get("waiting"))
        eventually("and again") { page.named("Delete forever") != null }
        // The page is gone by the time the answer comes: taken away as the request arrives, since this looper never rests beside a turning mark.
        page.press("Cancel")
        page.press("Inbox")
        page.press("Delete forever")
        eventually("asked once more") { page.named(com.hushos.app.data.drive.AddLinkWords.lost(1)!!) != null }
        val release = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { method, _ -> if (method == "DELETE") { android.os.Handler(Looper.getMainLooper()).post { shows.value = false }; release.await(60, java.util.concurrent.TimeUnit.SECONDS) } }
        page.press("Delete forever")
        eventually("the page is gone") { !shows.value }
        settle()
        release.countDown()
        server.beforeAnswer = null
        eventually("said instead") { model.state.value.notice?.text == "Couldn’t delete “Inbox”. More files came in." }
        shows.value = true
        settle()
        assertEquals(null, page.named("Delete forever"))
        assertTrue(rows().any { it.item.id == full })
    }

    /*
     * The account is deleted, and the server refuses for files that came in since. Fails if the first press turns the links off already,
     * if the next doesn't, if it doesn't send what was said then, or if what was typed is lost in between.
     */
    @Test
    fun theLinksGoOffOnlyOnceTheAccountsDeletionWasAskedAgain() {
        val folder = server.folder(server.root, "Inbox")
        val (before, after) = waitsIn(folder, 2, trashed = false) to waitsIn(folder, 4, until = "2026-12-31T00:00:00.000001Z", trashed = false)
        val sent = java.util.concurrent.CopyOnWriteArrayList<org.json.JSONObject>()
        val real = com.hushos.app.data.account.TypedPassword.finishLogin
        com.hushos.app.data.account.TypedPassword.finishLogin = { _, _, _ -> com.hushos.core.LoginFinish("finish", ByteArray(0), ByteArray(64), "") }
        val stopped = "Your plan was stopped, but your account wasn’t deleted: more files came in."
        server.extraRoutes = { _, parts, _, body ->
            when {
                parts == listOf("drive", "capabilities") -> 200 to org.json.JSONObject().put("addLinks", true)
                parts.takeLast(2) == listOf("waiting", "counts") -> counts(before)
                parts == listOf("drive", "spaces") -> 501 to org.json.JSONObject().put("code", "unsupported").put("message", "No families here.")
                parts.takeLast(2) == listOf("delete", "start") -> 200 to org.json.JSONObject().put("attemptToken", "one").put("loginResponse", "one")
                parts.takeLast(2) == listOf("delete", "finish") -> { sent += org.json.JSONObject(body.toString()); filesWaiting(after, stopped, planStopped = true) }
                else -> null
            }
        }
        try {
            val page = page { com.hushos.app.ui.account.DeleteAccountDialog(model) {} }
            eventually("counted") { page.named(com.hushos.app.data.drive.AddLinkWords.lost(2)!!) != null }
            page.type("a password here", "DELETE")
            page.press("Delete forever")
            eventually("asked again") { page.named(com.hushos.app.data.drive.AddLinkWords.lost(4)!!) != null && page.named(stopped) != null }
            page.press("Turn off links and delete")
            eventually("sent") { sent.size == 2 }
            assertEquals(listOf(false, true), sent.map { it.optBoolean("endLinks") })
            sameJson(toldOf(before), sent[0].get("waiting"))
            sameJson(toldOf(after), sent[1].get("waiting"))
        } finally {
            com.hushos.app.data.account.TypedPassword.finishLogin = real
        }
    }

    /*
     * A server with these links from before it counted them, and one that has none. Fails if a deletion can't be answered there, if
     * anything is said to wait, or if the Trash says other than it did.
     */
    @Test
    fun aServerThatDoesntCountSaysNothingWaits() {
        val folder = server.folder(server.root, "Inbox").also(server::trash)
        for ((links, answer) in listOf(true to 501, true to 404, false to 500)) {
            server.extraRoutes = { _, parts, _, _ ->
                when {
                    parts == listOf("drive", "capabilities") -> 200 to org.json.JSONObject().put("addLinks", links)
                    parts.takeLast(2) == listOf("waiting", "counts") -> answer to org.json.JSONObject().put("code", if (answer == 501) "unsupported" else "not-found").put("message", "No.")
                    else -> null
                }
            }
            model.addLinks.reset()
            model.refreshTrash(pulled = true)
            eventually("$answer: known") { model.addLinks.keepsTrash == false }
            val row = model.state.value.trashes.getValue(TrashPlace.Mine).rows.single { it.item.id == folder }
            val asked = model.viewModelScope.async { listOf(model.addLinks.lossOfTrash(listOf(row)), model.addLinks.lossOfOwnTrash("4711")) }
            eventually("$answer: asked") { asked.isCompleted }
            assertEquals(listOf(com.hushos.app.ui.sharing.WaitingLoss.NONE, null) to 0, asked.getCompleted() to model.addLinks.waitingIn(row))
        }
    }

    /*
     * Empty Trash for My files, from the Trash and from Not enough room. The question is of the figures as it opens, not as the page's
     * were, and every batch goes up to the time that came with them, though more was trashed since. Fails if either asks by an earlier
     * reading or by the list, if it can be answered before what waits from links is known, if a later mark or none is sent, if rows
     * are deleted one by one, if what came since isn't shown and told of once it is over, if other numbers than were read stand there
     * once the phone is turned, or if the list stays as it was where the question finds nothing.
     */
    @Test
    fun emptyingTakesWhatItsQuestionShowed() {
        val (link, folder) = List(2) { java.util.UUID.randomUUID().toString() }
        // How many wait from the link to a trashed folder; none: no answer.
        val waits = java.util.concurrent.atomic.AtomicReference<Int?>(1)
        // What the server says of the Trash: how many, and its mark for that. None: no answer.
        val figures = java.util.concurrent.atomic.AtomicReference<Pair<Int, String?>?>(1 to "4711")
        val told = java.util.concurrent.atomic.AtomicBoolean(true)
        val sent = java.util.concurrent.CopyOnWriteArrayList<String>()
        val going = java.util.concurrent.atomic.AtomicReference<String?>()
        server.extraRoutes = { _, parts, _, body ->
            when {
                parts == listOf("drive", "capabilities") -> 200 to org.json.JSONObject().put("addLinks", true)
                parts.takeLast(3) == listOf("add-links", "waiting", "counts") -> waits.get()?.let { counts(waitsIn(folder, it, link)) }
                    ?: (500 to org.json.JSONObject().put("message", "No."))
                parts.first() == "drive" && parts.last() == "storage" -> figures.get()?.let { (items, upTo) ->
                    200 to org.json.JSONObject().put("trashBytes", "${items * 1_000_000}").put("trashItems", items).put("supersededBytes", "0").put("supersededVersions", 0)
                        .put("removableBytes", "0").put("removableUpTo", org.json.JSONObject.NULL).also { if (told.get()) it.put("trashUpTo", upTo ?: org.json.JSONObject.NULL) }
                } ?: (500 to org.json.JSONObject().put("message", "No."))
                parts.takeLast(2) == listOf("trash", "empty") -> {
                    sent += if (body.has("upTo")) body.get("upTo").toString() else "everything"
                    // The first batch leaves some. Meanwhile something else is trashed, on another device.
                    if (sent.size % 2 == 1) { figures.set(1 to "4790"); 200 to org.json.JSONObject().put("purged", 1).put("remaining", 1) }
                    else { going.getAndSet(null)?.let(server::bury); 200 to org.json.JSONObject().put("purged", 1).put("remaining", 0) }
                }
                else -> null
            }
        }
        val waiting = TransferItem("waiting", "upload", "film.mov", 0f, failed = true, message = com.hushos.app.data.TransferQueue.NO_ROOM)
        val sheet = androidx.compose.runtime.mutableStateOf(false)
        val phone = Robolectric.buildActivity(Wordless::class.java)
        val every = "Everything in the Trash is deleted for good. This can’t be undone."
        fun all(items: Int) = TrashShown.of(StorageBreakdown(items * 1_000_000L, items, 0, 0, 0, StorageBreakdown.UpTo.None, StorageBreakdown.UpTo.Said(""))).says
        fun left(count: Int) = com.hushos.app.data.drive.AddLinkWords.lost(count)!!
        Wordless.turned = {
            val state by model.state.collectAsState()
            com.hushos.app.ui.HushOSTheme { if (sheet.value) com.hushos.app.ui.StorageFull(model, state, listOf(waiting)) {} else com.hushos.app.ui.TrashScreen(model, state) }
        }
        var page = Page(phone.setup().get())
        fun rows() = model.state.value.trashes[TrashPlace.Mine]?.takeIf { it.loaded }?.rows?.map { it.item.name }
        val opens = "Empty Trash"
        for ((at, where) in listOf("the Trash", "Not enough room").withIndex()) {
            val old = server.file(server.root, "Old $at.txt", "old".toByteArray()).also(server::trash)
            figures.set(1 to "4711")
            model.refreshTrash(pulled = true)
            eventually("$where: listed") { rows()?.contains("Old $at.txt") == true }
            sheet.value = at == 1
            model.refreshStorage()
            eventually("$where: the page is up") { page.named(opens) != null }
            settle()
            // On another device, while the page is up: the list here doesn't have it.
            val upTo = "472$at"
            figures.set(12 to upTo)
            waits.set(3)
            page.press(opens)
            eventually("$where: as the Trash is now") { page.named(all(12)) != null && page.named(left(3)) != null }
            page.press("Cancel")
            waits.set(null)
            page.press(opens)
            eventually("$where: what waits isn't known") { page.named(com.hushos.app.data.drive.AddLinkWords.UNCHECKED) != null }
            assertEquals("$where: it can't be answered", true, page.named("Empty Trash")?.config?.contains(androidx.compose.ui.semantics.SemanticsProperties.Disabled))
            waits.set(2)
            page.press("Try again")
            eventually("$where: asked anew") { page.named(left(2)) != null && page.named(all(12)) != null }
            assertEquals("nothing went yet", emptyList<String>(), sent.toList())
            // Trashed since the question: the figures move on, also those of the page.
            server.trash(server.file(server.root, "New $at.txt", "new".toByteArray()))
            figures.set(13 to "4780")
            model.refreshStorage()
            eventually("$where: the page's figures") { model.state.value.storage?.trashItems == 13 }
            waits.set(5)
            phone.recreate()
            page = Page(phone.get())
            eventually("$where: turned") { page.named(all(12)) != null && page.named(left(2)) != null }
            settle()
            assertEquals("$where: as it was read", listOf(true, true), listOf(all(12), left(2)).map { page.named(it) != null })
            waits.set(2)
            going.set(old)
            page.press("Empty Trash")
            eventually("$where: over") { sent.size == 2 && model.state.value.trashes[TrashPlace.Mine]?.emptying == null && rows() != null }
            assertEquals("$where: each batch", listOf(upTo, upTo), sent.toList())
            eventually("$where: what came since is told of") { model.state.value.notice?.text == "Trash emptied, except for what changed meanwhile" }
            assertEquals("$where: what came since", listOf(true, false), listOf("New $at.txt", "Old $at.txt").map { it in rows()!! })
            sent.clear()
        }
        // No figures, or a server from before the mark: no number, and everything.
        for (from in listOf("no answer", "an earlier server")) {
            if (from == "no answer") figures.set(null) else { figures.set(4 to null); told.set(false) }
            page.press("Empty Trash")
            eventually("$from: no number") { page.named(left(2)) != null && page.named(every) != null }
            page.press("Empty Trash")
            eventually("$from: over") { sent.size == 2 && model.state.value.trashes[TrashPlace.Mine]?.emptying == null }
            assertEquals(from, listOf("everything", "everything"), sent.toList())
            eventually("$from: said") { model.state.value.notice?.text == "Trash emptied, except for what changed meanwhile" }
            sent.clear()
        }
        // Emptied on another device since it was listed here.
        told.set(true)
        figures.set(1 to "4800")
        val last = server.file(server.root, "Last.txt", "last".toByteArray()).also(server::trash)
        model.refreshTrash(pulled = true)
        eventually("listed") { rows()?.contains("Last.txt") == true }
        server.bury(last)
        figures.set(0 to null)
        page.press("Empty Trash")
        eventually("nothing in it") { page.named("The Trash is empty.") != null && rows()?.contains("Last.txt") == false }
        assertEquals("one by one", emptyList<String>(), server.requests.filter { it.startsWith("DELETE") })
        Wordless.turned = null
        phone.destroy()
    }

    /*
     * The Trash is emptied up to the question, and nothing answers after that. Fails if it is said to be empty, which nobody knows, if
     * the list from before comes back, by a read asked for earlier or from this phone's copy, or if it stays so once the server answers.
     */
    @Test
    fun aTrashEmptiedUpToAQuestionIsReadBeforeItIsShown() {
        server.trash(photo)
        model.refreshTrash(pulled = true)
        fun mine() = model.state.value.trashes[TrashPlace.Mine]!!
        eventually("in the Trash") { model.state.value.trashes[TrashPlace.Mine]?.let { it.loaded && it.rows.size == 1 } == true }
        val cut = java.util.concurrent.atomic.AtomicBoolean(false)
        server.extraRoutes = { _, parts, _, _ ->
            if (parts.takeLast(2) == listOf("trash", "empty")) { cut.set(true); 200 to org.json.JSONObject().put("purged", 1).put("remaining", 0) } else null
        }
        server.beforeAnswer = { method, _ -> if (method == "GET" && cut.get()) throw java.io.IOException("cut off") }
        try {
            val shown = TrashShown.of(StorageBreakdown(1, 1, 0, 0, 0, StorageBreakdown.UpTo.None, StorageBreakdown.UpTo.Said("4711")))
            val emptying = model.emptyOwnTrash(shown)
            eventually("over") { emptying.isCompleted }
            eventually("the read failed") { mine().problem != null }
            settle()
            assertEquals(false to emptyList<String>(), mine().loaded to mine().rows.map { it.item.name })
            server.bury(photo)
            server.trash(server.file(server.root, "New.txt", "new".toByteArray()))
            cut.set(false)
            model.refreshTrash(pulled = true)
            eventually("read again") { mine().loaded }
            assertEquals(listOf("New.txt") to false, mine().rows.map { it.item.name } to mine().emptied)
        } finally {
            server.beforeAnswer = null
            server.extraRoutes = null
        }
    }

    /*
     * Emptying stops half way, and nothing answers after that. Fails if rows stay to be picked once some are gone, or may be, or if they
     * go though the server refused.
     */
    @Test
    fun rowsThatMayBeGoneAreNotShown() {
        server.trash(photo)
        val cut = java.util.concurrent.atomic.AtomicBoolean(false)
        val says = java.util.ArrayDeque<Pair<Int, org.json.JSONObject>?>()
        server.extraRoutes = { _, parts, _, _ -> if (parts.takeLast(2) == listOf("trash", "empty")) { cut.set(true); says.poll() ?: throw java.io.IOException("cut off") } else null }
        server.beforeAnswer = { method, _ -> if (method == "GET" && cut.get()) throw java.io.IOException("cut off") }
        fun mine() = model.state.value.trashes[TrashPlace.Mine]!!
        val batch = 200 to org.json.JSONObject().put("purged", 1).put("remaining", 1)
        val refusal = 403 to org.json.JSONObject().put("code", "forbidden").put("message", "No.")
        try {
            for ((how, answers, stays) in listOf(
                Triple("refused", listOf(refusal), true),
                Triple("a batch, then no answer", listOf(batch), false),
                Triple("a batch, then refused", listOf(batch, refusal), false),
                Triple("no answer", emptyList(), false),
                Triple("a page of something in between", listOf(403 to org.json.JSONObject()), false),
            )) {
                cut.set(false)
                model.refreshTrash(pulled = true)
                eventually("$how: listed") { mine().loaded && mine().rows.size == 1 }
                says.addAll(answers)
                val emptying = model.emptyOwnTrash(TrashShown.of(StorageBreakdown(1, 1, 0, 0, 0, StorageBreakdown.UpTo.None, StorageBreakdown.UpTo.Said("4711"))))
                eventually("$how: over") { emptying.isCompleted }
                settle()
                assertEquals(how, stays to (if (stays) 1 else 0), mine().loaded to mine().rows.size)
            }
        } finally {
            server.beforeAnswer = null
            server.extraRoutes = null
        }
    }

    /*
     * Another screen still holds the vault as its person signs out. Fails if it goes on answering, or if the next session's is closed
     * with it.
     */
    @Test
    fun aSignOutClosesTheVaultWhoeverHoldsIt() {
        val app = RuntimeEnvironment.getApplication()
        val (held, first) = model.currentVault!! to Shared.session(app)!!
        model.signOut()
        eventually("signed out") { signOutEnded() && model.state.value.gate == Gate.SIGNED_OUT }
        assertThrows(com.hushos.app.data.vault.SessionEnded::class.java) { held.list(server.root) }
        assertEquals("nothing is said of it", null to false, model.state.value.let { it.error to it.signedOutNotice })
        Shared.writeDevice(app, com.hushos.core.deviceRemember(server.userId, server.accountKey, 1uL, 1uL, java.util.UUID.randomUUID().toString()))
        signedInAgain(first)
        model.resumed()
        eventually("the next session opens") { model.state.value.gate == Gate.SIGNED_IN && model.currentVault != null }
        assertEquals(true to false, held.closed to model.currentVault!!.closed)
        assertTrue(model.currentVault!!.list(server.root).rows.isNotEmpty())
    }

    private fun <T> own(field: String): T = DriveViewModel::class.java.getDeclaredField(field).apply { isAccessible = true }.get(model).let { @Suppress("UNCHECKED_CAST") (it as T) }

    /*
     * The session's vault is closed from elsewhere with each kind of work under way, begun, answered or halfway drawn. Fails if any
     * of it brings the app down, says that something went wrong, stays marked as under way (it would never be asked for again), or
     * if the app stays on a vault that answers nothing, though its session is still the one stored.
     */
    @Test
    fun whateverIsUnderWayAsTheVaultClosesEndsQuietly() {
        val pictured = server.file(trips, "Beach.txt", "sand".toByteArray(), thumbnail = "a picture".toByteArray())
        model.refresh(trips)
        eventually("listed") { model.state.value.folders[trips]?.size == 2 }
        val lost = java.util.Collections.synchronizedList(ArrayList<Throwable>())
        val before = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { _, error -> lost.add(error) }
        try {
            model.setKeptDownloaded(model.item(photo)!!, true)
            model.currentVault!!.keepDownloaded(model.item(photo)!!)
            val kept = com.hushos.app.data.drive.Offline.entries(RuntimeEnvironment.getApplication())
            assertEquals(listOf(photo), kept.map { it.id })
            server.newVersion(photo, "newer".toByteArray())
            val loose = DriveViewModel::class.java.getDeclaredMethod("refreshLoose", List::class.java).apply { isAccessible = true }
            val kinds = mapOf<String, () -> Unit>(
                "a picture" to { model.itemIn(server.workspace, pictured)?.let(model::thumbnail) }, "kept files" to { loose.invoke(model, kept) },
                "a folder" to { model.refresh(trips) }, "Recent" to { model.refreshRecents() }, "what others share" to { model.refreshShares() },
                "tags" to { model.refreshTags() }, "a new folder" to { model.createFolder("Later", trips) }, "a keep" to { model.setKeptDownloaded(model.item(pictured)!!, true) },
                "the figures" to { model.refreshAccount() }, "the front" to { model.onForeground() }, "the Trash" to { model.refreshTrash(pulled = true) },
            )
            for ((what, ask) in kinds) for (turns in 0..2) {
                ask()
                repeat(turns) { Thread.sleep(40); main() }
                Thread.sleep(60)
                val closed = model.currentVault!!
                closed.close()
                // What is on screen is drawn again before the model hears of it.
                assertEquals("$what, $turns: drawn as nothing", listOf(null, null, false), listOf(model.item(photo), model.itemIn(server.workspace, photo), model.holds(photo)))
                eventually("$what, $turns: the drive opens again") { model.state.value.gate == Gate.SIGNED_IN && model.currentVault.let { it != null && it !== closed } }
                model.loadRoot()
                model.refresh(trips)
                eventually("$what, $turns: and lists") { model.state.value.folders[trips].orEmpty().isNotEmpty() }
                assertEquals("$what, $turns", emptyList<Throwable>(), lost)
                assertEquals("$what, $turns", Triple(null, false, false), model.state.value.let { Triple(it.error?.title, it.unreachable, it.signedOutNotice) })
            }
            settle()
            assertEquals("still under way", emptySet<String>() to emptySet<String>(), own<Set<String>>("thumbnailTasks").toSet() to own<Collection<String>>("refreshingKept").toSet())
        } finally {
            Thread.setDefaultUncaughtExceptionHandler(before)
        }
    }

    /*
     * Another window of the app (a file picker's sign-in) hears that the session is over, and says so to the stored session alone.
     * Fails if this one stays on its drive, which answers nothing any more, or opens anything but the session stored since.
     */
    @Test
    fun aSessionAnotherWindowEndedEndsHereToo() {
        val app = RuntimeEnvironment.getApplication()
        val first = Shared.session(app)!!
        val other = DriveViewModel(app)
        try {
            eventually("both are open") { other.state.value.gate == Gate.SIGNED_IN && other.currentVault != null }
            Shared.clearSession(app)
            other.currentVault!!.close()
            eventually("signed out here") { model.state.value.gate == Gate.SIGNED_OUT && other.state.value.gate == Gate.SIGNED_OUT }
            assertEquals("and says why", true to null, model.state.value.signedOutNotice to model.currentVault)
            model.clearSignedOut()
            signedInAgain(first)
            model.resumed()
            eventually("the next one opens") { model.state.value.gate == Gate.SIGNED_IN && model.currentVault != null }
            val now = model.currentVault!!
            val next = signedInAgain(Shared.session(app)!!)
            now.close()
            eventually("the one stored since") { model.state.value.gate == Gate.SIGNED_IN && model.currentVault?.api?.session?.token == next.token }
            assertEquals("nobody was signed out", false, model.state.value.signedOutNotice)
        } finally {
            other.viewModelScope.cancel()
        }
    }

    /*
     * The account is deleted, and the screen that asked is gone before the answer. Fails if the deleted account's vaults, which others
     * hold too (Files, a job), stay open.
     */
    @Test
    fun aDeletionHeardByNobodyStillClosesTheVault() {
        val held = model.currentVault!!
        val real = com.hushos.app.data.account.TypedPassword.finishLogin
        val answered = java.util.concurrent.CountDownLatch(1)
        // Stands in for the core's own check, which needs a real server's reply.
        com.hushos.app.data.account.TypedPassword.finishLogin = { _, _, _ -> com.hushos.core.LoginFinish("finish", ByteArray(0), ByteArray(64), "") }
        server.extraRoutes = { _, parts, _, _ ->
            when (parts.takeLast(2)) {
                listOf("delete", "start") -> 200 to org.json.JSONObject().put("attemptToken", "one").put("loginResponse", "one")
                listOf("delete", "finish") -> (200 to org.json.JSONObject().put("success", true)).also { model.viewModelScope.cancel(); answered.countDown() }
                else -> null
            }
        }
        try {
            model.deleteAccount("a password here") {}
            assertTrue("deleted", answered.await(20, java.util.concurrent.TimeUnit.SECONDS))
            eventually("closed") { held.closed && Shared.session(RuntimeEnvironment.getApplication()) == null }
        } finally {
            com.hushos.app.data.account.TypedPassword.finishLogin = real
        }
    }

    /*
     * Somebody else signs in from a file picker while the server deletes this account. Fails if what they opened, or changed and
     * didn't send yet, goes with it, or if the deleted account's vault stays open.
     */
    @Test
    fun aDeletionLeavesWhatTheNextAccountHasHere() {
        val app = RuntimeEnvironment.getApplication()
        val held = model.currentVault!!
        val next = Shared.session(app)!!.copy(token = "next", userId = java.util.UUID.randomUUID().toString())
        val theirs = listOf("opened/one/Letter.pdf", "edits/two/Notes.txt").map { java.io.File(app.cacheDir, it) }
        val real = com.hushos.app.data.account.TypedPassword.finishLogin
        com.hushos.app.data.account.TypedPassword.finishLogin = { _, _, _ -> com.hushos.core.LoginFinish("finish", ByteArray(0), ByteArray(64), "") }
        server.extraRoutes = { _, parts, _, _ ->
            when (parts.takeLast(2)) {
                listOf("delete", "start") -> 200 to org.json.JSONObject().put("attemptToken", "one").put("loginResponse", "one")
                listOf("delete", "finish") -> {
                    server.renewed.add(next.token)
                    com.hushos.app.data.account.AccountStore.of(app).claim(next.userId)
                    Shared.writeSession(app, next)
                    for (file in theirs) { file.parentFile!!.mkdirs(); file.writeText("theirs") }
                    200 to org.json.JSONObject().put("success", true)
                }
                else -> null
            }
        }
        try {
            var ended = false
            model.deleteAccount("a password here") { ended = true }
            eventually("deleted") { ended }
            assertTrue(held.closed)
            assertEquals("next", Shared.session(app)?.token)
            assertEquals(listOf("theirs", "theirs"), theirs.map { it.takeIf(java.io.File::exists)?.readText() })
            // With nobody signed in, what a download wrote after the wipe goes.
            com.hushos.app.data.account.Auth.signOut(app, Shared.session(app)!!)
            val late = theirs[0].apply { parentFile!!.mkdirs(); writeText("late") }
            com.hushos.app.data.account.Auth.wipeLateCopies(app)
            assertFalse(late.exists())
        } finally {
            com.hushos.app.data.account.TypedPassword.finishLogin = real
        }
    }

    /*
     * Another window closes the session's vault while this one changes the password, and the change then fails. Fails if this one
     * stays signed in on a drive that answers nothing any more.
     */
    @Test
    fun aVaultClosedDuringAFailedChangeIsOpenedAgain() {
        val app = RuntimeEnvironment.getApplication()
        val closed = model.currentVault!!
        val asked = java.util.concurrent.CountDownLatch(1)
        val answer = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("security/start")) { asked.countDown(); answer.await(20, java.util.concurrent.TimeUnit.SECONDS); throw java.io.IOException("dropped") } }
        var failure: Throwable? = null
        try {
            model.changePassword("the old password", "a new password here") { failure = it }
            eventually("asked") { asked.count == 0L }
            Vault.fromShared(app)!!.close()
            settle()
            assertEquals("not said while the change is out", closed to Gate.SIGNED_IN, model.currentVault to model.state.value.gate)
        } finally { answer.countDown() }
        eventually("the change failed") { failure != null }
        eventually("open again") { model.state.value.gate == Gate.SIGNED_IN && model.currentVault?.closed == false }
    }

    private fun figuresAsked() = synchronized(server.requests) { server.requests.count { "/storage" in it } }

    /*
     * The first write on the workspace saved here has to read the server's first, which refuses the drive. Fails if the alert
     * says HushOS is catching up, or anything but that the folder wasn't made.
     */
    @Test
    fun aFirstWriteARefusedDriveStoppedSaysWhatWasNotDone() {
        refuseDrive()
        model.currentVault!!.workspaceConfirmed = false
        model.createFolder("Letters", server.root)
        eventually("the alert") { model.state.value.error != null }
        assertEquals("Couldn’t create the folder. Try again.", model.state.value.error?.body)
    }

    /*
     * The drive goes between a pull and the reads beside it: its tags and its figures hear the refusal first. Fails if Home gets
     * an alert that something was moved or deleted, if no screen knows the drive was refused, or if the figures aren't asked for
     * again once it is served.
     */
    @Test
    fun aRefusalTheTagsOrTheFiguresHearFirstIsTheDrives() {
        val figures = org.json.JSONObject("""{"trashBytes":"0","trashItems":0,"supersededBytes":"0","supersededVersions":0}""")
        for ((read, ask) in listOf("documents" to { model.refreshTags() }, "storage" to { model.refreshStorage() })) {
            fun served(refused: Boolean) {
                server.extraRoutes = { _, segments, _, _ ->
                    if (refused && read in segments) 404 to org.json.JSONObject().put("message", "This workspace does not exist.").put("code", "not-found")
                    else if ("workspaces" !in segments) null
                    else if ("documents" in segments) 200 to org.json.JSONObject().put("document", org.json.JSONObject.NULL)
                    else if ("storage" in segments) 200 to figures else null
                }
            }
            served(refused = true)
            ask()
            eventually("$read: heard") { model.state.value.let { it.unloaded || it.error != null } }
            assertEquals(read, true to null, model.state.value.let { it.unloaded to it.error })
            served(refused = false)
            model.loadAgain()
            eventually("$read: served again") { model.state.value.let { !it.unloaded && it.loading.isEmpty() } }
            settle()
            assertEquals("$read: nothing said afterwards", null, model.state.value.error)
            assertTrue("$read: the figures are read with the rest", model.state.value.storage != null)
        }
    }

    /*
     * The server hangs on the sign-out. Sign-in shows all the same, with nothing of the account on the phone by then; someone
     * signs in, and the server answers. Fails if sign-in shows while the session, a key or the account's files are still here,
     * or if the late answer ends the session stored since.
     */
    @Test
    fun signInShowsOnceThePhoneIsClearedAndALateLogoutTouchesNothing() {
        val app = RuntimeEnvironment.getApplication()
        val first = Shared.session(app)!!
        val held = java.util.concurrent.CountDownLatch(1)
        val asked = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path == "auth/logout") { asked.countDown(); held.await(20, java.util.concurrent.TimeUnit.SECONDS) } }
        try {
            model.signOut()
            var early: String? = null
            eventually("sign-in shows") {
                (model.state.value.gate == Gate.SIGNED_OUT).also { shown ->
                    if (shown) early = listOfNotNull(Shared.session(app)?.let { "session" }, Shared.device(app)?.let { "account key" },
                        com.hushos.app.data.account.AccountStore.of(app).owner()?.let { "files" }).joinToString()
                }
            }
            assertEquals("still here when sign-in showed", "", early)
            assertTrue("the server was told", asked.await(10, java.util.concurrent.TimeUnit.SECONDS))
            val next = first.copy(token = "next", userId = java.util.UUID.randomUUID().toString())
            com.hushos.app.data.account.AccountStore.of(app).claim(next.userId)
            Shared.writeSession(app, next)
            held.countDown()
            repeat(50) { main(); Thread.sleep(20) }
            assertEquals("the late answer ended the next session", "next", Shared.session(app)?.token)
            assertEquals(next.userId, com.hushos.app.data.account.AccountStore.of(app).owner())
        } finally {
            held.countDown()
            server.beforeAnswer = null
        }
    }

    /*
     * The stored session's account can't be written down as the one whose files are here: its drive stays shut, whatever the server
     * says, and opens on coming back to the app once it can. Fails if a claim that failed lets the drive open.
     */
    @Test
    fun aDriveThatCouldntBeClaimedStaysShut() {
        val app = RuntimeEnvironment.getApplication()
        model.viewModelScope.cancel()
        java.io.File(app.filesDir, "account-owner").delete()
        assertTrue(app.filesDir.setWritable(false))
        try {
            model = DriveViewModel(app)
            eventually("sign-in shows") { model.state.value.gate == Gate.SIGNED_OUT }
            settle()
            assertEquals(Gate.SIGNED_OUT to true, model.state.value.let { it.gate to it.folders.isEmpty() })
        } finally { assertTrue(app.filesDir.setWritable(true)) }
        model.resumed()
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        assertEquals(Shared.session(app)!!.userId, com.hushos.app.data.account.AccountStore.of(app).owner())
    }

    private fun rotated() = com.hushos.app.data.account.Auth.RotatedKeys("new words", org.json.JSONObject().put("wrappingSalt", "salt").put("recoveryVersion", 2), 2, true, null, "a password here")
    private fun signInsAsked() = synchronized(server.requests) { server.requests.filter { "auth/login" in it } }
    private fun settle() = repeat(30) { main(); Thread.sleep(20) }

    /* The same person signed in again on this phone from a file picker, whose session the server knows. */
    private fun signedInAgain(first: Shared.Session): Shared.Session {
        server.renewed.add("again")
        Shared.writeSession(RuntimeEnvironment.getApplication(), first.copy(token = "again"))
        return first.copy(token = "again")
    }

    /*
     * A rotation is with the server when the person signs out; its answer comes with new words and no session. Fails if the
     * words are lost (at once, or as a file picker's session opens behind them), or if saving them signs in to the account.
     */
    @Test
    fun aRotationsWordsOutliveASignOutAndLeadNoWayBack() {
        val app = RuntimeEnvironment.getApplication()
        val (asked, user) = Shared.session(app)!! to model.state.value.user!!
        model.signOut()
        eventually("signed out") { signOutEnded() && model.state.value.gate == Gate.SIGNED_OUT }
        model.rotated(rotated(), asked, stillOpen = false, user, model.foreground.stay)
        assertEquals("new words", model.heldWords?.kit?.phrase)
        assertEquals("the password is kept", null, model.heldWords?.password)
        model.heldWordsSaved()
        settle()
        assertEquals(null to Gate.SIGNED_OUT, model.heldWords to model.state.value.gate)
        assertEquals("signed in again", emptyList<String>(), signInsAsked())

        model.rotated(rotated(), asked, stillOpen = false, user, model.foreground.stay)
        signedInAgain(asked)
        model.resumed()
        eventually("the picker's session opens") { model.state.value.gate == Gate.SIGNED_IN }
        assertEquals("lost to the session behind them", "new words", model.heldWords?.kit?.phrase)
        model.heldWordsSaved()
        settle()
        assertEquals("the picker's session ended", "again" to Gate.SIGNED_IN, Shared.session(app)?.token to model.state.value.gate)
    }

    /*
     * The sign-ins the app makes by itself, after a password change and once a rotation's words are saved, while a file
     * picker's session has taken the place of the one they were asked under. That one stays, and opens. Fails if the app signs
     * in over it, or clears it.
     */
    @Test
    fun theAppsOwnSignInsLeaveASessionStoredSinceAlone() {
        val app = RuntimeEnvironment.getApplication()
        val first = Shared.session(app)!!
        val user = model.state.value.user!!
        fun stays(what: String, asked: Shared.Session, act: () -> Unit) {
            server.requests.clear()
            val before = model.currentVault
            act()
            eventually("$what: the session stored since opens") { model.state.value.gate == Gate.SIGNED_IN && model.currentVault != null && model.currentVault !== before }
            settle()
            assertNotEquals(what, asked.token, Shared.session(app)?.token)
            assertEquals("$what: the vault it takes over from is closed, its own is not", true to false, before!!.closed to model.currentVault!!.closed)
            assertEquals("$what: the app signed in over it", emptyList<String>(), signInsAsked())
        }
        model.rotated(rotated(), first, stillOpen = true, user, model.foreground.stay)
        assertEquals("a password here", model.heldWords?.password)
        val again = signedInAgain(first)
        stays("a rotation", first) { model.heldWordsSaved() }
        val from = model.currentVault
        Shared.writeSession(app, first)
        stays("a password change", again) { model.viewModelScope.launch { model.signInAfterChange(again, from, first.origin, "me@example.org", "a password here") {} } }
    }

    /* A password changed, the account still here: the app signs in again. Signed out meanwhile: it asks for nothing. Fails if either is the other. */
    @Test
    fun aPasswordChangeSignsInAgainOnlyWhileTheAccountIsHere() {
        val asked = Shared.session(RuntimeEnvironment.getApplication())!!
        val from = model.currentVault
        fun changed() { model.viewModelScope.launch { model.signInAfterChange(asked, from, asked.origin, "me@example.org", "a password here") {} } }
        val held = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path == "auth/login/start") held.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        try {
            changed()
            Thread.sleep(300)
            main()
            model.signOut()
            held.countDown()
            eventually("signed out") { signOutEnded() && model.state.value.gate == Gate.SIGNED_OUT }
            settle()
            assertEquals("asked while the account was here", listOf("POST /api/auth/login/start"), signInsAsked())
            assertTrue("said that a session ended", !model.state.value.signedOutNotice)
            changed()
            settle()
            assertEquals("asked again after the sign-out", 1, signInsAsked().size)
            assertEquals(Gate.SIGNED_OUT, model.state.value.gate)
        } finally {
            held.countDown()
            server.beforeAnswer = null
        }
    }

    /* The next account signed in from a file picker and queued an upload while this one's drive was on screen. Fails if signing out here stops it. */
    @Test
    fun aSignOutStopsNothingTheNextAccountQueued() {
        val app = RuntimeEnvironment.getApplication()
        val next = Shared.session(app)!!.copy(token = "next", userId = java.util.UUID.randomUUID().toString())
        com.hushos.app.data.account.AccountStore.of(app).claim(next.userId)
        Shared.writeSession(app, next)
        val work = androidx.work.WorkManager.getInstance(app)
        val his = androidx.work.OneTimeWorkRequestBuilder<com.hushos.app.data.UploadWorker>().setInitialDelay(1, java.util.concurrent.TimeUnit.HOURS)
            .addTag(com.hushos.app.data.TransferQueue.TAG).addTag(com.hushos.app.data.TransferQueue.accountTag(next)).build()
        work.enqueue(his).result.get()
        server.renewed.add("next")
        model.signOut()
        eventually("the next account's drive opens") { model.state.value.gate == Gate.SIGNED_IN }
        settle()
        assertEquals("next", Shared.session(app)?.token)
        assertEquals(androidx.work.WorkInfo.State.ENQUEUED, work.getWorkInfoById(his.id).get()?.state)
    }

    /*
     * Requests of the first account are out when it signs out and another sign-in takes its place; each is answered 401 then.
     * The new session stays, signed in: the refresh after a trash, a quiet read, a contact act and an account request alike.
     * And while the first account is still the one open, a sign-in stored by a file picker isn't cleared by that account's end.
     * Fails if a refusal ends whatever session is there when it lands.
     */
    @Test
    fun aRefusalOfAnEarlierAccountsRequestLeavesTheNextOneSignedIn() {
        val app = RuntimeEnvironment.getApplication()
        val first = Shared.session(app)!!
        fun signInAgain(): Shared.Session {
            val next = first.copy(token = "next-" + java.util.UUID.randomUUID())
            server.renewed.add(next.token)
            Shared.writeSession(app, next)
            DriveViewModel::class.java.getDeclaredMethod("signedIn", SessionUser::class.java).apply { isAccessible = true }.invoke(model, SessionUser(first.userId, "", "", 0uL))
            main()
            return next
        }
        fun refusedLate(what: String, ask: () -> Unit) {
            val asked = signInAgain()
            val vault = model.currentVault
            ask()
            val now = signInAgain()
            assertNotEquals(asked.token, now.token)
            assertNotSame(vault, model.currentVault)
            repeat(100) { main(); Thread.sleep(20) }
            assertEquals("$what ended the next session", now, Shared.session(app))
            assertEquals("$what ended the next session", Gate.SIGNED_IN, model.state.value.gate)
        }
        val late = { throw NotAuthenticated() }
        refusedLate("a quiet read") { begin("quietly", { _: Vault -> late() }) }
        refusedLate("a contact act") { begin("act", { _: Vault -> late() }) }
        refusedLate("an account request") { model.changeDevices({ late() }) {}; Thread.sleep(400) }
// As it happens: the refresh after a trash is out when the account signs out, and is refused for that.
        refusedLate("the refresh after a trash") {
            val token = Shared.session(app)!!.token
            server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) { server.beforeAnswer = null; Thread.sleep(1500); server.renewed.remove(token) } }
            begin("settle", setOf(trips), false)
        }

        // The app is still on the first account; a file picker's sign-in has stored the next.
        signInAgain()
        val picked = first.copy(token = "picked")
        server.renewed.add(picked.token)
        Shared.writeSession(app, picked)
        model.lostSession()
        eventually("the picker's session is opened") { model.currentVault?.api?.session?.token == "picked" }
        assertEquals(picked, Shared.session(app))
    }

    /*
     * Turning two-step on removes the other devices unless the box is unticked. A list the server didn't give is no list of
     * none: the box stays, without a number. Fails if an unreadable answer reads as "no other devices", which hid it.
     */
    @Test
    fun devicesThatCouldNotBeReadStillOfferToBeKept() {
        server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "devices")) 200 to org.json.JSONObject() else null }
        val others = kotlinx.coroutines.runBlocking { model.otherDevices() }
        assertEquals(null, others)
        assertTrue(com.hushos.app.data.account.OthersOffer(others).shown)
        server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "devices")) 200 to org.json.JSONObject().put("devices", org.json.JSONArray()) else null }
        assertEquals(0, kotlinx.coroutines.runBlocking { model.otherDevices() })
        server.extraRoutes = null
    }

    /*
     * The device list waits for this phone's registration, and another session is stored meanwhile. Fails if the list is
     * asked for before that is over, or if an account's devices are shown or counted once another session took its place.
     */
    @Test
    fun aDeviceListIsOneSessionsFromTheWaitToTheAnswer() {
        val app = RuntimeEnvironment.getApplication()
        val first = Shared.session(app)!!
        val asked = java.util.Collections.synchronizedList(ArrayList<String>())
        server.extraRoutes = { _, segments, _, _ ->
            if (segments != listOf("auth", "devices")) null else { asked.add("devices"); 200 to org.json.JSONObject().put("devices", org.json.JSONArray()) }
        }
        val let = java.util.concurrent.CountDownLatch(1)
        val registering = com.hushos.app.data.account.DeviceRegistrations.begin(first) { let.await() }
        var shown = 0
        val counted = model.viewModelScope.async { model.otherDevices() }
        val listed = model.loadDevices { devices, _ -> if (devices != null) shown++ }
        settle()
        assertEquals(emptyList<String>(), asked.toList())
        val next = first.copy(token = "next")
        server.renewed.add(next.token)
        Shared.writeSession(app, next)
        let.countDown()
        registering.get(10, java.util.concurrent.TimeUnit.SECONDS)
        eventually("both over") { counted.isCompleted && listed.isCompleted }
        assertEquals(null to 0, counted.getCompleted() to shown)
        server.extraRoutes = null
    }

    /*
     * The backup codes are shown once. Fails if the page takes the share sheet opening for the codes being saved: its last
     * button says Done then, to someone who closed the sheet and has them nowhere.
     */
    @Test
    fun codesAreSavedOnceAnAppTookThem() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        activity.setContent { com.hushos.app.ui.HushOSTheme { com.hushos.app.ui.account.CodesScreen(model, com.hushos.app.data.account.TwoStepFlow(), listOf("abcd-efgh"), "me@example.org") {} } }
        fun nodes(): List<androidx.compose.ui.semantics.SemanticsNode> {
            var root: androidx.compose.ui.node.RootForTest? = null
            fun look(view: android.view.View) {
                if (view is androidx.compose.ui.node.RootForTest) root = view
                if (view is android.view.ViewGroup) repeat(view.childCount) { look(view.getChildAt(it)) }
            }
            look(activity.window.decorView)
            fun all(node: androidx.compose.ui.semantics.SemanticsNode): List<androidx.compose.ui.semantics.SemanticsNode> = listOf(node) + node.children.flatMap(::all)
            return root?.semanticsOwner?.rootSemanticsNode?.let(::all).orEmpty()
        }
        fun named(text: String) = nodes().firstOrNull { node -> node.config.getOrElseNullable(androidx.compose.ui.semantics.SemanticsProperties.Text) { null }?.any { it.text == text } == true }
        eventually("the codes are shown") { named("Save the codes") != null }
        named("Save the codes")!!.config[androidx.compose.ui.semantics.SemanticsActions.OnClick].action!!.invoke()
        settle()
        assertEquals(android.content.Intent.ACTION_CHOOSER, shadowOf(activity).nextStartedActivity?.action)
        assertTrue("the sheet only opened", named("Done") == null && named("I wrote them down") != null)
        val taken = android.content.Intent().putExtra(android.content.Intent.EXTRA_CHOSEN_COMPONENT, android.content.ComponentName("com.example.passwords", "com.example.passwords.Save"))
        com.hushos.app.ui.account.KitPicked.sender(activity).sendIntent(activity, 0, taken, null, null)
        eventually("an app took them") { named("Done") != null }
    }

    /*
     * Uploads that didn't fit go again as soon as the Trash is empty, while the plan, the devices and the invite are still
     * being read. Fails if room made waits for any of them: a server slow to answer about the invite held the uploads back.
     */
    @Test
    fun roomMadeWaitsForNoFigures() {
        val answers = java.util.concurrent.CountDownLatch(1)
        val asked = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        server.beforeAnswer = { _, path -> if (path.startsWith("billing") || path == "auth/devices") { asked.add(path); answers.await(60, java.util.concurrent.TimeUnit.SECONDS) } }
        val room = model.emptyOwnTrash(TrashShown.EVERYTHING)
        eventually("the invite is being read") { asked.any { it.endsWith("/referrals") } }
        eventually("there is room") { room.isCompleted }
        answers.countDown()
    }

    /* Something of another account's in a field of `type`: never the field's default. */
    private fun anothers(type: Class<*>): Any = when {
        type == Boolean::class.java || type == java.lang.Boolean::class.java -> true
        type == Int::class.java || type == Integer::class.java -> 7777
        type == Long::class.java || type == java.lang.Long::class.java -> 7777L
        type == String::class.java -> "another account's"
        type == Map::class.java -> mapOf("another account's" to Any())
        type == List::class.java -> listOf(Any())
        type == Set::class.java -> setOf("another account's")
        type == com.hushos.app.data.trust.TrustState::class.java -> com.hushos.app.data.trust.TrustState.Failed
        type == com.hushos.app.data.account.InviteAnswer::class.java -> com.hushos.app.data.account.InviteAnswer.None
        type.isInterface || java.lang.reflect.Modifier.isAbstract(type.modifiers) -> throw AssertionError("Say here what another account's $type is")
        // Never read, only looked for: made without its constructor.
        else -> Class.forName("sun.misc.Unsafe").let { unsafe ->
            unsafe.getMethod("allocateInstance", Class::class.java).invoke(unsafe.getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null), type)
        }
    }

    /* A changed account starts from nothing: no field of the state carries over, a new one neither, and its own drive opens. */
    @Test
    fun aChangedAccountStartsFromNothing() {
        val fields = DriveState::class.java.declaredFields.filterNot { java.lang.reflect.Modifier.isStatic(it.modifiers) }.onEach { it.isAccessible = true }
        // The server's address is the phone's; who is signed in is what changes.
        val kept = setOf("origin", "gate", "user")
        val theirs = DriveState(gate = Gate.SIGNED_IN, user = SessionUser("somebody-else", "Grace", "grace@example.org", 1uL), origin = server.origin)
        val filled = fields.filter { it.name !in kept }.associateWith { anothers(it.type) }
        filled.forEach { (field, value) -> field.set(theirs, value) }
        @Suppress("UNCHECKED_CAST")
        (DriveViewModel::class.java.getDeclaredField("_state").apply { isAccessible = true }.get(model) as kotlinx.coroutines.flow.MutableStateFlow<DriveState>).value = theirs
        DriveViewModel::class.java.getDeclaredMethod("signedIn", SessionUser::class.java).apply { isAccessible = true }.invoke(model, SessionUser(server.userId, "", "", 0uL))
        val now = model.state.value
        assertEquals(server.userId, now.user?.id)
        fun carried(state: DriveState) = filled.filter { (field, value) -> field.get(state) == value }.map { it.key.name }
        assertEquals(emptyList<String>(), carried(theirs.before(SessionUser(server.userId, "", "", 0uL))))
        // Their own list of kept files is read by now, and that it was says the same as the other's did.
        assertEquals(emptyList<String>(), carried(now) - "offlineRead")
        model.loadRoot()
        eventually("their own drive opens") { model.state.value.rootId == server.root }
    }

    /*
     * The recovery words are being picked back out of the kit when a file picker's sign-in replaces the session. They are
     * recorded as saved for the account they were read from; the other's words, which nobody saved, never are, and the end
     * of the words' own session ends nothing of the other's. Fails if the record goes out under whichever session is stored.
     */
    @Test
    fun wordsAreRecordedAsSavedForTheAccountTheyAreOf() {
        val app = RuntimeEnvironment.getApplication()
        val made = com.hushos.core.recoveryCreate(server.userId, server.accountKey, 4uL, 1uL)
        val saved = java.util.Collections.synchronizedList(mutableListOf<Long>())
        server.extraRoutes = { method, segments, _, body ->
            when (method to segments) {
                "GET" to listOf("auth", "recovery-key") -> 200 to org.json.JSONObject().put("recovery", com.hushos.app.data.account.Auth.json(made.envelope)).put("confirmed", false)
                "POST" to listOf("auth", "recovery-key", "confirm") -> { saved.add(body.getLong("recoveryVersion")); 200 to org.json.JSONObject().put("success", true) }
                else -> null
            }
        }
        // A session the server can end, unlike the one the test began with.
        val first = Shared.session(app)!!.copy(token = "words-" + java.util.UUID.randomUUID())
        server.renewed.add(first.token)
        Shared.writeSession(app, first)
        DriveViewModel::class.java.getDeclaredMethod("signedIn", SessionUser::class.java).apply { isAccessible = true }.invoke(model, SessionUser(first.userId, "", "", 0uL))
        main()
        val vault = model.currentVault!!
        assertEquals(first, vault.api.session)
        val check = com.hushos.app.data.account.PhraseCheck(model.viewModelScope, com.hushos.app.data.account.Foreground().apply { entered() },
            system = { com.hushos.app.data.account.ScreenLockAnswer.PASSED }, password = {},
            read = { pass -> DriveViewModel.RecoveryKit(kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { vault.recoveryPhrase(pass) }) })
        check.present()
        eventually("the words are shown") { check.state.value is com.hushos.app.data.account.PhraseCheck.State.Shown }
        val kit = (check.state.value as com.hushos.app.data.account.PhraseCheck.State.Shown).words
        assertEquals(made.phrase, kit.phrase)
        fun record(): Boolean? {
            val asked = model.viewModelScope.async { model.confirmRecovery(kit) }
            eventually("the record was answered") { asked.isCompleted }
            return asked.getCompleted()
        }

        // The server knows no such session: a record sent under it is refused.
        val picked = first.copy(token = "picked-" + java.util.UUID.randomUUID())
        Shared.writeSession(app, picked)
        assertEquals(true, record())
        assertEquals(listOf(4L), saved.toList())
        assertEquals(picked, Shared.session(app))

        server.renewed.add(picked.token)
        server.renewed.remove(first.token)
        assertEquals("said as an ended session", null, record())
        repeat(20) { main(); Thread.sleep(20) }
        assertEquals("the words' session took the next one with it", picked, Shared.session(app))
        assertEquals(1, saved.size)
    }

    /*
     * Words checked with no session are recorded at the sign-in after them. A file picker stores someone else's session just
     * as that sign-in lands, and the drive opens on it. Fails if the check goes by who signed in rather than by the session
     * it is recorded under: the other account's words, which nobody saved, would count as saved.
     */
    @Test
    fun wordsCheckedWithNoSessionAreRecordedOnlyUnderTheirOwnAccounts() {
        val app = RuntimeEnvironment.getApplication()
        val saved = java.util.Collections.synchronizedList(mutableListOf<Long>())
        server.extraRoutes = { method, segments, _, body ->
            if (method == "POST" && segments == listOf("auth", "recovery-key", "confirm")) { saved.add(body.getLong("recoveryVersion")); 200 to org.json.JSONObject().put("success", true) } else null
        }
        val mine = Shared.session(app)!!
        fun signInAfterWords(version: Long, stored: Shared.Session) {
            DriveViewModel::class.java.getDeclaredField("ownChange").apply { isAccessible = true }
                .set(model, com.hushos.app.data.account.OwnChange().begin().hold().wordsChecked(com.hushos.app.data.account.CheckedWords(mine.userId, mine.origin, version)))
            Shared.writeSession(app, stored)
            DriveViewModel::class.java.getDeclaredMethod("signedIn", SessionUser::class.java).apply { isAccessible = true }.invoke(model, SessionUser(mine.userId, "", "", 0uL))
            repeat(20) { main(); Thread.sleep(20) }
        }
        signInAfterWords(4, mine.copy(userId = java.util.UUID.randomUUID().toString()))
        signInAfterWords(5, mine)
        eventually("recorded") { 5L in saved }
        assertEquals("recorded for whoever the picker signed in", listOf(5L), saved.toList())
    }

    /*
     * Move is open for a search hit when another device renames it, so the search finds it no more: the picker keeps the file
     * it was opened for, under its new name. When it goes to the Trash there is nothing left to move, and the picker closes.
     * Fails if the picker follows the list behind it, which crashes it on an empty one.
     */
    @Test
    fun thePickerKeepsTheRowsItWasOpenedForUntilTheyAreGone() {
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        val hit = model.state.value.folders.getValue(trips).single()
        var asked by mutableStateOf<List<Opened>?>(listOf(hit))
        var drawn = emptyList<String>()
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        activity.setContent {
            val state by androidx.compose.runtime.produceState(model.state.value) { model.state.collect { value = it } }
            // As MovePicker is put together (its sheet needs the app's resources, which these tests run without).
            state.folders.size
            asked?.let { rows ->
                WhileLeft(standing(rows, model::isGone) { model.itemIn(it.node.workspaceId, it.id) }, { asked = null }) { items -> drawn = items.map { it.name } }
            }
        }
        eventually("it is drawn") { drawn == listOf("Trip.txt") }
        server.renameAs(photo, "Beach.txt")
        model.refresh(trips)
        eventually("the rename arrived") { model.state.value.folders[trips]?.single()?.name == "Beach.txt" }
        eventually("the picker has the new name") { drawn == listOf("Beach.txt") }
        server.trash(photo)
        model.refresh(trips)
        eventually("the picker closed") { asked == null }
        assertTrue(model.isGone(hit))
    }

    /*
     * The next start, with the feed's answer held: Home's Recent (refreshRecents, whose own launch the main dispatcher queues
     * loadRoot's behind) and Files' top folder draw from the device while the pull waits. Fails if either waits for the feed
     * or the whole tree.
     */
    @Test
    fun theNextStartDrawsRecentAndTheTopFolderBeforeTheFeedAnswers() {
        val held = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) held.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        val next = DriveViewModel(RuntimeEnvironment.getApplication())
        try {
            fun until(what: String, check: () -> Boolean) {
                val until = System.currentTimeMillis() + 15_000
                while (!check()) {
                    main()
                    if (System.currentTimeMillis() > until) throw AssertionError(what)
                    Thread.sleep(20)
                }
            }
            until("signed in") { next.state.value.gate == Gate.SIGNED_IN }
            next.refreshRecents()
            next.refresh(server.root)
            until("Recent drawn from the device") { next.state.value.recents.map { it.name }.contains("Trips") }
            until("the top folder drawn from the device") { next.state.value.folders[server.root]?.map { it.name } == listOf("Trips") }
            assertTrue("the feed is still held", held.count == 1L)
        } finally {
            held.countDown()
            server.beforeAnswer = null
            next.viewModelScope.cancel()
        }
    }

    /*
     * Signed out, the model keeps nothing that reaches the session's vault, which holds the account's keys and its opened
     * tree. Fails if anything the model holds (the drive's load among them, or what it noted of the shares it listed with a
     * file of one open) still reaches it once the session ended.
     */
    @Test
    fun aSignedOutModelHoldsNoVault() {
        val shared = server.file(server.graceRoot, "Theirs.pdf", "theirs".toByteArray(), mime = "application/pdf")
        server.shareWithMe(shared)
        server.pinGrace()
        val listed = model.refreshShares()
        eventually("the shares are listed") { listed.isCompleted }
        assertTrue(model.showViewer(model.currentVault!!.item(server.graceWorkspace, shared)!!, emptyList()))
        val again = model.refreshShares()
        eventually("listed again") { again.isCompleted }
        // And with the question about how long versions are kept open, which holds the session it was asked in.
        KeepsVersions("1 year")
        model.refreshVersionTime(server.workspace)
        pick(VersionKeep.MONTH)
        eventually("asked") { model.state.value.versionPick?.asks != null }
        val ended = java.lang.ref.WeakReference(model.currentVault!!)
        model.signOut()
        eventually("signed out") { model.state.value.gate == Gate.SIGNED_OUT && signOutEnded() }
        val until = System.currentTimeMillis() + 10_000
        while (ended.get() != null && System.currentTimeMillis() < until) {
            System.gc()
            main()
            Thread.sleep(50)
        }
        assertEquals("the ended session's vault is still reachable", null, ended.get())
    }

    /*
     * An earlier refresh found a folder gone (the server's 404), then the network drops and a shared folder on screen is
     * refreshed: its listing fails for the network alone, and its rows stay. Fails if a folder's rows are removed on an
     * earlier request's 404 rather than its own listing's answer.
     */
    @Test
    fun anOfflineRefreshKeepsRowsAfterAnEarlierNotFound() {
        val s = server.folder(server.graceRoot, "S")
        server.file(s, "t.txt", "theirs".toByteArray())
        server.shareWithMe(s)
        server.pinGrace()
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        model.refresh(s)
        eventually("the share is listed") { model.state.value.folders[s]?.map { it.name } == listOf("t.txt") }
        // An earlier request's answer: Trips is gone.
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders[trips]?.size == 1 }
        server.bury(trips)
        model.refresh(trips)
        eventually("Trips went") { model.state.value.folders[trips] == null && trips !in model.state.value.loading }
        server.dropReply = { _, _ -> true }
        try {
            model.refresh(s)
            eventually("the refresh ended") { s !in model.state.value.loading && model.state.value.unreachable }
        } finally {
            server.dropReply = null
        }
        assertEquals("rows kept through a lost network", listOf("t.txt"), model.state.value.folders[s]?.map { it.name })
    }

    /* Grace's folder S, opened as the screens open it, and gone once it asks to be closed, as theirs are; `closed` says how often it did. */
    private class OnScreen(var closed: Int = 0)
    private fun opened(folder: String): OnScreen {
        model.refresh(folder)
        eventually("the folder is listed") { model.state.value.folders[folder]?.isNotEmpty() == true }
        val row = model.itemIn(server.graceWorkspace, folder)!!
        val screen = OnScreen()
        val stack = FolderStack(model::openedThrough).apply { open(row) }
        Robolectric.buildActivity(ComponentActivity::class.java).setup().get().setContent {
            val state by androidx.compose.runtime.produceState(model.state.value) { model.state.collect { value = it } }
            var open by remember { mutableStateOf(true) }
            if (open) ClosesWithShare(model, state, stack) { screen.closed++; open = false }
        }
        eventually("it is on screen") { model.foldersOnScreen === stack }
        return screen
    }

    /* The look at what is shared, as the app makes it every half a minute, waited for until the server was asked and answered. */
    private fun look() {
        val before = synchronized(server.requests) { server.requests.count { it.endsWith("drive/shares/received") } }
        repeat(3) {
            val round = model.viewModelScope.launch { model.liveSync() }
            eventually("a round is over") { round.isCompleted }
        }
        eventually("the shares were asked for") { synchronized(server.requests) { server.requests.count { it.endsWith("drive/shares/received") } } > before }
        repeat(20) { main(); Thread.sleep(10) }
    }

    /*
     * The connection drops, the server fails, or a folder above is let go for a moment while its owner's keys change: none of
     * it says the share ended, and the folder stays. Fails if it closes on anything but the server's list without its share.
     */
    @Test
    fun aSharedFolderStaysUntilTheServerSaysItsShareEnded() {
        val s = server.folder(server.graceRoot, "S")
        val inner = server.folder(s, "Inner")
        server.file(inner, "t.txt", "theirs".toByteArray())
        server.shareWithMe(s)
        server.pinGrace()
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        model.refresh(s)
        eventually("the share is listed") { model.state.value.folders[s]?.size == 1 }
        val screen = opened(inner)
        fun shares(answer: Pair<Int, org.json.JSONObject>?) {
            server.extraRoutes = { method, segments, _, _ -> answer.takeIf { method == "GET" && segments == listOf("drive", "shares", "received") } }
        }

        server.dropReply = { _, path -> path.endsWith("drive/shares/received") }
        look()
        assertEquals("a lost connection", 0, screen.closed)
        server.dropReply = null
        for (status in listOf(500, 503, 404)) {
            shares(status to org.json.JSONObject().put("message", "No"))
            look()
            assertEquals("a $status", 0, screen.closed)
        }
        shares(null)
        model.currentVault!!.forget(server.graceWorkspace, inner)
        look()
        assertEquals("a folder not held here", 0, screen.closed)

        shares(200 to org.json.JSONObject().put("people", org.json.JSONArray()).put("shares", org.json.JSONArray()))
        look()
        eventually("the folder closed") { screen.closed == 1 }
    }

    /*
     * Grace shares a folder by itself and the folder it is in, which was never opened here, and ends only the first share: the
     * folder stays, as the second still lets this person in. Its file open in the viewer stays too. Both close once the server
     * says no, though something else of Grace's is still shared; a server that can't answer closes nothing. Fails if the end of
     * one share is taken for the end of access, or if a folder really ended stays open.
     */
    @Test
    fun whatIsSharedTwiceStaysUntilTheServerSaysNo() {
        val outer = server.folder(server.graceRoot, "Outer")
        val between = server.folder(outer, "Between")
        val s = server.folder(between, "S")
        val file = server.file(s, "t.txt", "theirs".toByteArray())
        val other = server.folder(server.graceRoot, "Other")
        server.shareWithMe(s)
        server.pinGrace()
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        val screen = opened(s)
        val row = model.state.value.folders.getValue(s).single()
        model.showViewer(row, listOf(row))
        eventually("the file is open") { model.state.value.viewing != null }

        server.shareWithMe(outer)
        server.shareWithMe(other)
        server.stopSharingWithMe(s)
        look()
        assertEquals("shared further up", 0, screen.closed)
        assertTrue("its file too", model.state.value.viewing != null)

        server.stopSharingWithMe(outer)
        var answer = 503
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "GET" && segments.size == 4 && segments[2] in listOf(s, file))
                answer to org.json.JSONObject().put("code", if (answer == 404) "not-found" else "unavailable").put("message", "No")
            else null
        }
        look()
        assertEquals("the server can't say", 0, screen.closed)
        assertTrue(model.state.value.viewing != null)
        assertEquals(null, model.state.value.notice?.text)

        answer = 404
        look()
        eventually("the file closed") { model.state.value.viewing == null }
        assertEquals("“t.txt” is no longer shared with you.", model.state.value.notice?.text)
        eventually("the folder closed") { screen.closed == 1 }
    }

    /*
     * A folder on screen is deleted for good on another device: once the feed says so, its rows go rather than staying drawn
     * with an alert. Fails if what was drawn of a folder the server says is gone is kept.
     */
    @Test
    fun aFolderTheFeedDeletedLosesItsRows() {
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        server.bury(trips)
        model.refresh(trips)
        eventually("its rows went") { model.state.value.folders[trips] == null }
    }

    /*
     * The same, with the connection gone as soon as the feed has said so: nobody answers for the folder any more, and its
     * rows go all the same, the folder inside it that is open too, whether a sync or a refresh finds out. Fails if a deleted
     * folder stays on screen, its files offered, until the phone is online again, or if the screen then asks for it without end.
     */
    @Test
    fun aFolderTheFeedDeletedLosesItsRowsOffline() {
        val inner = server.folder(trips, "Inner")
        server.file(inner, "deep.txt", "deep".toByteArray())
        val listed = listOf(model.refresh(trips), model.refresh(inner))
        eventually("both are listed, and their own syncs done") { listed.all { it.isCompleted } }
        assertEquals(2 to 1, model.state.value.folders[trips]?.size to model.state.value.folders[inner]?.size)
        server.bury(trips)
        server.dropReply = { _, path -> path.contains("children") }
        try {
            val synced = model.viewModelScope.launch { model.liveSync() }
            eventually("the feed is read") { synced.isCompleted }
            assertEquals("its rows went", null, model.state.value.folders[trips])
            model.refresh(inner)
            eventually("and the rows of the one in it") { inner !in model.state.value.loading && model.state.value.folders[inner] == null }
            assertTrue("said once, not asked for again and again", inner in model.state.value.failedFolders)
        } finally {
            server.dropReply = null
        }
    }

    /*
     * A write's preflight pulled the feed and learned a file in Trips was renamed; the change is owed to the screens. The
     * redraw that follows must ask the server for Trips (its row was dropped to be read again, as a key change does), and the
     * network is gone: Trips stays as drawn, and the change stays owed, so the next sync that reaches the server redraws it.
     * Fails if a change is taken off what is owed although its redraw failed, which leaves the old name on screen for good.
     */
    @Test
    fun aChangeWhoseRedrawFailedStaysOwed() {
        val listed = model.refresh(trips)
        eventually("Trips is listed, and its refresh's own sync done") { listed.isCompleted && model.state.value.folders[trips]?.size == 1 }
        val vault = model.currentVault!!
        server.renameAs(photo, "Renamed.txt")
        assertTrue("the preflight's pull names the file", photo in vault.sync().orEmpty())
        vault.owedTouched[photo] = vault.owedStamps.incrementAndGet()
        vault.forget(server.workspace, trips)
        server.dropReply = { _, path -> path.contains("children") }
        try {
            val first = model.viewModelScope.launch { model.liveSync() }
            eventually("the sync whose redraw fails") { first.isCompleted }
        } finally {
            server.dropReply = null
        }
        assertEquals("Trips is drawn as it was", listOf("Trip.txt"), model.state.value.folders[trips]?.map { it.name })
        val second = model.viewModelScope.launch { model.liveSync() }
        eventually("the next sync") { second.isCompleted }
        assertEquals("redrawn once the server answered", listOf("Renamed.txt"), model.state.value.folders[trips]?.map { it.name })
    }

    /*
     * The next start opens the stored session, and another request's 401 signs it out before the session check answers
     * that this phone was removed from the account (the check signing-out asks again fails). The removal still wipes what
     * the phone kept: its keys go. Fails if a removal the server confirmed is dropped because the session already went.
     */
    @Test
    fun aRemovalConfirmedAfterA401SignedOutStillWipes() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val release = java.util.concurrent.CountDownLatch(1)
        val first = ThreadLocal<Boolean>()
        val asks = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { _, path ->
            val held = path == "auth/session" && asks.incrementAndGet() == 1
            first.set(held)
            if (held) release.await(15, java.util.concurrent.TimeUnit.SECONDS)
        }
        server.extraRoutes = { _, segments, _, _ ->
            if (segments == listOf("auth", "session")) {
                if (first.get() == true) 200 to org.json.JSONObject().put("removed", true) else 500 to org.json.JSONObject().put("message", "Down")
            } else 401 to org.json.JSONObject().put("message", "Sign in")
        }
        val next = DriveViewModel(app)
        try {
            fun until(what: String, check: () -> Boolean) {
                val until = System.currentTimeMillis() + 15_000
                while (!check()) {
                    main()
                    if (System.currentTimeMillis() > until) throw AssertionError(what)
                    Thread.sleep(20)
                }
            }
            until("opened from the stored session") { next.state.value.gate == Gate.SIGNED_IN }
            next.loadRoot()
            until("a 401 signed it out") { next.state.value.gate == Gate.SIGNED_OUT && asks.get() >= 2 }
            assertTrue("the device's keys are still here", Shared.device(app) != null)
            release.countDown()
            until("the confirmed removal wiped the device's keys") { Shared.device(app) == null }
        } finally {
            release.countDown()
            server.beforeAnswer = null
            server.extraRoutes = null
            next.viewModelScope.cancel()
        }
    }

    /*
     * The app and a file picker each open the same stored session, which has ended. The first answer clears it; the second
     * model, whose session the phone no longer holds, still signs out rather than waiting on a session forever. Fails if
     * one model's verdict leaves the other signed in with its session pending.
     */
    @Test
    fun twoModelsOnOneEndedSessionBothSignOut() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val gates = listOf(java.util.concurrent.CountDownLatch(1), java.util.concurrent.CountDownLatch(1))
        val asks = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { _, path ->
            if (path == "auth/session") gates.getOrNull(asks.getAndIncrement())?.await(15, java.util.concurrent.TimeUnit.SECONDS)
        }
        server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "session")) 200 to org.json.JSONObject() else null }
        val models = listOf(DriveViewModel(app), DriveViewModel(app))
        try {
            fun until(what: String, check: () -> Boolean) {
                val until = System.currentTimeMillis() + 15_000
                while (!check()) {
                    main()
                    if (System.currentTimeMillis() > until) throw AssertionError("$what: ${models.map { it.state.value.gate to it.state.value.sessionPending }}")
                    Thread.sleep(20)
                }
            }
            until("both opened from the stored session") { models.all { it.state.value.gate == Gate.SIGNED_IN && it.state.value.sessionPending } && asks.get() >= 2 }
            gates[0].countDown()
            until("the first answer cleared the session") { Shared.session(app) == null && models.any { it.state.value.gate == Gate.SIGNED_OUT } }
            gates[1].countDown()
            until("the other model signed out too") { models.all { it.state.value.gate == Gate.SIGNED_OUT && !it.state.value.sessionPending } }
        } finally {
            gates.forEach { it.countDown() }
            server.beforeAnswer = null
            server.extraRoutes = null
            models.forEach { it.viewModelScope.cancel() }
        }
    }

    /*
     * Another model (a file picker's) ends the stored session just after this start read it: the drive doesn't open under
     * a session that is gone, or under whatever the phone holds by then, and the start ends signed out rather than waiting
     * on a session nobody holds. Fails if the provisional sign-in reads the session again for its vault.
     */
    @Test
    fun aSessionEndedBetweenTheReadAndTheOpenIsNotOpened() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        StartHooks.afterSessionRead = { StartHooks.afterSessionRead = null; Shared.clearSession(app) }
        val next = DriveViewModel(app)
        try {
            val until = System.currentTimeMillis() + 15_000
            while (!(next.state.value.gate == Gate.SIGNED_OUT && !next.state.value.sessionPending)) {
                main()
                if (System.currentTimeMillis() > until) throw AssertionError("${next.state.value.gate} pending=${next.state.value.sessionPending}")
                Thread.sleep(20)
            }
            assertEquals(null, next.currentVault)
        } finally {
            StartHooks.afterSessionRead = null
            next.viewModelScope.cancel()
        }
    }

    /*
     * Another model wipes the account just after this start read the stored session (the session itself stays stored, as
     * when a picker's sign-in claimed the phone for it). That snapshot opens no vault, so the start reads the session again
     * and opens the drive under it, never showing the drive signed in without a vault. Fails if a refused snapshot is
     * published as signed in, which leaves the drive unable to load and its session pending for good.
     */
    @Test
    fun aSnapshotTheAccountWasWipedAfterIsReadAgain() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        StartHooks.afterSessionRead = { StartHooks.afterSessionRead = null; com.hushos.app.data.transfers.Reservations.wipe(app.filesDir) }
        val next = DriveViewModel(app)
        try {
            val until = System.currentTimeMillis() + 15_000
            while (true) {
                main()
                val now = next.state.value
                assertTrue("signed in without a vault", !(now.gate == Gate.SIGNED_IN && next.currentVault == null))
                if (now.gate == Gate.SIGNED_IN && !now.sessionPending) break
                if (System.currentTimeMillis() > until) throw AssertionError("${now.gate} pending=${now.sessionPending} vault=${next.currentVault}")
                Thread.sleep(20)
            }
            assertTrue("the drive opened under the session read again", next.currentVault != null)
        } finally {
            StartHooks.afterSessionRead = null
            next.viewModelScope.cancel()
        }
    }

    private fun until(model: DriveViewModel, what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 15_000
        while (!check()) {
            main()
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} pending=${model.state.value.sessionPending}")
            Thread.sleep(20)
        }
    }

    /*
     * Another device moved a file out of Trips before this start. The next start draws Trips from the device, the file
     * still in it, and the person picks a file of the same name and chooses Replace. The feed then says it moved: nothing
     * is queued to replace it (by id, the new version would land wherever it went), and the person is told. Fails if a
     * Replace chosen from the device's rows is queued without checking them against the feed.
     */
    @Test
    fun aReplaceChosenFromDeviceRowsIsCheckedAgainstTheFeed() {
        val elsewhere = server.folder(server.root, "Elsewhere")
        server.moveAs(photo, elsewhere)
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val held = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) held.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        val next = DriveViewModel(app)
        try {
            until(next, "signed in") { next.state.value.gate == Gate.SIGNED_IN }
            next.loadRoot()
            next.refresh(trips)
            until(next, "Trips drawn from the device") { next.state.value.folders[trips]?.any { it.id == photo } == true }
            val row = next.state.value.folders.getValue(trips).single { it.id == photo }
            val picked = android.net.Uri.parse("content://picked/Trip.txt")
            shadowOf(app.contentResolver).registerInputStream(picked, java.io.ByteArrayInputStream("new".toByteArray()))
            val upload = next.upload(listOf(DriveViewModel.Outgoing(picked, "Trip.txt", row)), trips)
            held.countDown()
            until(next, "the upload decided") { upload.isCompleted }
            val queued = androidx.work.WorkManager.getInstance(app).getWorkInfosByTag(com.hushos.app.data.TransferQueue.TAG).get()
            assertEquals("nothing queued to replace a file that moved", emptyList<androidx.work.WorkInfo>(), queued)
        } finally {
            held.countDown()
            server.beforeAnswer = null
            next.viewModelScope.cancel()
        }
    }

    /*
     * The app and a file picker open the same stored session; the app's request meets a 401 and ends it, then the picker's
     * own check answers late that it is signed in. The picker follows the phone, which holds no session: signed out, not
     * signed in under a session nobody holds. Fails if a late success is applied by this model's vault alone.
     */
    @Test
    fun aLateSuccessForASessionAnotherModelEndedSignsOut() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val release = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path == "auth/session") release.await(15, java.util.concurrent.TimeUnit.SECONDS) }
        server.extraRoutes = { _, segments, _, _ ->
            if (segments == listOf("auth", "session")) 200 to org.json.JSONObject().put("user", org.json.JSONObject().put("id", server.userId).put("name", "").put("email", ""))
            else null
        }
        val app0 = DriveViewModel(app)
        val picker = DriveViewModel(app)
        try {
            until(picker, "both opened") { listOf(app0, picker).all { it.state.value.gate == Gate.SIGNED_IN && it.state.value.sessionPending } }
            app0.lostSession()
            until(app0, "the app signed out") { app0.state.value.gate == Gate.SIGNED_OUT && Shared.session(app) == null }
            release.countDown()
            until(picker, "the picker follows the phone") { picker.state.value.gate == Gate.SIGNED_OUT && !picker.state.value.sessionPending }
        } finally {
            release.countDown()
            server.beforeAnswer = null
            server.extraRoutes = null
            app0.viewModelScope.cancel()
            picker.viewModelScope.cancel()
        }
    }

    /*
     * A phone removed from the account starts with the app locked: what it kept for the account goes, as with the lock off.
     * Fails if a locked start never asks, or takes a session that stands for a removal.
     */
    @Test
    fun aLockedPhoneStillLearnsThatItWasRemoved() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            lock.lock(app)
            for (removed in listOf(false, true)) {
                val asked = java.util.concurrent.CountDownLatch(1)
                server.extraRoutes = { _, segments, _, _ ->
                    if (segments != listOf("auth", "session")) null
                    else 200 to org.json.JSONObject("""{"user":null,"device":null,"removed":$removed}""").also { asked.countDown() }
                }
                val next = DriveViewModel(app)
                try {
                    until(next, "asked") { asked.count == 0L }
                    if (removed) until(next, "what it kept went") { Shared.session(app) == null && next.state.value.removed }
                    else { org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle(); assertTrue(Shared.session(app) != null) }
                    assertNotEquals(Gate.SIGNED_IN, next.state.value.gate)
                } finally { next.viewModelScope.cancel() }
            }
        } finally { lock.forget(); server.extraRoutes = null }
    }

    /*
     * The app comes back locked and asks the server, and is unlocked before that check has read what is stored. Fails if both open the
     * drive: the later one closes what the first opened, an editor among it.
     */
    @Test
    fun theCheckBehindTheLockOpensNothing() {
        val app = RuntimeEnvironment.getApplication()
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val (reading, go) = java.util.concurrent.CountDownLatch(1) to java.util.concurrent.CountDownLatch(1)
        val answers = java.util.concurrent.atomic.AtomicInteger()
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            lock.lock(app)
            until(model, "locked") { model.state.value.gate == Gate.LOCKED }
            server.extraRoutes = { _, segments, _, _ ->
                if (segments != listOf("auth", "session")) null
                else 200 to org.json.JSONObject().put("user", org.json.JSONObject().put("id", server.userId).put("name", "").put("email", "")).also { answers.incrementAndGet() }
            }
            val first = java.util.concurrent.atomic.AtomicBoolean(true)
            StartHooks.afterSessionRead = { if (first.getAndSet(false)) { reading.countDown(); go.await(15, java.util.concurrent.TimeUnit.SECONDS) } }
            model.resumed()
            until(model, "reading") { reading.count == 0L }
            assertTrue(lock.unlock(app, name, key))
            until(model, "open") { model.state.value.gate == Gate.SIGNED_IN && answers.get() == 1 && !model.state.value.sessionPending }
            val opened = model.currentVault
            go.countDown()
            until(model, "both answered") { answers.get() == 2 }
            repeat(20) { main(); Thread.sleep(20) }
            assertTrue(opened != null && !opened.closed && model.currentVault === opened)
        } finally { go.countDown(); StartHooks.afterSessionRead = null; lock.forget(); server.extraRoutes = null }
    }

    /*
     * The same, but that check goes on before the unlock's own has read what is stored. Fails if it puts the drive back behind the lock,
     * so that the unlock waits for the server.
     */
    @Test
    fun theCheckBehindTheLockShutsNothingAgain() {
        val app = RuntimeEnvironment.getApplication()
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val held = List(2) { java.util.concurrent.CountDownLatch(1) }
        val (reads, answers) = List(2) { java.util.concurrent.atomic.AtomicInteger() }
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            lock.lock(app)
            until(model, "locked") { model.state.value.gate == Gate.LOCKED }
            server.extraRoutes = { _, segments, _, _ ->
                if (segments != listOf("auth", "session")) null
                else 200 to org.json.JSONObject().put("user", org.json.JSONObject().put("id", server.userId).put("name", "").put("email", "")).also { answers.incrementAndGet() }
            }
            StartHooks.afterSessionRead = { held.getOrNull(reads.getAndIncrement())?.await(15, java.util.concurrent.TimeUnit.SECONDS) }
            model.resumed()
            until(model, "the check reads") { reads.get() == 1 }
            assertTrue(lock.unlock(app, name, key))
            until(model, "the unlock reads") { reads.get() == 2 }
            held[0].countDown()
            until(model, "answered") { answers.get() == 1 }
            repeat(10) { main(); Thread.sleep(20) }
            assertEquals(Gate.CHECKING, model.state.value.gate)
            held[1].countDown()
            until(model, "open") { model.state.value.gate == Gate.SIGNED_IN }
        } finally { held.forEach { it.countDown() }; StartHooks.afterSessionRead = null; lock.forget(); server.extraRoutes = null }
    }

    /*
     * New recovery words nothing confirmed are on screen, over a session that goes on, as the app locks; and a notification is tapped just
     * before a lock takes the drive. Fails if the words, which nothing else has, go with the lock, if the lock never comes once they are
     * saved, or if the person ends up elsewhere than they asked for.
     */
    @Test
    fun aLockKeepsNewWordsAndWhereThePersonWasGoing() {
        val app = RuntimeEnvironment.getApplication()
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val (asked, user) = Shared.session(app)!! to model.state.value.user!!
        try {
            assertTrue(lock.turnOn(app, asked, name, key))
            model.rotated(com.hushos.app.data.account.Auth.RotatedKeys("new words", org.json.JSONObject().put("recoveryVersion", 2), 2, false, user, "a password here"), asked, stillOpen = true, user, model.foreground.stay)
            Thread { lock.lock(app) }.apply { start(); join() }
            assertEquals("off the main thread", com.hushos.app.data.account.AppLock.State.COVERED, lock.state.value)
            settle()
            assertEquals(com.hushos.app.data.account.AppLock.State.COVERED, lock.state.value)
            assertTrue(lock.unlock(app, name, key))
            settle()
            assertEquals("new words", model.heldWords?.kit?.phrase)
            model.heldWordsSaved()
            lock.lock(app)
            model.openRequest("devices")
            eventually("locked") { model.state.value.gate == Gate.LOCKED }
            assertTrue(lock.unlock(app, name, key))
            eventually("open") { model.state.value.gate == Gate.SIGNED_IN }
            assertEquals("devices", model.state.value.request)
            model.clearRequest()

            // A link: it may lead into something shared, so it waits until the server answered for the session.
            until(model, "looked at") { !model.state.value.sessionPending }
            lock.lock(app)
            model.openLink("hushos://app/trash")
            assertEquals("trash", model.state.value.request)
            eventually("locked again") { model.state.value.gate == Gate.LOCKED }
            assertEquals(null to true, model.state.value.request to model.state.value.linkWaiting)
            assertTrue(lock.unlock(app, name, key))
            eventually("gone to") { model.state.value.request == "trash" }
        } finally { lock.forget() }
    }

    /*
     * An invitation is opened as the app locks; and somebody at "Use your password" unlocks through "Save to HushOS" and then goes back.
     * Fails if the invitation went with the drive, or if sign-in stays over a lock that is open.
     */
    @Test
    fun anInvitationAndAnUnlockElsewhereOutliveTheLock() {
        val app = RuntimeEnvironment.getApplication()
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val token = "n".repeat(43)
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            until(model, "looked at") { !model.state.value.sessionPending }
            lock.lock(app)
            model.openLink("hushos://join#invite=$token")
            assertEquals(token, model.families.invitation)
            // And something else after it.
            model.openRequest("UPLOAD_FILES")
            eventually("locked") { model.state.value.gate == Gate.LOCKED }
            assertEquals("UPLOAD_FILES", model.state.value.request)
            assertEquals(null, model.families.invitation)

            model.signInInstead()
            eventually("at the password") { model.state.value.signInEmail != null }
            assertTrue(lock.unlock(app, name, key))
            repeat(10) { main(); Thread.sleep(10) }
            assertEquals("still at the password", Gate.LOCKED, model.state.value.gate)
            model.backToLock()
            eventually("open") { model.state.value.gate == Gate.SIGNED_IN }
            eventually("the invitation is back") { model.families.invitation == token }
            // Beside what was asked for after it.
            assertEquals("UPLOAD_FILES", model.state.value.request)

            // Closed by the person, it stays closed.
            model.families.invitation = null
            lock.lock(app)
            eventually("locked again") { model.state.value.gate == Gate.LOCKED }
            assertTrue(lock.unlock(app, name, key))
            eventually("open again") { model.state.value.gate == Gate.SIGNED_IN && !model.state.value.sessionPending }
            assertEquals(null, model.families.invitation)
        } finally { lock.forget() }
    }

    /*
     * An invitation is open as the app locks, and whoever unlocks is with another server by then. Fails if it comes back as an incomplete
     * invitation, or if what was asked for after it goes.
     */
    @Test
    fun anInvitationOfAnotherServerIsSaidToBeOneAfterTheLock() {
        val app = RuntimeEnvironment.getApplication()
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val token = "n".repeat(43)
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
            until(model, "looked at") { !model.state.value.sessionPending }
            model.setOrigin(server.origin)
            lock.lock(app)
            model.openLink("${server.origin}/join#invite=$token")
            assertEquals(token, model.families.invitation)
            model.openRequest("UPLOAD_FILES")
            eventually("locked") { model.state.value.gate == Gate.LOCKED }
            Shared.writeOrigin(app, "https://elsewhere.example")
            assertTrue(lock.unlock(app, name, key))
            eventually("nobody said so") { model.state.value.notice?.text.orEmpty().startsWith("That link is for another HushOS server") }
            assertEquals(null, model.families.invitation)
            assertEquals("UPLOAD_FILES", model.state.value.request)
        } finally { lock.forget() }
    }

    /*
     * The session ended, and the pair under the lock key is still there. Fails if the lock screen asks for a check that can open nothing
     * any more, or if it lets anybody past while there is a session, or while nobody knows.
     */
    @Test
    fun signedOutForCertainNoCheckIsAskedFor() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val lock = com.hushos.app.data.account.AppLock
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        fun screen(of: DriveViewModel) = com.hushos.app.ui.behindLock(lock.look(app), of.state.value.gate)
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, com.hushos.core.randomBytes(32u)))
            lock.lock(app)
            for (ended in listOf(false, true)) {
                if (ended) Shared.clearSession(app)
                // Held here: a quick read is over before the view model is even made, and there is nothing left to wait for.
                val seen = java.util.concurrent.CountDownLatch(1)
                StartHooks.afterSessionRead = { seen.await(20, java.util.concurrent.TimeUnit.SECONDS) }
                val next = DriveViewModel(app)
                try {
                    assertEquals(com.hushos.app.ui.BehindLock.WAIT, screen(next))
                    seen.countDown()
                    until(next, "known") { next.state.value.gate != Gate.CHECKING }
                    assertEquals(if (ended) com.hushos.app.ui.BehindLock.PASS else com.hushos.app.ui.BehindLock.ASK, screen(next))
                } finally { seen.countDown(); StartHooks.afterSessionRead = null; next.viewModelScope.cancel() }
            }
            assertEquals(com.hushos.app.ui.BehindLock.ASK, com.hushos.app.ui.behindLock(com.hushos.app.data.account.AppLock.State.UNKNOWN, Gate.SIGNED_OUT))
        } finally { lock.forget() }
    }

    /* What was typed into a search, over a lock. Fails if it is gone for the person who typed it, or there for whoever signs in after them. */
    @Test
    fun placesComeBackForTheirAccountAlone() {
        val gate = androidx.compose.runtime.mutableStateOf(Gate.SIGNED_IN)
        val owner = androidx.compose.runtime.mutableStateOf("anna")
        val covered = androidx.compose.runtime.mutableStateOf(false)
        var typed: androidx.compose.runtime.MutableState<String>? = null
        Robolectric.buildActivity(ComponentActivity::class.java).setup().get().setContent {
            com.hushos.app.ui.KeptPlaces(gate.value, owner.value, if (covered.value) ({}) else null) {
                typed = androidx.compose.runtime.saveable.rememberSaveable { androidx.compose.runtime.mutableStateOf("") }
            }
        }
        fun settle() = repeat(10) { main(); Thread.sleep(20) }
        fun over(then: Gate, who: String): String {
            typed!!.value = "divorce"
            settle()
            covered.value = true; gate.value = Gate.LOCKED
            settle()
            if (then == Gate.SIGNED_OUT) { covered.value = false; gate.value = then; settle() }
            covered.value = false; gate.value = Gate.SIGNED_IN; owner.value = who
            settle()
            return typed!!.value
        }
        settle()
        assertEquals("divorce", over(Gate.LOCKED, "anna"))
        assertEquals("another account", "", over(Gate.LOCKED, "bert"))
        assertEquals("signed out between", "", over(Gate.SIGNED_OUT, "bert"))
        assertEquals("nor when the first one is back", "", over(Gate.LOCKED, "anna").let { typed!!.value })

        // An address typed at sign-in. Fails if the next one to sign in finds it.
        gate.value = Gate.SIGNED_OUT
        settle()
        typed!!.value = "anna@example.org"
        settle()
        gate.value = Gate.SIGNED_IN
        settle()
        gate.value = Gate.SIGNED_OUT
        settle()
        assertEquals("", typed!!.value)
    }

    /*
     * The app locks while another app still has a family's file open to write. Fails if the drive going off the screen ends the
     * session for the file pickers, which would then drop what that app saves.
     */
    @Test
    fun aLockedPhoneStillTakesWhatAnotherAppSaves() {
        val app = RuntimeEnvironment.getApplication()
        val lock = com.hushos.app.data.account.AppLock
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val session = com.hushos.app.data.families.FamilySessions.of(Shared.session(app)!!)
        try {
            assertTrue(lock.turnOn(app, Shared.session(app)!!, name, com.hushos.core.randomBytes(32u)))
            lock.lock(app)
            until(model, "off the screen") { model.state.value.gate == Gate.LOCKED }
            assertTrue(session.closed && session.locked)
        } finally { lock.forget() }
    }

    /*
     * The emailed sign-up link comes while the app is locked, and the unlock learns that the session has ended. Fails if the link is
     * refused with "You're signed in" before that, or used up while the phone may still be signed in.
     */
    @Test
    fun aLockedPhoneDecidesOnASignUpLinkOnceItIsOpen() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        Shared.writeOrigin(app, server.origin)
        val lock = com.hushos.app.data.account.AppLock
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        fun used() = server.requests.any { it.contains("auth/register/verify") }
        assertTrue(lock.turnOn(app, Shared.session(app)!!, name, key))
        lock.lock(app)
        val next = DriveViewModel(app)
        try {
            next.openLink("hushos://register/complete#verify=${"t".repeat(43)}")
            until(next, "locked") { next.state.value.gate == Gate.LOCKED }
            repeat(20) { main(); Thread.sleep(20) }
            assertEquals("nothing said while it is locked", null, next.state.value.notice)
            assertFalse(used())
            server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "session")) 200 to org.json.JSONObject() else null }
            assertTrue(lock.unlock(app, name, key))
            until(next, "the link is used") { next.signup?.step is com.hushos.app.ui.account.SignupFlow.Step.LinkFailed }
            assertTrue(used())
        } finally { lock.forget(); server.extraRoutes = null; next.viewModelScope.cancel() }
    }

    /*
     * A link followed as the app starts, while the stored session is still being checked, waits for the answer. Confirmed,
     * it opens; ended, nothing of it opens and it waits for the next sign-in. Fails if a link is acted on under a session the
     * server hasn't confirmed (an invitation taken up, a share opened, under one that has ended), or if a confirmed start
     * drops it.
     */
    @Test
    fun aLinkWaitsForTheSessionCheck() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        fun startWith(answer: org.json.JSONObject, check: (DriveViewModel) -> Unit) {
            val release = java.util.concurrent.CountDownLatch(1)
            server.beforeAnswer = { _, path -> if (path == "auth/session") release.await(15, java.util.concurrent.TimeUnit.SECONDS) }
            server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "session")) 200 to answer else null }
            val next = DriveViewModel(app)
            try {
                next.openLink("hushos://app/trash")
                until(next, "opened from the stored session") { next.state.value.gate == Gate.SIGNED_IN && next.state.value.sessionPending }
                repeat(20) { main(); Thread.sleep(20) }
                assertEquals("nothing opened before the answer", null, next.state.value.request)
                release.countDown()
                until(next, "the answer applied") { !next.state.value.sessionPending }
                check(next)
            } finally {
                release.countDown()
                server.beforeAnswer = null
                server.extraRoutes = null
                next.viewModelScope.cancel()
            }
        }
        startWith(org.json.JSONObject().put("user", org.json.JSONObject().put("id", server.userId).put("name", "").put("email", ""))) { next ->
            assertEquals("opened once confirmed", "trash", next.state.value.request)
        }
        startWith(org.json.JSONObject()) { next ->
            until(next, "signed out") { next.state.value.gate == Gate.SIGNED_OUT }
            assertEquals("nothing opened under an ended session", null, next.state.value.request)
            assertTrue("it waits for a sign-in", next.state.value.linkWaiting)
        }
    }

    /*
     * The emailed sign-up link starts the app, which still holds a stored session. The server answers that the session has
     * ended: the link is used, as it would be signed out. Confirmed, it isn't (it stays good for after a sign-out), and the
     * person is told why. Fails if a link is refused with "You're signed in" for a session about to be signed out, or spent
     * under one the server confirms.
     */
    @Test
    fun aSignUpLinkWaitsForTheSessionCheck() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        Shared.writeOrigin(app, server.origin)
        fun startWith(session: org.json.JSONObject, check: (DriveViewModel, spent: Boolean) -> Unit) {
            val release = java.util.concurrent.CountDownLatch(1)
            val asked = server.requests.size
            server.beforeAnswer = { _, path -> if (path == "auth/session") release.await(15, java.util.concurrent.TimeUnit.SECONDS) }
            server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "session")) 200 to session else null }
            val next = DriveViewModel(app)
            try {
                next.openLink("hushos://register/complete#verify=${"t".repeat(43)}")
                until(next, "opened from the stored session") { next.state.value.gate == Gate.SIGNED_IN && next.state.value.sessionPending }
                repeat(20) { main(); Thread.sleep(20) }
                assertEquals("nothing said before the answer", null, next.state.value.notice)
                release.countDown()
                until(next, "decided") { next.state.value.notice != null || next.signup?.step is com.hushos.app.ui.account.SignupFlow.Step.LinkFailed }
                check(next, server.requests.drop(asked).any { it.contains("auth/register/verify") })
            } finally {
                release.countDown()
                server.beforeAnswer = null
                server.extraRoutes = null
                next.viewModelScope.cancel()
            }
        }
        startWith(org.json.JSONObject().put("user", org.json.JSONObject().put("id", server.userId).put("name", "").put("email", ""))) { next, spent ->
            assertTrue("${next.state.value.notice?.text}", next.state.value.notice!!.text.startsWith("You’re signed in"))
            assertEquals("not spent", false, spent)
        }
        startWith(org.json.JSONObject()) { next, spent ->
            assertEquals(Gate.SIGNED_OUT, next.state.value.gate)
            assertTrue("the link is used: ${next.signup}", spent)
        }
    }

    /*
     * A link followed as the app starts waits for the session check; the person signs out before it answers. Signing in
     * again (the same account here) opens nothing of the last session's link. Fails if a sign-out the person chose keeps a
     * waiting link for the next sign-in, which would open it unasked.
     */
    @Test
    fun aSignOutDropsALinkWaitingForTheSessionCheck() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val first = Shared.session(app)!!
        val release = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path == "auth/session") release.await(15, java.util.concurrent.TimeUnit.SECONDS) }
        val next = DriveViewModel(app)
        try {
            next.openLink("hushos://app/trash")
            until(next, "opened from the stored session") { next.state.value.gate == Gate.SIGNED_IN && next.state.value.sessionPending }
            next.signOut()
            until(next, "signed out") { next.state.value.gate == Gate.SIGNED_OUT && signOutEnded() }
            repeat(50) { main(); Thread.sleep(20) }
            release.countDown()
            assertTrue("no link said to wait", !next.state.value.linkWaiting)
            val again = first.copy(token = "again-" + java.util.UUID.randomUUID())
            server.renewed.add(again.token)
            Shared.writeSession(app, again)
            DriveViewModel::class.java.getDeclaredMethod("signedIn", SessionUser::class.java).apply { isAccessible = true }.invoke(next, SessionUser(first.userId, "", "", 0uL))
            repeat(20) { main(); Thread.sleep(20) }
            assertEquals("nothing of the last session's link opened", null, next.state.value.request)
        } finally {
            release.countDown()
            server.beforeAnswer = null
            next.viewModelScope.cancel()
        }
    }

    private fun stopped(shares: List<com.hushos.app.data.trust.OwnedShare>, item: Opened): StopWords.Stop {
        var stop: StopWords.Stop? = null
        model.viewModelScope.launch { stop = model.revokeShares(shares, item) }
        eventually("stopped") { stop != null }
        return stop!!
    }

    /* Grace and Henry given Trip.txt. */
    private fun sharedWithBoth(): Pair<Opened, List<com.hushos.app.data.trust.OwnedShare>> {
        server.pinGrace()
        server.another("henry@example.org", "Henry")
        val vault = model.currentVault!!
        vault.addContact("henry@example.org", null)
        val item = vault.item(photo) ?: vault.listChildren(trips).single()
        return item to listOf("Grace", "Henry").map { name -> vault.share(item, vault.loadSettings().contacts.values.single { it.name == name }, "viewer").share.copy(granteeName = name) }
    }

    /* What is left to read, in order. */
    private fun read(): List<String> = generateSequence { model.state.value.notice?.text?.also { model.dismissNotice() } }.take(5).toList()

    /*
     * Both are stopped, but the file's new keys can't be sent. Both stops are done, what is unfinished is said once, for both,
     * with nothing for the person to try, and the key change is owed. Fails if the second person keeps their access, or if the
     * sheet is told to say it is all done.
     */
    @Test
    fun aStopWhoseKeyChangeDoesNotFinishIsAStopAllTheSame() {
        val (item, shares) = sharedWithBoth()
        server.failRotationSend = true
        assertEquals("the sheet says no more of it", StopWords.Stop.SAID, stopped(shares, item))
        assertTrue("nobody has it any more", server.liveShares.isEmpty())
        assertEquals(listOf("Grace and Henry can’t open “Trip.txt” any more, but its keys haven’t changed yet. HushOS finishes it the next time you open it."), read())
        assertEquals(listOf(server.workspace to photo), com.hushos.app.data.vault.PendingRotations.of(RuntimeEnvironment.getApplication()).all())
    }

    /*
     * Grace may edit now, but the note of it in the settings fails: that is what is left to say. Refused outright, nothing
     * changed. Fails if a role that changed is said not to have.
     */
    @Test
    fun aRoleChangedWhoseNoteFailedIsChanged() {
        val (item, _) = sharedWithBoth()
        val grace = model.currentVault!!.contacts().single { it.name == "Grace" }
        fun changed(refuses: (String, List<String>) -> Boolean): Result<String?> {
            server.extraRoutes = { method, segments, _, _ -> if (refuses(method, segments)) 500 to org.json.JSONObject().put("message", "down") else null }
            var came: Result<String?>? = null
            model.viewModelScope.launch { came = model.changeRole(item, grace, "editor") }
            eventually("answered") { came != null }
            server.extraRoutes = null
            return came!!
        }
        val made = server.sharesMade.size
        assertTrue(changed { method, segments -> method == "POST" && segments.last() == "shares" }.isFailure)
        assertEquals(made, server.sharesMade.size)
        assertEquals("Shared, but HushOS couldn’t note it. Share it again or it may stop opening.",
            changed { method, segments -> method == "PUT" && segments.last() == "settings" }.getOrThrow())
        assertEquals("editor", server.sharesMade.last().getString("role"))
        assertEquals(null, changed { _, _ -> false }.getOrThrow())
    }

    /*
     * No answer comes to Grace's stop. Alone, that is what is said. With Henry's landing after it and the keys then changed,
     * hers is over too and the sheet says it is done; with the keys waiting, each is said for who it is true of. Fails if
     * she is said to be stopped, or that nothing happened, while neither is known.
     */
    @Test
    fun aStopWithNoAnswerIsNeverSaidToBeDone() {
        val (item, shares) = sharedWithBoth()
        server.dropReply = { method, path -> method == "DELETE" && path.endsWith(shares[0].id) }
        server.failRotationSend = true
        try {
            assertEquals(StopWords.Stop.SAID, stopped(shares.take(1), item))
            val unsure = "No answer came back, so Grace may still be able to open “Trip.txt”. Check who can open it."
            assertEquals(listOf(unsure), read())
            assertEquals(StopWords.Stop.SAID, stopped(shares, item))
            assertEquals(listOf("Henry can’t open “Trip.txt” any more, but its keys haven’t changed yet. HushOS finishes it the next time you open it.", unsure), read())
            server.failRotationSend = false
            assertEquals(StopWords.Stop.DONE, stopped(shares, item))
            assertEquals(emptyList<String>(), read())
        } finally {
            server.dropReply = null
        }
    }

    /* What the one copy of this version holds, in the folder of its own. */
    private fun copyOf(row: Opened): String = java.io.File(model.currentVault!!.openedCopyFolder(row)!!, "${row.id}/${row.node.currentVersion!!.id}").walk().single { it.isFile }.also { assertEquals(row.name, it.name) }.readText()

    /*
     * A file is tapped twice before the first tap has brought it down: it comes down once, and both open all of it. Fails if
     * the second begins the same copy again under the first.
     */
    @Test
    fun aFileTappedTwiceComesDownOnce() {
        servesFiles()
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        val tapped = model.state.value.folders.getValue(trips).single()
        val fetched = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { method, path -> if (method == "GET" && "store/objects" in path) { fetched.incrementAndGet(); Thread.sleep(500) } }
        try {
            val both = List(2) { model.viewModelScope.async { model.downloadOpened(tapped, quiet = true) } }
            eventually("both are open") { both.all { it.isCompleted } }
            assertEquals(2, both.mapNotNull { it.getCompleted() }.size)
            assertEquals(1, fetched.get())
        } finally { server.beforeAnswer = null }
        assertEquals("photo", copyOf(tapped))
    }

    /*
     * A file, kept or not, is opened twice, and its folder is let go of while the second open waits for the first: what was
     * cleared is not written again. Fails if the one that waited is held only to what stood when its turn came.
     */
    @Test
    fun anOpenThatWaitedWritesNothingOfAFolderLetGoOfMeanwhile() = opensAfterItsFolderWent(kept = false)

    @Test
    fun norDoesOneOfAKeptFile() = opensAfterItsFolderWent(kept = true)

    private fun opensAfterItsFolderWent(kept: Boolean) {
        servesFiles()
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        val tapped = model.state.value.folders.getValue(trips).single()
        val vault = model.currentVault!!
        if (kept) kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { vault.keepDownloaded(vault.resolve(tapped.id)) }
        val turn = kotlinx.coroutines.CompletableDeferred<Unit>()
        val version = java.io.File(vault.openedCopyFolder(tapped)!!, "${tapped.id}/${tapped.node.currentVersion!!.id}")
        val epoch = vault.familyEpoch(tapped.node.workspaceId)
        // The first one's work, begun and not writing yet.
        val first = model.viewModelScope.launch {
            com.hushos.app.data.drive.DecryptedCopies.use(version, tapped.name).use { use -> runCatching { use.whole { copy ->
                turn.await()
                if (!vault.copyKept(vault.keptCopy(tapped), copy.file, tapped.node.workspaceId, epoch, within = copy::write)) vault.download(tapped.id, copy.file, workspaceId = tapped.node.workspaceId, familyEpochAt = epoch, within = copy::write)
            } } }
        }
        val second = model.viewModelScope.async { model.downloadOpened(tapped, quiet = true) }
        eventually("the second waits") { tapped.id in model.state.value.opening }
        // As a family's folder opens its rows; only such a folder is ever let go of.
        vault.nodes.row(tapped.node.workspaceId, tapped.id)!!.let { vault.nodes.put(it, vault.nodes.key(it)!!, viaLedger = true) }
        vault.familyEpochs.compute(tapped.node.workspaceId.lowercase()) { _, old -> ((old?.first ?: 0L) + 1) to com.hushos.app.data.families.FamilyWords.OPEN_AGAIN }
        turn.complete(Unit)
        eventually("both are over") { first.isCompleted && second.isCompleted }
        assertEquals(null, second.getCompleted())
        assertEquals(emptyList<java.io.File>(), version.walk().filter { it.isFile }.toList())
    }

    /*
     * A file is tapped while the copy of its kept one is being made, which then doesn't open. Fails if the tap is refused with it: the
     * server has the file.
     */
    @Test
    fun aTapFetchesWhatTheKeptFileItWaitedForCouldntGive() {
        servesFiles()
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        val tapped = model.state.value.folders.getValue(trips).single()
        val version = java.io.File(model.currentVault!!.openedCopyFolder(tapped)!!, "${tapped.id}/${tapped.node.currentVersion!!.id}")
        val turn = kotlinx.coroutines.CompletableDeferred<Unit>()
        val kept = model.viewModelScope.launch {
            com.hushos.app.data.drive.DecryptedCopies.use(version, tapped.name).use { use -> runCatching { use.whole { turn.await(); throw com.hushos.app.data.drive.NotKept() } } }
        }
        val tap = model.viewModelScope.async { model.downloadOpened(tapped, quiet = true) }
        eventually("the tap waits") { tapped.id in model.state.value.opening }
        turn.complete(Unit)
        eventually("both are over") { kept.isCompleted && tap.isCompleted }
        assertTrue("fetched", tap.getCompleted()?.use { true } == true)
    }

    /*
     * A kept file that can't be opened here is removed: said once it is gone, and not while the disk keeps it. Fails if a file
     * that is still on the phone is said to be off it.
     */
    @Test
    fun aRemovalIsSaidOnceItIsDone() {
        val app = RuntimeEnvironment.getApplication()
        val vault = model.currentVault!!
        kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { vault.keepDownloaded(vault.resolve(photo)) }
        val kept = java.io.File(app.filesDir, "kept")
        java.io.File(kept, "list").delete()
        kept.walk().single { it.name == "card" }.writeText("[]")
        com.hushos.app.data.drive.KeptLists.clear()
        kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { runCatching { vault.startKept() } }
        val files = com.hushos.app.data.drive.Offline.unopened(app).unnamed.single()
        read()
        val version = kept.walk().single { it.name == "card" }.parentFile!!
        fun remove(): List<String> { val asked = model.forgetUnopened(files); eventually("it was tried") { asked.isCompleted }; return read() }
        assertTrue(version.setWritable(false))
        try { assertEquals(listOf("Something went wrong. Try again."), remove()) } finally { version.setWritable(true) }
        assertEquals(listOf("Removed from this phone."), remove())
        assertTrue(kept.walk().none { it.name == "card" })
    }

    /*
     * HushOS starts and the server doesn't answer for the drive's list: a file an earlier HushOS kept readable is sealed all the
     * same. Fails if it stays readable until a list can be built.
     */
    @Test
    fun whatIsReadableIsSealedWithoutACatalogue() {
        val app = RuntimeEnvironment.getApplication()
        eventually("the kept files were looked at") { com.hushos.app.data.drive.KeptLists.sealed(app) != null }
        // The start before this one is over, its own sealing with it.
        settle()
        model.viewModelScope.cancel()
        settle()
        val before = model.currentVault!!
        val file = kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { com.hushos.app.data.drive.keepReadable(app, before.resolve(photo), "photo".toByteArray()) }
        server.changePagesLeft = 0
        model = DriveViewModel(app)
        eventually("the session is open again") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        eventually("it is sealed") { !file.exists() }
        assertTrue(model.currentVault!!.catalogueState != com.hushos.app.data.drive.CatalogueState.READY)
        assertEquals(listOf(true), com.hushos.app.data.drive.Offline.entries(app).map { it.sealed })
    }

    /* The server refuses the drive while its list is built. Fails if that is said in an alert, over a page that says it too. */
    @Test
    fun aDriveRefusedAsItsListIsBuiltIsSaidInTheListsPlace() {
        model.currentVault!!.catalogueState = com.hushos.app.data.drive.CatalogueState.IDLE
        refuseDrive()
        val build = begin("buildCatalogue")
        eventually("the build is over") { build.isCompleted }
        settle()
        assertEquals(true to null, model.state.value.let { it.unloaded to it.error })
    }

    /*
     * A file that came through a link was listed as a text file, and has been renamed on another device since to one that can
     * run. What goes to the share sheet is what came down, and the question names it. Fails if the row that was tapped is what
     * is asked about, which lets it go without a word.
     */
    @Test
    fun aFileRenamedMeanwhileIsAskedAboutAsWhatItIsNow() {
        servesFiles()
        val sent = mapOf("sent-link" to "a link")
        val report = server.file(trips, "Report.txt", "report".toByteArray(), sent)
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val tapped = model.state.value.folders.getValue(trips).single { it.id == report }
        server.renameAs(report, "Report.js", sent)
        // Heard of, and not drawn yet.
        val heard = model.viewModelScope.async(kotlinx.coroutines.Dispatchers.IO) { model.currentVault!!.list(trips, fresh = true) }
        eventually("the new name is heard of") { heard.isCompleted }
        val asked = model.viewModelScope.async { model.downloadOpened(tapped, quiet = true) }
        eventually("the copy is made") { asked.isCompleted }
        val copy = asked.getCompleted()!!
        val app = RuntimeEnvironment.getApplication()
        com.hushos.app.ui.sendFiles(app, listOf(copy.uri to copy.file), model)
        main()
        assertEquals("Send a copy of “Report.js”?", model.addLinks.running?.title)
        assertEquals(null, shadowOf(app).nextStartedActivity)
        model.addLinks.answerRun(model.addLinks.running!!, true)
        eventually("it went") { shadowOf(app).nextStartedActivity != null }
    }

    /*
     * A file that came through a link and can run is sent from its kept copy, opened from On this phone, opened as an older copy
     * and tapped in its folder; each time the answer is no. Nothing readable of it was made. After a yes it is there to be handed
     * on. Fails if any of them makes the copy first, which then lies there until the app next starts.
     */
    @Test
    fun nothingReadableIsMadeOfAFileThatStays() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val setup = server.file(trips, "Setup.exe", "runs".toByteArray(), mapOf("sent-link" to "a link"), mime = "application/octet-stream")
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val row = model.state.value.folders.getValue(trips).single { it.id == setup }
        val vault = model.currentVault!!
        kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { vault.keepDownloaded(vault.resolve(setup)) }
        val kept = com.hushos.app.data.drive.Offline.entries(app).single()
        fun copies() = vault.openedCopyFolder(row)!!.walk().filter { it.isFile }.map { it.name }.toList()
        val ways = mapOf<String, () -> Unit>(
            "sent" to { model.sendKept(kept) }, "opened from On this phone" to { model.openKept(kept, emptyList()) }, "opened as an older copy" to { model.openOlder(kept) },
            "tapped" to { model.viewModelScope.launch { model.fetchToOpen(row) } },
        )
        for ((way, go) in ways) {
            go()
            eventually("asked: $way") { model.addLinks.running != null }
            assertEquals("asked: $way", emptyList<String>(), copies())
            model.addLinks.answerRun(model.addLinks.running!!, false)
            eventually("answered: $way") { model.addLinks.running == null }
            repeat(10) { main(); Thread.sleep(20) }
            assertEquals("after no: $way", emptyList<String>(), copies())
        }
        model.sendKept(kept)
        eventually("asked again") { model.addLinks.running != null }
        model.addLinks.answerRun(model.addLinks.running!!, true)
        eventually("it went") { shadowOf(app).nextStartedActivity != null }
        assertEquals(listOf("Setup.exe"), copies())
    }

    /*
     * A script that came through a link is read in HushOS, and goes to another app from there, which closes the reader. Its copy
     * waits for the answer and for the notice that offers something else, and stays only for an app that was started. Fails if it
     * goes from under the question, or stays after a no, a send that was called off, or a notice nobody took.
     */
    @Test
    fun aCopyStaysOnlyForTheAppThatWasStarted() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val script = server.file(trips, "Report.js", "runs".toByteArray(), mapOf("sent-link" to "a link"))
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val row = model.state.value.folders.getValue(trips).single { it.id == script }
        fun here() = model.currentVault!!.openedCopyFolder(row)!!.walk().any { it.isFile }
        fun read(): com.hushos.app.ui.viewers.Reading {
            val asked = model.viewModelScope.async { model.downloadOpened(row, quiet = true) }
            eventually("the copy is made") { asked.isCompleted }
            asked.getCompleted()!!.use { model.read(it.uri, it.file, row.node.workspaceId) }
            return model.state.value.reading!!
        }
        fun elsewhere() = read().let { com.hushos.app.ui.openElsewhere(app, it.uri, it.file, model); model.closeReading() }

        for (yes in listOf(false, true)) {
            elsewhere()
            eventually("asked") { model.addLinks.running != null }
            assertTrue("while it is asked about", here())
            model.addLinks.answerRun(model.addLinks.running!!, yes)
            eventually("answered") { model.addLinks.running == null }
            main()
            assertEquals("after $yes", yes to yes, here() to (shadowOf(app).nextStartedActivity != null))
        }
        // The same version again, once the app lock took that copy.
        com.hushos.app.data.drive.DecryptedCopies.dropAll(app.cacheDir)
        read().let { com.hushos.app.ui.sendFiles(app, listOf(it.uri to it.file), model) { false } }
        assertTrue("the reader still shows it", here())
        model.closeReading()
        assertFalse("called off", here())

        shadowOf(app).checkActivities(true)
        elsewhere()
        main()
        assertTrue("while the notice offers to send it", here())
        shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(NOTICE_MS + 100))
        assertFalse("the notice went", here())
    }

    /*
     * The folder a file is in is let go of while the question about it is up. Fails if another app is started with a copy that isn't there
     * any more.
     */
    @Test
    fun aYesStartsNothingWithACopyThatWentMeanwhile() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val setup = server.file(trips, "Setup.exe", "runs".toByteArray(), mapOf("sent-link" to "a link"), mime = "application/x-msdownload")
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val row = model.state.value.folders.getValue(trips).single { it.id == setup }
        val asked = model.viewModelScope.async { model.downloadOpened(row, quiet = true) }
        eventually("the copy is made") { asked.isCompleted }
        asked.getCompleted()!!.use { com.hushos.app.ui.sendFiles(app, listOf(it.uri to it.file), model) }
        eventually("asked") { model.addLinks.running != null }
        assertTrue(model.currentVault!!.openedCopyFolder(row)!!.deleteRecursively())
        model.addLinks.answerRun(model.addLinks.running!!, true)
        eventually("it is said") { model.state.value.notice?.text == "Couldn’t open “Setup.exe”. Try again." }
        assertEquals(null, shadowOf(app).nextStartedActivity)
    }

    /*
     * A file no app here opens, straight from a list, where no reader has it too. Fails if the notice comes too late to have the copy,
     * so that the one it offers to send is gone, if the end of the notice takes it from a batch that is getting ready, or if it stays after both.
     */
    @Test
    fun theCopyOfAFileNoAppOpensIsThereToBeSent() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val plan = server.file(trips, "House.plan", "rooms".toByteArray(), mime = "application/x-house-plan")
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val row = model.state.value.folders.getValue(trips).single { it.id == plan }
        fun here() = model.currentVault!!.openedCopyFolder(row)!!.walk().any { it.isFile }
        shadowOf(app).checkActivities(true)
        model.openInAnotherApp(row)
        eventually("it is said") { model.state.value.notice?.action == "Send a copy" }
        assertTrue("while the notice offers to send it", here())

        val batch = model.viewModelScope.async { model.downloadOpened(row, quiet = true) }
        eventually("a batch has it too") { batch.isCompleted }
        shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(NOTICE_MS + 100))
        assertTrue("the notice went, the batch isn't sent yet", here())
        batch.getCompleted()!!.close()
        assertFalse("nobody has it", here())
    }

    /*
     * A file that came through a link and can run is tapped, and replaced on another device while it is asked about. The yes was
     * for the version that was named: nothing readable is made of the new one. Fails if the version is chosen after the answer.
     */
    @Test
    fun aYesIsForTheVersionThatWasAskedAbout() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val setup = server.file(trips, "Setup.exe", "runs".toByteArray(), mapOf("sent-link" to "a link"), mime = "application/x-msdownload")
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val row = model.state.value.folders.getValue(trips).single { it.id == setup }
        val tap = model.viewModelScope.launch { model.open(app, row) }
        eventually("asked") { model.addLinks.running != null }
        server.newVersion(setup, "runs something else".toByteArray())
        val heard = model.viewModelScope.async(kotlinx.coroutines.Dispatchers.IO) { model.currentVault!!.list(trips, fresh = true) }
        eventually("the new version is heard of") { heard.isCompleted }
        model.addLinks.answerRun(model.addLinks.running!!, true)
        eventually("the tap is over") { tap.isCompleted }
        main()
        val copies = model.currentVault!!.openedCopyFolder(row)!!.walk().filter { it.isFile }.map { it.readText() }.toList()
        assertEquals(emptyList<String>(), copies - "runs")
    }

    /*
     * An earlier version of a small script that came through a link is looked at from Versions: HushOS shows it itself, so nothing is
     * asked. Fails if its size isn't known there, and it is asked about as if it went to another app.
     */
    @Test
    fun anEarlierVersionHushOSShowsIsNotAskedAbout() {
        servesFiles()
        val script = server.file(trips, "Report.js", "first".toByteArray(), mapOf("sent-link" to "a link"))
        server.newVersion(script, "second".toByteArray())
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val row = model.state.value.folders.getValue(trips).single { it.id == script }
        val listed = model.viewModelScope.async { model.versions(row) }
        eventually("the versions are listed") { listed.isCompleted }
        val earlier = listed.getCompleted()!!.versions.single { !it.current }
        val fetched = model.viewModelScope.async { model.fetchToOpen(row, earlier) }
        eventually("it came down, or it is asked about") { fetched.isCompleted || model.addLinks.running != null }
        assertEquals(null, model.addLinks.running?.title)
        assertEquals("Report.js", fetched.getCompleted()?.file?.name)
    }

    /*
     * A file renamed elsewhere while an earlier version of it is open: Try again checks it beside the new row, and the copy goes to another app
     * under the name it has. Under its old name again, another record of it is read with its copy. Once the version is deleted, Try again closes it and says so. Fails if the name moves without the copy, if
     * another record of it is left unread, if one that another record or none took the place of while it came down opens, or if the viewer waits for a verdict of its own.
     */
    @Test
    fun anOpenVersionKeepsItsCopysNameAndClosesOnceItIsGone() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val file = server.file(trips, "Notes.md", "first".toByteArray())
        server.newVersion(file, "second".toByteArray())
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val row = model.state.value.folders.getValue(trips).single { it.id == file }
        val listed = model.viewModelScope.async { model.versions(row) }
        eventually("the versions are listed") { listed.isCompleted }
        val fetched = model.viewModelScope.async { model.fetchToOpen(row, listed.getCompleted()!!.versions.single { !it.current }) }
        eventually("it came down") { fetched.isCompleted }
        // As openWith shows it, where a provider says how large it is.
        fetched.getCompleted()!!.let { model.read(it.uri, it.file, it.row.node.workspaceId, it.row to it.version!!) }
        val other = com.hushos.app.data.vault.Vault(app, com.hushos.app.data.drive.DriveApi(com.hushos.app.data.drive.Shared.session(app)!!))
        other.listChildren(server.root); other.listChildren(trips)
        other.rename(file, "Other.txt")
        model.refresh(trips)
        eventually("the new name is here") { model.itemIn(server.workspace, file)?.name == "Other.txt" }
        model.checkReading()
        eventually("the new row is checked") { model.state.value.versions?.shown?.item?.name == "Other.txt" }
        assertEquals("Notes.md", model.state.value.reading?.file?.name)
        // Judged once: what the list was told is there for the viewer from the start.
        val shown = model.state.value.versions!!.shown!!
        val trust = model.state.value.trust
        val judged = model.viewModelScope.async { model.judgeVersions(shown, trust, 0) }
        eventually("judged") { judged.isCompleted }
        assertNull(com.hushos.app.ui.sharing.VersionMarks(model.state.value.versions, false, trust, 0, model.state.value.versionsJudged)
            .of(shown.versions.single { !it.current }, first = com.hushos.app.ui.sharing.VersionMark.Checking))
        // Another record by its id is read with its copy, and takes the place of the one that is open.
        other.rename(file, "Notes.md")
        model.refresh(trips)
        eventually("the old name is back") { model.itemIn(server.workspace, file)?.name == "Notes.md" }
        sealedAgain(file)
        val before = model.state.value.reading!!
        model.checkReading()
        eventually("the other record is open") { model.state.value.reading?.marked?.second?.contentKeyEnvelope == server.node(file).versions[1].contentKeyEnvelope }
        assertTrue(model.state.value.reading!!.let { it.uri != before.uri && it.file.name == "Notes.md" })
        // And yet another one while that copy comes down: the last one the list has is the one that ends up open, and nothing between.
        val between = model.state.value.reading!!
        sealedAgain(file)
        val (asked, held) = java.util.concurrent.CountDownLatch(1) to java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "GET" && "store/objects" in path) { asked.countDown(); check(held.await(60, java.util.concurrent.TimeUnit.SECONDS)) }
        }
        model.checkReading()
        eventually("its copy is asked for") { asked.count == 0L }
        sealedAgain(file)
        val last = server.node(file).versions[1].contentKeyEnvelope
        model.checkReading()
        eventually("the list has the last one") { model.state.value.versions?.shown?.versions?.any { it.contentKeyEnvelope == last } == true }
        val opened = java.util.Collections.synchronizedSet(HashSet<String?>())
        val watch = model.viewModelScope.launch { model.state.collect { opened.add(it.reading?.marked?.second?.contentKeyEnvelope) } }
        held.countDown()
        eventually("the last one is open") { model.state.value.reading?.marked?.second?.contentKeyEnvelope == last }
        server.beforeAnswer = null
        watch.cancel()
        assertEquals("only the one before it and the last", setOf(between.marked!!.second.contentKeyEnvelope, last), opened)
        val after = model.state.value.reading!!
        server.node(file).versions.removeAt(1)
        model.checkReading()
        eventually("it closed") { model.state.value.reading == null }
        // Deleted while its copy came down: it doesn't open.
        model.read(after.uri, after.file, after.workspace, after.marked)
        assertNull(model.state.value.reading)
    }

    /* Too long for the reader if it were Markdown. */
    private val tooLong get() = ByteArray(com.hushos.app.data.editor.MarkdownDocument.LIMIT.toInt() + 1) { 'a'.code.toByte() }

    /* The first of the two versions of a text, Long.txt, is open; and another device of the same account. */
    private fun versionOpen(bytes: ByteArray, attributes: Map<String, String> = emptyMap(), mime: String = "text/plain"): Pair<String, com.hushos.app.data.vault.Vault> {
        servesFiles()
        val file = server.file(trips, "Long.txt", bytes, attributes, mime)
        server.newVersion(file, "second".toByteArray())
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val row = model.state.value.folders.getValue(trips).single { it.id == file }
        val listed = model.viewModelScope.async { model.versions(row) }
        eventually("the versions are listed") { listed.isCompleted }
        val fetched = model.viewModelScope.async { model.fetchToOpen(row, listed.getCompleted()!!.versions.single { !it.current }) }
        eventually("it came down") { fetched.isCompleted }
        fetched.getCompleted()!!.let { model.read(it.uri, it.file, it.row.node.workspaceId, it.row to it.version!!) }
        val other = com.hushos.app.data.vault.Vault(RuntimeEnvironment.getApplication(), com.hushos.app.data.drive.DriveApi(com.hushos.app.data.drive.Shared.session(RuntimeEnvironment.getApplication())!!))
        other.listChildren(server.root); other.listChildren(trips)
        return file to other
    }

    /* The first version of `file` sealed and signed once more, as a repair does it: another record by the same id. */
    private fun sealedAgain(file: String) {
        server.node(file).versions[1].let {
            val at = com.hushos.core.VersionContext(server.workspace, file, it.id, it.objectId)
            val key = server.keyOf(file)
            val again = com.hushos.core.versionReseal(at, it.suite, key, com.hushos.core.versionOpen(at, it.suite, key, com.hushos.core.base64urlDecode(it.contentKeyEnvelope), null))
            it.contentKeyEnvelope = com.hushos.core.base64urlEncode(again)
            it.signature = com.hushos.core.base64urlEncode(com.hushos.core.versionSign(server.me.keys.signingSeed, com.hushos.core.VersionStatement(server.workspace, file, it.id, it.objectId, it.suite), again))
        }
    }

    /*
     * An open version is sealed again under a file that by now has another name or type: it closes, says so, and nothing is fetched, asked or
     * handed to another app. Fails if its copy comes down all the same (a text that is a table too wide by now would go to another app by itself), or if
     * the question before a file leaves is asked for one nobody sends anywhere.
     */
    private fun closesUnread(name: String, bytes: ByteArray, attributes: Map<String, String> = emptyMap(), mime: String = "text/plain") {
        val (file, other) = versionOpen(bytes, attributes, mime)
        other.rename(file, name)
        model.refresh(trips)
        eventually("the new name is here") { model.itemIn(server.workspace, file)?.name == name }
        sealedAgain(file)
        val fetched = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { method, path -> if (method == "GET" && "store/objects" in path) fetched.incrementAndGet() }
        val sealed = server.node(file).versions[1].contentKeyEnvelope
        model.checkReading()
        eventually("it closed, was read or is asked about") { model.addLinks.running != null || model.state.value.reading.let { it == null || it.marked?.second?.contentKeyEnvelope == sealed } }
        server.beforeAnswer = null
        assertNull(model.addLinks.running)
        assertNull(model.state.value.reading)
        assertEquals("This file changed. Try again.", model.state.value.notice?.text)
        assertEquals(0, fetched.get())
        assertNull(shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity)
    }

    @Test
    fun aVersionTheReaderDoesntTakeByItsNewNameCloses() = closesUnread("Long.md", tooLong)

    @Test
    fun aVersionThatIsATableByNowClosesUnread() = closesUnread("Long.csv", ",".repeat(257).toByteArray(), mime = "application/octet-stream")

    @Test
    fun aVersionThatCanRunByNowClosesUnasked() = closesUnread("Long.exe", "runs".toByteArray(), mapOf("sent-link" to "a link"), "application/octet-stream")

    /*
     * The file has another name for a while as the copy comes down: it is judged by the row as it is then, not by the one its versions were
     * read under. Fails if it closes though it has its old name again, or if it stays open under a name the file doesn't have any more.
     */
    private fun renamedAsItComesDown(back: Boolean) {
        val (file, other) = versionOpen(tooLong)
        sealedAgain(file)
        val last = server.node(file).versions[1].contentKeyEnvelope
        val (asked, held) = java.util.concurrent.CountDownLatch(1) to java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "GET" && "store/objects" in path) { asked.countDown(); check(held.await(60, java.util.concurrent.TimeUnit.SECONDS)) }
        }
        model.checkReading()
        eventually("its copy is asked for") { asked.count == 0L }
        fun renamed(name: String) {
            other.rename(file, name)
            model.refresh(trips)
            eventually("the name is here") { model.itemIn(server.workspace, file)?.name == name }
        }
        renamed("Long.md")
        model.checkReading()
        eventually("the list has it by that name") { model.state.value.versions?.shown?.item?.name == "Long.md" }
        if (back) renamed("Long.txt")
        held.countDown()
        eventually("the last one is open, or it closed") { model.state.value.reading.let { it == null || it.marked?.second?.contentKeyEnvelope == last } }
        server.beforeAnswer = null
        assertEquals("Long.txt".takeIf { back }, model.state.value.reading?.file?.name)
        assertEquals("This file changed. Try again.".takeUnless { back }, model.state.value.notice?.text)
    }

    @Test
    fun aVersionTheReaderTakesAgainByNowStaysOpen() = renamedAsItComesDown(back = true)

    @Test
    fun aVersionRenamedAsItComesDownCloses() = renamedAsItComesDown(back = false)

    /* The reader can make nothing of a copy: the one that was tapped goes to another app, one read again by itself never. Fails if it does. */
    @Test
    fun onlyATappedFileGoesToAnotherAppByItself() {
        val app = RuntimeEnvironment.getApplication()
        val (file, _) = versionOpen("text".toByteArray())
        val tapped = model.state.value.reading!!
        model.unreadable(app, tapped, missing = false)
        eventually("it went") { shadowOf(app).nextStartedActivity != null }
        model.read(tapped.uri, tapped.file, tapped.workspace, tapped.marked)
        sealedAgain(file)
        model.checkReading()
        eventually("the other record is open") { model.state.value.reading.let { it != null && it.uri != tapped.uri } }
        model.unreadable(app, model.state.value.reading!!, missing = false)
        repeat(20) { main() }
        assertNull(shadowOf(app).nextStartedActivity)
        assertNull(model.state.value.reading)
        assertEquals("This file changed. Try again.", model.state.value.notice?.text)
    }

    /*
     * A record that nothing here opens takes the place of the open version's: it is looked for once more, and so is one that came in its
     * place meanwhile, and no further, though the server has yet another each time. What was open stays. Fails if it is asked for on and on.
     */
    @Test
    fun aVersionThatDoesntOpenIsNotAskedForOnAndOn() {
        val (file, _) = versionOpen(tooLong)
        val open = model.state.value.reading!!
        fun broken() { server.node(file).versions[1].contentKeyEnvelope = com.hushos.core.base64urlEncode(com.hushos.core.randomBytes(104u)) }
        val lists = java.util.concurrent.atomic.AtomicInteger()
        fun asksOnceChecked(each: () -> Unit): Int {
            lists.set(0)
            server.beforeAnswer = { method, path -> if (method == "GET" && "nodes/$file/history" in path) { each(); lists.incrementAndGet() } }
            val check = model.checkReading()
            eventually("nothing is read any more") { check.isCompleted && model.reread?.isActive != true }
            server.beforeAnswer = null
            assertEquals(open.uri, model.state.value.reading?.uri)
            return lists.get()
        }
        broken()
        // The check asks twice itself, where one of them doesn't open.
        assertEquals("the check, and once more for the record it had", 2 + 1, asksOnceChecked {})
        assertEquals("the check, and once more for each of two records", 2 + 2, asksOnceChecked(::broken))
    }

    /*
     * The phone is turned while a tapped file is asked about: the question stays, and the yes opens the file. A tap whose screen went
     * while the file came down opens nothing over the next one. Fails if the question ends with its screen, or if every tap outlives it.
     */
    @Test
    fun aQuestionOutlivesItsScreenAndATapDoesNot() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val setup = server.file(trips, "Setup.exe", "runs".toByteArray(), mapOf("sent-link" to "a link"), mime = "application/x-msdownload")
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        val (asks, reads) = model.state.value.folders.getValue(trips).partition { it.id == setup }.let { it.first.single() to it.second.single() }
        fun screen() = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Main.immediate + kotlinx.coroutines.SupervisorJob())

        val turned = screen()
        turned.launch { model.open(app, asks) }
        eventually("asked") { model.addLinks.running != null }
        turned.cancel()
        main()
        model.addLinks.answerRun(model.addLinks.running!!, true)
        eventually("it went") { shadowOf(app).nextStartedActivity != null }

        val fetching = java.util.concurrent.CountDownLatch(1)
        val left = screen()
        server.beforeAnswer = { method, path -> if (method == "GET" && "store/objects" in path) fetching.await() }
        try {
            left.launch { model.open(app, reads) }
            eventually("it comes down") { reads.id in model.state.value.opening }
            left.cancel()
            main()
        } finally { fetching.countDown(); server.beforeAnswer = null }
        eventually("nothing comes down any more") { model.state.value.opening.isEmpty() }
        settle()
        assertEquals(null to null, model.state.value.reading?.file?.name to shadowOf(app).nextStartedActivity)
    }

    /*
     * One file is asked about while another still comes down, and the phone is turned. Fails if the other one's tap goes on because
     * a question is up that isn't its own: it would open over the next screen, whatever was answered.
     */
    @Test
    fun aQuestionKeepsOnlyTheTapThatAskedIt() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val (asks, reads) = runsAndReads()
        val fetching = java.util.concurrent.CountDownLatch(1)
        val turned = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Main.immediate + kotlinx.coroutines.SupervisorJob())
        server.beforeAnswer = { method, path -> if (method == "GET" && "store/objects" in path) fetching.await() }
        try {
            turned.launch { model.open(app, reads) }
            eventually("it comes down") { reads.id in model.state.value.opening }
            turned.launch { model.open(app, asks) }
            eventually("asked") { model.addLinks.running != null }
            turned.cancel()
            main()
        } finally { fetching.countDown(); server.beforeAnswer = null }
        eventually("nothing comes down any more") { model.state.value.opening.isEmpty() }
        settle()
        assertEquals(null to null, model.state.value.reading?.file?.name to shadowOf(app).nextStartedActivity)
        model.addLinks.answerRun(model.addLinks.running!!, true)
        eventually("the one asked about went") { shadowOf(app).nextStartedActivity != null }
    }

    /*
     * Asked from the viewer, whose phone may be turned meanwhile, and then something else is opened (a link, a notice). Fails if the
     * question stays for a viewer that is gone, a yes to it opens its file, or another viewer closes for it.
     */
    @Test
    fun aViewersQuestionEndsWithItsViewer() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        val (asks, reads) = runsAndReads()
        for (turned in listOf(false, true)) {
            fun shown(file: Opened) = com.hushos.app.ui.viewers.Viewing(listOf(file), 0).also { v -> stateFlow().value = model.state.value.copy(viewing = v) }
            shown(asks)
            val screen = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Main.immediate + kotlinx.coroutines.SupervisorJob())
            screen.launch { model.openFromViewer(app, asks, null) }
            eventually("asked") { model.addLinks.running != null }
            val question = model.addLinks.running!!
            if (turned) { screen.cancel(); main(); assertEquals(question, model.addLinks.running) }
            val next = shown(reads)
            eventually("the question went") { model.addLinks.running == null }
            model.addLinks.answerRun(question, true)
            settle()
            assertEquals(next.token to null, model.state.value.viewing?.token to shadowOf(app).nextStartedActivity)
            screen.cancel()
        }
        // Its own viewer still there: it closes, and the file goes.
        stateFlow().value = model.state.value.copy(viewing = com.hushos.app.ui.viewers.Viewing(listOf(asks), 0))
        model.viewModelScope.launch { model.openFromViewer(app, asks, null) }
        eventually("asked") { model.addLinks.running != null }
        model.addLinks.answerRun(model.addLinks.running!!, true)
        eventually("it went") { shadowOf(app).nextStartedActivity != null }
        assertEquals(null, model.state.value.viewing)
    }

    @Suppress("UNCHECKED_CAST")
    private fun stateFlow() = DriveViewModel::class.java.getDeclaredField("_state").apply { isAccessible = true }.get(model) as kotlinx.coroutines.flow.MutableStateFlow<DriveState>

    /* Trips' two files as listed: one that can run, sent through a link, and one HushOS shows itself. */
    private fun runsAndReads(): Pair<Opened, Opened> {
        val setup = server.file(trips, "Setup.exe", "runs".toByteArray(), mapOf("sent-link" to "a link"), mime = "application/x-msdownload")
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 2 }
        return model.state.value.folders.getValue(trips).partition { it.id == setup }.let { it.first.single() to it.second.single() }
    }

    /*
     * A folder that doesn't open here holds a folder one of this account's links is on. Fails if its deletion for good is asked
     * about without the files that wait there, or if files sent elsewhere are counted with it.
     */
    @Test
    fun deletingAFolderThatDoesntOpenCountsWhatWaitsBelowIt() {
        val inbox = server.folder(trips, "Inbox")
        val other = server.folder(server.root, "Other")
        val ws = server.node(trips).workspaceId
        val links = listOf(listOf(server.root, trips, inbox), listOf(server.root, other)).map { path ->
            waitsIn(path.last(), 2, trashed = false).put("workspaceId", ws).put("path", org.json.JSONArray(path))
        }
        server.extraRoutes = { _, segments, _, _ ->
            when (segments) {
                listOf("drive", "capabilities") -> 200 to org.json.JSONObject().put("addLinks", true)
                listOf("drive", "add-links", "waiting", "counts") -> counts(*links.toTypedArray())
                else -> null
            }
        }
        val folder = model.state.value.folders.getValue(server.root).single { it.id == trips }.node
        val asked = model.viewModelScope.async { model.addLinks.lossWith(folder) }
        eventually("counted") { asked.isCompleted }
        assertEquals(listOf(links[0].getString("linkId") to 2u), (asked.getCompleted() as com.hushos.app.ui.sharing.WaitingLoss.Known).told.map { it.linkId to it.files })
    }

    /*
     * A file was opened, then saved here as a new version, and is handed on from a row no listing has drawn again yet: what
     * goes out is the new version, though the old one's copy is still on disk. Fails if a photo whose location was just
     * removed is sent with it.
     */
    @Test
    fun aRowFromBeforeASaveHandsOnWhatWasSaved() {
        servesFiles()
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        val tapped = model.state.value.folders.getValue(trips).single()
        fun sent(): String {
            val asked = model.viewModelScope.async { model.downloadOpened(tapped, quiet = true) }
            eventually("the copy is made") { asked.isCompleted }
            val (_, row) = asked.getCompleted()!!
            return copyOf(row)
        }
        assertEquals("photo", sent())
        val edited = java.io.File.createTempFile("edited", ".txt").apply { writeText("without its location") }
        val saved = model.viewModelScope.async(kotlinx.coroutines.Dispatchers.IO) {
            model.currentVault!!.upload(edited, tapped.name, "text/plain", trips, replacing = tapped)
        }
        eventually("the save landed") { saved.isCompleted }
        saved.getCompleted()
        assertEquals("without its location", sent())

        // Saved by another vault (the upload worker's): this one still holds the row from before, and asks the folder.
        val again = java.io.File.createTempFile("again", ".txt").apply { writeText("without its camera either") }
        val other = model.viewModelScope.async(kotlinx.coroutines.Dispatchers.IO) {
            val worker = Vault(RuntimeEnvironment.getApplication(), model.currentVault!!.api)
            val row = worker.listChildren(trips).single()
            worker.upload(again, row.name, "text/plain", trips, replacing = row)
        }
        eventually("the worker's save landed") { other.isCompleted }
        other.getCompleted()
        assertEquals("without its camera either", sent())
    }

    /*
     * A stopped share still owes a folder its new keys, and the server takes no key change from this version any more. The
     * person is told which folder and what helps, once, and it stays owed. Fails if it is only ever passed over: whoever was
     * stopped keeps the folder's keys, and nobody knows.
     */
    @Test
    fun keysOnlyAnUpdateCanChangeAreSaid() {
        val owed = com.hushos.app.data.vault.PendingRotations.of(RuntimeEnvironment.getApplication())
        owed.add(server.workspace, trips)
        val asked = java.util.concurrent.atomic.AtomicInteger()
        server.extraRoutes = { _, segments, _, _ ->
            if (segments.getOrNull(3) == "rotation" && segments.lastOrNull() == "work") {
                asked.incrementAndGet()
                426 to org.json.JSONObject().put("code", "unsupported").put("message", "Update HushOS to finish this.")
            } else null
        }
        fun finishOwed() {
            val job = DriveViewModel::class.java.getDeclaredMethod("resealIfDue").apply { isAccessible = true }.invoke(model) as kotlinx.coroutines.Job
            eventually("it was tried") { job.isCompleted }
        }
        finishOwed()
        eventually("it is said") { model.state.value.notice != null }
        assertEquals("The keys of “Trips” haven’t changed yet. Update HushOS to finish it.", model.state.value.notice!!.text)
        assertEquals(listOf(server.workspace to trips), owed.all())
        model.dismissNotice()
        val before = asked.get()
        // One the app began by itself may still be running, and only one does at a time: this one then returns without asking.
        eventually("it is tried again") { finishOwed(); asked.get() > before }
        assertEquals(null, model.state.value.notice)
        server.extraRoutes = null
    }

    /*
     * The server refuses the drive as a folder is owed new keys, and serves it again. The app stays open: its syncs change
     * the keys, with nothing opened. Fails if whoever was stopped keeps a key until the app is started another time.
     */
    @Test
    fun owedKeysChangeWithASyncOnceTheDriveIsBack() {
        val owed = com.hushos.app.data.vault.PendingRotations.of(RuntimeEnvironment.getApplication())
        fun sync() {
            val job = model.viewModelScope.launch { model.liveSync() }
            eventually("a sync is over") { job.isCompleted }
        }
        refuseDrive()
        hearRefusal()
        owed.add(server.workspace, trips)
        sync()
        assertEquals(listOf(server.workspace to trips), owed.all())
        val before = server.node(trips).keyEpoch
        server.extraRoutes = null
        eventually("the keys changed") { sync(); owed.all().isEmpty() }
        assertTrue("new keys", server.node(trips).keyEpoch > before)
    }

    /*
     * What stays until it is read says at its end what to do, after a name of any length. Fails if the bar cuts it at three
     * lines, as a passing notice is.
     */
    @Test
    fun aNoticeToBeReadShowsEveryLine() {
        val text = "The keys of “a\nname\nas\nlong\nas\nthis” haven’t changed yet. Update HushOS to finish it."
        fun cut(): Boolean {
            val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
            activity.setContent { com.hushos.app.ui.NoticeBar(model.state.value.notice!!, model) }
            var root: androidx.compose.ui.node.RootForTest? = null
            fun look(view: android.view.View) {
                if (view is androidx.compose.ui.node.RootForTest) root = view
                if (view is android.view.ViewGroup) repeat(view.childCount) { look(view.getChildAt(it)) }
            }
            eventually("it is drawn") { look(activity.window.decorView); root?.semanticsOwner?.unmergedRootSemanticsNode?.children?.isNotEmpty() == true }
            val shown = ArrayList<androidx.compose.ui.text.TextLayoutResult>()
            fun read(node: androidx.compose.ui.semantics.SemanticsNode) {
                node.config.getOrElseNullable(androidx.compose.ui.semantics.SemanticsActions.GetTextLayoutResult) { null }?.action?.invoke(shown)
                node.children.forEach(::read)
            }
            read(root!!.semanticsOwner.unmergedRootSemanticsNode)
            return shown.single { it.layoutInput.text.text == text }.didOverflowHeight
        }
        model.notifyUntilRead(text)
        eventually("it is said") { model.state.value.notice?.text == text }
        assertEquals(false, cut())
        model.dismissNotice()
        model.notify(text)
        eventually("it passes") { model.state.value.notice?.whole == false }
        assertEquals(true, cut())
    }

    private val copies get() = synchronized(server.requests) { server.requests.count { it.startsWith("POST /api/drive/nodes/") && it.endsWith("/copy") } }
    private fun waitingForRoom() = Thread.getAllStackTraces().values.any { stack -> stack.any { it.className.endsWith(".RoomWait") } }

    /* Two files are pasted, and the server has no room for the second yet: as its row says that. */
    private fun pasteThatWaits(into: String) {
        val second = server.file(trips, "Second.txt", "second".toByteArray())
        model.refresh(server.root)
        model.refresh(trips)
        eventually("both are listed") { model.state.value.folders[trips]?.size == 2 && model.state.value.folders[server.root]?.size == 2 }
        val before = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.lastOrNull() == "copy" && segments[2] == second) 503 to org.json.JSONObject().put("code", "unavailable")
                .put("message", "HushOS is making room in this drive.").put("data", org.json.JSONObject().put("retryInSeconds", 600))
            else before?.invoke(method, segments, query, body)
        }
        model.copy(model.state.value.folders[trips]!!.sortedBy { it.id == second })
        model.paste(into)
        eventually("the second waits") { model.state.value.transfers.any { it.makingRoom } }
        assertEquals(2, copies)
    }

    /*
     * A pasted file waits for room, which may take hours. Fails if its row doesn't say so, if the rest of the app counts as busy
     * meanwhile, or if Cancel doesn't end it at once, leave what was copied and say how much that is.
     */
    @Test
    fun aPasteThatWaitsForRoomHoldsNothingUpAndCanBeEnded() {
        val into = server.folder(server.root, "Into")
        pasteThatWaits(into)
        assertEquals("Making room", com.hushos.app.ui.transferHeadline(model.state.value.transfers.filter { !it.done }, offline = false))
        assertFalse(model.state.value.busy)
        // The first one's row would have gone by now, if nothing else were under way.
        shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(5))
        assertEquals(2, model.state.value.transfers.size)
        model.state.value.transfers.single { it.makingRoom }.cancel!!()
        eventually("it ended") { model.state.value.transfers.none { !it.done } && model.state.value.notice != null }
        assertEquals("Stopped. 1 copied", model.state.value.notice!!.text)
        assertFalse(model.state.value.transfers.any { it.failed })
        eventually("what was copied is listed") { model.state.value.folders[into]?.map { it.name } == listOf("Trip.txt") }
        eventually("no row stays") { model.state.value.transfers.isEmpty() }
        assertEquals(2, copies)
    }

    /* A paste waits for room as the person signs out. Fails if it waits on for nobody, or says anything to who comes next. */
    @Test
    fun aPasteThatWaitsEndsWithItsSession() {
        pasteThatWaits(server.folder(server.root, "Into"))
        // Its row says so just before it begins to wait.
        eventually("it waits") { waitingForRoom() }
        model.signOut()
        eventually("it ended") { !waitingForRoom() }
        repeat(20) { main(); Thread.sleep(20) }
        assertEquals(emptyList<String>() to null, model.state.value.transfers.map { it.name } to model.state.value.notice)
        assertEquals(2, copies)
    }

    @Test
    fun aPasteThatWaitsEndsWithTheScreensModel() {
        pasteThatWaits(server.folder(server.root, "Into"))
        model.viewModelScope.cancel()
        eventually("it ended") { !waitingForRoom() }
        assertEquals(2, copies)
    }

    /* Trip.txt and Second.txt are copied into `into`, and while `full` holds, neither fits. Their failed rows, in the order they were pasted. */
    private fun pasteThatDoesntFit(into: String, full: (String) -> Boolean): Set<String> {
        val second = server.file(trips, "Second.txt", "second".toByteArray())
        for (folder in listOf(server.root, trips)) model.refresh(folder)
        eventually("both are listed") { model.state.value.folders[trips]?.size == 2 && model.item(into) != null }
        val before = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.lastOrNull() == "copy" && full(server.record(segments[2]).name)) 402 to org.json.JSONObject().put("code", "quota-exceeded")
                .put("message", "Not enough storage. Free some up or upgrade your plan.")
            else before?.invoke(method, segments, query, body)
        }
        model.copy(model.state.value.folders[trips]!!.sortedBy { it.id == second })
        model.paste(into)
        eventually("neither fits") { model.state.value.transfers.count { it.noRoom } == 2 }
        assertEquals(2, copies)
        return model.state.value.transfers.mapTo(HashSet()) { it.id }
    }

    /*
     * Two pasted files didn't fit. Try again sends both, once though it is pressed twice, and one still doesn't fit; an emptied Trash
     * sends that one. Fails if nothing goes, if one lands twice or elsewhere, or if the one left has no row that says why.
     */
    @Test
    fun whatDidntFitOfAPasteGoesOnOnceThereIsRoom() {
        val into = server.folder(server.root, "Into")
        val full = java.util.concurrent.CopyOnWriteArraySet(listOf("Trip.txt", "Second.txt"))
        val rows = pasteThatDoesntFit(into) { it in full }
        full.remove("Trip.txt")
        model.sendAgain(rows)
        assertTrue("the sheet closes", model.state.value.transfers.none { it.noRoom })
        model.sendAgain(rows)
        eventually("one is left") { copies == 4 && model.state.value.transfers.singleOrNull { it.failed }?.noRoom == true }
        assertEquals("Second.txt", model.state.value.transfers.single { it.failed }.name)
        full.clear()
        val emptying = model.emptyOwnTrash(TrashShown.EVERYTHING, model.state.value.transfers.filter { it.noRoom }.mapTo(HashSet()) { it.id })
        eventually("both are there") { emptying.isCompleted && model.state.value.folders[into]?.map { it.name }?.toSet() == setOf("Trip.txt", "Second.txt") }
        eventually("no row stays") { model.state.value.transfers.isEmpty() }
        assertEquals(listOf("Second.txt", "Trip.txt"), server.children(into).map { server.record(it.id).name }.sorted())
        assertEquals(5, copies)
    }

    /*
     * Two pasted files didn't fit, and the Trash is emptied from Not enough room while more files come in through a link. Fails if either
     * goes while the question is asked again, or after Cancel where nothing was deleted, if the sheet loses them by then, or if they don't
     * go once each when the Trash is empty.
     */
    @Test
    fun whatDidntFitOfAPasteWaitsForTheSecondAnswer() {
        val into = server.folder(server.root, "Into")
        val full = java.util.concurrent.atomic.AtomicBoolean(true)
        val rows = pasteThatDoesntFit(into) { full.get() }
        val folder = server.folder(server.root, "Inbox").also(server::trash)
        val waits = java.util.concurrent.atomic.AtomicInteger(3)
        // How many each batch leaves, having deleted one. None: refused, two more files have come in.
        val batches = listOf(null, 1, null, 0)
        val batch = java.util.concurrent.atomic.AtomicInteger()
        val (link, before) = java.util.UUID.randomUUID().toString() to server.extraRoutes
        server.extraRoutes = { method, parts, query, body ->
            when {
                parts == listOf("drive", "capabilities") -> 200 to org.json.JSONObject().put("addLinks", true)
                parts.takeLast(2) == listOf("waiting", "counts") -> counts(waitsIn(folder, waits.get(), link))
                parts.first() == "drive" && parts.last() == "storage" -> 200 to org.json.JSONObject().put("trashBytes", "12000000").put("trashItems", 12).put("supersededBytes", "0")
                    .put("supersededVersions", 0).put("removableBytes", "0").put("removableUpTo", org.json.JSONObject.NULL).put("trashUpTo", "4711")
                parts.takeLast(2) == listOf("trash", "empty") -> batches[batch.getAndIncrement()]?.let { left -> 200 to org.json.JSONObject().put("purged", 1).put("remaining", left) }
                    ?: filesWaiting(waitsIn(folder, waits.addAndGet(2), link))
                else -> before?.invoke(method, parts, query, body)
            }
        }
        val page = page { val state by model.state.collectAsState(); com.hushos.app.ui.StorageFull(model, state, state.transfers.filter { it.noRoom }) {} }
        fun lost() = com.hushos.app.data.drive.AddLinkWords.lost(waits.get())!!
        for (end in listOf("Cancel", "Empty Trash")) {
            page.press("Empty Trash")
            eventually("$end: asked with the count") { page.named(lost()) != null }
            val first = lost()
            page.press("Empty Trash")
            eventually("$end: asked again with the new count") { lost() != first && page.named(lost()) != null }
            settle()
            assertEquals("$end: nothing goes while it is asked", 2 to rows, copies to model.state.value.transfers.filter { it.noRoom }.mapTo(HashSet()) { it.id })
            if (end != "Cancel") full.set(false)
            page.press(end)
            settle()
            if (end == "Cancel") assertEquals("nothing was deleted, so nothing goes", 2 to rows, copies to model.state.value.transfers.filter { it.noRoom }.mapTo(HashSet()) { it.id })
        }
        eventually("both are there") { model.state.value.folders[into]?.map { it.name }?.toSet() == setOf("Trip.txt", "Second.txt") }
        settle()
        assertEquals("each once, after four batches", 4 to 4, copies to batch.get())
        assertEquals(listOf("Second.txt", "Trip.txt"), server.children(into).map { server.record(it.id).name }.sorted())
    }

    /*
     * Moves within a folder Grace shared, by Move to, back by Undo, and by Cut and Paste, while this phone holds own items by the same ids.
     * Fails if one of them is asked of this person's own drive, or if the file isn't drawn in the folder it is in by then.
     */
    @Test
    fun aMoveInASharedFolderTakesNothingOfTheOwnDrive() {
        server.pinGrace()
        val shared = server.folder(server.graceRoot, "Shared")
        val (from, into) = listOf("From", "Into").map { server.folder(shared, it) }
        val photo = server.file(from, "Photo.jpg", "photo".toByteArray())
        server.shareWithMe(shared)
        val asked = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String>>()
        val before = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.lastOrNull() == "parent") asked.add(body.getString("workspaceId") to body.getString("parentId"))
            before?.invoke(method, segments, query, body)
        }
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        for (folder in listOf(shared, from, into)) { model.refresh(folder); eventually("listed") { model.state.value.folders[folder] != null } }
        val nodes = model.currentVault!!.nodes
        val hers = listOf(photo, from, into).map { nodes.row(server.graceWorkspace, it)!! }
        fun moves(what: String, to: String, go: () -> Unit) {
            for (row in hers) nodes.put(row.copy(node = row.node.copy(workspaceId = server.workspace)), nodes.key(row)!!)
            assertEquals("$what: an id alone finds the own one", server.workspace, model.item(photo)!!.node.workspaceId)
            asked.clear()
            go()
            eventually("$what: asked") { asked.isNotEmpty() }
            settle()
            assertEquals(what, listOf(server.graceWorkspace to to), asked.toList())
            assertEquals(what, to, server.node(photo).parentId)
            eventually("$what: drawn where it is now") { model.state.value.folders[to]?.singleOrNull()?.node?.workspaceId == server.graceWorkspace }
        }
        moves("Move to", into) { model.moveAll(listOf(hers[0]), into, "Into") }
        eventually("it can be undone") { model.state.value.notice?.undo != null }
        moves("Undo", from) { model.state.value.notice!!.undo!!() }
        moves("Paste", into) { model.cut(listOf(nodes.row(server.graceWorkspace, photo)!!)); model.paste(into) }
    }

    /*
     * Somebody else's drive is full, for a copy within it and for one from this person's own files. Fails if the person is sent to make
     * room in their own, if emptying their Trash sends it, or if Retry doesn't, or sends it twice.
     */
    @Test
    fun whatDidntFitSomebodyElsesDriveHasRetry() {
        server.pinGrace()
        val shared = server.folder(server.graceRoot, "Shared")
        val (from, into) = listOf("From", "Into").map { server.folder(shared, it) }
        server.file(from, "Photo.jpg", "photo".toByteArray())
        server.shareWithMe(shared)
        var full = true
        val before = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (full && method == "POST" && (segments.lastOrNull() == "copy" || segments == listOf("drive", "uploads"))) 402 to org.json.JSONObject().put("code", "quota-exceeded").put("message", "Not enough storage.")
            else before?.invoke(method, segments, query, body)
        }
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        for (folder in listOf(shared, from, trips)) { model.refresh(folder); eventually("listed") { model.state.value.folders[folder]?.isNotEmpty() == true } }
        for ((at, source) in listOf(from, trips).withIndex()) {
            full = true
            model.copy(model.state.value.folders[source]!!)
            // The folder is on screen as a key change drops its row: it is still somebody else's.
            model.refresh(into)
            eventually("$at: open") { model.state.value.folders[into] != null }
            model.currentVault!!.nodes.forgetRows()
            model.paste(into)
            eventually("$at: it doesn't fit") { model.state.value.transfers.singleOrNull()?.failed == true }
            val row = model.state.value.transfers.single()
            assertEquals("$at", false to "There isn’t enough room in this shared folder.", row.noRoom to row.message)
            full = false
            val emptying = model.emptyOwnTrash(TrashShown.EVERYTHING, setOf(row.id))
            eventually("$at: emptied") { emptying.isCompleted }
            settle()
            assertEquals("$at", at, server.children(into).size)
            // As after a key change here.
            model.currentVault!!.nodes.forgetRows()
            row.retry!!()
            row.retry()
            eventually("$at: it landed") { server.children(into).size > at && model.state.value.transfers.all { it.done } }
            settle()
            assertEquals("$at: once", at + 1, server.children(into).size)
            assertTrue("$at", model.state.value.transfers.none { it.failed })
            model.clearFinished()
            shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(5))
        }
    }

    /*
     * Move takes a folder into a family's, and a file shared with this person is saved to their own; the drive fills up on the way. Fails
     * if Try again sends nothing, sends it twice, makes the folder a second time, or leaves what moved where it was.
     */
    @Test
    fun aMoveOrASavedCopyThatDidntFitGoesOn() {
        val family = FamilyFixture(server).also { it.storePin(it.pin(listOf(it.r1, it.r2))) }
        model.currentVault!!.memory.generation.incrementAndGet()
        eventually("no check is under way") { model.families.syncing[family.groupId] != true }
        val check = model.viewModelScope.launch { model.families.refreshFamily(family.summary) }
        eventually("the family is checked") { check.isCompleted }
        server.pinGrace()
        val theirs = server.file(server.graceRoot, "Theirs.txt", "theirs".toByteArray())
        server.shareWithMe(theirs)
        server.file(trips, "Second.txt", "second".toByteArray())
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        for (folder in listOf(server.root, trips, family.rootId)) { model.refresh(folder); eventually("listed") { model.state.value.folders[folder]?.isNotEmpty() == true } }
        val shared = model.itemIn(server.graceWorkspace, theirs)!!
        // How many more files fit.
        var fits = 0
        val before = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments == listOf("drive", "uploads") && fits-- <= 0) 402 to org.json.JSONObject().put("code", "quota-exceeded").put("message", "Not enough storage.")
            else before?.invoke(method, segments, query, body)
        }
        fun goesOn(what: String, first: Int, into: String, name: String, go: () -> Unit) {
            fits = first
            go()
            eventually("$what: it doesn't fit") { model.state.value.transfers.singleOrNull()?.noRoom == true }
            val row = setOf(model.state.value.transfers.single().id)
            fits = 9
            // As after a key change here: the rows are read again, the folder's own too.
            model.currentVault!!.nodes.forgetRows()
            model.sendAgain(row)
            model.sendAgain(row)
            eventually("$what: it landed") { model.state.value.transfers.singleOrNull()?.let { it.done && !it.failed } == true }
            settle()
            assertEquals("$what: once", 1, server.children(into).count { server.record(it.id).name == name })
            model.clearFinished()
            shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(5))
        }
        goesOn("Move", 1, family.rootId, "Trips") { model.moveAll(listOf(model.item(trips)!!), family.rootId, "Family") }
        assertEquals(listOf("Second.txt", "Trip.txt"), server.children(server.child(family.rootId, "Trips").id).map { server.record(it.id).name }.sorted())
        assertTrue("the emptied folder", server.node(trips).trashedAt != null)
        goesOn("Saved", 0, server.root, "Theirs.txt") { model.saveCopy(listOf(shared)) }
    }

    /* A paste is refused in words that speak of room, and for something else. Fails if it is sent again by itself or offered to be. */
    @Test
    fun onlyAPasteThatDidntFitGoesAgain() {
        val into = server.folder(server.root, "Into")
        for (folder in listOf(server.root, trips)) model.refresh(folder)
        eventually("listed") { model.state.value.folders[trips]?.size == 1 && model.item(into) != null }
        val before = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.lastOrNull() == "copy") 409 to org.json.JSONObject().put("code", "stale").put("message", "“Quota.xlsx” changed. Not enough storage was asked for.")
            else before?.invoke(method, segments, query, body)
        }
        model.copy(model.state.value.folders[trips]!!)
        model.paste(into)
        eventually("refused") { model.state.value.transfers.singleOrNull()?.failed == true }
        val row = model.state.value.transfers.single()
        assertEquals(false to null, row.noRoom to row.retry)
        model.sendAgain(setOf(row.id))
        settle()
        assertEquals(1, copies)
        // A move's refusal names the file.
        val named = com.hushos.app.data.vault.movedMeanwhile("Quota.xlsx")
        assertEquals(named, com.hushos.app.ui.transferReason(row.copy(message = named)))
    }
}
