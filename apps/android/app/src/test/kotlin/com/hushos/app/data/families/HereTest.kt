package com.hushos.app.data.families

import kotlin.coroutines.EmptyCoroutineContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/* Who stops a take-over by opening HushOS, and when nobody does (Here.kt, NewestList.kt). HushOSKit's HereTests are the same. */
class HereTest {
    /* The session's families, with every answer the test's. */
    private inner class Families(override val userId: String = MAYA, var keys: OwnKeys = OwnKeys.HELD) : HereFamilies {
        val lists = NewestList()
        val stops = mutableListOf<String>()
        var answers = true
        var whileAsked: () -> Unit = {}
        override val newestList get() = lists.listed
        override fun ownKeys(groupId: String): OwnKeys { whileAsked(); return keys }
        override fun stopTakeover(groupId: String): Boolean {
            stops += groupId
            if (!answers) throw GroupsApiError(0, null, "")
            outdateLists()
            return true
        }
        override fun outdateLists() = lists.outdate()

        fun list(takeover: String?, roles: List<String> = listOf("members"), askedAt: Long = time) {
            lists.ended(lists.asks(askedAt), Result.success(listOf(family(takeover, roles))))
            here.look()
        }
    }

    private var present = true
    private var time = 1_000_000L
    private val again = mutableListOf<String>()
    private var here = phone()
    private fun phone() = Here(CoroutineScope(Dispatchers.Unconfined), EmptyCoroutineContext, { time }) { present }
    private fun follow(families: Families) = here.follow(families, lost = {}) { again += it }

    @Test fun aPersonWhoOpensTheAppStopsItOnceAndABackgroundReadNever() {
        val families = Families().also(::follow)
        families.list(SAM)
        assertEquals("a list that came by itself said somebody is here", emptyList<String>(), families.stops)
        here.opened(MAYA)
        families.list(SAM)
        assertEquals(listOf(WALKER), families.stops)
        assertEquals(listOf(WALKER), again)
    }

    @Test fun nobodyIsHereOnceTheAppWasLeftLockedOrTheTenMinutesAreOver() {
        for (end in listOf("left", "over", "locked meanwhile", "another account")) {
            here = phone()
            present = true
            val families = Families()
            here.opened(if (end == "another account") SAM else MAYA)
            follow(families)
            when (end) {
                "left" -> here.ended()
                "over" -> time += 601_000
                "locked meanwhile" -> families.whileAsked = { present = false }
            }
            families.list(SAM)
            assertEquals(end, emptyList<String>(), families.stops)
        }
    }

    @Test fun aStopThatFailedOrCouldntBeJudgedIsOwedAndGoesAgain() {
        val families = Families(keys = OwnKeys.UNKNOWN).also(::follow)
        here.opened(MAYA)
        families.list(SAM)
        assertEquals(0, families.stops.size)
        families.keys = OwnKeys.HELD
        families.answers = false
        here.look()
        assertEquals(1, families.stops.size)
        assertTrue("a stop nobody answered was taken for done", again.isEmpty())
        families.answers = true
        here.look()
        assertEquals(2, families.stops.size)
        assertEquals(listOf(WALKER), again)
    }

    @Test fun whoCantSignTheirOwnAndWhoDoesntManageStopNothing() {
        for ((keys, takeover, roles) in listOf(Triple(OwnKeys.NONE, SAM, listOf("members")), Triple(OwnKeys.HELD, MAYA, listOf("members")), Triple(OwnKeys.HELD, SAM, emptyList()))) {
            here = phone()
            val families = Families(keys = keys).also(::follow)
            here.opened(MAYA)
            families.list(takeover, roles)
            assertEquals(emptyList<String>(), families.stops)
        }
    }

    /* An act noted for the account signed in since, while the last one's families are still attached, is that one's alone. */
    @Test fun anActIsNeverSaidThroughAnotherAccountsFamilies() {
        val last = Families().also(::follow)
        last.list(SAM)
        here.opened(ANA)
        assertEquals(emptyList<String>(), last.stops)
        val now = Families(userId = ANA)
        now.list(SAM)
        follow(now)
        assertEquals(listOf(WALKER), now.stops)
    }

    /* News with HushOS off screen: what was listed before is worth nothing at once, and nothing is read. */
    @Test fun newsOutdatesTheListsAlsoWithHushOSOffScreen() {
        val families = Families().also(::follow)
        families.list(null)
        here.news(WALKER, onScreen = false)
        assertNull(families.newestList)
        assertEquals(emptyList<String>(), again)
    }

    /* One asked for after this person was here is not theirs to stop. A list from before they came says nothing of one since. */
    @Test fun anOpeningIsAboutTheTakeOversOfTheFirstListAskedForSince() {
        for ((age, stops) in listOf(0L to 0, 1L to 1)) {
            here = phone()
            val families = Families().also(::follow)
            families.list(null, askedAt = time - age)
            here.opened(MAYA)
            time += 60_000
            families.list(SAM)
            assertEquals("$age", stops, families.stops.size)
        }
    }

    @Test fun aListAskedForEarlierOrBeforeAStopSaysNothing() {
        val lists = NewestList()
        fun came(ask: NewestList.Ask, takeover: String?) = lists.ended(ask, Result.success(listOf(family(takeover, emptyList()))))
        val (first, second) = lists.asks(1) to lists.asks(1)
        came(second, null)
        came(first, SAM)
        assertNull(lists.listed!!.groups.single().takeover)
        val late = lists.asks(2)
        lists.outdate()
        assertNull(lists.listed)
        came(late, SAM)
        assertNull(lists.listed)
        came(lists.asks(3), null)
        assertNotNull(lists.listed)
    }

    private companion object {
        const val MAYA = "6c1f0a3e-2b4d-4c5e-9f60-718293a4b5c6"
        const val ANA = "9f4a3d61-5e70-4f81-a293-a4b5c6d7e8f9"
        const val SAM = "8e3f2c50-4d6f-4e70-9182-93a4b5c6d7e8"
        const val WALKER = "7d2e1b4f-3c5e-4d6f-8071-8293a4b5c6d7"
        fun family(takeover: String?, roles: List<String>) =
            GroupSummary(WALKER, "family", "Walker", roles, "active", 3, 1, takeover?.let { FamilyTakeover(it, "2027-01-27T14:05:00.000Z") })
    }
}
