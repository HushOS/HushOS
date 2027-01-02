package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.asJson
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.drive.DriveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/*
 * The leave dialog's state lives in the model (LeaveAsk), so a rotation or a fold, which recreates every screen, redraws
 * it with its request, the server's words and the plans to confirm; and one request at a time, so a press while one is
 * under way (or a dialog drawn again meanwhile) sends nothing. Through the real model, vault and FakeDrive.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class LeaveDialogStateTest {
    /* Every unconfined scope this test made ends with it (UnconfinedScopes). */
    @After
    fun cancelUnconfinedScopes() = UnconfinedScopes.cancelAll()

    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    private class Host(val vault: Vault) : FamilyHost {
        override val currentVault: Vault get() = vault
        override val cacheDir: File = RuntimeEnvironment.getApplication().cacheDir
        override val state = MutableStateFlow(DriveState())
        override val familyScope = UnconfinedScopes.create()
        val notices = java.util.Collections.synchronizedList(ArrayList<String>())
        override fun item(id: String): Opened? = vault.item(id)
        override fun updateState(change: (DriveState) -> DriveState) = state.update(change)
        override fun lostSession() {}
        override fun notice(text: String, untilRead: Boolean) { notices.add(text) }
        @Volatile var accountReloads = 0
        override fun accountChanged() { accountReloads++ }
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "leave-dialog-state-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
    }

    @After
    fun close() = server.close()

    private fun settled(model: FamiliesModel) {
        val until = System.currentTimeMillis() + 10_000
        while (model.leaving?.busy == true && System.currentTimeMillis() < until) Thread.sleep(20)
        assertFalse("the request settled", model.leaving?.busy == true)
    }

    /*
     * The last one in a family leaves, and the server refuses for files that came in since, its plan stopped by then. Fails if the first
     * press turns the links off already, if the next doesn't or doesn't send what was said then, if the plans named before are confirmed
     * again though they are over, or if the plan isn't read again.
     */
    @Test
    fun theLinksGoOffOnlyOnceLeavingWasAskedAgain() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        fun told(files: UInt, until: String) = listOf(com.hushos.core.WaitingTold("5f0c0b1e-0000-4000-8000-000000000001", files, until))
        val (before, after) = told(2u, "2026-12-30T10:11:12.123456Z") to told(4u, "2026-12-30T10:11:12.123457Z")
        family.leaveRefusal = 409 to JSONObject().put("code", "ends-lapsed").put("message", "You pay for a lapsed plan.")
            .put("data", JSONObject().put("plans", org.json.JSONArray().put(JSONObject().put("id", "sub_1").put("name", "Family Pro").put("standing", "paused"))))
        model.askLeave(family.groupId)
        assertTrue(model.confirmLeave("Lindqvist family", before))
        settled(model)
        val words = "Your plan was stopped, but you didn’t leave the family: more files came in."
        family.leaveRefusal = 409 to JSONObject().put("code", "files-waiting").put("message", words).put("data", JSONObject().put("waiting", after.asJson()).put("planStopped", true))
        assertTrue(model.confirmLeave("Lindqvist family", before))
        settled(model)
        assertEquals(Triple(after, true, words), model.leaving?.let { Triple(it.again?.refusal?.waiting, it.again?.since, it.error) })
        assertEquals(1, host.accountReloads)
        family.leaveRefusal = 409 to JSONObject().put("code", "organizer").put("message", "No.")
        assertTrue(model.confirmLeave("Lindqvist family", after))
        settled(model)
        assertEquals(listOf(false, false, true), family.leaveBodies.map { it.optBoolean("endLinks") })
        assertEquals(listOf(before, before, after).map { it.asJson().toString() }, family.leaveBodies.map { it.getJSONArray("waiting").toString() })
        assertEquals(listOf(emptyList(), listOf("sub_1"), emptyList()), family.leaves.toList())
    }

    /*
     * Fails if the dialog's request, words or plans live in the screen (a recreated screen then loses them), or if a
     * press while a request is under way sends another.
     */
    @Test
    fun theDialogsStateOutlivesTheScreenAndASecondPressSendsNothing() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)

        // A refusal: its words are the model's, for whichever screen draws the dialog next.
        family.leaveRefusal = 409 to JSONObject().put("code", "organizer").put("message", "Hand the group’s billing to another member before you leave.")
        model.askLeave(family.groupId)
        assertTrue(model.confirmLeave("Lindqvist family"))
        settled(model)
        assertEquals(LeaveAsk(family.groupId, error = FamilySync.ORGANIZER_FIRST), model.leaving)
        // Still in the family: its plan and pool are still the account's.
        assertEquals(0, host.accountReloads)

        // A lapsed plan named: kept for the next press, which confirms it by id.
        family.leaveRefusal = 409 to JSONObject().put("code", "ends-lapsed").put("message", "You pay for a lapsed plan.")
            .put("data", JSONObject().put("plans", org.json.JSONArray().put(JSONObject().put("id", "sub_1").put("name", "Family Pro").put("standing", "paused"))))
        assertTrue(model.confirmLeave("Lindqvist family"))
        settled(model)
        assertEquals(listOf("sub_1"), model.leaving?.plans?.map { it.id })

        // The leave held on its way: a second press, a reopened dialog and Cancel change nothing and send nothing.
        family.leaveRefusal = null
        val arrived = CountDownLatch(1)
        val release = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/leave")) { arrived.countDown(); release.await(10, TimeUnit.SECONDS) } }
        val sentBefore = family.leaves.size
        assertTrue(model.confirmLeave("Lindqvist family"))
        assertTrue(arrived.await(10, TimeUnit.SECONDS))
        assertFalse(model.confirmLeave("Lindqvist family"))
        model.askLeave(family.groupId)
        model.dismissLeave()
        assertTrue(model.leaving?.busy == true)
        release.countDown()
        // Until the account is read again, the last thing a leave does: the dialog closes a moment before the rest is said.
        val until = System.currentTimeMillis() + 10_000
        while (host.accountReloads == 0 && System.currentTimeMillis() < until) Thread.sleep(20)
        server.beforeAnswer = null
        assertEquals("one request sent", sentBefore + 1, family.leaves.size)
        assertEquals(listOf("sub_1"), family.leaves.last())
        // Landed: the dialog closes, the person is told, and the page is told to move on.
        assertNull(model.leaving)
        assertEquals(family.groupId, model.leftFamily)
        assertEquals("You left Lindqvist family", host.notices.last())
        // Out of the family: the account's storage and plan are read again, so Account stops showing the family's.
        assertEquals(1, host.accountReloads)
    }
}
