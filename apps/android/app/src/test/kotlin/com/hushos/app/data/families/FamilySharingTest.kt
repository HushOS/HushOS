package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.core.SharingPolicy
import com.hushos.app.data.trust.addContact
import com.hushos.app.data.trust.addForShare
import com.hushos.app.data.trust.changeRole
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/*
 * Sharing from family folders on a phone (docs/family-sharing-design.md 1, 5): the family's setting, which only a manager
 * changes, as a member list signed by them and sent to route 7 through the staging gate; and the managers' list, whose End
 * deletes the share or link by its own route. Through the real Vault, GroupsApi and the core's area ledger against FakeDrive
 * serving rosters the core signs.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilySharingTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-sharing-test")
        family = FamilyFixture(server)
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun accepted(phone: FamilyFixture.Phone): FamilyView =
        (phone.sync.sync(family.summary) as? FamilyState.Accepted)?.view ?: throw AssertionError("not accepted: ${phone.sync.sync(family.summary)}")

    /*
     * Maya, a member, can't change who may share: refused on her phone before anything is signed, nothing kept and nothing
     * sent. Made a manager, her change is one call to route 7 (`rosters`) whose member list Sam's device accepts with
     * sharing at Everyone, and her phone then reads the family as letting her share. Fails if a member's phone stages the
     * call, if it goes to another route, or if the setting isn't the one the signed list carries.
     */
    @Test
    fun onlyAManagerChangesWhoMayShareAndTheChangeIsAMemberListOnRouteSeven() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val member = family.phone()
        val before = accepted(member)
        assertEquals("every family starts at off", SharingPolicy.OFF, before.sharing)
        assertFalse(before.mayShare)
        assertEquals(PolicyEnd.Refused(MANAGERS_ONLY), member.sync.setSharing(family.summary, SharingPolicy.EVERYONE))
        assertTrue("nothing sent", family.rotatingCalls.isEmpty())
        assertTrue("nothing kept", member.sync.outbox.list(family.member.id, family.groupId).isEmpty())

        family.storePin(family.pin(family.mayaManages()))
        val manager = family.phone()
        accepted(manager)
        assertEquals(PolicyEnd.Landed, manager.sync.setSharing(family.summary, SharingPolicy.EVERYONE))
        assertEquals("one member list, to route 7", listOf("rosters"), family.rotatingCalls.map { it.first })
        assertEquals("as Sam's device reads the signed list", SharingPolicy.EVERYONE, family.creatorChain().policies().sharing)
        val after = accepted(manager)
        assertEquals(SharingPolicy.EVERYONE, after.sharing)
        assertTrue(after.mayShare)
        assertTrue("nothing left kept", manager.sync.outbox.list(family.member.id, family.groupId).isEmpty())
        // Narrowed to managers: Maya manages, so she still may.
        assertEquals(PolicyEnd.Landed, manager.sync.setSharing(family.summary, SharingPolicy.MANAGERS))
        assertEquals(SharingPolicy.MANAGERS, family.creatorChain().policies().sharing)
        assertTrue(accepted(manager).mayShare)
    }

    /*
     * The managers' list: route GET /groups/:id/shares read, each item named through the family folder's keys, and End
     * deletes a share by DELETE /drive/shares/:id and a link by DELETE /drive/links/:id, each naming the family folder. A
     * row the server names in a workspace that isn't one of the family's folders is left out. Fails if End sends a link to
     * the share route (or the other way round), or the list shows what isn't the family's.
     */
    @Test
    fun theManagersListEndsAShareAndALinkByTheirOwnRoutes() {
        family.storePin(family.pin(family.mayaManages()))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val deleted = ArrayList<Pair<String, String>>()
        val started = ArrayList<String>()
        // How each rotation start is answered in turn (empty: the server's own).
        val starts = java.util.concurrent.ConcurrentLinkedQueue<Pair<Int, JSONObject>>()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val path = segments.joinToString("/")
            when {
                method == "GET" && path == "groups/${family.groupId}/shares" -> 200 to JSONObject()
                    .put("shares", JSONArray()
                        .put(row("5a5a5a5a-0000-4000-8000-000000000001", family.workspaceId).put("role", "viewer")
                            .put("grantee", JSONObject().put("id", server.grace.id).put("name", "Grace Hopper").put("email", "grace@example.org")))
                        .put(row("5a5a5a5a-0000-4000-8000-000000000002", "0b0b0b0b-0000-4000-8000-000000000009").put("role", "viewer").put("grantee", JSONObject.NULL)))
                    .put("links", JSONArray().put(row("6b6b6b6b-0000-4000-8000-000000000001", family.workspaceId).put("expiresAt", JSONObject.NULL).put("hasPassword", false)))
                method == "DELETE" && segments.size == 3 && segments[0] == "drive" && segments[1] in setOf("shares", "links") -> {
                    deleted.add("${segments[1]}/${segments[2]}" to body.optString("workspaceId"))
                    200 to JSONObject()
                }
                method == "POST" && segments.size == 4 && segments[0] == "drive" && segments[3] == "rotation" -> {
                    started.add(segments[2])
                    starts.poll() ?: served?.invoke(method, segments, query, body)
                }
                else -> served?.invoke(method, segments, query, body)
            }
        }
        val rows = phone.sync.outsideShares(family.groupId)
        assertEquals("the other workspace's row is left out", 2, rows.size)
        val share = rows.single { !it.link }
        val link = rows.single { it.link }
        assertEquals("Grace Hopper", share.grantee)
        assertEquals("Sam Lindqvist", share.sharedBy)
        assertEquals("Recipes.txt", phone.vault.familyItemNamed(share.workspaceId, share.nodeId)?.name)
        val before = server.node(family.fileId).keyEpoch
        // Ended, the item gets new keys: a rotation started at it and walked to its end through the ledger.
        // The list names nothing for this item and recipient: done at once, nothing owed.
        assertEquals(Ended(Rekey.REKEYED, listed = true), phone.vault.endOutside(share))
        assertTrue("the file moved to its new keys", server.node(family.fileId).keyEpoch > before)
        assertFalse(server.running(family.fileId))
        // The folder's top folder changes keys only with the member list: left due. Another key change running: left due.
        starts.add(403 to JSONObject().put("code", "forbidden").put("message", "Only a manager can do that."))
        assertEquals(Rekey.TOP, phone.vault.endOutside(link).rekey)
        starts.add(409 to JSONObject().put("code", "rotating").put("message", "Another key change is running."))
        assertEquals(Rekey.BUSY, phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId))
        assertEquals(listOf("shares/${share.id}" to family.workspaceId, "links/${link.id}" to family.workspaceId), deleted)
        assertEquals("each end started a rotation of that very item", listOf(family.fileId, family.fileId, family.fileId), started)
    }

    /*
     * Sam changes the folder's keys, and his phone re-keys the file, while Maya's share sheet is open: refused by the number
     * the sheet named, and made under the file's new key once her phone has checked the family and listed the folder again.
     * Fails if the folder is listed under a member list that never heard of its new key: nothing in it opens then.
     */
    @Test
    fun aShareAfterAnotherMembersKeyChangeIsMadeUnderTheNewKey() {
        val (phone, grace) = mayShare()
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        family.replaceKeys()
        server.rekeyedElsewhere(family.rootId, family.fileId)
        phone.vault.share(file, grace, "viewer")
        assertEquals(100L, server.sharesMade.single().getLong("keyEpoch"))
        assertEquals(listOf<Int?>(file.node.changeSeq, server.node(family.fileId).changeSeq - 1), server.grantsNamed.toList())
    }

    /*
     * Sam lets only managers share, and Maya isn't one any more, while her share sheet is open. Her share is refused, her phone
     * checks the family, and says that. Fails if Grace is looked up again first, which can move whom the phone trusts, for a
     * share that may not be made.
     */
    @Test
    fun aShareTheFamilyNoLongerAllowsLooksNobodyUpAgain() {
        val (phone, grace) = mayShare()
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val checked = phone.vault.checkGrantee(grace)
        family.samKeepsSharingToManagers()
        server.beforeShare = { 409 to JSONObject().put("code", "stale").put("message", "This changed since you last saw it.") }
        fun lookups() = synchronized(server.requests) { server.requests.count { it.endsWith("/contacts/lookup") } }
        val before = lookups()
        assertEquals(SHARING_OFF, assertThrows(FamilyFailure::class.java) { phone.vault.share(file, checked, "viewer") }.message)
        assertEquals(before, lookups())
    }

    /* Fails if somebody new is looked up, or left in Contacts, for a share her family doesn't allow Maya any more. */
    @Test
    fun nobodyIsAddedForAShareTheFamilyDoesNotAllow() {
        val (phone, _) = mayShare()
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        server.another("henry@example.org", "Henry")
        family.samKeepsSharingToManagers()
        assertTrue("what the phone knew", phone.vault.shareableAsFamily(file))
        fun lookups() = synchronized(server.requests) { server.requests.count { it.endsWith("/contacts/lookup") } }
        val before = lookups()
        assertEquals(SHARING_OFF, assertThrows(FamilyFailure::class.java) { phone.vault.addForShare(file, "henry@example.org") }.message)
        assertEquals(before, lookups())
        assertTrue(phone.vault.contacts().none { it.email == "henry@example.org" })
    }

    /*
     * Sam changes the folder's keys, and his phone re-keys the file, while Maya's share sheet is open, and she types a new
     * address. Her phone checks the family first, and has the new key by the time it shares. Fails if the file goes on as it
     * was opened before, or as one with another name than she saw, or if somebody is added once she closed the sheet.
     */
    @Test
    fun aShareToSomebodyNewAfterAnotherMembersKeyChangeGoesUnderTheNewKey() {
        val (phone, _) = mayShare()
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        server.another("henry@example.org", "Henry")
        family.replaceKeys()
        server.rekeyedElsewhere(family.rootId, family.fileId)
        assertThrows(kotlin.coroutines.cancellation.CancellationException::class.java) {
            phone.vault.addForShare(file, "henry@example.org") { throw kotlin.coroutines.cancellation.CancellationException("closed") }
        }
        assertThrows(Exception::class.java) { phone.vault.addForShare(file.copy(metadata = file.metadata.copy(name = "Other.txt")), "henry@example.org") }
        assertTrue(phone.vault.contacts().none { it.email == "henry@example.org" })
        val (now, added) = phone.vault.addForShare(file, "henry@example.org")
        phone.vault.share(now, (added as com.hushos.app.data.trust.Added.New).pin, "viewer")
        assertEquals(100L, server.sharesMade.single().getLong("keyEpoch"))
    }

    /*
     * The folder has new keys, and the change of them hasn't reached the file: it opens, and can't be shared yet. Fails if
     * somebody is added for a share that is refused right after.
     */
    @Test
    fun aFileItsKeyChangeHasntReachedAddsNobody() {
        val (phone, _) = mayShare()
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        server.another("henry@example.org", "Henry")
        family.replaceKeys()
        assertThrows(Exception::class.java) { phone.vault.addForShare(file, "henry@example.org") }
        assertTrue(phone.vault.contacts().none { it.email == "henry@example.org" })
        assertTrue(server.sharesMade.isEmpty())
    }

    /*
     * The same, and a manager stops all sharing between the first check and the listing that opens the file again. Fails if
     * somebody is added for a share the family doesn't allow any more.
     */
    @Test
    fun aFileOpenedAgainIsJudgedAgain() {
        val (phone, _) = mayShare()
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        server.another("henry@example.org", "Henry")
        family.replaceKeys()
        server.rekeyedElsewhere(family.rootId, family.fileId)
        // The second look at the member list, whoever asks.
        var looks = 0
        family.onRosters = { if (++looks == 2) family.samSetsSharing(SharingPolicy.OFF) }
        val refused = assertThrows(Exception::class.java) { phone.vault.addForShare(file, "henry@example.org") }
        family.onRosters = null
        assertEquals("Your family’s managers haven’t turned on sharing for you.", refused.message)
        assertEquals(2, looks)
        assertTrue(phone.vault.contacts().none { it.email == "henry@example.org" })
    }

    /* The top folder is in no folder to list: its own listing brings its number. Fails if the row held stays, and Try again never goes. */
    @Test
    fun aTopFolderSharedByAnotherMemberMeanwhileIsStillShared() {
        val (phone, grace) = mayShare()
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val top = phone.vault.nodes.row(family.workspaceId, family.rootId)!!
        server.touch(family.rootId)
        val now = server.node(family.rootId).changeSeq
        phone.vault.share(top, grace, "viewer")
        assertEquals(listOf<Int?>(top.node.changeSeq, now), server.grantsNamed.toList())
        assertEquals(1, server.sharesMade.size)
    }

    /* Maya's phone, in a family whose setting lets everyone share, and Grace as a contact on it. */
    private fun mayShare(): Pair<FamilyFixture.Phone, com.hushos.app.data.trust.ContactPin> {
        family.storePin(family.pin(family.mayaManages()))
        val phone = family.phone()
        accepted(phone)
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(family.summary, SharingPolicy.EVERYONE))
        accepted(phone)
        return phone to (phone.vault.addContact("grace@example.org") as com.hushos.app.data.trust.Added.New).pin
    }

    /*
     * A share made in a family folder once the family allows it: refused while sharing is off (nothing sent), then sent
     * with a record the core signed, and the record's digest put on the folder's `family-shares` document, sealed under
     * the folder's key at the next version, where the core's own check of it (as a fresh read) finds it. Ended, the digest
     * comes off. Fails if a family share goes out without its record, if its digest isn't listed (a key change would then
     * end it), or if ending it leaves it listed.
     */
    @Test
    fun aFamilyShareCarriesItsRecordAndGoesOnTheFoldersList() {
        family.storePin(family.pin(family.mayaManages()))
        val phone = family.phone()
        accepted(phone)
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val grace = (phone.vault.addContact("grace@example.org") as com.hushos.app.data.trust.Added.New).pin
        val posted = ArrayList<JSONObject>()
        // List writes that fail (no answer from the server) while this is above zero; the share POST's scripted answer.
        var putsFailing = 0
        var shareAnswer: Pair<Int, JSONObject>? = null
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val path = segments.joinToString("/")
            when {
                method == "POST" && segments.size == 4 && segments[0] == "drive" && segments[1] == "nodes" && segments[3] == "shares" -> { posted.add(body); shareAnswer }
                method == "PUT" && path == "drive/workspaces/${family.workspaceId}/documents/$FAMILY_SHARES_KIND" && putsFailing > 0 -> {
                    putsFailing--
                    503 to JSONObject().put("message", "Unavailable.")
                }
                method == "PUT" && path == "drive/workspaces/${family.workspaceId}/documents/$FAMILY_SHARES_KIND" -> {
                    val held = family.documents[FAMILY_SHARES_KIND]?.first ?: 0
                    if (body.getInt("version") != held) 409 to JSONObject().put("code", "stale").put("message", "stale")
                    else { family.documents[FAMILY_SHARES_KIND] = (held + 1) to body.getString("envelope"); 200 to JSONObject() }
                }
                else -> served?.invoke(method, segments, query, body)
            }
        }
        // Off: the core refuses to sign the record, and nothing reaches the server.
        val refused = runCatching { phone.vault.share(file, grace, "viewer") }.exceptionOrNull()
        assertTrue("refused: $refused", refused is FamilyFailure)
        assertTrue(posted.isEmpty())

        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(family.summary, SharingPolicy.EVERYONE))
        accepted(phone)
        val shared = phone.vault.share(file, grace, "editor")
        assertFalse("listed", shared.unlisted)
        val record = shareRecordOf(posted.single().optJSONObject("record")) ?: throw AssertionError("no record sent")
        assertEquals("editor", com.hushos.core.shareRecordParse(record.statement).role.name.lowercase())
        assertEquals(listOf(com.hushos.core.shareRecordDigest(record)), listed(phone))

        phone.vault.revokeShare(shared.share, file)
        assertEquals(emptyList<String>(), listed(phone))

        // A manager ending someone else's share from the managers' list: every entry for this item and Grace goes, whatever
        // record the server serves beside it (none here).
        val again = phone.vault.share(file, grace, "viewer")
        val digest = com.hushos.core.shareRecordDigest(shareRecordOf(posted.last().optJSONObject("record"))!!)
        assertEquals(listOf(digest), listed(phone))
        val ended = phone.vault.endOutside(OutsideShare(again.share.id, family.workspaceId, family.fileId, "", "Sam", "Grace", link = false, granteeId = server.grace.id))
        assertTrue(ended.listed)
        assertEquals(emptyList<String>(), listed(phone))

        // The end re-keyed the file: what is shared next is sealed under its new key.
        val rekeyed = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        // An end whose list write doesn't land: the share is gone, its entry still listed and owed on this phone (by item and
        // recipient), and the end said as not done yet. The next family check writes it; nothing else of the list is lost.
        val owedShare = phone.vault.share(rekeyed, grace, "viewer")
        val owed = com.hushos.core.shareRecordDigest(shareRecordOf(posted.last().optJSONObject("record"))!!)
        val store = FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication())
        putsFailing = 1
        assertFalse("said as not done", phone.vault.revokeShare(owedShare.share, rekeyed))
        assertEquals(listOf(owed), listed(phone))
        assertEquals(listOf(Grant.of(family.fileId, server.grace.id)), store.read(family.member.id, family.workspaceId).owed.ends.map { it.grant })
        assertTrue(phone.vault.settleOwedRemovals())
        assertEquals(emptyList<String>(), listed(phone))
        assertTrue(store.read(family.member.id, family.workspaceId).owed.isEmpty)
        // Owed again, then shared again with the same record: the removal owed is dropped, and the list keeps it.
        val third = phone.vault.share(rekeyed, grace, "viewer")
        putsFailing = 1
        assertFalse(phone.vault.revokeShare(third.share, rekeyed))
        phone.vault.share(rekeyed, grace, "viewer")
        assertEquals(listOf(owed), listed(phone))
        assertEquals(emptyList<Any>(), store.read(family.member.id, family.workspaceId).owed.ends)

        // The server's own refusals of a family share, in the person's words.
        shareAnswer = 409 to JSONObject().put("code", "member").put("message", "member")
        assertEquals(SHARE_TO_MEMBER, runCatching { phone.vault.share(rekeyed, grace, "viewer") }.exceptionOrNull()?.message)
        shareAnswer = 409 to JSONObject().put("code", "shared-by-other").put("message", "shared-by-other")
        assertEquals(SHARED_BY_OTHER, runCatching { phone.vault.share(rekeyed, grace, "viewer") }.exceptionOrNull()?.message)
        shareAnswer = null

        // What Grace's phone sees of it: who made it in which family, and the record checked against Maya's pinned keys
        // and Grace's own. Unverified only when the core's check fails: for another item, or for someone else's keys.
        val maya = com.hushos.core.shareGranterKeys(family.member.id, 1uL, family.member.keys.signingPublicKey, family.member.keys.mlDsaPublicKey!!, null)
        val holds = recordHoldsFor(record, family.member.id, maya, family.workspaceId, family.fileId, server.grace.id, listOf(server.grace.keys))
        assertTrue(holds)
        assertEquals(null, familyShareMark(holds))
        // Maya upgraded since: her larger key comes first, and the one this was signed with after it.
        val upgraded = listOf(com.hushos.core.GranterKeys(2uL, com.hushos.core.HybridPublicKey(maya.single().keys.signingPublicKey, ByteArray(2592) { 1 }))) + maya
        assertTrue(recordHoldsFor(record, family.member.id, upgraded, family.workspaceId, family.fileId, server.grace.id, listOf(server.grace.keys)))
        val otherItem = recordHoldsFor(record, family.member.id, maya, family.workspaceId, family.rootId, server.grace.id, listOf(server.grace.keys))
        val otherKeys = recordHoldsFor(record, family.member.id, maya, family.workspaceId, family.fileId, server.grace.id, listOf(family.creator.keys))
        val otherSharer = recordHoldsFor(record, family.member.id, com.hushos.core.shareGranterKeys(family.creator.id, 1uL,
            family.creator.keys.signingPublicKey, family.creator.keys.mlDsaPublicKey!!, null),
            family.workspaceId, family.fileId, server.grace.id, listOf(server.grace.keys))
        assertEquals(listOf(false, false, false), listOf(otherItem, otherKeys, otherSharer))
        assertEquals("Unverified", familyShareMark(otherItem))
        val received = com.hushos.app.data.drive.ShareView("s", family.workspaceId, "viewer", "", 1uL, "", family.member.id, "Maya Lindqvist", "me@example.org",
            server.node(family.fileId).let { com.hushos.app.data.drive.NodeView.from(it.json()) }, server.grace.served,
            com.hushos.app.data.drive.ShareFamily("Lindqvist family", family.member.id, "Maya Lindqvist", "me@example.org", null, record))
        assertEquals("From Maya in Lindqvist family", receivedFrom(received))
        assertEquals("From Maya", receivedFrom(received.copy(family = null)))
    }

    /*
     * A manager's background pass: every item still due for new keys in a writable family folder re-keyed in turn, and a
     * due top folder replaced with the member list ("Replace keys", route 24's rotation call). Fails if a due item is
     * left with the keys its ended share held, or a top folder is sent to the Drive rotation the server refuses.
     */
    @Test
    fun aManagersDeviceReKeysEveryDueItemAndReplacesATopFoldersKeys() {
        family.storePin(family.pin(family.mayaManages()))
        val phone = family.phone()
        val view = accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val second = server.file(family.rootId, "Packing.txt", "marker-two".toByteArray())
        phone.vault.listChildren(family.rootId, family.workspaceId)
        var due = listOf(family.fileId, second)
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val path = segments.joinToString("/")
            when {
                method == "GET" && path == "drive/workspaces/${family.workspaceId}/rekeys" -> 200 to JSONObject().put("nodes", JSONArray(due.map { JSONObject().put("nodeId", it) }))
                method == "POST" && path == "drive/nodes/${family.rootId}/rotation" -> 403 to JSONObject().put("code", "forbidden").put("message", "Only a manager can do that.")
                else -> served?.invoke(method, segments, query, body)
            }
        }
        val epochs = due.associateWith { server.node(it).keyEpoch }
        assertEquals(listOf(family.fileId to Rekey.REKEYED, second to Rekey.REKEYED), phone.sync.rekeyDue(family.summary, view))
        for ((id, epoch) in epochs) assertTrue("$id re-keyed", server.node(id).keyEpoch > epoch)
        due = listOf(family.rootId)
        assertEquals(listOf(family.rootId to Rekey.TOP), phone.sync.rekeyDue(family.summary, accepted(phone)))
        assertEquals("the top folder's keys replaced with the member list", "rotations", family.rotatingCalls.last().first)
    }

    /* The folder's list as a fresh read of it checks out in the core, under the folder's key: the digests it holds. */
    private fun listed(phone: FamilyFixture.Phone): List<String> {
        val (version, envelope) = family.documents[FAMILY_SHARES_KIND] ?: return emptyList()
        val document = phone.vault.areaLedger.openDocument(family.workspaceId, FAMILY_SHARES_KIND, version.toULong(), com.hushos.core.base64urlDecode(envelope))
        val rosters = phone.sync.servedRosters(family.groupId)
        return phone.vault.areaLedger.familySharesCheck(family.workspaceId, document, null, rosters, null).list?.entries.orEmpty().map { it.digest }
    }

    /*
     * A due file this phone holds no row of (a relaunch, a manager's background pass): its new keys walked without listing
     * it as a folder, whose children route the server refuses for a file. Fails if an unknown item is taken for a folder,
     * which stalls the folder's only key change.
     */
    @Test
    fun aDueFileThisPhoneHoldsNoRowOfIsReKeyedWithoutListingIt() {
        family.storePin(family.pin(family.mayaManages()))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        phone.vault.forget(family.workspaceId, family.fileId)
        assertEquals(null, phone.vault.item(family.workspaceId, family.fileId))
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "drive/nodes/${family.fileId}/children") 409 to JSONObject().put("code", "not-folder").put("message", "Not a folder.")
            else served?.invoke(method, segments, query, body)
        }
        val before = server.node(family.fileId).keyEpoch
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId))
        assertTrue(server.node(family.fileId).keyEpoch > before)
    }

    /*
     * A family folder's list is written with the key version it was sealed under, and the server holds that to the folder's
     * current key: a write refused as `key-changed` checks the family again (route 2, the member list) and tries once more;
     * refused again, the share stands unlisted and nothing more is sent. Fails if the key version isn't sent, if the
     * refusal is retried without a sync (or merged over as a stale write), or if it is retried more than once.
     */
    @Test
    fun aListWriteRefusedForMovedKeysSyncsTheFamilyAndTriesOnce() {
        family.storePin(family.pin(family.mayaManages()))
        val phone = family.phone()
        accepted(phone)
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(family.summary, SharingPolicy.EVERYONE))
        accepted(phone)
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val grace = (phone.vault.addContact("grace@example.org") as com.hushos.app.data.trust.Added.New).pin
        val puts = ArrayList<Long>()
        var refusals = 1
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val path = segments.joinToString("/")
            when {
                method == "PUT" && path == "drive/workspaces/${family.workspaceId}/documents/$FAMILY_SHARES_KIND" -> {
                    puts.add(body.optLong("keyVersion", -1))
                    val held = family.documents[FAMILY_SHARES_KIND]?.first ?: 0
                    when {
                        refusals > 0 || body.optLong("keyVersion", -1) != 1L -> { refusals--; 409 to JSONObject().put("code", "key-changed").put("message", "key-changed") }
                        body.getInt("version") != held -> 409 to JSONObject().put("code", "stale").put("message", "stale")
                        else -> { family.documents[FAMILY_SHARES_KIND] = (held + 1) to body.getString("envelope"); 200 to JSONObject() }
                    }
                }
                else -> served?.invoke(method, segments, query, body)
            }
        }
        val asked = server.requests.size
        assertFalse("listed after one catch-up", phone.vault.share(file, grace, "viewer").unlisted)
        assertEquals("sealed under the folder's key version 1, twice", listOf(1L, 1L), puts)
        val between = server.requests.drop(asked)
        val first = between.indexOfFirst { it.startsWith("PUT ") }
        val second = between.indexOfLast { it.startsWith("PUT ") }
        // Route 2 (the catch-up's listing) is asked for by nothing else a list write does.
        assertTrue("the family checked again between the two writes", between.subList(first, second).contains("GET /api/groups"))
        // Refused again after the catch-up: no third write, the share stands unlisted.
        puts.clear()
        refusals = 5
        assertTrue(phone.vault.share(file, grace, "editor").unlisted)
        assertEquals(2, puts.size)
        // A new role is said with that, rather than beside it.
        refusals = 5
        assertEquals(FAMILY_UNLISTED, phone.vault.changeRole(file, grace, "editor").left)
        refusals = 0
        assertNull(phone.vault.changeRole(file, grace, "editor").left)
    }

    /* Maya managing, sharing allowed, the file listed, and Grace in her contacts; list writes kept as the server keeps them. */
    private fun sharing(): Triple<FamilyFixture.Phone, com.hushos.app.data.vault.Opened, com.hushos.app.data.trust.ContactPin> {
        family.storePin(family.pin(family.mayaManages()))
        val phone = family.phone()
        accepted(phone)
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(family.summary, SharingPolicy.EVERYONE))
        accepted(phone)
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val grace = (phone.vault.addContact("grace@example.org") as com.hushos.app.data.trust.Added.New).pin
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "PUT" && segments.joinToString("/") == "drive/workspaces/${family.workspaceId}/documents/$FAMILY_SHARES_KIND") {
                val held = family.documents[FAMILY_SHARES_KIND]?.first ?: 0
                if (body.getInt("version") != held) 409 to JSONObject().put("code", "stale").put("message", "stale")
                else { family.documents[FAMILY_SHARES_KIND] = (held + 1) to body.getString("envelope"); 200 to JSONObject() }
            } else served?.invoke(method, segments, query, body)
        }
        return Triple(phone, file, grace)
    }

    /* The record a live share was made with, as the server serves it beside the share. */
    private fun liveRecord(shareId: String) = shareRecordOf(server.liveShares.single { it.second.getString("id") == shareId }.second.optJSONObject("record"))!!

    /*
     * Maya upgraded, and the member list still names the keys she had: what she shares from a family folder is recorded and
     * listed with those, so every member reads it as hers, and with her new ones once the list names them. Fails if it is
     * signed with keys the list doesn't know: her share would read as not from a member, and end with the next key change.
     */
    @Test
    fun aShareMadeBeforeTheListNamesMyNewKeysIsSignedWithTheOldOnes() {
        val (_, file, grace) = sharing()
        val before = family.member.keys.keyVersion
        family.mayaUpgraded()
        val phone = family.phone()
        accepted(phone)
        fun signedAt(shareId: String) = com.hushos.core.shareRecordParse(liveRecord(shareId).statement).granterKeyVersion
        val first = phone.vault.share(phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == file.id }, grace, "viewer")
        assertEquals(before, signedAt(first.share.id))
        assertEquals(listOf(com.hushos.core.shareRecordDigest(liveRecord(first.share.id))), listed(phone))
        assertTrue(phone.sync.runDue(family.summary).tookKeys)
        accepted(phone)
        assertEquals("still hers", 1, listed(phone).size)
        val second = phone.vault.share(phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == file.id }, grace, "editor")
        assertEquals(server.me.keys.keyVersion, signedAt(second.share.id))
        assertEquals(listOf(com.hushos.core.shareRecordDigest(liveRecord(second.share.id))), listed(phone))
    }

    /*
     * A new role for someone already shared with replaces their share's record on the family's list in the same edit:
     * the list then names the new record alone, and ending the share leaves it naming neither. Fails if the old record
     * stays listed (a key change would carry the old role, which nobody can end from here).
     */
    @Test
    fun aRoleChangeReplacesTheOldRecordOnTheListAndAnEndLeavesNeither() {
        val (phone, file, grace) = sharing()
        val first = phone.vault.share(file, grace, "editor")
        val editor = com.hushos.core.shareRecordDigest(liveRecord(first.share.id))
        assertEquals(listOf(editor), listed(phone))
        val second = phone.vault.share(file, grace, "viewer")
        val viewer = com.hushos.core.shareRecordDigest(liveRecord(second.share.id))
        assertTrue(editor != viewer)
        assertEquals("the new record alone", listOf(viewer), listed(phone))
        assertTrue(phone.vault.revokeShare(second.share, file))
        assertEquals("neither", emptyList<String>(), listed(phone))
    }

    /*
     * A manager ending a share whose served record is the one from before a role change: the end takes off every entry for
     * this item and person, so that older statement can't keep the current grant listed. Fails if an end only takes off
     * the digest the server's record names.
     */
    @Test
    fun aServedPreRoleChangeRecordCantKeepTheCurrentGrantListed() {
        val (phone, file, grace) = sharing()
        val first = phone.vault.share(file, grace, "editor")
        val older = liveRecord(first.share.id)
        val second = phone.vault.share(file, grace, "viewer")
        assertEquals(listOf(com.hushos.core.shareRecordDigest(liveRecord(second.share.id))), listed(phone))
        val ended = phone.vault.endOutside(OutsideShare(second.share.id, family.workspaceId, family.fileId, "", "Maya", "Grace", link = false,
            record = older, granteeId = server.grace.id))
        assertTrue("done", ended.listed)
        assertEquals(emptyList<String>(), listed(phone))
        assertTrue("nothing owed", FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication()).read(family.member.id, family.workspaceId).owed.isEmpty)
    }

    /*
     * An end whose list write didn't land, on a phone that can't keep what it owes: ended all the same, said as not off the
     * list yet, and the item gets its new keys. Fails if it is thrown: the screen would say the end failed, as offline.
     */
    @Test
    fun anEndThatCantBeOwedIsStillAnEnd() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        val kept = java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER).listFiles().orEmpty().single { it.name.endsWith(".shares") }
        kept.writeText("{")
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "PUT" && FAMILY_SHARES_KIND in segments) 503 to JSONObject().put("code", "unavailable") else served?.invoke(method, segments, query, body)
        }
        val ended = phone.vault.endOutside(OutsideShare(shared.share.id, family.workspaceId, family.fileId, "", "Maya", "Grace", link = false, granteeId = server.grace.id))
        assertFalse(ended.listed)
        assertEquals(Rekey.REKEYED, ended.rekey)
        assertEquals("{", kept.readText())
    }

    /*
     * An end whose entry another device took off already: done at once, with no list write and nothing owed. Fails if
     * an end the list already reflects is said as not done, owed, or written again.
     */
    @Test
    fun anEntryAlreadyRemovedElsewhereCompletesTheEndWithNothingOwed() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        // Another manager's device ended it and took its entry off (the server still lists the share here, served late).
        assertTrue(phone.vault.revokeShare(shared.share, file))
        assertEquals(emptyList<String>(), listed(phone))
        val written = family.documents.getValue(FAMILY_SHARES_KIND).first
        val ended = phone.vault.endOutside(OutsideShare(shared.share.id, family.workspaceId, family.fileId, "", "Maya", "Grace", link = false, granteeId = server.grace.id))
        assertTrue(ended.listed)
        assertEquals("no write", written, family.documents.getValue(FAMILY_SHARES_KIND).first)
        assertTrue(FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication()).read(family.member.id, family.workspaceId).owed.isEmpty)
    }

    /*
     * This account's present keys can't be read: the server is asked for no key change, which nobody could walk then. Fails if
     * one is begun and left running, which holds up every other in the folder.
     */
    @Test
    fun noKeyChangeIsBegunWithoutThisAccountsKeys() {
        val (phone, _, _) = sharing()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("auth", "identity")) 503 to JSONObject().put("message", "Try again.") else served?.invoke(method, segments, query, body)
        }
        assertTrue(runCatching { phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId) }.isFailure)
        assertFalse(server.running(family.fileId))
    }

    /*
     * An item's key change cut short after it started (the app stopped mid-walk) holds the family folder: every later one
     * is refused until it ends. The phone that started it, and a manager's, walk it to its end from what route 25 names
     * (its node and target), and the due items go on after it. Fails if a started item run is left running.
     */
    @Test
    fun anItemKeyChangeCutShortIsResumedAndLaterOnesGoOn() {
        val (phone, _, _) = sharing()
        val served = server.extraRoutes
        server.failRotationSend = true
        assertTrue(runCatching { phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId) }.isFailure)
        server.failRotationSend = false
        val target = server.rotationTarget(family.fileId) ?: throw AssertionError("no run started")
        assertTrue("started and left running", server.running(family.fileId))
        family.run = Triple("run-item", family.fileId, target)
        val second = server.file(family.rootId, "Packing.txt", "marker-two".toByteArray())
        val due = listOf(second)
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "drive/workspaces/${family.workspaceId}/rekeys")
                200 to JSONObject().put("nodes", JSONArray(due.map { JSONObject().put("nodeId", it) }))
            else served?.invoke(method, segments, query, body)
        }
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val before = server.node(second).keyEpoch
        val view = accepted(phone)
        assertEquals("route 25 names the run", family.fileId, view.areas.single().rotation?.nodeId)
        val out = phone.sync.rekeyDue(family.summary, view)
        assertFalse("walked to its end", server.running(family.fileId))
        assertEquals(target, server.node(family.fileId).keyEpoch)
        assertEquals(listOf(family.fileId to Rekey.REKEYED, second to Rekey.REKEYED), out)
        assertTrue("the due item after it", server.node(second).keyEpoch > before)
    }

    /*
     * A device that only walks moves its mark on too: a key change that carried a listed share keeps the mark the carry
     * read the folder's list at, once the server took the node. Fails if a walker's mark stays where it was (a replayed
     * older list would then pass its next walk).
     */
    @Test
    fun aWalkThatCarriesAShareKeepsTheMarkOfTheListItRead() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        assertEquals(1, listed(phone).size)
        val store = FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication())
        // As on a device that never wrote or checked the list: no list version seen.
        forgetMarks()
        server.rotationShares[family.fileId] = mutableListOf(JSONObject().put("id", shared.share.id).put("granteeUserId", server.grace.id.lowercase())
            .put("grantee", server.grace.served.toJson()).put("record", server.liveShares.single().second.getJSONObject("record")))
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId))
        val seen = store.read(family.member.id, family.workspaceId).mark?.seen.orEmpty()
        assertEquals("the list version the walk read", listOf(family.documents.getValue(FAMILY_SHARES_KIND).first.toULong()), seen.map { it.listVersion })
    }

    /* A live share as rotation work serves it: its grantee's served keys and the record it was made with. */
    private fun rotating(shareId: String): JSONObject = JSONObject().put("id", shareId).put("granteeUserId", server.grace.id.lowercase())
        .put("grantee", server.grace.served.toJson()).put("record", server.liveShares.single { it.second.getString("id") == shareId }.second.getJSONObject("record"))

    /*
     * A share to somebody on version 3 keys, carried by a key change: sealed again in the one form the server takes between
     * the two (5045 bytes), which names the version of their keys. Fails if the walk drops that version, which would end
     * the share, or seals the older form, which the server refuses.
     */
    @Test
    fun aWalkSealsAShareToSomebodyOnVersion3AgainInTheFormTheServerTakes() {
        val (phone, file) = sharing()
        val web = JSONObject(java.io.File("../../../crates/hushos-core/fixtures/web-identity-v3.json").readText())
        val lena = web.getJSONObject("identities").getJSONObject("third").put("identityVersion", 3)
        val lenaId = web.getString("userId").lowercase()
        val served = server.extraRoutes
        val sent = ArrayList<JSONObject>()
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.joinToString("/") == "drive/nodes/${family.fileId}/rotation/nodes") sent.add(body)
            if (method == "POST" && segments.takeLast(2) == listOf("contacts", "lookup") && body.getString("email") == "lena@example.org")
                200 to JSONObject().put("contact", JSONObject(lena.toString()).put("userId", lenaId).put("name", "Lena Lind").put("email", "lena@example.org"))
            else served?.invoke(method, segments, query, body)
        }
        val shared = phone.vault.share(file, (phone.vault.addContact("lena@example.org") as com.hushos.app.data.trust.Added.New).pin, "viewer")
        server.rotationShares[family.fileId] = mutableListOf(rotating(shared.share.id).put("granteeUserId", lenaId).put("grantee", lena))
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId))
        val rotated = sent.flatMap { b -> (0 until b.getJSONArray("nodes").length()).map { b.getJSONArray("nodes").getJSONObject(it) } }.single { it.getString("id") == family.fileId }
        val shares = rotated.getJSONObject("rotated").getJSONArray("shares")
        assertEquals(listOf(5045), (0 until shares.length()).map { com.hushos.core.base64urlDecode(shares.getJSONObject(it).getString("shareEnvelope")).size })
    }

    /*
     * A folder's list of shares that doesn't open (or verify): the walk carries none of its grants, and once the server
     * took the node, writes a fresh empty list this account signs over the version served, keeping its mark only after
     * that write. Fails if the walk stops on the list, carries a grant it couldn't check, or leaves the unreadable list
     * in place (every later walk would end every grant again).
     */
    @Test
    fun aWalkOverAnUnreadableListEndsItsGrantsAndPutsAFreshListInItsPlace() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        server.rotationShares[family.fileId] = mutableListOf(rotating(shared.share.id))
        // The list as some writer left it: an envelope nothing opens.
        family.documents[FAMILY_SHARES_KIND] = 7 to com.hushos.core.base64urlEncode(ByteArray(1100) { 7 })
        val store = FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication())
        forgetMarks()
        val sent = ArrayList<JSONObject>()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.joinToString("/") == "drive/nodes/${family.fileId}/rotation/nodes") sent.add(body)
            served?.invoke(method, segments, query, body)
        }
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId))
        val rotated = sent.flatMap { b -> (0 until b.getJSONArray("nodes").length()).map { b.getJSONArray("nodes").getJSONObject(it) } }.single { it.getString("id") == family.fileId }
        assertEquals("nothing carried", 0, rotated.getJSONObject("rotated").getJSONArray("shares").length())
        assertEquals("written over the version served", 8, family.documents.getValue(FAMILY_SHARES_KIND).first)
        assertEquals("a fresh, empty list", emptyList<String>(), listed(phone))
        assertTrue("its mark kept", store.read(family.member.id, family.workspaceId).mark?.seen.orEmpty().isNotEmpty())
        // The report says why its shares ended.
        assertTrue(LIST_UNREADABLE_WORDS in CarryTally(ended = 1, listUnreadable = true).lines())
    }

    /*
     * A roster call that replaces a folder's keys (Replace keys) carries its top folder's listed shares, and the list's
     * mark it hands back (StagedCall.carries) is this device's once the call lands. Fails if a landed rotation's list mark
     * is dropped (this device would then judge the next walk against a list it never marked).
     */
    @Test
    fun aLandedReplaceKeysKeepsItsListsMark() {
        val (phone, _, grace) = sharing()
        val root = phone.vault.item(family.workspaceId, family.rootId) ?: throw AssertionError("top folder not opened")
        val shared = phone.vault.share(root, grace, "viewer")
        assertEquals(1, listed(phone).size)
        family.rootShares = { JSONArray().put(rotating(shared.share.id)) }
        val store = FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication())
        forgetMarks()
        val sent = phone.sync.replaceKeys(family.summary, family.workspaceId)
        assertEquals(CallEnd.Landed, (sent as Rotated.Sent).end)
        assertTrue("the rotation's list mark kept", store.read(family.member.id, family.workspaceId).mark?.seen.orEmpty().isNotEmpty())
    }

    /*
     * A share listed while a walk runs is carried by the batches after it: each batch judges by the folder's list as it
     * is then. Fails if the walk judges every batch by the list it read first (the new share would end as not listed).
     */
    @Test
    fun aShareListedMidWalkIsCarriedByTheLaterBatch() {
        val (phone, _, grace) = sharing()
        // A folder below the top (the top's own keys change only with the member list) with two files.
        val sub = server.folder(family.rootId, "Trips")
        val firstFile = server.file(sub, "Tickets.txt", "marker-one".toByteArray())
        val second = server.file(sub, "Packing.txt", "marker-two".toByteArray())
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val listed = phone.vault.listChildren(sub, family.workspaceId)
        val file = listed.single { it.id == firstFile }
        val other = listed.single { it.id == second }
        val first = phone.vault.share(file, grace, "viewer")
        // Shared while the list write fails: standing, but not listed.
        var refuse = true
        val served = server.extraRoutes
        val sent = ArrayList<JSONObject>()
        server.extraRoutes = { method, segments, query, body ->
            val path = segments.joinToString("/")
            when {
                refuse && method == "PUT" && path == "drive/workspaces/${family.workspaceId}/documents/$FAMILY_SHARES_KIND" -> 503 to JSONObject().put("message", "Unavailable.")
                else -> {
                    if (method == "POST" && path == "drive/nodes/$sub/rotation/nodes") sent.add(body)
                    served?.invoke(method, segments, query, body)
                }
            }
        }
        val late = phone.vault.share(other, grace, "viewer")
        assertTrue(late.unlisted)
        refuse = false
        server.rotationShares[firstFile] = mutableListOf(rotating(first.share.id))
        server.rotationShares[second] = mutableListOf(rotating(late.share.id))
        server.rotationBatch = 1
        // Once the first file's batch (the walk's second) is on its way, the late share goes on the list: another device's
        // write, made outside the server's lock while that batch waits for its answer.
        var batches = 0
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path == "drive/nodes/$sub/rotation/nodes" && ++batches == 2)
                phone.vault.listMade(phone.vault.grantInFamily(family.workspaceId, liveRecord(late.share.id), second, server.grace.id) {}.second)
        }
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, sub))
        server.beforeAnswer = null
        val wires = sent.flatMap { b -> (0 until b.getJSONArray("nodes").length()).map { b.getJSONArray("nodes").getJSONObject(it) } }
        fun carried(id: String) = wires.last { it.getString("id") == id }.getJSONObject("rotated").getJSONArray("shares").length()
        assertEquals(1, carried(firstFile))
        assertEquals("the later batch carries the share listed meanwhile", 1, carried(second))
    }

    /* The server's caps on one item (1,000 shares, 1,000 links), in the person's words. Fails if either is said otherwise. */
    @Test
    fun anItemAtItsCapsSaysSo() {
        val (phone, file, grace) = sharing()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val path = segments.joinToString("/")
            when {
                method == "POST" && path == "drive/nodes/${family.fileId}/shares" -> 409 to JSONObject().put("code", "too-many-shares").put("message", "too many")
                method == "POST" && path == "drive/nodes/${family.fileId}/links" -> 409 to JSONObject().put("code", "too-many-links").put("message", "This family has 1,000 links that change files. Turn one off first.")
                else -> served?.invoke(method, segments, query, body)
            }
        }
        assertEquals(TOO_MANY_SHARES, runCatching { phone.vault.share(file, grace, "viewer") }.exceptionOrNull()?.message)
        assertEquals("This family has 1,000 links that change files. Turn one off first.", runCatching { phone.vault.createLink(file, null, null) }.exceptionOrNull()?.message)
    }

    private fun owed() = FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication()).read(family.member.id, family.workspaceId).owed
    private fun outside(shareId: String) =
        OutsideShare(shareId, family.workspaceId, family.fileId, "", "Maya", "Grace", link = false, granteeId = server.grace.id)

    /* Every request this phone sent is over by now: what is owed for one is as old as that. */
    private fun requestsOver() {
        FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication()).pend(family.member.id, family.workspaceId) { owed ->
            owed.copy(looks = owed.looks.map { look -> look.copy(sent = look.sent?.minus(300)) })
        }
    }

    /*
     * An app stopped while a new role or an end is under way: what it kept by then is all there is. Once the request must be over,
     * the family's check takes off what it replaced or ended; not sooner, for a request may still land. Fails if the look isn't on
     * the disk before the request goes, or is paid while it may be under way.
     */
    @Test
    fun anAppStoppedWhileItsRequestIsOutStillOwesTheLook() {
        val (phone, file, grace) = sharing()
        val store = FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication())
        for (ends in listOf(false, true)) {
            val first = phone.vault.share(file, grace, "viewer")
            val before = listed(phone)
            var kept: FamilyOwed? = null
            server.dropReply = { method, path ->
                val out = method == if (ends) "DELETE" else "POST"
                (out && path.contains("/shares") && kept == null).also { if (it) kept = owed() }
            }
            assertTrue(runCatching { if (ends) phone.vault.revokeShare(first.share, file) else phone.vault.share(file, grace, "editor") }.isFailure)
            server.dropReply = null
            assertEquals(listOf(Grant.of(family.fileId, server.grace.id)), kept!!.looks.map { it.grant })
            store.pend(family.member.id, family.workspaceId) { kept!! }
            phone.vault.settleOwedRemovals()
            assertEquals(before, listed(phone))
            assertEquals(kept, owed())
            requestsOver()
            assertTrue(phone.vault.settleOwedRemovals())
            assertEquals(emptyList<String>(), listed(phone))
            assertTrue(owed().isEmpty)
        }
    }

    /* The next end lands on the server and its answer never arrives. */
    private fun loseNextEnd() {
        var lost = false
        server.dropReply = { method, path -> (method == "DELETE" && path.startsWith("drive/shares/") && !lost).also { if (it) lost = true } }
    }

    /*
     * An end that landed and whose answer was lost, pressed again: the server says it is ended already, which is done. Its
     * entry is off the family's list and, from the managers' list, the item has new keys. From the share sheet and from the
     * managers' list alike. Fails if the second answer is an error (the entry would stay, for a server to present again).
     */
    @Test
    fun anEndWhoseAnswerWasLostIsDoneWhenPressedAgain() {
        val (phone, file, grace) = sharing()
        val first = phone.vault.share(file, grace, "viewer")
        loseNextEnd()
        assertTrue(runCatching { phone.vault.revokeShare(first.share, file) }.exceptionOrNull() is com.hushos.app.data.drive.Unreachable)
        assertEquals("landed", 0, server.liveShares.size)
        assertEquals(1, listed(phone).size)
        assertTrue(phone.vault.revokeShare(first.share, file))
        assertEquals(emptyList<String>(), listed(phone))
        // The first press's look is the next family check's to pay.
        assertEquals(emptyList<Any>(), owed().ends)
        requestsOver()
        assertTrue(phone.vault.settleOwedRemovals())
        assertTrue(owed().isEmpty)

        val second = phone.vault.share(file, grace, "viewer")
        loseNextEnd()
        assertTrue(runCatching { phone.vault.endOutside(outside(second.share.id)) }.exceptionOrNull() is com.hushos.app.data.drive.Unreachable)
        assertEquals(Ended(Rekey.REKEYED, listed = true), phone.vault.endOutside(outside(second.share.id)))
        assertEquals(emptyList<String>(), listed(phone))
        assertEquals(emptyList<Any>(), owed().ends)
    }

    /*
     * The same loss, and nobody presses End again (its row is gone at the next look): the removal was owed, so the next
     * family check takes the entry off. A server error owes it as silence does, and sharing with them again drops it. Fails
     * if an end with no definite answer owes nothing.
     */
    @Test
    fun anEndWhoseAnswerWasLostIsTakenOffAtTheNextFamilyCheck() {
        val (phone, file, grace) = sharing()
        val first = phone.vault.share(file, grace, "viewer")
        loseNextEnd()
        assertTrue(runCatching { phone.vault.revokeShare(first.share, file) }.isFailure)
        assertEquals(listOf(Grant.of(family.fileId, server.grace.id)), owed().looks.map { it.grant })
        requestsOver()
        assertTrue(phone.vault.settleOwedRemovals())
        assertEquals(emptyList<String>(), listed(phone))
        assertTrue(owed().isEmpty)

        val second = phone.vault.share(file, grace, "viewer")
        answerEnds(503, "unavailable") { assertTrue(runCatching { phone.vault.endOutside(outside(second.share.id)) }.isFailure) }
        assertEquals(listOf(Grant.of(family.fileId, server.grace.id)), owed().looks.map { it.grant })
        phone.vault.share(file, grace, "viewer")
        assertEquals("shared again", emptyList<Any>(), owed().ends)
        requestsOver()
        assertTrue(phone.vault.settleOwedRemovals())
        assertTrue(owed().isEmpty)
        assertEquals(1, listed(phone).size)
    }

    /*
     * An end pressed while another member shares the file with Grace again: the end takes off what the list held before it was
     * sent, and the newer share, live, stays listed. Fails if the end goes by item and recipient alone.
     */
    @Test
    fun aShareMadeWhileAnEndIsSentStaysListed() {
        val (phone, file, grace) = sharing()
        val first = phone.vault.share(file, grace, "viewer")
        var newer: String? = null
        server.beforeAnswer = { method, path ->
            if (method == "DELETE" && path.startsWith("drive/shares/") && newer == null) {
                newer = ""
                newer = phone.vault.share(file, grace, "editor").share.id
            }
        }
        // The server answers the older end as landed; the newer share stands under a row of its own.
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, sent ->
            if (method == "DELETE" && segments.take(2) == listOf("drive", "shares")) 200 to JSONObject() else served?.invoke(method, segments, query, sent)
        }
        assertTrue(phone.vault.revokeShare(first.share, file))
        server.beforeAnswer = null
        assertEquals(listOf(com.hushos.core.shareRecordDigest(liveRecord(newer!!))), listed(phone))
        assertTrue(owed().isEmpty)
    }

    /*
     * A share whose answer never came may stand in place of the one listed: a look is owed, and the family's next check takes the
     * older record off. So does one that ran out of time, met a busy server, or a page of something in between; HushOS's own no
     * owes nothing. Fails if nothing is owed, and the ended record stays listed.
     */
    @Test
    fun aShareWithNoAnswerOwesALook() {
        val (phone, file, grace) = sharing()
        phone.vault.share(file, grace, "viewer")
        assertEquals(1, listed(phone).size)
        var lost = false
        server.dropReply = { method, path -> (method == "POST" && path.endsWith("/shares") && !lost).also { if (it) lost = true } }
        assertTrue(runCatching { phone.vault.share(file, grace, "editor") }.isFailure)
        assertTrue("sent", lost)
        assertEquals(listOf(Grant.of(family.fileId, server.grace.id)), owed().looks.map { it.grant })
        requestsOver()
        assertTrue(phone.vault.settleOwedRemovals())
        assertEquals(emptyList<String>(), listed(phone))
        val said = JSONObject().put("code", "limited").put("message", "No.")
        for ((answer, looks) in listOf((408 to said) to 1, (429 to said) to 1, (403 to JSONObject()) to 1, (400 to JSONObject().put("message", "Bad request")) to 1, (403 to said) to 0)) {
            server.beforeShare = { answer }
            assertTrue(runCatching { phone.vault.share(file, grace, "viewer") }.isFailure)
            assertEquals("$answer", looks, owed().looks.size)
            requestsOver()
            assertTrue(phone.vault.settleOwedRemovals())
        }
    }

    /*
     * What a share replaces goes by the list as this phone had seen it when the share was sent, and is owed as soon as it is made,
     * its list not asked yet; so is its look. A link replaces nothing. Fails if a list seen while the share was on its way counts,
     * or if an app closed before the list's turn leaves nothing to go by.
     */
    @Test
    fun whatAShareReplacesIsOwedAsItIsMade() {
        val (phone, file, grace) = sharing()
        val record = liveRecord(phone.vault.share(file, grace, "viewer").share.id)
        val digest = com.hushos.core.shareRecordDigest(record)
        val sent = mark()!!
        fun made(grantee: String) = phone.vault.grantInFamily(family.workspaceId, record, file.id, grantee) {
            val at = mark()!!
            phone.vault.familyShares.keepMark(family.member.id, family.workspaceId, at.copy(seen = at.seen.map { it.copy(listVersion = it.listVersion + 1uL, digest = "since") }))
        }
        made(server.grace.id)
        val grant = Grant.of(file.id, server.grace.id)
        assertTrue(mark()!!.seen.last().listVersion > sent.seen.last().listVersion)
        assertEquals(listOf(endFor(grant, addedAt = sent.seen.last().listVersion, except = digest)), owed().ends)
        assertEquals(listOf(grant to digest), owed().looks.map { it.grant to it.except })
        made("link:l")
        assertEquals(1, owed().ends.size)
    }

    /*
     * An end that comes to be owed once a list written out of turn was read is not the repair's: it stays owed as it is, for a
     * later list. Fails if the repair goes by all that is owed when it is written.
     */
    @Test
    fun anEndOwedSinceTheListWasReadIsNotTheRepairs() {
        val (phone, file, grace) = sharing()
        val (shareId, entry) = atARival(phone, file, grace)
        serveLive { listOf(liveRow(shareId, file.id, liveRecord(shareId))) }
        val doc = phone.vault.familySharesDoc(family.workspaceId) { phone.sync.servedRosters(family.groupId) }
        val (envelope, version) = doc.read()!!
        val end = endFor(Grant.of(file.id, server.grace.id))
        phone.vault.familyShares.owe(family.member.id, family.workspaceId, FamilyOwed(listOf(end)))
        assertEquals(emptyList<LeftOff>(), doc.repair(doc.open(version, envelope), version, owed = emptyList()))
        assertEquals(listOf(entry.digest), listed(phone))
        assertEquals(listOf(end), owed().ends)
    }

    /*
     * A repair is sent only once what it takes off is kept by its record: with no room for that none is, until there is. Fails if
     * the list is written all the same.
     */
    @Test
    fun aRepairWaitsUntilWhatItTakesOffIsKept() {
        val (phone, file, grace) = sharing()
        val (shareId, _) = atARival(phone, file, grace)
        serveLive { listOf(liveRow(shareId, file.id, liveRecord(shareId))) }
        val end = endFor(Grant.of(file.id, server.grace.id))
        phone.vault.familyShares.owe(family.member.id, family.workspaceId, FamilyOwed(listOf(end)))
        val doc = phone.vault.familySharesDoc(family.workspaceId) { phone.sync.servedRosters(family.groupId) }
        val (envelope, version) = doc.read()!!
        val served = family.documents.getValue(FAMILY_SHARES_KIND)
        val kept = java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER).listFiles().orEmpty()
            .single { it.name.endsWith("${family.workspaceId.lowercase()}.shares") }
        val inTheWay = java.io.File(kept.path + ".next")
        assertTrue(inTheWay.mkdir())
        assertEquals(null, doc.repair(doc.open(version, envelope), version, owed = listOf(end)))
        assertEquals(served, family.documents.getValue(FAMILY_SHARES_KIND))
        assertTrue(inTheWay.delete())
        assertEquals(emptyList<LeftOff>(), doc.repair(doc.open(version, envelope), version, owed = listOf(end)))
        assertEquals(emptyList<String>(), listed(phone))
    }

    /*
     * Anything less than a whole answer to which shares are live is none: the entry stays, and the end isn't said done. Fails if
     * a row that names nobody, a record that is empty or a missing list is read as nobody having it.
     */
    @Test
    fun aLookGoesByAWholeAnswerOnly() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        val before = listed(phone)
        val row = server.liveShares.single().second
        fun with(change: JSONObject.() -> Unit) = JSONObject().put("shares", JSONArray(listOf(JSONObject(row.toString()).apply(change))))
        val answers = listOf(503 to JSONObject().put("message", "unavailable"), 200 to JSONObject(), 200 to with { remove("grantee") },
            200 to with { getJSONObject("grantee").put("id", "") }, 200 to with { getJSONObject("grantee").put("id", JSONObject.NULL); put("record", JSONObject.NULL) },
            200 to with { getJSONObject("record").put("statement", JSONObject.NULL) }, 200 to with { put("record", JSONObject()) })
        val served = server.extraRoutes
        for (answer in answers + listOf(200 to with { put("record", JSONObject.NULL) })) {
            server.extraRoutes = { method, segments, query, sent ->
                if (method == "GET" && segments.joinToString("/") == "drive/nodes/${file.id}/shares") answer else served?.invoke(method, segments, query, sent)
            }
            phone.vault.unlistFamilyShare(family.workspaceId, FamilyOwed(looks = listOf(FamilyLook(Grant.of(file.id, server.grace.id))))).let { done ->
                assertEquals(answer.toString(), answer !in answers, done)
            }
            assertEquals(answer.toString(), before, listed(phone))
        }
        server.extraRoutes = served
        assertTrue(phone.vault.revokeShare(shared.share, file))
        assertEquals(emptyList<String>(), listed(phone))
    }

    private fun answerEnds(status: Int, code: String?, message: String? = code, body: () -> Unit) {
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, sent ->
            if (method == "DELETE" && segments.take(2) == listOf("drive", "shares")) status to JSONObject().put("code", code).put("message", message)
            else served?.invoke(method, segments, query, sent)
        }
        try { body() } finally { server.extraRoutes = served }
    }

    /*
     * A definite refusal (no such share or no access, an older server; not allowed; too many requests) ends nothing: the list keeps the entry
     * and nothing is owed. Fails if any 404 is taken for an end, or a refusal is owed as a lost answer is.
     */
    @Test
    fun aRefusedEndLeavesTheListAndOwesNothing() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        val before = listed(phone)
        for ((status, code) in listOf(404 to "not-found", 403 to "forbidden", 429 to "limited")) answerEnds(status, code) {
            assertTrue("$code from the sheet", runCatching { phone.vault.revokeShare(shared.share, file) }.isFailure)
            assertTrue("$code from the managers' list", runCatching { phone.vault.endOutside(outside(shared.share.id)) }.isFailure)
            assertEquals(code, before, listed(phone))
            assertTrue(code, owed().isEmpty)
        }
        phone.vault.settleOwedRemovals()
        assertEquals(before, listed(phone))
    }

    /* A timeout, and a page of something in between, say nothing of the end: what it takes off is owed. Fails if either is taken for a refusal. */
    @Test
    fun anEndWithNoWordOfTheServersIsOwed() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        for ((status, code, message) in listOf(Triple(408, "limited", "No."), Triple(403, null, null), Triple(404, null, null), Triple(400, null, "Bad request"))) {
            answerEnds(status, code, message) { assertTrue("$status", runCatching { phone.vault.revokeShare(shared.share, file) }.isFailure) }
            assertTrue("$status", owed().ends.isNotEmpty())
            assertTrue("$status", phone.vault.settleOwedRemovals())
        }
    }

    /*
     * A family that ended is owed nothing more, by what answers late neither, and what refuses an older list of its folders
     * stays. One accepted here again is owed as any other. Fails if what was owed outlives the family, for a later list to
     * lose live shares by, or if nothing can be owed after a return.
     */
    @Test
    fun aFamilyThatEndedIsOwedNothing() {
        val (phone, file, grace) = sharing()
        phone.vault.share(file, grace, "viewer")
        val (store, user, ws) = Triple(phone.vault.familyShares, family.member.id, family.workspaceId)
        val grant = Grant.of(file.id, server.grace.id)
        val more = FamilySharesStore.Kept(mark(), FamilyOwed(listOf(endFor(grant)), listOf(FamilyLook(grant))), setOf("run"), listOf(file.id))
        fun owe() { store.pend(user, ws) { more.owed }; store.started(user, ws, "run"); store.tell(user, ws, listOf(file.id)) }
        owe()
        assertEquals(more, store.read(user, ws))
        family.notMember = true
        // What can't be let go of yet is the next check's, which finds the family's record still here.
        val inTheWay = java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, "${FamilyRecords.FOLDER}/${user.lowercase()}_${ws.lowercase()}.shares.next")
        assertTrue(inTheWay.mkdir())
        assertFalse(phone.sync.sync(family.summary) == FamilyState.Wiped)
        assertTrue(inTheWay.delete())
        // Nor is one that can't be read now taken for one that owes nothing.
        val (kept, aside) = listOf("shares", "aside").map { java.io.File(inTheWay.parentFile, "${user.lowercase()}_${ws.lowercase()}.$it") }
        assertTrue(kept.renameTo(aside) && kept.mkdir())
        assertFalse(phone.sync.sync(family.summary) == FamilyState.Wiped)
        assertTrue(kept.delete() && aside.renameTo(kept))
        assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
        val left = FamilySharesStore.Kept(more.mark!!)
        assertEquals(left, store.read(user, ws))
        owe()
        assertEquals(left, store.read(user, ws))
        family.notMember = false
        accepted(phone)
        owe()
        assertEquals(more.owed, owed())
    }

    /* An end that never went out ended nothing. Fails if what stopped it here is taken for no answer of the server's. */
    @Test
    fun anEndThatNeverWentOutOwesNothing() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        phone.vault.beforeWriteGate = { throw com.hushos.app.data.drive.Unreachable() }
        assertTrue(runCatching { phone.vault.revokeShare(shared.share, file) }.isFailure)
        assertTrue(runCatching { phone.vault.endOutside(outside(shared.share.id)) }.isFailure)
        phone.vault.beforeWriteGate = null
        assertTrue(owed().isEmpty)
        assertEquals(1, listed(phone).size)
    }

    /*
     * An old share ended after it was made again (409 `conflict`): a refusal in the server's words, from the share sheet and
     * from the managers' list, that leaves the newer share listed and owes nothing. Fails if it is taken for an end (the
     * newer share would lose its entry, and its access at the next key change) or said as something else.
     */
    @Test
    fun endingAShareMadeAgainSinceChangesNothingAndSaysSo() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        val before = listed(phone)
        val words = "It was shared with them again since. Check who can open it."
        answerEnds(409, "conflict", words) {
            val sheet = runCatching { phone.vault.revokeShare(shared.share, file) }.exceptionOrNull()!!
            assertEquals(words, com.hushos.app.data.platform.Problems.of(sheet).body)
            val managers = runCatching { phone.vault.endOutside(outside(shared.share.id)) }.exceptionOrNull()!!
            assertEquals(words, FamilyWords.error(managers))
        }
        assertEquals(before, listed(phone))
        assertTrue(owed().isEmpty)
        phone.vault.settleOwedRemovals()
        assertEquals(before, listed(phone))
    }

    /*
     * In My files the person leaves the sharing ledger before the end is sent. Refused outright (made again since, not
     * allowed), they are put back, or the next key change would leave the standing share out; ended already, or with no
     * answer, they stay out. A link's entry likewise. Fails if a refusal leaves the ledger without them, or a lost answer
     * puts them back (the key change would seal the new key to them).
     */
    @Test
    fun aRefusedEndInMyFilesPutsThePersonBackInTheLedger() {
        val (phone, _, grace) = sharing()
        val id = server.file(server.root, "Budget.txt", "marker-mine".toByteArray())
        val file = phone.vault.listChildren(server.root).single { it.id == id }
        val shared = phone.vault.share(file, grace, "viewer")
        fun held() = phone.vault.loadSettings().ledger.hasShare(id, grace.userId)
        assertTrue(held())
        for ((status, code) in listOf(409 to "conflict", 403 to "forbidden")) answerEnds(status, code) {
            assertTrue(code, runCatching { phone.vault.revokeShare(shared.share, file) }.isFailure)
            assertTrue("$code: still in the ledger", held())
        }
        answerEnds(503, "unavailable") { assertTrue(runCatching { phone.vault.revokeShare(shared.share, file) }.isFailure) }
        assertFalse("no answer: out", held())
        answerEnds(409, "conflict") { assertTrue(runCatching { phone.vault.revokeShare(shared.share, file) }.isFailure) }
        assertFalse("not in it before: not added", held())
        answerEnds(404, "ended") { assertTrue("ended already is done", phone.vault.revokeShare(shared.share, file)) }
        assertFalse(held())

        val linkId = java.util.UUID.randomUUID().toString()
        server.editSettings { it.addLink(linkId, id) }
        val view = com.hushos.app.data.drive.LinkView(linkId, 1uL, null, false, null, 0, null, "2026-12-01T10:00:00.000Z")
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, sent ->
            if (method == "DELETE" && segments.take(2) == listOf("drive", "links")) 403 to JSONObject().put("code", "forbidden").put("message", "forbidden")
            else served?.invoke(method, segments, query, sent)
        }
        assertTrue(runCatching { phone.vault.revokeLink(view, file) }.isFailure)
        assertTrue("the link's entry is back", phone.vault.loadSettings().ledger.hasLink(linkId, id))
    }

    /*
     * An end whose failure arrives after this phone signed out: nothing is owed, neither in the wiped store nor in the same
     * account's next session, and neither once the session's vault was closed. Fails if the late answer writes the removal
     * back (the next family check would take a share made again since off the list).
     */
    @Test
    fun aLateFailureOfAnEndWritesNothingAfterSignOut() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        var signedOut = false
        val noBackup = org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, sent ->
            if (method == "DELETE" && segments.take(2) == listOf("drive", "shares")) {
                if (!signedOut) { signedOut = true; FamilyRecords.deleteAll(noBackup) }
                503 to JSONObject().put("code", "unavailable").put("message", "unavailable")
            } else served?.invoke(method, segments, query, sent)
        }
        assertTrue(runCatching { phone.vault.revokeShare(shared.share, file) }.isFailure)
        assertTrue("nothing after the wipe", owed().isEmpty)
        // Signed in again as the same account, whose own session does write; the old one's late answers still don't.
        val again = FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication())
        val next = FamilyOwed(listOf(endFor(Grant("a", "b"))))
        again.pend(family.member.id, family.workspaceId) { next }
        assertTrue(runCatching { phone.vault.revokeShare(shared.share, file) }.isFailure)
        phone.vault.familyShares.pend(family.member.id, family.workspaceId) { FamilyOwed() }
        assertEquals("the next session's own, untouched", next, owed())
    }

    /* This phone as one that never read the folder's list: its files gone, the number's too (the mark itself only ever moves forward). */
    private fun forgetMarks() {
        java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER).listFiles().orEmpty()
            .filter { it.name.endsWith(".shares") || it.name.endsWith(".shares-number") }.forEach { it.delete() }
    }

    private fun mark() = FamilySharesStore.of(org.robolectric.RuntimeEnvironment.getApplication()).read(family.member.id, family.workspaceId).mark

    /* The folder's list as served now, opened: its text, and the core's view of it. */
    private fun listText(phone: FamilyFixture.Phone): String = family.documents.getValue(FAMILY_SHARES_KIND).let { (version, envelope) ->
        phone.vault.areaLedger.openDocument(family.workspaceId, FAMILY_SHARES_KIND, version.toULong(), com.hushos.core.base64urlDecode(envelope))
    }

    /* Another member's edit of the folder's list, which moves nothing this phone keeps: `add` on it, as the server then holds it. */
    private fun listedElsewhere(phone: FamilyFixture.Phone, add: com.hushos.core.FamilyListEntry) {
        val rosters = phone.sync.servedRosters(family.groupId)
        val current = listText(phone)
        val entries = phone.vault.areaLedger.familySharesCheck(family.workspaceId, current, null, rosters, null).list!!.entries
        val signed = phone.vault.areaLedger.familySharesSign(family.workspaceId, current, null, rosters, entries + add, phone.vault.identityKeys(), null)
        val version = family.documents.getValue(FAMILY_SHARES_KIND).first + 1
        val sealed = phone.vault.areaLedger.sealDocument(family.workspaceId, FAMILY_SHARES_KIND, version.toULong(), signed.document)
        family.documents[FAMILY_SHARES_KIND] = version to com.hushos.core.base64urlEncode(sealed.envelope)
    }

    private fun entryOf(shareId: String, nodeId: String) =
        com.hushos.core.FamilyListEntry(com.hushos.core.shareRecordDigest(liveRecord(shareId)), nodeId, server.grace.id.lowercase())

    /* A folder below the top with two files in it, walked one node at a time: the folder, then each file. */
    private fun twoFiles(phone: FamilyFixture.Phone): Triple<String, com.hushos.app.data.vault.Opened, com.hushos.app.data.vault.Opened> {
        val sub = server.folder(family.rootId, "Trips")
        val first = server.file(sub, "Tickets.txt", "marker-one".toByteArray())
        val second = server.file(sub, "Packing.txt", "marker-two".toByteArray())
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val rows = phone.vault.listChildren(sub, family.workspaceId).associateBy { it.id }
        server.rotationBatch = 1
        return Triple(sub, rows.getValue(first), rows.getValue(second))
    }

    /* Each node a walk sent, with how many shares it carried. */
    private fun carriedByNode(): () -> Map<String, Int> {
        val sent = LinkedHashMap<String, Int>()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.size == 5 && segments.takeLast(2) == listOf("rotation", "nodes")) {
                val nodes = body.getJSONArray("nodes")
                for (i in 0 until nodes.length()) nodes.getJSONObject(i).let { sent[it.getString("id")] = it.optJSONObject("rotated")?.getJSONArray("shares")?.length() ?: 0 }
            }
            served?.invoke(method, segments, query, body)
        }
        return { sent }
    }

    /* `record` as `maker`, a member of the family, signs it themselves. */
    private fun signedBy(maker: FakeDrive.Person, record: com.hushos.core.SignedShareRecord): com.hushos.core.SignedShareRecord {
        val mine = com.hushos.core.shareRecordParse(record.statement)
        val text = String(com.hushos.core.base64urlDecode(record.statement)).replace("\"${mine.granterUserId}\",${mine.granterKeyVersion},", "\"${maker.id.lowercase()}\",${maker.keys.keyVersion},")
        return com.hushos.core.SignedShareRecord(com.hushos.core.base64urlEncode(text.toByteArray()),
            com.hushos.core.base64urlEncode(com.hushos.core.hybridSign(maker.keys.signingSeed, maker.keys.mlDsaSeed, text.toByteArray())), maker.keys.mlDsaPublicKey!!)
    }

    private fun recordJson(record: com.hushos.core.SignedShareRecord) = JSONObject().put("statement", record.statement).put("signature", record.signature)
        .put("granterMlDsaPublicKey", record.granterMlDsaPublicKey)

    /*
     * Someone who left (Leo), whose ended share a server puts back by serving a list this phone never saw the way to: the
     * list this phone's mark holds (version 1) doesn't have it, the one served (version 3) does. Every batch judges by the
     * mark as the walk began, so the share ends however often the walk has read that list. Fails if a batch judges by the
     * mark the one before it moved: the list is then one this phone has seen, and Leo's share gets the new key.
     */
    @Test
    fun aShareOfSomeoneWhoLeftStaysEndedWhenTheWalkReadsTheSameListAgain() {
        val (phone, _, grace) = sharing()
        val leo = server.another("leo@example.org", "Leo Lindqvist")
        family.samLetsIn(leo)
        accepted(phone)
        val (_, first, second) = twoFiles(phone)
        val mine = phone.vault.share(first, grace, "viewer")
        val seen = phone.vault.areaLedger.familySharesCheck(family.workspaceId, listText(phone), null, phone.sync.servedRosters(family.groupId), null).mark.seen.single()
        val leos = signedBy(leo, phone.vault.areaLedger.familyShareRecord(family.workspaceId, second.id, com.hushos.core.ShareGrantee.User(server.grace.id.lowercase(),
            com.hushos.core.base64urlDecode(server.grace.keys.encryptionPublicKey), com.hushos.core.base64urlDecode(server.grace.keys.kemPublicKey!!)), com.hushos.core.ShareRole.VIEWER, phone.vault.identityKeys()))
        listedElsewhere(phone, com.hushos.core.FamilyListEntry(com.hushos.core.shareRecordDigest(leos), second.id, server.grace.id.lowercase()))
        listedElsewhere(phone, com.hushos.core.FamilyListEntry("A".repeat(43), family.fileId, server.grace.id.lowercase()))
        family.replaceKeys(resealDocuments = true, leaving = leo)
        accepted(phone)
        // What this phone saw of the list: version 1 alone, at the member list that marks Leo as left.
        forgetMarks()
        phone.vault.familyShares.keepSeen(family.member.id, family.workspaceId, seen.copy(rosterVersion = family.chain.size.toULong()))
        server.rotationShares[first.id] = mutableListOf(rotating(mine.share.id))
        server.rotationShares[second.id] = mutableListOf(rotating(mine.share.id).put("id", java.util.UUID.randomUUID().toString()).put("record", recordJson(leos)))
        val sent = carriedByNode()
        val run = family.run!!
        phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, run.first, run.second, run.third.toULong()))
        assertTrue("the first file's batch came first, and moved the mark", sent().keys.toList().let { it.indexOf(first.id) < it.indexOf(second.id) })
        assertEquals("Maya's carried, Leo's ended", listOf(1, 0), listOf(first.id, second.id).map(sent()::getValue))
        assertEquals("the mark did move", 3uL, mark()!!.seen.last().listVersion)
    }

    /*
     * Leo's link whose secret no longer opens ends with the file's old key, and his share beside it stands: the report says
     * one of his is left to check, never two. Fails if a link the walk couldn't seal again is still counted among those kept.
     */
    @Test
    fun theReportCountsOnlyWhatStandsOfThoseWhoLeft() {
        val (phone, _, grace) = sharing()
        val leo = server.another("leo@example.org", "Leo Lindqvist")
        family.samLetsIn(leo)
        accepted(phone)
        val (_, first, second) = twoFiles(phone)
        val mine = phone.vault.share(first, grace, "viewer")
        val to = com.hushos.core.ShareGrantee.User(server.grace.id.lowercase(), com.hushos.core.base64urlDecode(server.grace.keys.encryptionPublicKey),
            com.hushos.core.base64urlDecode(server.grace.keys.kemPublicKey!!))
        val linkId = java.util.UUID.randomUUID().toString()
        fun byLeo(grantee: com.hushos.core.ShareGrantee) =
            signedBy(leo, phone.vault.areaLedger.familyShareRecord(family.workspaceId, second.id, grantee, com.hushos.core.ShareRole.VIEWER, phone.vault.identityKeys()))
        val share = byLeo(to)
        val link = byLeo(com.hushos.core.ShareGrantee.Link(linkId))
        listedElsewhere(phone, com.hushos.core.FamilyListEntry(com.hushos.core.shareRecordDigest(share), second.id, server.grace.id.lowercase()))
        listedElsewhere(phone, com.hushos.core.FamilyListEntry(com.hushos.core.shareRecordDigest(link), second.id, com.hushos.core.linkGrantee(linkId)))
        family.replaceKeys(resealDocuments = true, leaving = leo)
        accepted(phone)
        forgetMarks()
        server.rotationShares[first.id] = mutableListOf(rotating(mine.share.id))
        server.rotationShares[second.id] = mutableListOf(rotating(mine.share.id).put("id", java.util.UUID.randomUUID().toString()).put("record", recordJson(share)))
        server.rotationLinks[second.id] = mutableListOf(JSONObject().put("id", linkId).put("hasPassword", false).put("secretEnvelope", com.hushos.core.base64urlEncode(ByteArray(72) { 5 }))
            .put("record", recordJson(link)))
        var report = CarryTally()
        val run = family.run!!
        phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, run.first, run.second, run.third.toULong()), carried = { report = it })
        assertEquals(CarryTally(carried = 2, ended = 1, fromRemoved = 1), report)
    }

    /*
     * A list older than one this walk has read already, served to a later batch: the walk stops there and ends nothing,
     * though the mark it judges by (the walk's start) would take either. Fails if later batches aren't checked against the
     * newest list this phone saw: a replayed list, without the second share, would end it.
     */
    @Test
    fun anOlderListServedMidWalkStopsTheWalkAndEndsNothing() {
        val (phone, _, grace) = sharing()
        val (sub, first, second) = twoFiles(phone)
        val one = phone.vault.share(first, grace, "viewer")
        val older = family.documents.getValue(FAMILY_SHARES_KIND)
        val two = phone.vault.share(second, grace, "viewer")
        forgetMarks()
        server.rotationShares[first.id] = mutableListOf(rotating(one.share.id))
        server.rotationShares[second.id] = mutableListOf(rotating(two.share.id))
        val sent = carriedByNode()
        // The second file's page of work: from here the server serves the list from before its share.
        server.beforeAnswer = { method, path -> if (method == "GET" && path == "drive/nodes/$sub/rotation/work" && first.id in sent()) family.documents[FAMILY_SHARES_KIND] = older }
        val stopped = runCatching { phone.vault.rekeyFamilyItem(family.workspaceId, sub) }.exceptionOrNull()
        server.beforeAnswer = null
        assertTrue("$stopped", stopped is WalkStopped)
        assertEquals("the second file never sent", mapOf(sub to 0, first.id to 1), sent())
        assertEquals("the mark stays at the newer list", 2uL, mark()!!.seen.single().listVersion)
    }

    /*
     * A walk that put an empty list in an unreadable one's place goes on keeping the mark of every list it reads after:
     * another member's share, listed next, is carried by the next batch and its list is this phone's mark. Fails if the
     * replacement, written once, also stops the marks (an older list could then be served to the next batch).
     */
    @Test
    fun aWalkKeepsItsMarksAfterItReplacedAnUnreadableList() {
        val (phone, _, grace) = sharing()
        val (sub, first, second) = twoFiles(phone)
        val one = phone.vault.share(first, grace, "viewer")
        val two = phone.vault.share(second, grace, "viewer")
        server.rotationShares[first.id] = mutableListOf(rotating(one.share.id))
        server.rotationShares[second.id] = mutableListOf(rotating(two.share.id))
        family.documents[FAMILY_SHARES_KIND] = 7 to com.hushos.core.base64urlEncode(ByteArray(1100) { 7 })
        val sent = carriedByNode()
        var replaced = 0uL
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path == "drive/nodes/$sub/rotation/work" && first.id in sent() && replaced == 0uL) {
                replaced = mark()!!.seen.last().listVersion
                listedElsewhere(phone, entryOf(two.share.id, second.id))
            }
        }
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, sub))
        server.beforeAnswer = null
        assertEquals("ended by the unreadable list, carried by the next", listOf(0, 1), listOf(first.id, second.id).map(sent()::getValue))
        assertTrue("written over the version served", replaced > 7uL)
        assertEquals("the list read after it", replaced + 1uL, mark()!!.seen.last().listVersion)
    }

    /*
     * A list that stops reading midway through a walk is replaced by one that follows the newest list this phone saw, the
     * walk's own first batch included: a phone whose mark is at that list takes the replacement. Fails if it follows the
     * mark from the walk's start, which every other phone of the family would then refuse as not following theirs.
     */
    @Test
    fun aReplacementFollowsTheNewestListSeenInTheWalk() {
        val (phone, _, grace) = sharing()
        val (sub, first, second) = twoFiles(phone)
        val one = phone.vault.share(first, grace, "viewer")
        server.rotationShares[first.id] = mutableListOf(rotating(one.share.id))
        server.rotationShares[second.id] = mutableListOf(rotating(one.share.id).put("id", java.util.UUID.randomUUID().toString()))
        forgetMarks()
        val version = family.documents.getValue(FAMILY_SHARES_KIND).first
        val sent = carriedByNode()
        var before: com.hushos.core.FamilySharesMark? = null
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path == "drive/nodes/$sub/rotation/work" && first.id in sent() && before == null) {
                before = mark()
                family.documents[FAMILY_SHARES_KIND] = version to com.hushos.core.base64urlEncode(ByteArray(1100) { 7 })
            }
        }
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, sub))
        server.beforeAnswer = null
        val taken = phone.vault.areaLedger.familySharesCheck(family.workspaceId, listText(phone), null, phone.sync.servedRosters(family.groupId), before!!)
        assertEquals(emptyList<Any>(), taken.list!!.entries)
    }

    /*
     * A share listed by another member after the walk began and before its first page of work came: carried. Fails if the
     * list is read before the page is fetched (the page has the share, and it would end as not listed).
     */
    @Test
    fun aShareListedBeforeTheFirstPageIsCarried() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        // Not listed yet, as another member's share is until their own list write lands.
        val listedAfter = entryOf(shared.share.id, file.id)
        phone.vault.unlistFamilyShare(family.workspaceId, FamilyOwed(listOf(endFor(Grant.of(file.id, server.grace.id)))))
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        val sent = carriedByNode()
        var landed = false
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path == "drive/nodes/${file.id}/rotation/work" && !landed) { landed = true; listedElsewhere(phone, listedAfter) }
        }
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        server.beforeAnswer = null
        assertEquals(mapOf(file.id to 1), sent())
    }

    /* Bob, let in by Sam, with a share of `node` to Grace he made himself, its record as he signed it. */
    private fun bobIn(phone: FamilyFixture.Phone): FakeDrive.Person = server.another("bob@example.org", "Bob Lindqvist").also { family.samLetsIn(it); accepted(phone) }
    private fun bobsShare(phone: FamilyFixture.Phone, bob: FakeDrive.Person, nodeId: String) = signedBy(bob, phone.vault.areaLedger.familyShareRecord(family.workspaceId, nodeId,
        com.hushos.core.ShareGrantee.User(server.grace.id.lowercase(), com.hushos.core.base64urlDecode(server.grace.keys.encryptionPublicKey), com.hushos.core.base64urlDecode(server.grace.keys.kemPublicKey!!)),
        com.hushos.core.ShareRole.VIEWER, phone.vault.identityKeys()))
    private fun entryFor(record: com.hushos.core.SignedShareRecord, nodeId: String) = com.hushos.core.FamilyListEntry(com.hushos.core.shareRecordDigest(record), nodeId, server.grace.id.lowercase())
    private fun remove(phone: FamilyFixture.Phone, person: FakeDrive.Person): RemovalEnd =
        phone.sync.removeMember(family.summary, person.id.lowercase(), "Bob", accepted(phone).members.single { it.userId.equals(person.id, ignoreCase = true) })

    /*
     * Bob shares a file after this manager's phone last read the folder's list, and is removed: shares outlive their maker,
     * so the key change after the removal carries it. Fails if the removal doesn't read the list first: the phone would
     * judge by what it saw before he shared, and end everything he shared since.
     */
    @Test
    fun whatSomeoneSharedSinceTheLastReadOutlivesTheirRemoval() {
        val (phone, _, grace) = sharing()
        val bob = bobIn(phone)
        val (_, first, second) = twoFiles(phone)
        val mine = phone.vault.share(first, grace, "viewer")
        val bobs = bobsShare(phone, bob, second.id)
        listedElsewhere(phone, entryFor(bobs, second.id))
        server.rotationShares[second.id] = mutableListOf(rotating(mine.share.id).put("id", java.util.UUID.randomUUID().toString()).put("record", recordJson(bobs)))
        server.keepPreviousKey(family.rootId)
        assertEquals(RemovalEnd.Removed, remove(phone, bob))
        // The key change the removal started, from the top folder down.
        val target = server.node(family.rootId).keyEpoch
        server.startRun(family.rootId, target)
        family.run = Triple(java.util.UUID.randomUUID().toString(), family.rootId, target)
        accepted(phone)
        val sent = carriedByNode()
        var report = CarryTally()
        phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, family.run!!.first, family.rootId, target.toULong()), carried = { report = it })
        assertEquals("Bob's share carried", 1, sent().getValue(second.id))
        assertEquals("seen while he was in: nothing to look at again", CarryTally(carried = 1), report)
    }

    /* The next version of the served list holding `entries`, as `writer`, a member of the family, signs it on their own device. */
    private fun writtenBy(phone: FamilyFixture.Phone, writer: FakeDrive.Person, entries: List<com.hushos.core.FamilyListEntry>) {
        val me = phone.vault.identityKeys()
        val signed = phone.vault.areaLedger.familySharesSign(family.workspaceId, listText(phone), null, phone.sync.servedRosters(family.groupId), entries, me, null)
        val document = JSONObject(signed.document)
        val text = String(com.hushos.core.base64urlDecode(document.getString("statement")))
        val mine = "\"${family.member.id.lowercase()}\",${me.keyVersion},"
        assertTrue("the writer's place in the statement", mine in text)
        val theirs = text.replace(mine, "\"${writer.id.lowercase()}\",${writer.keys.keyVersion},").toByteArray()
        document.put("statement", com.hushos.core.base64urlEncode(theirs))
            .put("signature", com.hushos.core.base64urlEncode(com.hushos.core.hybridSign(writer.keys.signingSeed, writer.keys.mlDsaSeed, theirs)))
            .put("mlDsaPublicKey", writer.keys.mlDsaPublicKey!!)
        val version = family.documents.getValue(FAMILY_SHARES_KIND).first + 1
        val sealed = phone.vault.areaLedger.sealDocument(family.workspaceId, FAMILY_SHARES_KIND, version.toULong(), document.toString())
        family.documents[FAMILY_SHARES_KIND] = version to com.hushos.core.base64urlEncode(sealed.envelope)
    }

    /* Another list at the version this phone saw, signed over none (another first version), stored after it: written out of turn. */
    private fun rivalList(phone: FamilyFixture.Phone, entries: List<com.hushos.core.FamilyListEntry>) {
        val phantom = com.hushos.core.FamilyListEntry(com.hushos.core.base64urlEncode(com.hushos.core.randomBytes(32u)), family.rootId.lowercase(),
            com.hushos.core.linkGrantee(java.util.UUID.randomUUID().toString()))
        val signed = phone.vault.areaLedger.familySharesSign(family.workspaceId, null, null, phone.sync.servedRosters(family.groupId), entries + phantom,
            phone.vault.identityKeys(), null)
        val version = family.documents.getValue(FAMILY_SHARES_KIND).first + 1
        val sealed = phone.vault.areaLedger.sealDocument(family.workspaceId, FAMILY_SHARES_KIND, version.toULong(), signed.document)
        family.documents[FAMILY_SHARES_KIND] = version to com.hushos.core.base64urlEncode(sealed.envelope)
    }

    /* The managers' list (GET /groups/:id/shares) serving `rows`, or refused (a member asks). */
    private fun serveLive(refused: Boolean = false, rows: () -> List<JSONObject> = { emptyList() }) {
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "groups/${family.groupId}/shares") {
                if (refused) 403 to JSONObject().put("code", "forbidden").put("message", "Only the family’s managers can see this.")
                else 200 to JSONObject().put("shares", JSONArray(rows())).put("links", JSONArray())
            } else served?.invoke(method, segments, query, body)
        }
    }

    private fun liveRow(shareId: String, nodeId: String, record: com.hushos.core.SignedShareRecord) = JSONObject().put("id", shareId).put("workspaceId", family.workspaceId)
        .put("nodeId", nodeId).put("createdAt", "2026-12-01T10:00:00.000Z").put("grantee", JSONObject().put("id", server.grace.id.lowercase()).put("name", "Grace"))
        .put("record", recordJson(record))

    /* What this phone's repairs keep of this folder for its manager to be told, with nobody listening here: the items. */
    private fun ending(phone: FamilyFixture.Phone) = phone.vault.familyShares.ending(family.member.id)[family.workspaceId.lowercase()].orEmpty()

    /*
     * The Bob case (#676). Bob, a member, shares while this manager's phone is away: two versions of the folder's list it never
     * sees. Then he is removed. The key change his removal starts finishes here: his list, past versions this phone never saw
     * by someone no longer in the family, is written again from what this phone saw and the server still serves, so his unseen
     * share ends, and the manager is told which. Fails if the walk stops on his list (until #676, for good), carries his share,
     * or says nothing of it.
     */
    @Test
    fun aListBobWrotePastWhatThisPhoneSawIsRepairedAndTheWalkFinishes() {
        val (phone, _, grace) = sharing()
        val bob = bobIn(phone)
        val (_, first, second) = twoFiles(phone)
        val mine = phone.vault.share(first, grace, "viewer")
        val bobs = bobsShare(phone, bob, second.id)
        val entries = listOf(entryOf(mine.share.id, first.id), entryFor(bobs, second.id))
        writtenBy(phone, bob, entries)
        writtenBy(phone, bob, entries)
        family.replaceKeys(resealDocuments = true, leaving = bob)
        accepted(phone)
        val bobsRow = rotating(mine.share.id).put("id", java.util.UUID.randomUUID().toString()).put("record", recordJson(bobs))
        server.rotationShares[first.id] = mutableListOf(rotating(mine.share.id))
        server.rotationShares[second.id] = mutableListOf(bobsRow)
        serveLive { listOf(liveRow(mine.share.id, first.id, liveRecord(mine.share.id)), liveRow(bobsRow.getString("id"), second.id, bobs)) }
        val sent = carriedByNode()
        var report = CarryTally()
        val run = family.run!!
        phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, run.first, run.second, run.third.toULong()), carried = { report = it })
        assertEquals("mine carried, his ended", listOf(1, 0), listOf(first.id, second.id).map(sent()::getValue))
        assertEquals(CarryTally(carried = 1, ended = 1), report)
        assertEquals(listOf(entryOf(mine.share.id, first.id).digest), listed(phone))
        // Kept for whenever the app is there to say it, and said once.
        val shares = phone.vault.familyShares
        assertEquals(listOf(second.id.lowercase()), ending(phone))
        assertTrue(shares.told(family.member.id, family.workspaceId, listOf(second.id.lowercase())))
        assertFalse("said twice", shares.told(family.member.id, family.workspaceId, listOf(second.id.lowercase())))
        assertEquals(emptyList<String>(), ending(phone))
    }

    /*
     * Another list at the version this phone saw, stored after it: no older copy (its document's number is higher) but a list
     * written out of turn. This manager's phone writes the next version from what it saw (its share stays, an entry it never saw
     * goes), and the item's key change carries the share. Fails if the walk waits, or stops, on that list.
     */
    @Test
    fun anotherListAtTheVersionSeenIsRepairedAndTheWalkCarriesWhatItSaw() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        // Any read keeps the number of the document it read with its rows.
        forgetMarks()
        phone.vault.familyShares.keepMark(family.member.id, family.workspaceId, phone.vault.familySharesDoc(family.workspaceId) { phone.sync.servedRosters(family.groupId) }
            .let { readCheckedList(it, mutableListOf()) { FamilySharesStore.Kept(null) }.checked.mark })
        assertEquals(family.documents.getValue(FAMILY_SHARES_KIND).first.toULong(), mark()!!.documentVersion)
        val entry = entryOf(shared.share.id, file.id)
        rivalList(phone, listOf(entry))
        serveLive { listOf(liveRow(shared.share.id, file.id, liveRecord(shared.share.id))) }
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        val sent = carriedByNode()
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertEquals(mapOf(file.id to 1), sent())
        assertEquals(listOf(entry.digest), listed(phone))
        assertEquals("nothing live was left off", emptyList<String>(), ending(phone))
    }

    /* This phone over a list written out of turn, its file's share live and due new keys: what it shared, and its entry on the list. */
    private fun atARival(phone: FamilyFixture.Phone, file: com.hushos.app.data.vault.Opened, grace: com.hushos.app.data.trust.ContactPin): Pair<String, com.hushos.core.FamilyListEntry> {
        val shared = phone.vault.share(file, grace, "viewer")
        val entry = entryOf(shared.share.id, file.id)
        rivalList(phone, listOf(entry))
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        return shared.share.id to entry
    }

    /*
     * The managers' list with something missing is no answer: nothing is repaired by it, the shared item waits, and the list
     * stays as it was. Fails if a list left out, an empty answer, or a row without its record or item reads as "none shared": the
     * repaired list would drop the live share, unsaid, and the key change would end it.
     */
    @Test
    fun aManagersListWithSomethingMissingRepairsNothing() {
        val (phone, file, grace) = sharing()
        val (shareId, _) = atARival(phone, file, grace)
        val stored = family.documents.getValue(FAMILY_SHARES_KIND)
        val row = { liveRow(shareId, file.id, liveRecord(shareId)) }
        val answers = mapOf(
            "nothing" to JSONObject(),
            "no shares" to JSONObject().put("links", JSONArray()),
            "no links" to JSONObject().put("shares", JSONArray().put(row())),
            "no list" to JSONObject().put("shares", JSONObject()).put("links", JSONArray()),
            "no record" to JSONObject().put("shares", JSONArray().put(row().apply { remove("record") })).put("links", JSONArray()),
            "no item" to JSONObject().put("shares", JSONArray().put(row().apply { remove("nodeId") })).put("links", JSONArray()),
        )
        var answer = JSONObject()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "groups/${family.groupId}/shares") 200 to answer else served?.invoke(method, segments, query, body)
        }
        val sent = carriedByNode()
        for ((missing, body) in answers) {
            answer = body
            assertEquals(missing, Rekey.WAITS, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
            assertEquals("a list was signed by it: $missing", stored, family.documents.getValue(FAMILY_SHARES_KIND))
            assertTrue(missing, sent().isEmpty())
        }
        answer = JSONObject().put("shares", JSONArray().put(row())).put("links", JSONArray())
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertEquals(mapOf(file.id to 1), sent())
    }

    /*
     * What this phone keeps of the folder's list, there but unreadable, is not "nothing seen, nothing owed": no list is signed
     * without it, the shared item waits, and nothing writes over it. The list here is at a version no list could have, which a
     * phone that keeps nothing would repair from what is live alone. Fails if the repair goes on, or the file is replaced on
     * the way: a share ended here, still served as live, would stay listed.
     */
    @Test
    fun whatIsKeptOfTheListButDoesNotReadSignsNoList() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        val ledger = phone.vault.areaLedger
        val rosters = phone.sync.servedRosters(family.groupId)
        val far = 1uL shl 40
        val carry = ledger.familyCarry(family.workspaceId, "{}", far, rosters, null)
        val first = ledger.familySharesReplace(family.workspaceId, carry, com.hushos.core.FamilyDocumentServed(far, ByteArray(8)), phone.vault.identityKeys())!!
        val signed = ledger.familySharesSign(family.workspaceId, first.document, null, rosters, listOf(entryOf(shared.share.id, file.id)), phone.vault.identityKeys(), null)
        val version = family.documents.getValue(FAMILY_SHARES_KIND).first + 1
        val stored = version to com.hushos.core.base64urlEncode(ledger.sealDocument(family.workspaceId, FAMILY_SHARES_KIND, version.toULong(), signed.document).envelope)
        family.documents[FAMILY_SHARES_KIND] = stored
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        serveLive { listOf(liveRow(shared.share.id, file.id, liveRecord(shared.share.id))) }
        val kept = java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER).listFiles().orEmpty().single { it.name.endsWith(".shares") }
        kept.writeText("{")
        assertEquals(Rekey.WAITS, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertEquals("a list was signed without it", stored, family.documents.getValue(FAMILY_SHARES_KIND))
        assertEquals("written over", "{", kept.readText())
        // Nothing kept at all, the list is written again from what is live: only the unreadable file held it back.
        kept.delete()
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
    }

    /*
     * A folder that never shared has no list to check, so a family check asks for none of the family's member lists over it.
     * Fails if every check of every family downloads them all again.
     */
    @Test
    fun aCheckOfAFolderThatNeverSharedAsksForNoMemberLists() {
        val (phone, _, _) = sharing()
        val view = accepted(phone)
        family.documents.remove(FAMILY_SHARES_KIND)
        var asked = 0
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "rosters") asked++
            served?.invoke(method, segments, query, body)
        }
        assertEquals(Looked.STOOD, phone.sync.seeFamilyShares(family.groupId, view))
        assertEquals(0, asked)
    }

    /* A share the server names nobody for is live all the same: left off, the manager is told of it. Fails if it goes unsaid. */
    @Test
    fun aLiveShareForNobodyLeftOffIsStillSaid() {
        val (phone, file, grace) = sharing()
        val (_, second, _) = twoFiles(phone)
        val (shareId, _) = atARival(phone, file, grace)
        serveLive { listOf(liveRow(shareId, file.id, liveRecord(shareId)),
            liveRow(java.util.UUID.randomUUID().toString(), second.id, liveRecord(shareId)).apply { remove("grantee"); put("record", JSONObject.NULL) }) }
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertEquals(listOf(second.id.lowercase()), ending(phone))
    }

    /*
     * An answer for the folder's list without the list in it is no answer, on a phone that never saw one too: the walk stops with
     * nothing sent. Fails if it reads as "none yet": the share would end as listed nowhere.
     */
    @Test
    fun anAnswerWithoutTheListEndsNothing() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        forgetMarks()
        var empty = true
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (empty && method == "GET" && segments.takeLast(2) == listOf("documents", FAMILY_SHARES_KIND)) 200 to JSONObject() else served?.invoke(method, segments, query, body)
        }
        val sent = carriedByNode()
        assertTrue(runCatching { phone.vault.rekeyFamilyItem(family.workspaceId, file.id) }.isFailure)
        assertTrue(sent().isEmpty())
        empty = false
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertEquals(mapOf(file.id to 1), sent())
    }

    /*
     * A phone that took a list at a version no list could have (from before those were refused) repairs the folder's list and
     * finishes the key change with it. Fails if the walk goes on judging by the row the repair let go of, which refuses every
     * list written since.
     */
    @Test
    fun aPhoneThatTookAListOutOfReachFinishesTheWalkItRepairsIn() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        val entry = entryOf(shared.share.id, file.id)
        val held = mark()!!.seen.last()
        forgetMarks()
        phone.vault.familyShares.keepSeen(family.member.id, family.workspaceId,
            com.hushos.core.SeenList(held.rosterVersion, (1uL shl 52) - 1uL, held.digest, listOf(entry.digest)))
        serveLive { listOf(liveRow(shared.share.id, file.id, liveRecord(shared.share.id))) }
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        val sent = carriedByNode()
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertEquals(mapOf(file.id to 1), sent())
        assertEquals(listOf(entry.digest), listed(phone))
    }

    /*
     * A key change met while the list is repaired is this phone's to catch up with: a walk waits, saying it finishes here, and a
     * share made then is listed after one family check. Fails if the repair swallows it: the walk says it is another device's, and
     * the share is left off the list with nothing tried again.
     */
    @Test
    fun aKeyChangeMetWhileRepairingIsCaughtUpWith() {
        val (phone, file, grace) = sharing()
        val (_, second, _) = twoFiles(phone)
        atARival(phone, file, grace)
        serveLive { server.liveShares.map { (_, share) -> share.getString("id") }.map { liveRow(it, if (it == server.liveShares.first().second.getString("id")) file.id else second.id, liveRecord(it)) } }
        // At every page of the walk: one met once is made up for on the next.
        var refusals = 99
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (refusals > 0 && method == "PUT" && segments.takeLast(2) == listOf("documents", FAMILY_SHARES_KIND)) {
                refusals--
                409 to JSONObject().put("code", "key-changed").put("message", "This folder’s keys changed.")
            } else served?.invoke(method, segments, query, body)
        }
        assertEquals(Rekey.WAITS, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        val run = server.rotationTarget(file.id)!!.toULong()
        val stopped = runCatching { phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, null, file.id, run)) }.exceptionOrNull()
        assertEquals("$stopped", LIST_WAITS_HERE, (stopped as? WalkWaits)?.message)
        refusals = 1
        assertFalse("left off the list", phone.vault.share(second, grace, "viewer").unlisted)
        assertEquals(2, listed(phone).size)
        // It is live and was not on the list when that was repaired, but the same edit listed it: nothing ends.
        assertEquals(emptyList<String>(), ending(phone))
    }

    /*
     * The check with the app closed over a list that waits for a manager: a wait, no failure, whether an item's change waits
     * (this test) or the top folder's (the next). The pass is done, for the hourly check to ask again. Fails if it asks to
     * come back at once, and again, for as long as no manager's device is on.
     */
    @Test
    fun aBackgroundPassTakesAWaitingListForAWaitNotAFailure() {
        val (phone, file, grace) = sharing()
        atARival(phone, file, grace)
        serveLive(refused = true)
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "drive/workspaces/${family.workspaceId}/rekeys") 200 to JSONObject().put("nodes", JSONArray())
            else served?.invoke(method, segments, query, body)
        }
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        fun background() = com.hushos.app.data.FamilyWalkWork.run(app, phone.vault, stop = {})
        assertEquals(Rekey.WAITS, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        family.run = Triple(java.util.UUID.randomUUID().toString(), file.id, server.rotationTarget(file.id)!!)
        looksOnceInTwoMinutes(phone, ::background)
        assertTrue("nothing waited: the pass proved nothing", server.running(file.id))
    }

    /*
     * Background passes over a waiting change: the first looks through the folder, another within two minutes asks for none of
     * its work, and one after them looks again. Fails if each pass, and there is one at every check, scans the whole folder.
     */
    private fun looksOnceInTwoMinutes(phone: FamilyFixture.Phone, background: () -> com.hushos.app.data.FamilyWalkWork.Outcome) {
        var clock = 1_000L
        phone.vault.families.listWaits.now = { clock }
        var asked = 0
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments.takeLast(2) == listOf("rotation", "work")) asked++
            served?.invoke(method, segments, query, body)
        }
        fun pass(): Int { val before = asked; assertEquals(com.hushos.app.data.FamilyWalkWork.Outcome.DONE, background()); return asked - before }
        assertTrue("the first looks", pass() > 0)
        clock += LIST_WAIT_MS - 1
        assertEquals("looked again within two minutes", 0, pass())
        clock += 1
        assertTrue("not after them", pass() > 0)
    }

    @Test
    fun aBackgroundPassTakesATopFoldersWaitForAWaitAndGoesOn() {
        val (phone, file, grace) = sharing()
        atARival(phone, file, grace)
        family.replaceKeys(resealDocuments = true)
        serveLive(refused = true)
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "drive/workspaces/${family.workspaceId}/rekeys") 200 to JSONObject().put("nodes", JSONArray())
            else served?.invoke(method, segments, query, body)
        }
        looksOnceInTwoMinutes(phone) { com.hushos.app.data.FamilyWalkWork.run(org.robolectric.RuntimeEnvironment.getApplication(), phone.vault, stop = {}) }
        assertTrue("nothing waited: the pass proved nothing", server.running(family.rootId))
    }

    /*
     * The same list where the server refuses this device the managers' list (a member's): nothing can be written again here, so
     * the item with a share waits, everything else gets its new keys, and the key change is left running, nothing ended. Its walk
     * says so in the web's words. Fails if the whole walk stops, the shared item is re-keyed or its share ended, or it fails.
     */
    @Test
    fun whileTheListWaitsForAManagerOnlyTheSharedItemsWait() {
        val (phone, _, grace) = sharing()
        val (sub, first, second) = twoFiles(phone)
        val one = phone.vault.share(first, grace, "viewer")
        rivalList(phone, listOf(entryOf(one.share.id, first.id)))
        val stored = family.documents.getValue(FAMILY_SHARES_KIND)
        serveLive(refused = true)
        server.rotationShares[first.id] = mutableListOf(rotating(one.share.id))
        val sent = carriedByNode()
        assertEquals(Rekey.WAITS, phone.vault.rekeyFamilyItem(family.workspaceId, sub))
        assertEquals(setOf(sub, second.id), sent().keys)
        assertEquals("a member wrote the list", stored, family.documents.getValue(FAMILY_SHARES_KIND))
        val again = runCatching { phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, null, sub, server.node(sub).keyEpoch.toULong())) }.exceptionOrNull()
        assertEquals(LIST_WAITS, (again as WalkWaits).message)
        assertEquals(setOf(sub, second.id), sent().keys)
    }

    /*
     * A manager's phone whose every repair loses to someone else's write, itself out of turn: three repairs a read and no more,
     * then the shared item waits, said as this device's to finish. Fails if one person writing without end keeps the walk
     * repairing without end, or the wait is said as another device's.
     */
    @Test
    fun aManagersPhoneWhoseRepairsKeepLosingWaitsAfterThree() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        val seen = family.documents.getValue(FAMILY_SHARES_KIND)
        // Each of them stored in its turn, right before this phone's repair arrives.
        val rivals = ArrayDeque((1..60).map {
            rivalList(phone, listOf(entryOf(shared.share.id, file.id)))
            family.documents.getValue(FAMILY_SHARES_KIND)
        })
        assertEquals(seen.first + 1, rivals.first().first)
        family.documents[FAMILY_SHARES_KIND] = rivals.removeFirst()
        serveLive { listOf(liveRow(shared.share.id, file.id, liveRecord(shared.share.id))) }
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        var puts = 0
        var pages = 0
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.takeLast(2) == listOf("rotation", "work")) pages++
            if (method == "PUT" && segments.takeLast(2) == listOf("documents", FAMILY_SHARES_KIND) && rivals.isNotEmpty()) {
                puts++
                family.documents[FAMILY_SHARES_KIND] = rivals.removeFirst()
            }
            served?.invoke(method, segments, query, body)
        }
        assertEquals(Rekey.WAITS, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        val target = WalkTarget(family.workspaceId, null, file.id, server.rotationTarget(file.id)!!.toULong())
        val stopped = runCatching { phone.vault.walkFamilyFolder(target) }.exceptionOrNull()
        assertEquals("$stopped", LIST_WAITS_HERE, (stopped as? WalkWaits)?.message)
        assertEquals(3 * pages, puts)
    }

    /*
     * The list is read again for every page while the walk waits: once another device wrote one that follows, the item that
     * waited takes its new key in the same walk, its share with it. Fails if an item that waited once is passed over for the
     * rest of the walk.
     */
    @Test
    fun aListWrittenAgainWhileTheWalkWaitsLetsItFinish() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        val (before, _) = family.documents.getValue(FAMILY_SHARES_KIND)
        val follows = phone.vault.areaLedger.familySharesSign(family.workspaceId, listText(phone), before.toULong(), phone.sync.servedRosters(family.groupId),
            listOf(entryOf(shared.share.id, file.id)), phone.vault.identityKeys(), null)
        val again = com.hushos.core.base64urlEncode(phone.vault.areaLedger.sealDocument(family.workspaceId, FAMILY_SHARES_KIND, before.toULong() + 2uL, follows.document).envelope)
        rivalList(phone, listOf(entryOf(shared.share.id, file.id)))
        serveLive(refused = true)
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        val sent = carriedByNode()
        val served = server.extraRoutes
        var pages = 0
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.takeLast(2) == listOf("rotation", "work") && ++pages == 3) family.documents[FAMILY_SHARES_KIND] = (before + 2) to again
            served?.invoke(method, segments, query, body)
        }
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertEquals(mapOf(file.id to 1), sent())
    }

    /*
     * What is below a folder that waits for the list waits with it, on its page of the work or a later one, and counts as
     * nothing else: here a folder moved into the waiting one once it had its new keys, which the core would refuse as added under
     * a key the change replaces. The rest gets its keys, and the walk ends as the wait alone. Fails if what is below is tried
     * (the walk then ends as stuck on an item only a manager can delete, an attempt counted).
     */
    @Test
    fun whatIsBelowAWaitingFolderWaitsWithItOnItsPage() = belowAWaitingFolder(page = null)

    @Test
    fun whatIsBelowAWaitingFolderWaitsWithItOnALaterPage() = belowAWaitingFolder(page = 1)

    private fun belowAWaitingFolder(page: Int?) {
        val (phone, _, grace) = sharing()
        val inner = server.folder(family.rootId, "Inner")
        val below = server.folder(inner, "Below")
        val plain = server.folder(family.rootId, "Plain")
        val row = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == inner }
        phone.vault.listChildren(inner, family.workspaceId)
        val shared = phone.vault.share(row, grace, "viewer")
        family.replaceKeys(resealDocuments = true)
        accepted(phone)
        // At the change's target already, under the waiting folder's key from before it.
        val node = server.node(below)
        val key = server.keyOf(below)
        node.keyEnvelope = com.hushos.core.base64urlEncode(com.hushos.core.nodeWrap(com.hushos.core.NodeKeyContext(family.workspaceId, below, inner, node.parentKeyEpoch.toULong(), 100uL),
            server.keyOf(inner), key))
        node.keyEpoch = 100L
        server.touch(below)
        rivalList(phone, listOf(entryOf(shared.share.id, inner)))
        serveLive(refused = true)
        server.rotationShares[inner] = mutableListOf(rotating(shared.share.id))
        server.rotationBatch = page
        val sent = carriedByNode()
        val run = family.run!!
        val stopped = runCatching { phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, run.first, run.second, run.third.toULong())) }.exceptionOrNull()
        assertEquals("$stopped", LIST_WAITS, (stopped as? WalkWaits)?.message)
        assertTrue("the rest waited too", plain in sent().keys && family.fileId in sent().keys)
        assertTrue("$inner $below ${sent().keys}", inner !in sent().keys && below !in sent().keys)
    }

    /*
     * A phone whose marks a build from before the number kept can't tell a list written out of turn from an older copy, and
     * repairs neither: its shared items wait for another device, the rest get their new keys. Fails if the walk stops on the list
     * for good, as it did before #676 for every list behind the mark.
     */
    @Test
    fun aMarkKeptWithoutTheNumberWaitsRatherThanStops() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER).listFiles().orEmpty()
            .filter { it.name.endsWith(".shares-number") }.forEach { it.delete() }
        assertEquals(null, mark()!!.documentVersion)
        rivalList(phone, listOf(entryOf(shared.share.id, file.id)))
        val stored = family.documents.getValue(FAMILY_SHARES_KIND)
        serveLive { listOf(liveRow(shared.share.id, file.id, liveRecord(shared.share.id))) }
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        val sent = carriedByNode()
        assertEquals(Rekey.WAITS, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertTrue(sent().isEmpty())
        assertEquals("a list it can't judge was written again", stored, family.documents.getValue(FAMILY_SHARES_KIND))
        // The next check finds it running, and leaves it so for the one after, as no failure.
        family.run = Triple("run-item", family.fileId, server.rotationTarget(family.fileId)!!)
        assertEquals(listOf(family.fileId to Rekey.WAITS), phone.sync.rekeyDue(family.summary, accepted(phone)))
        assertTrue(sent().isEmpty())
    }

    /*
     * A share this phone ended and whose removal from the list it still owes stays off the list it writes again, and the manager
     * isn't told it ends: they ended it. Fails if the repair keeps it listed, or says it will end.
     */
    @Test
    fun aRemovalThisPhoneStillOwesStaysOffTheRepairedListUnsaid() {
        val (phone, file, grace) = sharing()
        val shared = phone.vault.share(file, grace, "viewer")
        phone.vault.familyShares.pend(family.member.id, family.workspaceId) { FamilyOwed(listOf(endFor(Grant.of(file.id, server.grace.id)))) }
        rivalList(phone, listOf(entryOf(shared.share.id, file.id)))
        serveLive { listOf(liveRow(shared.share.id, file.id, liveRecord(shared.share.id))) }
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        val sent = carriedByNode()
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, file.id))
        assertEquals(mapOf(file.id to 0), sent())
        assertTrue(listed(phone).isEmpty())
        assertEquals(emptyList<String>(), ending(phone))
    }

    /*
     * A family check's read keeps the number of the document it read with what it saw, in the file of its own. Fails if the
     * check keeps its rows without it: this phone could then no longer tell a list written out of turn from an older copy.
     */
    @Test
    fun aFamilyCheckKeepsTheDocumentsNumber() {
        val (phone, file, grace) = sharing()
        phone.vault.share(file, grace, "viewer")
        phone.vault.share(twoFiles(phone).second, grace, "viewer")
        // This phone's own writes keep the number they were stored at: else a list written out of turn next would pass for an older copy.
        assertEquals(family.documents.getValue(FAMILY_SHARES_KIND).first.toULong(), mark()!!.documentVersion)
        java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER).listFiles().orEmpty()
            .filter { it.name.endsWith(".shares") || it.name.endsWith(".shares-number") }.forEach { it.delete() }
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "drive/workspaces/${family.workspaceId}/rekeys") 200 to JSONObject().put("nodes", JSONArray())
            else served?.invoke(method, segments, query, body)
        }
        phone.sync.runDue(family.summary)
        assertEquals(family.documents.getValue(FAMILY_SHARES_KIND).first.toULong(), mark()!!.documentVersion)
    }

    /*
     * A removal can't land while a key change it has to finish runs, and that walk's list waits for a manager's device that
     * can't write it (the server refuses this one the managers' list): the walk goes again ending what the list can't vouch
     * for, leaving the list as it is, and the removal lands. Fails if the removal is held up (or refused) over the list: the
     * person being removed would keep the folder's keys.
     */
    @Test
    fun aRemovalFinishesAWalkTheListHoldsUpEndingWhatItCantVouchFor() {
        val (phone, file, grace) = sharing()
        val bob = bobIn(phone)
        val shared = phone.vault.share(file, grace, "viewer")
        // A key change of the file that another device started and left.
        server.failRotationSend = true
        assertTrue(runCatching { phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId) }.isFailure)
        server.failRotationSend = false
        family.run = Triple("run-item", family.fileId, server.rotationTarget(family.fileId)!!)
        rivalList(phone, listOf(entryOf(shared.share.id, file.id)))
        serveLive(refused = true)
        server.rotationShares[file.id] = mutableListOf(rotating(shared.share.id))
        val sent = carriedByNode()
        server.requests.clear()
        assertEquals(RemovalEnd.Removed, remove(phone, bob))
        assertEquals("ended, not carried", mapOf(file.id to 0), sent())
        assertTrue("the list left as it is", server.requests.none { it.startsWith("PUT ") && it.endsWith("/documents/$FAMILY_SHARES_KIND") })
    }

    /*
     * Replace keys over a list written out of turn: the list is written again first, so the call vouches for the top folder's
     * share by it and seals it again. And over an older copy than this phone saw, which nothing writes again: the call still
     * lands, ending the share it can't vouch for. Fails if the call is refused over the list (the folder would keep a removed
     * member's key), or ends a share the repaired list holds.
     */
    @Test
    fun replaceKeysOverAListWrittenOutOfTurnRepairsItAndCarriesTheShare() = replaceKeysOver(older = false)

    @Test
    fun replaceKeysOverAnOlderListStillLandsEndingTheShare() = replaceKeysOver(older = true)

    private fun replaceKeysOver(older: Boolean) {
        run {
            val (phone, file, grace) = sharing()
            phone.vault.share(file, grace, "viewer")
            val bob = bobIn(phone)
            val bobs = bobsShare(phone, bob, family.rootId)
            listedElsewhere(phone, entryFor(bobs, family.rootId))
            // A family check's read: the top folder's share is one this phone saw listed.
            val rosters = phone.sync.servedRosters(family.groupId)
            val number = family.documents.getValue(FAMILY_SHARES_KIND).first.toULong()
            phone.vault.familyShares.keepSeen(family.member.id, family.workspaceId,
                phone.vault.areaLedger.familySharesCheck(family.workspaceId, listText(phone), number, rosters, null).mark.seen.single(), number)
            val seen = phone.vault.areaLedger.familySharesCheck(family.workspaceId, listText(phone), number, rosters, null).list!!.entries
            if (older) {
                val before = family.documents.getValue(FAMILY_SHARES_KIND)
                listedElsewhere(phone, com.hushos.core.FamilyListEntry(com.hushos.core.base64urlEncode(com.hushos.core.randomBytes(32u)), family.rootId.lowercase(),
                    com.hushos.core.linkGrantee(java.util.UUID.randomUUID().toString())))
                val next = family.documents.getValue(FAMILY_SHARES_KIND).first.toULong()
                phone.vault.familyShares.keepMark(family.member.id, family.workspaceId, phone.vault.areaLedger.familySharesCheck(family.workspaceId, listText(phone), next, rosters, mark()).mark)
                family.documents[FAMILY_SHARES_KIND] = before
            } else rivalList(phone, seen)
            val bobsRow = JSONObject().put("id", java.util.UUID.randomUUID().toString()).put("granteeUserId", server.grace.id.lowercase())
                .put("grantee", server.grace.served.toJson()).put("record", recordJson(bobs))
            family.rootShares = { JSONArray().put(bobsRow) }
            serveLive { listOf(liveRow(bobsRow.getString("id"), family.rootId, bobs)) + server.liveShares.map { (node, share) ->
                liveRow(share.getString("id"), node, shareRecordOf(share.optJSONObject("record"))!!) } }
            val calls = family.rotatingCalls.size
            val sent = phone.sync.replaceKeys(family.summary, family.workspaceId)
            assertEquals("older: $older", CallEnd.Landed, (sent as Rotated.Sent).end)
            val call = family.rotatingCalls.drop(calls).last().second
            assertEquals("older: $older", !older, "shareEnvelope" in call)
        }
    }

    /*
     * When a removal reads the folder's list: after the hold (Bob can list nothing more) and after the key change that was
     * running, and before the folders are gathered for the member list that marks him left. Read then, his entry is this
     * phone's at the member list that still has him. Fails if the read moves before the hold or after the roster is built.
     */
    @Test
    fun aRemovalReadsTheListAfterTheHoldAndBeforeItsRoster() {
        val (phone, file, grace) = sharing()
        val bob = bobIn(phone)
        phone.vault.share(file, grace, "viewer")
        val bobs = bobsShare(phone, bob, family.rootId)
        val before = family.chain.size.toULong()
        // A key change of the file that another device started and left.
        server.failRotationSend = true
        assertTrue(runCatching { phone.vault.rekeyFamilyItem(family.workspaceId, family.fileId) }.isFailure)
        server.failRotationSend = false
        family.run = Triple("run-item", family.fileId, server.rotationTarget(family.fileId)!!)
        // He lists it at the last moment: as the hold is asked for.
        var late = true
        server.beforeAnswer = { method, path -> if (late && method == "POST" && path.endsWith("/hold")) { late = false; listedElsewhere(phone, entryFor(bobs, family.rootId)) } }
        server.requests.clear()
        assertEquals(RemovalEnd.Removed, remove(phone, bob))
        server.beforeAnswer = null
        val asked = server.requests.toList()
        val hold = asked.indexOfFirst { it.endsWith("/hold") }
        val walked = asked.indexOfLast { it.endsWith("/rotation/nodes") }
        val gathered = asked.indexOfFirst { it.startsWith("GET ") && it.endsWith("/root") }
        val read = asked.indices.filter { asked[it].endsWith("/documents/$FAMILY_SHARES_KIND") && it > hold && it < gathered }
        assertTrue("walked after the hold: $asked", walked > hold)
        assertTrue("read after the walk, before the folders are gathered: $asked", read.any { it > walked })
        val row = mark()!!.seen.single { it.rosterVersion == before }
        assertTrue("seen while he was in", com.hushos.core.shareRecordDigest(bobs) in row.records.orEmpty())
    }

    /*
     * A folder's list that can't be read just then (no answer, one that doesn't open) never stops a removal. Fails if the
     * read's failure is the removal's: someone would stay in the family, and keep its keys, over a list of shares.
     */
    @Test
    fun aListReadWithNoAnswerNeverStopsARemoval() {
        val (phone, file, grace) = sharing()
        val bob = bobIn(phone)
        phone.vault.share(file, grace, "viewer")
        var refused = 0
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            // The first read after the hold fails; the removal's own reading of the folder is answered.
            if (refused == 0 && family.holdsAsked.size > 0 && method == "GET" && segments.lastOrNull() == FAMILY_SHARES_KIND) { refused++; 503 to JSONObject().put("message", "Unavailable.") }
            else served?.invoke(method, segments, query, body)
        }
        assertEquals(RemovalEnd.Removed, remove(phone, bob))
        assertEquals("the read was refused", 1, refused)
        assertFalse(accepted(phone).members.any { it.userId.equals(bob.id, ignoreCase = true) })
    }

    @Test
    fun aListThatDoesntOpenNeverStopsARemoval() {
        val (phone, file, grace) = sharing()
        val bob = bobIn(phone)
        phone.vault.share(file, grace, "viewer")
        family.documents[FAMILY_SHARES_KIND] = 7 to com.hushos.core.base64urlEncode(ByteArray(1100) { 7 })
        assertEquals(RemovalEnd.Removed, remove(phone, bob))
        assertFalse(accepted(phone).members.any { it.userId.equals(bob.id, ignoreCase = true) })
    }

    /*
     * A manager's family check sees what is listed now, at the page's due work and in the background, so it outlives whoever
     * leaves on their own next. Not while someone who left couldn't be marked left: the member list still has them, so what
     * a server lists for them since would pass as made while they were in. Fails if either check leaves the mark where it
     * was, or moves it then.
     */
    @Test
    fun aManagersFamilyCheckSeesTheListUnlessSomeoneWhoLeftIsStillOnIt() {
        val (phone, file, grace) = sharing()
        val bob = bobIn(phone)
        phone.vault.share(file, grace, "viewer")
        fun seen() = mark()!!.seen.maxOf { it.listVersion }
        fun listed(at: Int) = com.hushos.core.FamilyListEntry(at.toString().repeat(43).take(42) + "A", family.fileId, "0a0a0a0a-0000-4000-8000-00000000000$at")
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        fun background() = com.hushos.app.data.FamilyWalkWork.run(app, phone.vault, stop = {})
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "drive/workspaces/${family.workspaceId}/rekeys") 200 to JSONObject().put("nodes", JSONArray())
            else served?.invoke(method, segments, query, body)
        }
        assertEquals(1uL, seen())
        listedElsewhere(phone, listed(1))
        phone.sync.runDue(family.summary)
        assertEquals("the page's check", 2uL, seen())
        listedElsewhere(phone, listed(2))
        background()
        assertEquals("the background's", 3uL, seen())
        // Bob left on his own, and the change marking him left is refused for now.
        family.dueMarkLeft = listOf(bob.id.lowercase())
        family.rotatingAnswers.add { _, _ -> 409 to JSONObject().put("code", "busy").put("message", "Busy.") }
        listedElsewhere(phone, listed(3))
        phone.sync.runDue(family.summary)
        assertEquals("still on the member list", listOf(bob.id.lowercase()), family.dueMarkLeft)
        background()
        // A roster call's read may move the version on (the list settled before its folders are gathered), never what counts as seen.
        assertFalse("not seen while he is", mark()!!.seen.any { listed(3).digest in it.records.orEmpty() })
        assertTrue("what was seen before stays", mark()!!.seen.any { listed(2).digest in it.records.orEmpty() })
    }

    /* ImageClean's drive over the real vault and save path, its conversion (Android's decoder) standing in. */
    private fun cleaning(phone: FamilyFixture.Phone, journal: com.hushos.app.data.transfers.SaveRunJournal? = null): com.hushos.app.data.transfers.ImageClean.Drive {
        val session = com.hushos.app.data.transfers.SaveRunJournal.Epoch()
        val rows = journal ?: com.hushos.app.data.transfers.SaveRunJournal(java.io.File(org.robolectric.RuntimeEnvironment.getApplication().cacheDir, "clean-" + java.util.UUID.randomUUID()), session)
        val writer = com.hushos.app.data.transfers.VaultSaveWriter(phone.vault) { com.hushos.app.data.account.StorageAllowance(1L shl 40, 0L, 1L shl 40) }
        val real = com.hushos.app.data.transfers.VaultCleanDrive(writer, phone.vault, rows, 8L shl 30, 512L shl 20) { true }
        return object : com.hushos.app.data.transfers.ImageClean.Drive by real {
            override suspend fun clean(item: com.hushos.app.data.vault.Opened, format: com.hushos.core.ImageFormat) =
                com.hushos.app.data.transfers.ImageConvert.Converted("cleaned".toByteArray(), null, com.hushos.core.ConvertedSize(1u, 1u, false)) to {}
        }
    }

    private fun clean(phone: FamilyFixture.Phone, photo: com.hushos.app.data.vault.Opened, journal: com.hushos.app.data.transfers.SaveRunJournal? = null) = kotlinx.coroutines.runBlocking {
        com.hushos.app.data.transfers.ImageClean.make(cleaning(phone, journal), photo, com.hushos.app.data.transfers.ImageClean.Mode.COPY, photo.node.currentVersion!!.id)
    }

    /* A cleaned photo shared with Grace as the sheet does it. */
    private fun grant(phone: FamilyFixture.Phone, cleaned: com.hushos.app.data.transfers.ImageClean.Cleaned, grace: com.hushos.app.data.trust.ContactPin) =
        com.hushos.app.data.transfers.ImageClean.grant(cleaned, { true }) { onSend -> phone.vault.share(cleaned.item, phone.vault.checkGrantee(grace), "viewer", cleaned.versionId, onSend) }

    private fun photo(phone: FamilyFixture.Phone): com.hushos.app.data.vault.Opened {
        val id = server.file(family.rootId, "Beach.jpg", "marker-gps".toByteArray(), mime = "image/jpeg")
        return phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == id }
    }

    /*
     * A photo in a family folder shared without its location: the copy lands in the same family folder, and the share goes to
     * it alone, on the cleaned version's own route, with its own signed record and its own entry on the folder's list, so a
     * key change carries it. The original is neither shared nor given a version. Fails if the copy's share goes without its
     * record or its entry (the next key change ends it), or names the original.
     */
    @Test
    fun aCleanedCopyInAFamilyFolderHasItsOwnRecordAndEntryAndIsCarried() {
        val (phone, _, grace) = sharing()
        val original = photo(phone)
        val cleaned = clean(phone, original)
        val copy = cleaned.item
        assertEquals(listOf("Beach (cleaned).jpg", family.workspaceId, family.rootId), listOf(copy.name, copy.node.workspaceId, copy.node.parentId))
        val asked = server.requests.size
        val shared = phone.vault.share(copy, phone.vault.checkGrantee(grace), "viewer", cleaned.versionId)
        assertTrue("on the version's own route", "POST /api/drive/nodes/${copy.id}/versions/${cleaned.versionId}/shares" in server.requests.drop(asked))
        assertFalse(shared.unlisted)
        val record = com.hushos.core.shareRecordParse(liveRecord(shared.share.id).statement)
        assertEquals(listOf(copy.id, server.grace.id.lowercase()), listOf(record.nodeId, record.grantee))
        assertEquals(listOf(com.hushos.core.shareRecordDigest(liveRecord(shared.share.id))), listed(phone))
        assertEquals("the original untouched", listOf(copy.id), server.liveShares.map { it.first })
        assertEquals(original.node.currentVersion!!.id, server.node(original.id).version!!.id)

        server.rotationShares[copy.id] = mutableListOf(rotating(shared.share.id))
        val sent = carriedByNode()
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, copy.id))
        assertEquals("carried by the key change", mapOf(copy.id to 1), sent())
    }

    /*
     * A link to a cleaned copy: its own record and entry too, on the version's own route. Fails as the share does.
     */
    @Test
    fun aLinkToACleanedCopyHasItsOwnRecordAndEntry() {
        val (phone, _, _) = sharing()
        val cleaned = clean(phone, photo(phone))
        val posted = ArrayList<JSONObject>()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.joinToString("/") == "drive/nodes/${cleaned.item.id}/versions/${cleaned.versionId}/links") {
                posted.add(body)
                200 to JSONObject().put("link", JSONObject().put("id", body.getString("linkId")).put("keyEpoch", body.getLong("keyEpoch")).put("secretEnvelope", body.getString("secretEnvelope"))
                    .put("hasPassword", false).put("expiresAt", JSONObject.NULL).put("useCount", 0).put("lastUsedAt", JSONObject.NULL).put("createdAt", "2026-12-02T10:00:00.000Z"))
            } else if (method == "GET" && segments.joinToString("/") == "drive/nodes/${cleaned.item.id}/links") {
                200 to JSONObject().put("links", JSONArray(posted.map { JSONObject().put("id", it.getString("linkId")).put("record", it.getJSONObject("record")) }))
            } else served?.invoke(method, segments, query, body)
        }
        val (link, _) = phone.vault.createLink(cleaned.item, null, null, cleaned.versionId)
        assertFalse(link.unlisted)
        val record = shareRecordOf(posted.single().optJSONObject("record"))!!
        val said = com.hushos.core.shareRecordParse(record.statement)
        assertEquals(listOf(cleaned.item.id, com.hushos.core.linkGrantee(link.id.lowercase())), listOf(said.nodeId, said.grantee))
        assertEquals(listOf(com.hushos.core.shareRecordDigest(record)), listed(phone))
    }

    /*
     * A copy whose share was made while the folder's list couldn't be written: made is made, said as not listed (the notice
     * the plain share gives), never a failure, which would delete the copy someone can already open. Even when the session
     * ended in between. A share the server refused is a failure, and its copy is deleted again.
     */
    @Test
    fun aCleanedCopySharedButNotListedIsKeptAndARefusedOneIsNot() {
        val (phone, _, grace) = sharing()
        val original = photo(phone)
        var answer: Pair<Int, JSONObject>? = null
        var refuse = false
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val path = segments.joinToString("/")
            when {
                answer != null && path == "drive/workspaces/${family.workspaceId}/documents/$FAMILY_SHARES_KIND" -> answer
                refuse && method == "POST" && segments.lastOrNull() == "shares" -> 409 to JSONObject().put("code", "family-sharing").put("message", "Sharing is off.")
                else -> served?.invoke(method, segments, query, body)
            }
        }
        for ((status, code) in listOf(503 to "unavailable", 401 to "unauthenticated")) {
            val cleaned = clean(phone, original)
            answer = status to JSONObject().put("code", code).put("message", code)
            val shared = phone.vault.share(cleaned.item, phone.vault.checkGrantee(grace), "viewer", cleaned.versionId)
            assertTrue("$status: made, and said as not listed", shared.unlisted)
            answer = null
            assertTrue("$status: the copy stays", phone.vault.listChildren(family.rootId, family.workspaceId).any { it.id == cleaned.item.id })
            assertTrue(server.liveShares.any { it.first == cleaned.item.id })
        }
        val cleaned = clean(phone, original)
        refuse = true
        val said = runCatching { grant(phone, cleaned, grace) }.exceptionOrNull()
        assertTrue("$said", said is com.hushos.app.data.transfers.ImageClean.NotShared && said.copy == null)
        assertFalse("a copy nobody was given goes, for good", runCatching { server.node(cleaned.item.id) }.isSuccess)
        assertEquals("the original stays", original.node.currentVersion!!.id, server.node(original.id).version!!.id)
    }

    /*
     * Another family member saves into the cleaned copy before it is shared: the share is refused (it is held to the cleaned
     * version), and the copy stays with their work in it, said so. Fails if the copy nobody was given is removed by its id, or
     * by the plain trash and delete: their version would go with it.
     */
    @Test
    fun aCopySomeoneSavedIntoMeanwhileIsNeverDeleted() {
        val (phone, _, grace) = sharing()
        val cleaned = clean(phone, photo(phone))
        server.newVersion(cleaned.item.id, "their edit".toByteArray())
        server.requests.clear()
        val said = runCatching { grant(phone, cleaned, grace) }.exceptionOrNull() as com.hushos.app.data.transfers.ImageClean.NotShared
        assertEquals("“Beach (cleaned).jpg” was changed or shared meanwhile, so it was kept.", said.copy)
        assertTrue("theirs stays", server.node(cleaned.item.id).trashedAt == null)
        assertEquals("asked by its version, and nothing else asked to delete it", listOf("DELETE /api/drive/nodes/${cleaned.item.id}/while-only/${cleaned.versionId}"),
            server.requests.filter { it.startsWith("DELETE ") || it.contains("trash") })
    }

    /*
     * Another member moves the cleaned copy into another folder, or renames it, before its share is refused: it is theirs to
     * have there now, and stays. Fails if the guarded delete names no folder or name, or the ones it has now.
     */
    @Test
    fun aCopySomeoneMovedOrRenamedMeanwhileIsNeverDeleted() {
        val (phone, _, grace) = sharing()
        val original = photo(phone)
        val folder = server.folder(family.rootId, "Trips")
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.lastOrNull() == "shares") 409 to JSONObject().put("code", "family-sharing").put("message", "Sharing is off.")
            else served?.invoke(method, segments, query, body)
        }
        for (change in listOf<(String) -> Unit>({ server.node(it).parentId = folder }, { server.renameAs(it, "Theirs.jpg") })) {
            val cleaned = clean(phone, original)
            change(cleaned.item.id)
            val said = runCatching { grant(phone, cleaned, grace) }.exceptionOrNull() as com.hushos.app.data.transfers.ImageClean.NotShared
            assertEquals("“${cleaned.item.name}” was changed or shared meanwhile, so it was kept.", said.copy)
            assertTrue(server.node(cleaned.item.id).trashedAt == null)
        }
    }

    /*
     * The sheet closes while the share waits at the vault's last gate (a family let go of, a key change): nothing is sent, and
     * the copy goes. Fails if the request counts as out before that gate: it would be sent after the sheet had gone, or the
     * copy kept as one that may have been shared.
     */
    @Test
    fun aSheetClosedAtTheLastGateSendsNothing() {
        val (phone, _, grace) = sharing()
        val cleaned = clean(phone, photo(phone))
        var open = true
        val gate = phone.vault.api.beforeWrite
        val checked = phone.vault.checkGrantee(grace)
        phone.vault.api.beforeWrite = { ws -> gate(ws); open = false }
        server.requests.clear()
        val said = runCatching {
            com.hushos.app.data.transfers.ImageClean.grant(cleaned, { open }) { onSend -> phone.vault.share(cleaned.item, checked, "viewer", cleaned.versionId, onSend) }
        }.exceptionOrNull()
        phone.vault.api.beforeWrite = gate
        assertTrue("$said", said is com.hushos.app.data.transfers.ImageClean.NotShared && said.stopped && said.copy == null)
        assertTrue("no share asked for", server.requests.none { it.startsWith("POST ") && it.endsWith("/shares") })
        assertFalse("the copy goes", runCatching { server.node(cleaned.item.id) }.isSuccess)
    }

    /*
     * The save run's record can't be let go of once the copy is in (a full disk): the copy is never handed over to share, and
     * goes by its version. Fails if the run is cancelled, which deletes it by its id, or it is shared with a record left that
     * the next launch deletes it by.
     */
    @Test
    fun aCopyWhoseRecordStaysGoesByItsVersionAndIsNeverShared() {
        val (phone, _, _) = sharing()
        val original = photo(phone)
        val rows = com.hushos.app.data.transfers.SaveRunJournal(java.io.File(org.robolectric.RuntimeEnvironment.getApplication().cacheDir, "clean-" + java.util.UUID.randomUUID()),
            com.hushos.app.data.transfers.SaveRunJournal.Epoch())
        // Every write that lets the run's row go (gone, or marked done) is refused.
        rows.fault = { written -> if (server.requests.any { it.endsWith("/complete") } && written.none { !it.done }) throw java.io.IOException("No space left on device") }
        server.requests.clear()
        val refused = runCatching { clean(phone, original, rows) }.exceptionOrNull()
        assertTrue("$refused", refused is com.hushos.app.data.transfers.ImageConvertRefused)
        val after = server.requests.dropWhile { !it.endsWith("/complete") }
        assertEquals("by its version, and nothing else", listOf(true), after.filter { it.startsWith("DELETE ") || it.contains("trash") }.map { it.contains("/while-only/") })
        assertEquals(listOf("Beach.jpg"), phone.vault.listChildren(family.rootId, family.workspaceId).map { it.name }.filter { it.startsWith("Beach") })
    }

    /*
     * What the guarded delete's answers come to, for a copy in a family folder and in My files alike: gone (deleted, trashed,
     * or not there any more, a lost answer asked again), kept for someone's change, or still there (a server from before,
     * which is never asked on the plain routes, not allowed, no answer). Fails if a copy still there is taken for gone, or an
     * older server's missing route sends the phone to the plain delete.
     */
    @Test
    fun theGuardedDeletesAnswersAreToldApart() {
        val (phone, _, _) = sharing()
        val mine = server.file(server.root, "Beach.jpg", "marker".toByteArray(), mime = "image/jpeg")
        val rows = listOf(phone.vault.listChildren(server.root).single { it.id == mine }, phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId })
        val served = server.extraRoutes
        var answer: Pair<Int, JSONObject> = 200 to JSONObject()
        var madeIn = ""
        server.extraRoutes = { method, segments, query, body ->
            if (method == "DELETE" && segments.getOrNull(3) == "while-only") {
                assertEquals("as it was made", listOf(madeIn, 1), listOf(body.getString("parentId"), body.getInt("metadataVersion")))
                answer
            }
            else served?.invoke(method, segments, query, body)
        }
        fun code(status: Int, code: String) = status to JSONObject().put("code", code).put("message", code)
        val expected = listOf(
            (200 to JSONObject().put("removed", "deleted")) to com.hushos.app.data.vault.CopyRemoval.REMOVED,
            (200 to JSONObject().put("removed", "trashed")) to com.hushos.app.data.vault.CopyRemoval.REMOVED,
            code(404, "not-found") to com.hushos.app.data.vault.CopyRemoval.REMOVED,
            code(409, "stale") to com.hushos.app.data.vault.CopyRemoval.CHANGED,
            (404 to JSONObject().put("message", "No such route")) to com.hushos.app.data.vault.CopyRemoval.LEFT,
            code(501, "unsupported") to com.hushos.app.data.vault.CopyRemoval.LEFT,
            code(403, "forbidden") to com.hushos.app.data.vault.CopyRemoval.LEFT,
            code(409, "rotating") to com.hushos.app.data.vault.CopyRemoval.LEFT,
            code(503, "unavailable") to com.hushos.app.data.vault.CopyRemoval.LEFT,
        )
        for (row in rows) for ((given, removal) in expected) {
            answer = given
            // Where it was saved into, whatever parent its row shows now.
            madeIn = java.util.UUID.randomUUID().toString()
            server.requests.clear()
            assertEquals("$given", removal, phone.vault.removeCopy(row, row.node.currentVersion!!.id, madeIn))
            assertTrue("$given: never the plain routes", server.requests.none { it.contains("trash") || (it.startsWith("DELETE ") && !it.contains("/while-only/")) })
        }
        // Landed, its answer lost: asked again, and gone is gone.
        server.extraRoutes = served
        var lost = false
        server.dropReply = { method, path -> (method == "DELETE" && path.contains("/while-only/") && !lost).also { if (it) lost = true } }
        assertEquals(com.hushos.app.data.vault.CopyRemoval.REMOVED, phone.vault.removeCopy(rows[0], rows[0].node.currentVersion!!.id, server.root))
        assertTrue(lost)
    }

    /*
     * The family lets only managers share now, and Maya isn't one any more: her phone hasn't checked it since, and a photo
     * cleaned or replaced for a share asks first. Refused in the server's own words. Fails if only what the phone last accepted
     * is asked: the original would be gone before the share is refused. No answer stops it too.
     */
    @Test
    fun whetherSharingIsStillAllowedIsAskedAfresh() {
        val (phone, file, _) = sharing()
        phone.vault.requireShareableNow(file)
        family.samKeepsSharingToManagers()
        assertTrue("what the phone knew", phone.vault.shareableAsFamily(file))
        assertEquals("Your family’s managers haven’t turned on sharing for you.", runCatching { phone.vault.requireShareableNow(file) }.exceptionOrNull()?.message)
        family.groupsFail = true
        assertTrue(runCatching { phone.vault.requireShareableNow(file) }.isFailure)
        family.groupsFail = false
    }

    /*
     * Leo has left and isn't marked left yet, and the server presents a list with a share he is said to have made since. A
     * family check keeps nothing of it, so the key change after he is marked left ends that share; someone who leaves between
     * the read and the second look at the member list is the same. Fails if the list is kept while the member list still has
     * him: his share, which an outsider may have made up with the server, would get the new key.
     */
    @Test
    fun aListReadWhileSomeoneHasLeftUnmarkedIsNeverTakenAsSeen() = leftUnmarked(meanwhile = false)

    @Test
    fun aListReadAsSomeoneLeavesIsNeverTakenAsSeen() = leftUnmarked(meanwhile = true)

    /*
     * Leo is let in again between the read and the second look: the second finds nobody missing, but the list was read while
     * he was out. Fails if only the look after the read counts.
     */
    @Test
    fun aListReadBeforeSomeoneWhoLeftIsBackIsNeverTakenAsSeen() {
        val (phone, _, grace) = sharing()
        val leo = server.another("leo@example.org", "Leo Lindqvist")
        family.samLetsIn(leo)
        accepted(phone)
        val (_, first, second) = twoFiles(phone)
        phone.vault.share(first, grace, "viewer")
        val leos = bobsShare(phone, leo, second.id)
        listedElsewhere(phone, entryFor(leos, second.id))
        family.leftUnmarked = setOf(leo.id.lowercase())
        server.beforeAnswer = { method, path -> if (method == "GET" && path.endsWith("/documents/$FAMILY_SHARES_KIND")) family.leftUnmarked = emptySet() }
        val view = accepted(phone)
        phone.sync.seeFamilyShares(family.groupId, view)
        server.beforeAnswer = null
        assertFalse("read while he was out", mark()!!.seen.any { com.hushos.core.shareRecordDigest(leos) in it.records.orEmpty() })
        // With nobody out, the same list is seen at the next check.
        family.leftUnmarked = emptySet()
        phone.sync.seeFamilyShares(family.groupId, view)
        assertTrue(mark()!!.seen.any { com.hushos.core.shareRecordDigest(leos) in it.records.orEmpty() })
    }

    /*
     * While Leo has left and isn't marked left, the server lists a share for him, and this phone shares something of its own:
     * it reads and signs that list, and a key change of another item walks over it. Once he is marked left, this phone's walk
     * ends that late share and carries the one it had seen while he was in. Fails if sharing (or a walk) counts the list it
     * read as seen: the late share would get the new key.
     */
    @Test
    fun sharingWhileSomeoneHasLeftUnmarkedNeverCountsTheirLateShareAsSeen() {
        val (phone, _, grace) = sharing()
        val leo = server.another("leo@example.org", "Leo Lindqvist")
        family.samLetsIn(leo)
        accepted(phone)
        val (_, first, second) = twoFiles(phone)
        val third = server.file(family.rootId, "Maps.txt", "marker-three".toByteArray())
        val maps = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == third }
        val template = phone.vault.share(maps, grace, "viewer")
        val early = bobsShare(phone, leo, first.id)
        listedElsewhere(phone, entryFor(early, first.id))
        phone.sync.seeFamilyShares(family.groupId, accepted(phone))

        family.leftUnmarked = setOf(leo.id.lowercase())
        val late = bobsShare(phone, leo, second.id)
        listedElsewhere(phone, entryFor(late, second.id))
        // Its own edit of the list, and a key change walked with a share of its own: both read it whole.
        val recipes = phone.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        phone.vault.share(recipes, grace, "viewer")
        server.rotationShares[third] = mutableListOf(rotating(template.share.id))
        assertEquals(Rekey.REKEYED, phone.vault.rekeyFamilyItem(family.workspaceId, third))
        assertEquals("the mark did move", family.documents.getValue(FAMILY_SHARES_KIND).first.toULong(), mark()!!.seen.last().listVersion)
        server.rotationShares.clear()

        family.replaceKeys(target = 5_000L, resealDocuments = true, leaving = leo)
        family.leftUnmarked = emptySet()
        accepted(phone)
        fun served(record: com.hushos.core.SignedShareRecord) = mutableListOf(rotating(template.share.id).put("id", java.util.UUID.randomUUID().toString()).put("record", recordJson(record)))
        server.rotationShares[first.id] = served(early)
        server.rotationShares[second.id] = served(late)
        val sent = carriedByNode()
        val run = family.run!!
        phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, run.first, run.second, run.third.toULong()))
        assertEquals("the one seen while he was in, and not the one since", listOf(1, 0), listOf(first.id, second.id).map(sent()::getValue))
    }

    /*
     * This phone's own edit moved its mark to the newest list without counting Bob's share on it as seen; the next family check,
     * at that same version, does. Fails if the check keeps the row as it was: what Bob shared would end when he is removed.
     */
    @Test
    fun aListSeenAfterThisPhoneMovedToItCountsWhole() {
        val (phone, file, grace) = sharing()
        val bob = bobIn(phone)
        phone.vault.share(file, grace, "viewer")
        val bobs = com.hushos.core.shareRecordDigest(bobsShare(phone, bob, family.rootId).also { listedElsewhere(phone, entryFor(it, family.rootId)) })
        phone.vault.share(file, grace, "editor")
        assertFalse("moved to, not seen", bobs in mark()!!.seen.last().records.orEmpty())
        val version = mark()!!.seen.last().listVersion
        phone.sync.seeFamilyShares(family.groupId, accepted(phone))
        assertEquals(version, mark()!!.seen.last().listVersion)
        assertEquals("the whole list", listed(phone).sorted(), mark()!!.seen.last().records)
        assertTrue(bobs in mark()!!.seen.last().records.orEmpty())
    }

    /* Bob's share listed and not seen by this phone yet, with the family check it is about to be seen by. */
    private fun unseen(): Triple<FamilyFixture.Phone, FakeDrive.Person, String> {
        val (phone, file, grace) = sharing()
        val bob = bobIn(phone)
        phone.vault.share(file, grace, "viewer")
        val bobs = bobsShare(phone, bob, family.rootId)
        listedElsewhere(phone, entryFor(bobs, family.rootId))
        return Triple(phone, bob, com.hushos.core.shareRecordDigest(bobs))
    }
    private fun saw(digest: String) = mark()!!.seen.any { digest in it.records.orEmpty() }

    /* Runs `change` once, as the family is asked for the second time in a look at its lists (after they were read). */
    private fun atTheSecondLook(change: () -> Unit) {
        var read = false
        var done = false
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path.endsWith("/documents/$FAMILY_SHARES_KIND")) read = true
            if (method == "GET" && path == "groups/${family.groupId}" && read && !done) { done = true; change() }
        }
    }

    /*
     * Bob leaves while the lists are read, and another sync on this phone accepts the member list marking him left before the
     * second look: the server's members and the newest list agree again, but the lists were read under the one before. Nothing
     * is kept. Fails if the second look goes by whatever list this phone has accepted by then.
     */
    @Test
    fun aListReadAsSomeoneIsMarkedLeftIsNeverTakenAsSeen() {
        val (phone, bob, digest) = unseen()
        val view = accepted(phone)
        atTheSecondLook { family.samMarksLeft(bob); accepted(phone) }
        assertEquals(Looked.CHANGED, phone.sync.seeFamilyShares(family.groupId, view))
        server.beforeAnswer = null
        assertFalse(saw(digest))
    }

    /*
     * Bob leaves, is marked left and is let in again, all while the lists are read: everyone is active and nobody is due, and
     * only the member list's version says the family didn't stand still. Fails if that isn't asked: what was listed for him
     * while he was out would count as seen while he was in.
     */
    @Test
    fun aListReadWhileSomeoneLeftAndCameBackIsNeverTakenAsSeen() {
        val (phone, bob, digest) = unseen()
        val view = accepted(phone)
        atTheSecondLook { family.samMarksLeft(bob); family.samLetsInAgain(bob) }
        assertEquals(Looked.CHANGED, phone.sync.seeFamilyShares(family.groupId, view))
        server.beforeAnswer = null
        assertFalse(saw(digest))
        // The check after it, of the family as it is now, sees the list.
        assertEquals(Looked.STOOD, phone.sync.seeFamilyShares(family.groupId, accepted(phone)))
        assertTrue(saw(digest))
    }

    /*
     * The list is checked under a member list newer than the one looked at (another sync accepted it as the list was read),
     * and the server goes on naming the old one: not kept. Nor is anything while the server names no member list at all. Fails
     * if a list counts whatever member list it was checked under, or an answer without one is taken for yes.
     */
    @Test
    fun onlyAListCheckedUnderTheMemberListLookedAtCounts() {
        val (phone, _, digest) = unseen()
        val view = accepted(phone)
        val served = server.extraRoutes
        var head: Int? = view.rosterVersion.toInt()
        var replayed = true
        server.extraRoutes = { method, segments, query, body ->
            served?.invoke(method, segments, query, body)?.also { (_, answer) ->
                if (replayed && method == "GET" && segments == listOf("groups", family.groupId)) if (head == null) answer.remove("head") else answer.getJSONObject("head").put("version", head)
            }
        }
        head = null
        assertEquals(Looked.UNKNOWN, phone.sync.seeFamilyShares(family.groupId, view))
        assertFalse("no head", saw(digest))
        head = view.rosterVersion.toInt()
        var moved = false
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path.endsWith("/documents/$FAMILY_SHARES_KIND") && !moved) { moved = true; replayed = false; family.samChangesTheList(); accepted(phone); replayed = true }
        }
        phone.sync.seeFamilyShares(family.groupId, view)
        server.beforeAnswer = null
        assertTrue(moved)
        assertFalse("checked under another list", saw(digest))
    }

    /*
     * The member list moves while a removal reads the lists: nothing was kept, so it goes round from the family as it is now,
     * and reads them again before it builds. Fails if it goes on over the list that moved: what Bob had shared would end.
     */
    @Test
    fun aRemovalWhoseFamilyChangedUnderItsReadReadsAgain() {
        val (phone, bob, digest) = unseen()
        atTheSecondLook { family.samChangesTheList() }
        assertEquals(RemovalEnd.Removed, remove(phone, bob))
        server.beforeAnswer = null
        val left = family.chain.size.toULong()
        assertTrue("seen under the list before he was removed", mark()!!.seen.any { it.rosterVersion < left && digest in it.records.orEmpty() })
    }

    /*
     * One folder's mark that can't be written (a full disk) costs that folder's alone: the others are kept, and the family
     * check or the removal goes on. Fails if the failure ends the rest, or reaches what asked.
     */
    @Test
    fun aMarkThatCantBeWrittenStopsNothing() {
        val kept = ArrayList<String>()
        val row = com.hushos.core.SeenList(1uL, 1uL, "d", listOf("r"))
        keepLists(linkedMapOf("a" to row, "b" to row, "c" to row)) { ws, _ -> if (ws == "b") throw java.io.IOException("No space left on device") else kept.add(ws) }
        assertEquals(listOf("a", "c"), kept)
        assertTrue("a session that ended is thrown on", runCatching { keepLists(mapOf("a" to row)) { _, _ -> throw com.hushos.app.data.drive.NotAuthenticated() } }.isFailure)
        // The real store, its file not replaceable: a removal goes on to its end.
        val (phone, bob, _) = unseen()
        val folder = java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER)
        val blocked = java.io.File(folder, "${family.member.id.lowercase()}_${family.workspaceId.lowercase()}.shares.next").also { assertTrue(it.mkdirs()) }
        assertEquals(Looked.STOOD, phone.sync.seeFamilyShares(family.groupId, accepted(phone)))
        assertEquals(RemovalEnd.Removed, remove(phone, bob))
        assertTrue(blocked.delete())
    }

    private fun leftUnmarked(meanwhile: Boolean) {
        val (phone, _, grace) = sharing()
        val leo = server.another("leo@example.org", "Leo Lindqvist")
        family.samLetsIn(leo)
        accepted(phone)
        val (_, first, second) = twoFiles(phone)
        val mine = phone.vault.share(first, grace, "viewer")
        val leos = bobsShare(phone, leo, second.id)
        listedElsewhere(phone, entryFor(leos, second.id))
        fun leaves() { family.leftUnmarked = setOf(leo.id.lowercase()) }
        if (!meanwhile) leaves()
        else server.beforeAnswer = { method, path -> if (method == "GET" && path.endsWith("/documents/$FAMILY_SHARES_KIND")) leaves() }
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "drive/workspaces/${family.workspaceId}/rekeys") 200 to JSONObject().put("nodes", JSONArray())
            else served?.invoke(method, segments, query, body)
        }
        phone.sync.seeFamilyShares(family.groupId, accepted(phone))
        com.hushos.app.data.FamilyWalkWork.run(org.robolectric.RuntimeEnvironment.getApplication(), phone.vault, stop = {})
        server.beforeAnswer = null
        assertFalse("not kept", mark()!!.seen.any { com.hushos.core.shareRecordDigest(leos) in it.records.orEmpty() })

        family.replaceKeys(resealDocuments = true, leaving = leo)
        family.leftUnmarked = emptySet()
        accepted(phone)
        server.rotationShares[first.id] = mutableListOf(rotating(mine.share.id))
        server.rotationShares[second.id] = mutableListOf(rotating(mine.share.id).put("id", java.util.UUID.randomUUID().toString()).put("record", recordJson(leos)))
        val sent = carriedByNode()
        val run = family.run!!
        phone.vault.walkFamilyFolder(WalkTarget(family.workspaceId, run.first, run.second, run.third.toULong()))
        assertEquals("Maya's carried, what came after Leo left ended", listOf(1, 0), listOf(first.id, second.id).map(sent()::getValue))
    }

    /*
     * A manager removes Bob while Leo has left and isn't marked left yet: Leo is marked left first, and nothing the folder
     * lists for him since is taken as seen while he was in; what Bob shared is. Fails if the lists are read before Leo is
     * marked left, or read and kept while he isn't.
     */
    @Test
    fun aRemovalMarksWhoeverLeftBeforeItReadsTheLists() {
        val (phone, file, grace) = sharing()
        val bob = bobIn(phone)
        val leo = server.another("leo@example.org", "Leo Lindqvist")
        family.samLetsIn(leo)
        accepted(phone)
        phone.vault.share(file, grace, "viewer")
        val leos = bobsShare(phone, leo, family.rootId)
        val bobs = bobsShare(phone, bob, file.id)
        listedElsewhere(phone, entryFor(leos, family.rootId))
        listedElsewhere(phone, entryFor(bobs, file.id).copy(nodeId = server.file(family.rootId, "Other.txt", "o".toByteArray())))
        family.leftUnmarked = setOf(leo.id.lowercase())
        family.dueMarkLeft = listOf(leo.id.lowercase())
        val active = family.chain.size.toULong()
        family.rotatingCalls.clear()
        assertEquals(RemovalEnd.Removed, remove(phone, bob))
        assertEquals(listOf("rosters", "remove"), family.rotatingCalls.map { it.first })
        val (then, after) = mark()!!.seen.partition { it.rosterVersion <= active }
        assertFalse("not while the member list had Leo", then.any { com.hushos.core.shareRecordDigest(leos) in it.records.orEmpty() })
        assertTrue("Bob's, while he was in", after.any { com.hushos.core.shareRecordDigest(bobs) in it.records.orEmpty() })
    }

    /*
     * Reading the lists takes so long that the hold lapses during it, and Bob lists a share then: the hold is placed again and
     * the lists read again, his share with them. Fails if one long read is trusted: the removal would end what he shared after it.
     */
    @Test
    fun listsReadPastTheHoldAreReadAgainUnderANewOne() {
        var clock = java.time.Instant.parse("2026-12-02T10:00:00Z")
        val (_, file, grace) = sharing()
        val phone = family.phone(now = { clock })
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val bob = bobIn(phone)
        phone.vault.share(file, grace, "viewer")
        val bobs = bobsShare(phone, bob, family.rootId)
        val confirmed = accepted(phone)
        val before = family.chain.size.toULong()
        var slow = true
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val answer = served?.invoke(method, segments, query, body)
            if (slow && family.holdsAsked.size >= 2 && method == "GET" && segments.lastOrNull() == FAMILY_SHARES_KIND) { slow = false; clock = clock.plusSeconds(16 * 60); lateEntry = entryFor(bobs, family.rootId) }
            answer
        }
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/hold")) lateEntry?.let { lateEntry = null; listedElsewhere(phone, it) } }
        assertEquals(RemovalEnd.Removed, phone.sync.removeMember(family.summary, bob.id.lowercase(), "Bob", confirmed.members.single { it.userId.equals(bob.id, ignoreCase = true) }))
        server.beforeAnswer = null
        assertFalse("the read was slow", slow)
        val row = mark()!!.seen.single { it.rosterVersion == before }
        assertTrue("read again under the new hold", com.hushos.core.shareRecordDigest(bobs) in row.records.orEmpty())
    }

    /*
     * The hold's answer takes so long to arrive that the hold may have run out by then: it is placed again before anything read
     * is trusted. Fails if its time is counted from the answer, when the server's began before that.
     */
    @Test
    fun aHoldIsCountedFromWhenItWasAsked() {
        var clock = java.time.Instant.parse("2026-12-02T10:00:00Z")
        sharing()
        val phone = family.phone(now = { clock })
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val bob = bobIn(phone)
        val confirmed = accepted(phone)
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/hold") && family.holdsAsked.size == 1) clock = clock.plusSeconds(16 * 60) }
        assertEquals(RemovalEnd.Removed, phone.sync.removeMember(family.summary, bob.id.lowercase(), "Bob", confirmed.members.single { it.userId.equals(bob.id, ignoreCase = true) }))
        server.beforeAnswer = null
        assertEquals("the first, the late one, and another for the lists", 3, family.holdsAsked.size)
    }

    /*
     * Every read of the lists outlasts its hold: Bob is removed all the same, and what he listed by then doesn't count as seen
     * while he was in. Fails if a slow server keeps him in the family, or a list he could write again by then vouches for itself.
     */
    @Test
    fun listsReadPastEveryHoldCountForNothingAndKeepNobodyIn() {
        var clock = java.time.Instant.parse("2026-12-02T10:00:00Z")
        val (_, file, grace) = sharing()
        val phone = family.phone(now = { clock })
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val bob = bobIn(phone)
        phone.vault.share(file, grace, "viewer")
        val bobs = bobsShare(phone, bob, family.rootId)
        val confirmed = accepted(phone)
        val before = family.chain.size.toULong()
        lateEntry = entryFor(bobs, family.rootId)
        val served = server.extraRoutes
        var reads = 0
        server.extraRoutes = { method, segments, query, body ->
            val answer = served?.invoke(method, segments, query, body)
            if (family.rotatingCalls.isEmpty() && family.holdsAsked.size >= 2 && method == "GET" && segments.lastOrNull() == FAMILY_SHARES_KIND) { reads++; clock = clock.plusSeconds(16 * 60) }
            answer
        }
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/hold")) lateEntry?.let { lateEntry = null; listedElsewhere(phone, it) } }
        family.rotatingCalls.clear()
        assertEquals(RemovalEnd.Removed, phone.sync.removeMember(family.summary, bob.id.lowercase(), "Bob", confirmed.members.single { it.userId.equals(bob.id, ignoreCase = true) }))
        server.beforeAnswer = null
        assertTrue("every read was slow: $reads", reads >= 3)
        assertEquals("the hold, then one before each read", 4, family.holdsAsked.size)
        assertFalse("nothing read past a hold counts", mark()?.seen.orEmpty().any { it.rosterVersion == before && com.hushos.core.shareRecordDigest(bobs) in it.records.orEmpty() })
    }
    @Volatile private var lateEntry: com.hushos.core.FamilyListEntry? = null

    private fun row(id: String, workspaceId: String) = JSONObject().put("id", id).put("workspaceId", workspaceId).put("nodeId", family.fileId)
        .put("createdAt", "2026-12-01T10:00:00.000Z").put("sharedBy", JSONObject().put("id", family.creator.id).put("name", "Sam Lindqvist").put("email", "sam@example.org"))
}
