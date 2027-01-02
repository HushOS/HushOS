package com.hushos.app.data.families

import com.hushos.app.data.shownRemoval
import com.hushos.app.data.shownChanges
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.vault.TrashGate
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.vault.TrashList
import com.hushos.app.data.vault.UnreadTrash
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.ui.drive.TrashWords
import com.hushos.core.NodeKeyContext
import com.hushos.core.base64urlDecode
import com.hushos.core.nodeOpen
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.Timeout
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

/*
 * A family folder's Trash through the real Vault, the core's area ledger and FakeDrive: what is listed, and where a restore
 * and a delete forever go. Deleting is for good and for everyone in the family, so each test names the wrong target, the
 * missing gate or the stale state it fails on. iOS's FamilyTrashTests are the same cases.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyTrashTest {
    // A wait that never ends fails here rather than holding the whole suite.
    @get:Rule val limit: Timeout = Timeout.builder().withTimeout(90, TimeUnit.SECONDS).withLookingForStuckThread(true).build()

    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private lateinit var trips: String
    private lateinit var beach: String

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-trash-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        trips = server.folder(family.rootId, "Trips")
        beach = server.file(trips, "Beach.txt", "sand".toByteArray())
        // The file first, then its folder, then Recipes.txt: newest last.
        for ((index, id) in listOf(beach, trips, family.fileId).withIndex()) {
            server.trash(id)
            server.node(id).trashedAt = "2026-12-0${index + 1}T00:00:00Z"
        }
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun opened(): FamilyFixture.Phone = family.phone().also { phone -> assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted) }
    private fun FamilyFixture.Phone.trash(): TrashList = vault.familyTrash(family.workspaceId)
    private fun TrashList.row(id: String): TrashItem = rows.single { it.item.id == id }
    private val gate get() = TrashGate(family.groupId) { true }
    private fun sentSince(count: Int) = synchronized(server.requests) { server.requests.drop(count).filter { !it.startsWith("GET") } }

    /* Each row with the folders above it and where it was, the family folder by its own name. Fails if the top reads "Files". */
    @Test
    fun everyRowIsListedWithWhereItWas() {
        val list = opened().trash()
        assertEquals(setOf(beach, trips, family.fileId), list.rows.map { it.item.id }.toSet())
        assertEquals(listOf("Trips", "Photos"), list.row(beach).above.map { it.name })
        assertTrue(list.row(beach).parentTrashed)
        assertEquals("Trips", list.row(beach).wasIn)
        assertEquals("Photos", list.row(family.fileId).wasIn)
        assertTrue(!list.unopened && list.unread.isEmpty())
    }

    /* The server says which rows this person may delete; one from before the rule says nothing, and lets every member. */
    @Test
    fun eachRowSaysWhetherItIsTheirsToDelete() {
        val phone = opened()
        assertTrue(phone.trash().rows.all { it.mayDelete })
        server.mayDelete = mapOf(family.fileId to false, beach to true)
        assertEquals(listOf(family.fileId), phone.trash().rows.filterNot { it.mayDelete }.map { it.item.id })
    }

    /* A row whose key doesn't open here is missing and said to be. Fails if it is left out in silence: an empty Trash. */
    @Test
    fun aRowThatDoesntOpenIsSaidToBeMissing() {
        server.node(family.fileId).keyEnvelope = server.node(beach).keyEnvelope
        val list = opened().trash()
        assertEquals(listOf(UnreadTrash(family.fileId, setOf(family.rootId))), list.unread)
        assertFalse("one unreadable row was taken for a whole folder that didn't open", list.unopened)
        assertEquals(setOf(beach, trips), list.rows.map { it.item.id }.toSet())
    }

    /* Fails if a delete forever names this account's own workspace, as the personal purge always did (the server finds nothing there). */
    @Test
    fun aDeleteForeverGoesToTheFamilysWorkspace() {
        val phone = opened()
        phone.vault.purge(phone.trash().row(family.fileId).item, gate)
        assertNull(runCatching { server.node(family.fileId) }.getOrNull())
        assertNotNull(server.node(trips))
        assertEquals(setOf(beach, trips), phone.trash().rows.map { it.item.id }.toSet())
    }

    /*
     * Its folder in the Trash too: the file comes back in the family folder's own top folder, its key wrapped under that
     * folder's key. Fails if it is wrapped under this account's top folder, whose key no one else in the family has.
     */
    @Test
    fun anItemWhoseFolderIsTrashedComesBackAtTheFamilyFoldersTop() {
        val phone = opened()
        val row = phone.trash().row(beach)
        val key = server.keyOf(beach)
        val back = phone.vault.restore(row, family.rootId)
        assertEquals(family.rootId, back.node.parentId)
        val node = server.node(beach)
        assertNull(node.trashedAt)
        assertEquals(family.rootId, node.parentId)
        assertArrayEquals(key, nodeOpen(NodeKeyContext(family.workspaceId, beach, family.rootId, node.parentKeyEpoch.toULong(), node.keyEpoch.toULong()),
            server.keyOf(family.rootId), base64urlDecode(node.keyEnvelope)))
        // The file's own epoch, not the top folder's: what the server checks the wrapped key by.
        assertNotEquals(node.parentKeyEpoch, node.keyEpoch)
        assertEquals(listOf<Long?>(node.keyEpoch), server.wrapsNamed.toList())
    }

    /* Without the folder it would go to, nothing is guessed and nothing sent. */
    @Test
    fun withoutItsTopFolderNothingIsSent() {
        val phone = opened()
        val row = phone.trash().row(beach)
        val sent = server.requests.size
        assertThrows(FamilyUnavailable::class.java) { phone.vault.restore(row) }
        assertEquals(emptyList<String>(), sentSince(sent))
    }

    /* The server says a key change hasn't reached the top folder: said plainly, and the item stays for another try. */
    @Test
    fun aTopFolderWaitingForAKeyChangeSaysToWait() {
        val phone = opened()
        server.rotatingRestores = 1
        val refused = runCatching { phone.vault.restore(phone.trash().row(beach), family.rootId) }.exceptionOrNull()!!
        assertEquals("This folder is being updated. Try again in a moment.", TrashWords.problem(refused))
        assertNotNull(phone.trash().row(beach))
        phone.vault.restore(phone.trash().row(beach), family.rootId)
        assertNull(server.node(beach).trashedAt)
    }

    /*
     * The same key change as this phone's own ledger knows it: "Trips" is still under the previous top folder's key, so a
     * file trashed from it isn't wrapped again before the walk reached it. Fails if a key a removed member holds is wrapped
     * under the family's new one; where it was, no key moves and it comes back.
     */
    @Test
    fun anItemTheKeyChangeHasntReachedIsNotWrappedUnderTheNewTop() {
        family.replaceKeys()
        val phone = opened()
        val list = phone.trash()
        val sent = server.requests.size
        val refused = runCatching { phone.vault.restore(list.row(beach), family.rootId) }.exceptionOrNull()!!
        assertEquals("This folder is being updated. Try again in a moment.", TrashWords.problem(refused))
        assertEquals(emptyList<String>(), sentSince(sent))
        phone.vault.restore(list.row(trips).copy(parentTrashed = false))
        phone.vault.restore(list.row(beach).copy(parentTrashed = false))
        assertNull(server.node(beach).trashedAt)
        assertEquals(trips, server.node(beach).parentId)
    }

    /* Fails if a delete forever or a restore checks only what the screen offered: the family's guard isn't stored. */
    @Test
    fun nothingIsDeletedOrRestoredWhileTheGuardIsOwed() {
        val phone = opened()
        val list = phone.trash()
        family.leaveGuardOwed(phone.vault)
        val sent = server.requests.size
        assertThrows(GuardUnsaved::class.java) { phone.vault.purge(list.row(family.fileId).item, gate) }
        assertThrows(GuardUnsaved::class.java) { phone.vault.restore(list.row(family.fileId)) }
        assertEquals(emptyList<String>(), sentSince(sent))
        assertNotNull(server.node(family.fileId))
    }

    /*
     * The family let go of (a removal, a fork) while a page of its Trash is out, and while its rows are still on screen.
     * Fails if the late page opens anything, or a row of a family this phone isn't in any more is deleted.
     */
    @Test
    fun afterTheFamilyIsLetGoOfNothingIsReadOrDeleted() {
        val phone = opened()
        val row = phone.trash().row(family.fileId)
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "GET" && path.endsWith("/trash")) { asked.countDown(); answer.await(30, TimeUnit.SECONDS) } }
        val outcome = AtomicReference<Result<TrashList>>()
        val reading = thread { outcome.set(runCatching { phone.trash() }) }
        assertTrue(asked.await(30, TimeUnit.SECONDS))
        phone.vault.areaLedger.clear()
        phone.vault.forgetWorkspaces(listOf(family.workspaceId))
        answer.countDown()
        reading.join(30_000)
        assertTrue("a page that answered after the family was let go of was shown", outcome.get().exceptionOrNull() is FamilyFailure)
        assertNull(phone.vault.item(family.workspaceId, beach))
        server.beforeAnswer = null
        val sent = server.requests.size
        assertTrue(runCatching { phone.vault.purge(row.item, gate) }.isFailure)
        assertEquals(emptyList<String>(), sentSince(sent))
        assertNotNull(server.node(family.fileId))
    }

    /* The same with nothing in the Trash: fails if a family this phone isn't in any more reads as an empty Trash. */
    @Test
    fun aFamilyLetGoOfNeverReadsAsAnEmptyTrash() {
        for (id in listOf(family.fileId, trips, beach)) server.node(id).trashedAt = null
        val phone = opened()
        assertTrue(phone.trash().rows.isEmpty())
        server.beforeAnswer = { method, path -> if (method == "GET" && path.endsWith("/trash")) phone.vault.forgetWorkspaces(listOf(family.workspaceId)) }
        assertThrows(FamilyFailure::class.java) { phone.trash() }
    }

    /*
     * The server lists the family's file among this account's own Trash, and it opens here. Fails if My files' Trash shows it
     * (its Empty Trash would delete it for everyone in the family), or if a write confirmed in My files' reaches it.
     */
    @Test
    fun myFilesTrashNeverReachesAFamilysFile() {
        val phone = opened()
        val row = phone.trash().row(family.fileId)
        val receipt = server.file(server.root, "Receipt.txt", "paid".toByteArray())
        server.trash(receipt)
        server.trashAlsoLists = family.workspaceId
        assertEquals(listOf("Receipt.txt"), phone.vault.trash().map { it.item.name })
        val sent = server.requests.size
        assertThrows(Refused::class.java) { phone.vault.purge(row.item, TrashGate(null) { true }) }
        assertThrows(Refused::class.java) { phone.vault.restore(row, gate = TrashGate(null) { true }) }
        // Nor a family's Trash another family's, nor this account's own.
        assertThrows(FamilyFailure::class.java) { phone.vault.purge(row.item, TrashGate(java.util.UUID.randomUUID().toString()) { true }) }
        val own = phone.vault.trash().single()
        assertThrows(FamilyFailure::class.java) { phone.vault.purge(own.item, gate) }
        assertEquals(emptyList<String>(), sentSince(sent))
        assertNotNull(server.node(family.fileId))
    }

    /*
     * The family's check stops answering while a restore lists its top folder, or while a delete waits to be sent again after
     * a lost answer: the ledger still says writable, the screens no longer do. Fails if they are asked only before the first.
     */
    @Test
    fun whatTheScreensKnowIsAskedAgainAsTheWriteGoes() {
        val phone = opened()
        val list = phone.trash()
        var sent = server.requests.size
        val listed = { synchronized(server.requests) { server.requests.drop(sent).any { "children" in it } } }
        assertFalse(listed())
        assertThrows(FamilyFailure::class.java) { phone.vault.restore(list.row(beach), family.rootId, TrashGate(family.groupId) { !listed() }) }
        assertTrue(listed())
        assertEquals(emptyList<String>(), sentSince(sent))
        // The first send's answer is lost; the second is asked for afresh.
        sent = server.requests.size
        var asked = 0
        server.dropReply = { method, path -> method == "DELETE" && path.endsWith(family.fileId) }
        assertThrows(FamilyFailure::class.java) { phone.vault.purge(list.row(family.fileId).item, TrashGate(family.groupId) { asked++ == 0 }) }
        assertEquals(1, sentSince(sent).size)
    }

    /*
     * The check stops answering while the request waits at the vault's final gate (a family check holds its lock): the last
     * moment before it goes. Fails if leave is asked for before that gate and not past it, for a delete, a restore where it
     * was, one to the top, My files' Trash emptied by the server, or earlier versions: one, all of a file's, all of the drive's.
     */
    @Test
    fun leaveTakenBackAtTheFinalGateSendsNothing() {
        val phone = opened()
        val list = phone.trash()
        val sent = server.requests.size
        var leave = true
        val held = TrashGate(family.groupId) { leave }
        // A family write passes the gate as it is prepared and again as it goes: leave is taken back at the last one.
        var passes = 0
        phone.vault.beforeWriteGate = { if (passes-- == 0) leave = false }
        fun refused(passing: Int, write: () -> Unit) {
            passes = passing
            leave = true
            assertThrows(FamilyFailure::class.java) { write() }
            assertFalse("the last gate was never reached", leave)
        }
        refused(1) { phone.vault.purge(list.row(family.fileId).item, held) }
        refused(1) { phone.vault.restore(list.row(family.fileId), gate = held) }
        refused(1) { phone.vault.restore(list.row(beach), family.rootId, held) }
        refused(0) { phone.vault.emptyTrash(com.hushos.app.data.drive.TrashShown.EVERYTHING, TrashGate(null) { leave }) }
        refused(1) { phone.vault.discardVersion(list.row(family.fileId).item, earlier) { leave } }
        refused(1) { phone.vault.discardHistory(list.row(family.fileId).item, "v", shownChanges(1), null) { leave } }
        refused(1) { phone.vault.discardEarlierVersions(shownRemoval()) { leave } }
        assertEquals("a write went after leave was taken back", emptyList<String>(), sentSince(sent))
        // The same requests with leave still given go.
        phone.vault.beforeWriteGate = null
        leave = true
        phone.vault.restore(list.row(beach), family.rootId, held)
        phone.vault.purge(list.row(family.fileId).item, held)
        assertEquals(2, sentSince(sent).size)
    }

    private val earlier = VersionListView("v", "o", "", "ready", 3u, "n", null, false, "")

    /* The app locks, or the person signs out, at the last moment before a delete for good leaves the phone. Fails if any of them goes. */
    @Test
    fun nothingIsDeletedForGoodOnceTheSessionIsOver() {
        val deletes = listOf<(Vault, Opened, () -> Boolean) -> Unit>(
            { vault, file, last -> vault.discardVersion(file, earlier, last) }, { vault, file, last -> vault.discardHistory(file, "v", shownChanges(1), null, last) },
            { vault, _, last -> vault.discardEarlierVersions(shownRemoval(), last) }, { vault, file, last -> vault.purge(file, TrashGate(family.groupId, last)) },
            { vault, _, last -> vault.emptyTrash(com.hushos.app.data.drive.TrashShown.EVERYTHING, TrashGate(null, last)) },
        )
        for (locks in listOf(true, false)) for ((at, delete) in deletes.withIndex()) {
            val phone = opened()
            val file = phone.trash().row(family.fileId).item
            val sent = server.requests.size
            var asked = 0
            assertThrows("$at $locks", SessionEnded::class.java) { delete(phone.vault, file) { asked++; if (locks) FamilySessions.lock() else phone.vault.close(); true } }
            assertEquals("$at $locks", 1, asked)
            assertEquals("$at $locks", emptyList<String>(), sentSince(sent))
        }
    }

    /*
     * The server puts a folder of this account's own drive above a family file. Fails if it is opened and taken for the file's
     * parent: the row would say it was in it, and deleting that folder would count the file as gone too.
     */
    @Test
    fun aFolderOfAnotherDriveIsNoParentInTheFamilysTrash() {
        val own = server.folder(server.root, "Private")
        val phone = opened()
        assertEquals("the folder opens here", "Private", phone.vault.listChildren(server.root).single { it.id == own }.name)
        assertEquals(listOf("Photos"), phone.trash().row(family.fileId).above.map { it.name })
        server.trashAlsoAbove = mapOf(family.fileId to own)
        val list = phone.trash()
        assertTrue(list.rows.none { row -> row.item.id == family.fileId || row.above.any { it.id == own } })
        assertEquals(listOf(UnreadTrash(family.fileId, setOf(family.rootId))), list.unread)
        assertEquals(2, list.rows.size)
    }

    /* Something else in the top folder doesn't open on this phone. Fails if a restore there needs every item in it to. */
    @Test
    fun aRestoreToTheTopOpensOnlyThatFolder() {
        val phone = opened()
        val row = phone.trash().row(beach)
        val odd = server.file(family.rootId, "Odd.txt", "x".toByteArray())
        server.node(odd).keyEnvelope = server.node(beach).keyEnvelope
        phone.vault.restore(row, family.rootId, gate)
        assertEquals(family.rootId, server.node(beach).parentId)
    }

    /* A row of someone else's drive is never deleted forever from here. Fails if anything not a family's is taken for one's own. */
    @Test
    fun aRowOfAnotherDriveIsNeverDeletedForever() {
        val phone = opened()
        val item = phone.trash().row(family.fileId).item
        val theirs = item.copy(node = item.node.copy(workspaceId = java.util.UUID.randomUUID().toString()))
        val sent = server.requests.size
        assertThrows(Refused::class.java) { phone.vault.purge(theirs, TrashGate(null) { true }) }
        assertEquals(emptyList<String>(), sentSince(sent))
    }
}
