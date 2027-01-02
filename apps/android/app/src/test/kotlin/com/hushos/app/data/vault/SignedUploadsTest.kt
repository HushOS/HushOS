package com.hushos.app.data.vault

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.core.CoreException
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList

/* Files sent in content suite 4, by an account with version 3 keys, through the real vault and core against FakeDrive. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SignedUploadsTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val rename = Reservations.rename
    private val pause = Resumable.pause

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "signed-uploads-test")
        freshMirror()
        Resumable.pause = {}
        server.upgradeMyKeys()
        server.contentSuites = listOf(3, 4)
    }

    @After
    fun close() {
        Reservations.rename = rename
        Resumable.pause = pause
        server.close()
    }

    private val vault by lazy { Vault.fromShared(app)!!.also { it.listChildren(server.root) } }
    private fun file(size: Int) = File(app.cacheDir, "signed-${System.nanoTime()}.bin").apply { writeBytes(ByteArray(size) { (it * 31).toByte() }) }
    private fun send(file: File, job: String = "a-job") = vault.upload(file, "Notes.bin", null, server.root, null, job = job)
    private fun files() = server.children(server.root).filter { it.kind == "file" }
    private fun begins() = server.requests.count { it == "POST /api/drive/uploads" }

    /* A file of one part, and one of three: each is a file in suite 4, its parts taken by the store only as they were told of. */
    @Test
    fun aNewFileIsWrittenInSuiteFour() {
        for (size in listOf(5, (16 shl 20) + 5)) {
            val made = send(file(size), job = "job-$size")
            assertEquals(4u, server.node(made.id).version!!.suite)
        }
        assertEquals(2, files().size)
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app).filter { !it.landed })
    }

    /* The completion's answer never comes, and the server finishes the file by itself: the next try finds it there. */
    @Test
    fun oneThatLandedUnheardIsNotSentAgain() {
        server.dropReply = { _, path -> path.endsWith("/complete") }
        val file = file(5)
        assertThrows(Exception::class.java) { send(file) }
        server.dropReply = null
        assertThrows(Reservations.Landed::class.java) { send(file) }
        assertEquals(1, files().size)
        assertEquals(1, begins())
    }

    /* Signed, finished by the server and deleted for good since: nothing sends it again without the person. */
    @Test
    fun oneThatMayHaveBeenAFileIsNotSentAgain() {
        server.storeStatus = { method, _ -> if (method == "PUT") 503 else null }
        val cancels = CopyOnWriteArrayList<String>()
        server.dropReply = { _, path -> path.endsWith("/abort").also { if (it) cancels.add(path) } }
        val file = file(5)
        assertThrows(Exception::class.java) { send(file) }
        server.storeStatus = null
        server.dropReply = null
        server.forgetUploads()
        assertThrows(Reservations.Unsure::class.java) { send(file) }
        assertEquals(1, begins())
        assertEquals(0, files().size)
    }

    /* Where the phone can't write down that the file may be there, the signature doesn't leave it. */
    @Test
    fun nothingIsSignedThatCantBeNoted() {
        val signed = CopyOnWriteArrayList<JSONObject>()
        val unsigned = CopyOnWriteArrayList<JSONObject>()
        server.extraRoutes = { method, segments, _, body ->
            if (method == "POST" && segments.lastOrNull() == "parts") {
                (if (body.has("versionSignature")) signed else unsigned).add(body)
                // The disk is full from the second part on.
                Reservations.rename = { _, _ -> false }
            }
            null
        }
        assertThrows(Exception::class.java) { send(file((16 shl 20) + 5)) }
        assertEquals(1, unsigned.size)
        assertEquals(0, signed.size)
        assertEquals(0, server.finishSigned())
        assertEquals(0, files().size)
    }

    /* Version 3 keys at a server that doesn't take suite 4, or can't be asked: nothing is sent, in no suite. */
    @Test
    fun itNeverFallsBackToSuiteThree() {
        server.contentSuites = listOf(3)
        assertThrows(CoreException::class.java) { send(file(5)) }
        server.contentSuites = null
        assertThrows(CoreException::class.java) { send(file(5)) }
        server.beforeAnswer = { _, path -> if (path.endsWith("/capabilities")) throw java.io.IOException("No line.") }
        assertThrows(Unreachable::class.java) { send(file(5)) }
        assertTrue(files().isEmpty() && begins() == 0)
    }
}
