package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.KeptShelf
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.Wrapped
import com.hushos.app.data.addedBy
import com.hushos.app.data.drive.indexAreas
import com.hushos.app.data.linkUnder
import com.hushos.app.data.movedBy
import com.hushos.app.data.rekeyedBy
import com.hushos.app.data.renamedBy
import com.hushos.app.data.vault.KeptLooks
import com.hushos.app.data.vault.RestoredItem
import com.hushos.app.data.vault.checkKept
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.keptToCheck
import com.hushos.app.data.vault.opensNowhere
import com.hushos.core.LinkContext
import com.hushos.core.SharingPolicy
import com.hushos.core.base64urlDecode
import com.hushos.core.linkSecretOpen
import com.hushos.core.randomBytes
import org.json.JSONObject
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.vault.outsideWrite
import com.hushos.core.nodeWrap
import com.hushos.core.NodeMetadata
import com.hushos.core.MetadataContext
import com.hushos.core.metadataSeal
import com.hushos.core.base64urlEncode
import com.hushos.core.NodeKeyContext
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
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

    /* Managers may share, and the family's list of shares is stored as the server stores it. */
    private fun letShare() {
        family.storePin(family.pin(family.mayaManages()))
        phone = family.phone()
        accepted()
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(family.summary, SharingPolicy.EVERYONE))
        accepted()
        val served = server.extraRoutes
        server.extraRoutes = { method, path, query, body ->
            if (method == "PUT" && path.joinToString("/") == "drive/workspaces/${family.workspaceId}/documents/$FAMILY_SHARES_KIND") {
                val held = family.documents[FAMILY_SHARES_KIND]?.first ?: 0
                if (body.getInt("version") != held) 409 to JSONObject().put("code", "stale").put("message", "stale")
                else { family.documents[FAMILY_SHARES_KIND] = (held + 1) to body.getString("envelope"); 200 to JSONObject() }
            } else served?.invoke(method, path, query, body)
        }
    }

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

    /*
     * A folder nothing says the right key of, its row held here from before: its first name never opened, its key was swapped and
     * it was renamed under that, then moved with a key that opens for nobody. Its key change goes to its end with what is kept,
     * and another item's after it. Fails if the walk stops at its row once the change has begun: no other of the family's could.
     */
    @Test
    fun aFolderWhoseRightKeyNothingSaysIsReKeyedAndTheOthersAfterIt() {
        phone.vault.listChildren(sub, family.workspaceId)
        val other = randomBytes(32u)
        server.node(sub).metadataEnvelope = base64urlEncode(randomBytes(300u))
        server.movedBy(dave, sub, family.rootId, Wrapped.Swapped(other))
        val late = server.addedBy(dave, sub, other, "Late.txt")
        server.renamedBy(dave, sub, "Theirs", other)
        server.movedBy(dave, sub, family.rootId, Wrapped.Garbage)
        server.movedBy(dave, family.fileId, family.rootId, Wrapped.Garbage)
        look()
        look(after = KeptLooks.LONG_REST)
        assertEquals(listOf("Theirs", "Packing.txt", "Late.txt"), listOf(sub, deep, late).map { server.record(it).name })
        assertFalse(server.running(sub))
        assertFalse(server.running(family.fileId))
        assertTrue(shelf.isEmpty)
    }

    /* `deep`'s name signed in version 2 by `who`, as a newer app's: of no use here without its other half. */
    private fun inVersionTwo(who: String) = server.write {
        val head = byteArrayOf(2, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0)
        server.node(deep).also { it.signer = who; it.signature = base64urlEncode(head + randomBytes(64u)) }
    }

    private val stranger = "99999999-9999-4999-8999-999999999999"

    /*
     * A name signed in version 2, whose other half nobody here has, goes back by itself and within a key change, once one that
     * opens for nobody took its place, whoever is named beside it: a member, or somebody nobody here knows. Fails if either stops
     * at it, as a person's rename does.
     */
    @Test fun aNameInVersionTwoGoesBackByItself() = nameInVersionTwo(dave, inAChange = false)
    @Test fun aStrangersNameInVersionTwoGoesBackByItself() = nameInVersionTwo(stranger, inAChange = false)
    @Test fun aNameInVersionTwoGoesBackWithinAKeyChange() = nameInVersionTwo(dave, inAChange = true)
    @Test fun aStrangersNameInVersionTwoGoesBackWithinAKeyChange() = nameInVersionTwo(stranger, inAChange = true)

    private fun nameInVersionTwo(who: String, inAChange: Boolean) {
        for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
        inVersionTwo(who)
        server.renamedBy(dave, deep, null)
        if (inAChange) assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, sub))
        else assertEquals(listOf(deep), look().map { it.nodeId })
        assertEquals("Packing.txt", server.record(deep).name)
        assertFalse(server.running(sub))
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
    }

    /* A person's rename of the same record is refused. Fails if it goes through as nobody's. */
    @Test
    fun aPersonsRenameOfOneInVersionTwoIsRefused() {
        for (who in listOf(dave, stranger)) {
            inVersionTwo(who)
            for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
            assertThrows(Refused::class.java) { phone.vault.rename(family.workspaceId, deep, "Mine.txt") }
            assertEquals("Packing.txt", server.record(deep).name)
        }
    }

    /* The same for a folder in the Trash, which no listing shows: its change is found through the folder's feed. */
    @Test
    fun aKeyChangeOfAFolderInTheTrashIsFinished() {
        phone.vault.listChildren(family.rootId, family.workspaceId)
        server.trash(sub)
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, sub))
        assertFalse(server.running(sub))
        assertEquals("Packing.txt", server.record(deep).name)
    }

    /*
     * A file that opens by itself with a link only a former key of it opens, in its folder's key change: the link stands, under
     * the file's new key. Fails if the link goes out as one that can't be sealed again before what is kept was read: the server
     * ends it, and nobody is told.
     */
    @Test
    fun aLinkOnlyAKeptKeyOpensStandsAfterAKeyChange() {
        letShare()
        for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
        phone.vault.createLink(phone.vault.item(family.workspaceId, deep)!!, null, null)
        val made = server.linksMade.single()
        val link = made.getString("linkId")
        val (own, other) = server.keyOf(deep) to randomBytes(32u)
        server.movedBy(dave, deep, sub, Wrapped.Swapped(other))
        server.movedBy(dave, deep, sub, Wrapped.Swapped(own))
        phone.vault.heardKept(family.workspaceId, false, server.head)
        server.rotationLinks[deep] = mutableListOf(server.linkUnder(other, deep, link).put("record", made.get("record")))
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, sub))
        val (secret, epoch) = server.linksNow.getValue(link)
        assertEquals(server.node(deep).keyEpoch, epoch)
        linkSecretOpen(LinkContext(family.workspaceId, deep, epoch.toULong(), link), server.keyOf(deep), base64urlDecode(secret))
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
    }

    /*
     * The same for a link that comes once every page of what is kept was read, on a file those pages open: the file's own page
     * has the link's key, and they don't. Fails if that page is read and its keys not tried: the link ends for good.
     */
    @Test
    fun aLinkMadeOnceTheDriveWasReadStandsAfterAKeyChange() {
        letShare()
        for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
        phone.vault.createLink(phone.vault.item(family.workspaceId, deep)!!, null, null)
        val made = server.linksMade.single()
        val link = made.getString("linkId")
        val other = randomBytes(32u)
        server.movedBy(dave, deep, sub, Wrapped.Garbage)
        // A phone that never opened the file, on a server from before looks.
        phone = family.phone()
        accepted()
        val routes = server.extraRoutes
        server.extraRoutes = { method, path, query, body -> if (path.last() == "look") 501 to JSONObject().put("code", "unsupported").put("message", "This server needs an update first.") else routes?.invoke(method, path, query, body) }
        var late = false
        server.dropReply = { _, path ->
            if (!late && path.endsWith("/kept") && shelf.asked.last().startsWith("page:")) {
                late = true
                server.movedBy(dave, deep, sub, Wrapped.Swapped(other))
                server.rotationLinks[deep] = mutableListOf(server.linkUnder(other, deep, link).put("record", made.get("record")))
                server.movedBy(dave, deep, sub, Wrapped.Garbage)
            }
            false
        }
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, sub))
        assertTrue(late)
        val (secret, epoch) = server.linksNow.getValue(link)
        assertEquals(server.node(deep).keyEpoch, epoch)
        linkSecretOpen(LinkContext(family.workspaceId, deep, epoch.toULong(), link), server.keyOf(deep), base64urlDecode(secret))
    }

    /*
     * A new version whose completion lost its answer, the file given new keys before it was asked again: named under those, and a
     * key that isn't the row's never said to be. Fails if the name goes under the key from before, with the row's number: the
     * server would drop the last name that opens.
     */
    @Test
    fun aVersionWhoseAnswerWasLostIsNamedUnderTheKeyTheFileHasNow() = savedAcrossAKeyChange(listOf(deep))

    /* The same, the file's folder given new keys with it, as a folder's key change does. */
    @Test
    fun aVersionWhoseAnswerWasLostIsNamedAfterItsFoldersKeyChangeToo() = savedAcrossAKeyChange(listOf(sub, deep))

    private fun savedAcrossAKeyChange(rekeyed: List<String>) {
        for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
        val held = phone.vault.item(family.workspaceId, deep)!!
        val key = server.keyOf(deep)
        assertEquals(listOf(held.node.changeSeq, null), listOf(key, randomBytes(32u)).map { phone.vault.seen(held.node, it) })
        val file = java.io.File.createTempFile("saved", ".txt").apply { writeBytes(ByteArray(10)); deleteOnExit() }
        var lost = false
        server.dropReply = { _, path -> (!lost && path.endsWith("/complete")).also { if (it) { lost = true; rekeyed.forEach { id -> server.rekeyedBy(dave, id) } } } }
        phone.vault.upload(file, "Packing.txt", "text/plain", sub, held)
        assertTrue(lost)
        assertEquals("Packing.txt" to 10uL, server.record(deep).let { it.name to it.size })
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

    /*
     * While a file's right key goes back, the folder is let go of and opened again, and another device gives the file new keys,
     * which this phone reads. Fails if the name's turn after that drops the file's new key, for a folder that isn't the
     * repair's any more: the file would stay in sight, and nothing could change it.
     */
    @Test
    fun aRepairTakesNoKeyReadSinceItsFolderWasLetGoOf() {
        val open = { for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId) }
        open()
        val other = randomBytes(32u)
        server.movedBy(dave, deep, sub, Wrapped.Swapped(other))
        server.renamedBy(dave, deep, "Theirs.txt", other)
        var (back, again) = false to false
        server.dropReply = { _, path -> false.also { if (path.endsWith("/parent")) back = true } }
        // Once the key is back and its answer read. Outside the write, as another thread's: nothing of it belongs to the repair.
        phone.vault.afterFamilyOpen = {
            if (back && !again) {
                again = true
                outsideWrite {
                    server.renamedBy(dave, deep, "Later.txt")
                    server.rekeyedBy(dave, deep)
                    phone.vault.forgetWorkspaces(listOf(family.workspaceId))
                    accepted()
                    open()
                }
            }
        }
        look()
        assertTrue("no key was put back: not the case tested", again)
        assertEquals("Later.txt", phone.vault.item(family.workspaceId, deep)?.name)
        assertArrayEquals(server.keyOf(deep), phone.vault.areaLedger.nodeKey(family.workspaceId, deep)?.key)
        assertEquals("Later.txt", server.record(deep).name)
    }

    /*
     * A file's right key and its name go back, and the server answers one of the two with a file of another family, under a key
     * that isn't that file's. Fails if the answer is taken for the file asked about: the other one would be out of sight, or its
     * key gone, and nothing could change it.
     */
    private fun anAnswerNamingAnotherItem(write: String) {
        val mine = server.extraRoutes!!
        val other = FamilyFixture(server)
        val theirs = server.extraRoutes!!
        // Both families on one server: each answers for its own ids, and the account's spaces list both.
        server.extraRoutes = { method, path, query, body ->
            val own = mine(method, path, query, body)
            if (path.joinToString("/") != "drive/spaces") own ?: theirs(method, path, query, body)
            else own.also { it!!.second.getJSONArray("spaces").put(theirs(method, path, query, body)!!.second.getJSONArray("spaces").getJSONObject(1)) }
        }
        other.storePin(other.pin(listOf(other.r1, other.r2)))
        phone = family.phone()
        accepted()
        assertTrue(phone.sync.sync(other.summary) is FamilyState.Accepted)
        phone.vault.listChildren(sub, family.workspaceId)
        phone.vault.listChildren(other.rootId, other.workspaceId)
        val (asked, its) = phone.vault.nodes.row(family.workspaceId, deep)!!.node to phone.vault.nodes.row(other.workspaceId, other.fileId)!!.node
        fun key() = phone.vault.areaLedger.nodeKey(other.workspaceId, other.fileId)?.key
        assertArrayEquals(server.keyOf(other.fileId), key())
        val key = randomBytes(32u)
        val wrapped = nodeWrap(NodeKeyContext(other.workspaceId, other.fileId, other.rootId, its.parentKeyEpoch, its.keyEpoch), server.keyOf(other.rootId), key)
        val name = metadataSeal(MetadataContext(other.workspaceId, other.fileId, its.metadataVersion), key, NodeMetadata("Theirs.txt", null, null, null, emptyMap()))
        server.movedBy(dave, deep, sub, Wrapped.Swapped(key))
        server.renamedBy(dave, deep, "Theirs.txt", key)
        fun answer() = server.node(other.fileId).json().put("keyEnvelope", base64urlEncode(wrapped)).put("metadataEnvelope", base64urlEncode(name))
        var answered = false
        server.falseReply = { _, path ->
            if (!path.endsWith("/$deep/$write")) null else {
                answered = true
                200 to JSONObject().put("node", answer())
            }
        }
        look()
        server.falseReply = null
        assertTrue("nothing went back by $write: not the case tested", answered)
        assertTrue("the other file's row went ($write)", phone.vault.nodes.viaLedger(other.workspaceId, other.fileId))
        assertArrayEquals(server.keyOf(other.fileId), key())
        // Nor where the ledger lets go of a key, whoever asks it to.
        assertThrows(ApiError::class.java) { phone.vault.openByLedger(NodeView.from(answer()), afreshFor = asked) }
        assertArrayEquals(server.keyOf(other.fileId), key())
    }

    @Test
    fun aMoveAnsweredWithAnotherItemTouchesNothingOfIt() = anAnswerNamingAnotherItem("parent")

    @Test
    fun aRenameAnsweredWithAnotherItemTouchesNothingOfIt() = anAnswerNamingAnotherItem("metadata")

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

    /*
     * The family's keys changed, and a member's device gave the folder one that opens for nobody: the manager's phone gives it
     * another, at an epoch past the change's, from the one it had before, and what is inside goes under that. Fails if the folder
     * is set aside, or its file left under the dead key; or if the key it had before, still held by a phone that had the folder
     * open, is taken for its key now.
     */
    @Test fun aFolderGivenADeadKeyInTheChangeGetsAnother() = deadKeyInTheChange(held = false)
    @Test fun aFolderHeldFromBeforeAndGivenADeadKeyGetsAnother() = deadKeyInTheChange(held = true)
    private fun deadKeyInTheChange(held: Boolean) {
        if (held) for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        server.rekeyedElsewhere(family.rootId, sub, member = true)
        server.node(sub).keyEnvelope = base64urlEncode(randomBytes(72u))
        server.touch(sub)
        val target = accepted().areas.single().walkTarget()!!
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        assertTrue(server.node(sub).keyEpoch > 100L)
        assertEquals(server.node(sub).keyEpoch, server.node(deep).parentKeyEpoch)
        assertEquals(listOf("Trips", "Packing.txt"), listOf(sub, deep).map { server.record(it).name })
        assertEquals(emptyList<List<String>>(), server.freezes)
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
    }

    /*
     * The same, and that device gave a file in the folder new keys too, wrapped under the one nobody else has. Once the folder has
     * another, the file gets another as well, from the keys it had before. Fails if the file waits: the change would never end.
     */
    @Test fun whatWasWrappedUnderTheDeadKeyGetsAnotherToo() = wrappedUnderADeadKey(held = false)
    @Test fun whatWasWrappedUnderTheDeadKeyOfAFolderHeldFromBeforeGetsAnotherToo() = wrappedUnderADeadKey(held = true)
    private fun wrappedUnderADeadKey(held: Boolean) {
        // Not reached by that device: what says that the folder's key opens for nobody.
        val old = server.file(sub, "Old.txt", "marker-old".toByteArray())
        if (held) for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        for (id in listOf(sub, deep)) server.rekeyedElsewhere(family.rootId, id, member = true)
        server.node(sub).keyEnvelope = base64urlEncode(randomBytes(72u))
        server.touch(sub)
        val target = accepted().areas.single().walkTarget()!!
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        assertEquals(listOf("Trips", "Packing.txt", "Old.txt"), listOf(sub, deep, old).map { server.record(it).name })
        assertTrue(listOf(deep, old).all { server.node(it).keyEpoch >= 100L })
        assertFalse(server.running(family.rootId))
    }

    /*
     * The folder changes as this phone's batch with its other key arrives, so the server refuses it: it is looked at again and
     * given one, whether or not there is other work left. Fails if the folder is let go of, as no work of the change's names it.
     */
    @Test
    fun aFolderWhoseOtherKeyIsRefusedIsGivenOneAgain() {
        // Another folder the same was done to, whose file keeps the change going.
        val plans = server.folder(family.rootId, "Plans")
        refusedOnce(listOf(sub, plans), listOf(server.file(plans, "Later.txt", "marker-later".toByteArray())), listOf("Trips", "Plans", "Later.txt"))
    }

    /* The same with nothing else left to do. Fails if the change ends before the folder has its key. */
    @Test
    fun aFolderWhoseOtherKeyIsRefusedLastOfAllIsGivenOneAgain() = refusedOnce(listOf(sub), emptyList(), listOf("Trips"))

    private fun refusedOnce(dead: List<String>, others: List<String>, names: List<String>) {
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        for (folder in dead) {
            server.rekeyedElsewhere(family.rootId, folder, member = true)
            server.node(folder).keyEnvelope = base64urlEncode(randomBytes(72u))
            server.touch(folder)
        }
        val target = accepted().areas.single().walkTarget()!!
        var refused = false
        server.beforeRotationSend = { ids ->
            if (sub in ids && !refused) {
                refused = true
                server.touch(sub)
                // And what was in it goes elsewhere, so nothing there fails for the folder's key.
                server.purgeAs(deep)
            }
        }
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        assertTrue(refused)
        assertTrue(dead.all { server.node(it).keyEpoch > 100L })
        assertEquals(names, (dead + others).map { server.record(it).name })
    }

    /*
     * The server refuses the folder's other key each time, though nothing about the folder changed: it is sent once, and the walk
     * ends, its change left for a later one. Fails if it is given another for ever.
     */
    @Test
    fun aFolderWhoseOtherKeyIsRefusedEachTimeEndsTheWalk() {
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        server.rekeyedElsewhere(family.rootId, sub, member = true)
        server.node(sub).keyEnvelope = base64urlEncode(randomBytes(72u))
        server.touch(sub)
        server.refuses = setOf(sub)
        val target = accepted().areas.single().walkTarget()!!
        // Stopped in the end, so that a walk that never lets go of it fails here.
        var asked = 0
        assertThrows(WalkStopped::class.java) {
            phone.sync.walk(family.groupId, target, checkStop = { check(++asked <= 99) { "The walk goes on for ever." } })
        }
        assertEquals(1, server.rotationBatches.count { sub in it })
        assertTrue(server.running(family.rootId))
        assertFalse(server.node(deep).frozen)
    }

    /*
     * A folder that opens, and whose new key the server doesn't take, with what is in it on a later page of the work: it is neither
     * looked at nor set aside, the change stays open, and a member's phone, which gets no look, says as a manager's does that an
     * update finishes it where that is so. Fails if a key the server didn't take counts as a folder that doesn't open.
     */
    @Test fun aFolderThatOpensWaitsForItsKeyToBeTaken() = waitsToBeTaken(manages = true)
    @Test fun aFolderThatOpensWaitsForItsKeyToBeTakenFromAMemberToo() = waitsToBeTaken(manages = false)
    private fun waitsToBeTaken(manages: Boolean) {
        family.replaceKeys()
        server.rotationBatch = 1
        server.holds = { manages }
        fun ending(): Class<*> {
            val end = assertThrows(WalkStopped::class.java) { phone.sync.walk(family.groupId, accepted().areas.single().walkTarget()!!) }
            assertEquals(emptyList<List<String>>(), server.looks + server.freezes)
            assertFalse(server.node(sub).frozen)
            assertTrue(server.running(family.rootId))
            return end.javaClass
        }
        server.refuses = setOf(sub)
        assertEquals(WalkStopped::class.java, ending())
        server.refuses = emptySet()
        server.untaken[sub] = Int.MAX_VALUE
        assertEquals(WalkOutdated::class.java, ending())
    }

    /* The folder given a dead key, its other one refused each time it is sent, and nothing left in it once that began. */
    private fun emptied() {
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        server.rekeyedElsewhere(family.rootId, sub, member = true)
        server.node(sub).keyEnvelope = base64urlEncode(randomBytes(72u))
        server.touch(sub)
        server.refuses = setOf(sub)
        server.beforeRotationSend = { ids -> if (sub in ids) server.purgeAs(deep) }
    }

    /*
     * Such a folder is given a key once more, then set aside with the one it had, and the change ends; a later look gives it new
     * ones. Nothing offers to delete it for good: that look never said it opens for nobody. Fails if the change is ended without it,
     * or is left open for ever.
     */
    @Test
    fun aFolderThatCantHaveAnotherKeyIsSetAsideWithTheOneItHad() {
        val before = server.node(sub).keyEpoch
        emptied()
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, accepted().areas.single().walkTarget()!!))
        assertEquals(2, server.rotationBatches.count { sub in it })
        assertEquals(listOf(listOf(sub)), server.freezes)
        assertFalse(server.running(family.rootId))
        assertTrue(server.node(sub).frozen)
        assertEquals(before, server.node(sub).keyEpoch)
        assertFalse(phone.vault.opensNowhere(com.hushos.app.data.drive.NodeView.from(server.node(sub).json())))
        server.refuses = emptySet()
        look(after = KeptLooks.LONG_REST)
        assertFalse(server.node(sub).frozen)
        assertEquals("Trips", server.record(sub).name)
    }

    /*
     * The server doesn't set it aside: the walk stops and the change stays open, the key the folder had before with it. One that
     * changed since the look is looked at once more. Fails if the walk asks for work in a way that ends the change.
     */
    @Test fun theChangeStaysOpenForAFolderThatChangedSinceTheLook() = notSetAside("stale", asked = 2)
    @Test fun theChangeStaysOpenForAFolderTheServerDoesntHaveInIt() = notSetAside("not-found", asked = 1)
    @Test fun theChangeStaysOpenForAFolderWhoseOwnIsntReady() = notSetAside("parent-not-ready", asked = 1)
    private fun notSetAside(answer: String, asked: Int) {
        emptied()
        server.freezeAnswer = answer
        assertThrows(WalkStopped::class.java) { phone.sync.walk(family.groupId, accepted().areas.single().walkTarget()!!) }
        assertTrue(server.running(family.rootId))
        assertTrue(server.node(sub).previous != null)
        assertEquals(asked, server.freezes.size)
    }

    /* The same for a member's phone, which may set nothing aside. */
    @Test
    fun theChangeStaysOpenForAFolderAMembersPhoneFound() {
        emptied()
        server.holds = { false }
        val target = accepted().areas.single().walkTarget()!!
        var pages = 0
        val routes = server.extraRoutes
        server.extraRoutes = { method, path, query, body ->
            if (path.last() == "work" && ++pages == 3) server.purgeAs(deep)
            routes?.invoke(method, path, query, body)
        }
        assertThrows(WalkStopped::class.java) { phone.sync.walk(family.groupId, target) }
        assertTrue(pages >= 3)
        assertTrue(server.running(family.rootId))
        assertTrue(server.node(sub).previous != null)
    }

    /*
     * A file in the family's folder that nothing opens: a manager's phone sets it aside and the change ends. Any other member's
     * goes past it, sets nothing aside, and leaves the change open for a manager's.
     */
    @Test
    fun onlyAManagersPhoneSetsAsideWhatNothingOpens() {
        server.node(deep).keyEnvelope = base64urlEncode(randomBytes(72u))
        family.replaceKeys()
        val target = accepted().areas.single().walkTarget()!!
        server.holds = { false }
        assertThrows(WalkStopped::class.java) { phone.sync.walk(family.groupId, target) }
        assertEquals(emptyList<List<String>>(), server.freezes)
        assertEquals(listOf(100L, 100L), listOf(sub, family.fileId).map { server.node(it).keyEpoch })
        assertTrue(server.running(family.rootId))
        server.holds = { true }
        assertEquals(WalkEnd.WALKED, family.phone().let { next -> phone = next; accepted(); next.sync.walk(family.groupId, target) })
        assertTrue(server.node(deep).frozen)
        assertTrue(phone.vault.opensNowhere(com.hushos.app.data.drive.NodeView.from(server.node(deep).json())))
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
