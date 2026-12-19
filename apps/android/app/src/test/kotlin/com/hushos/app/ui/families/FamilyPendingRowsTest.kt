package com.hushos.app.ui.families

import androidx.work.WorkInfo
import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.PendingUploads
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
 * What a family folder's listing and removal do to the rows drawn ahead of the server (PendingRow, DriveState.ahead),
 * through the real model, vault and FakeDrive.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyPendingRowsTest {
    @After
    fun cancelUnconfinedScopes() = UnconfinedScopes.cancelAll()

    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    private class Host(var vault: Vault?) : FamilyHost {
        override val currentVault: Vault? get() = vault
        override val cacheDir: File = RuntimeEnvironment.getApplication().cacheDir
        override val state = MutableStateFlow(DriveState())
        override val familyScope = UnconfinedScopes.create()
        override fun item(id: String): Opened? = vault?.item(id)
        override fun updateState(change: (DriveState) -> DriveState) = state.update(change)
        override fun lostSession() = Unit
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-pending-rows-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
    }

    @After
    fun close() {
        server.dropReply = null
        server.extraRoutes = null
        server.close()
    }

    private fun vault() = RuntimeEnvironment.getApplication().let { Vault(it, DriveApi(Shared.session(it)!!)) }

    /*
     * A folder made in the family's top folder while its listing was out is drawn there (`aheadOfFirst`); the server then says this
     * account is no longer in the family. The clear takes it with the rest. Fails if it stays to be drawn over the
     * family's words.
     */
    @Test
    fun aRemovalTakesTheFolderMadeWhileItsFolderLoaded() {
        val vault = vault()
        val host = Host(vault)
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        val made = vault.listChildren(family.rootId, family.workspaceId).first()
        host.state.update { it.withRow(family.rootId, made) }
        assertEquals(listOf(made.id), host.state.value.aheadOfFirst(family.rootId).map { it.id })
        family.notMember = true
        runBlocking { model.refreshFamily(family.summary) }
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertEquals(emptyList<String>(), host.state.value.aheadOfFirst(family.rootId).map { it.id })
    }

    /* The rows of one upload that landed in the family's top folder, its node unknown, the feed pulled since; queued by this process. */
    private fun landed(): PendingUploads {
        val uploads = PendingUploads { true }
        val info = WorkInfo(UUID.randomUUID(), WorkInfo.State.SUCCEEDED, setOf(TransferQueue.TAG, TransferQueue.ADDING, TransferQueue.INTO + family.rootId))
        uploads.follow(listOf(info), { "Notes.txt" })
        uploads.pulled(DriveState.stamp())
        return uploads
    }

    /*
     * An upload's row waiting on a family folder: a listing the server never answered keeps it, one that was drawn settles
     * it. Fails if a listing that failed counts as listed.
     */
    @Test
    fun aFamilyListingThatFailsKeepsALandedRow() {
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        runBlocking { model.refreshFolder(family.rootId) }
        assertTrue(host.state.value.folders.containsKey(family.rootId))
        val uploads = landed()
        fun settled() = uploads.accounted(host.state.value) { !model.admitsFolder(it) }.size
        server.dropReply = { _, path -> path.endsWith("/children") }
        runBlocking { model.refreshFolder(family.rootId) }
        assertEquals(0, settled())
        server.dropReply = null
        runBlocking { model.refreshFolder(family.rootId) }
        assertEquals(1, settled())
    }

    /*
     * The server says the family folder a file landed in is gone: its rows go, and the upload's row with them. Fails if the
     * row waits for a listing that can never come.
     */
    @Test
    fun aFamilyFolderThatIsGoneTakesALandedRow() {
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies(); model.refreshFolder(family.rootId) }
        assertTrue(host.state.value.folders.containsKey(family.rootId))
        val uploads = landed()
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "GET" && segments.lastOrNull() == "children") 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.") else null
        }
        runBlocking { model.refreshFolder(family.rootId) }
        assertFalse(host.state.value.folders.containsKey(family.rootId))
        assertEquals(1, uploads.accounted(host.state.value) { !model.admitsFolder(it) }.size)
    }

    /*
     * This account is removed from the family while an upload's row waits on its folder: the row, the file's name in it, goes
     * with what the clear takes. Fails if it stays in what the screens draw from until the session ends.
     */
    @Test
    fun aRemovalTakesALandedRow() {
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        val uploads = landed()
        assertEquals(0, uploads.accounted(host.state.value) { !model.admitsFolder(it) }.size)
        family.notMember = true
        runBlocking { model.refreshFamily(family.summary) }
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertEquals(1, uploads.accounted(host.state.value) { !model.admitsFolder(it) }.size)
        assertEquals(emptyList<String>(), uploads.rows.map { it.name })
    }
}
