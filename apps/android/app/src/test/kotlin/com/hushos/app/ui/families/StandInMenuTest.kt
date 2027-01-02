package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyMemberRef
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilyView
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.drive.DriveState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/* Who a manager is offered as the stand-in, what is asked, and what is said, through the real model. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StandInMenuTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private lateinit var host: Host
    private lateinit var model: FamiliesModel

    private class Host(@Volatile var vault: Vault) : FamilyHost {
        override val currentVault: Vault get() = vault
        override val cacheDir: File = RuntimeEnvironment.getApplication().cacheDir
        override val state = MutableStateFlow(DriveState())
        override val familyScope = UnconfinedScopes.create()
        val said = java.util.concurrent.CopyOnWriteArrayList<String>()
        override fun item(id: String): Opened? = vault.item(id)
        override fun updateState(change: (DriveState) -> DriveState) = state.update(change)
        override fun lostSession() {}
        override fun notice(text: String, untilRead: Boolean) { said.add(text) }
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "stand-in-menu-test")
        family = FamilyFixture(server)
        family.mayaManages()
        family.samLetsIn(server.grace)
        family.storePin(family.pin(family.chain))
        val app = RuntimeEnvironment.getApplication()
        host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        model = FamiliesModel(host)
    }

    @After
    fun close() {
        UnconfinedScopes.cancelAll()
        server.close()
    }

    private val view: FamilyView get() = (model.states[family.groupId] as FamilyState.Accepted).view
    private val ref get() = FamilyMemberRef(server.grace.id, "grace@example.org", "Grace Hopper")
    private fun item(userId: String = server.grace.id, over: FamilyView = view) = standInItem(model, family.groupId, over,
        over.members.single { it.userId.equals(userId, ignoreCase = true) }, ref) { ref }
    private fun settle() {
        val end = System.currentTimeMillis() + 15_000
        while (model.roleBusy != null && System.currentTimeMillis() < end) Thread.sleep(20)
    }
    private fun switchOn() {
        val served = server.extraRoutes
        server.extraRoutes = { method, parts, query, body ->
            if (parts == listOf("drive", "capabilities")) 200 to JSONObject().put("identityV3", true) else served?.invoke(method, parts, query, body)
        }
    }

    @Test
    fun offeredOnceTheServerTakesOneAndAskedBeforeItIsSigned() {
        runBlocking { model.refreshFamilies(force = true); model.noteStandIns(model.begin()!!) }
        assertNull(item())
        switchOn()
        runBlocking { model.noteStandIns(model.begin()!!) }
        // Sam manages the family already, and over settings this app can't read nothing is offered.
        assertNull(item(family.creator.id))
        assertNull(item(over = view.copy(unknownPolicies = true)))
        val (label, ask) = item()!!
        assertEquals("Make them the stand-in", label)
        ask()
        assertEquals(RoleAsk(family.groupId, ref, RoleKind.STAND_IN), model.roleAsk)
        assertTrue(family.rotatingCalls.isEmpty())
        model.confirmRole()
        settle()
        assertEquals(listOf("Grace is the stand-in"), host.said.toList())
        // Ending it is offered whatever the server takes now, and goes without a question.
        model.reset()
        runBlocking { model.refreshFamilies(force = true) }
        val (end, stop) = item()!!
        assertEquals("Stop being the stand-in", end)
        stop()
        settle()
        assertEquals("Grace is no longer the stand-in", host.said.last())
        // The page is drawn anew after it is said.
        val until = System.currentTimeMillis() + 15_000
        while (view.standIn != null && System.currentTimeMillis() < until) Thread.sleep(20)
        assertNull(view.standIn)
    }

    @Test
    fun theQuestionSaysWhoIsReplaced() {
        val (title, body, action) = standInQuestion("Sam", "Pat", "Walker")
        assertEquals(listOf("Make Sam the stand-in?", "Make stand-in"), listOf(title, action))
        assertEquals("If nobody who manages Walker opens HushOS for 30 days, Sam can take over. Everyone in the family sees this. Sam replaces Pat.", body)
        assertEquals("If nobody who manages Walker opens HushOS for 30 days, Sam can take over. Everyone in the family sees this.", standInQuestion("Sam", null, "Walker").second)
    }
}
