package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.ReplacedShelf
import com.hushos.app.data.batchedBy
import com.hushos.app.data.trust.GuardLate
import com.hushos.app.data.trust.GuardUnreadable
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.vault.KeptLooks
import com.hushos.app.data.vault.KeptUnjudged
import com.hushos.app.data.vault.RestoredItem
import com.hushos.app.data.vault.checkKept
import com.hushos.app.data.vault.familyGuardKept
import com.hushos.app.data.vault.familyGuardsForgotten
import com.hushos.app.data.vault.goesUncompared
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.keptToCheck
import com.hushos.app.data.vault.oweFamilyGuard
import com.hushos.app.data.vault.replacedLooks
import com.hushos.core.base64urlEncode
import com.hushos.core.randomBytes
import org.json.JSONException
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/*
 * A family manager's phone and what someone else's batch of a key change replaced (vault/Replaced.kt), with the real core:
 * compared, confirmed where it is the same, and put back in a key change where it isn't. The iPhone's twin is
 * ReplacedFamilyTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ReplacedFamilyTest {
    private val server = FakeDrive()
    private val shelf = ReplacedShelf()
    private lateinit var family: FamilyFixture
    private lateinit var phone: FamilyFixture.Phone
    private lateinit var sub: String
    private lateinit var deep: String
    private val bytes = "marker-deep".toByteArray()
    private val sam get() = family.creator.id
    /* Answers instead of the server's own, by what the path ends in, with each time one was given. */
    private val refusing = HashMap<String, Int>()
    private var refusingCode: String? = "forbidden"
    private val refused = ArrayList<String>()
    private var busy = false

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "replaced-family-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        sub = server.folder(family.rootId, "Trips")
        deep = server.file(sub, "Packing.txt", bytes)
        LiveVaults.app = null
        phone = family.phone()
        accepted()
        server.replaced = shelf
        phone.vault.filesCost = { false }
        val routes = server.extraRoutes
        server.extraRoutes = { method, path, query, body ->
            val which = refusing.keys.firstOrNull { "/${path.joinToString("/")}".endsWith("/$it") }
            when {
                which != null -> { refused.add(which); refusing.getValue(which) to JSONObject().put("message", "Not now.").apply { refusingCode?.let { put("code", it) } } }
                busy && method == "POST" && path.last() == "rotation" -> 409 to JSONObject().put("code", "rotating").put("message", "Keys are being rotated.")
                else -> routes?.invoke(method, path, query, body)
            }
        }
    }

    @After
    fun close() = server.close()

    private fun accepted() = (phone.sync.sync(family.summary) as? FamilyState.Accepted)?.view ?: throw AssertionError("not accepted")

    private var clock = 1_800_000_000_000L
    private fun look(after: Long = KeptLooks.LONG_REST): List<RestoredItem> {
        clock += after
        phone.vault.keptNow = { clock }
        phone.vault.heardKept(family.workspaceId, false, server.head, !shelf.isEmpty)
        return ArrayList<RestoredItem>().also { restored -> for (ws in phone.vault.keptToCheck()) phone.vault.checkKept(ws, restored::add) }
    }

    private fun asked(what: String) = shelf.asked.count { it == what }
    private fun filesAsked() = server.requests.count { it.contains("/versions/") && it.contains("/url") }

    /*
     * A name that isn't the one its writer sealed goes back, in a key change that says it puts something back, and is said to
     * have been restored after the change of whoever replaced it. Fails if the present name is taken for the item's, or the
     * record isn't said to come from the kept one: the server would keep the writer of the wrong one beside it. Sam wrote it, and
     * it is the other member's batch: nobody else's name passes for either.
     */
    @Test
    fun aNameThatIsNotItsWritersGoesBack() {
        val version = server.node(deep).metadataVersion
        assertEquals(sam, server.node(deep).signer)
        server.batchedBy(family.member, deep, name = "Theirs.txt")
        assertEquals("Theirs.txt", server.record(deep).name)
        assertEquals(listOf(RestoredItem(family.workspaceId, deep, family.member.id)), look())
        assertEquals("Packing.txt" to version, server.record(deep).name to server.node(deep).metadataVersion)
        assertTrue(shelf.isEmpty)
        assertEquals(listOf(deep), server.repairs)
        assertEquals(sam, server.node(deep).metadataRekey!!.getJSONObject("origin").getJSONObject("signer").getString("id"))
        val row = com.hushos.app.data.drive.NodeView.from(server.node(deep).json())
        assertEquals(null, phone.sync.verdicts(listOf(row), family.groupId).single().mark)
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(1, server.repairs.size)
    }

    /* A batch that sealed everything as it was: confirmed, with no change of keys and nothing said. */
    @Test
    fun whatIsTheSameIsConfirmedAndNothingElse() {
        for (id in listOf(sub, deep, family.fileId)) server.batchedBy(family.creator, id)
        assertEquals(emptyList<RestoredItem>(), look())
        assertTrue(shelf.isEmpty)
        assertEquals(0 to 0, server.repairs.size to filesAsked())
    }

    /*
     * Two keys for one file, both of which open: the stored file says which is its own. Not over a connection that costs the
     * person, and as soon as it doesn't. Fails if a signature decides, if a phone on cellular reads the store, or if it isn't
     * looked at again off it though nothing in the folder changed.
     */
    @Test
    fun theStoredFileSaysWhichKeyIsItsOwn() {
        server.batchedBy(family.creator, deep, contentKey = randomBytes(32u))
        phone.vault.filesCost = { true }
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(0, filesAsked())
        assertFalse(shelf.isEmpty)
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals("the folder was read again for files it may not fetch", 1, asked("page"))
        phone.vault.filesCost = { false }
        assertEquals(listOf(deep), look().map { it.nodeId })
        assertTrue(shelf.isEmpty)
        assertEquals(1, filesAsked())
        for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
        val copy = java.io.File.createTempFile("replaced", ".txt").apply { deleteOnExit() }
        phone.vault.download(deep, copy, workspaceId = family.workspaceId)
        assertArrayEquals(bytes, copy.readBytes())
    }

    /* A store that can't be reached decides nothing, and the item is looked at again: neither key is taken for the file's. */
    @Test
    fun aFileOutOfReachDecidesNothing() {
        server.batchedBy(family.creator, deep, contentKey = randomBytes(32u))
        refusing["url"] = 503
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(0 to 0, server.repairs.size to asked("confirm"))
        refusing.clear()
        assertEquals(listOf(deep), look().map { it.nodeId })
        assertTrue(shelf.isEmpty)
    }

    /*
     * A name signed in version 2, with nothing here to check it with: neither is chosen, and the next look takes it up again, as nothing
     * in the folder changes once it can be told. Fails if it is left as what nothing could be done about is.
     */
    @Test
    fun aNameNobodyCanCheckNowIsLeftForTheNextLook() {
        server.node(deep).signature = base64urlEncode(byteArrayOf(2, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0) + ByteArray(64) { 9 })
        server.batchedBy(family.member, deep, name = "Theirs.txt")
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(1 to 0, asked("page") to server.repairs.size)
        assertFalse(shelf.isEmpty)
        assertEquals(emptyMap<String, ULong>(), phone.vault.replacedLooks.left(family.workspaceId))
    }

    /*
     * An item replaced again after every change here is left as it is after three; times nobody answered, or that found another key
     * change running, are none of them. Fails if an outage uses them up, or if the phone goes on for good.
     */
    @Test
    fun anItemReplacedAgainAndAgainIsLeftAfterThree() {
        server.batchedBy(family.creator, deep, name = "Theirs.txt")
        busy = true
        repeat(4) { look() }
        busy = false
        refusing["rotation"] = 503
        repeat(4) { look() }
        assertEquals(4, refused.size)
        refusing.clear()
        for (time in 1..5) {
            assertEquals("$time", if (time > 3) 0 else 1, look().size)
            if (time < 4) server.batchedBy(family.creator, deep, name = "Theirs $time.txt")
        }
        assertEquals(3, server.repairs.size)
        assertFalse(shelf.isEmpty)
    }

    /*
     * What nothing could be done about isn't asked for again while the folder and what this phone can open are the same. Fails if
     * every sync judges the folder's page once more, for good.
     */
    @Test
    fun whatIsLeftIsNotLookedAtAgainAsItWas() {
        // The stored file is gone, so neither key is its own.
        server.batchedBy(family.creator, deep, contentKey = randomBytes(32u))
        server.storeStatus = { method, path -> if (method == "GET" && path.contains("objects")) 404 else null }
        repeat(3) { assertEquals(emptyList<RestoredItem>(), look()) }
        assertEquals(1 to 1, asked("page") to filesAsked())
        assertFalse(shelf.isEmpty)
        // With more this phone can open, or another member list, it is.
        phone.vault.replacedLooks.reaches(family.workspaceId, "another")
        look()
        assertEquals(2 to 2, asked("page") to filesAsked())
    }

    /* A check of the family that never ends to store its guard holds back what would be put right. That is none of the three times either. */
    @Test
    fun aGuardStillBeingStoredUsesNoneOfThemUp() {
        server.batchedBy(family.creator, deep, name = "Theirs.txt")
        phone.vault.guardWaitMs = 20
        val debt = phone.vault.oweFamilyGuard(family.groupId)
        repeat(4) { assertEquals(emptyList<RestoredItem>(), look()) }
        assertEquals(4 to 0, asked("page") to server.repairs.size)
        phone.vault.familyGuardKept(debt)
        assertEquals(listOf(deep), look().map { it.nodeId })
        assertTrue(shelf.isEmpty)
    }

    /*
     * With a guard that couldn't be stored nothing could go back, so nothing is asked for either, page or file: a full phone would
     * read all of it again at every rest. Looked at as soon as the guard is no longer owed, with nothing in the folder changed.
     */
    @Test
    fun whileAGuardIsLeftOwedNothingIsRead() {
        server.batchedBy(family.creator, deep, name = "Theirs.txt", contentKey = randomBytes(32u))
        family.leaveGuardOwed(phone.vault)
        repeat(3) { assertEquals(emptyList<RestoredItem>(), look()) }
        assertEquals(0 to 0, asked("page") to filesAsked())
        phone.vault.familyGuardsForgotten(family.groupId)
        assertEquals(listOf(deep), look(after = 0).map { it.nodeId })
        assertTrue(shelf.isEmpty)
    }

    /* Nor does a walk go by what it was to compare for it: the guard is stored in a moment, and the walk is tried again. */
    @Test
    fun aWalkHeldBackByTheGuardIsNotOneThatMayNotCompare() {
        for (held in listOf(GuardLate(), GuardUnsaved(), GuardUnreadable())) assertFalse("$held", goesUncompared(held))
        assertTrue(goesUncompared(KeptUnjudged(JSONException("no page"))))
    }

    /*
     * Not this account's to see, or not there, in the server's own words: the phone asks once and waits for its feed. The same from
     * something in front of the server is no answer, and it asks again at the next sync. So for what moves and renames replaced too.
     */
    @Test
    fun onlyTheServersOwnNoIsWaitedOutTillTheFeedSaysSo() {
        server.batchedBy(family.creator, deep, name = "Theirs.txt")
        for (page in listOf("kept", "replaced")) for ((status, code) in listOf(403 to "forbidden", 404 to "not-found", 501 to "unsupported")) {
            refusing.clear()
            refusing[page] = status
            for ((said, again) in listOf(null to listOf(family.workspaceId), code to emptyList())) {
                refusingCode = said
                refused.clear()
                clock += KeptLooks.LONG_REST
                phone.vault.keptNow = { clock }
                phone.vault.heardKept(family.workspaceId, page == "kept", server.head, page == "replaced")
                for (ws in phone.vault.keptToCheck()) phone.vault.checkKept(ws) {}
                assertEquals("$page $status $said", listOf(page) to again, refused.toList() to phone.vault.keptToCheck())
            }
        }
        refusing.clear()
        assertEquals(listOf(deep), look().map { it.nodeId })
    }

    /*
     * The same words about one item's key change are that item's: the folder is looked at again after a rest, and not before it,
     * whatever the feed says meanwhile. Fails if they are taken for the folder's: every sync would read its pages once more.
     */
    @Test
    fun aNoToOneItemsChangeIsNotTheFolders() {
        server.batchedBy(family.creator, deep, name = "Theirs.txt")
        refusingCode = "not-found"
        refusing["rotation"] = 404
        repeat(3) { assertEquals(emptyList<RestoredItem>(), look(after = 0)) }
        assertEquals(1 to listOf("rotation"), asked("page") to refused.toList())
        refusing.clear()
        assertEquals(listOf(deep), look().map { it.nodeId })
    }

    /*
     * The family's keys change, and a file in it has a key from another member's batch that opens for nobody. The manager's phone
     * walks the change, and the file's own key goes back in it; a member's phone, told nothing and shown nothing, goes by it and says
     * what is left. Fails if the file is set aside, or if the member's walk stops at the first no.
     */
    @Test fun aKeyThatOpensForNobodyGoesBackInTheChangeThatMeetsIt() = deadKeyMet(manager = true)
    @Test fun aMembersWalkGoesByIt() = deadKeyMet(manager = false)
    /* Its keys change, and the file has a dead one from another member's batch, which is returned. */
    private fun deadKeyDue(): String {
        server.batchedBy(family.creator, deep)
        val dead = base64urlEncode(randomBytes(72u))
        server.node(deep).keyEnvelope = dead
        server.touch(deep)
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        return dead
    }
    private fun walk() = phone.sync.walk(family.groupId, accepted().areas.single().walkTarget()!!)
    private fun deadKeyMet(manager: Boolean) {
        val dead = deadKeyDue()
        if (!manager) refusing["look"] = 403
        val walked = runCatching { walk() }
        assertEquals(emptyList<List<String>>(), server.freezes)
        assertEquals(server.node(family.rootId).keyEpoch, server.node(sub).keyEpoch)
        if (manager) {
            assertEquals(WalkEnd.WALKED, walked.getOrThrow())
            assertEquals("Packing.txt" to server.node(sub).keyEpoch, server.record(deep).name to server.node(deep).keyEpoch)
        } else {
            assertTrue("$walked", walked.exceptionOrNull() is WalkStopped)
            assertEquals(dead to 2, server.node(deep).keyEnvelope to refused.size)
        }
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
    }

    /*
     * The server doesn't take what goes back, with the file as it was: it is looked at as if nothing of it were kept, so the change
     * ends around it, and what is kept stays for a later pass. Fails if it is put back again and again, or never looked at.
     */
    @Test fun whatTheServerDoesNotTakeBackHoldsNoChangeUp() = refusedBack("stale")
    @Test fun norWhereItSaysTheSignatureIsNotOurs() = refusedBack("bad-signature")
    private fun refusedBack(status: String) {
        server.shelf = com.hushos.app.data.KeptShelf()
        deadKeyDue()
        server.refusesBack = status
        assertEquals(WalkEnd.WALKED, walk())
        assertEquals(1, server.refusedBack.get())
        assertEquals(listOf(listOf(deep)), server.freezes)
        assertFalse(shelf.isEmpty)
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
    }

    /* So too where the file's key opens and only its record doesn't: it goes along as it is. Fails if the kept one is sealed again after the look. */
    @Test
    fun whatItDoesNotTakeBackOfAFileThatOpensGoesAlongAsItIs() {
        server.shelf = com.hushos.app.data.KeptShelf()
        server.batchedBy(family.creator, deep)
        val noise = base64urlEncode(randomBytes(84u))
        server.node(deep).version!!.contentKeyEnvelope = noise
        server.touch(deep)
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        server.refusesBack = "stale"
        assertEquals(WalkEnd.WALKED, walk())
        assertEquals(1 to 0, server.refusedBack.get() to server.freezes.size)
        assertEquals(server.node(sub).keyEpoch to noise, server.node(deep).keyEpoch to server.node(deep).version!!.contentKeyEnvelope)
        assertFalse(shelf.isEmpty)
    }

    /*
     * Which answers a walk goes on without comparing for: that it isn't this account's to see, and that the server has no such
     * thing, in its own words. It is asked once, the look that is served then finds that nothing opens the file, and the change ends
     * around it. After any other answer it stops, with nothing set aside, and the next one puts the file's key back.
     */
    @Test fun aWalkThatMayNotCompareGoesByIt() = goesWithout(403, "forbidden")
    @Test fun aServerWithoutItHoldsNoChangeUp() = goesWithout(404, "not-found")
    @Test fun norOneThatDoesNotKnowTheRoute() = goesWithout(501, "unsupported")
    private fun goesWithout(status: Int, code: String) {
        server.shelf = com.hushos.app.data.KeptShelf()
        val dead = deadKeyDue()
        refusingCode = code
        refusing["replaced/look"] = status
        assertEquals(WalkEnd.WALKED, walk())
        assertEquals(listOf("replaced/look") to listOf(listOf(deep)), refused.toList() to server.freezes)
        assertEquals(dead to server.node(family.rootId).keyEpoch, server.node(deep).keyEnvelope to server.node(sub).keyEpoch)
        // What is kept stays for a pass that may compare it.
        assertFalse(shelf.isEmpty)
    }
    @Test fun aPauseStopsTheWalkAndTheNextOnePutsItBack() = stops(403, "held")
    @Test fun aRefusedRequestStopsTheWalkAndTheNextOnePutsItBack() = stops(400, "invalid")
    @Test fun aProxysRefusalStopsTheWalkAndTheNextOnePutsItBack() = stops(403, null)
    @Test fun aProxysNotFoundStopsTheWalkAndTheNextOnePutsItBack() = stops(404, null)
    @Test fun aProxysNotImplementedStopsTheWalkAndTheNextOnePutsItBack() = stops(501, null)
    private fun stops(status: Int, code: String?) {
        deadKeyDue()
        refusingCode = code
        refusing["replaced/look"] = status
        assertTrue(runCatching { walk() }.isFailure)
        assertEquals(1 to 0, refused.size to server.freezes.size)
        refusing.clear()
        assertEquals(WalkEnd.WALKED, walk())
        assertEquals("Packing.txt" to server.node(sub).keyEpoch, server.record(deep).name to server.node(deep).keyEpoch)
    }
}
