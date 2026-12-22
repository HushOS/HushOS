package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.ReplacedShelf
import com.hushos.app.data.batchedBy
import com.hushos.app.data.vault.KeptLooks
import com.hushos.app.data.vault.RestoredItem
import com.hushos.app.data.vault.checkKept
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.keptToCheck
import com.hushos.app.data.vault.replacedLooks
import com.hushos.core.base64urlEncode
import com.hushos.core.randomBytes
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
    /* Answers instead of the server's own, by the last part of the path, with the times each was given. */
    private val refusing = HashMap<String, Int>()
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
            val status = refusing[path.last()]
            when {
                status != null -> { refused.add(path.last()); status to JSONObject().put("message", "Not now.") }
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
     * record isn't said to come from the kept one: the server would keep the writer of the wrong one beside it.
     */
    @Test
    fun aNameThatIsNotItsWritersGoesBack() {
        val version = server.node(deep).metadataVersion
        server.batchedBy(family.creator, deep, name = "Theirs.txt")
        assertEquals("Theirs.txt", server.record(deep).name)
        assertEquals(listOf(RestoredItem(family.workspaceId, deep, sam)), look())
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

    /* Not this account's to see: the phone asks once and waits for its feed. */
    @Test
    fun aMemberWhoManagesNothingAsksForNothingMore() {
        server.batchedBy(family.creator, deep, name = "Theirs.txt")
        refusing["replaced"] = 403
        look()
        assertEquals(emptyList<String>(), phone.vault.keptToCheck())
        assertEquals(listOf("replaced"), refused)
    }

    /*
     * The family's keys change, and a file in it has a key from another member's batch that opens for nobody. The manager's phone
     * walks the change, and the file's own key goes back in it; a member's phone, told nothing, goes by it. Fails if the file is
     * set aside, or if a walk that may not compare stops there.
     */
    @Test fun aKeyThatOpensForNobodyGoesBackInTheChangeThatMeetsIt() = deadKeyMet(manager = true)
    @Test fun aWalkThatMayNotCompareGoesByIt() = deadKeyMet(manager = false)
    private fun deadKeyMet(manager: Boolean) {
        server.batchedBy(family.creator, deep)
        val dead = base64urlEncode(randomBytes(72u))
        server.node(deep).keyEnvelope = dead
        server.touch(deep)
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        if (!manager) refusing["look"] = 403
        val walked = runCatching { phone.sync.walk(family.groupId, accepted().areas.single().walkTarget()!!) }.getOrNull()
        assertEquals(emptyList<List<String>>(), server.freezes)
        assertEquals(server.node(family.rootId).keyEpoch, server.node(sub).keyEpoch)
        if (manager) {
            assertEquals(WalkEnd.WALKED, walked)
            assertEquals("Packing.txt" to server.node(sub).keyEpoch, server.record(deep).name to server.node(deep).keyEpoch)
        } else assertEquals(dead to 2, server.node(deep).keyEnvelope to refused.size)
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
    }
}
