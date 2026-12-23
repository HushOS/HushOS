package com.hushos.app.ui.drive

import android.os.Looper
import androidx.lifecycle.viewModelScope
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.ShareCopies
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.freshCompose
import com.hushos.app.ui.viewers.ViewerPages
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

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
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} ${model.state.value.error}")
            Thread.sleep(20)
        }
    }

    private fun over(job: Job) {
        eventually("it is over") { job.isCompleted }
        repeat(30) { main(); Thread.sleep(20) }
    }

    /* The shares are listed, and what follows from the list is over. */
    private fun list() = over(model.refreshShares())

    private fun row(id: String): Opened = model.currentVault!!.item(server.graceWorkspace, id)!!
    private fun open(vararg ids: String) = model.showViewer(row(ids.first()), ids.map(::row))

    /* A copy of `id` as opening it leaves it. */
    private fun copied(id: String): File =
        File(ShareCopies.folder(app.cacheDir, server.graceWorkspace)!!, id).apply { mkdirs(); File(this, "copy").writeText("x") }

    private fun kept(id: String): Offline.Entry {
        val row = row(id)
        val key = Offline.Key(row.id, row.node.workspaceId)
        File(Offline.versionFolder(app, key, row.node.currentVersion!!.id)!!.apply { mkdirs() }, row.name).writeText("x")
        Offline.remember(app, row)
        model.refreshOffline()
        eventually("kept") { model.state.value.offline.any { it.id == id } }
        return Offline.entry(app, key)!!
    }

    /*
     * Two lists overlap, and the one asked for first is answered last, as the server had it before Grace stopped sharing the
     * file. Fails if it puts the ended share back, which nothing would then close or remove.
     */
    @Test
    fun aListOvertakenByALaterOneIsDropped() {
        val (asked, answer) = CountDownLatch(1) to CountDownLatch(1)
        val once = AtomicBoolean()
        server.beforeAnswer = { _, path -> if (path == "drive/shares" && once.compareAndSet(false, true)) { asked.countDown(); answer.await(20, TimeUnit.SECONDS) } }
        val slow = model.refreshShares()
        eventually("the first is asked") { asked.count == 0L }
        server.stopSharingWithMe(first)
        list()
        assertEquals(setOf(second, other), model.state.value.shares?.map { it.share.node.id }?.toSet())
        server.shareWithMe(first)
        answer.countDown()
        over(slow)
        assertEquals(setOf(second, other), model.state.value.shares?.map { it.share.node.id }?.toSet())
    }

    /*
     * The second file's own share ends, and it is swiped to: while the server is asked whether anything else reaches it, Grace
     * shares the folder above, and the next list says so of a file opened again meanwhile. Fails if the late "no" about the list
     * before closes it, or takes the copy that wasn't there then.
     */
    @Test
    fun anAnswerAboutAnEarlierListChangesNothing() {
        open(first, second)
        server.stopSharingWithMe(second)
        list()
        val (asked, answer) = CountDownLatch(1) to CountDownLatch(1)
        val once = AtomicBoolean()
        server.beforeAnswer = { _, path ->
            if (path == "drive/nodes/$second/versions" && once.compareAndSet(false, true)) { asked.countDown(); answer.await(20, TimeUnit.SECONDS) }
        }
        server.extraRoutes = { method, path, _, _ ->
            if (method == "GET" && path == listOf("drive", "nodes", second, "versions") && answer.count == 0L)
                404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.") else null
        }
        model.viewerShows(model.state.value.viewing!!.token, ViewerPages.key(row(second)))
        eventually("the server is asked") { asked.count == 0L }
        val copy = copied(second)
        server.shareWithMe(outer)
        list()
        assertNotNull(model.state.value.viewing)

        val before = synchronized(server.requests) { server.requests.size }
        answer.countDown()
        eventually("it is answered") { synchronized(server.requests) { server.requests.size } >= before + 4 }
        repeat(30) { main(); Thread.sleep(20) }
        assertNotNull(model.state.value.viewing)
        assertTrue(copy.exists())
        assertNull(model.state.value.notice)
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
}
