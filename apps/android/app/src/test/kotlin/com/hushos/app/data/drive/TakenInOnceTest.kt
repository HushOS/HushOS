package com.hushos.app.data.drive

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.TakenIn
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.WaitingFile
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.familyTarget
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.data.vault.takeIn
import com.hushos.app.data.vault.writing
import com.hushos.core.ContentKey
import com.hushos.core.DropDetails
import com.hushos.core.IdKind
import com.hushos.core.NewId
import com.hushos.core.base64urlEncode
import com.hushos.core.newId
import com.hushos.core.randomBytes
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.UUID

/*
 * A file that came through a link and is in the drive already isn't added again, though the server lists it again
 * (docs/editable-links-design.md 17): somebody may have moved it since to where fewer people see it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TakenInOnceTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "taken-in-once-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun phone(): Vault {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.buildCatalogue()
        phone.vault.indexAreas(mapOf(family.workspaceId to family.groupId))
        return phone.vault
    }

    /* What comes of the object of `node` listed again as one that waits, sent to the top of its drive. */
    private fun again(vault: Vault, node: NodeView, top: NodeView): List<TakenIn> {
        val file = WaitingPage.File(UUID.randomUUID().toString(), UUID.randomUUID().toString(), node.currentVersion!!.objectId, "", "", 2u, 1uL, "", "1", "https://store.test/x")
        return vault.takeIn(listOf(WaitingFile(file, node.workspaceId.lowercase(), WaitingFile.Opened.Damaged) to "Lease.pdf"), top, emptyList()) {}
    }

    /* Another device added it a moment ago. Fails if this phone goes by what it knew before. */
    @Test
    fun oneAnotherDeviceAddedSince() {
        val vault = phone()
        val lease = server.file(server.root, "Lease.pdf", "lease".toByteArray())
        val other = Vault.fromShared(org.robolectric.RuntimeEnvironment.getApplication())!!
        other.list(server.root)
        val node = other.resolve(lease).node
        assertEquals(listOf(TakenIn.Done(added = false)), again(vault, node, vault.resolve(server.root).node))
    }

    /* Fails if an own row that was dropped to be read again is taken for one the drive doesn't have. */
    @Test
    fun oneWhoseOwnRowWasDropped() {
        val lease = server.file(server.root, "Lease.pdf", "lease".toByteArray())
        val vault = phone()
        val node = vault.resolve(lease).node
        val top = vault.resolve(server.root).node
        vault.nodes.forget(node.workspaceId, lease)
        assertEquals(listOf(TakenIn.Done(added = false)), again(vault, node, top))
    }

    /* The same in a family's folder, whose feed brings only what is new. */
    @Test
    fun oneWhoseFamilyRowWasDropped() {
        val vault = phone()
        val rows = vault.areaAll().associateBy { it.id }
        val node = rows.getValue(family.fileId).node
        val top = rows.getValue(family.rootId).node
        vault.nodes.forgetRows()
        assertEquals(listOf(TakenIn.Done(added = false)), again(vault, node, top))
    }

    /*
     * The answer was lost. Sent again it is the same request, so that nothing is added twice; once another folder was chosen it
     * asks for that one. Fails if a retry goes on asking for the folder it was sent to first.
     */
    @Test
    fun aLostOneGoesToTheFolderChosenLast() {
        val inbox = server.folder(server.root, "Inbox")
        val taxes = server.folder(server.root, "Taxes")
        val vault = phone()
        val asked = ArrayList<JSONObject>()
        server.extraRoutes = { _, segments, _, body ->
            if (segments.last() != "take-in") null
            else 500.also { asked.add(body.getJSONArray("files").getJSONObject(0).getJSONObject("node")) } to JSONObject().put("message", "The answer was lost")
        }
        val top = vault.resolve(inbox).node
        val sent = WaitingPage.File(UUID.randomUUID().toString(), UUID.randomUUID().toString(), UUID.randomUUID().toString(), "", "", 2u, 1uL, "", "17", "https://store.test/x")
        val file = WaitingFile(sent, top.workspaceId.lowercase(), WaitingFile.Opened.Said(DropDetails("Lease.pdf", null, null, "Erik"), ContentKey(randomBytes(32u), 1uL, 0u),
            newId(IdKind.NODE, top.workspaceId.lowercase()), newId(IdKind.VERSION, top.workspaceId.lowercase())))
        vault.sentProven.add(file.id)
        for (into in listOf(top, top, vault.resolve(taxes).node)) assertThrows(ApiError::class.java) { vault.takeIn(listOf(file to "Lease.pdf"), into, emptyList()) {} }
        assertEquals(listOf(inbox, inbox, taxes), asked.map { it.getString("parentId") })
        assertEquals(asked[0].getString("id"), asked[1].getString("id"))
    }

    private fun forFamily(id: NewId = newId(IdKind.NODE, family.workspaceId)): WaitingFile {
        val sent = WaitingPage.File(UUID.randomUUID().toString(), UUID.randomUUID().toString(), UUID.randomUUID().toString(), "", "", 2u, 1uL, "", "17", "https://store.test/x")
        return WaitingFile(sent, family.workspaceId.lowercase(), WaitingFile.Opened.Said(DropDetails("Lease.pdf", null, null, "Erik"), ContentKey(randomBytes(32u), 1uL, 0u),
            id, newId(IdKind.VERSION, family.workspaceId)))
    }

    /* How the server answers the next taking in, with its folder's other routes as they were. */
    private fun answersTakeIn(answer: (JSONObject) -> Pair<Int, JSONObject>) {
        val others = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (segments.last() == "take-in") answer(body.getJSONArray("files").getJSONObject(0)) else others(method, segments, query, body)
        }
    }

    private fun taken(id: String, node: JSONObject) =
        200 to JSONObject().put("results", JSONArray().put(JSONObject().put("id", id).put("status", "taken").put("node", node)))

    /*
     * Another device took it in under the same id, and its contents were changed since, so that nothing here says it is the
     * same file. Fails if the key made for it here takes that file's own key's place, or takes it along when it goes.
     */
    @Test
    fun oneTakenInElsewhereKeepsItsOwnKey() {
        val vault = phone()
        val top = vault.areaAll().first { it.id == family.rootId }.node
        val file = forFamily(NewId(family.fileId, newId(IdKind.NODE, family.workspaceId).seed))
        vault.sentProven.add(file.id)
        val key = { vault.areaLedger.nodeKey(family.workspaceId, family.fileId)?.let { it.epoch to base64urlEncode(it.key) } }
        val own = key()
        assertNotNull(own)
        answersTakeIn { 409 to JSONObject().put("code", "stale").put("message", "This changed meanwhile.") }
        assertThrows(ApiError::class.java) { vault.takeIn(listOf(file to "Lease.pdf"), top, emptyList()) {} }
        assertEquals(own, key())
        answersTakeIn { taken(it.getString("id"), server.node(family.fileId).json()) }
        assertEquals(listOf(TakenIn.Done(added = false)), vault.takeIn(listOf(file to "Lease.pdf"), top, emptyList()) {})
        assertEquals(own, key())
    }

    /* As the server answers for one it published just as it was sent. */
    private fun takenAsSent(asked: JSONObject): Pair<Int, JSONObject> {
        val sent = asked.getJSONObject("node")
        val row = server.node(family.fileId).json().put("metadataVersion", 1).put("currentVersion", JSONObject.NULL)
        for (name in listOf("id", "parentId", "parentKeyEpoch", "keyEpoch", "keyEnvelope", "metadataEnvelope")) row.put(name, sent.get(name))
        return taken(asked.getString("id"), row)
    }

    /*
     * The family's folder is let go of while the file is on its way, its ledger still holding the folder's keys (route 25 no
     * longer lists it). The file is in, and nothing of it is here. Fails if the answer opens or keeps anything.
     */
    @Test
    fun oneWhoseFolderWasLetGoOfMeanwhileIsNotKept() {
        val vault = phone()
        val top = vault.areaAll().first { it.id == family.rootId }.node
        val file = forFamily()
        vault.sentProven.add(file.id)
        var id = ""
        answersTakeIn { asked ->
            id = asked.getJSONObject("node").getString("id")
            vault.forgetWorkspaces(listOf(family.workspaceId))
            takenAsSent(asked)
        }
        assertEquals(listOf(TakenIn.Done(added = true)), vault.takeIn(listOf(file to "Lease.pdf"), top, emptyList()) {})
        assertNull(vault.nodes.row(family.workspaceId, id))
        assertNull(vault.nodes.key(family.workspaceId, id))
        assertNull(vault.areaLedger.nodeKey(family.workspaceId, id))
    }

    /*
     * It is let go of right between the check that it stands and the ledger opening the answer's row: the let-go waits, and
     * goes after. Fails if the two are not one step, for the ledger of a folder let go of would get a key.
     */
    @Test
    fun nothingComesBetweenTheCheckAndTheLedger() {
        val vault = phone()
        val top = vault.areaAll().first { it.id == family.rootId }.node
        val file = forFamily()
        vault.sentProven.add(file.id)
        val letGo = Thread { vault.forgetWorkspaces(listOf(family.workspaceId)) }
        var id = ""
        var stood: Boolean? = null
        answersTakeIn { asked ->
            id = asked.getJSONObject("node").getString("id")
            val before = vault.familyEpoch(family.workspaceId)
            vault.whileLedgerOpens = {
                vault.whileLedgerOpens = null
                letGo.start()
                while (letGo.state != Thread.State.BLOCKED && letGo.isAlive) Thread.onSpinWait()
                stood = vault.familyEpoch(family.workspaceId) == before
            }
            takenAsSent(asked)
        }
        assertEquals(listOf(TakenIn.Done(added = true)), vault.takeIn(listOf(file to "Lease.pdf"), top, emptyList()) {})
        letGo.join()
        assertEquals("the folder was let go of before its ledger opened the row", true, stood)
        assertNull(vault.nodes.row(family.workspaceId, id))
        assertNull(vault.nodes.key(family.workspaceId, id))
    }

    /*
     * A folder let go of while a write runs is opened again by the family's check that write asks for. Fails if the check is
     * held to what the write began with: the folder would stay shut.
     */
    @Test
    fun aCheckInsideAWriteOpensTheFolderAgain() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        val state = writing {
            phone.vault.familyTarget(family.workspaceId)
            phone.vault.forgetWorkspaces(listOf(family.workspaceId))
            phone.sync.sync(family.summary)
        }
        assertTrue((state as FamilyState.Accepted).view.areas.single().openable)
        assertNotNull(phone.vault.nodes.row(family.workspaceId, family.rootId))
    }

    /* Fails if the ledger holds a key the server hasn't published, or none for a file it has, which then can't be changed here. */
    @Test
    fun oneTakenInHereCanBeChangedAtOnce() {
        val vault = phone()
        val top = vault.areaAll().first { it.id == family.rootId }.node
        val file = forFamily()
        vault.sentProven.add(file.id)
        var id = ""
        answersTakeIn { asked ->
            id = asked.getJSONObject("node").getString("id")
            assertNull(vault.areaLedger.nodeKey(family.workspaceId, id))
            takenAsSent(asked)
        }
        assertEquals(listOf(TakenIn.Done(added = true)), vault.takeIn(listOf(file to "Lease.pdf"), top, emptyList()) {})
        assertNotNull(vault.areaLedger.writableNodeKey(family.workspaceId, id))
        assertEquals("Lease.pdf", vault.nodes.row(family.workspaceId, id)?.name)
    }
}
