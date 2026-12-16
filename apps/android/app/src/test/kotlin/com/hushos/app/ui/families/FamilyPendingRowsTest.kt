package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.drive.DriveState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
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

    /*
     * A family folder's listing says whether it was accepted: drawn, it was; one the server never answered was not, and an
     * upload's row waiting on it stays. Fails if a listing that failed counts as listed.
     */
    @Test
    fun aFamilyListingThatFailsIsNotAccepted() {
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        assertTrue(runBlocking { model.refreshFolder(family.rootId) })
        assertTrue(host.state.value.folders.containsKey(family.rootId))
        server.dropReply = { _, path -> path.endsWith("/children") }
        assertFalse(runBlocking { model.refreshFolder(family.rootId) })
        assertEquals(emptySet<String>(), runBlocking { model.relistAccepted(listOf(family.rootId)) })
    }
}
