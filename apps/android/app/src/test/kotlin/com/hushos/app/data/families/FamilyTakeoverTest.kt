package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.core.ChainRoute
import com.hushos.core.GroupRole
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/* The stand-in asking and taking over (docs/groups-design.md 3.7), by somebody who doesn't manage the family. The iPhone's twin is TakingOverTests. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyTakeoverTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private lateinit var phone: FamilyFixture.Phone

    /* Sam alone manages the family, with Maya, whose phone this is, and Grace in it. Maya is its stand-in. */
    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "takeover-test")
        family = FamilyFixture(server)
        family.samLetsIn(server.grace)
        family.samNamesStandIn(family.member.id)
        family.storePin(family.pin(family.chain))
        family.takeover = JSONObject().put("userId", family.member.id.lowercase()).put("readyAt", "2026-11-30T09:00:00.000Z")
        phone = family.phone()
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private val me get() = family.member.id.lowercase()
    /* 29 January wherever the test runs. */
    private val noon = java.time.LocalDateTime.of(2027, 1, 29, 12, 0).atZone(java.time.ZoneId.systemDefault()).toInstant().toString()
    private val kept get() = phone.sync.outbox.list(family.member.id, family.groupId)
    private fun view() = (phone.sync.sync(family.summary) as FamilyState.Accepted).view
    private fun manages() = GroupRole.MEMBERS.name.lowercase() in view().members.single { it.userId.lowercase() == me }.roles
    private fun sealedTo(call: Int) = JSONObject(family.rotatingCalls[call].second).getJSONArray("seals").let { seals ->
        (0 until seals.length()).map { seals.getJSONObject(it).getString("holderUserId").lowercase() }.toSet()
    }
    private fun refuse(status: Int, code: String, data: JSONObject = JSONObject()) =
        family.rotatingAnswers.add { _, _ -> status to JSONObject().put("code", code).put("message", "No.").put("data", data) }

    /* Landed: every device of the family reads Maya as managing it beside Sam, and both hold its new key. */
    @Test
    fun takenOver() {
        assertEquals(RoleEnd.Landed, phone.sync.takeOver(family.summary))
        assertTrue(manages())
        assertEquals(listOf("takeover"), family.rotatingCalls.map { it.first })
        assertEquals(setOf(me, family.creator.id.lowercase()), sealedTo(0))
        assertEquals(listOf(GroupRole.MEMBERS), family.creatorChain().roster().members.single { it.userId == me }.roles)
        assertTrue(kept.isEmpty())
        // Pressed once more on a page from before: it is so already, and nothing goes out.
        assertEquals(RoleEnd.Landed, phone.sync.takeOver(family.summary))
        assertEquals(1, family.rotatingCalls.size)
    }

    /*
     * No answer, and the app was closed: the next opening sends the very same call, though this account manages nothing, and
     * after it the phone knows that it does.
     */
    @Test
    fun aKeptOneIsSentAgainForSomebodyWhoDoesntManage() {
        family.repliesLost = Int.MAX_VALUE
        assertTrue(phone.sync.takeOver(family.summary) is RoleEnd.Pending)
        assertEquals(1, kept.size)
        family.repliesLost = 0
        val before = family.rotatingCalls.toList()
        val told = mutableListOf<Pair<ChainRoute?, CallEnd>>()
        assertEquals(CallEnd.Landed, family.phone(phone.folder).sync.also { phone = FamilyFixture.Phone(phone.vault, it, phone.folder) }
            .resumeTakeover(family.summary) { route, end -> told.add(route to end) })
        assertEquals(listOf<Pair<ChainRoute?, CallEnd>>(ChainRoute.Takeover to CallEnd.Landed), told)
        assertTrue((before + family.rotatingCalls).all { it == before.first() })
        assertTrue(manages())
        assertTrue(kept.isEmpty())
        assertNull(phone.sync.resumeTakeover(family.summary))
    }

    /* It had landed long ago, and this account was stopped from managing since. Fails if it is told that they manage the family now. */
    @Test fun aKeptOneThatLandedIsNoWordOfWhoManagesNow() = noWordOfWhoManages { told -> phone.sync.resumeTakeover(family.summary) { _, end -> told.add(end) } }

    /* The same on a page that still takes them for somebody who manages it. */
    @Test fun norWithAllThatIsKept() = noWordOfWhoManages { told -> phone.sync.resumeOutbox(family.summary, told = { _, end -> told.add(end) }).values.single() }

    private fun noWordOfWhoManages(resume: (MutableList<CallEnd>) -> CallEnd?) {
        landedUnheard()
        family.detailRoles = emptyList()
        val told = mutableListOf<CallEnd>()
        assertEquals(CallEnd.Landed, resume(told))
        assertEquals(emptyList<CallEnd>(), told)
        assertTrue(kept.isEmpty())
    }

    private fun landedUnheard() {
        family.repliesLost = Int.MAX_VALUE
        assertTrue(phone.sync.takeOver(family.summary) is RoleEnd.Pending)
        family.repliesLost = 0
    }

    /* It had landed, and this account is out of the family since. Fails if the phone keeps anything of it, or doesn't say that it let go of it. */
    @Test fun aKeptOneThatLandedLetsGoOfAFamilyTheyAreOutOf() = letsGo { told -> phone.sync.resumeTakeover(family.summary) { _, end -> told.add(end) } }

    /* The same on a page that still takes them for somebody who manages it. */
    @Test fun asAllThatIsKeptDoes() = letsGo { told -> phone.sync.resumeOutbox(family.summary, told = { _, end -> told.add(end) }).values.lastOrNull() }

    private fun letsGo(resume: (MutableList<CallEnd>) -> CallEnd?) {
        landedUnheard()
        server.falseReply = { method, path -> if (method == "GET" && path == "groups/${family.groupId}") 404 to JSONObject().put("code", "not-member").put("message", "No.") else null }
        val told = mutableListOf<CallEnd>()
        assertEquals(CallEnd.Wiped, resume(told))
        assertEquals(emptyList<CallEnd>(), told)
        assertTrue(kept.isEmpty())
        assertNull(phone.sync.records.read(family.member.id, family.groupId))
    }

    /* Never heard by the server at all: the same, and it lands then. */
    @Test
    fun aKeptOneThatNeverArrivedLandsLater() {
        repeat(12) { refuse(503, "unavailable") }
        assertTrue(phone.sync.takeOver(family.summary) is RoleEnd.Pending)
        assertFalse(manages())
        family.rotatingAnswers.clear()
        assertEquals(CallEnd.Landed, phone.sync.resumeTakeover(family.summary))
        assertTrue(manages())
    }

    /* A manager came back in the meantime: it is let go of with the first refusal, and never goes out again. */
    @Test
    fun aKeptOneRefusedIsLetGoOf() {
        repeat(12) { refuse(503, "unavailable") }
        phone.sync.takeOver(family.summary)
        family.rotatingAnswers.clear()
        refuse(409, "takeover-not-due", JSONObject().put("readyAt", JSONObject.NULL))
        val end = phone.sync.resumeTakeover(family.summary) as CallEnd.Refused
        assertEquals(TakeoverWords.ENDED, end.words)
        assertTrue(kept.isEmpty())
        assertFalse(manages())
        // Pressed with one kept, its own refusal is the answer: nothing new is signed after it.
        repeat(12) { refuse(503, "unavailable") }
        phone.sync.takeOver(family.summary)
        family.rotatingAnswers.clear()
        refuse(409, "takeover-not-due", JSONObject().put("readyAt", noon))
        val sent = family.rotatingCalls.size
        assertEquals(RoleEnd.Refused(TakeoverWords.from("29 January"), code = "takeover-not-due"), phone.sync.takeOver(family.summary))
        assertEquals(sent + 1, family.rotatingCalls.size)
    }

    /* Sam names Grace instead as it is on its way: this page's button was older than the list, and nothing more is signed. */
    @Test
    fun whoWasReplacedTakesNothingOver() {
        family.rotatingAnswers.add { _, _ -> family.samNamesStandIn(server.grace.id); null }
        assertEquals(RoleEnd.Refused(TakeoverWords.NOT_STAND_IN), phone.sync.takeOver(family.summary))
        assertEquals(1, family.rotatingCalls.size)
        assertEquals(RoleEnd.Refused(TakeoverWords.NOT_STAND_IN), phone.sync.takeOver(family.summary))
        assertEquals(1, family.rotatingCalls.size)
        assertFalse(manages())
    }

    /* Another change of the family first: made again over it. */
    @Test
    fun madeAgainOverAnotherChange() {
        family.rotatingAnswers.add { _, _ -> family.samSetsSharing(com.hushos.core.SharingPolicy.EVERYONE); null }
        assertEquals(RoleEnd.Landed, phone.sync.takeOver(family.summary))
        assertEquals(2, family.rotatingCalls.size)
        assertTrue(manages())
        assertEquals(com.hushos.core.SharingPolicy.EVERYONE, view().sharing)
    }

    /* Sam leaves as it is on its way: read again, and the family's new key isn't sealed to him any more. */
    @Test
    fun whoLeftGetsNoKey() {
        family.rotatingAnswers.add { _, _ ->
            family.leftUnmarked = setOf(family.creator.id.lowercase())
            409 to JSONObject().put("code", "members-changed").put("message", "No.").put("data", JSONObject().put("reason", "takeover-seals"))
        }
        assertEquals(RoleEnd.Landed, phone.sync.takeOver(family.summary))
        assertEquals(setOf(me, family.creator.id.lowercase()), sealedTo(0))
        assertEquals(setOf(me), sealedTo(1))
        assertTrue(manages())
    }

    /* This account replaced its keys since the list was made: signed with the ones it names, and the new ones go on it. */
    @Test
    fun withKeysReplacedSince() {
        family.mayaReplacedHerKeys()
        assertEquals(RoleEnd.Landed, phone.sync.takeOver(family.summary))
        assertTrue(manages())
        assertEquals(server.me.keys.keyVersion, family.creatorChain().roster().members.single { it.userId == me }.keyVersion)
    }

    /* Asked: it runs, and no list from before says otherwise. Refused: why, and from when, in this phone's own day. */
    @Test
    fun asked() {
        val day = java.time.Instant.parse(noon).toEpochMilli()
        assertEquals("Can take over from 29 January", TakeoverWords.whenReady(day, past = false))
        assertEquals("Can take over now", TakeoverWords.whenReady(day, past = true))
        family.takeover = null
        assertNull(phone.sync.askTakeover(family.summary))
        assertEquals(me, family.takeover!!.getString("userId"))
        fun refused(code: String, data: JSONObject = JSONObject()): String? {
            family.askAnswer = 409 to JSONObject().put("code", code).put("message", "No.").put("data", data)
            return phone.sync.askTakeover(family.summary)
        }
        assertEquals("Someone asked recently. You can ask from 29 January.", refused("takeover-wait", JSONObject().put("readyAt", noon)))
        assertEquals("A manager paused your changes for now.", refused("held"))
        assertEquals("You’re not the stand-in any more.", refused("forbidden"))
        assertEquals("This server doesn’t offer this yet.", refused("unsupported"))
        family.askAnswer = 503 to JSONObject().put("code", "unavailable").put("message", "No.")
        assertEquals("Couldn’t ask. Something went wrong. Try again in a moment.", phone.sync.askTakeover(family.summary))
    }

    /*
     * The server says that they aren't in the family, and while that answer is on its way the phone checks the family again. Fails
     * if the answer from before ends a family that was accepted after it: what waits to be sent into it would go.
     */
    @Test
    fun askedByWhoIsOutEndsNothingCheckedSince() {
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        var state: FamilyState? = null
        var check: Thread? = null
        family.askAnswer = 404 to JSONObject().put("code", "not-member").put("message", "No.")
        server.falseReply = { method, path ->
            if (method == "POST" && path == "groups/${family.groupId}/takeover") check = kotlin.concurrent.thread { state = phone.sync.sync(family.summary) }.also { it.join(2_000) }
            null
        }
        assertThrows(GroupsApiError::class.java) { phone.sync.askTakeover(family.summary) }
        check!!.join()
        assertEquals(state is FamilyState.Accepted, phone.sync.acceptedChain(family.groupId) != null)
        assertEquals(state is FamilyState.Accepted, phone.sync.records.read(family.member.id, family.groupId) != null)
    }
}
