package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.FamilyWalkWork
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.sync
import com.hushos.app.data.transfers.JobStopped
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.families.walkWords
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import kotlin.concurrent.thread

/*
 * The member side of a removal (Android 4; the web's lib/groups/walks.ts and runRotation's family case) through the real
 * Vault, GroupsApi and the core's area ledger against FakeDrive: Sam's member list change re-keys the family folder's top
 * folder, and Maya's phone walks the rest to the new keys, in the foreground or in the background work with the app
 * closed, resuming after a stop mid-batch, and never under a chain it no longer trusts.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyWalksTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val app get() = RuntimeEnvironment.getApplication()
    /* A folder below the top folder with a file of its own: a walk two levels deep. */
    private lateinit var sub: String
    private lateinit var deep: String

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-walks-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        sub = server.folder(family.rootId, "Trips")
        deep = server.file(sub, "Packing.txt", "marker-deep".toByteArray())
        LiveVaults.app = null
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun accepted(phone: FamilyFixture.Phone): FamilyView =
        (phone.sync.sync(family.summary) as? FamilyState.Accepted)?.view ?: throw AssertionError("not accepted: ${phone.sync.sync(family.summary)}")

    /* A phone that opened the family and its folder before Sam changed the keys. */
    private fun opened(): FamilyFixture.Phone = family.phone().also { phone -> accepted(phone); phone.vault.listChildren(family.rootId, family.workspaceId) }

    /* What a phone of the account that never saw the folder before reads now, through its own ledger: every name and byte. */
    private fun readFresh(): Map<String, String> {
        val phone = family.phone()
        accepted(phone)
        val out = HashMap<String, String>()
        fun read(folder: String) {
            for (item in phone.vault.listChildren(folder, family.workspaceId)) {
                if (item.isFolder) { read(item.id); continue }
                val file = File(app.cacheDir, "read-${System.nanoTime()}/${item.name}")
                phone.vault.download(item.id, file, workspaceId = family.workspaceId)
                out[item.name] = file.readText()
            }
        }
        read(family.rootId)
        return out
    }

    private fun walkedEverything(target: Long = 100L) {
        assertFalse(server.running(family.rootId))
        for (id in listOf(family.fileId, sub, deep)) assertEquals("$id at the new keys", target, server.node(id).keyEpoch)
        assertEquals(mapOf("Recipes.txt" to "marker-family", "Packing.txt" to "marker-deep"), readFresh())
    }

    /*
     * Sam's key change runs; Maya's phone has its own reason to walk it (the top folder opened at the run's target under
     * the new key) and walks every node to the new keys, re-keyed records and all, which a fresh phone reads. A run that
     * re-keyed something other than the top folder is never walked on the server's word. Fails if the phone walks without
     * its own reason, or a node's records don't re-key under the fresh key its children are wrapped under.
     */
    @Test
    fun aMemberWalksTheKeyChangeItSawToItsEnd() {
        val phone = opened()
        family.replaceKeys()
        val area = accepted(phone).areas.single()
        assertTrue(area.rotating)
        val target = area.walkTarget()
        assertNotNull("the phone saw the top folder re-keyed at the target", target)
        // A run from anywhere else, or to another epoch, is no reason of this phone's.
        assertEquals(null, area.copy(rotation = area.rotation!!.copy(nodeId = sub)).walkTarget())
        assertEquals(null, area.copy(rotation = area.rotation!!.copy(targetEpoch = 99uL)).walkTarget())
        server.rotationBatch = 1
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target!!))
        walkedEverything()
        // Nothing of the walk was left pending in the ledger.
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
        // Asked again, it has ended: nothing more is sent.
        val sends = server.rotationBatches.size
        assertEquals(WalkEnd.ENDED_ELSEWHERE, phone.sync.walk(family.groupId, target))
        assertEquals(sends, server.rotationBatches.size)
    }

    /*
     * The server no longer lets this version change keys (426, from the work or from a batch): the walk stops with the words its
     * notice on the family page shows, nothing is set aside or left pending, and the family stays as it is. Updated, the phone
     * walks it to its end. Fails if the walk ends with nothing to say, if an item is given up on for it, or if the whole
     * family counts as out of date with it.
     */
    @Test fun aKeyChangeThisVersionIsTooOldForSaysSo() = tooOldFor("work")
    @Test fun soDoesOneWhoseBatchIsRefused() = tooOldFor("nodes")
    private fun tooOldFor(route: String) {
        val phone = opened()
        family.replaceKeys()
        val target = accepted(phone).areas.single().walkTarget()!!
        val words = "Update HushOS to finish this."
        val served = server.extraRoutes
        server.extraRoutes = { method, path, query, body ->
            if (path.takeLast(2) == listOf("rotation", route)) 426 to JSONObject().put("code", "unsupported").put("message", words)
            else served?.invoke(method, path, query, body)
        }
        val refused = runCatching { phone.sync.walk(family.groupId, target) }.exceptionOrNull()
        assertEquals(words, walkWords(refused ?: throw AssertionError("walked")))
        assertTrue(server.freezes.isEmpty())
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
        assertTrue(server.node(deep).keyEpoch != 100L)
        assertTrue(accepted(phone).areas.single().rotating)
        server.extraRoutes = served
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        walkedEverything()
    }

    /*
     * A file's name an earlier key change took along since nothing opened it: any member's walk takes it along again, byte for
     * byte, and ends. Fails if it is sealed again, here where the name happens to open.
     */
    @Test
    fun aWalkTakesAlongWhatIsMarked() {
        val phone = opened()
        server.node(family.fileId).metadataUnopened = true
        val name = server.node(family.fileId).metadataEnvelope
        server.holds = { false }
        family.replaceKeys()
        val target = accepted(phone).areas.single().walkTarget()!!
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        assertFalse(server.running(family.rootId))
        for (id in listOf(family.fileId, sub, deep)) assertEquals("$id at the new keys", 100L, server.node(id).keyEpoch)
        assertEquals(true to name, server.node(family.fileId).metadataUnopened to server.node(family.fileId).metadataEnvelope)
    }

    /*
     * The server takes nothing of the first page (another device is at those rows: each comes back stale, again and again), and
     * the rest of the folder is past it. The walk goes on past the page and re-keys the rest; once the page is taken, all of it
     * is done. Fails if a page refused whole is asked for again from the start, which hides everything after it and ends the walk.
     */
    @Test
    fun aPageTheServerRefusesWholeHidesNothingAfterIt() {
        val phone = opened()
        family.replaceKeys()
        val target = accepted(phone).areas.single().walkTarget()!!
        server.rotationBatch = 1
        // The first row under the top folder changes each time it is sent, until the others are through.
        var first: String? = null
        var sends = 0
        server.beforeRotationSend = { ids ->
            if (++sends > 60) throw java.io.IOException("The same page again and again")
            val id = ids.single()
            if (first == null) first = id
            val others = listOf(family.fileId, sub, deep) - setOfNotNull(first)
            if (id == first && others.any { server.node(it).keyEpoch != 100L && server.node(it).parentId != first }) server.touch(id)
        }
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        walkedEverything()
    }

    /*
     * Two devices walk the same run, and the server judges each node on its own: Sam's device re-keys the subfolder just
     * before this phone's batch lands. The phone never sends the subfolder's child beside the subfolder, so nothing it
     * sends is sealed under a key the server refused: the child goes in a later batch, under the key Sam's device put
     * there, and every file reads afterwards. Fails if a child is sealed under its parent's pending key in the same batch
     * (the server then takes the child and refuses the parent, and the child is lost).
     */
    @Test
    fun aParentAnotherDeviceWinsNeverLeavesItsChildUnderAKeyNobodyKept() {
        val phone = opened()
        family.replaceKeys()
        val target = accepted(phone).areas.single().walkTarget()!!
        var raced = false
        server.beforeRotationSend = { ids ->
            if (!raced && sub in ids) {
                raced = true
                server.rekeyedElsewhere(family.rootId, sub)
            }
        }
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        assertTrue("Sam's device won the subfolder", raced)
        // The child never went out beside its parent.
        assertFalse(server.rotationBatches.any { sub in it && deep in it })
        walkedEverything()
    }

    /*
     * The subfolder is in the trash, and Sam's device re-keyed it before this phone's process stopped: a fresh process
     * resumes with the subfolder's child still to do. The children route refuses a trashed folder, so the phone opens the
     * subfolder from the trash listing, at the key Sam's device gave it, and re-keys the child under it. Fails if a
     * trashed parent is only ever listed (every child then fails and the walk never ends).
     */
    @Test
    fun aResumeOverATrashedParentAnotherDeviceRekeyedFinishes() {
        val phone = opened()
        server.trash(sub)
        family.replaceKeys()
        server.rekeyedElsewhere(family.rootId, sub)
        // A fresh process: a vault and ledger that never opened the subfolder at its new key.
        val next = family.phone(phone.folder)
        val target = accepted(next).areas.single().walkTarget()!!
        assertEquals(WalkEnd.WALKED, next.sync.walk(family.groupId, target))
        assertFalse(server.running(family.rootId))
        assertEquals(100L, server.node(deep).keyEpoch)
        // The child's key is wrapped under the key Sam's device gave the subfolder, so its record opens under it.
        assertEquals("Packing.txt", server.record(deep).name)
    }

    /*
     * A folder nested in the trashed subfolder, both re-keyed by Sam's device before this phone's process stopped: the
     * nested folder has no `trashedAt` of its own, so the trash listing doesn't name it and the children route refuses it.
     * A fresh process finds it, and the subfolder above it, in the folder's change feed and re-keys the nested file under
     * the key Sam's device gave the nested folder. Fails if only the trash listing is asked (the walk then never ends).
     */
    @Test
    fun aResumeUnderATrashedFolderFindsNestedParentsAnotherDeviceRekeyed() {
        val nested = server.folder(sub, "Day one")
        val file = server.file(nested, "Tickets.txt", "marker-nested".toByteArray())
        val phone = opened()
        server.trash(sub)
        family.replaceKeys()
        server.rekeyedElsewhere(family.rootId, sub)
        server.rekeyedElsewhere(family.rootId, nested)
        val next = family.phone(phone.folder)
        val target = accepted(next).areas.single().walkTarget()!!
        assertEquals(WalkEnd.WALKED, next.sync.walk(family.groupId, target))
        assertFalse(server.running(family.rootId))
        assertEquals(100L, server.node(file).keyEpoch)
        assertEquals("Tickets.txt", server.record(file).name)
        assertEquals("Packing.txt", server.record(deep).name)
    }

    /*
     * The folder's change feed is long (here a row a page, the trashed subfolder's row after more than 256 pages): finding
     * the subfolder follows the feed to its end, so the walk finishes rather than rescanning the same prefix on every
     * retry. Fails if the feed is followed only so far.
     */
    @Test
    fun aTrashedParentPastAnyPageBoundIsFound() {
        val bulk = server.folder(family.rootId, "Bulk")
        repeat(270) { server.folder(bulk, "f$it") }
        val phone = opened()
        server.trash(sub)
        // A target above every epoch the fake handed out for those folders: none is taken for already re-keyed.
        family.replaceKeys(target = 1000L)
        server.rekeyedElsewhere(family.rootId, sub)
        server.changesPage = 1
        val next = family.phone(phone.folder)
        val target = accepted(next).areas.single().walkTarget()!!
        assertEquals(WalkEnd.WALKED, next.sync.walk(family.groupId, target))
        assertFalse(server.running(family.rootId))
        assertEquals("Packing.txt", server.record(deep).name)
    }

    /*
     * A batch that doesn't land (the connection drops) leaves no fresh key pending, so the same phone's next walk sends
     * those nodes again under keys of its own; and a batch that landed with its answer lost, then the process killed, is
     * finished by a fresh process that lists the re-keyed folder through its ledger. Fails if a stopped batch's keys stay
     * pending (the retry then refuses the node as walked already and never finishes).
     */
    @Test
    fun aWalkResumesAfterAStopMidBatch() {
        val phone = opened()
        family.replaceKeys()
        val target = accepted(phone).areas.single().walkTarget()!!
        server.rotationBatch = 1
        server.failRotationSends = setOf(2)
        val stopped = runCatching { phone.sync.walk(family.groupId, target) }.exceptionOrNull()
        assertNotNull("the second batch didn't land", stopped)
        assertEquals("nothing left pending", 0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
        val unsent = server.rotationBatches[1].single()
        assertFalse(unsent in server.appliedIn(family.rootId))
        // Walked again by the same phone: the node that didn't land is sent again, and the walk ends.
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        assertEquals(2, server.rotationBatches.count { it == listOf(unsent) })
        walkedEverything()
    }

    @Test
    fun aWalkKilledAfterABatchLandedIsFinishedByTheNextProcess() {
        val phone = opened()
        family.replaceKeys()
        val target = accepted(phone).areas.single().walkTarget()!!
        server.rotationBatch = 1
        // The first batch (a folder) lands but its answer is lost; then the process dies.
        server.loseRotationAnswers = setOf(1)
        assertTrue(runCatching { phone.sync.walk(family.groupId, target) }.isFailure)
        val landed = server.rotationBatches[0].single()
        assertTrue(landed in server.appliedIn(family.rootId))
        // A new process: a fresh vault and ledger hold nothing of the walk and find the rest to do.
        val next = family.phone(phone.folder)
        val again = accepted(next).areas.single().walkTarget()!!
        assertEquals(WalkEnd.WALKED, next.sync.walk(family.groupId, again))
        assertFalse(server.rotationBatches.drop(1).any { landed in it })
        walkedEverything()
    }

    /*
     * A foreground sync lands while the walk's batch is on its way, and the server serves it an older member list (a
     * rollback): the phone refuses it, so the walk's batch is stopped at the final gate rather than sent under a chain the
     * phone no longer holds, its keys dropped, and the device record and the settings pin stay at the newer list. Once the
     * family checks out again, the walk finishes. Fails if a walk's send skips the final gate, or the older chain is
     * committed or written.
     */
    @Test
    fun aWalkRacingAForegroundAcceptanceNeverCommitsAnOlderChain() {
        val phone = opened()
        val newer = family.replaceKeys()
        val target = accepted(phone).areas.single().walkTarget()!!
        assertEquals(3uL, phone.records.read(family.member.id, family.groupId)?.rosterVersion)
        val pin = server.settings().groupPin(family.groupId)
        server.rotationBatch = 1
        var racing: FamilyState? = null
        phone.vault.beforeWriteGate = { _ ->
            if (racing == null) {
                family.chain = listOf(family.r1, family.r2)
                family.ignoringAfter = true
                thread { racing = phone.sync.sync(family.summary) }.join()
            }
        }
        val stopped = runCatching { phone.sync.walk(family.groupId, target) }.exceptionOrNull()
        assertTrue("$racing", racing is FamilyState.Failed)
        assertTrue("the batch was refused at the final gate: $stopped", stopped is FamilyFailure)
        assertEquals("no batch landed", setOf(family.rootId), server.appliedIn(family.rootId))
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
        assertEquals(3uL, phone.records.read(family.member.id, family.groupId)?.rosterVersion)
        assertEquals(pin, server.settings().groupPin(family.groupId))
        // The server serves the family as it is again: accepted at the newer list, and the walk ends.
        phone.vault.beforeWriteGate = null
        family.chain = newer
        family.ignoringAfter = false
        assertEquals(3uL, accepted(phone).rosterVersion)
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        walkedEverything()
    }

    /*
     * Route 2 stops listing the family while the app is closed, and the roster request that would confirm the removal
     * gets no answer: the phone keeps the family's record and copies, so the background pass asks to run again rather
     * than calling it done (which would stop every later check). Once the server says not-member, the wipe happens and
     * the pass is done. Fails if a removal the server hasn't confirmed lets the background check go.
     */
    @Test
    fun anUnconfirmedRemovalKeepsTheBackgroundCheckGoing() {
        val app = Vault(this.app, DriveApi(Shared.session(this.app)!!))
        assertTrue(app.families.sync(family.summary) is FamilyState.Accepted)
        val records = FamilyRecords.of(this.app)
        var stopped = 0
        val pass = { FamilyWalkWork.run(this.app, Vault.fromShared(this.app), stop = { stopped++ }) }
        family.listed = false
        family.rostersFail = true
        assertEquals(FamilyWalkWork.Outcome.RETRY, pass())
        assertEquals("the background check stays", 0, stopped)
        assertNotNull("kept until the server says", records.read(family.member.id, family.groupId))
        family.rostersFail = false
        family.notMember = true
        assertEquals(FamilyWalkWork.Outcome.DONE, pass())
        assertEquals(null, records.read(family.member.id, family.groupId))
        assertEquals("nothing left to check", 1, stopped)
    }

    /*
     * A background pass for an account in no family is answered after that session ended (a sign-out) and another
     * account signed in: it stops there, and never cancels the background checks, which by then are the new account's.
     * Fails if a pass acts on a session that is no longer the one signed in.
     */
    @Test
    fun aPassThatEndsAfterSignOutLeavesTheNextAccountsWorkAlone() {
        family.listed = false
        val vault = Vault.fromShared(app)!!
        var stopped = 0
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path == "groups") {
                vault.close()
                Shared.writeSession(app, Shared.Session(server.origin, "another-session", java.util.UUID.randomUUID().toString(), "ana@example.org"))
            }
        }
        assertEquals(FamilyWalkWork.Outcome.SIGNED_OUT, FamilyWalkWork.run(app, vault, stop = { stopped++ }))
        assertEquals("the next account's checks stay", 0, stopped)
        // Each session's work has its own key: one session never names another's.
        val one = Shared.Session(server.origin, "a", "u", "e")
        assertTrue(FamilyWalkWork.sessionKey(one) != FamilyWalkWork.sessionKey(one.copy(token = "b")))
    }

    /*
     * The session ends while the last family is checked, which hears only that no answer came. Fails if the pass asks to run
     * again: the ended session's check would come back for ever.
     */
    @Test
    fun aPassWhoseSessionEndsInItsLastFamilyDoesNotComeBack() {
        val vault = Vault.fromShared(app)!!
        server.beforeAnswer = { _, path -> if (path.startsWith("groups/")) vault.close() }
        assertEquals(FamilyWalkWork.Outcome.SIGNED_OUT, FamilyWalkWork.run(app, vault, stop = {}))
        assertTrue(vault.closed)
    }

    /*
     * The hourly check finds the app's own vault open behind it, and a file of My files owed new keys: they change then. Fails
     * if they wait until the app is next on screen. A check with a vault of its own leaves them to the app.
     */
    @Test
    fun theBackgroundCheckChangesTheKeysTheOpenAppOwes() {
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val file = server.file(server.root, "plan.txt", "plan".toByteArray())
        val before = server.node(file).keyEpoch
        val owed = com.hushos.app.data.vault.PendingRotations.of(app)
        owed.add(server.workspace, file)
        assertEquals(FamilyWalkWork.Outcome.DONE, FamilyWalkWork.run(app, vault, stop = {}))
        assertEquals(listOf(server.workspace to file), owed.all())
        com.hushos.app.data.LiveVaults.app = vault
        try { assertEquals(FamilyWalkWork.Outcome.DONE, FamilyWalkWork.run(app, vault, stop = {})) } finally { com.hushos.app.data.LiveVaults.app = null }
        assertEquals(emptyList<Pair<String, String>>(), owed.all())
        assertTrue(server.node(file).keyEpoch > before)
    }

    /*
     * The server is briefly unwell: a 503 from route 2, then (route 2 answering) a 503 from the member list. Either way the
     * background pass asks to run again rather than spending the job. Fails if only a missing answer counts as passing.
     */
    @Test
    fun aServerErrorMakesTheBackgroundPassRunAgain() {
        val app = Vault(this.app, DriveApi(Shared.session(this.app)!!))
        assertTrue(app.families.sync(family.summary) is FamilyState.Accepted)
        family.groupsFail = true
        assertEquals(FamilyWalkWork.Outcome.RETRY, FamilyWalkWork.run(this.app, Vault.fromShared(this.app), stop = {}))
        family.groupsFail = false
        family.rostersFail = true
        assertEquals(FamilyWalkWork.Outcome.RETRY, FamilyWalkWork.run(this.app, Vault.fromShared(this.app), stop = {}))
        family.rostersFail = false
        // An answer the app can make nothing of: an item without an id among the family's folders.
        val area = JSONObject().put("workspaceId", family.workspaceId).put("idSeed", "00").put("workspaceKeyVersion", 1).put("changeSeq", 1)
            .put("root", server.node(family.rootId).json().put("id", "no id"))
        val space = JSONObject().put("space", JSONObject().put("kind", "group").put("groupId", family.groupId)).put("areas", org.json.JSONArray().put(area))
        server.falseReply = { _, path -> if (path == "drive/spaces") 200 to JSONObject().put("spaces", org.json.JSONArray().put(space)) else null }
        assertEquals(FamilyWalkWork.Outcome.RETRY, FamilyWalkWork.run(this.app, Vault.fromShared(this.app), stop = {}))
        // And one its own reader gives up on.
        server.falseReply = { _, path -> if (path == "groups") 200 to JSONObject().put("groups", org.json.JSONArray().put(JSONObject())) else null }
        assertEquals(FamilyWalkWork.Outcome.RETRY, FamilyWalkWork.run(this.app, Vault.fromShared(this.app), stop = {}))
        server.falseReply = null
        assertEquals(FamilyWalkWork.Outcome.DONE, FamilyWalkWork.run(this.app, Vault.fromShared(this.app), stop = {}))
    }

    /*
     * Route 2 still lists the family, its member list answers not-member, and the wipe can't finish (the family guard can't
     * be read): the background pass asks to run again, so the removal is finished once storage is back. Fails if a removal
     * left unfinished on a listed family counts as done.
     */
    @Test
    fun anUnfinishedWipeOnAListedFamilyRunsAgain() {
        val app = Vault(this.app, DriveApi(Shared.session(this.app)!!))
        assertTrue(app.families.sync(family.summary) is FamilyState.Accepted)
        family.notMember = true
        val folder = app.familyGuard.file.parentFile!!
        val outcome = try {
            assertTrue(folder.setExecutable(false, false) && folder.setReadable(false, false))
            // The app's vault, which accepted the family: its ledger holds the chain the wipe must hand a guard back for.
            FamilyWalkWork.run(this.app, app, stop = {})
        } finally {
            folder.setExecutable(true, false)
            folder.setReadable(true, false)
        }
        assertEquals(FamilyWalkWork.Outcome.RETRY, outcome)
    }

    /*
     * A walk's batch is on its way with a fresh key pending for the subfolder, and Sam's device re-keys the subfolder first.
     * Meanwhile this phone lists the subfolder (Sam's key, at the target) and uploads into it. The upload's key is made only
     * once the batch's pending keys are settled, so it is wrapped under Sam's key and reads afterwards. Fails if a write in
     * the folder takes a key the walk holds pending (it is then sealed under a key the server refused).
     */
    @Test
    fun anUploadDuringAWalkBatchNeverTakesItsPendingKey() {
        val phone = opened()
        family.replaceKeys()
        val target = accepted(phone).areas.single().walkTarget()!!
        server.rotationBatch = 1
        val walker = Thread.currentThread()
        var upload: Thread? = null
        var uploaded: Opened? = null
        // One node a batch, Sam's file first: the walk's send after it carries the subfolder, its fresh key pending.
        phone.vault.beforeWriteGate = { _ ->
            if (Thread.currentThread() == walker && upload == null && server.appliedIn(family.rootId).contains(family.fileId)) {
                server.rekeyedElsewhere(family.rootId, sub)
                upload = thread {
                    phone.vault.listChildren(sub, family.workspaceId)
                    val file = File(app.cacheDir, "up-${System.nanoTime()}/Tickets.txt").apply { parentFile!!.mkdirs(); writeText("marker-during-walk") }
                    uploaded = phone.vault.upload(file, "Tickets.txt", "text/plain", sub, null)
                }
                upload!!.join(3_000)
            }
        }
        phone.sync.walk(family.groupId, target)
        upload!!.join(30_000)
        assertNotNull("the upload landed", uploaded)
        phone.vault.beforeWriteGate = null
        if (server.running(family.rootId)) phone.sync.walk(family.groupId, accepted(phone).areas.single().walkTarget()!!)
        assertEquals(mapOf("Recipes.txt" to "marker-family", "Packing.txt" to "marker-deep", "Tickets.txt" to "marker-during-walk"), readFresh())
    }

    /*
     * WorkManager stops the background pass after the walk's first batch landed (its window ran out, or the network went):
     * the pass ends at the next check, sends nothing more, leaves no folder locked and no key pending, and asks to run
     * again. Fails if a stopped pass goes on walking, or a stop is swallowed as an ordinary failure.
     */
    @Test
    fun aStoppedPassSendsNothingMoreAndLeavesNoFolderLocked() {
        val app = Vault(this.app, DriveApi(Shared.session(this.app)!!))
        assertTrue(app.families.sync(family.summary) is FamilyState.Accepted)
        family.replaceKeys()
        server.rotationBatch = 1
        var sentWhenStopped = -1
        val outcome = FamilyWalkWork.run(this.app, app, stop = {}) {
            if (server.rotationBatches.isNotEmpty()) {
                if (sentWhenStopped < 0) sentWhenStopped = server.requests.size
                throw JobStopped()
            }
        }
        assertEquals(FamilyWalkWork.Outcome.STOPPED, outcome)
        assertEquals("no request after the stop", sentWhenStopped, server.requests.size)
        assertEquals(1, server.rotationBatches.size)
        assertTrue(FamilyKeyLocks.free(family.workspaceId) && FamilyWalkLocks.free(family.workspaceId))
        assertEquals(0u, app.areaLedger.rotateDropAll(family.workspaceId))
        assertTrue("the rest is left for the next run", server.running(family.rootId))
    }

    /*
     * The app is closed (no live vault): Sam's key change is made meanwhile, and the background work's pass finds it with a
     * vault of its own, from the device record the app left, and walks it to its end; a pass whose walk stops asks to be
     * run again. Fails if the background pass doesn't walk, or calls a stopped walk done.
     */
    @Test
    fun aRemovalSeenWhileTheAppIsClosedIsWalkedByTheBackgroundWork() {
        // The app accepted the family once, under its own records, then closed.
        val app = Vault(this.app, DriveApi(Shared.session(this.app)!!))
        assertTrue(app.families.sync(family.summary) is FamilyState.Accepted)
        family.replaceKeys()
        server.rotationBatch = 1
        server.failRotationSends = setOf(1)
        assertEquals(FamilyWalkWork.Outcome.RETRY, FamilyWalkWork.run(this.app))
        assertTrue(server.running(family.rootId))
        assertEquals(FamilyWalkWork.Outcome.DONE, FamilyWalkWork.run(this.app))
        walkedEverything()
    }
}
