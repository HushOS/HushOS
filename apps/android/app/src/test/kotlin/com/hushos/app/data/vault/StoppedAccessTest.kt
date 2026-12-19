package com.hushos.app.data.vault

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.SharedAgain
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.freshMirror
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
}
