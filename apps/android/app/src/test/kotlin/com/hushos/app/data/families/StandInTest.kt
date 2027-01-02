package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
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
import org.robolectric.annotation.Config

/* Naming a family's stand-in (docs/groups-design.md 3.7). The iPhone's twin is StandInTests. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StandInTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private lateinit var phone: FamilyFixture.Phone
    private val grace get() = server.grace.id.lowercase()
    private lateinit var pat: FakeDrive.Person

    /* Maya manages the family with Sam; Grace and Pat are in it. */
    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "stand-in-test")
        family = FamilyFixture(server)
        family.mayaManages()
        family.samLetsIn(server.grace)
        pat = server.another("pat@example.org", "Pat Novak")
        family.samLetsIn(pat)
        family.storePin(family.pin(family.chain))
        phone = family.phone()
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private val names = { id: String -> when (id.lowercase()) { grace -> "Grace"; pat.id.lowercase() -> "Pat"; else -> null } }
    private fun change(change: StandInChange) = phone.sync.changeStandIn(family.summary, change, names)
    private fun named(): String? = (phone.sync.sync(family.summary) as FamilyState.Accepted).view.standIn
    private val kept get() = phone.sync.outbox.list(family.member.id, family.groupId)

    /* Named and let go of: each one list on route 7 that every device reads so, and nothing for what is so already. */
    @Test
    fun namedAndLetGo() {
        assertEquals(RoleEnd.Landed, change(StandInChange.Name(server.grace.id, null)))
        assertEquals(grace, named())
        assertEquals(grace, family.creatorChain().policies().standIn)
        assertEquals(RoleEnd.Landed, change(StandInChange.Name(server.grace.id, null)))
        assertEquals(listOf("rosters"), family.rotatingCalls.map { it.first })
        assertEquals(RoleEnd.Landed, change(StandInChange.Stop(server.grace.id)))
        assertNull(named())
        assertEquals(RoleEnd.Landed, change(StandInChange.Stop(server.grace.id)))
        assertEquals(2, family.rotatingCalls.size)
        assertTrue(kept.isEmpty())
    }

    /* Another manager names Pat while this one is on its way: the question spoke of nobody, so Pat stays. Asked about Pat, he is replaced. */
    @Test
    fun onlyWhomTheQuestionNamedIsReplaced() {
        family.rotatingAnswers.add { _, _ -> family.samNamesStandIn(pat.id); null }
        assertEquals(RoleEnd.Refused(StandInWords.another("Pat")), change(StandInChange.Name(server.grace.id, null)))
        assertEquals(pat.id.lowercase(), named())
        // Ending Grace's leaves him too.
        assertEquals(RoleEnd.Landed, change(StandInChange.Stop(server.grace.id)))
        assertEquals(pat.id.lowercase(), named())
        assertEquals(RoleEnd.Landed, change(StandInChange.Name(server.grace.id, pat.id)))
        assertEquals(grace, named())
        assertTrue(kept.isEmpty())
    }

    /* Somebody who manages by now, or who isn't in the family, isn't named, whatever the page showed. */
    @Test
    fun whoManagesOrLeftIsntNamed() {
        family.rotatingAnswers.add { _, _ -> family.samGivesManaging(server.grace.id); null }
        assertEquals(RoleEnd.Refused(StandInWords.manages("Grace")), change(StandInChange.Name(server.grace.id, null)))
        assertEquals(RoleEnd.Refused(StandInWords.gone("Someone")), change(StandInChange.Name("0c0c0c0c-0000-4000-8000-00000000000c", null)))
        assertNull(named())
        assertEquals(1, family.rotatingCalls.size)
    }

    /* A server from before the switch refuses it: said as that, and nothing kept to send again. */
    @Test
    fun aServerThatTakesNoneSaysSo() {
        family.rotatingAnswers.add { _, _ -> 400 to JSONObject().put("code", "invalid").put("message", "No.").put("data", JSONObject().put("reason", "stand-in")) }
        assertEquals(RoleEnd.Refused(StandInWords.NOT_OFFERED), change(StandInChange.Name(server.grace.id, null)))
        assertTrue(kept.isEmpty())
    }

    /* Offered only where the server says so: an older one leaves it out. */
    @Test
    fun offeredWhereTheServerSaysSo() {
        var says = JSONObject().put("addLinks", true)
        val served = server.extraRoutes
        server.extraRoutes = { method, parts, query, body ->
            if (parts == listOf("drive", "capabilities")) 200 to says else served?.invoke(method, parts, query, body)
        }
        assertFalse(phone.sync.standInsOffered())
        says = JSONObject().put("identityV3", true)
        assertTrue(phone.sync.standInsOffered())
    }
}
