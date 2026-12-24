package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.TagKeysMoved
import com.hushos.app.data.drive.TagRegistry
import com.hushos.app.data.drive.saveTags
import com.hushos.app.data.drive.tags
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

/*
 * A family folder's own tag list (docs/folder-capabilities.md, Tags): one list per family folder, the family's, sealed
 * under the folder's area key, through the real Vault and the core's area ledger against FakeDrive serving rosters the
 * core signs. Sam's web stands in for another member: what he wrote opens on Maya's phone, and what Maya's phone writes
 * opens under the folder's area key as any member's client opens it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyTagsTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-tags-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun accepted(phone: FamilyFixture.Phone): FamilyView =
        (phone.sync.sync(family.summary) as? FamilyState.Accepted)?.view ?: throw AssertionError("not accepted")

    private fun opened(): FamilyFixture.Phone = family.phone().also { phone -> accepted(phone); phone.vault.listChildren(family.rootId, family.workspaceId) }

    private fun samsTags(vararg names: String): String {
        val tags = names.mapIndexed { index, name -> JSONObject().put("id", "sam-$index").put("name", name).put("colour", "#70adfb") }
        val items = JSONObject().apply { if (names.isNotEmpty()) put("sam-0", org.json.JSONArray(listOf(family.fileId))) }
        return JSONObject().put("version", 2).put("tags", org.json.JSONArray(tags)).put("items", items).toString()
    }

    /*
     * Sam tagged his file in the family folder from the web; Maya's phone reads his tag on it, then adds one of her own to
     * the same list, which Sam's client opens under the folder's area key with his tag still there. Fails if the phone reads
     * or writes its own workspace's list instead of the folder's, seals under a key other than the family's, or drops what
     * another member wrote.
     */
    @Test
    fun aTagOneMemberAddsIsReadByAnotherAndBack() {
        family.documents["tags"] = 1 to family.sealedTags(1, samsTags("Holiday"))
        val phone = opened()
        val (read, version) = phone.vault.tags(family.workspaceId)
        assertEquals(1, version)
        assertEquals(listOf("Holiday"), read.tagsOf(family.fileId).map { it.name })
        phone.vault.saveTags(family.workspaceId) { list -> list.assign(family.fileId, list.tagsOf(family.fileId).map { it.id } + list.add("Recipes").id) }
        val (stored, envelope) = family.documents.getValue("tags")
        assertEquals(2, stored)
        val seen = TagRegistry.parse(family.openTags(stored, envelope))
        assertEquals(setOf("Holiday", "Recipes"), seen.tagsOf(family.fileId).map { it.name }.toSet())
        // The personal list was never touched: the family's tags are the family folder's alone.
        assertTrue(server.requests.none { it.contains("/workspaces/${server.workspace}/documents/") })
    }

    /*
     * Maya may not write in the family folder on this phone (its member list no longer committed here, as after a refusal):
     * a tag change is refused before anything is asked of the server, not even the list read it would be based on, nor, in a
     * drive just opened from the phone, whether that drive is up to date. Fails if a family tag write skips the family's
     * write gate, or sends a request before it.
     */
    @Test
    fun aReadOnlyFamilyFolderRefusesATagWriteBeforeAnyRequest() {
        family.documents["tags"] = 1 to family.sealedTags(1, samsTags("Holiday"))
        val phone = opened()
        phone.vault.areaLedger.uncommit(family.groupId, false)
        for (fromDevice in listOf(false, true)) {
            phone.vault.earlyOpened = fromDevice
            val sent = server.requests.size
            assertThrows(Refused::class.java) { phone.vault.saveTags(family.workspaceId) { it.add("Mine") } }
            assertEquals("a request went out for a refused tag write", emptyList<String>(), server.requests.drop(sent))
        }
        assertEquals(emptyList<Pair<String, Int>>(), family.documentWrites)
        assertEquals(1, family.documents.getValue("tags").first)
    }

    /*
     * Sam changes the folder's keys (a removal's key change), which re-seals its tag list under the new area key at the next
     * version. Until Maya's phone syncs, the list doesn't open under the key it holds: TagKeysMoved, the caller's cue to sync
     * and try once more. After the sync it opens with Sam's tag, and Maya's next write is sealed under the new key, never the
     * replaced one. A list sealed under the replaced key after the change (what a removed member could still write) is
     * refused, not read. Fails if the ledger opens under any key it ever held, or seals under the replaced one.
     */
    @Test
    fun afterAKeyChangeTheReSealedListOpensAndTheReplacedKeyIsRefused() {
        family.documents["tags"] = 1 to family.sealedTags(1, samsTags("Holiday"))
        val phone = opened()
        assertEquals(listOf("Holiday"), phone.vault.tags(family.workspaceId).registry.tags.map { it.name })
        family.replaceKeys(resealDocuments = true)
        assertEquals(2, family.documents.getValue("tags").first)
        assertThrows(TagKeysMoved::class.java) { phone.vault.tags(family.workspaceId) }
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val (read, version) = phone.vault.tags(family.workspaceId)
        assertEquals(2, version)
        assertEquals(listOf("Holiday"), read.tagsOf(family.fileId).map { it.name })
        phone.vault.saveTags(family.workspaceId) { it.add("After") }
        val (stored, envelope) = family.documents.getValue("tags")
        assertEquals(setOf("Holiday", "After"), TagRegistry.parse(family.openTags(stored, envelope)).tags.map { it.name }.toSet())
        assertThrows(Exception::class.java) { family.openTagsUnderFirstKey(stored, envelope) }
        // Written under the replaced key after the change: refused on read.
        family.documents["tags"] = (stored + 1) to family.sealedTags(stored + 1, samsTags("Planted"))
        assertThrows(TagKeysMoved::class.java) { phone.vault.tags(family.workspaceId) }
    }

    /*
     * Codex round 1, P1: the folder had no tag list when Sam changed its keys, so nothing was re-sealed and the list's
     * version is still 0. Maya's phone, not yet synced, seals the first list under the replaced key: the server refuses it
     * as `key-changed` (it holds a family folder's list to the area's current key version), nothing is stored, and the
     * phone's cue is TagKeysMoved. After the family is checked again the same write lands under the new key, where every
     * member opens it. Fails if the phone sends no key version, or reads `key-changed` as a stale base and retries it blind.
     */
    @Test
    fun aFirstListUnderAReplacedKeyIsRefusedThenLandsAfterASync() {
        val phone = opened()
        family.replaceKeys()
        assertThrows(TagKeysMoved::class.java) { phone.vault.saveTags(family.workspaceId) { it.add("Early") } }
        assertEquals("a list under the replaced key was stored", null, family.documents["tags"])
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        phone.vault.saveTags(family.workspaceId) { it.add("Early") }
        val (stored, envelope) = family.documents.getValue("tags")
        assertEquals(1, stored)
        assertEquals(listOf("Early"), TagRegistry.parse(family.openTags(stored, envelope)).tags.map { it.name })
    }

    /*
     * Codex round 1, item 8: the family write gate refuses a tag write because a key change hasn't reached the folder on
     * this phone (the core's KEY_CHANGE_PENDING). familyTarget words that for the screen; the tag code must still read it as
     * the cue to check the family and try once more (TagKeysMoved), and a refusal a sync can't cure stays a plain one.
     * Fails if the refusal is judged by the words already reworded for the screen, which name no key change.
     */
    @Test
    fun aWriteGateKeyChangeRefusalIsTheCueToCatchUp() {
        val pending = "This folder’s keys changed: the key change has not reached it yet."
        val gated = FamilyFailure(FamilyWords.keyChangeWords(pending), pending)
        assertTrue(com.hushos.app.data.drive.familyTagRefusal("Tags weren’t saved", gated) is TagKeysMoved)
        val other = FamilyFailure(FamilyWords.keyChangeWords(FamilyWords.NOT_IN_FAMILY), FamilyWords.NOT_IN_FAMILY)
        val plain = com.hushos.app.data.drive.familyTagRefusal("Tags weren’t saved", other)
        assertTrue(plain is Refused && plain !is TagKeysMoved)
    }

    /*
     * The same refusal from the last write gate, as the list is sent: this phone learns of a key change (another check of the
     * family) after the list was sealed. It is the cue to catch up too, with nothing sent, and the write lands after a check.
     * Fails if only the refusals before the send are, and the tag edit is dropped with an error.
     */
    @Test
    fun aKeyChangeLearnedOfAsTheListIsSentIsTheCueToCatchUp() {
        val phone = opened()
        val grant = family.grantRow
        phone.vault.beforeWriteGate = {
            phone.vault.beforeWriteGate = null
            family.replaceKeys()
            // The member list says the keys changed before this phone's own new key is served.
            val served = family.grantRow
            family.grantRow = grant
            phone.sync.sync(family.summary)
            family.grantRow = served
        }
        val refused = assertThrows(Exception::class.java) { phone.vault.saveTags(family.workspaceId) { it.add("Late") } }
        assertTrue("$refused", refused is TagKeysMoved)
        assertEquals(null, family.documents["tags"])
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        phone.vault.saveTags(family.workspaceId) { it.add("Late") }
        assertEquals(1, family.documents.getValue("tags").first)
    }
}
