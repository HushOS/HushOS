package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.sync
import com.hushos.app.data.newPerson
import com.hushos.app.data.servedKeys
import com.hushos.app.data.transfers.SaveCleanup
import com.hushos.app.data.transfers.SaveRun
import com.hushos.app.data.transfers.SaveRunJournal
import com.hushos.app.data.transfers.SaveSources
import com.hushos.app.data.transfers.VaultSaveWriter
import com.hushos.app.data.transfers.VersionSaved
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.trust.Prior
import com.hushos.app.data.trust.commitTrust
import com.hushos.app.data.trust.setPin
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyGuardKept
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.data.vault.movedMeanwhile
import com.hushos.app.data.vault.oweFamilyGuard
import com.hushos.app.data.vault.ownPhoto
import com.hushos.app.data.vault.photoValue
import com.hushos.core.Integrity
import com.hushos.core.PhotoSpot
import com.hushos.core.PhotoTaken
import com.hushos.core.base64urlEncode
import com.hushos.core.photoAttribute
import com.hushos.core.photoUnread
import com.hushos.core.pinOfServed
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
import java.security.MessageDigest

/*
 * Writes in family folders (Android 6c; iOS 2 on main) through the real Vault, GroupsApi and the core's area ledger
 * against FakeDrive serving rosters the core signs: a member makes a folder, uploads, renames, moves within the folder,
 * replaces Sam's file with a new version, trashes and puts back, and another phone of the account reads all of it
 * through its own ledger. A write never reaches the server into a folder it can't write now: a guard owed, a session
 * ended, a ledger that refuses, another space, or a folder proven a family's after the write began on another path.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyWritesTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val app get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-writes-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun accepted(phone: FamilyFixture.Phone): FamilyView =
        (phone.sync.sync(family.summary) as? FamilyState.Accepted)?.view ?: throw AssertionError("not accepted: ${phone.sync.sync(family.summary)}")

    private fun opened(): FamilyFixture.Phone = family.phone().also { phone -> accepted(phone); phone.vault.listChildren(family.rootId, family.workspaceId) }

    private fun local(name: String, text: String) = File(app.cacheDir, "local-${System.nanoTime()}/$name").apply { parentFile!!.mkdirs(); writeText(text) }

    private fun sentSince(count: Int) = server.requests.drop(count).filter { !it.startsWith("GET") }

    private fun read(vault: Vault, item: Opened): String {
        val out = File(app.cacheDir, "read-${System.nanoTime()}/${item.name}")
        vault.download(item.id, out, workspaceId = item.node.workspaceId)
        return out.readText()
    }

    /*
     * A save run into the family's top folder, end to end through the real vault: a folder, a file in it, and a new version
     * of Sam's file, each through the family's write gate. Then a cancel: the folder and the file go to the Trash and are
     * deleted forever, through the gate too; the version is kept. Fails if the clean-up's trash or purge is sent outside a
     * write the gate knows (it would be refused before it left, and the results left behind). The same cancel after Sam
     * put a file of theirs in that folder leaves it in the family's Trash with their file: fails if it is deleted for
     * everyone.
     */
    @Test
    fun aSaveRunIntoAFamilyFolderSavesThroughTheGateAndACancelRemovesWhatItMade() {
        val phone = opened()
        val vault = phone.vault
        val previous = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            when {
                method == "POST" && segments.size == 4 && segments[3] == "trash-batch" -> {
                    val ids = body.getJSONArray("nodeIds")
                    200 to org.json.JSONObject().put("results", org.json.JSONArray((0 until ids.length()).map { i ->
                        val id = ids.getString(i)
                        if (runCatching { server.node(id) }.isSuccess) { server.trash(id); org.json.JSONObject().put("id", id).put("status", "trashed").put("trashedAt", server.node(id).trashedAt) }
                        else org.json.JSONObject().put("id", id).put("status", "refused").put("reason", "not-found")
                    }))
                }
                else -> previous?.invoke(method, segments, query, body)
            }
        }
        val top = vault.resolve(family.rootId)
        val recipes = vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val rows = SaveRunJournal(File(app.cacheDir, "family-save-runs-${System.nanoTime()}/${SaveRunJournal.FILE}"), SaveRunJournal.Epoch())
        val writer = VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        val run = SaveRun.start(writer, listOf(top, recipes), emptyList(), rows, pause = {})
        val out = run.folder("Out", SaveSources.OwnWriting, top)
        assertTrue(vault.nodes.viaLedger(family.workspaceId, out.id))
        val made = run.file("made".toByteArray(), "made.txt", "text/plain", SaveSources.OwnWriting, folder = out)
        val saved = run.version("newer recipes".toByteArray(), recipes, top, recipes.node.currentVersion!!.id, SaveSources.OwnWriting)
        assertTrue(saved is VersionSaved.Saved)
        assertTrue(vault.nodes.viaLedger(family.workspaceId, made.id))
        val stopped = run.cancel()
        assertEquals(SaveCleanup.DELETED, stopped.cleanup)
        assertNull(runCatching { server.node(out.id) }.getOrNull())
        assertNull(runCatching { server.node(made.id) }.getOrNull())
        assertNotNull(server.node(family.fileId).version)
        assertTrue(rows.list().isEmpty())
        val again = SaveRun.start(writer, listOf(top), emptyList(), rows, pause = {})
        val filled = again.folder("Out", SaveSources.OwnWriting, top)
        server.moveAs(family.fileId, filled.id)
        assertEquals(SaveCleanup.KEPT_IN_TRASH, again.cancel().cleanup)
        assertNotNull(server.node(filled.id).trashedAt)
        assertEquals(filled.id, server.node(family.fileId).parentId)
        assertTrue(rows.list().isEmpty())
        server.extraRoutes = previous
    }

    /*
     * The family folder stops being writable here after a save run made something in it (its member list no longer
     * committed, as after a refusal): the run's cancel removes nothing, sends no trash or delete forever, and keeps its
     * row for when it may. Fails if a clean-up's trash or purge goes out past the family's write gate.
     */
    @Test
    fun aCleanUpInAFamilyFolderThatMayNoLongerBeWrittenRemovesNothingAndKeepsItsRow() {
        val phone = opened()
        val vault = phone.vault
        val top = vault.resolve(family.rootId)
        val rows = SaveRunJournal(File(app.cacheDir, "family-save-runs-${System.nanoTime()}/${SaveRunJournal.FILE}"), SaveRunJournal.Epoch())
        val writer = VaultSaveWriter(vault) { StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        val run = SaveRun.start(writer, listOf(top), emptyList(), rows, pause = {})
        val out = run.folder("Out", SaveSources.OwnWriting, top)
        vault.areaLedger.uncommit(family.groupId, false)
        val sent = server.requests.size
        val stopped = run.cancel()
        assertEquals(SaveCleanup.LEFT, stopped.cleanup)
        assertNull(server.node(out.id).trashedAt)
        assertTrue(sentSince(sent).none { it.contains("trash") || it.startsWith("DELETE") })
        assertEquals(listOf(out.id), rows.list().single().nodeIds)
    }

    /*
     * Rename on a family folder's row, from the families page: the family synced, its top folder never opened as a Drive.
     * The top folder's record is sealed again in the ledger's keys and lands, and another phone of the account, through
     * its own ledger, reads the new name. Fails if the top folder can't be renamed before its folder was opened, or if
     * its new record opens only on this phone.
     */
    @Test
    fun aFamilyFoldersTopFolderIsRenamedFromTheFamiliesPage() {
        val phone = family.phone()
        accepted(phone)
        val renamed = phone.vault.rename(family.rootId, "Holidays")
        assertEquals("Holidays", renamed.name)
        assertTrue(phone.vault.nodes.viaLedger(family.workspaceId, family.rootId))
        assertEquals(2L, server.node(family.rootId).metadataVersion)
        phone.vault.close()
        val other = family.phone()
        val view = accepted(other)
        assertEquals("Holidays", view.areas.single { it.workspaceId.equals(family.workspaceId, ignoreCase = true) }.name)
    }

    /*
     * A new folder, a file uploaded into the top folder and moved into it, renamed, a new version of Sam's file, and a
     * trash put back: each lands, each row this phone keeps afterwards is the ledger's own, and another phone of the
     * account (a fresh session and ledger) opens all of it through its ledger and reads the bytes. Fails if a family
     * write seals under anything but keys the ledger made or holds, or keeps its answer as anything but the ledger's.
     */
    @Test
    fun aMembersWritesLandAndAnotherPhoneReadsThemThroughItsLedger() {
        val phone = opened()
        val vault = phone.vault
        val trips = vault.createFolder(family.rootId, "Trips")
        assertTrue(vault.nodes.viaLedger(family.workspaceId, trips.id))
        val notes = vault.upload(local("Notes.txt", "packing list"), "Notes.txt", "text/plain", family.rootId, null)
        assertTrue(vault.nodes.viaLedger(family.workspaceId, notes.id))
        val moved = vault.move(notes.id, trips.id)
        assertEquals(trips.id, moved.node.parentId)
        // The file's own epoch, not its new folder's: what the server checks the wrapped key by.
        assertEquals(listOf<Long?>(notes.node.keyEpoch.toLong()), server.wrapsNamed.toList())
        assertTrue(notes.node.keyEpoch != trips.node.keyEpoch)
        val renamed = vault.rename(notes.id, "Packing.txt")
        assertTrue(vault.nodes.viaLedger(family.workspaceId, renamed.id))
        val recipes = vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        vault.upload(local("Recipes.txt", "new recipes"), "Recipes.txt", "text/plain", family.rootId, recipes)
        assertEquals(1, kotlinx.coroutines.runBlocking { vault.trashMany(listOf(trips.id)) }.count { it.isSuccess })
        assertTrue(server.node(trips.id).trashedAt != null)
        val back = kotlinx.coroutines.runBlocking { vault.restoreMany(listOf(trips)) }.single()
        assertTrue("$back", back.isSuccess)
        // The fake answers one item a request, as a server without the batch routes: the vault falls back to those.
        synchronized(server.unknown) { server.unknown.removeAll { it.endsWith("/trash-batch") || it.endsWith("/restore-batch") } }
        // Another phone of the account: a new session, its own ledger, nothing of this one's rows.
        vault.close()
        val other = family.phone()
        accepted(other)
        val top = other.vault.listChildren(family.rootId, family.workspaceId)
        assertEquals(setOf("Trips", "Recipes.txt"), top.map { it.name }.toSet())
        assertEquals("new recipes", read(other.vault, top.single { it.id == family.fileId }))
        val inside = other.vault.listChildren(trips.id, family.workspaceId).single()
        assertEquals("Packing.txt", inside.name)
        assertEquals("packing list", read(other.vault, inside))
        assertTrue(other.vault.nodes.viaLedger(family.workspaceId, inside.id))
    }

    /*
     * A tool's result signed by its sources goes into a family folder through the ledger (the save path, as on the web and
     * iOS), with its folder: a plain copy into one stays refused. Another phone reads it. Fails if results are refused.
     */
    @Test
    fun aSourceSignedResultGoesIntoAFamilyFolderThroughItsLedger() {
        val phone = opened()
        val vault = phone.vault
        val sources = Prior(com.hushos.core.Integrity.VERIFIED, com.hushos.core.Integrity.RESEALED)
        val folder = vault.createFolder(family.rootId, "Converted", sources, result = true)
        assertTrue(vault.nodes.viaLedger(family.workspaceId, folder.id))
        val out = vault.uploadResult("tool output".toByteArray(), "Out.txt", "text/plain", folder.id, null, null, copy = sources)
        assertTrue(vault.nodes.viaLedger(family.workspaceId, out.id))
        assertThrows(FamilyUnavailable::class.java) { vault.createFolder(family.rootId, "Plain copy", sources) }
        vault.close()
        val other = family.phone()
        accepted(other)
        val inside = other.vault.listChildren(folder.id, family.workspaceId).single()
        assertEquals("Out.txt", inside.name)
        assertEquals("tool output", read(other.vault, inside))
    }

    /*
     * Another member changes the family folder's keys while a save waits: before the save looks its folder up again, the
     * phone syncs the family, so its ledger opens the folder at the new keys (as iOS's recheck does). Fails if the retry
     * opens the folder through a ledger that never learned the change.
     */
    @Test
    fun aSaveRetryLearnsAnotherMembersKeyChangeBeforeItLooksTheFolderUpAgain() {
        val phone = opened()
        val top = phone.vault.nodes.row(family.workspaceId, family.rootId) ?: throw AssertionError("the top folder wasn't opened")
        family.replaceKeys()
        val writer = VaultSaveWriter(phone.vault) { throw IllegalStateException("not asked") }
        val fresh = writer.refreshFolder(top)
        assertEquals(100L, fresh.node.keyEpoch.toLong())
        assertTrue(phone.vault.nodes.viaLedger(family.workspaceId, fresh.id))
    }

    /*
     * The same for a move: the file and the folder it goes to were re-keyed elsewhere, and the move goes under both new keys.
     * Fails if the folder is listed again under a member list that never heard of its new key.
     */
    @Test
    fun aMoveAfterAnotherMembersKeyChangeGoesUnderTheNewKeys() {
        val phone = opened()
        val trips = phone.vault.createFolder(family.rootId, "Trips")
        family.replaceKeys()
        for (id in listOf(trips.id, family.fileId)) server.rekeyedElsewhere(family.rootId, id)
        phone.vault.move(family.fileId, trips.id)
        val moved = server.node(family.fileId)
        assertEquals(listOf(trips.id, 100L, 100L), listOf(moved.parentId, moved.parentKeyEpoch, moved.keyEpoch))
        assertEquals("Recipes.txt", server.record(family.fileId).name)
    }

    /*
     * The write barrier: while the family's guard is owed, nothing is written into its folder, whether the guard was
     * owed before the write began or became owed while it was on its way (a sync meanwhile that couldn't store it).
     * Fails if a family write passes without the guard kept, at its entry or at its final gate.
     */
    @Test
    fun noWriteGoesIntoTheFamilyWhileItsGuardIsOwed() {
        val phone = opened()
        val sent = server.requests.size
        val debt = phone.vault.oweFamilyGuard(family.groupId)
        assertThrows(GuardUnsaved::class.java) { phone.vault.createFolder(family.rootId, "Trips") }
        assertThrows(GuardUnsaved::class.java) { phone.vault.trash(family.fileId) }
        assertEquals("a write went out under an owed guard", emptyList<String>(), sentSince(sent))
        phone.vault.familyGuardKept(debt)
        val version = server.node(family.fileId).metadataVersion
        // Owed while the rename was on its way: refused at its final gate.
        phone.vault.beforeWriteGate = { phone.vault.oweFamilyGuard(family.groupId) }
        assertThrows(GuardUnsaved::class.java) { phone.vault.rename(family.fileId, "Renamed.txt") }
        assertEquals(version, server.node(family.fileId).metadataVersion)
        assertEquals(emptyList<String>(), sentSince(sent))
        // A folder proven the family's that no member list held here (known from a device record, as a job's process
        // starts): its guard is still the one owed, and a trash, which seals nothing, waits for it too.
        phone.vault.beforeWriteGate = null
        phone.vault.familyHeld.remove(family.workspaceId.lowercase())
        assertThrows(GuardUnsaved::class.java) { phone.vault.trash(family.fileId) }
        assertNull(server.node(family.fileId).trashedAt)
        assertEquals(emptyList<String>(), sentSince(sent))
    }

    /*
     * The session ended while a write was on its way (a sign-out, another sign-in: the vault closed): nothing of it goes.
     * Fails if the final gate lets a closed session's write through while its ledger still holds the family.
     */
    @Test
    fun aWriteFromASessionThatEndedSendsNothing() {
        val phone = opened()
        val sent = server.requests.size
        val version = server.node(family.fileId).metadataVersion
        phone.vault.beforeWriteGate = { phone.vault.close() }
        assertThrows(SessionEnded::class.java) { phone.vault.rename(family.fileId, "Renamed.txt") }
        assertEquals(version, server.node(family.fileId).metadataVersion)
        assertEquals(emptyList<String>(), sentSince(sent))
    }

    /*
     * #249 review: a rename is on its way when the family's folder is let go of here (a removal, a fork or a refusal
     * clears what this vault held of it). The server's late answer never puts the row and key back as the ledger's.
     * Fails if a family write's answer is kept without checking the folder still stands as it did when the write began.
     */
    @Test
    fun aWritesAnswerAfterItsFolderWasLetGoOfIsNeverKept() {
        val phone = opened()
        var cleared = false
        server.beforeAnswer = { method, path ->
            if (!cleared && method == "POST" && path == "drive/nodes/${family.fileId}/metadata") { cleared = true; phone.vault.forgetWorkspaces(listOf(family.workspaceId)) }
        }
        // The reply says the family's words, and lands nowhere.
        assertThrows(FamilyFailure::class.java) { phone.vault.rename(family.fileId, "Renamed.txt") }
        server.beforeAnswer = null
        assertTrue("the folder was never let go of meanwhile", cleared)
        assertNull("a late answer put the family's row back", phone.vault.nodes.row(family.workspaceId, family.fileId))
        assertNull(phone.vault.nodes.key(family.workspaceId, family.fileId))
    }

    /*
     * #249 review: an Undo's batch reply arrives after the family's folder was let go of here (route 25 stopped listing
     * it: openAreas forgets it, while the ledger still holds its keys). The restored row is never opened again, kept or
     * handed to the screens: the Undo fails in the family's words, and the cleared cache stays empty. Fails if a restore's
     * reply opens or keeps anything before checking the write's own count.
     */
    @Test
    fun anUndoReplyAfterItsFolderWasLetGoOfOpensKeepsAndShowsNothing() {
        val phone = opened()
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        assertTrue(kotlinx.coroutines.runBlocking { phone.vault.trashMany(listOf(file.id)) }.single().isSuccess)
        synchronized(server.unknown) { server.unknown.removeAll { it.endsWith("/trash-batch") } }
        var cleared = false
        server.beforeAnswer = { method, path ->
            if (!cleared && method == "POST" && path.endsWith("/restore-batch")) { cleared = true; phone.vault.forgetWorkspaces(listOf(family.workspaceId)) }
        }
        val back = kotlinx.coroutines.runBlocking { phone.vault.restoreMany(listOf(file)) }.single()
        server.beforeAnswer = null
        assertTrue(cleared)
        assertTrue("an Undo after its folder was let go of still handed back its row: $back", back.isFailure)
        assertNull("an Undo's reply refilled the cleared folder", phone.vault.nodes.row(family.workspaceId, family.fileId))
        assertNull(phone.vault.nodes.key(family.workspaceId, family.fileId))
    }

    /*
     * #249 review: a new version's completion answer arrives after the family's folder was let go of here. Its name is
     * not signed again into that folder (nothing more is sent), and the upload says the family's words. Fails if the
     * name re-sign after a new version skips the write's reply gate.
     */
    @Test
    fun aNewVersionsNameIsNotSignedAgainAfterItsFolderWasLetGoOf() {
        val phone = opened()
        val recipes = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        var cleared = false
        server.beforeAnswer = { method, path ->
            if (!cleared && method == "POST" && path.endsWith("/complete")) { cleared = true; phone.vault.forgetWorkspaces(listOf(family.workspaceId)) }
        }
        val sent = server.requests.size
        assertThrows(FamilyFailure::class.java) { phone.vault.upload(local("Recipes.txt", "new recipes"), "Recipes.txt", "text/plain", family.rootId, recipes) }
        server.beforeAnswer = null
        assertTrue(cleared)
        assertTrue("a name was signed again into a folder let go of", server.requests.drop(sent).none { it.endsWith("/metadata") })
        assertNull(phone.vault.nodes.row(family.workspaceId, family.fileId))
    }

    /*
     * #249 review: a rename's answer arrives late. The server took the rename, then another member put a new version up,
     * and a listing here opened that newer row through the ledger before the rename's answer came back (the fake answers
     * the rename with the row as it was when the server took it). The newer row stays; the older answer never replaces
     * it. Fails if a family write's answer is kept over a newer row the ledger opened.
     */
    @Test
    fun aLateWriteAnswerNeverReplacesANewerRowTheLedgerOpened() {
        val phone = opened()
        val answered = server.node(family.fileId).json().apply { put("metadataVersion", getLong("metadataVersion") + 1) }
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.joinToString("/") == "drive/nodes/${family.fileId}/metadata") 200 to org.json.JSONObject().put("node", answered)
            else inner(method, segments, query, body)
        }
        var listed = false
        server.beforeAnswer = { method, path ->
            if (!listed && method == "POST" && path == "drive/nodes/${family.fileId}/metadata") {
                listed = true
                server.newVersion(family.fileId, "Sam's newer recipes".toByteArray())
                phone.vault.listChildren(family.rootId, family.workspaceId)
            }
        }
        val newer = server.node(family.fileId).changeSeq
        phone.vault.rename(family.fileId, "Renamed.txt")
        server.beforeAnswer = null
        assertTrue(listed)
        val held = phone.vault.nodes.row(family.workspaceId, family.fileId)!!
        assertTrue("a late answer replaced the newer row the ledger opened", held.node.changeSeq!! > answered.getInt("changeSeq"))
        assertTrue(held.node.changeSeq!! >= newer)
        assertTrue(phone.vault.nodes.viaLedger(family.workspaceId, family.fileId))
    }

    /*
     * #249 review: an upload's parts went up, then the family's guard became owed before its completion was sent. The
     * final gate refuses the completion here, and the upload is aborted (its reserved room released at once, never held
     * for a day) and never completed. Fails if a completion refused on this device is left to expire.
     */
    @Test
    fun anUploadWhoseCompletionTheGateRefusesIsAborted() {
        val phone = opened()
        phone.vault.beforeWriteGate = { if ("POST /api/drive/uploads" in server.requests) phone.vault.oweFamilyGuard(family.groupId) }
        assertThrows(GuardUnsaved::class.java) { phone.vault.upload(local("Notes.txt", "packing list"), "Notes.txt", "text/plain", family.rootId, null) }
        assertTrue("the refused upload was never aborted", server.requests.any { it.startsWith("POST ") && it.endsWith("/abort") })
        assertTrue(server.requests.none { it.endsWith("/complete") })
    }

    /*
     * #249 review: the family's guard becomes owed between a Move to Trash and its Undo (a sync meanwhile that couldn't
     * store it). The Undo, and a Move to Trash after it, refuse each of the family's items as a failure the screens say,
     * never a throw that escapes the batch (a crash), and send nothing. Fails if a batch's family gate throws.
     */
    @Test
    fun aBatchTheFamilyGateRefusesFailsItsItemsInsteadOfThrowing() {
        val phone = opened()
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        assertTrue(kotlinx.coroutines.runBlocking { phone.vault.trashMany(listOf(file.id)) }.single().isSuccess)
        synchronized(server.unknown) { server.unknown.removeAll { it.endsWith("/trash-batch") } }
        phone.vault.oweFamilyGuard(family.groupId)
        val sent = server.requests.size
        val undo = kotlinx.coroutines.runBlocking { phone.vault.restoreMany(listOf(file)) }.single()
        assertTrue("an Undo the gate refused didn't fail as an item: $undo", undo.exceptionOrNull() is GuardUnsaved)
        val again = kotlinx.coroutines.runBlocking { phone.vault.trashMany(listOf(family.rootId)) }.single()
        assertTrue(again.exceptionOrNull() is GuardUnsaved)
        assertEquals(emptyList<String>(), sentSince(sent))
        assertTrue(server.node(file.id).trashedAt != null)
    }

    /*
     * The ledger refuses writes into the folder (its member list no longer committed here, as after a refusal): a trash,
     * which seals nothing, is refused all the same and sends nothing. Fails if a family write skips require_writable.
     */
    @Test
    fun aFolderTheLedgerWontWriteTakesNothing() {
        val phone = opened()
        val sent = server.requests.size
        phone.vault.areaLedger.uncommit(family.groupId, false)
        assertThrows(FamilyFailure::class.java) { phone.vault.trash(family.fileId) }
        assertNull(server.node(family.fileId).trashedAt)
        assertEquals(emptyList<String>(), sentSince(sent))
    }

    /*
     * A family folder's item moved into this account's own drive (another space) is refused before anything is sent:
     * the server moves within one workspace, and a family key is never re-wrapped under a personal folder.
     */
    @Test
    fun aMoveOutOfTheFamilysSpaceSendsNothing() {
        val phone = opened()
        val sent = server.requests.size
        assertThrows(ApiError::class.java) { phone.vault.move(family.fileId, server.root) }
        assertEquals(family.rootId, server.node(family.fileId).parentId)
        assertEquals(emptyList<String>(), sentSince(sent))
    }

    /*
     * Sam's file moved from the family folder into this account's own files: one upload under the account's keys naming
     * the file at the version read (`moveOf`), and the server deletes the original as it completes. Nothing is trashed, the
     * bytes open in the account's own drive, and the family row leaves this phone. Fails if the move is a copy then a trash
     * (both or neither when the trash fails), leaves `moveOf` out, or keeps the row of a file the server deleted.
     */
    @Test
    fun aMoveToOwnFilesIsOneUploadThatNamesItsSourceAndTrashesNothing() {
        val phone = opened()
        val vault = phone.vault
        val version = server.node(family.fileId).version!!.id
        // What this account said of the file before: a time its bytes don't name, no place, and the hash of something else.
        val before = vault.openVersion(vault.item(family.workspaceId, family.fileId)!!).content
        val old = photoUnread("Recipes.txt", null).copy(taken = PhotoTaken.Utc(5), place = PhotoSpot.None, fingerprint = base64urlEncode(ByteArray(32) { 9 }))
        server.renameAs(family.fileId, "Recipes.txt", mapOf(photoAttribute() to vault.photoValue(old, before.key, family.workspaceId, before.objectId)))
        vault.listChildren(family.rootId, family.workspaceId)
        val sent = server.requests.size
        val moved = vault.moveAcross(family.fileId, server.root, family.workspaceId)!!
        // Its value is of these bytes, sealed anew. The old one lends only what they weren't read for, and never that there is no place.
        val own = vault.ownPhoto(moved)!!
        assertEquals(PhotoTaken.Utc(5), own.taken)
        assertEquals(PhotoSpot.Unknown, own.place)
        assertEquals(base64urlEncode(MessageDigest.getInstance("SHA-256").digest("marker-family".toByteArray())), own.fingerprint)
        val source = server.begins.last().getJSONObject("moveOf")
        assertEquals(family.workspaceId, source.getString("workspaceId"))
        assertEquals(family.fileId, source.getString("nodeId"))
        assertEquals(version, source.getString("versionId"))
        assertNull("the server kept a moved file", runCatching { server.node(family.fileId) }.getOrNull())
        assertTrue(sentSince(sent).none { it.contains("/trash") })
        assertNull(vault.item(family.workspaceId, family.fileId))
        assertEquals(server.root, server.node(moved.id).parentId)
        assertEquals("marker-family", read(vault, moved))
    }

    /*
     * A folder of this account's own files moved into the family folder: the folder is made there through the ledger, its
     * file moved with `moveOf`, and the source folder, left holding nothing, goes to the Trash (never deleted for good).
     * When the file changed on another device meanwhile the server fails the move `stale`: the move says so, the file stays
     * where it was and the folder stays with it. Fails if a folder is trashed while a file in it didn't move, if a file is
     * trashed rather than moved, or if a stale move is taken for done.
     */
    @Test
    fun aFolderMovedIntoTheFamilyGoesToTheTrashOnlyOnceEveryFileInItMoved() {
        for (changed in listOf(false, true)) {
            val phone = opened()
            val vault = phone.vault
            val trips = vault.createFolder(server.root, "Trips $changed")
            val plan = vault.upload(local("Plan.txt", "day one"), "Plan.txt", "text/plain", trips.id, null)
            server.moveSourceChangesAfterBegin = changed
            val sent = server.requests.size
            if (changed) {
                val refused = assertThrows(Refused::class.java) { vault.moveAcross(trips.id, family.rootId) }
                assertEquals(movedMeanwhile("Plan.txt"), refused.message)
                assertEquals(trips.id, server.node(plan.id).parentId)
                assertNull(server.node(trips.id).trashedAt)
            } else {
                val made = vault.moveAcross(trips.id, family.rootId)!!
                assertTrue(vault.nodes.viaLedger(family.workspaceId, made.id))
                val inside = vault.listChildren(made.id, family.workspaceId).single()
                assertEquals("day one", read(vault, inside))
                assertNull(runCatching { server.node(plan.id) }.getOrNull())
                assertTrue(server.node(trips.id).trashedAt != null)
            }
            assertEquals(plan.id, server.begins.last().getJSONObject("moveOf").getString("nodeId"))
            assertTrue(sentSince(sent).none { it.endsWith("/${plan.id}/trash") || it.contains("/purge") || it.contains("/empty") })
            server.moveSourceChangesAfterBegin = false
            vault.close()
        }
    }

    /*
     * A move out of the family folder names its file as it was listed, the change number with the version. Sam renames it
     * between that listing and the upload's begin, which leaves its version as it was: the server refuses the move, the phone
     * says the file changed and stayed, and nothing is made at the destination. Fails if the change number isn't sent, or is
     * another than the listing's: the file would be moved under its old name and Sam's deleted.
     */
    @Test
    fun aFileRenamedSinceItWasListedStaysWhereItWas() {
        val phone = opened()
        val listed = server.node(family.fileId).changeSeq
        var sent: JSONObject? = null
        server.extraRoutes = { method, segments, _, body ->
            if (sent == null && method == "POST" && segments == listOf("drive", "uploads")) {
                sent = body.getJSONObject("moveOf")
                server.renameAs(family.fileId, "Sam renamed it.txt")
            }
            null
        }
        val refused = assertThrows(Refused::class.java) { phone.vault.moveAcross(family.fileId, server.root, family.workspaceId) }
        assertEquals(movedMeanwhile("Recipes.txt"), refused.message)
        assertEquals(listed, sent!!.getInt("changeSeq"))
        assertEquals("Sam renamed it.txt", server.record(family.fileId).name)
        assertEquals(family.rootId, server.node(family.fileId).parentId)
        assertTrue(server.children(server.root).none { it.kind == "file" })
        // Asked again, it moves as it is listed now.
        assertEquals("Sam renamed it.txt", phone.vault.moveAcross(family.fileId, server.root, family.workspaceId)!!.name)
    }

    /*
     * The folder a file is moved into is re-keyed on another device just before the upload begins: the server's `stale` names no
     * move, so the folder is looked up again and the file moves, sealed under the key it has now. Refused the same way again,
     * the file stays, and is never said to be the one that changed. Fails if any `stale` is taken for the source file's.
     */
    @Test
    fun aDestinationReKeyedMeanwhileIsNotTheFilesFault() {
        val phone = opened()
        val saved = phone.vault.createFolder(server.root, "Saved")
        var rekeys = 1
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "uploads") && rekeys-- > 0) server.rekeyFolderAs(saved.id)
            null
        }
        val moved = phone.vault.moveAcross(family.fileId, saved.id, family.workspaceId)!!
        assertEquals("marker-family", read(phone.vault, moved))
        assertNull("the server kept a moved file", runCatching { server.node(family.fileId) }.getOrNull())

        val plan = phone.vault.upload(local("Plan.txt", "day one"), "Plan.txt", "text/plain", family.rootId, null)
        rekeys = 2
        val refused = assertThrows(ApiError::class.java) { phone.vault.moveAcross(plan.id, saved.id, family.workspaceId) }
        assertEquals("stale", refused.code)
        assertEquals(family.rootId, server.node(plan.id).parentId)
    }

    /*
     * Another upload of the file is still running, or a manager has paused this person's changes: the move says that, in the
     * server's words, and sends nothing twice. Fails if either is said as the file having changed, or tried again at once.
     */
    @Test
    fun aMoveRefusedForAnotherReasonSaysIt() {
        val phone = opened()
        val busy = "Another upload of this file was still running, so it stayed where it was. Try again once that has finished."
        val paused = "A group manager has paused changes to this folder."
        for ((answer, words) in listOf(
            (409 to JSONObject().put("code", "stale").put("message", busy).put("data", JSONObject().put("move", "busy"))) to busy,
            (403 to JSONObject().put("code", "held").put("message", paused)) to paused,
        )) {
            var begins = 0
            server.extraRoutes = { method, segments, _, _ -> if (method == "POST" && segments == listOf("drive", "uploads")) { begins++; answer } else null }
            val refused = assertThrows(Refused::class.java) { phone.vault.moveAcross(family.fileId, server.root, family.workspaceId) }
            assertEquals(words, refused.message)
            assertEquals(1, begins)
        }
        assertEquals(family.rootId, server.node(family.fileId).parentId)
    }

    /*
     * #243's last rule: a write's judgement of a record it signs again goes by the pins as this phone's guard allows them.
     * This phone's guard holds Sam first-seen at other keys; the settings (another device, or a server's copy) say Sam is
     * verified at the keys Sam's file is signed with. The rename's form is re-sealed, never ordinary. Fails if the write
     * judgement takes the raw settings pins.
     */
    @Test
    fun aWritesJudgementTakesTheGuardsPinsNeverTheRawSettings() {
        val sam = family.creator
        val other = newPerson()
        val guarded = ContactPin.of(sam.id.lowercase(), "sam@example.org", "Sam Lindqvist", pinOfServed(other.servedKeys(), false), "2026-10-30T00:00:00Z", "added")
        val phone = family.phone()
        phone.vault.commitTrust(sam.id.lowercase(), null, guarded) { it.setPin(guarded, ifOver = null) }
        val raw = ContactPin.ofServed(sam.id.lowercase(), "sam@example.org", "Sam Lindqvist", sam.served, "2026-10-31T00:00:00Z")!!
        server.editSettings { it.pin(raw) }
        accepted(phone)
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        assertEquals("a write judged Sam by the raw settings pin", Integrity.RESEALED, phone.sync.prior(FamilySync.metadataRecord(file.node), family.workspaceId))
        // And the rename goes out re-sealed, so the other phone reads it as this account's re-seal, not Sam's word.
        val renamed = phone.vault.rename(family.fileId, "Old recipes.txt")
        assertNotNull(server.node(renamed.id).signature)
    }
}
