package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.WebFixture
import com.hushos.app.data.drive.sync
import com.hushos.app.data.newPerson
import com.hushos.app.data.servedKeys
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.addContact
import com.hushos.app.data.trust.commitTrust
import com.hushos.app.data.trust.contactStandings
import com.hushos.app.data.trust.setPin
import com.hushos.core.PinTrust
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/*
 * Check it's Sam in a family and who reads Verified (docs/optional-verification.md 3.4, 3.8, 6.9, 6.10; iOS's
 * FamilyCheckTests): They match over the words both screens show saves the check record and a verified pin in one save;
 * words that don't match here save nothing; Verified only for a pin whose keys are the member's entry; and the check's
 * "Getting the latest" hands back the fork it found.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyCheckTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private lateinit var phone: FamilyFixture.Phone
    private val sam get() = FamilyMemberRef(family.creator.id.lowercase(), "sam@example.org", "Sam Lindqvist")

    @Before
    fun join() {
        FamilyFixture.signIn(server, "family-check-test")
        family = FamilyFixture(server)
        phone = family.phone()
        assertTrue(phone.sync.joinStatus(family.groupId) is JoinOutcome.Joined)
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun view() = (phone.sync.sync(family.summary) as FamilyState.Accepted).view

    /*
     * They match over the words this phone shows: the check record and a verified pin of Sam go in one save, Sam reads
     * Verified, the family now reads as checked, and Sam's file is verified by the family. Fails if the record or the pin
     * isn't saved, or the label doesn't follow the pin.
     */
    @Test
    fun theyMatchSavesTheCheckAndAVerifiedPinAndTheMemberReadsVerified() {
        assertEquals(MemberStanding.NOT_VERIFIED, phone.sync.memberStandings(view())[sam.userId])
        val start = phone.sync.checkCode(family.summary, sam.userId)
        assertTrue(start.state is FamilyState.Accepted)
        val code = start.code as FamilyCheckCode.Code
        assertEquals(12, code.code.size)
        assertEquals(phone.sync.checkMatch(family.groupId, sam, code.rosterVersion, code.code), true to true)
        val settings = server.settings()
        assertEquals(sam.userId, settings.familyCheckWith(family.groupId))
        assertEquals(PinTrust.VERIFIED, settings.pinOf(sam.userId)?.trust)
        assertNull(settings.pinOf(sam.userId)?.trustedVia)
        assertTrue(settings.familyChecked(family.groupId))
        assertEquals(MemberStanding.VERIFIED, phone.sync.memberStandings(view())[sam.userId])
        // Sam's file verifies now by Sam's own pin, with no mark.
        val file = phone.vault.listChildren(family.rootId).single()
        assertNull(phone.sync.verdicts(listOf(file.node), family.groupId).single().mark)
    }

    /* They match over words that aren't this phone's (a misread list, another family): nothing is saved, and Sam stays not verified. */
    @Test
    fun wordsThatDontMatchHereSaveNothing() {
        val code = phone.sync.checkCode(family.summary, sam.userId).code as FamilyCheckCode.Code
        val before = server.settings().json.toString()
        assertEquals(false to false, phone.sync.checkMatch(family.groupId, sam, code.rosterVersion, code.code.reversed()))
        assertEquals(before, server.settings().json.toString())
        assertEquals(MemberStanding.NOT_VERIFIED, phone.sync.memberStandings(view())[sam.userId])
    }

    /*
     * #247 check, round 9: this phone holds Sam first-seen at K1 with a guard entry; the words are shown and match. While
     * the member list is read for the match, another device saves Sam at K2 (its Continue). They match then writes
     * nothing: not a verified K1 over K2, not the check record. Fails if the save is made over whatever pin it finds then
     * rather than the exact pin the match was judged over.
     */
    @Test
    fun theyMatchWritesNothingWhenAnotherDeviceMovedThePinMeanwhile() {
        val k1 = ContactPin.of(sam.userId, sam.email, sam.name, com.hushos.core.pinOfServed(family.creator.servedKeys(), false), "2026-10-30T00:00:00Z", "added")
        phone.vault.commitTrust(sam.userId, null, k1) { it.setPin(k1, ifOver = null) }
        val code = phone.sync.checkCode(family.summary, sam.userId).code as FamilyCheckCode.Code
        val other = newPerson()
        val k2 = ContactPin.of(sam.userId, sam.email, sam.name, com.hushos.core.pinOfServed(other.servedKeys(), false), "2026-10-31T00:00:00Z", "added")
        var moved = false
        server.beforeAnswer = { method, path ->
            if (!moved && method == "GET" && path.startsWith("groups/${family.groupId}/rosters")) { moved = true; server.editSettings { it.pin(k2) } }
        }
        val saved = phone.sync.checkMatch(family.groupId, sam, code.rosterVersion, code.code)
        server.beforeAnswer = null
        assertTrue("the other device's save never landed", moved)
        assertEquals(false to false, saved)
        val settings = server.settings()
        assertTrue("They match wrote over the other device's pin", ContactPin.sameKeys(settings.pinOf(sam.userId), k2))
        assertEquals(PinTrust.SEEN, settings.pinOf(sam.userId)?.trust)
        assertNull(settings.familyCheckWith(family.groupId))
    }

    /*
     * A verified pin that agrees with this phone's guard but holds other keys than Sam's entry: Sam is not Verified,
     * decided from one guarded read. Fails if the label skips the comparison with the entry.
     */
    @Test
    fun aVerifiedPinOfOtherKeysThanTheEntryIsNotVerified() {
        val other = newPerson()
        val pin = ContactPin.ofServed(sam.userId, sam.email, sam.name, WebFixture.served(other.envelope), "2026-10-30T00:00:00Z")!!
        server.editSettings { it.pin(pin) }
        val standings = phone.sync.memberStandings(view())
        assertEquals(MemberStanding.NOT_VERIFIED, standings[sam.userId])
        // The pin itself reads verified and agrees with the guard: only the entry's keys stop it.
        assertTrue(phone.vault.contactStandings()[sam.userId]!!.verified)
    }

    /*
     * Grace, whose words were compared, upgraded, and the member list still names the keys she had: she stays Verified until a
     * manager's phone puts the new ones on it. Keys she replaced don't. Fails if everybody reads Not verified on the day they
     * upgrade, or any link at all does.
     */
    @Test
    fun aCheckedMembersOwnUpgradeKeepsThemVerified() {
        family.samLetsIn(server.grace)
        val id = server.grace.id.lowercase()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(MemberStanding.VERIFIED, phone.sync.memberStandings(view())[id])
        family.graceUpgrades()
        server.succession = server.memberLinks.getValue(id)
        phone.vault.addContact("grace@example.org")
        assertNotNull(server.settings().pinOf(id)?.keysUpgradedAt)
        // Her words compared for the first time after it: the pin says nothing of an upgrade, and her link still does.
        val followed = server.settings().pinOf(id)!!
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertNull(server.settings().pinOf(id)?.keysUpgradedAt)
        assertEquals(MemberStanding.VERIFIED, family.phone().let { it.sync.memberStandings((it.sync.sync(family.summary) as FamilyState.Accepted).view) }[id])
        server.editSettings { it.pin(followed) }
        assertEquals(MemberStanding.VERIFIED, phone.sync.memberStandings(view())[id])
        // No answer about her keys: she waits, and the others are shown all the same.
        val shown = view()
        val others = phone.sync.memberStandings(shown) - id
        family.identityReadsLeft = 0
        assertEquals(others + (id to MemberStanding.NOT_VERIFIED), phone.sync.memberStandings(shown))
        family.identityReadsLeft = -1
        // The server leaves the link out: no word for it, no mark.
        val links = server.memberLinks.remove(id)!!
        assertEquals(MemberStanding.NOT_VERIFIED, phone.sync.memberStandings(view())[id])
        server.memberLinks[id] = links
        // Not in the family any more, says the answer about her keys: let go of, never taken for no answer.
        family.notMember = true
        assertThrows(FamilyRemovedNow::class.java) { phone.sync.memberStandings(shown) }
        assertNull(phone.sync.acceptedChain(family.groupId))
    }

    /*
     * Another manager's phone put Grace's upgraded keys on the list before this one looked her up: she stays Verified by her
     * signed link. Fails if she reads Not verified until this phone has, or without the link, or with keys that replaced hers
     * in any other way; or if nothing says that the ML-KEM key the list named before was hers.
     */
    @Test
    fun aMemberListedWithTheirNewKeysFirstIsVerifiedByTheirUpgradeAlone() {
        family.samLetsIn(server.grace)
        val id = server.grace.id.lowercase()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        val before = server.settings().pinOf(id)!!
        family.graceUpgrades()
        family.samContinuesWith(server.grace, emptyList())
        assertEquals(before, server.settings().pinOf(id))
        assertEquals(MemberStanding.VERIFIED, phone.sync.memberStandings(view())[id])
        val links = server.memberLinks.remove(id)!!
        assertEquals(MemberStanding.NOT_VERIFIED, phone.sync.memberStandings(view())[id])
        server.memberLinks[id] = links
        assertEquals(MemberStanding.VERIFIED, phone.sync.memberStandings(view())[id])
    }

    @Test
    fun aMemberListedWithKeysThatReplacedTheirsFirstIsUnchecked() {
        family.samLetsIn(server.grace)
        val id = server.grace.id.lowercase()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(MemberStanding.VERIFIED, phone.sync.memberStandings(view())[id])
        family.graceReplacesHerKeys()
        family.samContinuesWith(server.grace, emptyList())
        assertEquals(MemberStanding.NOT_VERIFIED, phone.sync.memberStandings(view())[id])
    }

    @Test
    fun aMembersEntryIsUncheckedWhereOneOfItsKeysIsNotSaidToBeTheirs() {
        family.samLetsIn(server.grace)
        val id = server.grace.id.lowercase()
        family.graceUpgrades()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(MemberStanding.VERIFIED, phone.sync.memberStandings(view())[id])
        server.memberLinks.getValue(id).getJSONObject(0).remove("replaced")
        assertEquals(MemberStanding.NOT_VERIFIED, phone.sync.memberStandings(view())[id])
    }

    /*
     * Maya pinned Sam first-seen over other keys than the member list names (added without words, then keys planted in
     * the list): Sam's file reads "Keys don't match" and the family vouches for nothing. Fails if conflicts are looked for
     * over verified pins only (iOS 0.10.0's residual, 7.3).
     */
    @Test
    fun aFirstSeenPinThatDisagreesWithAMembersEntryIsAConflict() {
        val other = newPerson()
        val keys = com.hushos.core.pinOfServed(other.servedKeys(), false)
        server.editSettings { it.pin(ContactPin.of(sam.userId, sam.email, sam.name, keys, "2026-10-30T00:00:00Z", "added")) }
        view()
        val file = phone.vault.listChildren(family.rootId).single()
        val verdict = phone.sync.verdicts(listOf(file.node), family.groupId).single()
        assertEquals("Keys don’t match", verdict.mark?.label)
        assertNull(verdict.verifiedBy)
    }

    /*
     * Check it's Sam's "Getting the latest" meets a fork: the outcome comes back (never thrown away), with no words, so the
     * page shows the warning as after any sync, and nothing of the family stays open. Fails if the sync's state is dropped.
     */
    @Test
    fun aCheckThatMeetsAForkHandsBackTheWarning() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        assertNotNull(view())
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        val start = phone.sync.checkCode(family.summary, sam.userId)
        assertTrue("${start.state}", start.state is FamilyState.Fork)
        assertNull(start.code)
        assertNotNull(start.problem)
        assertFalse(phone.vault.areaLedger.isArea(family.workspaceId) && phone.vault.item(family.rootId) != null)
    }
}
