package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyMemberRef
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilyTakeover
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/* What the stand-in's own page offers, and that the page knows of managing once a kept take-over landed, through the real model. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TakeOverTest {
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
        FamilyFixture.signIn(server, "take-over-test")
        family = FamilyFixture(server)
        family.samLetsIn(server.grace)
        family.samNamesStandIn(family.member.id)
        family.storePin(family.pin(family.chain))
        host = opened()
        model = FamiliesModel(host)
        val served = server.extraRoutes
        server.extraRoutes = { method, parts, query, body ->
            if (parts == listOf("drive", "capabilities")) 200 to JSONObject().put("identityV3", on) else served?.invoke(method, parts, query, body)
        }
    }
    private fun opened() = RuntimeEnvironment.getApplication().let { Host(Vault(it, DriveApi(Shared.session(it)!!))) }
    @Volatile private var on = true

    @After
    fun close() {
        UnconfinedScopes.cancelAll()
        server.close()
    }

    private val me get() = family.member.id
    private val view: FamilyView get() = (model.states[family.groupId] as FamilyState.Accepted).view
    private val ref get() = FamilyMemberRef(me, "me@example.org", "Maya")
    private fun item(over: FamilyView = view) = ownTakeoverItem(model, family.groupId, over, ref)
    private fun settle() {
        val end = System.currentTimeMillis() + 15_000
        while (model.roleBusy != null && System.currentTimeMillis() < end) Thread.sleep(20)
    }
    private fun until(offered: String) {
        val end = System.currentTimeMillis() + 15_000
        while (item()?.first != offered && System.currentTimeMillis() < end) Thread.sleep(20)
        assertEquals(offered, item()?.first)
    }
    private fun open() = runBlocking { model.refreshFamilies(force = true); model.noteStandIns(model.begin()!!) }

    @Test
    fun askedFromOnesOwnRowAndTakenBackThere() {
        on = false
        open()
        assertNull(item())
        on = true
        open()
        // Nobody else, and not over a list that names another.
        assertNull(ownTakeoverItem(model, family.groupId, view, ref.copy(userId = server.grace.id)))
        assertNull(item(view.copy(standIn = server.grace.id)))
        val (label, ask) = item()!!
        assertEquals("Take over the family", label)
        ask()
        assertNull(family.takeover)
        model.confirmRole()
        settle()
        // The page is drawn anew after each answer.
        until("Cancel request")
        item()!!.second()
        settle()
        assertNull(family.takeover)
        until("Take over the family")
        assertEquals(emptyList<String>(), host.said.toList())
    }

    /* The button goes by one's own take-over, as the server says it, and by the checked list: never for somebody replaced. */
    @Test
    fun theButtonIsForWhoTheListNames() {
        open()
        val mine = FamilyTakeover(me.lowercase(), "2026-11-30T09:00:00.000Z")
        assertEquals(mine.ready, takeOverFrom(mine, view, me, true))
        assertNull(takeOverFrom(mine, view, me, false))
        assertNull(takeOverFrom(mine, view.copy(standIn = server.grace.id), me, true))
        assertNull(takeOverFrom(mine.copy(userId = server.grace.id), view, me, true))
        assertNull(takeOverFrom(null, view, me, true))
    }

    /*
     * Kept without an answer, and HushOS was closed. Opening the page sends it, and only then, with the list read again, does a
     * manager's work find somebody who manages.
     */
    @Test
    fun theNextOpeningFinishesItAndKnowsOfManaging() {
        family.takeover = JSONObject().put("userId", me.lowercase()).put("readyAt", "2026-11-30T09:00:00.000Z")
        open()
        repeat(12) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("code", "unavailable").put("message", "No.") } }
        model.takeOver(family.groupId)
        // Said a moment after the button is free again.
        val end = System.currentTimeMillis() + 15_000
        while (host.said.isEmpty() && System.currentTimeMillis() < end) Thread.sleep(20)
        assertTrue(host.said.single().startsWith("Saved on this device."))
        assertFalse(model.manages(family.groupId))
        family.rotatingAnswers.clear()
        host = opened()
        model = FamiliesModel(host)
        open()
        family.asked.clear()
        runBlocking { model.loadUnmanaged(family.groupId, model.begin()!!) }
        assertEquals(listOf("You now manage Lindqvist family"), host.said.toList())
        assertTrue(model.manages(family.groupId))
        assertTrue("members" in view.members.single { it.userId.equals(me, ignoreCase = true) }.roles)
        // The list was asked for after it landed.
        val asked = family.asked.toList()
        assertTrue(asked.lastIndexOf("GET /groups") > asked.lastIndexOf("POST /groups/${family.groupId}/takeover/finish"))
    }

    @Test
    fun theQuestion() {
        assertEquals(Triple("Ask to take over Walker?", "Everyone who manages Walker is told. If none of them opens HushOS for 30 days, you can take over.", "Ask"), takeoverQuestion("Walker"))
    }
}
