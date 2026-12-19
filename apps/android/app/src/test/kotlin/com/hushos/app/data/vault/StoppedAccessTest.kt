package com.hushos.app.data.vault

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.SharedAgain
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.freshMirror
import com.hushos.app.data.trust.addContact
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

/* Stopping someone's access, and the key change it owes the item, when the stop itself doesn't go smoothly. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StoppedAccessTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val file = server.file(server.root, "plan.txt", "plan".toByteArray())
    private lateinit var vault: Vault

    @Before
    fun share() {
        FamilyFixture.signIn(server, "stopped-access-test")
        freshMirror()
        server.pinGrace()
        vault = vault()
        vault.listChildren(server.root)
    }

    @After
    fun close() {
        freshMirror()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun vault() = Vault(app, DriveApi(Shared.session(app)!!))
    private fun owed() = PendingRotations.of(app).all()

    /*
     * The server ends Grace's share and the answer never comes. Her row is gone from the sheet, so nobody presses Stop again:
     * the next start changes the file's keys, which her old one still opened. Fails if the key change is forgotten with the
     * answer, and a later version of the file opens with the key she has.
     */
    @Test
    fun aStopWhoseAnswerIsLostStillChangesTheKeys() {
        val item = vault.item(file)!!
        val shared = vault.share(item, vault.contacts().single(), "viewer").share
        val before = server.node(file).keyEpoch
        server.dropReply = { method, path -> method == "DELETE" && path.startsWith("drive/shares/") }
        try { assertThrows(Unreachable::class.java) { vault.revokeShare(shared, item) } } finally { server.dropReply = null }
        assertTrue("it landed", server.liveShares.isEmpty())

        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertTrue("new keys", server.node(file).keyEpoch > before)
        assertEquals("plan.txt", server.record(file).name)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /*
     * A stop the server refuses changes nothing, so it owes no key change; one an earlier stop still owes stays owed. Fails
     * if a refusal has every key of the item changed at the next start, or forgets the earlier stop's change.
     */
    @Test
    fun aRefusedStopOwesNothingOfItsOwn() {
        val item = vault.item(file)!!
        val shared = vault.share(item, vault.contacts().single(), "viewer").share
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "DELETE" && segments.getOrNull(1) == "shares") 409 to JSONObject().put("code", "conflict").put("message", "Shared again") else null
        }
        assertThrows(SharedAgain::class.java) { vault.revokeShare(shared, item) }
        assertEquals(emptyList<Pair<String, String>>(), owed())
        PendingRotations.of(app).add(server.workspace, file)
        assertThrows(SharedAgain::class.java) { vault.revokeShare(shared, item) }
        assertEquals(listOf(server.workspace to file), owed())
        server.extraRoutes = null
    }

    /*
     * Henry's access is stopped while the file's keys change for Grace's stop, which had read the ledger with him still in
     * it; the app stops before his own key change has its turn. The file is owed one still, and the next start does it. Fails
     * if the first run's end clears what the second stop owes: the keys it sealed stay open to Henry for good.
     */
    @Test
    fun aStopDuringAnothersKeyChangeIsStillOwedItsOwn() {
        server.another("henry@example.org", "Henry")
        vault.addContact("henry@example.org", null)
        val item = vault.item(file)!!
        val (grace, henry) = listOf("Grace", "Henry").map { name -> vault.share(item, vault.loadSettings().contacts.values.single { it.name == name }, "viewer").share }
        vault.revokeShare(grace, item)
        var stopped = false
        server.beforeAnswer = { _, path -> if (path.endsWith("rotation/nodes") && !stopped) { stopped = true; vault.revokeShare(henry, item) } }
        try { vault.rotate(item) } finally { server.beforeAnswer = null }
        assertTrue("stopped meanwhile", stopped && server.liveShares.isEmpty())
        assertEquals(listOf(server.workspace to file), owed())
        val first = server.node(file).keyEpoch

        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertTrue("new keys again", server.node(file).keyEpoch > first)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /* A phone with no room to note the key change. Fails if the stop then leaves the file under the keys Grace has. */
    @Test
    fun aFullPhoneStillChangesTheKeys() {
        val item = vault.item(file)!!
        val shared = vault.share(item, vault.contacts().single(), "viewer").share
        val before = server.node(file).keyEpoch
        // Where the record is written first: nothing can be.
        assertTrue(java.io.File(app.filesDir, PendingRotations.FILE + ".next").mkdir())
        vault.revokeShare(shared, item)
        assertEquals(1, vault.rotate(item).done)
        assertTrue(server.node(file).keyEpoch > before)
    }

    /*
     * Two key changes are owed, and another run finishes the second while the first is under way. Fails if its keys are
     * changed once more for nothing.
     */
    @Test
    fun aKeyChangeFinishedMeanwhileIsNotDoneAgain() {
        val other = server.file(server.root, "other.txt", "other".toByteArray())
        vault.buildCatalogue()
        val pending = PendingRotations.of(app)
        pending.add(server.workspace, file)
        pending.add(server.workspace, other)
        val before = server.node(other).keyEpoch
        server.beforeAnswer = { _, path -> if (path.endsWith("$file/rotation/nodes")) pending.remove(server.workspace, other) }
        try { assertEquals(1, vault.finishRotations()) } finally { server.beforeAnswer = null }
        assertEquals(before, server.node(other).keyEpoch)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /*
     * Three key changes are owed; the second's file is in a folder in the Trash, which the server doesn't list. The third goes
     * ahead, and the second stays owed until the folder is back. Fails if it holds up the third, or is let go of: restored,
     * the file would open with the keys the stopped share had.
     */
    @Test
    fun aKeyChangeInATrashedFolderStaysOwedAndHoldsUpNoOther() {
        val folder = server.folder(server.root, "Folder")
        val inside = server.file(folder, "inside.txt", "inside".toByteArray())
        val third = server.file(server.root, "third.txt", "third".toByteArray())
        val pending = PendingRotations.of(app)
        listOf(file, inside, third).forEach { pending.add(server.workspace, it) }
        server.trash(folder)
        val (held, before) = server.node(inside).keyEpoch to server.node(third).keyEpoch
        vault.buildCatalogue()
        assertEquals(2, vault.finishRotations())
        assertTrue(server.node(third).keyEpoch > before)
        assertEquals(held, server.node(inside).keyEpoch)
        assertEquals(listOf(server.workspace to inside), owed())

        server.node(folder).trashedAt = null
        server.touch(folder)
        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertTrue(server.node(inside).keyEpoch > held)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }
}
