package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.newPerson
import com.hushos.app.data.vault.Vault
import com.hushos.core.MetadataContext
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKind
import com.hushos.core.OriginKeyContext
import com.hushos.core.OriginRecord
import com.hushos.core.RecordOrigin
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.folderColour
import com.hushos.core.metadataOpen
import com.hushos.core.metadataRekey
import com.hushos.core.metadataRekeySign
import com.hushos.core.metadataSeal
import com.hushos.core.metadataSign
import com.hushos.core.originKeyWrap
import com.hushos.core.originOpeningKey
import com.hushos.core.randomBytes
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/*
 * A record signed with keys its writer replaced, whose account was deleted since: the links that would place those
 * keys went with it (docs/groups-design.md 2.8). It is no reason to refuse the item for good.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WriterGoneTest {
    private class Bench(val server: FakeDrive, val family: FamilyFixture, val vault: Vault, val photo: String, val docs: String, val markOf: (String) -> FamilyMark?) {
        fun rows() = vault.listChildren(family.rootId, family.workspaceId)
        fun row(id: String) = rows().single { it.id == id }
    }

    /* Signed again by whoever wrote it now, as something nobody vouches for: no other mark, and never none. */
    private val resealed = listOf("Re-locked by you; HushOS couldn’t confirm who wrote it before.")

    /* Each on a record of its own: the first write signs it anew. `sam`: what route 6 says of Sam, gone unless a test says else. */
    private fun bench(sam: JSONObject.() -> Unit = { put("identity", JSONObject.NULL).put("links", JSONArray()) }, act: Bench.() -> Unit) {
        val server = FakeDrive()
        FamilyFixture.signIn(server, "writer-gone-test")
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val docs = server.folder(family.rootId, "Docs")
        val photo = server.file(family.rootId, "Beach.jpg", "marker-photo".toByteArray())
        val first = family.phone()
        assertEquals(true, first.sync.sync(family.summary) is FamilyState.Accepted)
        first.vault.close()
        // Sam wrote these with keys Sam has replaced since, a key change went over them, and Sam's account is gone.
        val earlier = newPerson()
        fun rekeyed(id: String, kind: NodeKind, writer: FakeDrive.Person) {
            val node = server.node(id)
            val key = server.keyOf(id)
            val ctx = MetadataContext(family.workspaceId, id, node.metadataVersion.toULong())
            val statement = MetadataStatement(family.workspaceId, id, kind, node.metadataVersion.toULong())
            val before = randomBytes(32u)
            val origin = metadataSeal(ctx, before, metadataOpen(ctx, key, base64urlDecode(node.metadataEnvelope)))
            val signed = metadataSign(writer.keys.signingSeed, statement, origin)
            val now = metadataRekey(ctx, before, key, origin)
            val wrapped = originKeyWrap(OriginKeyContext(family.workspaceId, id, node.keyEpoch.toULong(), OriginRecord.Metadata(node.metadataVersion.toULong()), origin),
                key, originOpeningKey(origin, before))
            val rekey = metadataRekeySign(family.member.keys.signingSeed, statement, node.keyEpoch.toULong(), now, RecordOrigin(origin, family.creator.id, signed, wrapped))
            node.metadataEnvelope = base64urlEncode(now)
            node.signature = ""
            node.signer = family.member.id
            node.metadataRekey = JSONObject().put("origin", JSONObject().put("envelope", base64urlEncode(origin)).put("signer", JSONObject().put("id", family.creator.id))
                .put("signature", base64urlEncode(signed)).put("keyEnvelope", base64urlEncode(wrapped))).put("signature", base64urlEncode(rekey))
        }
        rekeyed(photo, NodeKind.FILE, earlier)
        rekeyed(docs, NodeKind.FOLDER, earlier)
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            val answer = routes(method, segments, query, body)
            if (method == "GET" && segments.lastOrNull() == "identities" && answer != null) {
                val rows = answer.second.getJSONArray("identities")
                for (at in 0 until rows.length()) if (rows.getJSONObject(at).getString("userId").equals(family.creator.id, ignoreCase = true))
                    rows.getJSONObject(at).sam()
            }
            answer
        }
        val phone = family.phone()
        assertEquals(true, phone.sync.sync(family.summary) is FamilyState.Accepted)
        val bench = Bench(server, family, phone.vault, photo, docs) { id ->
            phone.sync.verdicts(listOf(phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == id }.node), family.groupId).single().mark
        }
        // Never clean, before or after: its mark stays.
        assertNotNull(bench.markOf(photo))
        assertNotNull(bench.markOf(docs))
        bench.act()
        server.close()
    }

    @Test
    fun itIsRenamed() = bench {
        vault.rename(photo, "Shore.jpg")
        assertEquals("Shore.jpg", row(photo).name)
        assertEquals(resealed, markOf(photo)?.lines)
    }

    @Test
    fun itsFolderIsColoured() = bench {
        vault.recolour(docs, "#0071e3")
        assertEquals("#0071e3", folderColour(row(docs).metadata.attributes))
        assertEquals(resealed, markOf(docs)?.lines)
    }

    @Test
    fun itIsCopied() = bench {
        vault.copy(photo, family.rootId, "Copy.jpg")
        assertEquals("a copy of a record nobody vouches for", resealed, markOf(rows().single { it.name == "Copy.jpg" }.id)?.lines)
    }

    /* Only an explicit null says the account is gone: anything else that is no identity is no answer, and what they wrote waits. */
    private fun waits(sam: JSONObject.() -> Unit) = bench(sam) {
        assertEquals(true, markOf(photo)?.retry)
        assertThrows(Exception::class.java) { vault.rename(photo, "Shore.jpg") }
        assertEquals("Beach.jpg", row(photo).name)
    }

    @Test
    fun anIdentityLeftOutWaits() = waits { remove("identity") }

    @Test
    fun aWordForAnIdentityWaits() = waits { put("identity", "none") }

    @Test
    fun anIdentityWithoutAKeyWaits() = waits { getJSONObject("identity").remove("mlDsaPublicKey") }

    @Test
    fun anIdentityWithoutItsLinksWaits() = waits { remove("links") }

    @Test
    fun itIsSavedOver() = bench {
        val before = row(photo)
        val file = File(RuntimeEnvironment.getApplication().cacheDir, "local-${System.nanoTime()}/Beach.jpg").apply { parentFile!!.mkdirs(); writeText("new bytes") }
        vault.upload(file, "Beach.jpg", "image/jpeg", family.rootId, before)
        assertNotEquals(before.node.currentVersion!!.id, row(photo).node.currentVersion!!.id)
    }

    @Test
    fun itIsMovedOut() = bench {
        vault.moveAcross(photo, server.root, family.workspaceId)
        assertEquals(true, vault.listChildren(server.root, null).any { it.name == "Beach.jpg" })
    }
}
