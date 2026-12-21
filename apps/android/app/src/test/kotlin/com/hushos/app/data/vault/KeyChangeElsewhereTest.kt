package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.KeyChangeWaits
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.platform.Problems
import com.hushos.core.deviceRemember
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
 * A key change in this person's own drive that someone else is walking (the web, another phone): an upload the server refuses
 * for it (409 `rotating`) waits it out and goes under the key it gave the folder, in true words while it waits; and a walk of
 * this phone's whose batch finds the change already ended there (404, or no answer) owes nothing more. Through the real Vault,
 * DriveApi and upload run against FakeDrive, as the hand check of #674 found them on a device.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class KeyChangeElsewhereTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private val context: Context get() = RuntimeEnvironment.getApplication()
    private lateinit var plansId: String
    private lateinit var planId: String

    @Before
    fun signIn() {
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences("key-change-elsewhere-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        vault.listChildren(server.root)
        plansId = server.folder(server.root, "Plans")
        planId = server.file(plansId, "plan.md", ByteArray(64) { 1 })
        vault.listChildren(server.root)
        vault.listChildren(plansId)
    }

    @After
    fun close() = server.close()

    private val rotating get() = 409 to JSONObject().put("code", "rotating").put("message", Problems.KEY_CHANGE)

    /*
     * The first begin is refused while another device walks the folder's key change, which ends meanwhile: the upload waits,
     * the row says a key change is being finished, and it goes under the folder's new key. Fails if a personal drive's upload
     * fails at the first `rotating`, or is sealed again under the key it had before (refused as stale until it gives up).
     */
    @Test
    fun anUploadRefusedForAKeyChangeWaitsAndGoesUnderTheNewKey() {
        var refused = 0
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "uploads") && refused == 0) {
                refused++
                server.startRun(plansId, server.node(plansId).keyEpoch + 1)
                server.finishedElsewhere(plansId)
                rotating
            } else null
        }
        val waits = KeyChangeWaits.of(context)
        var clock = 1_000_000L
        var waited = 0
        val file = File(context.cacheDir, "late.txt").apply { writeText("marker-late") }
        val landed = TransferQueue.runUpload(context, vault, "job", file, "late.txt", "text/plain", plansId, null, null, waits,
            pause = { clock += 60_000L }, waiting = { waited++ }, progress = {}, now = { clock })
        assertEquals(1, refused)
        assertTrue("the row never said it waits", waited > 0)
        assertNotNull("the wait wasn't noted for the row", waits.since("job"))
        assertEquals(server.node(plansId).keyEpoch, server.node(landed.id).parentKeyEpoch)
        assertEquals("late.txt", server.record(landed.id).name)
    }

    /* A new version waits the same way, and goes under the file's new key. Fails if it is begun again under the key it had. */
    @Test
    fun aNewVersionRefusedForAKeyChangeWaitsAndGoes() {
        var refused = 0
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "uploads") && refused == 0) {
                refused++
                server.startRun(plansId, server.node(plansId).keyEpoch + 1)
                server.finishedElsewhere(plansId)
                rotating
            } else null
        }
        var clock = 1_000_000L
        val file = File(context.cacheDir, "plan.md").apply { writeText("marker-plan-two") }
        val landed = TransferQueue.runUpload(context, vault, "job", file, "plan.md", "text/plain", plansId, planId, null, KeyChangeWaits.of(context),
            pause = { clock += 60_000L }, waiting = {}, progress = {}, now = { clock })
        assertEquals(1, refused)
        assertEquals(planId, landed.id)
        assertEquals("plan.md", server.record(planId).name)
    }

    /* Waited half an hour, it fails in words that say what it waited for, never that something was changed elsewhere. */
    @Test
    fun anUploadThatWaitsTooLongSaysWhy() {
        server.extraRoutes = { method, segments, _, _ -> if (method == "POST" && segments == listOf("drive", "uploads")) rotating else null }
        var clock = 1_000_000L
        val file = File(context.cacheDir, "late.txt").apply { writeText("marker-late") }
        val error = assertThrows(Exception::class.java) {
            TransferQueue.runUpload(context, vault, "job", file, "late.txt", "text/plain", plansId, null, null, KeyChangeWaits.of(context),
                pause = { clock += 60_000L }, waiting = {}, progress = {}, now = { clock })
        }
        assertEquals(FamilyUploads.GAVE_UP_OWN, Problems.of(error).body)
    }

    /* A move or a new folder the server refuses for a key change says so. Fails if it says it was changed somewhere else. */
    @Test
    fun aWriteRefusedForAKeyChangeSaysSo() {
        server.extraRoutes = { method, segments, _, _ -> if (method == "POST" && segments.firstOrNull() == "drive" && segments.lastOrNull() == "folders") rotating else null }
        val error = assertThrows(ApiError::class.java) { vault.createFolder(plansId, "Inside") }
        assertEquals("Keys are being changed", Problems.of(error).title)
        assertEquals(Problems.KEY_CHANGE, Problems.of(error).body)
    }

    /* This phone's first batch: `answer` (null: as the server would), its reply lost when `unanswered`. */
    private fun ownChange(unanswered: Boolean, answer: () -> Pair<Int, JSONObject>?) {
        var sent = 0
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "nodes", plansId, "rotation", "nodes") && sent++ == 0) answer() else null
        }
        var dropped = 0
        if (unanswered) server.dropReply = { method, path -> method == "POST" && path.endsWith("/rotation/nodes") && dropped++ == 0 }
    }

    /*
     * This phone's key change after a stop: its first batch finds the change already ended by another device (404, or the
     * answer lost after the other device ended it). It is ended here too: owed no more, nothing said, and no new change at
     * the next launch. Fails if the phone keeps it owed and walks every key again.
     */
    private fun endedElsewhere(unanswered: Boolean) {
        val owed = PendingRotations.of(context)
        owed.add(server.workspace, plansId)
        ownChange(unanswered) {
            server.finishedElsewhere(plansId)
            if (unanswered) null else 404 to JSONObject().put("code", "not-found").put("message", "No key change is running.")
        }
        val item = vault.item(plansId)!!
        vault.rotate(item)
        val target = server.rotationTarget(plansId)
        assertNull("still owed", owed.entry(server.workspace, plansId))
        assertTrue(!vault.keysOwed(item))
        assertEquals(0, vault.finishRotations())
        assertEquals("another key change was started", target, server.rotationTarget(plansId))
    }

    @Test fun aChangeEndedElsewhereIsNotOwedAfterA404() = endedElsewhere(unanswered = false)
    @Test fun aChangeEndedElsewhereIsNotOwedAfterNoAnswer() = endedElsewhere(unanswered = true)

    /* The batch lands and its answer is lost while the change still runs: it stays owed, to be finished later. Fails if no answer is taken for an end. */
    @Test
    fun aChangeStillRunningAfterNoAnswerStaysOwed() {
        val owed = PendingRotations.of(context)
        owed.add(server.workspace, plansId)
        ownChange(unanswered = true) { null }
        assertThrows(Unreachable::class.java) { vault.rotate(vault.item(plansId)!!) }
        assertNotNull(owed.entry(server.workspace, plansId))
    }
}
