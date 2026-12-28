package com.hushos.app.data.drive

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.TakenIn
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.WaitingFile
import com.hushos.app.data.vault.takeIn
import com.hushos.core.ContentKey
import com.hushos.core.DropDetails
import com.hushos.core.IdKind
import com.hushos.core.newId
import com.hushos.core.randomBytes
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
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
}
