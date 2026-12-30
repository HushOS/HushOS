package com.hushos.app.data.platform

import android.content.Intent
import com.hushos.app.data.drive.Shared
import com.hushos.core.pushEventRead
import com.hushos.core.pushNotice
import com.hushos.core.pushNoticeFallback
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

/*
 * What a tapped notice opens (iOS's PushOpeningTests): a `family-waiting` event, read by the core as the server serves it,
 * carries its family and who waits through the notice's intent to the screen's request, so the tap opens Let them in for
 * them. Anything that isn't an id opens less, never elsewhere.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PushOpeningTest {
    private val group = UUID.randomUUID().toString()
    private val grace = UUID.randomUUID().toString()

    /* The opening for an event of `kind` with `data`, as PushService writes it: the core's event and notice. */
    private fun opening(kind: String, data: String): PushOpening {
        val id = UUID.randomUUID().toString()
        val event = pushEventRead("""{"notification":{"id":"$id","kind":"$kind","createdAt":"2026-12-01T10:00:00.000Z","data":$data}}""", id)
        return PushOpening.of(pushNotice(event, null), event)
    }

    /* Written into the notice's intent, then read back from it as MainActivity reads a tap. */
    private fun tapped(opening: PushOpening): PushOpening? =
        PushOpening.from(opening.into(Intent(RuntimeEnvironment.getApplication(), com.hushos.app.MainActivity::class.java)))

    /*
     * A waiting notice naming Grace: the tap carries the family and Grace to the request the family page opens Let them in
     * from. Fails if either id is lost on the way, or the tap opens the families'
     * list instead of their Let them in.
     */
    @Test
    fun aWaitingNoticeCarriesItsFamilyAndPersonToTheTap() {
        val opening = opening("family-waiting", """{"groupId":"$group","waitingUserId":"$grace"}""")
        assertEquals(PushOpening.LetIn(group, grace), opening)
        val back = tapped(opening)
        assertEquals(opening, back)
        assertEquals("letin:$group:$grace", back?.request)
        assertEquals(opening, PushOpening.fromRequest(back!!.request!!))
    }

    /* Words read for one account, shown only while it is signed in here with notifications on, and App lock as it was. */
    @Test
    fun aNoticesNamesGoWithTheAccountTheyWereReadFor() {
        val maya = Shared.Session("https://drive.test", "maya-token", "u-maya", generation = 3)
        val here = PushRegistration(maya.origin, maya.userId, "https://relay.test", "fcm", "t", "h", "d")
        val shown = PushShown(pushNoticeFallback().copy(body = "Sam asked"), PushOpening.Family(group), PushShown.Over(maya, locked = false))
        assertEquals(shown, shown.now(maya, here, locked = false))
        assertEquals("its address was learnt meanwhile", shown, shown.now(maya.copy(email = "maya@example.com"), here, locked = false))
        for (now in listOf(null, maya.copy(token = "again"), maya.copy(userId = "u-ana"), maya.copy(generation = 4))) assertNull(shown.now(now, here, locked = false))
        assertNull(shown.now(maya, null, locked = false))
        assertEquals(PushShown.fallback, shown.now(maya, here, locked = true))
    }

    /* News of a stand-in opens its family's page and nobody's Let them in. Fails if the family is lost on the way to the tap. */
    @Test
    fun aStandInsNoticeOpensItsFamilysPage() {
        val id = UUID.randomUUID().toString()
        val event = pushEventRead("""{"notification":{"id":"$id","kind":"takeover-asked","createdAt":"2026-12-28T14:05:00.000Z",
            "data":{"groupId":"$group","standInUserId":"$grace","readyAt":"2027-01-27T14:05:00.000Z"}}}""", id)
        val ready = event.readyAt!!
        val family = com.hushos.core.PushFamily(group, "Walker", listOf(com.hushos.core.PushFamilyMember(grace, "Grace", false)), com.hushos.core.PushTakeover(grace, ready))
        val from = com.hushos.app.data.families.TakeoverTime.moment(ready, java.time.ZoneId.of("UTC"))
        val notice = com.hushos.core.pushTakeoverNotice(event, UUID.randomUUID().toString(), family, from, true)
        assertTrue(notice.body, "27 January, 14:05" in notice.body)
        val back = tapped(PushOpening.of(notice, event))
        assertEquals(PushOpening.Family(group), back)
        assertEquals(group, PushOpening.pageOf(back!!.request!!))
        assertNull(PushOpening.pageOf("familypage:../etc"))
    }

    /*
     * One from before it named anyone opens the family's Let them in for whoever has waited longest; an invitation (not a
     * waiting notice) opens the families' list, as before. Fails if an older event loses its family, or an invitation's
     * notice opens a family it isn't in yet.
     */
    @Test
    fun anOlderWaitingNoticeOpensTheOldestAndAnInvitationTheList() {
        val older = opening("family-waiting", """{"groupId":"$group"}""")
        assertEquals(PushOpening.LetIn(group, null), older)
        assertEquals(older, tapped(older))
        assertEquals("letin:$group:", older.request)
        assertEquals(older, PushOpening.fromRequest(older.request!!))
        val invited = opening("family-invitation", """{"groupId":"$group"}""")
        assertEquals(PushOpening.Plain("families"), invited)
        assertEquals("families", tapped(invited)?.request)
        // The fallback opens the app as it was: no request.
        val fallback = PushOpening.of(pushNoticeFallback(), null)
        assertNull(tapped(fallback)?.request)
    }

    /*
     * Where the tap lands (the web's deep link): Let them in only for the family the account is in; a notice for another
     * family lands on the account's own family page, or on Account when it's in none; route 2 unread, the notice's family.
     * Fails if a notice opens Let them in for a family the account isn't in.
     */
    @Test
    fun aNoticeOpensLetInOnlyForTheFamilyTheAccountIsIn() {
        fun family(id: String, state: String) = com.hushos.app.data.families.GroupSummary(id, "family", "Family", listOf("members"), state, 2L, 1L)
        val other = UUID.randomUUID().toString()
        val ours = listOf(family(other, "accepted"), family(group, "active"))
        assertEquals(com.hushos.app.ui.families.NoticeLanding(group, true), com.hushos.app.ui.families.noticeLanding(ours, group.uppercase()))
        assertEquals(com.hushos.app.ui.families.NoticeLanding(group, false), com.hushos.app.ui.families.noticeLanding(ours, other))
        assertEquals(com.hushos.app.ui.families.NoticeLanding(null, false), com.hushos.app.ui.families.noticeLanding(listOf(family(other, "accepted")), other))
        assertEquals(com.hushos.app.ui.families.NoticeLanding(group, true), com.hushos.app.ui.families.noticeLanding(null, group))
    }

    /*
     * A tap's extras or request that aren't ids (a forged intent, a garbled request) open less: the families' list, or the
     * family with whoever waited longest, never a path built from them. Fails if anything but a lowercase UUID gets through.
     */
    @Test
    fun anythingButIdsOpensLess() {
        val intent = Intent(RuntimeEnvironment.getApplication(), com.hushos.app.MainActivity::class.java)
            .setAction("${PushNotices.OPEN}:families").putExtra("com.hushos.app.push.GROUP", "../etc").putExtra("com.hushos.app.push.WAITING", grace)
        assertEquals(PushOpening.Plain("families"), PushOpening.from(intent))
        intent.putExtra("com.hushos.app.push.GROUP", group).putExtra("com.hushos.app.push.WAITING", "Sam")
        assertEquals(PushOpening.LetIn(group, null), PushOpening.from(intent))
        assertEquals(PushOpening.Plain("app"), PushOpening.from(Intent().setAction("${PushNotices.OPEN}:files:secret")))
        assertNull(PushOpening.from(Intent().setAction("android.intent.action.VIEW")))
        assertNull(PushOpening.fromRequest("letin:${group.uppercase()}:$grace"))
        assertNull(PushOpening.fromRequest("letin:$group:$grace:more"))
        assertEquals(PushOpening.LetIn(group, null), PushOpening.fromRequest("letin:$group:not-an-id"))
    }
}
