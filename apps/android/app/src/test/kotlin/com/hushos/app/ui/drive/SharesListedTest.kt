package com.hushos.app.ui.drive

import android.os.Looper
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.lifecycle.viewModelScope
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.ShareCopies
import com.hushos.app.data.drive.sealedFolder
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.freshCompose
import com.hushos.app.ui.viewers.ViewerPages
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/*
 * Lists of what Grace shares that overlap, and what one of them says ended: over the real vault and FakeDrive. `first` and
 * `second` are in her folder "In" in "Out", which this phone doesn't know of, and are shared by themselves; "Other" stays shared.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-mdpi")
class SharesListedTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private lateinit var model: DriveViewModel
    private val outer = server.folder(server.graceRoot, "Out")
    private val inside = server.folder(outer, "In")
    private val first = server.file(inside, "First.pdf", "first".toByteArray(), mime = "application/pdf")
    private val second = server.file(inside, "Second.pdf", "second".toByteArray(), mime = "application/pdf")
    private val other = server.folder(server.graceRoot, "Other")

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "shares-listed-test")
        freshMirror()
        freshCompose()
        Offline.clear(app)
        WorkManagerTestInitHelper.initializeTestWorkManager(app)
        server.pinGrace()
        for (id in listOf(first, second, other)) server.shareWithMe(id)
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        eventually("the drive is open") { model.state.value.rootId != null }
        list()
        assertEquals(3, model.state.value.shares?.size)
    }

    @After
    fun close() {
        server.beforeAnswer = null
        model.viewModelScope.cancel()
        server.close()
    }

    private fun main() = shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(20))

    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 20_000
        while (true) {
            main()
            if (check()) return
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} ${model.state.value.error} ${model.foldersOnScreen?.folders?.map { it.item.name }}")
            Thread.sleep(20)
        }
    }

    private fun over(job: Job) {
        eventually("it is over") { job.isCompleted }
        settled()
    }
    private fun settled() = repeat(30) { main(); Thread.sleep(20) }

    /* The shares are listed, and what follows from the list is over. */
    private fun list() = over(model.refreshShares())

    /* Holds the first answer to a request `at` picks, until `answer` is counted down; `asked` is once it came. */
    private class Held(val asked: CountDownLatch = CountDownLatch(1), val answer: CountDownLatch = CountDownLatch(1))
    private fun holding(at: (String) -> Boolean): Held {
        val held = Held()
        val once = AtomicBoolean()
        server.beforeAnswer = { _, path -> if (at(path) && once.compareAndSet(false, true)) { held.asked.countDown(); held.answer.await(60, TimeUnit.SECONDS) } }
        return held
    }

    /* The server says no to these of Grace's items, and to the versions of them this phone knows, while `now` does. */
    private fun refuse(vararg ids: String, now: () -> Boolean = { true }) {
        val versions = ids.mapNotNull { model.currentVault?.item(server.graceWorkspace, it)?.node?.currentVersion?.id }
        server.extraRoutes = { method, path, _, _ ->
            val refused = path.size == 4 && (path[1] == "nodes" && path[2] in ids || path[1] == "versions" && path[2] in versions)
            if (method == "GET" && refused && now()) 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.") else null
        }
    }

    /* The folders of the Files tab, as BrowseScreen keeps them (rememberFolders), without what it draws. */
    private fun files(): androidx.activity.ComponentActivity {
        val activity = Robolectric.buildActivity(androidx.activity.ComponentActivity::class.java).setup().get()
        activity.setContent {
            val state by produceState(model.state.value) { model.state.collect { value = it } }
            rememberFolders(model, state, null, null)
        }
        eventually("Files is on screen") { model.foldersOnScreen != null }
        return activity
    }
    /* A link to a folder, as BrowseScreen follows one. */
    private fun follow(id: String) {
        model.viewModelScope.launch {
            model.follow("files:$id")
            model.foldersOnScreen!!.show(model.linkedPlace(model.state.value.following!!)!!.folders)
        }
    }
    private fun opened() = model.foldersOnScreen!!.folders.map { it.place.nodeId }

    private fun row(id: String): Opened = model.currentVault!!.item(server.graceWorkspace, id)!!
    private fun open(vararg ids: String) = model.showViewer(row(ids.first()), ids.map(::row))

    /* A copy of `id` as opening it leaves it. */
    private fun copied(id: String): File =
        File(ShareCopies.folder(app.cacheDir, server.graceWorkspace)!!, id).apply { mkdirs(); File(this, "copy").writeText("x") }

    private fun keeping(keep: (com.hushos.app.data.vault.Vault) -> Unit) {
        val vault = model.currentVault!!
        kotlinx.coroutines.runBlocking(kotlinx.coroutines.Dispatchers.IO) { keep(vault) }
    }
    private fun kept(id: String): Offline.Entry {
        val row = row(id)
        keeping { it.keepDownloaded(row) }
        model.refreshOffline()
        eventually("kept") { model.state.value.offline.any { it.id == id } }
        return Offline.entry(app, Offline.Key(row.id, row.node.workspaceId))!!
    }

    /*
     * Two lists overlap, and the one asked for first is answered last, as the server had it before Grace stopped sharing one
     * file and replaced the other. Fails if it puts the ended share back, which nothing would then close or remove, or if the
     * vault takes the older version in, which a tap would then open.
     */
    @Test
    fun aListOvertakenByALaterOneIsDropped() {
        val held = holding { it == "drive/shares/received" }
        val slow = model.refreshShares()
        eventually("the first is asked") { held.asked.count == 0L }
        server.stopSharingWithMe(first)
        val old = row(second).node.currentVersion!!.id
        server.newVersion(second, "second, again".toByteArray())
        list()
        val new = row(second).node.currentVersion!!.id
        assertNotEquals(old, new)
        assertEquals(setOf(second, other), model.state.value.shares?.map { it.share.node.id }?.toSet())
        server.shareWithMe(first)
        server.restore(second, 1)
        held.answer.countDown()
        over(slow)
        assertEquals(new, row(second).node.currentVersion!!.id)
        assertEquals(setOf(second, other), model.state.value.shares?.map { it.share.node.id }?.toSet())
    }

    /*
     * The second file's own share ends, and it is swiped to: while the server is asked whether anything else reaches it, Grace
     * shares the folder above, and the next list says so of a file opened again meanwhile. Fails if the late "no", from before
     * that, closes it, or takes the copy that wasn't there then.
     */
    @Test
    fun anAnswerFromBeforeANewShareChangesNothing() {
        open(first, second)
        server.stopSharingWithMe(second)
        list()
        val held = holding { it == "drive/nodes/$second/versions" }
        // The question asks twice; asked again, the server finds the folder above shared.
        val times = AtomicInteger()
        refuse(second) { times.incrementAndGet() <= 2 }
        model.viewerShows(model.state.value.viewing!!.token, ViewerPages.key(row(second)))
        eventually("the server is asked") { held.asked.count == 0L }
        val copy = copied(second)
        server.shareWithMe(outer)
        list()
        assertNotNull(model.state.value.viewing)

        held.answer.countDown()
        eventually("it is asked again") { times.get() > 2 }
        settled()
        assertNotNull(model.state.value.viewing)
        assertTrue(copy.exists())
        assertNull(model.state.value.notice)
    }

    /*
     * The server takes longer to say that a kept file's share ended than the shares are listed again. Fails if each new list
     * begins the question anew, so that the copy never goes; or if a list waits for the answer.
     */
    @Test
    fun aSlowAnswerCountsThoughListsComeFaster() {
        val entry = kept(first)
        server.stopSharingWithMe(first)
        refuse(first)
        // The first question is held, then answered (it asks twice); no later one is.
        val held = Held()
        val times = AtomicInteger()
        server.beforeAnswer = { _, path ->
            if (path == "drive/nodes/$first/versions") when (times.incrementAndGet()) {
                1 -> { held.asked.countDown(); held.answer.await(20, TimeUnit.SECONDS) }
                2 -> Unit
                else -> throw IOException("no answer")
            }
        }
        list()
        eventually("the server is asked") { held.asked.count == 0L }
        repeat(3) {
            val before = model.state.value.sharesSeen
            list()
            assertTrue("the list waits for the answer", model.state.value.sharesSeen > before)
        }
        assertTrue(Offline.isKept(app, entry.key))
        held.answer.countDown()
        eventually("the copy went") { !Offline.isKept(app, entry.key) }
        eventually("it is told of") { model.state.value.notice?.text == "“First.pdf” is no longer shared with you, so this phone removed it." }
    }

    /*
     * A kept file's share ends and the disk doesn't let go of its copy. Fails if the app says that the phone removed it, if it
     * is off the list with its copy still here, or if the next list leaves it.
     */
    @Test
    fun aCopyThatCantGoIsntSaidToBeGone() {
        val entry = kept(first)
        val version = Offline.sealedFolder(app, entry)
        for (id in listOf(first, second, other)) server.stopSharingWithMe(id)
        assertTrue(version.setWritable(false))
        try {
            list()
            assertTrue(Offline.isKept(app, entry.key))
            assertNull(model.state.value.notice)
        } finally { version.setWritable(true) }
        list()
        assertFalse(Offline.isKept(app, entry.key))
        assertEquals("“First.pdf” is no longer shared with you, so this phone removed it.", model.state.value.notice?.text)
    }

    /*
     * One question never comes back. Fails if anything else waits for it: a new share in Shared, the end of another kept file,
     * or what needs no question at all, once Grace shares nothing any more.
     */
    @Test
    fun aQuestionThatNeverComesBackHoldsNothingUp() {
        val both = listOf(kept(first), kept(second))
        for (id in listOf(first, second)) server.stopSharingWithMe(id)
        refuse(first, second)
        // Whichever is asked about first.
        val held = holding { it == "drive/nodes/$first/versions" || it == "drive/nodes/$second/versions" }
        list()
        eventually("the server is asked") { held.asked.count == 0L }
        eventually("the other's copy went") { both.count { Offline.isKept(app, it.key) } == 1 }
        val stuck = both.single { Offline.isKept(app, it.key) }
        val added = server.folder(server.graceRoot, "New")
        server.shareWithMe(added)
        list()
        assertEquals(setOf(other, added), model.state.value.shares?.map { it.share.node.id }?.toSet())
        assertTrue("nothing said it ended", Offline.isKept(app, stuck.key))

        for (id in listOf(other, added)) server.stopSharingWithMe(id)
        list()
        assertEquals(1L, held.answer.count)
        assertFalse(Offline.isKept(app, stuck.key))
        held.answer.countDown()
    }

    /*
     * The app ends while the server is asked about a kept file whose share ended. Fails if the next opening of the vault, whose
     * first list has nothing before it, leaves the copy here.
     */
    @Test
    fun whatWasCutOffIsDoneAtTheNextOpening() {
        val entry = kept(first)
        server.stopSharingWithMe(first)
        refuse(first)
        val held = holding { it == "drive/nodes/$first/versions" }
        list()
        eventually("the server is asked") { held.asked.count == 0L }
        model.viewModelScope.cancel()
        held.answer.countDown()
        settled()
        assertTrue(Offline.isKept(app, entry.key))

        model = DriveViewModel(app)
        eventually("the vault is open again") { model.state.value.gate == Gate.SIGNED_IN }
        list()
        eventually("the copy went") { !Offline.isKept(app, entry.key) }
        eventually("it is told of") { model.state.value.notice?.text == "“First.pdf” is no longer shared with you, so this phone removed it." }
    }

    /*
     * A list is on its way into the vault and the settings it reads never come. Fails if the next one, asked for later, waits
     * for it: Shared would stand still.
     */
    @Test
    fun aListStuckOnItsWayInHoldsNoLaterOneUp() {
        val held = holding { it == "auth/settings" }
        val stuck = model.refreshShares()
        eventually("the settings are asked for") { held.asked.count == 0L }
        server.stopSharingWithMe(first)
        list()
        assertEquals(1L, held.answer.count)
        assertEquals(setOf(second, other), model.state.value.shares?.map { it.share.node.id }?.toSet())
        held.answer.countDown()
        over(stuck)
        assertEquals(setOf(second, other), model.state.value.shares?.map { it.share.node.id }?.toSet())
    }

    /* A file opened from Shared, then kept, and open from On this phone when it ends. Fails if the copy its first opening left stays. */
    @Test
    fun theCopyOpenedBeforeAFileWasKeptGoesWithIt() {
        val copy = copied(first)
        val entry = kept(first)
        assertTrue(model.showKeptViewer(entry, listOf(entry)))
        server.stopSharingWithMe(first)
        server.bury(first)
        list()
        assertNull(model.state.value.viewing)
        assertFalse(Offline.isKept(app, entry.key))
        assertFalse(copy.exists())
    }

    /*
     * A kept file is open from Shared when it ends, and once its copy went the server can't be asked any more. Fails if the
     * viewer waits for an answer of its own and stays, or if the end is told of twice.
     */
    @Test
    fun aKeptFileOpenFromSharedClosesAsItsCopyGoes() {
        val entry = kept(first)
        open(first)
        server.beforeAnswer = { _, path -> if (path.startsWith("drive/nodes/$first/") && !Offline.isKept(app, entry.key)) throw IOException("no answer") }
        server.stopSharingWithMe(first)
        server.bury(first)
        list()
        assertNull(model.state.value.viewing)
        assertEquals("“First.pdf” is no longer shared with you, so this phone removed it.", model.state.value.notice?.text)
        model.dismissNotice()
        main()
        assertNull(model.state.value.notice)
    }

    /*
     * A folder is kept and open, and so is a file in it that is shared by itself. The folder's share ends. Fails if the file
     * closes with the folder's copies, if the folder stays, or if the end is told of twice: by the folder and by the removal.
     */
    @Test
    fun aFileSharedByItselfStaysWhenItsKeptFolderGoes() {
        server.shareWithMe(inside)
        list()
        model.refresh(inside)
        eventually("the folder is listed") { model.state.value.folders[inside]?.size == 2 }
        val folder = row(inside)
        keeping { it.keepFolder(folder, shareRoot = inside) }
        assertEquals(setOf(first, second), Offline.entries(app).map { it.id }.toSet())
        model.refreshOffline()
        val screen = files()
        follow(inside)
        eventually("the folder is open") { opened() == listOf(inside) }
        open(first)
        server.stopSharingWithMe(inside)
        refuse(inside)
        list()
        assertTrue(Offline.folders(app).isEmpty())
        assertNotNull("the file is still shared", model.state.value.viewing)
        assertEquals("“In” is no longer shared with you, so this phone removed it.", model.state.value.notice?.text)
        model.closeViewer()
        eventually("the folder closed") { opened().isEmpty() }
        model.dismissNotice()
        main()
        assertNull(model.state.value.notice)
        screen.finish()
    }

    /*
     * Files shows a folder of Grace's that a link led to, and a folder in it. Both shares end while the inner one is open by
     * its own: it stays while that one lasts, and Back finds the outer one ended. Fails if Files, or a folder come back to,
     * goes on showing names that are no longer shared; or if a folder of one's own is closed too.
     */
    @Test
    fun aLinkedFolderInFilesClosesAndSoDoesTheOneBackComesTo() {
        val sub = server.folder(other, "Sub")
        server.shareWithMe(sub)
        list()
        val screen = files()
        follow(sub)
        eventually("the folder is open") { opened() == listOf(other, sub) }
        server.stopSharingWithMe(other)
        refuse(other)
        list()
        assertEquals("shared by itself", listOf(other, sub), opened())
        assertNull(model.state.value.notice)

        model.foldersOnScreen!!.back()
        eventually("the one under it closed") { opened().isEmpty() }
        assertEquals("“Other” is no longer shared with you.", model.state.value.notice?.text)
        model.dismissNotice()

        follow(sub)
        eventually("the folder is open again") { opened().lastOrNull() == sub }
        server.stopSharingWithMe(sub)
        refuse(other, sub)
        list()
        eventually("it closed") { opened().isEmpty() }
        assertEquals("“Sub” is no longer shared with you.", model.state.value.notice?.text)

        val mine = server.folder(server.root, "Mine")
        eventually("my folder is here") { model.viewModelScope.launch { model.liveSync() }; model.item(mine) != null }
        follow(mine)
        eventually("my folder is open") { opened() == listOf(mine) }
        for (id in listOf(first, second)) server.stopSharingWithMe(id)
        list()
        assertEquals(listOf(mine), opened())
        screen.finish()
    }

    /* A folder found again after a restart, its share having ended meanwhile. Fails if it isn't known to be out of a share any more. */
    @Test
    fun aFolderFoundAgainKnowsItsShare() {
        val stack = FolderStack(model::openedThrough).apply { open(row(other)) }
        val saved = stack.folders.single().saved()
        val item = row(other)
        for (id in listOf(first, second, other)) server.stopSharingWithMe(id)
        list()
        val again = FolderStack(model::openedThrough).apply { reopen(item, SavedFolder(saved)) }
        model.foldersOnScreen = again
        list()
        assertEquals(ShareCopies.Place(server.graceWorkspace, other), again.top?.through)
        assertEquals(true, again.top?.ended)
    }

    /* A file shared by itself is tapped in Shared, with nothing else open, after its share ended. Fails if the shares aren't asked for then. */
    @Test
    fun aRefusedFileAsksForTheSharesWhateverIsOnScreen() {
        val item = row(first)
        server.stopSharingWithMe(first)
        refuse(first)
        val job = model.viewModelScope.launch { model.downloadOpened(item) }
        eventually("it is refused") { job.isCompleted }
        eventually("the shares were asked for") { model.state.value.shares?.map { it.share.node.id }?.toSet() == setOf(second, other) }
    }
}
