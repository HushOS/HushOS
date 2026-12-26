package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.trust.TrustState
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.ShownVersions
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.VersionsOnScreen
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.sharing.VersionMarks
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
 * Rows drawn from a family write's answer (DriveState.ahead) when the family is cleared from this phone: they go with its
 * other rows, and an answer that lands after the clear isn't drawn. Through the real model, vault and FakeDrive.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyAheadTest {
    @After
    fun cancelUnconfinedScopes() = UnconfinedScopes.cancelAll()

    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    private class Host(val vault: Vault) : FamilyHost {
        override val currentVault: Vault get() = vault
        override val cacheDir: File = RuntimeEnvironment.getApplication().cacheDir
        override val state = MutableStateFlow(DriveState())
        override val familyScope = UnconfinedScopes.create()
        override fun item(id: String): Opened? = vault.item(id)
        override fun updateState(change: (DriveState) -> DriveState) = state.update(change)
        override fun lostSession() = Unit
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-ahead-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
    }

    @After
    fun close() = server.close()

    /*
     * A row of the family's top folder is drawn from a write's answer, there and in a folder of this account's own that
     * isn't listed yet; then the server says this account is no longer in the family. Fails if either copy of its decrypted
     * name stays in the state, or if an answer arriving after the clear may still be drawn.
     */
    @Test
    fun aClearedFamilyTakesItsAnswersRowsAndRefusesLaterOnes() {
        val vault = RuntimeEnvironment.getApplication().let { Vault(it, DriveApi(Shared.session(it)!!)) }
        val host = Host(vault)
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        val made = vault.listChildren(family.rootId, family.workspaceId).first()
        assertTrue("drawn while the family is admitted", model.drawsAnswer(family.rootId, made))
        host.state.update { it.withRow(family.rootId, made).withRow("own-folder", made) }
        assertEquals(setOf(family.rootId, "own-folder"), host.state.value.ahead.keys)
        family.notMember = true
        runBlocking { model.refreshFamily(family.summary) }
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertEquals(emptyMap<String, List<DriveState.Ahead>>(), host.state.value.ahead)
        assertFalse("an answer after the clear isn't drawn", model.drawsAnswer(family.rootId, made))
    }

    /*
     * What the versions of a file were found to carry goes with that file's family. Fails if the family's stays in the state, or if a
     * file of this account's own loses its warning because some family was cleared.
     */
    @Test
    fun aClearedFamilyTakesOnlyItsOwnFilesVersionMarks() {
        val vault = RuntimeEnvironment.getApplication().let { Vault(it, DriveApi(Shared.session(it)!!)) }
        val own = server.file(server.root, "own.txt", "own".toByteArray()).let { id -> vault.listChildren(server.root).single { it.id == id } }
        fun after(item: (Vault) -> Opened): DriveState {
            val host = Host(vault)
            val model = FamiliesModel(host)
            family.notMember = false
            runBlocking { model.refreshFamilies() }
            val shown = ShownVersions(item(vault), emptyList(), emptyMap())
            host.state.update {
                it.copy(versions = VersionsOnScreen(shown.item.node.workspaceId, shown.item.id).asked(1).answered(1, shown),
                    versionsJudged = VersionMarks.Judged(shown, TrustState.Loading, 0, emptyMap()))
            }
            family.notMember = true
            runBlocking { model.refreshFamily(family.summary) }
            assertEquals(FamilyState.Wiped, model.states[family.groupId])
            return host.state.value
        }
        assertEquals(listOf(true, true), after { own }.let { listOf(it.versions != null, it.versionsJudged != null) })
        assertEquals(listOf(false, false), after { it.listChildren(family.rootId, family.workspaceId).first() }.let { listOf(it.versions != null, it.versionsJudged != null) })
    }
}
