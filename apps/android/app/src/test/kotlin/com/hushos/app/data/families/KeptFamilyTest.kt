package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.KeptShelf
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.Wrapped
import com.hushos.app.data.addedBy
import com.hushos.app.data.drive.indexAreas
import com.hushos.app.data.movedBy
import com.hushos.app.data.vault.KeptLooks
import com.hushos.app.data.vault.RestoredItem
import com.hushos.app.data.vault.checkKept
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.keptToCheck
import com.hushos.core.randomBytes
import org.json.JSONObject
import com.hushos.core.nodeWrap
import com.hushos.core.base64urlEncode
import com.hushos.core.NodeKeyContext
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/*
 * A family manager's phone and what the server kept of a family folder's items when someone else's move or rename replaced it
 * (vault/Kept.kt): as in the owner's drive, with every key in the core's ledger. The iPhone's twin is KeptFamilyTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class KeptFamilyTest {
    private val dave = "db3965a1-151b-4107-8d6e-69e93070d0a9"
    private val server = FakeDrive()
    private val shelf = KeptShelf()
    private lateinit var family: FamilyFixture
    private lateinit var phone: FamilyFixture.Phone
    private lateinit var sub: String
    private lateinit var deep: String

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "kept-family-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        sub = server.folder(family.rootId, "Trips")
        deep = server.file(sub, "Packing.txt", "marker-deep".toByteArray())
        LiveVaults.app = null
        phone = family.phone()
        accepted()
        server.shelf = shelf
    }

    @After
    fun close() = server.close()

    private fun accepted() = (phone.sync.sync(family.summary) as? FamilyState.Accepted)?.view ?: throw AssertionError("not accepted")

    private var clock = 1_800_000_000_000L
    private fun look(after: Long = 60_000): List<RestoredItem> {
        clock += after
        phone.vault.keptNow = { clock }
        phone.vault.heardKept(family.workspaceId, !shelf.isEmpty, server.head)
        return ArrayList<RestoredItem>().also { restored -> for (ws in phone.vault.keptToCheck()) phone.vault.checkKept(ws, restored::add) }
    }

    /*
     * A folder's key swapped, and a file put in it by a phone that saw the other: the manager's phone puts the right key back
     * through the ledger and gives the folder new ones, and both files open under them. Fails if the family's walk calls what
     * only the kept key opens broken, or if the ledger goes on answering with the swapped key, which has the same epoch.
     */
    @Test
    fun aSwappedFolderIsPutRightWithWhatWasPutInIt() {
        val other = randomBytes(32u)
        server.movedBy(dave, sub, family.rootId, Wrapped.Swapped(other))
        val late = server.addedBy(dave, sub, other, "Late.txt")
        assertEquals(listOf(RestoredItem(family.workspaceId, sub, dave)), look())
        assertEquals(listOf("Trips", "Packing.txt", "Late.txt"), listOf(sub, deep, late).map { server.record(it).name })
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
        assertEquals(emptyList<RestoredItem>(), look())
        assertTrue(shelf.isEmpty)
    }

    /* An honest move is confirmed under the ledger's keys, and a key that opens for nobody put back. */
    @Test
    fun honestMovesAreConfirmedAndGarbageIsPutRight() {
        val (epoch, before) = server.node(family.fileId).keyEpoch to server.node(sub).keyEpoch
        server.movedBy(dave, family.fileId, family.rootId)
        server.movedBy(dave, sub, family.rootId, Wrapped.Garbage)
        assertEquals(listOf(sub), look().map { it.nodeId })
        assertEquals(listOf(family.fileId), shelf.confirmed.first().map { it.first })
        assertEquals(epoch, server.node(family.fileId).keyEpoch)
        assertNotEquals(before, server.node(sub).keyEpoch)
        assertEquals("Packing.txt", server.record(deep).name)
        look()
        assertTrue(shelf.isEmpty)
    }

    /* The folder's own feed says something is kept, as its index reads it. */
    @Test
    fun theFoldersFeedSaysThatSomethingIsKept() {
        val areas = mapOf(family.workspaceId to family.groupId)
        phone.vault.indexAreas(areas)
        assertEquals(emptyList<String>(), phone.vault.keptToCheck())
        server.movedBy(dave, sub, family.rootId, Wrapped.Garbage)
        phone.vault.indexAreas(areas)
        assertEquals(listOf(family.workspaceId), phone.vault.keptToCheck())
        // And as a phone reads that feed for the first time.
        val other = family.phone()
        (other.sync.sync(family.summary) as? FamilyState.Accepted) ?: throw AssertionError("not accepted")
        other.vault.indexAreas(areas)
        assertEquals(listOf(family.workspaceId), other.vault.keptToCheck())
    }

    /*
     * The page's top folder opens to another key than the member list held here names (someone changed the family's keys, and
     * this phone hasn't caught up): the judge refuses it, and that passes once the phone has. So the page is asked for again
     * after the rest, nothing in the drive changed. Fails if the refusal reads as a page no honest server sends.
     */
    @Test
    fun aFamilysKeysChangingWhileJudgingIsAskedAgain() {
        server.movedBy(dave, sub, family.rootId, Wrapped.Garbage)
        server.extraRoutes = { method, path, query, _ ->
            if (method != "GET" || path.last() != "kept") null else {
                val page = shelf.page(server::node, server::foldersAbove, query["after"], query["item"])
                val above = page.getJSONArray("above")
                for (n in 0 until above.length()) {
                    val node = above.getJSONObject(n).getJSONObject("node")
                    if (node.getString("id") != family.rootId) continue
                    node.put("keyEnvelope", base64urlEncode(nodeWrap(NodeKeyContext(family.workspaceId, family.rootId, family.workspaceId, node.getLong("parentKeyEpoch").toULong(),
                        node.getLong("keyEpoch").toULong()), family.areaKey, randomBytes(32u))))
                }
                200 to page
            }
        }
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(1, shelf.asked.size)
        look(after = KeptLooks.LONG_REST)
        assertEquals(2, shelf.asked.size)
        server.extraRoutes = null
        assertEquals(listOf(sub), look(after = KeptLooks.LONG_REST).map { it.nodeId })
    }

    /*
     * The item's key change is refused as another one runs (`rotating`), its key already back: it gets new keys at a later look
     * though nothing about it changed. Fails if such a refusal sets the item aside.
     */
    @Test
    fun aKeyChangeRefusedAsAnotherRunsIsTriedAgain() {
        val before = server.node(sub).keyEpoch
        server.movedBy(dave, sub, family.rootId, Wrapped.Garbage)
        server.extraRoutes = { method, path, _, _ -> if (method == "POST" && path.last() == "rotation") 409 to JSONObject().put("code", "rotating").put("message", "Keys are being rotated.") else null }
        assertEquals(listOf(sub), look().map { it.nodeId })
        look(after = KeptLooks.LONG_REST)
        server.extraRoutes = null
        look(after = KeptLooks.LONG_REST)
        assertTrue(server.node(sub).keyEpoch != before)
        look()
        assertTrue(shelf.isEmpty)
    }

    /* A folder this phone may not write now (its family let go of meanwhile) is neither read nor written, and waits for its check. */
    @Test
    fun aFolderThatIsHeldBackWaits() {
        server.movedBy(dave, sub, family.rootId, Wrapped.Garbage)
        phone.vault.areaLedger.uncommit(family.groupId, false)
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(emptyList<String>(), shelf.asked)
        accepted()
        assertEquals(listOf(sub), look().map { it.nodeId })
    }
}
