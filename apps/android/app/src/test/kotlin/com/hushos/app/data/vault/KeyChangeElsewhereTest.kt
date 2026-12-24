package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.freshMirror
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.transfers.JobStopped
import com.hushos.app.data.transfers.SaveRecord
import com.hushos.core.VersionContext
import com.hushos.core.base64urlDecode
import com.hushos.core.deviceRemember
import com.hushos.core.versionOpen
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
        freshMirror()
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
    fun close() {
        freshMirror()
        server.close()
    }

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
        val record = record("job")
        var clock = 1_000_000L
        var waited = 0
        val file = File(context.cacheDir, "late.txt").apply { writeText("marker-late") }
        val landed = TransferQueue.runUpload(context, vault, "job", file, "late.txt", "text/plain", plansId, null, null, record,
            pause = { clock += 60_000L }, waiting = { waited++ }, progress = {}, now = { clock })
        assertEquals(1, refused)
        assertTrue("the row never said it waits", waited > 0)
        assertNotNull("the wait wasn't noted for the row", record("job").keyChangeSince)
        assertEquals(server.node(plansId).keyEpoch, server.node(landed.id).parentKeyEpoch)
        assertEquals("late.txt", server.record(landed.id).name)
    }

    /*
     * The first begin refused as another device's key change runs through Plans, which has ended by the next try: everything
     * under it is under a new key by then. `meanwhile` is what else that device did before the next try.
     */
    private fun keyChangeAtTheFirstBegin(meanwhile: () -> Unit = {}): () -> Int {
        var begun = 0
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "uploads") && begun++ == 0) {
                server.startRun(plansId, maxOf(server.node(plansId).keyEpoch, server.node(planId).keyEpoch) + 1)
                server.finishedElsewhere(plansId)
                meanwhile()
                rotating
            } else null
        }
        return { begun }
    }

    private var clock = 1_000_000L

    /* plan.md replaced as its queued job does, `chosen` the version the person chose to replace. */
    private fun replacePlan(chosen: String?, vault: Vault = this.vault, job: String = "job", pause: (Long) -> Unit = { clock += 60_000L }) =
        TransferQueue.runUpload(context, vault, job, File(context.cacheDir, "plan.md").apply { writeText("marker-plan-two") }, "plan.md", "text/plain", plansId, planId, null,
            record(job, chosen), pause = pause, waiting = {}, progress = {}, now = { clock })

    /* What the job keeps of itself on disk (SaveRecord), read again at each run. */
    private fun record(job: String, chosen: String? = null) = SaveRecord(File(context.cacheDir, "$job.save"), chosen)

    private fun current(id: String) = server.node(id).version!!.id

    /*
     * A new version waits the same way, and goes under the file's new key at the next try. Fails if it is begun again from the
     * row it had, under the key from before, which the server refuses until the wait gives up.
     */
    @Test
    fun aNewVersionRefusedForAKeyChangeWaitsAndGoesUnderTheNewKey() {
        val before = server.node(planId).keyEpoch
        val begun = keyChangeAtTheFirstBegin()
        val landed = replacePlan(current(planId))
        assertTrue("the key change never reached the file", server.node(planId).keyEpoch > before)
        assertEquals("one try refused, then one that lands", 2, begun())
        assertEquals(planId, landed.id)
        val node = server.node(planId)
        val version = node.version!!
        assertEquals(landed.node.currentVersion!!.id, version.id)
        versionOpen(VersionContext(node.workspaceId, planId, version.id, version.objectId), version.suite, server.keyOf(planId), base64urlDecode(version.contentKeyEnvelope), null)
    }

    /* The file is moved to another folder while its replacement waits: it goes to the file where it is. Fails if it is looked for only where it was. */
    @Test
    fun aNewVersionFollowsItsFileMovedDuringTheWait() {
        val otherId = server.folder(server.root, "Other")
        vault.listChildren(server.root)
        val begun = keyChangeAtTheFirstBegin { server.moveAs(planId, otherId) }
        val landed = replacePlan(current(planId))
        assertEquals(2, begun())
        assertEquals(otherId, server.node(planId).parentId)
        assertEquals(landed.node.currentVersion!!.id, current(planId))
    }

    /*
     * After the first refusal the server lists the file with a record that doesn't open here: the replacement waits on, and
     * nothing more is sent. Fails if the older row this phone holds stands in for the one served, or if it fails for good.
     */
    @Test
    fun aFileThatDoesNotOpenAsServedIsWaitedForNeverReplacedFromAnOlderRow() {
        val begun = keyChangeAtTheFirstBegin { server.damage(planId) }
        val error = assertThrows(Exception::class.java) { replacePlan(current(planId)) }
        assertEquals(FamilyUploads.GAVE_UP_OWN, Problems.of(error).body)
        assertEquals(1, begun())
    }

    /*
     * A process that holds no row of the file, for a save that names no version: the version its one look finds is the one, and
     * a newer one another device saves right after that look is never replaced. Fails if the file is looked up twice and the
     * second answer is taken.
     */
    @Test
    fun theFirstAnswerAboutAFileNotHeldIsTheVersionItGoesOver() {
        val first = current(planId)
        val fresh = Vault(context, DriveApi(Shared.session(context)!!))
        assertNull(fresh.item(planId))
        var theirs: String? = null
        server.dropReply = { method, path ->
            if (theirs == null && method == "GET" && path.endsWith("nodes/$plansId/children")) {
                server.newVersion(planId, "theirs".toByteArray())
                theirs = current(planId)
            }
            false
        }
        assertThrows(Exception::class.java) { replacePlan(null, fresh) }
        assertNotNull("the file was never looked up", theirs)
        assertEquals("a newer version was replaced", theirs, current(planId))
        assertEquals(first, record("job").replaces)
    }

    /*
     * The same for an edit of a file in a folder someone shared with this person, which names that person's drive. Fails if it is
     * looked for in this account's own, or only where its id was last seen, which says it no longer exists.
     */
    @Test
    fun aFileNotHeldInASharedFolderIsLookedUpInItsOwnersDrive() {
        val folder = server.folder(server.graceRoot, "Theirs")
        val file = server.file(folder, "plan.md", "theirs".toByteArray())
        server.shareWithMe(folder)
        server.pinGrace()
        vault.mountShares()
        assertNull(vault.item(file))
        // The id was last seen in a folder of another drive.
        vault.parents[file] = plansId
        val first = current(file)
        TransferQueue.runUpload(context, vault, "job", File(context.cacheDir, "plan.md").apply { writeText("mine") }, "plan.md", "text/plain", folder, file, null,
            record("job"), pause = { clock += 60_000L }, waiting = {}, progress = {}, now = { clock }, drive = server.graceWorkspace)
        assertEquals(first, record("job").replaces)
        assertTrue("nothing landed", current(file) != first)
    }

    /*
     * A wait goes on in a new process whose catalogue holds the file as a row that doesn't open; the server's opens again
     * during the wait, and the upload lands. Fails if each try reads the row this phone holds, until the half hour is up.
     */
    @Test
    fun aRowThatOpensAgainDuringTheWaitLetsTheUploadLand() {
        val envelope = server.node(planId).metadataEnvelope
        val chosen = current(planId)
        freshMirror()
        server.damage(planId)
        val fresh = Vault(context, DriveApi(Shared.session(context)!!)).also { it.buildCatalogue() }
        assertNull(fresh.item(planId))
        record("job", chosen).waitsSince(clock)
        replacePlan(chosen, fresh, pause = { clock += 60_000L; server.node(planId).metadataEnvelope = envelope })
        assertTrue("nothing landed", current(planId) != chosen)
    }

    /*
     * A record that is there and doesn't say which version, or says it wrong, refuses the upload in words that say what to do,
     * and nothing is sent. Fails if it is taken for a save that has no version yet, which goes over whatever the server holds.
     */
    @Test
    fun aRecordThatCannotBeReadRefusesTheUpload() {
        val before = current(planId)
        for (damaged in listOf("{}", """{"keyChangeSince":null}""", """{"replaces":7,"keyChangeSince":null}""", """{"replaces":null}""", "not a record", "")) {
            File(context.cacheDir, "job.save").writeText(damaged)
            val error = assertThrows(damaged, Exception::class.java) { replacePlan(null) }
            assertEquals(damaged, SaveRecord.UNREADABLE, Problems.of(error).body)
        }
        assertEquals(before, current(planId))
        assertEquals(0, server.requests.count { it == "POST /api/drive/uploads" })
    }

    /* The process killed while an upload waits, as a test can. */
    private class Killed : Error()

    /*
     * Someone saves a newer version of the file while its replacement waits out a key change, and the app is killed there: the
     * next run, from a vault that holds nothing, never writes over it, and says why. Fails if each look takes the version it
     * finds for the one to replace, and the other person's save is gone from the file unseen.
     */
    private fun aNewerVersionIsNeverReplaced(said: Boolean) {
        val chosen = current(planId)
        var theirs = ""
        val begun = keyChangeAtTheFirstBegin { server.newVersion(planId, "theirs".toByteArray()); theirs = current(planId) }
        assertThrows(Killed::class.java) { replacePlan(chosen.takeIf { said }) { throw Killed() } }
        val error = assertThrows(Exception::class.java) { replacePlan(chosen.takeIf { said }, Vault(context, DriveApi(Shared.session(context)!!))) }
        assertEquals(FamilyUploads.VERSION_MOVED, Problems.of(error).body)
        assertEquals("a newer version was replaced", theirs, current(planId))
        assertEquals("another try was sent", 1, begun())
    }

    @Test fun aVersionSavedElsewhereDuringTheWaitIsNeverReplaced() = aNewerVersionIsNeverReplaced(said = true)
    /* A job that doesn't say which version it replaces (an older app version's): the one its first look found. */
    @Test fun aJobThatSaysNoVersionHoldsTheOneItFoundFirst() = aNewerVersionIsNeverReplaced(said = false)

    /* The file has a newer version by the job's first try, with no wait: refused too. */
    @Test
    fun aVersionSavedElsewhereBeforeTheFirstTryIsNeverReplaced() {
        val chosen = current(planId)
        server.newVersion(planId, "theirs".toByteArray())
        val theirs = current(planId)
        val error = assertThrows(Exception::class.java) { replacePlan(chosen, Vault(context, DriveApi(Shared.session(context)!!))) }
        assertEquals(FamilyUploads.VERSION_MOVED, Problems.of(error).body)
        assertEquals(theirs, current(planId))
    }

    /* This phone's row is the one behind, and the person chose the version the server holds: it goes. Fails if a stale row alone refuses it. */
    @Test
    fun aRowBehindTheChosenVersionIsReadAgainNotRefused() {
        server.newVersion(planId, "seen by the person".toByteArray())
        val chosen = current(planId)
        assertTrue(vault.item(planId)!!.node.currentVersion!!.id != chosen)
        assertEquals(replacePlan(chosen).node.currentVersion!!.id, current(planId))
    }

    /*
     * The account signs out as an upload is told to wait: nothing of it is written for whoever signs in next, and nothing more
     * is tried. Fails if the wait is marked whatever account is there.
     */
    @Test
    fun aWaitIsNeverMarkedForAnAccountThatLeft() {
        var begun = 0
        server.extraRoutes = { method, segments, _, _ -> if (method == "POST" && segments == listOf("drive", "uploads")) { begun++; rotating } else null }
        assertThrows(JobStopped::class.java) {
            TransferQueue.runUpload(context, vault, "job", File(context.cacheDir, "late.txt").apply { writeText("marker-late") }, "late.txt", "text/plain", plansId, null, null, record("job"),
                pause = { clock += 60_000L }, waiting = {}, progress = {}, now = { clock }, keeping = { write -> (begun == 0).also { if (it) write() } })
        }
        assertNull(record("job").keyChangeSince)
        assertEquals(1, begun)
    }

    /*
     * After a start another drive's folder and file of those ids are open here, and the own ones aren't. Fails if what is queued for
     * this person's own drive, a new file or a new version, is sealed for the other, or if the own folder's end is asked there.
     */
    @Test
    fun whatIsQueuedGoesIntoTheOwnDrive() {
        val other = "0b6c0f4e-0000-4000-8000-00000000beef"
        fun onlyTheOther() = listOf(plansId, planId).forEach { id ->
            vault.nodes.row(server.workspace, id)?.let { vault.nodes.put(it.copy(node = it.node.copy(workspaceId = other)), vault.nodes.key(it)!!) }
            vault.nodes.forget(server.workspace, id)
        }
        fun add(job: String) = TransferQueue.runUpload(context, vault, job, File(context.cacheDir, "late.txt").apply { writeText("marker-late") }, "late.txt", "text/plain", plansId, null, null,
            record(job), pause = {}, waiting = {}, progress = {})
        val into = ArrayList<String>()
        server.extraRoutes = { method, segments, _, body -> if (method == "POST" && segments == listOf("drive", "uploads")) into.add(body.getString("workspaceId")); null }
        onlyTheOther()
        add("new")
        onlyTheOther()
        // The other drive's file is in a folder of its own, and that is where the id was last seen.
        vault.parents[planId] = java.util.UUID.randomUUID().toString()
        replacePlan(current(planId))
        assertEquals(List(2) { server.workspace }, into)

        onlyTheOther()
        val asked = java.util.Collections.synchronizedSet(HashSet<String?>())
        server.extraRoutes = { _, segments, query, _ -> if (plansId in segments) { asked.add(query["workspaceId"]); 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.") } else null }
        assertThrows(com.hushos.app.data.drive.FolderGone::class.java) { add("gone") }
        assertEquals(setOf<String?>(server.workspace), asked)
    }

    /* Waited half an hour, it fails in words that say what it waited for, never that something was changed elsewhere. */
    @Test
    fun anUploadThatWaitsTooLongSaysWhy() {
        server.extraRoutes = { method, segments, _, _ -> if (method == "POST" && segments == listOf("drive", "uploads")) rotating else null }
        var clock = 1_000_000L
        val file = File(context.cacheDir, "late.txt").apply { writeText("marker-late") }
        val error = assertThrows(Exception::class.java) {
            TransferQueue.runUpload(context, vault, "job", file, "late.txt", "text/plain", plansId, null, null, record("job"),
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

    /* This phone's first batch, or first look at the `work`: `answer` (null: as the server would), its reply lost when `unanswered`. */
    private fun ownChange(unanswered: Boolean, route: String = "nodes", answer: () -> Pair<Int, JSONObject>?) {
        var sent = 0
        server.extraRoutes = { method, segments, _, _ ->
            if (segments == listOf("drive", "nodes", plansId, "rotation", route) && sent++ == 0) answer() else null
        }
        var dropped = 0
        if (unanswered) server.dropReply = { method, path -> method == "POST" && path.endsWith("/rotation/nodes") && dropped++ == 0 }
    }

    /*
     * This phone's key change after a stop: its first batch, or first look, finds the change already ended by another device
     * (404, or the answer lost after the other device ended it). It is ended here too: owed no more, nothing said, no new
     * change at the next launch, and a folder made in it goes under its new key at the first try. Fails if the phone keeps it
     * owed and walks every key again, or goes on from the rows it had.
     */
    private fun endedElsewhere(unanswered: Boolean, route: String = "nodes") {
        val owed = PendingRotations.of(context)
        owed.add(server.workspace, plansId)
        ownChange(unanswered, route) {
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
        assertEquals(server.node(plansId).keyEpoch, vault.resolve(plansId).node.keyEpoch.toLong())
        val sends = server.requests.count { it.startsWith("POST ") && it.endsWith("/folders") }
        val made = vault.createFolder(plansId, "After")
        assertEquals(sends + 1, server.requests.count { it.startsWith("POST ") && it.endsWith("/folders") })
        assertEquals("After", server.record(made.id).name)
    }

    @Test fun aChangeEndedElsewhereIsNotOwedAfterA404() = endedElsewhere(unanswered = false)
    @Test fun aChangeEndedElsewhereIsNotOwedAfterNoAnswer() = endedElsewhere(unanswered = true)
    @Test fun aChangeEndedElsewhereBeforeItsFirstLookIsNotOwed() = endedElsewhere(unanswered = false, route = "work")

    /*
     * The change was running already when the share was stopped (another device began it, and may have read that share), and
     * ends elsewhere as this phone's batch goes. It answers for nothing stopped before: a change of the phone's own follows,
     * and everything opens under it. Fails if the end of a change begun before the stop is taken to answer for it, and the
     * person stopped keeps keys that still open the folder.
     */
    @Test
    fun aChangeBegunBeforeTheStopAndEndedElsewhereIsFollowedByAnother() {
        // The folder itself has its new key already, sealed for whoever it was shared with then.
        server.startRun(plansId, server.node(plansId).keyEpoch + 1)
        server.rekeyedElsewhere(plansId, plansId)
        val before = server.rotationTarget(plansId)!!
        val owed = PendingRotations.of(context)
        owed.add(server.workspace, plansId)
        ownChange(unanswered = false) {
            server.finishedElsewhere(plansId)
            404 to JSONObject().put("code", "not-found").put("message", "No key change is running.")
        }
        vault.rotate(vault.item(plansId)!!)
        val own = server.rotationTarget(plansId)!!
        assertTrue("no change of its own followed", own > before)
        assertEquals(own, server.node(plansId).keyEpoch)
        assertEquals(own, server.node(planId).keyEpoch)
        assertEquals("plan.md", server.record(planId).name)
        assertNull("still owed", owed.entry(server.workspace, plansId))
        assertEquals(listOf("plan.md"), vault.listChildren(plansId).map { it.name })
    }

    /*
     * Asked whether the change still runs, no answer comes either: nothing says it ended, so it stays owed. Fails if a lost
     * answer is taken for the end of a change nobody may have finished.
     */
    @Test
    fun aChangeNobodyAnswersForStaysOwed() {
        val owed = PendingRotations.of(context)
        owed.add(server.workspace, plansId)
        var lost = false
        server.extraRoutes = { method, segments, _, _ ->
            when {
                method == "POST" && segments == listOf("drive", "nodes", plansId, "rotation", "nodes") -> {
                    lost = true
                    404 to JSONObject().put("code", "not-found").put("message", "No key change is running.")
                }
                lost && method == "GET" && segments == listOf("drive", "workspace") -> 503 to JSONObject().put("message", "Down")
                else -> null
            }
        }
        assertThrows(Exception::class.java) { vault.rotate(vault.item(plansId)!!) }
        assertTrue(lost)
        assertNotNull(owed.entry(server.workspace, plansId))
    }

    /* The batch lands and its answer is lost while the change still runs: it stays owed, to be finished later. Fails if no answer is taken for an end. */
    @Test
    fun aChangeStillRunningAfterNoAnswerStaysOwed() {
        val owed = PendingRotations.of(context)
        owed.add(server.workspace, plansId)
        ownChange(unanswered = true) { null }
        assertThrows(Unreachable::class.java) { vault.rotate(vault.item(plansId)!!) }
        assertNotNull(owed.entry(server.workspace, plansId))
    }

    /*
     * An answer that doesn't say whether a change runs (nothing in it, another drive's, or one not as it should be) says
     * nothing: the change stays owed. Fails if anything but the server's own "none" is taken for the end of it, and a person
     * removed keeps keys that still open the folder.
     */
    @Test
    fun anAnswerThatDoesNotSayLeavesTheChangeOwed() {
        val own = JSONObject().put("workspaceId", server.workspace)
        val unsaid = listOf(
            JSONObject(),
            JSONObject(own.toString()),
            JSONObject().put("workspaceId", UUID.randomUUID().toString()).put("rotation", JSONObject.NULL),
            JSONObject(own.toString()).put("rotation", "none"),
            JSONObject(own.toString()).put("rotation", JSONObject()),
            JSONObject(own.toString()).put("rotation", JSONObject().put("nodeId", "").put("targetEpoch", 9)),
            JSONObject(own.toString()).put("rotation", JSONObject().put("nodeId", UUID.randomUUID().toString())),
        )
        val owed = PendingRotations.of(context)
        for (answer in unsaid) {
            owed.add(server.workspace, plansId)
            var ended = false
            server.extraRoutes = { method, segments, _, _ ->
                when {
                    method == "POST" && segments == listOf("drive", "nodes", plansId, "rotation", "nodes") -> {
                        ended = true
                        404 to JSONObject().put("code", "not-found").put("message", "No key change is running.")
                    }
                    ended && method == "GET" && segments == listOf("drive", "workspace") -> 200 to answer
                    else -> null
                }
            }
            assertThrows("$answer", Exception::class.java) { vault.rotate(vault.resolve(plansId)) }
            assertTrue(ended)
            assertNotNull("$answer was taken for the end", owed.entry(server.workspace, plansId))
        }
    }

    /*
     * A change another device ended before any batch of this phone's, on a phone whose folders come from its catalogue: they
     * still list what they hold. Fails if the catalogue stays the answer over rows that are gone, and every folder shows empty.
     */
    @Test
    fun foldersStillListAfterAChangeEndedElsewhere() {
        vault.buildCatalogue()
        assertEquals(CatalogueState.READY, vault.catalogueState)
        ownChange(unanswered = false, route = "work") {
            server.finishedElsewhere(plansId)
            404 to JSONObject().put("code", "not-found").put("message", "No key change is running.")
        }
        vault.rotate(vault.item(plansId)!!)
        assertEquals(listOf("Plans"), vault.listChildren(server.root).map { it.name })
        assertEquals(listOf("plan.md"), vault.listChildren(plansId).map { it.name })
    }

    /*
     * Someone whose account changed is left out of the shares this phone seals again. Said once the server took the folder from
     * this phone; never when the change ended elsewhere, whose device may have kept them. Fails if it is said of a batch
     * nothing of which landed, or not said of one that did.
     */
    private fun leftOut(refused: Boolean): List<String> {
        server.pinGrace()
        val made = vault.share(vault.item(plansId)!!, vault.contacts().single(), "viewer")
        server.startOverGrace()
        server.rotationShares[plansId] = mutableListOf(JSONObject().put("id", made.share.id).put("granteeUserId", server.grace.id).put("grantee", server.grace.served.toJson()))
        if (refused) ownChange(unanswered = false) {
            server.finishedElsewhere(plansId)
            404 to JSONObject().put("code", "not-found").put("message", "No key change is running.")
        }
        return vault.rotate(vault.item(plansId)!!).skipped
    }

    @Test fun someoneLeftOutOfALandedBatchIsSaid() = assertEquals(1, leftOut(refused = false).size)
    @Test fun someoneLeftOutOfARefusedBatchIsNotSaid() = assertEquals(emptyList<String>(), leftOut(refused = true))
}
