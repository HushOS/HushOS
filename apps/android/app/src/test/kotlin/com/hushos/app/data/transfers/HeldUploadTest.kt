package com.hushos.app.data.transfers

import androidx.work.Configuration
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferNotices
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.Vault
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID

/*
 * Files on their way into a folder in Grace's drive, which only the open app sends (TransferQueue.hold, sendHeld): kept over a
 * stop, sent again by the person alone, into that very folder. A stop is another process finding the same disk: its claims gone,
 * a new vault with no share open.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class HeldUploadTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val session get() = Shared.session(app)!!
    private lateinit var shared: String
    private lateinit var inner: String
    private lateinit var other: String

    @Before
    fun signIn() {
        Resumable.pause = {}
        FamilyFixture.signIn(server, "held-upload-test")
        freshMirror()
        shared = server.folder(server.graceRoot, "Trips")
        inner = server.folder(shared, "Lisbon")
        other = server.folder(shared, "Porto")
        server.shareWithMe(shared)
        server.pinGrace()
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build())
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        Reservations.forgetHeld()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun picked() = File(app.cacheDir, "staged/${UUID.randomUUID()}/content").apply { parentFile!!.mkdirs(); writeText("packing list") }

    private fun held(folder: String = inner, drive: String = server.graceWorkspace, over: Pair<String, String>? = null) =
        TransferQueue.hold(app, picked(), "Notes.txt", "text/plain", folder, drive, over?.first, over?.second, session, UUID.randomUUID(), Reservations.generation)

    /* The app starts again: nobody holds the copy, and the queue is looked at as at any start. */
    private fun restarted(): Vault {
        WaitingCopies.forgetClaims()
        TransferQueue.startupSweep(app)
        TransferQueue.goOn(app)
        return Vault.fromShared(app)!!
    }

    private fun rows() = FailedTransfers.of(app).all()
    private fun begun() = synchronized(server.requests) { server.requests.count { it.startsWith("POST") && it.endsWith("drive/uploads") } }

    /*
     * The app stops with one still to go. Fails if the start loses it, sends it by itself or gives it a job, if a sign-out says
     * nothing of it, if its notification offers a Retry no job can do, or if the person's own press doesn't bring it there.
     */
    @Test
    fun aStopLeavesItARowAndOnlyThePersonSendsItAgain() {
        val sent = held()
        assertEquals("not while the app still has it", false, TransferQueue.sweep(app, emptyList<androidx.work.WorkInfo>()))
        val vault = restarted()
        val row = rows().single()
        assertEquals(listOf(sent.id, "Notes.txt", inner, server.graceWorkspace, sent.file), listOf(row.id, row.name, row.folder, row.workspace, row.file))
        assertEquals(1, TransferQueue.unsent(app))
        assertEquals(0 to 0, begun() to WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get().size)
        assertFalse(TransferNotices.canRetry(row))

        assertTrue(TransferQueue.takeHeld(app, row, Reservations.generation))
        assertFalse("a second press", TransferQueue.takeHeld(app, row, Reservations.generation))
        assertEquals("no row beside the one on its way", emptyList<FailedTransfer>(), rows())
        TransferQueue.sendHeld(app, vault, row, null)
        assertEquals(listOf("Notes.txt"), server.children(inner).map { server.record(it.id).name })
        assertEquals(0, TransferQueue.unsent(app))
        assertFalse(File(row.file!!).parentFile!!.exists())
        restarted()
        assertEquals(emptyList<FailedTransfer>(), rows())
    }

    /*
     * A replacement landed and its answer never came. Fails if Retry says for good that the file changed since: it did, to this
     * very version. Nor may it send it again, or call it there while the server doesn't say so.
     */
    @Test
    fun aReplacementThatLandedUnheardIsDoneAtItsRetry() {
        val file = server.file(inner, "Notes.txt", "theirs".toByteArray())
        val version = server.node(file).version!!.id
        val sent = held(over = file to version)
        server.dropReply = { _, path -> path.endsWith("/complete") || path.endsWith("/abort") }
        assertThrows(Exception::class.java) { TransferQueue.sendHeld(app, Vault.fromShared(app)!!, sent, null) }
        val landed = server.node(file).version!!.id
        assertFalse(version == landed)
        val vault = restarted()
        assertThrows(com.hushos.app.data.drive.Unreachable::class.java) { TransferQueue.sendHeld(app, vault, rows().single(), null) }
        assertTrue(File(sent.file!!).isFile)
        server.dropReply = null
        TransferQueue.sendHeld(app, vault, rows().single(), null)
        assertEquals(landed to 1, server.node(file).version!!.id to begun())
        assertEquals(0, TransferQueue.unsent(app))
    }

    /* It landed and its answer never came, then the app stopped. Fails if Retry makes it two, or leaves its copy behind. */
    @Test
    fun oneThatLandedUnheardIsNotSentTwice() {
        val sent = held()
        server.dropReply = { _, path -> path.endsWith("/complete") || path.endsWith("/abort") }
        assertThrows(Exception::class.java) { TransferQueue.sendHeld(app, Vault.fromShared(app)!!, sent, null) }
        TransferQueue.heldStopped(app, sent, "No connection.", Reservations.generation)
        server.dropReply = null
        assertEquals(1, server.children(inner).size)
        val vault = restarted()
        val row = rows().single()
        assertEquals("No connection.", row.reason)
        assertTrue(TransferQueue.takeHeld(app, row, Reservations.generation))
        TransferQueue.sendHeld(app, vault, row, null)
        assertEquals(1, server.children(inner).size)
        assertEquals(1, begun())
        assertEquals(0, TransferQueue.unsent(app))
    }

    /* A folder of this person's own has the id. Fails if the file goes there, whether the one it was picked for is open here or gone. */
    @Test
    fun itNeverGoesIntoAnotherDrivesFolderOfThatId() {
        val own = server.folder(server.root, "Trips")
        val vault = Vault.fromShared(app)!!
        vault.loadWorkspace()
        vault.list(server.root)
        val drive = "0b6c0f4e-0000-4000-8000-00000000beef"
        val sent = held(own, drive)
        assertThrows(NotFound::class.java) { TransferQueue.sendHeld(app, vault, sent, null) }
        assertEquals(0, begun())

        vault.nodes.row(server.workspace, own)!!.let { vault.nodes.put(it.copy(node = it.node.copy(workspaceId = drive)), vault.nodes.key(it)!!) }
        val into = ArrayList<String>()
        server.extraRoutes = { method, path, _, body ->
            if (method == "POST" && path == listOf("drive", "uploads")) { into.add(body.getString("workspaceId")); 500 to org.json.JSONObject().put("message", "No.") } else null
        }
        assertThrows(Exception::class.java) { TransferQueue.sendHeld(app, vault, sent, null) }
        assertEquals(setOf(drive), into.toSet())
        assertTrue(File(sent.file!!).isFile)
    }

    /* Fails if Retry writes over a file that was moved to another folder since, seen there by this phone or not, or over a newer one. */
    @Test
    fun onlyTheFileThePersonSawInThatFolderIsReplaced() {
        for (what in listOf("moved", "moved, seen there", "newer", "neither")) {
            val file = server.file(inner, "Notes.txt", "theirs".toByteArray())
            val version = server.node(file).version!!.id
            val sent = held(over = file to version)
            val vault = Vault.fromShared(app)!!
            vault.mountShares()
            vault.list(shared, server.graceWorkspace)
            vault.list(inner, server.graceWorkspace)
            if (what.startsWith("moved")) server.moveAs(file, other)
            if (what == "moved, seen there") vault.list(other, server.graceWorkspace)
            if (what == "newer") server.newVersion(file, "theirs, later".toByteArray())
            val (before, begun) = server.node(file).version!!.id to begun()
            if (what == "neither") {
                TransferQueue.sendHeld(app, vault, sent, null)
                assertEquals(begun + 1, begun())
                assertFalse(before == server.node(file).version!!.id)
            } else {
                val refused = assertThrows(what, Exception::class.java) { TransferQueue.sendHeld(app, vault, sent, null) }
                assertTrue("$what: $refused", if (what == "newer") refused is Refused else refused is NotFound)
                assertEquals(what, before to begun, server.node(file).version!!.id to begun())
                assertTrue(File(sent.file!!).isFile)
            }
            server.bury(file)
        }
    }
}
