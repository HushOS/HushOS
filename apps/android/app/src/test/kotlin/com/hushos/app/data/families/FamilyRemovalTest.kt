package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.ADD_LINKS_KIND
import com.hushos.app.data.drive.sync
import com.hushos.app.data.trust.lookup
import com.hushos.app.data.trust.theyMatch
import com.hushos.app.data.vault.ownIdentities
import com.hushos.core.AddLinksAt
import com.hushos.core.AddLinksRow
import com.hushos.core.AddLinksState
import com.hushos.core.GroupRole
import com.hushos.core.MemberStatus
import com.hushos.core.MembersRole
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.rosterParse
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/*
 * A manager's calls that give family folders new keys, on a phone (Android 5b; the web's removal.ts and outbox.ts): Remove
 * from family, marking the departed left, a folder's key replacement and Delete family folder, through the real Vault,
 * GroupsApi and the core's area ledger against FakeDrive serving rosters the core signs. Maya manages the Lindqvist family
 * and lets Grace in first; every call is the core's, kept before it is sent and sent again byte for byte, or rebuilt under
 * the same roster and keys when the server says a folder moved.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyRemovalTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    @Before
    fun signIn() {
        FamilyFixture.allowPatch()
        FamilyFixture.signIn(server, "family-removal-test")
        family = FamilyFixture(server)
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private val summary get() = family.summary
    private val graceId get() = server.grace.id.lowercase()
    private val mayaId get() = family.member.id.lowercase()
    private val samId get() = family.creator.id.lowercase()

    /* Maya's phone, the family as she manages it, and Grace let in by her: a member list of four. */
    private fun phone(folder: java.io.File? = null): FamilyFixture.Phone {
        if (folder == null) {
            family.storePin(family.pin(family.mayaManages()))
            family.waiting(server.grace, "grace@example.org", "Grace Hopper")
        }
        val phone = if (folder == null) family.phone() else family.phone(folder)
        assertTrue(phone.sync.sync(summary) is FamilyState.Accepted)
        if (folder == null) {
            assertEquals(LetIn.Landed, phone.sync.letIn(summary, family.pendingRows.map(PendingPerson::from).single()))
            family.callBodies.clear()
        }
        return phone
    }

    /* Maya takes managing from Sam, who keeps billing: she alone manages the family, under the new key that call brings. */
    private fun samStopsManaging(phone: FamilyFixture.Phone) =
        assertEquals(RoleEnd.Landed, phone.sync.changeRole(summary, samId, "Sam", MembersRole.TAKE))
    private fun view(phone: FamilyFixture.Phone) = (phone.sync.sync(summary) as FamilyState.Accepted).view
    private fun kept(phone: FamilyFixture.Phone) = phone.sync.outbox.list(family.member.id, family.groupId)
    /* Grace's entry as Maya's page shows it: the membership a removal is confirmed against. */
    private fun graceEntry(phone: FamilyFixture.Phone) = view(phone).members.single { it.userId.equals(graceId, ignoreCase = true) }
    private fun remove(phone: FamilyFixture.Phone, endsLapsed: List<String> = emptyList(), steps: MutableList<RemovalStep> = ArrayList()) =
        phone.sync.removeMember(summary, graceId, "Grace", graceEntry(phone), endsLapsed = endsLapsed) { steps.add(it) }
    /* What the kept calls left to say, each closed as it is read. */
    private fun said(phone: FamilyFixture.Phone) = phone.sync.keptEnds(family.groupId).mapNotNull { end ->
        phone.sync.dropKeptEnd(family.groupId, end.outboxId)
        end.notice(summary.name) { null }
    }
    private fun bodies(kind: String) = family.rotatingCalls.filter { it.first == kind }.map { JSONObject(it.second) }
    private fun roster(body: JSONObject) = rosterParse(base64urlDecode(body.getJSONObject("roster").getString("statement")))
    private fun rotation(body: JSONObject) = (body.optJSONArray("rotations")?.getJSONObject(0) ?: body.getJSONObject("rotation"))
    private fun grantees(body: JSONObject): Set<String> = body.optJSONArray("grants")?.let { list ->
        (0 until list.length()).map { list.getJSONObject(it).getString("granteeUserId").lowercase() }.toSet()
    }.orEmpty()
    /* Someone left before the call was answered: it is refused, and route 3 lists them from then on. */
    private fun leftDue(userId: String): Pair<Int, JSONObject> {
        family.dueMarkLeft = listOf(userId)
        return refuse("left-due", JSONObject().put("userIds", JSONArray().put(userId)))
    }

    private fun refuse(code: String, data: JSONObject = JSONObject()) = 409 to JSONObject().put("code", code).put("message", "Refused.").put("data", data)

    /*
     * Remove from family: the hold first, then one call that marks Grace left, gives the family folder new keys (granted
     * to Sam and Maya, never Grace; Maya's self-grant of the new key), and the phone then opens the folder at its new key.
     * Fails if the person removed is granted the new key, or the folder is left on the key they hold.
     */
    @Test
    fun aRemovalRotatesTheFolderAndGrantsTheNewKeyOnlyToThoseWhoStay() {
        val phone = phone()
        val steps = ArrayList<RemovalStep>()
        assertEquals(RemovalEnd.Removed, remove(phone, steps = steps))
        assertEquals(listOf(RemovalStep.HOLD, RemovalStep.REMOVE), steps)
        val body = bodies("remove").single()
        assertEquals(setOf(samId, mayaId), grantees(body))
        val wire = rotation(body)
        assertEquals(family.workspaceId, wire.getString("workspaceId"))
        assertEquals(2, wire.getInt("toVersion"))
        assertEquals(2, wire.getJSONObject("selfGrant").getInt("workspaceKeyVersion"))
        val left = roster(body).members.single { it.userId == graceId }
        assertEquals(MemberStatus.LEFT, left.status)
        val now = view(phone)
        assertFalse(now.members.any { it.userId.equals(graceId, ignoreCase = true) })
        assertTrue("the folder opens at its new key", now.areas.single().opened && now.areas.single().rootListed)
        assertTrue(kept(phone).isEmpty())
    }

    /*
     * The hold comes before anything is gathered or sent, and is placed again right before the folders are read. Fails if
     * the person could still draw an epoch or start a walk while the removal is built.
     */
    @Test
    fun theHoldIsPlacedBeforeTheFoldersAreRead() {
        val phone = phone()
        server.requests.clear()
        family.asked.clear()
        assertEquals(RemovalEnd.Removed, remove(phone))
        val order = family.asked.filter { it.endsWith("/hold") || it.endsWith("/root") || it.endsWith("/remove") }
        assertTrue(order.toString(), order.first().endsWith("/hold"))
        val lastHold = order.indexOfLast { it.endsWith("/hold") }
        assertTrue(order.toString(), lastHold < order.indexOfFirst { it.endsWith("/root") })
        assertEquals(listOf(graceId, graceId), family.holdsAsked)
    }

    /*
     * Someone else holds Maya (route 27 answers `held`): nothing is gathered, signed or sent, and the holder is named only
     * as route 3 names them. Fails if a removal goes on, or blames a guess.
     */
    @Test
    fun aHeldManagerSendsNothingAndNamesOnlyWhomRouteThreeNames() {
        val phone = phone()
        family.holdAnswer = refuse("held")
        family.holdRows.add(JSONObject().put("userId", mayaId).put("heldBy", samId).put("expiresAt", "2026-11-03T12:00:00.000Z"))
        assertEquals(RemovalEnd.Held(samId, targetManages = false), remove(phone))
        assertTrue(family.rotatingCalls.isEmpty())
        assertTrue(kept(phone).isEmpty())
        family.holdRows.clear()
        assertEquals(RemovalEnd.Held(null, targetManages = false), remove(phone))
    }

    /*
     * A plan Grace pays for that gives nothing ends with her removal: asked first, before any hold; once confirmed by id,
     * the removal goes on and carries what was confirmed. Fails if a plan is ended unasked, or a hold placed before asking.
     */
    @Test
    fun aLapsedPlanIsAskedAboutBeforeAnythingChanges() {
        val phone = phone()
        family.previewPlans = JSONArray().put(JSONObject().put("id", "plan-1").put("name", "Family Pro (monthly)").put("standing", "paused"))
        val asked = remove(phone)
        assertEquals(listOf(FamilyLapsedPlan("plan-1", "Family Pro (monthly)", true)), (asked as RemovalEnd.EndsLapsed).plans)
        assertTrue(family.holdsAsked.isEmpty())
        assertTrue(family.rotatingCalls.isEmpty())
        assertEquals(RemovalEnd.Removed, remove(phone, endsLapsed = listOf("plan-1")))
        assertEquals("plan-1", bodies("remove").single().getJSONArray("endsLapsed").getString(0))
    }

    /*
     * No answer three times: kept. Pressed again: the kept removal goes again, byte for byte, and lands; nothing new is
     * signed. Fails if a second removal (with its own new keys) is built beside one that may still land.
     */
    @Test
    fun pressingAgainWhileUnansweredSendsTheKeptRemoval() {
        val phone = phone()
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(phone) is RemovalEnd.Pending)
        assertEquals(1, kept(phone).size)
        assertEquals(RemovalEnd.Removed, remove(phone))
        assertEquals("the dialog says it", emptyList<String>(), said(phone))
        assertEquals(4, family.rotatingCalls.size)
        assertEquals(1, family.rotatingCalls.map { it.second }.toSet().size)
    }

    /*
     * Kept unanswered, the app killed; on relaunch the kept removal is sent as it was, and said once. Fails if a kept removal
     * is lost or re-signed, or the manager never hears that she's out.
     */
    @Test
    fun aKeptRemovalSurvivesAKillAndARelaunch() {
        val first = phone()
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        val next = phone(first.folder)
        assertEquals(listOf(CallEnd.Landed), next.sync.resumeOutbox(summary).values.toList())
        assertEquals(1, family.rotatingCalls.map { it.second }.toSet().size)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
        assertEquals(listOf("Grace is no longer in ${summary.name}."), said(next))
        assertEquals(emptyList<String>(), said(next))
    }

    /*
     * `epoch-stale`: the folder is gathered again and the call's rotation made again under a new target, with the very
     * same roster, grants and self-grant (the same keys), kept, then sent. Fails if the bytes are only resent (refused
     * forever), or the call is signed again with new keys.
     */
    @Test
    fun anOvertakenEpochRebuildsTheRotationUnderTheSameRosterAndKeys() {
        val phone = phone()
        family.rotatingAnswers.add { _, _ -> refuse("epoch-stale") }
        assertEquals(RemovalEnd.Removed, remove(phone))
        val (first, second) = bodies("remove")
        assertEquals(first.getJSONObject("roster").toString(), second.getJSONObject("roster").toString())
        assertEquals(first.getJSONArray("grants").toString(), second.getJSONArray("grants").toString())
        assertEquals(rotation(first).getJSONObject("selfGrant").toString(), rotation(second).getJSONObject("selfGrant").toString())
        assertNotEquals(rotation(first).getLong("targetEpoch"), rotation(second).getLong("targetEpoch"))
    }

    /*
     * `document-stale`: a member wrote the folder's tags after it was read; the named document is read again and sealed for
     * its next version under the same new key. Fails if a stale document is resent (refused forever) or left out.
     */
    @Test
    fun aStaleDocumentIsReadAgainAndSealedForItsNextVersion() {
        val phone = phone()
        family.documents["tags"] = 1 to com.hushos.core.base64urlEncode(ByteArray(80) { 7 })
        family.rotatingAnswers.add { _, _ ->
            family.documents["tags"] = 2 to com.hushos.core.base64urlEncode(ByteArray(80) { 8 })
            refuse("document-stale", JSONObject().put("workspaceId", family.workspaceId).put("kind", "tags")
                .put("stale", JSONArray().put(JSONObject().put("workspaceId", family.workspaceId).put("kind", "tags"))))
        }
        // The tags this phone was served never open (junk): read again once, then carried on empty, and said.
        assertEquals(RemovalEnd.Removed, remove(phone))
        assertEquals(listOf(clearedWords("tags")), phone.sync.takeCleared(family.groupId))
        val (first, second) = bodies("remove")
        assertEquals(1, rotation(first).getJSONArray("documents").getJSONObject(0).getInt("version"))
        assertEquals(2, rotation(second).getJSONArray("documents").getJSONObject(0).getInt("version"))
        assertEquals(first.getJSONObject("roster").toString(), second.getJSONObject("roster").toString())
        assertEquals(3, family.documents.getValue("tags").first)
    }

    /* The folder's list of its links for adding files goes with its new keys, also in a call built again. */
    @Test
    fun theFoldersLinksGoWithItsNewKeys() {
        val phone = phone()
        family.documents[ADD_LINKS_KIND] = 3 to linksSealed(3)
        family.rotatingAnswers.add { _, _ -> refuse("epoch-stale") }
        assertEquals(RemovalEnd.Removed, remove(phone))
        assertEquals(2, bodies("remove").size)
        assertEquals(4uL to AddLinksState.LATER, linksNow(phone))
    }

    /* A list a later app wrote: read as that, it can be told from the empty one a key change puts in another's place. */
    private fun linksSealed(version: Int) = family.sealedDocument(ADD_LINKS_KIND, version, """{"format":2}""")

    /* The list as the server has it now, read with the folder's newest key. */
    private fun linksNow(phone: FamilyFixture.Phone): Pair<ULong, AddLinksState> {
        view(phone)
        val (version, envelope) = family.documents.getValue(ADD_LINKS_KIND)
        return version.toULong() to phone.vault.areaLedger.addLinksRead(AddLinksAt(family.workspaceId, AddLinksRow(version.toULong(), 2uL, envelope), 0uL)).state
    }

    /*
     * A list of links read for a key change counts as read, though the change didn't land and the app was closed since: only
     * that one or a newer one is carried on. Nobody is told of the other, as the links come back by themselves.
     */
    @Test
    fun anOlderListOfLinksIsNotCarriedOnAfterARelaunch() {
        val first = phone()
        family.documents[ADD_LINKS_KIND] = 3 to linksSealed(3)
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        assertEquals(3uL, first.vault.linksSeen.read(family.member.id, family.workspaceId))
        family.documents[ADD_LINKS_KIND] = 2 to linksSealed(2)
        family.rotatingAnswers.add { _, _ -> refuse("epoch-stale") }
        val next = phone(first.folder)
        assertEquals(listOf(CallEnd.Landed), next.sync.resumeOutbox(summary).values.toList())
        assertEquals(3uL to AddLinksState.HERE, linksNow(next))
        assertTrue(next.sync.takeCleared(family.groupId).isEmpty())
    }

    /*
     * 409 `left-due`: Ada left and isn't marked left yet. The phone marks her left first (route 7, the folder rotated),
     * then builds the removal again over that and it lands. Fails if the removal stops at left-due, or marks someone else.
     */
    @Test
    fun leftDueIsFinishedOnThePhoneThenTheRemovalGoesOn() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.waiting(ada, "ada@example.org", "Ada Lovelace")
        assertEquals(LetIn.Landed, phone.sync.letIn(summary, family.pendingRows.map(PendingPerson::from).single()))
        val adaId = ada.id.lowercase()
        family.rotatingAnswers.add { _, _ -> leftDue(adaId) }
        assertEquals(RemovalEnd.Removed, remove(phone))
        assertEquals(listOf("remove", "rosters", "remove"), family.rotatingCalls.map { it.first })
        val marked = roster(bodies("rosters").single())
        assertEquals(MemberStatus.LEFT, marked.members.single { it.userId == adaId }.status)
        assertEquals(MemberStatus.ACTIVE, marked.members.single { it.userId == graceId }.status)
        val members = view(phone).members.map { it.userId.lowercase() }
        assertFalse(adaId in members || graceId in members)
    }

    /*
     * Route 3 says Grace left and isn't marked left: a manager's phone marks her left at the next open, every folder
     * rotated, and nothing is due after. Fails if a phone leaves the family blocked until someone opens the web.
     */
    @Test
    fun aManagersPhoneMarksTheDepartedLeftAtTheNextOpen() {
        val phone = phone()
        family.dueMarkLeft = listOf(graceId)
        val done = phone.sync.runDue(summary)
        assertTrue(done.markedLeft)
        val body = bodies("rosters").single()
        assertEquals(MemberStatus.LEFT, roster(body).members.single { it.userId == graceId }.status)
        assertEquals(setOf(samId, mayaId), grantees(body))
        assertTrue(family.dueMarkLeft.isEmpty())
        assertEquals(DueDone(), phone.sync.runDue(summary))
    }

    /*
     * Grace replaced her keys on another device: a manager's phone takes them into the member list at the next open, along
     * the link her old keys signed, and gives her every folder's key under them; nobody else gets anything, and no folder new
     * keys. Fails if she is left out of the family's folders until somebody opens the web, or her old keys stay on the list.
     */
    @Test
    fun aManagersPhoneTakesAMembersNewKeysAtTheNextOpen() {
        val phone = phone()
        family.graceReplacesHerKeys()
        val done = phone.sync.runDue(summary)
        assertTrue(done.tookKeys)
        val body = bodies("rosters").single()
        val entry = roster(body).members.single { it.userId == graceId }
        assertEquals(server.grace.keys.signingPublicKey, entry.signingPublicKey)
        assertEquals(MemberStatus.ACTIVE, entry.status)
        assertEquals(setOf(graceId), grantees(body))
        assertEquals(server.grace.keys.keyVersion.toLong(), body.getJSONArray("grants").getJSONObject(0).getLong("granteeKeyVersion"))
        assertFalse(body.has("rotations"))
        assertFalse("she doesn’t manage the family", body.has("seals"))
        assertEquals(DueDone(), phone.sync.runDue(summary))
    }

    /*
     * Grace manages the family too: the call that puts her new keys on the list has the family's key sealed to them. Fails if
     * a manager who replaced their keys holds no seal under them.
     */
    @Test
    fun aManagersNewKeysGetTheFamilysKey() {
        val phone = phone()
        family.samContinuesWith(server.grace, listOf(GroupRole.MEMBERS))
        family.graceReplacesHerKeys()
        assertTrue(phone.sync.runDue(summary).tookKeys)
        val seals = bodies("rosters").single().getJSONArray("seals")
        assertEquals(1, seals.length())
        assertEquals(graceId, seals.getJSONObject(0).getString("holderUserId"))
        assertEquals(server.grace.keys.keyVersion.toLong(), seals.getJSONObject(0).getLong("holderKeyVersion"))
    }

    /*
     * Grace, a manager, left, and Maya has new keys of her own: her phone marks Grace left and takes Maya's keys on one member
     * list, with a new family key sealed to them, and the folder opens after. Fails if the phone can't sign that list, the
     * folder's new key goes to Maya's old keys, or the family's key is sealed to her a second time.
     */
    @Test
    fun aDepartureAndTheManagersOwnNewKeysAreOneMemberList() {
        phone()
        family.samContinuesWith(server.grace, listOf(GroupRole.MEMBERS))
        family.mayaReplacedHerKeys()
        family.dueMarkLeft = listOf(graceId)
        val phone = family.phone()
        assertTrue(phone.sync.runDue(summary).markedLeft)
        val body = bodies("rosters").single()
        val members = roster(body).members
        assertEquals(MemberStatus.LEFT, members.single { it.userId == graceId }.status)
        assertEquals(server.me.keys.signingPublicKey, members.single { it.userId == mayaId }.signingPublicKey)
        assertEquals(setOf(samId, mayaId), grantees(body))
        assertTrue(body.has("succession"))
        val seals = body.getJSONArray("seals")
        assertEquals("sealed once to each who manages it", listOf(samId, mayaId).sorted(), (0 until seals.length()).map { seals.getJSONObject(it).getString("holderUserId").lowercase() }.sorted())
        val now = view(phone)
        assertTrue("the folder opens at its new key", now.areas.single().opened && now.areas.single().rootListed)
        assertEquals(DueDone(), phone.sync.runDue(summary))
    }

    /*
     * Maya's keys were replaced on another device while this phone stayed unlocked with the earlier ones: it opens the new
     * ones and takes them into the member list. Fails if it signs with what it had open, or needs unlocking again.
     */
    @Test
    fun anOpenPhoneTakesTheAccountsOwnNewKeys() {
        val phone = phone()
        family.mayaReplacedHerKeys()
        assertTrue(phone.sync.runDue(summary).tookKeys)
        assertEquals(server.me.keys.signingPublicKey, roster(bodies("rosters").single()).members.single { it.userId == mayaId }.signingPublicKey)
        assertTrue(view(phone).areas.single().opened)
        assertEquals(DueDone(), phone.sync.runDue(summary))
    }

    /*
     * Maya's own new keys, and the question for the ones before them fails: no answer, a server error, or a page that isn't
     * HushOS's (a Wi-Fi's). Nothing is sent, and the check after the server is back takes the keys. Fails if any of these is
     * read as "there were none", or is still remembered as that once the server answers.
     */
    private fun earlierKeysAsked(answer: () -> Pair<Int, JSONObject>) {
        phone()
        family.mayaReplacedHerKeys()
        val phone = family.phone()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("auth", "identity", "history")) answer() else served?.invoke(method, segments, query, body)
        }
        assertFalse("checked without them", phone.sync.sync(summary) is FamilyState.Accepted)
        runCatching { phone.sync.runDue(summary) }
        assertTrue(bodies("rosters").isEmpty())
        server.extraRoutes = served
        assertTrue(view(phone).let { it.areas.single().opened && !it.ownEntryWrong })
        assertTrue(phone.sync.runDue(summary).tookKeys)
        assertEquals(server.me.keys.signingPublicKey, roster(bodies("rosters").single()).members.single { it.userId == mayaId }.signingPublicKey)
        assertFalse(view(phone).ownEntryWrong)
    }
    @Test fun earlierKeysWaitForTheConnection() = earlierKeysAsked { throw java.io.IOException("lost") }
    @Test fun earlierKeysWaitForTheServer() = earlierKeysAsked { 503 to JSONObject() }
    @Test fun earlierKeysAreNeverNoneForAnotherPage() = earlierKeysAsked { 200 to JSONObject() }

    /*
     * An earlier key of Maya's comes back damaged once, and opens the next time: the family opens as before, and its page
     * says nothing is wrong, then and after the app is started again. Fails if a look at the member list without that key
     * leaves this phone saying that the list has her account wrong.
     */
    @Test
    fun anEarlierKeyDamagedOnceLeavesNothingBehind() {
        phone()
        family.mayaReplacedHerKeys()
        val phone = family.phone()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            // Sealed under another account key: well formed, and not hers to open.
            if (method == "GET" && segments == listOf("auth", "identity", "history")) 200 to JSONObject().put("identities", org.json.JSONArray().put(
                com.hushos.app.data.account.Auth.json(com.hushos.core.identityCreate(server.userId, com.hushos.core.randomBytes(32u), 1uL))))
            else served?.invoke(method, segments, query, body)
        }
        phone.sync.sync(summary)
        server.extraRoutes = served
        assertTrue(view(phone).areas.single().opened)
        val wrong = listOf(view(phone).ownEntryWrong, view(family.phone(phone.folder)).ownEntryWrong)
        assertEquals("the list is said to have her account wrong, now and after a restart", listOf(false, false), wrong)
    }

    /*
     * The same damaged key in every answer: the family's page says that part of the account couldn't be opened, from the
     * second answer on, in words of ours both times. Fails if it shows the core's sentence, or keeps saying to try again.
     */
    @Test
    fun aFamilySaysWhenPartOfTheAccountStaysShut() {
        phone()
        family.mayaReplacedHerKeys()
        val phone = family.phone()
        val damaged = JSONObject().put("identities", org.json.JSONArray().put(
            com.hushos.app.data.account.Auth.json(com.hushos.core.identityCreate(server.userId, com.hushos.core.randomBytes(32u), 1uL))))
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("auth", "identity", "history")) 200 to damaged else served?.invoke(method, segments, query, body)
        }
        fun said() = (phone.sync.sync(summary) as FamilyState.Failed).words
        assertEquals("Something went wrong. Try again.", said())
        assertEquals("Part of your account couldn’t be opened. If this stays, contact support.", said())
    }

    /*
     * Maya, who manages the family alone, upgraded to version 3 keys: her phone puts them on the list at the next open, and
     * the family's own key changes to the larger size right after, with no list of its own and no folder's keys replaced;
     * the change after it is signed with that key. Fails if the key stays small, or a second one is made.
     */
    @Test
    fun theFamilysKeyGrowsOnceItsManagerHasUpgraded() {
        samStopsManaging(phone())
        family.callBodies.clear()
        family.rotatingCalls.clear()
        family.mayaUpgraded()
        val phone = family.phone()
        val done = phone.sync.runDue(summary)
        assertTrue(done.tookKeys && done.largerKey)
        assertEquals(listOf("rosters"), family.rotatingCalls.map { it.first })
        val sent = family.keySuccessions.single()
        assertEquals(setOf("expectedRevision", "succession", "seals"), sent.keys().asSequence().toSet())
        assertEquals(mayaId, sent.getJSONArray("seals").getJSONObject(0).getString("holderUserId"))
        assertEquals("an ML-DSA-87 key", 2592, base64urlDecode(family.creatorChain().groupKey().mlDsaPublicKey).size)
        assertFalse(phone.sync.largerKeyDue(view(phone)))
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
        assertEquals(com.hushos.core.SharingPolicy.EVERYONE, family.creatorChain().policies().sharing)
        assertEquals(1, family.keySuccessions.size)
    }

    /*
     * Sam manages the family too, still on version 2 keys: its key changes all the same, and he gets it under the keys he has.
     * An answer without his keys changes nothing, and it is tried again. Fails if his not opening HushOS keeps the family's key
     * small, or he is left without it.
     */
    @Test
    fun aManagerWhoHasntUpgradedGetsTheLargerKeyToo() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        family.samsRowUnread = true
        // Sam's keys couldn't be had: nothing is made around him.
        assertThrows(FamilyFailure::class.java) { phone.sync.runDue(summary) }
        assertTrue(family.keySuccessions.isEmpty())
        family.samsRowUnread = false
        assertNull(phone.sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        assertTrue(phone.sync.largerKeyDue(view(phone)))
        // Not while a folder's key change is running.
        val running = com.hushos.app.data.families.SpaceRotation("run", family.rootId, 100uL)
        assertFalse(phone.sync.largerKeyDue(view(phone).let { it.copy(areas = it.areas.map { area -> area.copy(rotation = running) }) }))
        val other = family.phone()
        view(other)
        assertTrue(phone.sync.runDue(summary).largerKey)
        val seals = family.keySuccessions.single().getJSONArray("seals")
        assertEquals(setOf(mayaId.lowercase(), samId.lowercase()), (0 until seals.length()).map { seals.getJSONObject(it).getString("holderUserId").lowercase() }.toSet())
        // Another phone of hers, on the way to make one as well, sees it was changed since and makes none.
        assertFalse(other.sync.openGroupKey(family.groupId, other.sync.fetchIdentities(family.groupId)))
        assertEquals(LargerKey.WAITS, other.sync.takeLargerKey(summary))
        assertFalse(other.sync.largerKeyDue(view(other)))
        assertEquals(1, family.keySuccessions.size)
    }

    /*
     * The answer to the family key's own change says this account isn't in the family any more: what was opened of it goes at
     * once. Fails if that waits for another answer to say so.
     */
    @Test
    fun aRemovalToldByTheFamilyKeysOwnChangeIsTaken() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.lastOrNull() == "key-successions") 404 to JSONObject().put("code", "not-member").put("message", "You are not in this group.")
            else served?.invoke(method, segments, query, body)
        }
        assertFalse(phone.sync.runDue(summary).largerKey)
        assertNull(phone.sync.acceptedChain(family.groupId))
    }

    /*
     * Grace upgraded, and Maya changes who may share before anything put Grace's keys on the list: they go on first, by a
     * list of their own, and the change over it. Fails if the change is made around them.
     */
    @Test
    fun aChangeListsNewKeysFirst() {
        val phone = phone()
        family.graceUpgrades()
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
        val lists = bodies("rosters").map { body -> roster(body).members.single { it.userId == graceId }.keyVersion to roster(body).policies.isNotEmpty() }
        val now = server.grace.keys.keyVersion
        assertEquals("her keys, then the setting", listOf(now to false, now to true), lists)
        assertTrue(kept(phone).isEmpty())
    }

    /* Nothing of Grace's can go on: the change is made over the list there is, once. Fails if it never lands, or tries for ever. */
    @Test
    fun aChangeGoesOnBesideKeysNoLinkLeadsTo() {
        val phone = phone()
        family.graceStartsOver()
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
        assertEquals(1, bodies("rosters").size)
        assertEquals(setOf(graceId), phone.sync.unlinkedKeys[summary.id]?.keys)
    }

    /*
     * Maya invites somebody just after her upgrade: her keys go on the list first, since an invitation counts under the
     * keys it names. Fails if it can't be signed, or is signed with keys the list doesn't name.
     */
    @Test
    fun anInvitationWaitsForOnesOwnNewKeys() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        phone.sync.invite(summary, "ada@example.org", true)
        assertEquals(server.me.keys.keyVersion, roster(bodies("rosters").single()).members.single { it.userId == mayaId }.keyVersion)
        assertEquals("ada@example.org", family.invites.single().getString("email"))
    }

    /*
     * Maya replaced her keys on another device while this phone was open, and invites somebody here. Fails if the phone still
     * goes by the keys it had: the invitation is refused, and her new ones never go on the list.
     */
    @Test
    fun anInvitationFromAPhoneLeftOpenGoesByTheKeysReplacedElsewhere() {
        val phone = phone()
        family.mayaReplacedHerKeys()
        phone.sync.invite(summary, "ada@example.org", true)
        assertEquals(server.me.keys.keyVersion, roster(bodies("rosters").single()).members.single { it.userId == mayaId }.keyVersion)
        assertEquals("ada@example.org", family.invites.single().getString("email"))
    }

    /*
     * Everyone's new keys have to go on the list at once, Maya's own among them, and no link leads to Grace's, who is owed
     * nothing: every change says that Grace's come first, and nothing is kept. Fails if one is refused without saying why, or
     * tried over and over.
     */
    @Test
    fun whereEveryonesKeysGoAtOnceOneWithoutALinkIsSaidFirst() {
        val phone = phone()
        family.graceStartsOver()
        phone.sync.runDue(summary)
        family.mayaUpgraded()
        // One folder and two people never are too many for the core: the limit here is the app's alone.
        phone.sync.grantsPerCall = 0
        family.callBodies.clear()
        val first = accountChanged("Grace")
        assertEquals(PolicyEnd.Refused(first), phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
        assertEquals(first, assertThrows(FamilyFailure::class.java) { phone.sync.invite(summary, "ada@example.org", true) }.message)
        val sam = view(phone).members.single { it.userId.equals(samId, ignoreCase = true) }
        val removed = phone.sync.removeMember(summary, samId, "Sam", sam, demoteFirst = true, names = { "Grace" })
        assertEquals(RemovalEnd.Failed(first), removed)
        assertTrue(kept(phone).isEmpty() && bodies("rosters").isEmpty() && family.invites.isEmpty())
        assertTrue(phone.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
    }

    /*
     * The same, and the one being removed has new keys: they'd have to go on the list with everyone's, which the removal holds
     * up. It ends with words, and goes through once the next check has listed them. Fails if it waits for ever.
     */
    @Test
    fun theRemovalOfSomebodyWhoseKeysGoWithEveryonesEndsWithWords() {
        phone().sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT)
        family.mayaUpgraded()
        family.graceUpgrades()
        val phone = family.phone()
        val held = phone.sync.grantsPerCall
        phone.sync.grantsPerCall = 0
        fun remove() = phone.sync.removeMember(summary, graceId, "Grace", view(phone).members.single { it.userId.equals(graceId, ignoreCase = true) }, demoteFirst = true)
        assertEquals(RemovalEnd.Failed("Something went wrong. Try again in a moment."), remove())
        assertTrue(phone.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
        phone.sync.runDue(summary)
        phone.sync.grantsPerCall = held
        assertEquals(RemovalEnd.Removed, remove())
    }

    /* Grace is owed a folder's key, and the server takes no member list until she has it. */
    private fun graceIsOwed() {
        family.asksGrants = true
        family.dueGrants = listOf(family.workspaceId to graceId.lowercase())
        family.callBodies.clear()
        family.rotatingCalls.clear()
    }

    /*
     * Grace is owed a folder's key, and she and Maya have upgraded since: her key can be sealed to the listed keys alone, so
     * hers go on the list in the same call as Maya's. Fails if a list without her is kept, which can't land and holds up every
     * change after it.
     */
    @Test
    fun whoeverIsOwedAKeyGoesOnTheListWithTheOneWhoInvites() {
        phone()
        family.graceUpgrades()
        family.mayaUpgraded()
        val phone = family.phone()
        graceIsOwed()
        phone.sync.invite(summary, "ada@example.org", true)
        val listed = roster(bodies("rosters").single()).members.associate { it.userId to it.keyVersion }
        assertEquals(server.me.keys.keyVersion to server.grace.keys.keyVersion, listed[mayaId] to listed[graceId])
        assertEquals(1, family.invites.size)
        assertTrue(kept(phone).isEmpty())
    }

    /*
     * The same, with no link to Grace's keys: nothing is kept that can't land, and Continue is offered. Fails if Maya's own
     * keys are signed onto a list the server would never take.
     */
    @Test
    fun nothingIsKeptWhileAKeyIsOwedToSomebodyNoLinkLeadsTo() {
        phone()
        family.graceStartsOver()
        family.mayaUpgraded()
        val phone = family.phone()
        graceIsOwed()
        // The second time as well, where it is known by then.
        repeat(2) {
            val said = assertThrows(FamilyFailure::class.java) { phone.sync.invite(summary, "ada@example.org", true) }
            assertEquals(accountChanged("Grace"), said.message)
            assertEquals(PolicyEnd.Refused(accountChanged("Grace")), phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
            assertTrue(bodies("rosters").isEmpty() && kept(phone).isEmpty())
        }
        assertEquals(setOf(graceId), phone.sync.accountsChanged(summary.id))
        // The page offers it: no notice comes with every check.
        assertEquals(emptyList<String>(), phone.sync.runDue(summary).said)
    }

    /*
     * Grace is owed a folder's key and only Continue takes her new keys in: another change says so and isn't kept, the first
     * time and once it is known, and a removal that has to take somebody's managing first ends with it. Continue then lands.
     * Fails if one is kept that the server never takes, which holds up Continue as well.
     */
    @Test
    fun nothingIsKeptThatWaitsForContinue() {
        val phone = phone()
        family.graceStartsOver()
        graceIsOwed()
        val words = accountChanged("Grace")
        repeat(2) {
            assertEquals(PolicyEnd.Refused(words), phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
            assertTrue(kept(phone).isEmpty())
        }
        val sam = view(phone).members.single { it.userId.equals(samId, ignoreCase = true) }
        assertEquals(RemovalEnd.Failed(words), phone.sync.removeMember(summary, samId, "Sam", sam, demoteFirst = true))
        assertTrue(bodies("rosters").isEmpty() && family.rotatingCalls.isEmpty() && family.callBodies.isEmpty())
        // Kept from before, it isn't gone on with at every look either.
        goesOnToAnEnd(phone, sam)
        val back = FamilyMemberRef(graceId.lowercase(), "grace@example.org", "Grace Hopper")
        assertTrue(phone.sync.letBackIn(summary, listOf(back)) is LetBackIn.Landed)
    }

    /*
     * The same removal by an account that upgraded too: its own keys can't go on the list before Grace's, so it ends with the
     * same words. Fails if it waits for something that never comes by itself.
     */
    @Test
    fun aRemovalEndsWhereOnesOwnKeysWaitForContinue() {
        phone()
        family.graceStartsOver()
        family.mayaUpgraded()
        val phone = family.phone()
        graceIsOwed()
        val sam = view(phone).members.single { it.userId.equals(samId, ignoreCase = true) }
        val end = phone.sync.removeMember(summary, samId, "Sam", sam, demoteFirst = true, names = { "Grace".takeIf { _ -> it.equals(graceId, ignoreCase = true) } })
        assertEquals(RemovalEnd.Failed(accountChanged("Grace")), end)
        goesOnToAnEnd(phone, sam)
    }

    /*
     * Grace manages the family, is owed a folder's key and has new ones: no list lands before one that takes those in, which her
     * own removal holds up. It ends with words, and goes through once the next check has listed them. Fails if it waits for
     * ever, or says nothing of Continue where only that takes them in.
     */
    private fun theRemovalOfSomebodyOwedAKey(linked: Boolean) {
        val phone = phone()
        assertEquals(RoleEnd.Landed, phone.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        if (linked) family.graceUpgrades() else family.graceStartsOver()
        graceIsOwed()
        fun remove() = phone.sync.removeMember(summary, graceId, "Grace", view(phone).members.single { it.userId.equals(graceId, ignoreCase = true) }, demoteFirst = true)
        assertEquals(RemovalEnd.Failed(if (linked) "Something went wrong. Try again in a moment." else accountChanged("Grace")), remove())
        assertTrue(phone.sync.outbox.removals(family.member.id, family.groupId).isEmpty() && bodies("rosters").isEmpty())
        phone.sync.runDue(summary)
        if (!linked) {
            assertEquals(setOf(graceId), phone.sync.accountsChanged(summary.id))
            assertEquals(RemovalEnd.Failed(accountChanged("Grace")), remove())
            return
        }
        assertEquals(server.grace.keys.keyVersion, roster(bodies("rosters").last()).members.single { it.userId == graceId }.keyVersion)
        family.dueGrants = emptyList()
        assertEquals(RemovalEnd.Removed, remove())
    }
    @Test fun theRemovalOfSomebodyOwedAKeyEndsWithWordsAndGoesThroughAfterTheNextCheck() = theRemovalOfSomebodyOwedAKey(linked = true)
    @Test fun theRemovalOfSomebodyOwedAKeyNoLinkLeadsToSaysContinue() = theRemovalOfSomebodyOwedAKey(linked = false)

    /*
     * More people than a call has folder keys for: every folder is gathered for a new key, which the core gives them
     * (`new_folder_keys_for_too_many…`). Fails if the present ones are asked for, which the core refuses.
     */
    @Test
    fun foldersAreGatheredWhereACallCantBringTheirKeys() {
        val phone = phone()
        val held = phone.sync.grantsPerCall
        for (many in listOf(true, false)) {
            phone.sync.grantsPerCall = if (many) 0 else held
            if (many) family.graceReplacesHerKeys() else family.graceUpgrades()
            family.asked.clear()
            phone.sync.runDue(summary)
            assertEquals(many, family.asked.any { it.endsWith("/root") })
            assertEquals(server.grace.keys.keyVersion, roster(bodies("rosters").last()).members.single { it.userId == graceId }.keyVersion)
        }
    }

    /*
     * Maya doesn't manage the family any more, the list doesn't name her new keys, and Grace, whose account changed, is owed a
     * folder's key: told the first of these. Fails if her phone tries to list her keys, or says to press Continue.
     */
    @Test
    fun anInvitationByWhoNoLongerManagesSaysThat() {
        val phone = phone()
        family.graceStartsOver()
        family.dueGrants = listOf(family.workspaceId to graceId)
        phone.sync.runDue(summary)
        assertEquals(setOf(graceId), phone.sync.accountsChanged(summary.id))
        family.mayaUpgraded()
        family.samTakesManaging()
        family.callBodies.clear()
        val said = assertThrows(com.hushos.core.CoreException::class.java) { phone.sync.invite(summary, "ada@example.org", true) }
        assertTrue(said.message, "manage" in said.message.orEmpty())
        assertTrue(bodies("rosters").isEmpty() && family.invites.isEmpty())
    }

    /* Whoever Continue is for, by the first word of the name the apps show. Fails if a name's hidden characters are said. */
    @Test
    fun continueNamesAPersonAsTheyAreShown() {
        val phone = phone()
        val name = "\u202EAda\u200B Vale"
        family.waiting(server.another("ada@example.org", name), "ada@example.org", name)
        assertEquals(LetIn.Landed, phone.sync.letIn(summary, family.pendingRows.map(PendingPerson::from).single()))
        val ada = family.startsOver("ada@example.org").let { server.others.getValue("ada@example.org").first.id.lowercase() }
        family.asksGrants = true
        family.dueGrants = listOf(family.workspaceId to ada)
        assertEquals(PolicyEnd.Refused(accountChanged("Ada")), phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
    }

    /*
     * More people than one call takes have new keys, and the first call waits for Continue: Maya's own are in it, which sign
     * the next. Fails if that one is tried all the same, and says that it was refused at every check.
     */
    @Test
    fun noListGoesAfterOneThatWaitsForContinue() {
        val first = phone()
        val names = listOf("Henry", "Ada", "Ida", "Jens")
        for (name in names) {
            val email = "${name.lowercase()}@example.org"
            val person = server.another(email, "$name Vale")
            family.waiting(person, email, "$name Vale")
            assertEquals(LetIn.Landed, first.sync.letIn(summary, family.pendingRows.map(PendingPerson::from).single()))
        }
        for (name in names) family.replacesTheirKeys("${name.lowercase()}@example.org")
        family.graceStartsOver()
        family.mayaUpgraded()
        val phone = family.phone()
        graceIsOwed()
        assertEquals(emptyList<String>(), phone.sync.runDue(summary).said)
        assertEquals(setOf(graceId), phone.sync.accountsChanged(summary.id))
    }

    private fun graceAndAda(first: FamilyFixture.Phone): Set<String> {
        val ada = server.another("ada@example.org", "Ada Vale")
        family.waiting(ada, "ada@example.org", "Ada Vale")
        assertEquals(LetIn.Landed, first.sync.letIn(summary, family.pendingRows.map(PendingPerson::from).single()))
        return setOf(graceId, ada.id.lowercase())
    }

    /* Neither's keys are the ones the list names now, and no link leads to them. */
    private fun twoWithoutALink(first: FamilyFixture.Phone) = graceAndAda(first).also {
        family.graceStartsOver()
        family.startsOver("ada@example.org")
    }

    /*
     * Grace is owed a folder's key, Ada none, and no link leads to either's new keys, while Maya's own are linked: Continue takes
     * in both at once or neither, so both are offered it, and nothing is signed before. The same where the new keys are more
     * than one call brings folder keys for (`many`). Fails if only Grace is, or nobody and the same call is tried at every check.
     */
    private fun everybodyWithoutALinkIsOfferedContinue(many: Boolean) {
        val ids = twoWithoutALink(phone())
        family.mayaUpgraded()
        val phone = family.phone()
        graceIsOwed()
        if (many) phone.sync.grantsPerCall = 0
        assertThrows(FamilyFailure::class.java) { phone.sync.invite(summary, "ida@example.org", true) }
        assertEquals(ids, phone.sync.accountsChanged(summary.id))
        assertEquals(emptyList<String>(), phone.sync.runDue(summary).said)
        assertEquals(ids, phone.sync.accountsChanged(summary.id))
        assertTrue(bodies("rosters").isEmpty() && family.invites.isEmpty())
    }
    @Test fun everybodyWithoutALinkIsOfferedContinueAtOnce() = everybodyWithoutALinkIsOfferedContinue(many = false)
    @Test fun everybodyWithoutALinkIsOfferedContinueWhereEveryonesKeysGoAtOnce() = everybodyWithoutALinkIsOfferedContinue(many = true)

    /*
     * Grace waits for Continue, owed a folder's key, when Ada starts over too: the next change finds her, and Continue is
     * offered for both. Fails if it goes by whom an earlier check found.
     */
    @Test
    fun whoeverStartedOverSinceIsOfferedContinueToo() {
        val phone = phone()
        val ids = graceAndAda(phone)
        family.graceStartsOver()
        graceIsOwed()
        assertEquals(FolderEnd.Refused(accountChanged("Grace")), phone.sync.createFolder(summary, "New"))
        assertEquals(setOf(graceId), phone.sync.accountsChanged(summary.id))
        family.startsOver("ada@example.org")
        assertEquals(FolderEnd.Refused(accountChanged(null)), phone.sync.createFolder(summary, "New"))
        assertEquals(ids, phone.sync.accountsChanged(summary.id))
        assertTrue(bodies("rosters").isEmpty())
    }

    private enum class Act { FOLDER, INVITE, REMOVE_GRACE, REMOVE_ADA, REMOVE_SAM, CHECK }

    /*
     * Continue takes in everybody it is for, or is refused. So whatever is done while Grace and Ada wait for it, and whichever
     * of them it met, both are offered it after, and pressing it for whoever is offered lands. `since`: Ada started over once a
     * check had found Grace. Fails if one of them is left out.
     */
    private fun continueLandsForWhoeverItIsOffered(act: Act, owed: Boolean = false, upgraded: Boolean = false, manages: Boolean = false, many: Boolean = false, since: Boolean = false) {
        val first = phone()
        val ids = graceAndAda(first)
        val ada = (ids - graceId.lowercase()).single()
        if (manages) assertEquals(RoleEnd.Landed, first.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        family.graceStartsOver()
        if (!since) family.startsOver("ada@example.org")
        if (upgraded) family.mayaUpgraded()
        val phone = if (upgraded) family.phone() else first
        if (owed) graceIsOwed()
        if (many) phone.sync.grantsPerCall = 0
        if (since) {
            assertEquals(emptyList<String>(), phone.sync.runDue(summary).said)
            assertEquals(setOf(graceId.lowercase()), phone.sync.accountsChanged(summary.id))
            family.startsOver("ada@example.org")
        }
        fun remove(id: String) {
            val member = view(phone).members.single { it.userId.equals(id, ignoreCase = true) }
            val end = phone.sync.removeMember(summary, id, "Them", member, demoteFirst = true)
            assertTrue("$end", (end as? RemovalEnd.Failed)?.words?.contains("Press Continue first") == true)
            assertTrue(phone.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
        }
        when (act) {
            Act.FOLDER -> assertEquals(FolderEnd.Refused(accountChanged(null)), phone.sync.createFolder(summary, "New"))
            Act.INVITE -> assertThrows(FamilyFailure::class.java) { phone.sync.invite(summary, "ida@example.org", true) }
            Act.REMOVE_GRACE -> remove(graceId)
            Act.REMOVE_ADA -> remove(ada)
            Act.REMOVE_SAM -> remove(samId)
            Act.CHECK -> assertEquals(emptyList<String>(), phone.sync.runDue(summary).said)
        }
        val offered = phone.sync.accountsChanged(summary.id)
        assertEquals(ids.map { it.lowercase() }.toSet(), offered)
        val back = phone.sync.letBackIn(summary, offered.map { FamilyMemberRef(it, if (it == ada) "ada@example.org" else "grace@example.org", "Them") })
        assertTrue("$back", back is LetBackIn.Landed && back.left.isEmpty())
    }
    @Test fun continueLandsAfterANewFolder() = continueLandsForWhoeverItIsOffered(Act.FOLDER)
    @Test fun continueLandsAfterANewFolderWhileAKeyIsOwed() = continueLandsForWhoeverItIsOffered(Act.FOLDER, owed = true)
    @Test fun continueLandsAfterAnInvitation() = continueLandsForWhoeverItIsOffered(Act.INVITE, owed = true, upgraded = true)
    @Test fun continueLandsAfterARemovalOfOneOfThem() = continueLandsForWhoeverItIsOffered(Act.REMOVE_GRACE)
    @Test fun continueLandsAfterARemovalOfTheOneOwedAKey() = continueLandsForWhoeverItIsOffered(Act.REMOVE_GRACE, owed = true, manages = true)
    @Test fun continueLandsAfterARemovalOfTheOneOwedNothing() = continueLandsForWhoeverItIsOffered(Act.REMOVE_ADA, owed = true, upgraded = true)
    @Test fun continueLandsAfterARemovalOfSomebodyElse() = continueLandsForWhoeverItIsOffered(Act.REMOVE_SAM, owed = true)
    @Test fun continueLandsAfterARemovalByWhoUpgraded() = continueLandsForWhoeverItIsOffered(Act.REMOVE_SAM, owed = true, upgraded = true)
    @Test fun continueLandsAfterARemovalWhereEveryonesKeysGoAtOnce() = continueLandsForWhoeverItIsOffered(Act.REMOVE_SAM, upgraded = true, many = true)
    @Test fun continueLandsAfterACheckWithNothingToList() = continueLandsForWhoeverItIsOffered(Act.CHECK)
    @Test fun continueLandsAfterACheckThatListsOnesOwn() = continueLandsForWhoeverItIsOffered(Act.CHECK, upgraded = true)
    @Test fun continueLandsAfterACheckThatCantListOnesOwn() = continueLandsForWhoeverItIsOffered(Act.CHECK, owed = true, upgraded = true)
    @Test fun continueLandsForWhoeverStartedOverSinceTheLastCheck() = continueLandsForWhoeverItIsOffered(Act.CHECK, owed = true, since = true)
    @Test fun continueLandsAfterAnInvitationForWhoeverStartedOverSince() = continueLandsForWhoeverItIsOffered(Act.INVITE, owed = true, upgraded = true, since = true)
    @Test fun continueLandsAfterARemovalForWhoeverStartedOverSince() = continueLandsForWhoeverItIsOffered(Act.REMOVE_SAM, owed = true, upgraded = true, since = true)

    /*
     * A new folder's key goes to everybody in the family, under the keys the list names: with new ones no link leads to it
     * waits for Continue, which is offered for all of them, and with somebody's removal confirmed here for that. Fails if it
     * says that the keys aren't the listed ones, or anything is sent.
     */
    @Test
    fun aNewFolderWaitsForContinue() {
        val phone = phone()
        val ids = twoWithoutALink(phone)
        family.callBodies.clear()
        assertEquals(FolderEnd.Refused(accountChanged(null)), phone.sync.createFolder(summary, "New"))
        assertEquals(ids, phone.sync.accountsChanged(summary.id))
        val grace = view(phone).members.single { it.userId.equals(graceId, ignoreCase = true) }
        phone.sync.outbox.keepRemoval(family.member.id, family.groupId, FamilyOutbox.Removal(graceId, "Grace", emptyList(), false, FamilyOutbox.Membership.of(grace)))
        assertEquals(FolderEnd.Refused(earlierWaiting(summary.name)), phone.sync.createFolder(summary, "New"))
        assertTrue(family.callBodies.isEmpty())
    }

    private fun goesOnToAnEnd(phone: FamilyFixture.Phone, sam: FamilyMember) {
        phone.sync.outbox.keepRemoval(family.member.id, family.groupId, FamilyOutbox.Removal(samId.lowercase(), "Sam", emptyList(), true, FamilyOutbox.Membership.of(sam)))
        phone.sync.exclusive(summary.id) { phone.sync.continueRemovals(summary, { null }) { _, _ -> } }
        assertTrue(phone.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
    }

    /*
     * What a list still owes: whoever has new keys and is owed the key of a folder the call doesn't bring them, but for one it
     * replaces or deletes. Fails if deleting a folder waits for its own key, or somebody who can be given theirs holds a change up.
     */
    @Test
    fun whomAListKeepsWaiting() {
        val (grace, ada) = "6f1c0a52-3f0b-4d3e-9a51-0c7a5f4b2d10" to "0b9f7f0e-2a55-4a63-8c1e-51d2f6a7c3e4"
        val (trips, bills) = "c2a1f8d4-7b36-4f9e-8d20-9e1b6c5a4f33" to "d4b2c9e1-5a47-4c8f-9b31-8f2a7d6e5c44"
        val due = GroupDetail.Due(emptyList(), emptyList(), emptyList(), listOf(GroupDetail.Due.Owed(trips, grace), GroupDetail.Due.Owed(bills, ada)), listOf(grace))
        fun waits(route: com.hushos.core.ChainRoute, body: String) = keepsWaiting(due, com.hushos.core.StagedCall("o", route, body, "e", emptyList(), emptyList()))
        val rosters = com.hushos.core.ChainRoute.Rosters
        assertEquals(setOf(grace), waits(rosters, "{}"))
        assertEquals(setOf(grace), waits(rosters, """{"grants":[{"workspaceId":"$bills","granteeUserId":"$grace"}]}"""))
        assertEquals(emptySet<String>(), waits(rosters, """{"grants":[{"workspaceId":"$trips","granteeUserId":"$grace"}]}"""))
        assertEquals(emptySet<String>(), waits(rosters, """{"rotations":[{"workspaceId":"$trips"}]}"""))
        assertEquals(emptySet<String>(), waits(com.hushos.core.ChainRoute.Rotation(trips), """{"rotation":{"workspaceId":"$trips"}}"""))
        assertEquals(emptySet<String>(), waits(com.hushos.core.ChainRoute.Delete(trips), "{}"))
        assertEquals(setOf(grace), waits(com.hushos.core.ChainRoute.Delete(bills), "{}"))
    }

    /*
     * Another manager's list took in whoever was owed a key since that was read: Maya's own keys still go on. Fails if the
     * call is dropped for somebody who isn't waiting any more.
     */
    @Test
    fun onesOwnNewKeysGoOnWhereTheOwedOneIsListedByNow() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        family.callBodies.clear()
        val grace = graceId.lowercase()
        assertNull(phone.sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId.lowercase(), grace), setOf(grace)))))
        assertEquals(server.me.keys.keyVersion, roster(bodies("rosters").single()).members.single { it.userId == mayaId }.keyVersion)
    }

    /*
     * An answer that leaves out who is owed a folder's key is none: no list is made from it. Fails if it is read as nobody, and
     * Maya's keys go on a list alone that can't land.
     */
    @Test
    fun nothingIsSignedWithoutWhoIsOwedAKey() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        family.callBodies.clear()
        familyRead(withoutDue("grants"))
        assertThrows(Exception::class.java) { phone.sync.invite(summary, "ada@example.org", true) }
        assertTrue(bodies("rosters").isEmpty())
    }

    /*
     * The same again, where Maya removes Sam: her keys go on the list with Grace's before his managing is taken. Fails if the
     * removal waits for ever behind a list that can't land.
     */
    @Test
    fun whoeverIsOwedAKeyGoesOnTheListWithTheOneWhoRemoves() {
        phone()
        family.graceUpgrades()
        family.mayaUpgraded()
        val phone = family.phone()
        graceIsOwed()
        phone.sync.removeMember(summary, samId, "Sam", view(phone).members.single { it.userId.equals(samId, ignoreCase = true) }, demoteFirst = true)
        val listed = roster(bodies("rosters").first()).members.associate { it.userId to it.keyVersion }
        assertEquals(server.me.keys.keyVersion to server.grace.keys.keyVersion, listed[mayaId] to listed[graceId])
        assertTrue("nothing went on", family.rotatingCalls.size > 1)
    }

    /*
     * Another change gets ahead of the list with Maya's new keys: that list is made again, and then the change. Fails if the
     * change is made over the keys from before, which can't sign it any more.
     */
    @Test
    fun newKeysOvertakenOnTheirWayAreListedBeforeTheChange() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        family.callBodies.clear()
        family.rotatingCalls.clear()
        family.rotatingAnswers.add { _, _ -> 409 to JSONObject().put("code", "stale").put("message", "Another change to the family landed first.") }
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
        val now = server.me.keys.keyVersion
        assertEquals(listOf(now to false, now to false, now to true),
            bodies("rosters").map { body -> roster(body).members.single { it.userId == mayaId }.keyVersion to roster(body).policies.isNotEmpty() })
    }

    /*
     * The server's answer leaves out which version the family's key has: it may have changed since this phone's sync, so no
     * change is signed with the one it holds, nor a larger one made. Fails if that is read as no change of it.
     */
    @Test
    fun nothingIsSignedWithoutTheFamilyKeysVersion() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        assertNull(phone.sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        val sent = bodies("rosters").size
        val back = familyRead { (status, json) -> status to JSONObject(json.toString()).apply { getJSONObject("head").remove("groupKeyVersion") } }
        assertTrue(phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE) != PolicyEnd.Landed)
        assertEquals(sent, bodies("rosters").size)
        assertFalse(phone.sync.runDue(summary).largerKey)
        assertTrue(family.keySuccessions.isEmpty())
        back()
        assertTrue(phone.sync.runDue(summary).largerKey)
    }

    /*
     * Maya's settings can't be read right before the family's key changes: none is made, whatever the sync before it read, and
     * nothing is said. The next check makes it. Fails if a copy from before is enough to sign one.
     */
    @Test
    fun theFamilyKeysOwnChangeReadsTheSettingsAfresh() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        assertNull(phone.sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.last() == "key-seal") server.failSettingsReads = true
            served?.invoke(method, segments, query, body)
        }
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertTrue(family.keySuccessions.isEmpty())
        server.extraRoutes = served
        server.failSettingsReads = false
        assertTrue(phone.sync.runDue(summary).largerKey)
    }

    /*
     * Maya upgraded on another device while this phone was open, which still holds the keys before: an invitation it makes
     * then goes under the new ones, on the list first. Fails if it is signed with the old ones, which the server refuses.
     */
    @Test
    fun anInvitationFromAPhoneLeftOpenGoesUnderTheNewKeys() {
        val phone = phone()
        assertEquals(1, phone.vault.identities(strict = true).size)
        family.mayaUpgraded()
        phone.sync.invite(summary, "ada@example.org", true)
        assertEquals(server.me.keys.keyVersion, roster(bodies("rosters").single()).members.single { it.userId == mayaId }.keyVersion)
        assertEquals(1, family.invites.size)
    }

    /*
     * The same, and another phone of hers has put the new keys on the list by then: this one makes the invitation over that
     * list. Fails if it says the keys don't match.
     */
    @Test
    fun anInvitationLooksAgainWhereTheNewKeysAreListedAlready() {
        val phone = phone()
        assertEquals(1, phone.vault.identities(strict = true).size)
        family.mayaUpgraded()
        assertNull(family.phone().sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        val lists = bodies("rosters").size
        phone.sync.invite(summary, "ada@example.org", true)
        assertEquals(1, family.invites.size)
        assertEquals(lists, bodies("rosters").size)
    }

    /*
     * This phone opens the family's key for a change, and another phone of Maya's gives the family its larger one before the
     * next look: the new one is opened too. Fails if the page says that another manager needs to open the family.
     */
    @Test
    fun aKeyChangedAfterItWasOpenedIsOpenedAgain() {
        phone()
        family.mayaUpgraded()
        val first = family.phone()
        assertNull(first.sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        val made = largerKey(first)
        val phone = family.phone()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.last() == "key-seal") {
                family.onRosters = { family.onRosters = null; lands(made) }
                server.extraRoutes = served
            }
            served?.invoke(method, segments, query, body)
        }
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
        assertEquals(1, family.standaloneSuccessions)
    }

    /* The family key's own change as `phone` would send it now, and that call landing at the server. */
    private fun largerKey(phone: FamilyFixture.Phone): JSONObject {
        view(phone)
        val identities = phone.sync.fetchIdentities(family.groupId)
        assertTrue(phone.sync.openGroupKey(family.groupId, identities))
        return JSONObject(phone.sync.ledger.largerKeyBody(phone.vault.ownIdentities(), server.me.envelope, family.groupId, family.revision.toULong(), identities.kems())!!)
    }
    private fun lands(made: JSONObject) = server.extraRoutes!!.invoke("POST", listOf("groups", family.groupId, "key-successions"), emptyMap(), made)!!.first

    /*
     * Another phone of Maya's gives the family its larger key between this one's sync and the head it signs a change for: no
     * list says so, only the key's version. Fails if the change is signed with the key before, and refused.
     */
    @Test
    fun aFamilyKeyChangedSinceTheSyncIsTakenBeforeAChange() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        assertNull(phone.sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        val other = family.phone()
        val made = largerKey(other)
        family.callBodies.clear()
        family.rotatingCalls.clear()
        var landed = 0
        val asked = java.util.concurrent.atomic.AtomicBoolean()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("groups", family.groupId) && asked.compareAndSet(false, true)) landed = lands(made)
            served?.invoke(method, segments, query, body)
        }
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
        assertEquals(200, landed)
        assertEquals(1, bodies("rosters").size)
    }

    /*
     * The server's answer leaves out whose keys are other ones, or everything due: a change waits for a whole one, with
     * nothing sent, and whom Continue is for stays remembered. Fails if that is read as nobody's keys being new.
     */
    @Test
    fun aChangeWaitsForAWholeAnswerOfWhatIsDue() {
        val phone = phone()
        family.graceStartsOver()
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.EVERYONE))
        val sent = bodies("rosters").size
        for (left in listOf(withoutDue("foldIn"), withoutDue())) {
            val back = familyRead(left)
            assertThrows(GroupsApiError::class.java) { phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.MANAGERS) }
            back()
            assertEquals(sent, bodies("rosters").size)
            assertEquals(setOf(graceId), phone.sync.accountsChanged(summary.id))
        }
        assertEquals(PolicyEnd.Landed, phone.sync.setSharing(summary, com.hushos.core.SharingPolicy.MANAGERS))
    }

    /*
     * The family's key isn't sealed to Maya where its own change to the larger size is due: nobody asked for that change, so it
     * waits without a word, and is made once the key opens. Fails if the page says something about it.
     */
    @Test
    fun theFamilyKeysOwnChangeWaitsWithoutAWord() {
        phone()
        family.mayaUpgraded()
        assertNull(family.phone().sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        val phone = family.phone()
        val seal = family.keySeal
        family.keySeal = null
        val done = phone.sync.runDue(summary)
        assertEquals(emptyList<String>(), done.said)
        assertFalse(done.largerKey)
        family.keySeal = seal
        assertTrue(phone.sync.runDue(summary).largerKey)
    }

    /* The same where the seal served doesn't open: waited for without a word as well. Fails if the page says something about it. */
    @Test
    fun aSealThatDoesntOpenWaitsWithoutAWord() {
        phone()
        family.mayaUpgraded()
        assertNull(family.phone().sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        val phone = family.phone()
        val seal = family.keySeal!!
        family.keySeal = JSONObject(seal.toString()).put("envelope", base64urlEncode(ByteArray(base64urlDecode(seal.getString("envelope")).size)))
        assertEquals(DueDone(), phone.sync.runDue(summary))
        family.keySeal = seal
        assertTrue(phone.sync.runDue(summary).largerKey)
    }

    /*
     * The server refuses the family key's own change: nothing is said of it, and the checks after it are told to leave it a
     * while. Fails if every check makes another key and sends it.
     */
    @Test
    fun aRefusedChangeOfTheFamilyKeyRests() {
        phone()
        family.mayaUpgraded()
        val phone = family.phone()
        assertNull(phone.sync.listNewKeys(summary, listOf(NewKeysCall(listOf(mayaId)))))
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.lastOrNull() == "key-successions") 400 to JSONObject().put("code", "invalid").put("message", "The change was refused.")
            else served?.invoke(method, segments, query, body)
        }
        assertEquals(DueDone(refused = true), phone.sync.runDue(summary))
    }

    /*
     * Six people's new keys, this account's last on the server's list: five a call, its own in the first. Fails if they go
     * in one call, whose folder keys wouldn't fit, or if its own wait for a call it can't sign without them.
     */
    @Test
    fun onesOwnNewKeysGoInTheFirstCall() {
        val others = (1..5).map { "00000000-0000-4000-8000-00000000000$it" }
        val calls = newKeysCalls(others + mayaId, mayaId.uppercase())
        assertEquals(listOf(listOf(mayaId) + others.take(4), others.drop(4)), calls)
        // Whoever is owed a folder's key goes with it, however many: a list without one of them lands nowhere.
        assertEquals(listOf(listOf(mayaId, others[4]) + others.take(3), listOf(others[3])), newKeysCalls(others + mayaId, mayaId, setOf(others[4])))
        assertEquals(listOf(listOf(mayaId) + others), newKeysCalls(others + mayaId, mayaId, others.toSet()))
    }

    /*
     * Grace started her account over: no link leads to her keys, so the phone never puts them on the list, and doesn't try at
     * every check. A departure beside it waits too, and nothing says so: the page offers Continue. Nothing else is sent before
     * it, not Maya's own new keys either. Fails if the server's word alone changes an entry, or a list goes out that doesn't
     * mark who left.
     */
    @Test
    fun keysNoLinkLeadsToAreNeverTaken() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.samLetsIn(ada)
        family.graceStartsOver()
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertTrue(family.rotatingCalls.isEmpty())
        val due = phone.sync.members(summary.id).due!!
        assertEquals(listOf(graceId), due.foldIn)
        assertEquals(emptyList<String>(), phone.sync.newKeysDue(summary.id, due))
        family.mayaReplacedHerKeys()
        family.dueMarkLeft = listOf(ada.id.lowercase())
        val done = phone.sync.runDue(summary, { if (it.equals(graceId, ignoreCase = true)) "Grace" else null })
        assertEquals(emptyList<String>(), done.said)
        assertEquals(setOf(graceId), phone.sync.accountsChanged(summary.id))
        // A removal says why it can't go on.
        assertEquals(RemovalEnd.Failed("Grace’s account changed. Press Continue first, then try again."),
            phone.sync.removeMember(summary, ada.id, "Ada", view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) },
                names = { if (it.equals(graceId, ignoreCase = true)) "Grace" else null }))
        assertTrue(family.rotatingCalls.isEmpty())
    }

    private val grace get() = FamilyMemberRef(graceId, "grace@example.org", "Grace Hopper")
    /* The signing key of this account's own pin of Grace, or null. */
    private fun pinned(): String? = server.settings().pinOf(graceId)?.signingPublicKey
    /* Route `lookup` of the address answers `status` from now on; the count of times it was asked. */
    private fun noLookup(email: String, status: Int): () -> Int {
        val served = server.extraRoutes
        var asked = 0
        server.extraRoutes = { method, segments, query, body ->
            if (segments == listOf("auth", "contacts", "lookup") && body.optString("email") == email) { asked++; status to JSONObject().put("message", "No.") }
            else served?.invoke(method, segments, query, body)
        }
        return { asked }
    }

    /*
     * Ada left and her account is gone: she isn't looked up, and Grace comes back. Grace's keys can't be looked up while this
     * account has checked them already: she comes back too. Without that, nothing is sent, and it says why. Fails if one
     * person's lookup keeps out everybody, or a failed one passes for a change of keys that Continue is offered for again.
     */
    @Test
    fun onePersonsLookupKeepsNobodyElseOut() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        val adas = FamilyMemberRef(ada.id.lowercase(), "ada@example.org", "Ada Lovelace")
        family.graceStartsOver()
        family.dueMarkLeft = listOf(adas.userId)
        val asked = noLookup("ada@example.org", 404)
        assertEquals(LetBackIn.Landed(emptyList(), listOf(adas)), phone.sync.letBackIn(summary, listOf(adas, grace)))
        assertEquals(0, asked())
        family.graceStartsOver()
        noLookup("grace@example.org", 503)
        assertEquals(LetBackIn.Said("Something went wrong. Try again."), phone.sync.letBackIn(summary, listOf(grace)))
        assertEquals(1, bodies("rosters").size)
        theyMatch(phone)
        assertEquals(LetBackIn.Landed(emptyList()), phone.sync.letBackIn(summary, listOf(grace)))
        assertEquals(2, bodies("rosters").size)
    }

    /* They match, on the words of the keys HushOS serves for Grace now, whatever `noLookup` answers. */
    private fun theyMatch(phone: FamilyFixture.Phone): com.hushos.app.data.trust.ContactPin {
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments == listOf("auth", "contacts", "lookup")) null else served?.invoke(method, segments, query, body)
        }
        return phone.vault.theyMatch(phone.vault.lookup("grace@example.org")).also { server.extraRoutes = served }
    }

    /*
     * Ada started over too, and Continue is pressed for Grace alone, whose keys this account has checked: that is why nothing
     * is sent, whatever became of Grace's lookup. Fails if her lookup is said to be the reason.
     */
    @Test
    fun whatStopsTheListIsSaidInItsOwnWords() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        family.graceStartsOver()
        family.startsOver("ada@example.org")
        theyMatch(phone)
        noLookup("grace@example.org", 503)
        assertEquals(LetBackIn.Said("Ada’s account changed. Press Continue first, then try again."),
            phone.sync.letBackIn(summary, listOf(grace), { if (it == ada.id.lowercase()) "Ada" else null }))
        assertTrue(family.rotatingCalls.isEmpty())
    }

    /*
     * Which reason is said when a list can't be signed: a failed lookup only when the core refused for a pin and that
     * person's isn't of the keys served. Fails if a failed lookup hides another reason, or somebody else's pin.
     */
    @Test
    fun aFailedLookupIsSaidOnlyWhereItIsTheReason() {
        val ada = IllegalStateException("Ada's")
        val graces = IllegalStateException("Grace's")
        val failed = linkedMapOf("ada" to FailedLookup(ada, "a1"), "grace" to FailedLookup(graces, "g1"))
        val refusal = "These are not the keys whose words were checked."
        assertEquals(graces, lookupToSay(refusal, failed) { if (it == "ada") "a1" else "g2" })
        assertEquals(ada, lookupToSay("Check their words first.", failed) { "g1" })
        assertEquals(null, lookupToSay(refusal, failed) { if (it == "ada") "a1" else "g1" })
        assertEquals(null, lookupToSay("Only a manager can.", failed) { null })
        assertEquals(graces, lookupToSay(refusal, mapOf("grace" to FailedLookup(graces, null))) { null })
    }

    /*
     * Grace's new keys are saved as hers and this phone can't note it: Continue stops there, nothing is sent, and the next
     * press goes on. Nor is a list signed over a pin of keys this phone hasn't taken for hers, saved on another device, while
     * hers can't be looked up. Fails if either passes for a lookup that may be left out.
     */
    @Test
    fun aPinThisPhoneDoesNotHoldStopsContinue() {
        val phone = phone()
        val guard = java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, com.hushos.app.data.trust.ContactGuard.FOLDER)
        family.graceStartsOver()
        server.onSettingsPut = { assertTrue(guard.setWritable(false)) }
        var moves = 0
        try {
            val stopped = runCatching { phone.sync.letBackIn(summary, listOf(grace)) { moves++ } }
            assertTrue("$stopped", stopped.exceptionOrNull() is com.hushos.app.data.trust.GuardUnsaved)
        } finally {
            server.onSettingsPut = null
            assertTrue(guard.setWritable(true))
        }
        assertEquals(1, moves)
        assertTrue(family.rotatingCalls.isEmpty())
        assertEquals(LetBackIn.Landed(emptyList()), phone.sync.letBackIn(summary, listOf(grace)))
        family.graceStartsOver()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        noLookup("grace@example.org", 503)
        assertTrue(runCatching { phone.sync.letBackIn(summary, listOf(grace)) }.isFailure)
        assertEquals(1, bodies("rosters").size)
    }

    /*
     * They match on Grace's words, and she starts over again before the list is signed: nothing moves and nothing is sent, also
     * when another device's Continue has made the newer keys this account's. Served the checked ones, she comes back without
     * another lookup. Fails if keys nobody looked at come in under a check of other ones.
     */
    @Test
    fun aCheckLetsBackInOnlyTheKeysChecked() {
        val phone = phone()
        family.graceStartsOver()
        val checked = theyMatch(phone)
        val before = pinned()
        family.graceStartsOver()
        var moves = 0
        fun back(pin: com.hushos.app.data.trust.ContactPin) = phone.sync.letBackIn(summary, listOf(grace), checked = pin) { moves++ }
        assertEquals(LetBackIn.OtherKeys, back(checked))
        assertEquals(before, pinned())
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(LetBackIn.OtherKeys, back(checked))
        assertTrue(family.rotatingCalls.isEmpty())
        val asked = noLookup("grace@example.org", 503)
        assertEquals(LetBackIn.Landed(emptyList()), back(server.settings().pinOf(graceId)!!))
        assertEquals(0 to 0, asked() to moves)
    }

    /*
     * Another manager's list marks Grace left between this phone's read of the list and what is due: read again, she is out
     * and keeps the pin she had. Fails if the two are taken for one state, in which she is neither.
     */
    @Test
    fun whoLeftIsReadForTheListAccepted() {
        val phone = phone()
        family.graceStartsOver()
        val before = pinned()
        var out = false
        familyRead { answered ->
            // The list moved on before this answer: she isn't due to be marked any more.
            if (out) answered else { out = true; family.samMarksLeft(server.grace); family.dueFoldIn = emptyList(); answered.first to headAt(answered.second, family.chain.size) }
        }
        assertEquals(LetBackIn.Landed(emptyList(), listOf(grace)), phone.sync.letBackIn(summary, listOf(grace)))
        assertEquals(before, pinned())
        assertTrue(family.rotatingCalls.isEmpty())
    }
    private fun headAt(detail: JSONObject, version: Int) = JSONObject(detail.toString()).apply { getJSONObject("head").put("version", version) }

    /*
     * The list landed and the family can't be read after it: nobody is said to be back, or to have left. Fails if the answer
     * is guessed from what was asked for.
     */
    @Test
    fun whoIsBackIsNeverGuessed() {
        val phone = phone()
        family.graceStartsOver()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.first() == "groups" && family.rotatingCalls.isNotEmpty()) 503 to JSONObject().put("message", "Unavailable.")
            else served?.invoke(method, segments, query, body)
        }
        assertEquals(LetBackIn.Unconfirmed, phone.sync.letBackIn(summary, listOf(grace)))
        assertEquals(1, bodies("rosters").size)
    }

    /*
     * Continue on "Grace's account changed": she is back on the list under the keys she has now, everybody gets the folder's
     * new key, and somebody who had left is marked so on the same list. She managed the family: with keys nobody checked she
     * doesn't any more, and the family's own key is replaced. Fails if one of them is left for a second change, which the
     * server refuses, or if her unchecked keys get the family's key.
     */
    @Test
    fun continueLetsSomeoneBackInOnOneMemberList() {
        val phone = phone()
        family.samContinuesWith(server.grace, listOf(GroupRole.MEMBERS))
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.samLetsIn(ada)
        family.graceStartsOver()
        family.dueMarkLeft = listOf(ada.id.lowercase())
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertEquals(LetBackIn.Landed(listOf(grace)), phone.sync.letBackIn(summary, listOf(grace)))
        val body = bodies("rosters").single()
        val members = roster(body).members
        val entry = members.single { it.userId == graceId }
        assertEquals(server.grace.keys.signingPublicKey, entry.signingPublicKey)
        assertEquals(emptyList<GroupRole>(), entry.roles)
        assertEquals(MemberStatus.LEFT, members.single { it.userId == ada.id.lowercase() }.status)
        assertEquals(setOf(samId, mayaId, graceId), grantees(body))
        assertTrue(body.has("rotations") && body.has("succession"))
        assertFalse("not in the family's key", body.getJSONArray("seals").toString().contains(graceId))
        assertTrue(phone.sync.unlinkedKeys[summary.id].isNullOrEmpty())
        assertEquals(DueDone(), phone.sync.runDue(summary))
        // Pressed for her again after she left: she is marked left, not let back in.
        family.graceStartsOver()
        family.dueMarkLeft = listOf(graceId)
        val before = pinned()
        assertEquals(LetBackIn.Landed(emptyList(), listOf(grace)), phone.sync.letBackIn(summary, listOf(grace)))
        assertEquals("her new keys were taken for hers", before, pinned())
        val gone = roster(bodies("rosters").last()).members.single { it.userId == graceId }
        assertEquals(MemberStatus.LEFT, gone.status)
        assertEquals("her entry keeps the keys it had", entry.signingPublicKey, gone.signingPublicKey)
        assertEquals("Grace left the family", com.hushos.app.ui.families.letBackInWords(emptyList(), emptyList(), listOf(grace)))
    }

    /*
     * Grace started her account over, and a manager confirmed her removal, which got no answer: she isn't offered Continue
     * while it waits, one pressed before that changes nothing, and the removal then goes on. Fails if Continue takes her keys
     * in, which ends the removal without a word, or moves this account's own pin of her.
     */
    @Test
    fun aWaitingRemovalComesBeforeContinue() {
        val phone = phone()
        family.graceStartsOver()
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertEquals(setOf(graceId), phone.sync.accountsChanged(summary.id))
        keptUnsigned(phone)
        val before = pinned()
        assertEquals(emptySet<String>(), phone.sync.accountsChanged(summary.id))
        assertEquals(LetBackIn.Said("An earlier change is still being sent. Try again soon."), unanswered { phone.sync.letBackIn(summary, listOf(grace)) })
        assertTrue(family.rotatingCalls.isEmpty())
        assertEquals(before, pinned())
        assertEquals(listOf(graceId), intents(phone).map { it.userId })
        assertTrue(phone.sync.runDue(summary).removed)
        assertEquals(listOf("remove"), family.rotatingCalls.map { it.first })
    }

    /*
     * Another manager took Grace out before Continue was pressed for her and Ada, whose keys are the listed ones: nothing is
     * sent, and only Ada is said to have the folders. Fails if Grace is said to be back, or she keeps Ada out.
     */
    @Test
    fun whoeverIsOutByThenIsNotSaidToBeBack() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        family.graceStartsOver()
        assertEquals(DueDone(), phone.sync.runDue(summary))
        family.samMarksLeft(server.grace)
        family.dueFoldIn = emptyList()
        assertEquals(LetBackIn.Landed(emptyList(), listOf(grace)),
            phone.sync.letBackIn(summary, listOf(FamilyMemberRef(ada.id.lowercase(), "ada@example.org", "Ada Lovelace"), grace)))
        assertTrue(family.rotatingCalls.isEmpty())
        assertTrue(phone.sync.accountsChanged(summary.id).isEmpty())
    }

    /*
     * Continue goes by one whole answer of who left, and only for a manager. Fails if a list goes out that may leave a
     * departure off, or whoever manages the family no more is told to look at their connection.
     */
    @Test
    fun continueWaitsForAWholeAnswerAndAManager() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        family.graceStartsOver()
        family.dueMarkLeft = listOf(ada.id.lowercase())
        val back = familyRead(withoutDue("markLeft"))
        assertEquals(GroupsApiError.NO_ANSWER, runCatching { phone.sync.letBackIn(summary, listOf(grace)) }.exceptionOrNull()?.message)
        assertTrue(family.rotatingCalls.isEmpty())
        back()
        family.samTakesManaging()
        familyRead(withoutDue("markLeft", "foldIn"))
        val before = pinned()
        assertEquals(LetBackIn.Said("Only someone who manages the family can change this."), phone.sync.letBackIn(summary, listOf(grace)))
        assertTrue(family.rotatingCalls.isEmpty())
        assertEquals(before, pinned())
    }

    /*
     * Maya compared Grace's words over the new keys first: Continue then keeps Grace a manager, and the same call has the
     * family's key for her new keys. Fails if a check counts for nothing, Continue takes it away again, or the
     * seal for her earlier keys stays in use.
     */
    @Test
    fun someoneCheckedStaysAManager() {
        val phone = phone()
        family.samContinuesWith(server.grace, listOf(GroupRole.MEMBERS))
        family.graceStartsOver()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(LetBackIn.Landed(emptyList()), phone.sync.letBackIn(summary, listOf(grace)))
        val body = bodies("rosters").single()
        assertEquals(listOf(GroupRole.MEMBERS), roster(body).members.single { it.userId == graceId }.roles)
        assertFalse(body.has("succession"))
        assertEquals(graceId, body.getJSONArray("seals").getJSONObject(0).getString("holderUserId"))
    }

    /*
     * Grace started her account over, and Ada left: Grace is removed in one call, which marks Ada left too, with nobody asked
     * about Grace's new keys and no key made for them. Fails if her new keys have to be accepted before she can be removed.
     */
    @Test
    fun nobodysNewKeysAreAskedAboutToRemoveThem() {
        val phone = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, phone.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.samLetsIn(ada)
        family.graceStartsOver()
        family.dueMarkLeft = listOf(ada.id.lowercase())
        val steps = ArrayList<RemovalStep>()
        assertEquals(RemovalEnd.Removed, phone.sync.removeMember(summary, graceId, "Grace", graceEntry(phone), demoteFirst = true) { steps.add(it) })
        assertEquals(listOf(RemovalStep.HOLD, RemovalStep.REMOVE), steps)
        assertEquals(listOf("remove"), family.rotatingCalls.map { it.first })
        val body = bodies("remove").single()
        assertEquals(setOf(samId, mayaId), grantees(body))
        val stay = view(phone).members.map { it.userId.lowercase() }
        assertEquals(setOf(samId, mayaId), stay.toSet())
        assertTrue(family.dueMarkLeft.isEmpty())
    }

    /* Ada in the family, with Grace managing it. */
    private fun adaBesideGrace(): FakeDrive.Person {
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.samLetsIn(ada)
        family.samContinuesWith(server.grace, listOf(GroupRole.MEMBERS))
        return ada
    }

    /*
     * Ada left, and who left isn't answered as Grace is removed: nothing is sent and the removal waits, then both go. Fails if
     * no answer passes for nobody having left.
     */
    @Test
    fun noAnswerAboutWhoLeftKeepsTheRemoval() {
        val first = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        family.dueMarkLeft = listOf(ada.id.lowercase())
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            // From the first pause to the second.
            if (method == "GET" && segments == listOf("groups", family.groupId) && family.holdsAsked.size == 1) 503 to JSONObject().put("message", "Unavailable.")
            else served?.invoke(method, segments, query, body)
        }
        val end = remove(first)
        assertTrue("$end", end is RemovalEnd.Pending)
        assertTrue(family.rotatingCalls.isEmpty())
        assertEquals(listOf(graceId), intents(first).map { it.userId })
        server.extraRoutes = served
        val (next, ended) = reopened(first)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertEquals(setOf(samId, mayaId), view(next).members.map { it.userId.lowercase() }.toSet())
    }

    /*
     * Grace manages the family, paused Maya and started her account over, and Ada left: taking managing from Grace can't land
     * while Ada's leaving waits, so it isn't offered. Fails if a step is offered that leads back to itself.
     */
    @Test
    fun nothingIsOfferedThatCannotLandWhilePaused() {
        val phone = phone()
        val ada = adaBesideGrace()
        family.holdAnswer = refuse("held")
        family.holdRows.add(JSONObject().put("userId", mayaId).put("heldBy", graceId).put("expiresAt", "2026-11-03T12:00:00.000Z"))
        assertEquals(RemovalEnd.Held(graceId, targetManages = true), remove(phone))
        family.graceStartsOver()
        family.dueMarkLeft = listOf(ada.id.lowercase())
        assertEquals(RemovalEnd.Held(graceId, targetManages = false), remove(phone))
        assertTrue(family.rotatingCalls.isEmpty())
    }

    /*
     * Ada is removed while Grace has new keys. A link leads to them: they go onto the same list, and the family's key to her
     * as she manages it. She started over: nothing is sent, and it says why. Fails if a removal is stopped by keys a link
     * vouches for, or gives a folder's new key to ones nobody vouched for.
     */
    @Test
    fun aRemovalTakesOnlyTheNewKeysALinkLeadsTo() {
        val phone = phone()
        val (ada, ben) = server.another("ada@example.org", "Ada Lovelace") to server.another("ben@example.org", "Ben Okri")
        family.samLetsIn(ada)
        family.samLetsIn(ben)
        family.samContinuesWith(server.grace, listOf(GroupRole.MEMBERS))
        fun removed(who: String) = phone.sync.removeMember(summary, who, "Them", view(phone).members.single { it.userId.equals(who, ignoreCase = true) })
        family.graceReplacesHerKeys()
        assertEquals(RemovalEnd.Removed, removed(ada.id))
        assertEquals(server.grace.keys.signingPublicKey, roster(bodies("remove").single()).members.single { it.userId == graceId }.signingPublicKey)
        assertEquals(graceId, bodies("remove").single().getJSONArray("seals").getJSONObject(0).getString("holderUserId"))
        family.graceStartsOver()
        assertEquals(RemovalEnd.Failed("Someone’s account changed. Press Continue first, then try again."), removed(ben.id))
        assertEquals(1, family.rotatingCalls.size)
        assertEquals("Continue isn't offered", setOf(graceId), phone.sync.accountsChanged(summary.id))
    }

    /* Every answer of route 6 about `person` from now on, as `edit` leaves it. */
    private fun rowsOf(person: String, edit: (JSONObject) -> Unit) {
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            served?.invoke(method, segments, query, body)?.also { (status, json) ->
                if (method == "GET" && segments == listOf("groups", family.groupId, "identities") && status == 200) {
                    val rows = json.getJSONArray("identities")
                    (0 until rows.length()).map(rows::getJSONObject).filter { it.getString("userId").equals(person, ignoreCase = true) }.forEach(edit)
                }
            }
        }
    }
    /* `then` once, as route 6 is next asked. */
    private fun asIdentitiesAreAsked(then: () -> Unit) {
        val served = server.extraRoutes
        var once = true
        server.extraRoutes = { method, segments, query, body ->
            if (once && method == "GET" && segments == listOf("groups", family.groupId, "identities")) { once = false; then() }
            served?.invoke(method, segments, query, body)
        }
    }

    /*
     * Removing Grace got no answer, nothing of it is signed, and she replaced her keys: as long as the removal waits, neither
     * her keys go on the list nor Ada, who left, is marked left on one that would take them. Once the server answers, the due
     * work goes on with the removal first, on the list that marks Ada. Fails if her keys are taken in, which changes the entry
     * the removal was confirmed over and ends it.
     */
    @Test
    fun aWaitingRemovalComesBeforeNewKeys() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        keptUnsigned(phone)
        family.graceReplacesHerKeys()
        unanswered {
            assertEquals(DueDone(), phone.sync.runDue(summary))
            assertEquals(emptyList<String>(), phone.sync.newKeysDue(summary.id, phone.sync.members(summary.id).due!!))
            family.dueMarkLeft = listOf(ada.id.lowercase())
            assertTrue(phone.sync.runDue(summary).deferred)
        }
        assertTrue(family.rotatingCalls.isEmpty())
        assertEquals(listOf(graceId), intents(phone).map { it.userId })
        val ended = ArrayList<RemovalEnd>()
        assertTrue(phone.sync.runDue(summary) { _, end -> ended.add(end) }.removed)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertEquals(listOf("remove"), family.rotatingCalls.map { it.first })
        assertEquals(setOf(samId, mayaId), view(phone).members.map { it.userId.lowercase() }.toSet())
    }

    /*
     * Two removals wait, and the second one's person has new keys: hers goes first, since a list without only the other would
     * have to take them in, also when the first is pressed again. Fails if either is refused, or if her keys go on a list.
     */
    @Test
    fun ofTwoRemovalsTheOneWithNewKeysGoesFirst() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        unanswered {
            assertTrue(phone.sync.removeMember(summary, ada.id, "Ada", view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) }) is RemovalEnd.Pending)
            assertTrue(remove(phone) is RemovalEnd.Pending)
        }
        family.graceReplacesHerKeys()
        val again = phone.sync.removeMember(summary, ada.id, "Ada", view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) })
        assertTrue("$again", again is RemovalEnd.Pending && family.rotatingCalls.isEmpty())
        // Pressing puts one last: Ada's is the first kept again.
        keptUnsigned(phone)
        assertEquals(listOf(ada.id.lowercase(), graceId), intents(phone).map { it.userId })
        val ended = ArrayList<Pair<String, RemovalEnd>>()
        phone.sync.resumeOutbox(summary, continued = { removal, end -> ended.add(removal.userId to end) })
        assertEquals(listOf(graceId to RemovalEnd.Removed, ada.id.lowercase() to RemovalEnd.Removed), ended)
        assertEquals(listOf("remove", "remove"), family.rotatingCalls.map { it.first })
    }

    /*
     * Grace and Ada are both being removed and both have new keys, so each waits for the other. After three days both are let
     * go of and said; removed again, one after the other, both go. Fails if the second try runs into the same wait.
     */
    @Test
    fun twoWhoWaitedForEachOtherCanBeRemovedAgain() {
        val first = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        fun adas(phone: FamilyFixture.Phone) = phone.sync.removeMember(summary, ada.id, "Ada", view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) })
        unanswered { assertTrue(remove(first) is RemovalEnd.Pending && adas(first) is RemovalEnd.Pending) }
        family.graceReplacesHerKeys()
        family.replacesTheirKeys("ada@example.org")
        val (waiting, none) = reopened(first)
        assertTrue("$none", none.all { it is RemovalEnd.Pending } && intents(waiting).size == 2 && family.rotatingCalls.isEmpty())
        intents(waiting).forEach { waiting.sync.outbox.keepRemoval(family.member.id, family.groupId, it.copy(at = it.at!! - 3 * 24 * 60 * 60_000L - 1_000)) }
        val (next, ended) = reopened(waiting)
        assertEquals(setOf("Grace", "Ada").map { RemovalEnd.Failed("$it wasn’t removed from ${summary.name}. Remove them again if you still want to.") }.toSet(), ended.toSet())
        assertEquals(RemovalEnd.Removed, remove(next))
        assertEquals(RemovalEnd.Removed, adas(next))
        assertEquals(setOf(samId, mayaId), view(next).members.map { it.userId.lowercase() }.toSet())
    }

    /*
     * The same, with only Ada's kept too long, after Grace's in the file: hers is let go of first, and Grace goes in the same
     * open. Fails if Grace waits for one that isn't made any more.
     */
    @Test
    fun ofTwoThatWaitTheOneKeptTooLongMakesWay() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        unanswered {
            assertTrue(remove(phone) is RemovalEnd.Pending)
            assertTrue(phone.sync.removeMember(summary, ada.id, "Ada", view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) }) is RemovalEnd.Pending)
        }
        family.graceReplacesHerKeys()
        family.replacesTheirKeys("ada@example.org")
        val adas = intents(phone).last()
        phone.sync.outbox.keepRemoval(family.member.id, family.groupId, adas.copy(at = adas.at!! - 3 * 24 * 60 * 60_000L - 1_000))
        assertEquals(listOf(graceId, ada.id.lowercase()), intents(phone).map { it.userId })
        val (_, ended) = reopened(phone)
        assertEquals(listOf(RemovalEnd.Failed("Ada wasn’t removed from ${summary.name}. Remove them again if you still want to."), RemovalEnd.Removed), ended)
    }

    /*
     * Maya's own keys are new since the member list was made, and Grace manages the family: Maya's go on the list first,
     * Grace's never do, and she is stopped managing and removed. Where taking Maya's in gets no answer it goes on at the next
     * open. Fails if a change of roles her listed keys can't sign ends the removal.
     */
    @Test
    fun onesOwnNewKeysGoBeforeStoppingSomeoneManaging() {
        val phone = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, phone.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        family.mayaReplacedHerKeys()
        family.graceReplacesHerKeys()
        repeat(4) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        val first = phone.sync.removeMember(summary, graceId, "Grace", graceEntry(phone), demoteFirst = true)
        family.rotatingAnswers.clear()
        assertTrue("$first", first is RemovalEnd.Pending)
        assertEquals(listOf(graceId), intents(phone).map { it.userId })
        val (next, ended) = reopened(phone)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertEquals(setOf(samId, mayaId), view(next).members.map { it.userId.lowercase() }.toSet())
    }

    /* The server's no to that call ends it, pressed or going on by itself. Fails if it is said to go on for ever. */
    @Test
    fun aNoToOnesOwnNewKeysEndsTheRemoval() {
        val phone = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, phone.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        family.mayaReplacedHerKeys()
        fun pressed() = phone.sync.removeMember(summary, graceId, "Grace", graceEntry(phone), demoteFirst = true)
        val no = { _: String, _: JSONObject -> 403 to JSONObject().put("code", "forbidden").put("message", "Managers only.") }
        family.rotatingAnswers.add(no)
        assertEquals(RemovalEnd.Failed("Only someone who manages the family can do that."), pressed())
        assertTrue(intents(phone).isEmpty())
        unanswered { assertTrue(pressed() is RemovalEnd.Pending) }
        family.rotatingAnswers.add(no)
        val (next, ended) = reopened(phone)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Failed("Grace wasn’t removed from ${summary.name}.")), ended)
        assertTrue(intents(next).isEmpty())
        // One that somebody else has to finish first is said on the sheet too, never as going on.
        family.rotatingAnswers.add { _, _ -> 409 to JSONObject().put("code", "succession-due").put("message", "No.") }
        assertEquals(RemovalEnd.Failed("A manager needs to finish an earlier change first. Try again later."), pressed())
        assertTrue(intents(next).isEmpty())
        // Whatever route 3 names by then.
        family.rotatingAnswers.add { kind, body -> family.dueFoldIn = emptyList(); no(kind, body) }
        assertEquals(RemovalEnd.Failed("Only someone who manages the family can do that."), pressed())
        assertTrue(intents(next).isEmpty() && bodies("remove").isEmpty())
    }

    /*
     * A page answers in the server's place (a Wi-Fi sign-in, with a 200): nothing landed, so nobody is said to be out, and
     * the same call goes again at the next open. Fails if the page counts as the server's yes.
     */
    @Test
    fun aPageInTheServersPlaceTakesNobodyOut() {
        val phone = phone()
        val page = object : JSONObject() { override fun toString() = "<!doctype html><title>Sign in</title>" }
        repeat(8) { family.rotatingAnswers.add { _, _ -> 200 to page } }
        assertTrue(remove(phone) is RemovalEnd.Pending)
        family.rotatingAnswers.clear()
        assertTrue(view(phone).members.any { it.userId.equals(graceId, ignoreCase = true) })
        assertEquals(1, kept(phone).size)
        val (next, _) = reopened(phone)
        assertEquals(listOf("Grace is no longer in ${summary.name}."), said(next))
        assertEquals("the same call, never one signed again", 1, bodies("remove").map { it.toString() }.toSet().size)
    }

    /*
     * That call goes unanswered, pressed once or twice, and the no comes when it is sent again at the next open: Grace's
     * removal is over and said once. Fails if it goes on over that no, since nothing says the call was the removal's.
     */
    private fun ownNewKeysRefusedLater(presses: Int) {
        val phone = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, phone.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        family.mayaReplacedHerKeys()
        repeat(8) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        repeat(presses) { assertTrue(phone.sync.removeMember(summary, graceId, "Grace", graceEntry(phone), demoteFirst = true) is RemovalEnd.Pending) }
        family.rotatingAnswers.clear()
        assertEquals(1, kept(phone).size)
        family.rotatingAnswers.add { _, _ -> 403 to JSONObject().put("code", "forbidden").put("message", "Managers only.") }
        val told = ArrayList<CallEnd>()
        val (next, ended) = reopened(phone) { told.add(it) }
        assertEquals(emptyList<RemovalEnd>(), ended)
        assertEquals(listOf("Grace wasn’t removed from ${summary.name}."), told.map { (it as CallEnd.Refused).words })
        assertTrue(intents(next).isEmpty() && kept(next).isEmpty())
        val (after, again) = reopened(next) { told.add(it) }
        assertEquals("said once", 1, told.size)
        assertEquals(emptyList<RemovalEnd>(), again)
        assertEquals(emptyList<String>(), said(next) + said(after))
        assertTrue(view(after).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    @Test fun aNoToOnesOwnNewKeysHeardLaterEndsTheRemoval() = ownNewKeysRefusedLater(presses = 1)

    @Test fun aNoToOnesOwnNewKeysHeardLaterEndsARemovalPressedTwice() = ownNewKeysRefusedLater(presses = 2)

    /*
     * That call lands with nobody waiting, and the family can't be read right after: it is a step of the removal, which goes
     * on at the next open. Fails if a step passes for the removal itself.
     */
    @Test
    fun onesOwnNewKeysThatLandedUnheardAreAStep() {
        val phone = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, phone.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        family.mayaReplacedHerKeys()
        repeat(4) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(phone.sync.removeMember(summary, graceId, "Grace", graceEntry(phone), demoteFirst = true) is RemovalEnd.Pending)
        family.rotatingAnswers.clear()
        landsUnread(phone.folder)
        assertEquals(false, intents(phone).single().landed)
        val (next, ended) = reopened(phone)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /* The same with an answer at once: her own keys alone go on the list before it. */
    @Test
    fun onlyOnesOwnNewKeysGoBeforeStoppingSomeoneManaging() {
        val phone = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, phone.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        family.mayaReplacedHerKeys()
        family.graceReplacesHerKeys()
        val listed = family.creatorChain().roster().members.single { it.userId.equals(graceId, ignoreCase = true) }
        assertEquals(RemovalEnd.Removed, phone.sync.removeMember(summary, graceId, "Grace", graceEntry(phone), demoteFirst = true))
        assertEquals(listOf("rosters", "remove"), family.rotatingCalls.map { it.first })
        val after = roster(bodies("rosters").single()).members.single { it.userId.equals(graceId, ignoreCase = true) }
        assertEquals(listed.keyVersion, after.keyVersion)
        assertEquals(listOf(listed.kemPublicKeyDigest), listOf(after.kemPublicKeyDigest))
    }

    /*
     * Both have new keys, and Ada's entry isn't the one her removal was confirmed over any more: hers is let go of first, and
     * Grace is removed at the same open. Fails if Grace waits for one that isn't made any more.
     */
    @Test
    fun ofTwoThatWaitTheOneNobodyConfirmedMakesWay() {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        unanswered {
            assertTrue(remove(phone) is RemovalEnd.Pending)
            assertTrue(phone.sync.removeMember(summary, ada.id, "Ada", view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) }) is RemovalEnd.Pending)
        }
        family.samGivesBilling(ada.id)
        family.graceReplacesHerKeys()
        family.replacesTheirKeys("ada@example.org")
        assertEquals(listOf(graceId, ada.id.lowercase()), intents(phone).map { it.userId })
        val (next, ended) = reopened(phone)
        assertEquals(listOf(RemovalEnd.Failed("Ada wasn’t removed from ${summary.name}. Remove them again if you still want to."), RemovalEnd.Removed), ended)
        assertEquals(setOf(samId, mayaId, ada.id.lowercase()), view(next).members.map { it.userId.lowercase() }.toSet())
    }

    /*
     * Grace leaves by herself while her removal waits: marking her left is the removal, and she is said to be out. A leave the
     * hold meets first is marked at the next look. Fails if the manager is told to try again for something done.
     */
    @Test
    fun whoeverLeavesWhileTheirRemovalWaitsIsOut() {
        val phone = phone()
        keptUnsigned(phone)
        family.dueMarkLeft = listOf(graceId)
        family.holdAnswer = refuse("members-changed")
        val (next, ended) = reopened(phone)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertEquals("said twice", emptyList<String>(), said(next))
        assertEquals(listOf("rosters"), family.rotatingCalls.map { it.first })
        assertTrue(intents(phone).isEmpty())
    }

    /*
     * The list marking her left lands with its answer lost, and the next open hears of it: she is said to be out, once. Fails if
     * the removal is let go of with nobody told.
     */
    @Test
    fun aLeavingThatLandedUnheardIsSaidOnce() {
        val phone = phone()
        keptUnsigned(phone)
        family.dueMarkLeft = listOf(graceId)
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        val (looked, waits) = reopened(phone)
        assertTrue("$waits", waits.single() is RemovalEnd.Pending)
        assertEquals(emptyList<String>(), said(looked))
        assertEquals(1, kept(looked).size)
        // Heard of by the next change of the family, before any open goes on with removals: it is over at once.
        val changing = phone(looked.folder)
        runCatching { changing.sync.replaceKeys(summary, family.workspaceId) }
        assertTrue(intents(changing).isEmpty())
        val (next, ended) = reopened(changing)
        assertEquals(emptyList<RemovalEnd>(), ended)
        assertEquals(listOf("Grace is no longer in ${summary.name}."), said(next))
        assertTrue(intents(next).isEmpty())
    }

    /* An open that can't read the family once a call was sent, or (`known`) from its first look on: that look tells it what landed. */
    private fun landsUnread(folder: java.io.File, known: Boolean = false) {
        val served = server.extraRoutes
        var fails = false
        server.extraRoutes = { method, segments, query, body ->
            val asked = segments.any { it.equals(family.groupId, ignoreCase = true) }
            if (method == "GET" && asked && fails) 503 to JSONObject().put("message", "Unavailable.")
            else {
                if (method != "GET" && asked) fails = true
                served?.invoke(method, segments, query, body)
            }
        }
        val phone = phone(folder)
        view(phone)
        fails = known
        runCatching { phone.sync.resumeOutbox(summary) }
        server.extraRoutes = served
        assertTrue(kept(phone).isEmpty())
        assertEquals(1, intents(phone).size)
        assertEquals(emptyList<String>(), said(phone))
    }

    /*
     * Her removal, or a list marking her left, lands with nobody waiting, and the family can't be read right after: what became
     * of it is said at the next open that reads it, once. Fails if it is let go of before.
     */
    @Test
    fun aRemovalThatLandedIsSaidOnceTheFamilyIsRead() {
        for (byItsOwnCall in listOf(true, false)) {
            family = FamilyFixture(server)
            val first = phone()
            if (byItsOwnCall) {
                repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
                assertTrue(remove(first) is RemovalEnd.Pending)
            } else {
                keptUnsigned(first)
                family.dueMarkLeft = listOf(graceId)
                repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
                reopened(first)
            }
            assertEquals(1, kept(first).size)
            landsUnread(first.folder)
            val (next, ended) = reopened(first)
            assertEquals("$byItsOwnCall", listOf<RemovalEnd>(RemovalEnd.Removed), ended)
            assertEquals("said twice", emptyList<String>(), said(next))
            assertEquals(emptyList<RemovalEnd>(), reopened(first).second)
            assertTrue(intents(next).isEmpty())
        }
    }

    /* The same where Sam let her in again since, and days went by. Fails if she is removed again, or is said to be out or still in. */
    @Test
    fun nothingIsSaidOfSomebodyLetInAgainSinceTheirRemovalLanded() {
        val first = phone()
        family.repliesLost = 4
        assertTrue(remove(first) is RemovalEnd.Pending)
        family.samLetsInAgain(server.grace)
        landsUnread(first.folder, known = true)
        age(first, 4.0)
        val removes = bodies("remove").size
        val (next, ended) = reopened(first)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Changed), ended)
        assertEquals(emptyList<String>(), said(next))
        assertEquals(removes, bodies("remove").size)
        assertTrue(intents(next).isEmpty())
    }

    @Test
    fun aNoOnlySomebodyElseCanMendSaysWhy() {
        for ((code, why) in listOf("last-holder" to "Let someone else manage the family first.", "organizer" to "Make someone else the organizer first.",
            "root-mid-rotation" to "A family folder is stuck in a key change. Contact the server’s operator.", "too-large" to "That change is too large for this server.")) {
            family = FamilyFixture(server)
            val first = phone()
            keptUnsigned(first)
            family.rotatingAnswers.add { _, _ -> 409 to JSONObject().put("code", code).put("message", "No.") }
            assertEquals(listOf<RemovalEnd>(RemovalEnd.Failed("Grace wasn’t removed from ${summary.name}. $why")), reopened(first).second)
        }
    }

    @Test
    fun whoeverLeavesRightBeforeTheHoldIsMarkedAtTheNextLook() {
        val phone = phone()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "hold") refuse("members-changed").also { family.dueMarkLeft = listOf(graceId) } else served?.invoke(method, segments, query, body)
        }
        val end = remove(phone)
        assertTrue("$end", end is RemovalEnd.Pending)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(phone).second)
    }

    /*
     * A removal goes on with the due work, and what is due after it gets no answer: the family is read again all the same.
     * Fails if the page keeps showing her.
     */
    @Test
    fun aRemovalShowsWhateverBecomesOfTheRest() {
        val phone = phone()
        keptUnsigned(phone)
        family.graceReplacesHerKeys()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("groups", family.groupId) && family.rotatingCalls.isNotEmpty()) 503 to JSONObject().put("message", "Unavailable.")
            else served?.invoke(method, segments, query, body)
        }
        assertTrue(phone.sync.runDue(summary).removed)
    }

    /*
     * The due work marks Ada left, or takes Grace's new keys in, and the next look at what is due gets no answer: what landed
     * is told, so the family is read again. Fails if the page keeps the members as they were.
     */
    @Test
    fun whatLandedShowsWhateverBecomesOfTheRest() {
        for (leaving in listOf(true, false)) {
            family = FamilyFixture(server)
            val phone = phone()
            if (leaving) family.dueMarkLeft = listOf(server.another("ada$leaving@example.org", "Ada Lovelace").also(family::samLetsIn).id.lowercase())
            else family.graceReplacesHerKeys()
            familyRead { answered -> if (family.rotatingCalls.isEmpty()) answered else 503 to JSONObject().put("message", "Unavailable.") }
            val done = phone.sync.runDue(summary)
            assertEquals(1, family.rotatingCalls.size)
            assertEquals(leaving to !leaving, done.markedLeft to done.tookKeys)
        }
    }

    /* Every answer of route 3 from now on, as `edit` gives it back; returns how it was answered before. */
    private fun familyRead(edit: (Pair<Int, JSONObject>) -> Pair<Int, JSONObject>): () -> Unit {
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            val answered = served?.invoke(method, segments, query, body)
            if (method == "GET" && segments == listOf("groups", family.groupId) && answered != null) edit(answered) else answered
        }
        return { server.extraRoutes = served }
    }
    private fun withoutDue(vararg keys: String) = { (status, json): Pair<Int, JSONObject> ->
        val left = JSONObject(json.toString())
        if (keys.isEmpty()) left.remove("due") else keys.forEach { left.getJSONObject("due").remove(it) }
        status to left
    }

    /*
     * Ada left, and Grace is removed, pressed just now. What the server says of the family leaves out who left, whose keys are
     * other ones, or all that is due, or is another page's answer: the removal waits with nothing sent, and lands once the
     * server says it. Fails if it is read as "nobody left", or a removal just confirmed is given up over it.
     */
    @Test
    fun whoLeftIsNeverNobodyUnlessTheServerSaysSo() {
        val answers = listOf(withoutDue("markLeft"), withoutDue("foldIn"), withoutDue(), { _: Pair<Int, JSONObject> -> 200 to JSONObject() },
            { (status, json): Pair<Int, JSONObject> -> status to JSONObject(json.toString()).also { it.getJSONObject("due").put("markLeft", JSONArray().put(7)) } })
        for ((index, answer) in answers.withIndex()) {
            family = FamilyFixture(server)
            val phone = phone()
            val ada = server.another("ada$index@example.org", "Ada Lovelace").also(family::samLetsIn)
            val entry = graceEntry(phone)
            family.dueMarkLeft = listOf(ada.id.lowercase())
            val back = familyRead(answer)
            val end = phone.sync.removeMember(summary, graceId, "Grace", entry)
            assertTrue("$index: $end", end is RemovalEnd.Pending)
            assertEquals("$index", 0, family.rotatingCalls.size)
            back()
            val (next, ended) = reopened(phone)
            assertEquals("$index", listOf<RemovalEnd>(RemovalEnd.Removed), ended)
            assertEquals(setOf(samId, mayaId), view(next).members.map { it.userId.lowercase() }.toSet())
        }
    }

    /*
     * Maya manages the family no more and presses Remove on a page from before: refused in the server's words, and over. Fails if
     * it is said to go on by itself, because nobody but a manager is told who left.
     */
    @Test
    fun whoeverManagesNoMoreIsRefusedAtOnce() {
        val phone = phone()
        val entry = graceEntry(phone)
        family.samTakesManaging()
        familyRead(withoutDue("markLeft", "foldIn"))
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "remove-preview") 403 to JSONObject().put("code", "forbidden").put("message", "Managers only.")
            else served?.invoke(method, segments, query, body)
        }
        val end = phone.sync.removeMember(summary, graceId, "Grace", entry)
        assertTrue("$end", end is RemovalEnd.Failed)
        assertTrue(intents(phone).isEmpty() && family.rotatingCalls.isEmpty())
    }

    /*
     * A folder is owed a new key, and what the server says leaves out that Grace's own keys are new: the folder waits. Fails if
     * its new key goes out under the keys she had.
     */
    @Test
    fun aFolderWaitsWhereWhoseKeysAreNewIsLeftOut() {
        val phone = phone()
        family.graceReplacesHerKeys()
        family.dueRotations = listOf(family.workspaceId)
        val back = familyRead(withoutDue("foldIn"))
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertTrue(family.rotatingCalls.isEmpty())
        back()
        assertTrue(phone.sync.runDue(summary).tookKeys)
    }

    /*
     * Sam is owed the folder's key, and the folder a new one; once his is sent, the server's next answer leaves out what is due.
     * Fails if the rest goes on as the answer before it said.
     */
    @Test
    fun anAnswerWithoutWhatIsDueEndsThePass() {
        val phone = phone()
        family.dueGrants = listOf(family.workspaceId to samId)
        family.dueRotations = listOf(family.workspaceId)
        val left = withoutDue()
        familyRead { answered -> if (family.grantPosts.isEmpty()) answered else left(answered) }
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertEquals(1 to 0, family.grantPosts.size to family.rotatingCalls.size)
    }

    /* Grace's removal and Ada's, both kept with nothing signed. */
    private fun twoKept(): FamilyFixture.Phone {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        keptUnsigned(phone)
        val entry = view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) }
        unanswered { assertTrue(phone.sync.removeMember(summary, ada.id, "Ada", entry) is RemovalEnd.Pending) }
        return phone
    }

    /*
     * Two removals wait, and Maya manages the family no more: both end, and are said, though nobody tells her whose keys are
     * new. Fails if they stay, and go on by themselves should she manage it again.
     */
    @Test
    fun removalsOfWhoeverManagesNoMoreAllEnd() {
        val phone = twoKept()
        family.samTakesManaging()
        familyRead(withoutDue("markLeft", "foldIn"))
        val (next, ended) = reopened(phone)
        assertEquals(setOf("Grace", "Ada").map { RemovalEnd.Failed("$it wasn’t removed from ${summary.name}.") }.toSet<RemovalEnd>(), ended.toSet())
        assertTrue(intents(next).isEmpty() && family.rotatingCalls.isEmpty())
    }

    /*
     * Two removals wait, and whose keys are new can't be learnt: both wait on, and the opening goes on with the rest. Fails if
     * the whole opening fails over it, or one goes without knowing who comes first.
     */
    @Test
    fun removalsWaitWhereWhoComesFirstIsLeftOut() {
        val phone = twoKept()
        val back = familyRead(withoutDue("foldIn"))
        val (next, ended) = reopened(phone)
        assertTrue(ended.isEmpty() && family.rotatingCalls.isEmpty())
        assertEquals(2, intents(next).size)
        back()
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed, RemovalEnd.Removed), reopened(next).second)
    }

    /*
     * Maya's keys are new since the list was made, and the question for them is answered by another page (a Wi-Fi's) as she
     * removes Grace: it waits and goes on once HushOS answers. Fails if a removal just confirmed is given up over it.
     */
    @Test
    fun aRemovalWaitsWhereAnotherPageAnswersForOnesKeys() {
        phone()
        family.mayaReplacedHerKeys()
        val phone = family.phone()
        val entry = graceEntry(phone)
        val served = server.extraRoutes
        var asked = 0
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("auth", "identity")) 200 to JSONObject().also { asked++ } else served?.invoke(method, segments, query, body)
        }
        val end = phone.sync.removeMember(summary, graceId, "Grace", entry)
        assertTrue("$end", end is RemovalEnd.Pending && asked > 0)
        assertTrue(family.rotatingCalls.isEmpty())
        server.extraRoutes = served
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(phone).second)
    }

    /*
     * Grace left by herself while her removal waits; the list marking her left lands, and nothing of the family can be read
     * after it: she is out, and said to be. Fails if the next open lets go of it in silence.
     */
    @Test
    fun aLeavingThatLandedIsSaidWhateverCanBeReadAfter() {
        val phone = phone()
        keptUnsigned(phone)
        family.dueMarkLeft = listOf(graceId)
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && family.rotatingCalls.isNotEmpty() && segments.any { it.equals(family.groupId, ignoreCase = true) }) 503 to JSONObject().put("message", "Unavailable.")
            else served?.invoke(method, segments, query, body)
        }
        val (looked, ended) = reopened(phone)
        server.extraRoutes = served
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended + reopened(looked).second)
    }

    /*
     * A removal landed with nobody waiting and the family unread, and Maya manages it no more by the next look: Grace is said to
     * be out, or, let in again since, nothing is. Fails if the first is let go of in silence, or the second said not to have
     * been removed.
     */
    @Test
    fun aRemovalThatLandedIsSaidByWhoeverManagesNoMore() {
        for (again in listOf(false, true)) {
            family = FamilyFixture(server)
            val first = phone()
            family.repliesLost = 4
            assertTrue(remove(first) is RemovalEnd.Pending)
            if (again) family.samLetsInAgain(server.grace)
            landsUnread(first.folder, known = true)
            assertEquals(true, intents(first).single().landed)
            family.samTakesManaging()
            val next = phone(first.folder)
            next.sync.letGoOfRemovals(summary)
            assertEquals(if (again) emptyList() else listOf("Grace is no longer in ${summary.name}."), said(next))
            assertTrue(intents(next).isEmpty())
        }
    }

    /*
     * Ada's removal goes on by itself, and Grace started her account over; so too where Ben left and has to be marked first.
     * It ends, and says what to do about it. Fails if it says to remove Ada again, which can't help.
     */
    private fun stoppedBySomeonesNewAccount(leaving: Boolean) {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        val ben = server.another("ben@example.org", "Ben Okri").also(family::samLetsIn)
        unanswered { assertTrue(phone.sync.removeMember(summary, ada.id, "Ada", view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) }) is RemovalEnd.Pending) }
        family.graceStartsOver()
        if (leaving) family.dueMarkLeft = listOf(ben.id.lowercase())
        val (next, ended) = reopened(phone)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Failed("Ada wasn’t removed from ${summary.name}. Someone’s account changed. Press Continue first, then try again.")), ended)
        assertTrue(intents(next).isEmpty() && family.rotatingCalls.isEmpty())
    }
    @Test fun aRemovalStoppedBySomeonesNewAccountSaysWhatToDo() = stoppedBySomeonesNewAccount(leaving = false)
    @Test fun aRemovalStoppedAfterSomeoneLeftSaysWhatToDo() = stoppedBySomeonesNewAccount(leaving = true)

    /*
     * Ada left, and Grace's keys change while Ada is being marked left before Grace is removed, with a link and without one:
     * both go on one list, also where the server names her among the changed no more. Fails if the later look takes Grace's
     * keys in, gives them the folder's new key, or stops the removal over them.
     */
    private fun keysChangeAsTheDepartedAreMarked(change: () -> Unit) {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        val entry = graceEntry(phone)
        family.dueMarkLeft = listOf(ada.id.lowercase())
        asIdentitiesAreAsked(change)
        assertEquals(RemovalEnd.Removed, phone.sync.removeMember(summary, graceId, "Grace", entry))
        assertEquals(listOf("remove"), family.rotatingCalls.map { it.first })
        assertEquals(setOf(samId, mayaId), grantees(bodies("remove").single()))
        assertEquals(setOf(samId, mayaId), view(phone).members.map { it.userId.lowercase() }.toSet())
    }
    @Test fun linkedKeysChangedAsTheDepartedAreMarkedChangeNothing() = keysChangeAsTheDepartedAreMarked { family.graceReplacesHerKeys() }
    @Test fun otherKeysChangedAsTheDepartedAreMarkedChangeNothing() = keysChangeAsTheDepartedAreMarked {
        family.graceStartsOver()
        family.dueFoldIn = emptyList()
    }

    /*
     * Ada is removed while Grace has new keys, and what the server says of Grace is missing something: her signature over
     * them, or all of it. That's no answer, so the removal waits, and lands once it is there. Fails if the call goes out
     * without her, or the removal is given up.
     */
    private fun anAnswerWithout(edit: (JSONObject) -> Unit) {
        val phone = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        val entry = view(phone).members.single { it.userId.equals(ada.id, ignoreCase = true) }
        family.graceReplacesHerKeys()
        val served = server.extraRoutes
        rowsOf(graceId, edit)
        val end = phone.sync.removeMember(summary, ada.id, "Ada", entry)
        assertTrue("$end", end is RemovalEnd.Pending)
        assertTrue(family.rotatingCalls.isEmpty())
        server.extraRoutes = served
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(phone).second)
        assertEquals(server.grace.keys.signingPublicKey, roster(bodies("remove").single()).members.single { it.userId == graceId }.signingPublicKey)
    }
    @Test fun keysWithoutTheirSignatureAreNoAnswer() = anAnswerWithout { it.getJSONObject("identity").remove("keysSignature") }
    @Test fun someoneMissingInTheAnswerIsNoAnswer() = anAnswerWithout { it.remove("identity") }

    /*
     * Maya's own keys were replaced elsewhere, and once more between what the server says of the members and of her account:
     * the removal waits, and lands on the next look. Fails if one call is made from two answers that differ, which the core
     * refuses for good.
     */
    @Test
    fun twoAnswersThatDifferAreNoAnswer() {
        val phone = phone()
        val entry = graceEntry(phone)
        family.mayaReplacedHerKeys()
        val served = server.extraRoutes
        // At every look at the account's own, so whatever was said of the members before it differs.
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("auth", "identity")) family.mayaReplacedHerKeys()
            served?.invoke(method, segments, query, body)
        }
        val end = phone.sync.removeMember(summary, graceId, "Grace", entry)
        server.extraRoutes = served
        assertTrue("$end", end is RemovalEnd.Pending)
        assertTrue(family.rotatingCalls.isEmpty())
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(phone).second)
    }

    /*
     * Maya's own keys were replaced elsewhere, and the server is too busy to say which she has, or which she had, as she
     * removes Grace: the removal waits, and lands once it answers. A session that ended is one. Fails if a busy moment gives
     * up a removal somebody confirmed.
     */
    @Test
    fun aBusyMomentAboutOnesOwnKeysKeepsTheRemoval() {
        val phone = phone()
        val entry = graceEntry(phone)
        family.mayaReplacedHerKeys()
        val served = server.extraRoutes
        for (route in listOf(listOf("auth", "identity"), listOf("auth", "identity", "history"))) for (status in listOf(408, 429, 503, 401)) {
            server.extraRoutes = { method, segments, query, body ->
                if (method == "GET" && segments == route) status to JSONObject().put("message", "No.") else served?.invoke(method, segments, query, body)
            }
            val end = runCatching { phone.sync.removeMember(summary, graceId, "Grace", entry) }
            if (status == 401) assertTrue("$route: $end", end.exceptionOrNull() is com.hushos.app.data.drive.NotAuthenticated)
            else assertTrue("$route $status: $end", end.getOrThrow() is RemovalEnd.Pending)
        }
        assertTrue(family.rotatingCalls.isEmpty())
        server.extraRoutes = served
        assertEquals(RemovalEnd.Removed, phone.sync.removeMember(summary, graceId, "Grace", entry))
    }

    /*
     * A key change still runs in the family folder, and what the server gives of it, as the removal finishes it first, is busy or
     * of no use to the app: nothing is sent, the removal is kept, and it lands at the next open. Fails if an answer that says
     * nothing of Grace gives up her removal.
     */
    @Test
    fun aRunThatCantBeReadForNowKeepsTheRemoval() {
        val phone = phone()
        val root = server.node(family.rootId)
        server.startRun(root.id, root.keyEpoch)
        family.run = Triple(java.util.UUID.randomUUID().toString(), root.id, root.keyEpoch)
        val elsewhere = JSONObject().put("rotation", JSONObject().put("targetEpoch", root.keyEpoch)).put("nextCursor", JSONObject.NULL).put("done", false)
            .put("nodes", JSONArray().put(root.json().put("workspaceId", java.util.UUID.randomUUID().toString())))
        for ((what, answer) in listOf("busy" to (503 to JSONObject().put("message", "Unavailable.")), "another drive's" to (200 to elsewhere))) {
            var asked = 0
            server.falseReply = { _, path -> if (path.endsWith("/rotation/work")) answer.also { asked++ } else null }
            val end = remove(phone)
            assertTrue("$what: $end", end is RemovalEnd.Pending && asked > 0)
            assertTrue(family.rotatingCalls.isEmpty())
            assertEquals(listOf(graceId), intents(phone).map { it.userId })
        }
        server.falseReply = null
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(phone).second)
        assertFalse(view(phone).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Maya's keys were replaced on another device, and Sam took them into the member list before this phone, open with the
     * earlier ones, looked again: the page never says her account is wrong there, now or after the app is started again. With
     * no answer about her keys nothing is accepted. Fails if the list is judged, for good, by the keys the phone happened to
     * have open.
     */
    @Test
    fun aListNamingOnesOwnNewKeysIsRightFromTheStart() {
        val phone = phone()
        family.mayaReplacedHerKeys()
        family.samContinuesWith(server.me, listOf(GroupRole.MEMBERS))
        family.dueFoldIn = emptyList()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("auth", "identity")) 503 to JSONObject().put("message", "No.") else served?.invoke(method, segments, query, body)
        }
        val unsure = phone.sync.sync(summary)
        assertTrue("$unsure", unsure is FamilyState.Failed && unsure.transient)
        server.extraRoutes = served
        assertEquals(listOf(false, false), listOf(view(phone).ownEntryWrong, view(family.phone(phone.folder)).ownEntryWrong))
    }

    /*
     * Grace started over, and this phone found no link to her keys. A manager let her back in on the web, and she then
     * replaced those keys, which this phone never saw in between: they are taken in. Fails if what was found about one entry
     * is held against the next.
     */
    @Test
    fun anotherEntryIsLookedAtAnew() {
        val phone = phone()
        family.graceStartsOver()
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertEquals(emptyList<String>(), phone.sync.newKeysDue(summary.id, phone.sync.members(summary.id).due!!))
        family.samContinuesWith(server.grace, emptyList())
        family.dueFoldIn = emptyList()
        server.memberLinks.clear()
        family.graceReplacesHerKeys()
        view(phone)
        assertEquals(listOf(graceId), phone.sync.newKeysDue(summary.id, phone.sync.members(summary.id).due!!))
        assertTrue(phone.sync.runDue(summary).tookKeys)
    }

    /*
     * After Grace is marked left, the folder's previous key is served as something that doesn't open, and the server refuses
     * it when this phone puts it again: the pass still ends with its report, and the key goes at the next open. Fails if one
     * folder's failure throws away what the pass did before it.
     */
    @Test
    fun aPreviousKeyRefusedStillEndsThePassWithItsReport() {
        val phone = phone()
        family.dueMarkLeft = listOf(graceId)
        assertTrue(phone.sync.runDue(summary).markedLeft)
        val root = server.node(family.rootId)
        // The key change this phone just started, still to be walked: only while one runs is a previous key put again.
        server.startRun(root.id, root.keyEpoch)
        family.run = Triple(java.util.UUID.randomUUID().toString(), root.id, root.keyEpoch)
        val good = root.previous!!
        val junk = base64urlEncode(ByteArray(base64urlDecode(good.first).size) { 7 })
        root.previous = good.copy(first = junk)
        family.previousRootRefusal = 503 to JSONObject().put("message", "HushOS is temporarily unavailable.")
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertEquals(1, family.previousRoots.size)
        family.previousRootRefusal = null
        assertEquals(1, phone.sync.runDue(summary).repaired)
        assertFalse(root.previous!!.first == junk)
    }

    /*
     * Route 3 says Sam is owed the family folder's key (a call owing more than 256 grants carried a full 256 and left his):
     * this manager's phone (Maya's) fills it on route 22 at the next open, before any other due work, as a grant to Sam.
     * Fails if a phone leaves owed grants for the web to fill, or posts one to anyone else.
     */
    @Test
    fun grantsRouteThreeSaysAreOwedAreFilledAtTheNextOpen() {
        val phone = phone()
        family.dueGrants = listOf(family.workspaceId to samId)
        phone.sync.runDue(summary)
        val (workspace, body) = family.grantPosts.single()
        assertEquals(family.workspaceId, workspace)
        val grantees = org.json.JSONObject(body).getJSONArray("grants").let { list -> (0 until list.length()).map { list.getJSONObject(it).getString("granteeUserId").lowercase() } }
        assertEquals(listOf(samId), grantees)
    }

    /*
     * Grace and Sam are owed the family folder's key, and the list doesn't name Grace's new keys yet: Sam gets his all the
     * same, and nothing goes to her. Fails if one who can't be given theirs keeps it from everybody else.
     */
    @Test
    fun aFolderKeyOwedReachesTheOthersWhereOneCantBeGivenTheirs() {
        val phone = phone()
        family.graceStartsOver()
        family.dueGrants = listOf(family.workspaceId to graceId, family.workspaceId to samId)
        phone.sync.runDue(summary)
        val grantees = family.grantPosts.flatMap { (_, body) ->
            org.json.JSONObject(body).getJSONArray("grants").let { list -> (0 until list.length()).map { list.getJSONObject(it).getString("granteeUserId").lowercase() } }
        }
        assertEquals(listOf(samId), grantees)
    }

    /*
     * Route 3 says the folder is owed new keys (a share or link stopped there): its key is replaced (route 24), granted to
     * every member. Fails if a folder owed new keys keeps the old one.
     */
    @Test
    fun aFolderOwedNewKeysGetsThemAtTheNextOpen() {
        val phone = phone()
        family.dueRotations = listOf(family.workspaceId)
        assertEquals(1, phone.sync.runDue(summary).rotated)
        val body = bodies("rotations").single()
        assertEquals(setOf(samId, mayaId, graceId), grantees(body))
        assertEquals(2, body.getJSONObject("rotation").getInt("toVersion"))
        assertTrue(view(phone).areas.single().opened)
    }

    /*
     * The same while Grace started her account over: the folder's keys would go to the keys the member list names, which she
     * doesn't have, so the folder waits. Fails if a phone tries all the same, and says so at every open.
     */
    @Test
    fun aFolderOwedNewKeysWaitsForMembersOwn() {
        val phone = phone()
        family.graceStartsOver()
        family.dueRotations = listOf(family.workspaceId)
        repeat(2) { assertEquals(DueDone(), phone.sync.runDue(summary)) }
        assertTrue(family.rotatingCalls.isEmpty())
    }

    /*
     * The same while Grace, with new keys, is being removed: that goes first and gives the folder its new keys. Fails if the
     * folder is tried before it, or once more after.
     */
    @Test
    fun aRemovalGoesBeforeAFoldersOwnNewKeys() {
        val phone = phone()
        keptUnsigned(phone)
        family.graceReplacesHerKeys()
        family.dueRotations = listOf(family.workspaceId)
        assertEquals(DueDone(removed = true), phone.sync.runDue(summary))
        assertEquals(listOf("remove"), family.rotatingCalls.map { it.first })
    }

    /*
     * Delete family folder: one roster with the folder's tombstone and nothing else (no key, grant or rotation), and the
     * folder leaves the family. Fails if a deletion lists a key, rotates anything or grants it to anyone.
     */
    @Test
    fun aDeletionCarriesOneTombstoneAndNothingElse() {
        val phone = phone()
        assertEquals(FolderEnd.Landed, phone.sync.deleteFolder(summary, family.workspaceId))
        val body = bodies("delete").single()
        val rows = roster(body).areas
        assertEquals(1, rows.size)
        assertTrue(rows.single().retired && rows.single().workspaceId == family.workspaceId)
        assertFalse(body.has("grants") || body.has("rotation") || body.has("rotations"))
        assertTrue(view(phone).areas.isEmpty())
    }

    /*
     * A folder's deletion gets no answer, and is sent again after a relaunch; more files came in to it by then. Fails if it doesn't
     * carry what was said as it was asked, each time, if the refused one is kept or said to have gone, or if the folder isn't there
     * again, open, as the server has it.
     */
    @Test
    fun aKeptDeletionCarriesWhatWasSaidAndRefusedLeavesTheFolder() {
        val first = phone()
        val told = listOf(com.hushos.core.WaitingTold("5f0c0b1e-0000-4000-8000-000000000001", 3u, "2026-12-30T10:11:12.123456Z"))
        repeat(6) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(first.sync.deleteFolder(summary, family.workspaceId, told) is FolderEnd.Pending)
        val before = bodies("delete").size
        family.rotatingAnswers.clear()
        family.rotatingAnswers.add { _, _ -> refuse("files-waiting", JSONObject().put("waiting", JSONArray().put(JSONObject().put("linkId", told[0].linkId).put("files", 5).put("until", "2026-12-30T10:11:12.123457Z")))) }
        val next = phone(first.folder)
        val words = ArrayList<String?>()
        next.sync.resumeOutbox(summary, told = { route, end -> words += KeptEnd.of("", route, end)?.notice(summary.name) { null } })
        assertEquals(listOf("A family folder wasn’t deleted: more files came in."), words)
        assertEquals(before + 1, bodies("delete").size)
        for (body in bodies("delete")) {
            val sent = body.getJSONArray("waiting")
            assertEquals(1, sent.length())
            assertEquals(Triple(told[0].linkId, 3, told[0].until), sent.getJSONObject(0).let { Triple(it.getString("linkId"), it.getInt("files"), it.getString("until")) })
        }
        assertTrue(kept(next).isEmpty())
        assertTrue(view(next).areas.single { it.workspaceId.equals(family.workspaceId, ignoreCase = true) }.openable)
        // Deleted by hand then, with nothing kept in its way.
        assertEquals(FolderEnd.Landed, next.sync.deleteFolder(summary, family.workspaceId, emptyList()))
    }

    /*
     * Codex #281 1: a removal kept unanswered, then the next open's due work (a folder owed new keys) while the server still
     * doesn't answer: the kept removal goes first and, still unanswered, nothing new is staged (DueDone.deferred). Answered, it
     * lands, and its rotation was what was due. Fails if a due roster overtakes a kept removal, leaving the person in.
     */
    @Test
    fun dueWorkWaitsWhileAKeptRemovalIsUnresolved() {
        val phone = phone()
        repeat(6) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(phone) is RemovalEnd.Pending)
        family.dueRotations = listOf(family.workspaceId)
        assertTrue(phone.sync.runDue(summary).deferred)
        assertTrue(bodies("rotations").isEmpty())
        assertEquals(listOf(CallEnd.Landed), phone.sync.resumeOutbox(summary).values.toList())
        assertFalse(view(phone).members.any { it.userId.equals(graceId, ignoreCase = true) })
        assertEquals(DueDone(), phone.sync.runDue(summary))
        assertTrue(bodies("rotations").isEmpty())
    }

    /*
     * Codex #281 round 2, 1: a removal kept unanswered holds every new call back, whatever it is (here a folder's deletion),
     * after a relaunch too: while it is unanswered the deletion is refused and nothing of it sent; answered, the removal goes
     * first and lands, then the deletion. Fails if any call is staged over a kept one (the removal would be dropped as
     * overtaken and its person stay in the family).
     */
    @Test
    fun aKeptRemovalHoldsEveryNewCallBackAndGoesFirstAfterARelaunch() {
        val first = phone()
        repeat(6) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        assertEquals(FolderEnd.Refused(earlierWaiting(summary.name)), first.sync.deleteFolder(summary, family.workspaceId))
        assertTrue(bodies("delete").isEmpty())
        assertEquals(1, kept(first).size)
        val next = phone(first.folder)
        assertEquals(FolderEnd.Landed, next.sync.deleteFolder(summary, family.workspaceId))
        assertTrue(family.rotatingCalls.indexOfLast { it.first == "remove" } < family.rotatingCalls.indexOfFirst { it.first == "delete" })
        val now = view(next)
        assertFalse(now.members.any { it.userId.equals(graceId, ignoreCase = true) })
        assertTrue(now.areas.isEmpty())
    }

    /*
     * Codex #281 round 2, 2: the folder's tags don't open when the removal is staged, and reading them again fails (the
     * process could as well have died there): the entry is kept marked for its recheck, never sendable as it is. After a
     * relaunch the resume reads them again first, notes what still didn't open, then sends; it lands and says so. Fails if
     * an entry carrying emptied documents is sent without the read-again and its word.
     */
    @Test
    fun anEntryWithEmptiedDocumentsIsNeverSentBeforeItsRecheckAfterARelaunch() {
        val first = phone()
        family.documents["tags"] = 1 to com.hushos.core.base64urlEncode(ByteArray(80) { 7 })
        // The list of shares is seen first and settled before the folder is gathered; then every kind is read in order
        // (add-links and family-shares, none here, then tags): the read after the tags fails.
        family.documentsFailFrom = 6
        // No answer is pending, the removal kept for the next open as well as its entry.
        assertTrue(remove(first) is RemovalEnd.Pending)
        assertEquals(1, kept(first).size)
        assertTrue(bodies("remove").isEmpty())
        family.documentsFailFrom = Int.MAX_VALUE
        val reads = family.documentReads.get()
        val next = phone(first.folder)
        assertEquals(listOf(CallEnd.Landed), next.sync.resumeOutbox(summary).values.toList())
        // The folder gathered again with every kind it carries, its list of shares settled first: that list and the one of links (still none) and the tags.
        assertEquals("read again before it was sent", reads + 4, family.documentReads.get())
        assertEquals(listOf(clearedWords("tags")), next.sync.takeCleared(family.groupId))
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 2, 3: removing Grace meets `left-due` for Ada, and marking Ada left gets no answer. Grace's removal is
     * kept as an intent on the phone; after a relaunch the resume sends the kept mark-left, then goes on with Grace's removal,
     * which lands. Fails if "remove Grace next time" lives only in a return value and dies with the process.
     */
    @Test
    fun aRemovalStoppedByADepartureGoesOnAfterARelaunch() {
        val first = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.waiting(ada, "ada@example.org", "Ada Lovelace")
        assertEquals(LetIn.Landed, first.sync.letIn(summary, family.pendingRows.map(PendingPerson::from).single()))
        val adaId = ada.id.lowercase()
        family.rotatingAnswers.add { _, _ -> leftDue(adaId) }
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        assertEquals(listOf(graceId), first.sync.outbox.removals(family.member.id, family.groupId).map { it.userId })
        val next = phone(first.folder)
        val continued = ArrayList<Pair<String, RemovalEnd>>()
        next.sync.resumeOutbox(summary, continued = { removal, end -> continued.add(removal.userId to end) })
        assertEquals(listOf(graceId to RemovalEnd.Removed), continued)
        val members = view(next).members.map { it.userId.lowercase() }
        assertFalse(adaId in members || graceId in members)
        assertTrue(next.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
    }

    /*
     * Codex #281 2: the folder's tags open when first read; a member writes junk over them before the call is sent
     * (`document-stale`). The rebuild reads them again once more, carries them on empty, and the note is kept with the entry:
     * after no answer and a relaunch, the resumed call lands and says the tags started again empty. Fails if a document that
     * didn't open in a rebuild is emptied without a second read or a word.
     */
    @Test
    fun aDocumentClearedInARebuildIsReadAgainAndSaidWhenItLandsAfterARelaunch() {
        val first = phone()
        family.documents["tags"] = 1 to family.sealedTags(1, """{"version":2,"tags":[{"id":"t1","name":"Recipes"}],"items":{}}""")
        family.rotatingAnswers.add { _, _ ->
            family.documents["tags"] = 2 to com.hushos.core.base64urlEncode(ByteArray(80) { 9 })
            refuse("document-stale", JSONObject().put("workspaceId", family.workspaceId).put("kind", "tags")
                .put("stale", JSONArray().put(JSONObject().put("workspaceId", family.workspaceId).put("kind", "tags"))))
        }
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        server.requests.clear()
        assertTrue(remove(first) is RemovalEnd.Pending)
        // Read when gathered, read in the rebuild, and read once more when it didn't open there.
        assertEquals(3, server.requests.count { it.contains("/documents/tags") })
        assertTrue("nothing said before it lands", first.sync.takeCleared(family.groupId).isEmpty())
        val next = phone(first.folder)
        assertEquals(listOf(CallEnd.Landed), next.sync.resumeOutbox(summary).values.toList())
        assertEquals(listOf(clearedWords("tags")), next.sync.takeCleared(family.groupId))
    }

    /*
     * Codex #281 round 3, 1: only the removal's intent is left on the phone, and at the next open the server doesn't answer
     * (503): the continued removal is pending and its intent stays. Answered at the open after (a fresh process), it lands.
     * Fails if a transient failure counts as a definite end and the removal is never made.
     */
    @Test
    fun aRemovalIntentOutlivesATransientFailureAndAProcess() {
        val first = phone()
        first.sync.outbox.keepRemoval(family.member.id, family.groupId, FamilyOutbox.Removal(graceId, "Grace", emptyList(), false, FamilyOutbox.Membership.of(graceEntry(first))))
        family.rostersFail = true
        val ended = ArrayList<RemovalEnd>()
        first.sync.resumeOutbox(summary, continued = { _, end -> ended.add(end) })
        assertTrue(ended.single() is RemovalEnd.Pending)
        assertEquals(listOf(graceId), first.sync.outbox.removals(family.member.id, family.groupId).map { it.userId })
        family.rostersFail = false
        val next = phone(first.folder)
        ended.clear()
        next.sync.resumeOutbox(summary, continued = { _, end -> ended.add(end) })
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertTrue(next.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 3, 3: a removal lands carrying the folder's tags on empty, and the process dies before anything was
     * said. The words are kept on the phone until taken: the next process says them, once. Fails if the warning lives only
     * in memory between the landing and the screen.
     */
    @Test
    fun aClearedDocumentsWarningOutlivesTheProcessUntilItIsSaid() {
        val first = phone()
        family.documents["tags"] = 1 to com.hushos.core.base64urlEncode(ByteArray(80) { 7 })
        assertEquals(RemovalEnd.Removed, remove(first))
        val next = phone(first.folder)
        assertEquals(listOf(clearedWords("tags")), next.sync.takeCleared(family.groupId))
        assertTrue(next.sync.takeCleared(family.groupId).isEmpty())
    }

    /*
     * Codex #281 round 4, 1: the very first removal of Grace meets a sync that gets no answer (503), before any preview or
     * call. It is pending, and its intent is already kept: after a relaunch the resume removes her. Fails if a removal says
     * "kept for later" with nothing kept (the intent written only after the preview).
     */
    @Test
    fun aFirstRemovalIsKeptBeforeAnythingIsAskedOfTheServer() {
        val first = phone()
        val since = graceEntry(first)
        family.rostersFail = true
        assertTrue(first.sync.removeMember(summary, graceId, "Grace", since) is RemovalEnd.Pending)
        assertTrue("nothing asked", family.holdsAsked.isEmpty())
        assertEquals(listOf(graceId), first.sync.outbox.removals(family.member.id, family.groupId).map { it.userId })
        family.rostersFail = false
        val next = phone(first.folder)
        val ended = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, end -> ended.add(end) })
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
        assertTrue(next.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
    }

    /*
     * Codex #281 round 4, 2: Grace manages the family, and taking that from her first keeps meeting another manager's change
     * (`stale`, three times): nothing definite was said, so the removal is pending and its intent kept. After a relaunch the
     * resume demotes and removes her. Fails if a demotion that may pass next time ends the removal as failed and forgets it.
     */
    @Test
    fun aDemotionThatKeepsChangingKeepsTheRemoval() {
        val first = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, first.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        repeat(3) {
            family.memberAnswers.add { _ ->
                family.samChangesTheList()
                409 to JSONObject().put("code", "stale").put("message", "Another change to the family landed first.")
            }
        }
        val end = first.sync.removeMember(summary, graceId, "Grace", graceEntry(first), demoteFirst = true)
        assertTrue("$end", end is RemovalEnd.Pending)
        assertEquals(listOf(graceId), first.sync.outbox.removals(family.member.id, family.groupId).map { it.userId })
        assertTrue("members" in view(first).members.single { it.userId.equals(graceId, ignoreCase = true) }.roles)
        val next = phone(first.folder)
        val ended = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, it -> ended.add(it) })
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 4, 4: the folder's tags don't open when the removal is staged, even read again, and are noted. Before
     * the call lands the server says `document-stale` for them, and by now they are whole: the rebuild reads them fine, so
     * the note goes with it. After no answer and a relaunch the call lands and nothing is said. Fails if an old note outlives
     * a rebuild that read the document, warning that tags were emptied when they weren't.
     */
    @Test
    fun aNoteGoesWhenARebuildReadsTheDocumentAfterARelaunch() {
        val first = phone()
        family.documents["tags"] = 1 to com.hushos.core.base64urlEncode(ByteArray(80) { 7 })
        family.rotatingAnswers.add { _, _ ->
            family.documents["tags"] = 2 to family.sealedTags(2, """{"version":2,"tags":[{"id":"t1","name":"Recipes"}],"items":{}}""")
            refuse("document-stale", JSONObject().put("workspaceId", family.workspaceId).put("kind", "tags")
                .put("stale", JSONArray().put(JSONObject().put("workspaceId", family.workspaceId).put("kind", "tags"))))
        }
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        val keptCall = kept(first).single()
        assertTrue("noted after the rebuild read them", first.sync.outbox.cleared(family.member.id, family.groupId, keptCall.outboxId).isEmpty())
        val next = phone(first.folder)
        assertEquals(listOf(CallEnd.Landed), next.sync.resumeOutbox(summary).values.toList())
        assertTrue(next.sync.takeCleared(family.groupId).isEmpty())
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 6, 1: Grace's removal lands but every reply is lost, so the phone keeps the call and the intent. Sam
     * then lets her in again on his device. After a relaunch the replay is recognised as landed: the intent is retired with
     * it, before its entry goes, and nothing continues it. Fails if the intent outlives the landing and a second removal,
     * which nobody confirmed, is signed over her new membership.
     */
    @Test
    fun aLandedRemovalWhoseReplyWasLostIsNeverMadeAgainAfterAReadmission() {
        val first = phone()
        family.repliesLost = 4
        assertTrue(remove(first) is RemovalEnd.Pending)
        assertEquals(listOf(graceId), first.sync.outbox.removals(family.member.id, family.groupId).map { it.userId })
        assertEquals(1, kept(first).size)
        family.samLetsInAgain(server.grace)
        val removes = bodies("remove").size
        val next = phone(first.folder)
        val continued = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, end -> continued.add(end) })
        assertEquals("nothing continued", emptyList<RemovalEnd>(), continued)
        assertEquals("she is back in", emptyList<String>(), said(next))
        assertEquals("no second removal", removes, bodies("remove").size)
        assertTrue(next.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
        assertTrue(kept(next).isEmpty())
        assertTrue(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 6, 2: a removal of Grace is kept as an intent against her entry as Maya saw it, and Sam changes that
     * entry before the next open (here he gives her billing; leaving and being let in again moves it the same way). The
     * continued removal acts on nothing it wasn't confirmed against: it ends as changed, nothing staged, the intent gone.
     * Fails if an intent removes whatever membership the person has by then.
     */
    @Test
    fun anIntentNeverActsOnAMembershipNobodyConfirmed() {
        val first = phone()
        first.sync.outbox.keepRemoval(family.member.id, family.groupId, FamilyOutbox.Removal(graceId, "Grace", emptyList(), false, FamilyOutbox.Membership.of(graceEntry(first))))
        family.samGivesBilling(graceId)
        val next = phone(first.folder)
        val continued = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, end -> continued.add(end) })
        assertEquals("still in, so never said as gone", listOf<RemovalEnd>(RemovalEnd.Failed("Grace wasn’t removed from ${summary.name}. Remove them again if you still want to.")), continued)
        assertTrue("nothing staged", family.rotatingCalls.isEmpty())
        assertTrue(family.holdsAsked.isEmpty())
        assertTrue(next.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
        assertTrue(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 6, 3: Grace manages the family; taking that from her lands but every reply is lost, and the process
     * dies. The intent already names the version that demotion takes, so after a relaunch the replayed demotion is
     * recognised and her entry as it left her is still the membership confirmed: she is removed. Fails if the binding to
     * the demotion lives only in memory and the removal is dropped as changed.
     */
    @Test
    fun aRemovalWhoseDemotionLandedUnheardGoesOnAfterARelaunch() {
        val first = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, first.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        repeat(4) {
            family.memberAnswers.add { body ->
                family.apply(body, null)
                503 to JSONObject().put("message", "Unavailable.")
            }
        }
        val end = first.sync.removeMember(summary, graceId, "Grace", graceEntry(first), demoteFirst = true)
        assertTrue("$end", end is RemovalEnd.Pending)
        assertTrue("demoted on the server", "members" !in family.creatorChain().roster().members.single { it.userId.equals(graceId, ignoreCase = true) }.roles.map { it.name.lowercase() })
        val next = phone(first.folder)
        val continued = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, it -> continued.add(it) })
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), continued)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 6, 4: Sam changes Grace's entry after the removal's last read but before the call is built (as its
     * hold is placed again). The build checks the very list the call is signed over: nothing is staged, and the removal
     * ends as changed. Fails if a removal is signed over a membership nobody confirmed because it changed in that gap.
     */
    @Test
    fun aRemovalIsNeverSignedOverAnEntryThatChangedBeforeTheBuild() {
        val phone = phone()
        val since = graceEntry(phone)
        var holds = 0
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path.endsWith("/hold") && ++holds == 2) family.samGivesBilling(graceId)
        }
        assertEquals("still in, so never said as gone", RemovalEnd.Moved, phone.sync.removeMember(summary, graceId, "Grace", since))
        server.beforeAnswer = null
        assertTrue("nothing staged", bodies("remove").isEmpty())
        assertTrue(phone.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
        assertTrue(view(phone).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 7, 1: a group key's standalone succession has moved the chain's revision past the member list's
     * version. Grace manages the family; taking that from her lands, and her entry then sits at the member list's next
     * version, which the intent was bound to: she is removed. Fails if the demotion is bound to the chain's revision (the
     * removal would end as moved, and she would stay).
     */
    @Test
    fun aDemotionIsBoundToTheMemberListVersionNotTheChainRevision() {
        val first = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, first.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        family.standaloneSuccessions = 1
        val steps = ArrayList<RemovalStep>()
        assertEquals(RemovalEnd.Removed, first.sync.removeMember(summary, graceId, "Grace", graceEntry(first), demoteFirst = true) { steps.add(it) })
        assertEquals(RemovalStep.DEMOTE, steps.first())
        assertFalse(view(first).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 7, 2: the server answers the hold with `members-changed`. Grace is still in the family: said as the
     * family having changed (the web's words), never as her being gone; once she is gone, as gone. Fails if a person who is
     * still in the family is reported as no longer in it.
     */
    @Test
    fun aMembersChangedAnswerSaysGoneOnlyWhenTheyAre() {
        val phone = phone()
        family.holdAnswer = refuse("members-changed")
        assertEquals(RemovalEnd.Moved, remove(phone))
        val since = graceEntry(phone)
        family.holdAnswer = null
        assertEquals(RemovalEnd.Removed, remove(phone))
        assertEquals(RemovalEnd.Changed, phone.sync.removeMember(summary, graceId, "Grace", since))
        assertTrue(phone.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
    }

    /*
     * Codex #281 round 8: Grace's removal is kept unanswered, then its entry can no longer be opened on this phone (here
     * overwritten). After a relaunch the resume deletes it and says the change was lost and must be made again; the intent
     * goes with it, so nothing signs a fresh removal behind that word. Fails if an entry's end for good leaves its intent.
     */
    @Test
    fun aRemovalLostUnopenedTakesItsIntentWithIt() {
        val first = phone()
        repeat(6) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        val entry = kept(first).single()
        assertEquals(entry.outboxId.lowercase(), first.sync.outbox.removals(family.member.id, family.groupId).single().outboxId)
        first.sync.outbox.put(family.member.id, family.groupId, entry.outboxId, "AAAA")
        val removes = bodies("remove").size
        val next = phone(first.folder)
        val continued = ArrayList<RemovalEnd>()
        val ends = next.sync.resumeOutbox(summary, continued = { _, end -> continued.add(end) })
        assertTrue("$ends", (ends.values.single() as CallEnd.Refused).words.contains("Make it again"))
        assertEquals("nothing continued", emptyList<RemovalEnd>(), continued)
        assertEquals("no fresh removal", removes, bodies("remove").size)
        assertTrue(next.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
        assertTrue(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 8: Grace's removal call is overtaken (`stale`), which retires the intent with the entry, and the
     * read before it is built again gets no answer. The turn is pending, so its intent is kept again; after a relaunch the
     * removal goes on and lands. Fails if a removal says it is kept for later after its entry's end took the intent.
     */
    @Test
    fun aRemovalPendingAfterItsCallWasOvertakenKeepsItsIntent() {
        val first = phone()
        family.rotatingAnswers.add { _, _ ->
            family.samChangesTheList()
            family.rostersFail = true
            409 to JSONObject().put("code", "stale").put("message", "Another change to the family landed first.")
        }
        assertTrue(remove(first) is RemovalEnd.Pending)
        assertEquals(listOf(graceId), first.sync.outbox.removals(family.member.id, family.groupId).map { it.userId })
        family.rostersFail = false
        val next = phone(first.folder)
        val continued = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, end -> continued.add(end) })
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), continued)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 9: the folder's tags don't open when the removal is staged (junk served to this phone alone), even
     * read again, and are noted. The server then asks for a rebuild (`epoch-stale`); by now the same tags read fine, so the
     * rebuilt call carries them. The process dies as that rebuilt entry is written. After a relaunch the call on disk is the
     * one first staged, which carries the tags on empty: it lands, and that is said. Fails if a crash can leave the rebuild's
     * marker (nothing emptied) beside the call it replaced, clearing the warning for a call that does empty the tags.
     */
    @Test
    fun aCrashWhileARebuildIsWrittenLeavesTheCallAndItsNotesTogether() {
        val first = phone()
        var killed = 0
        family.documents["tags"] = 1 to com.hushos.core.base64urlEncode(ByteArray(80) { 7 })
        family.rotatingAnswers.add { _, _ ->
            family.documents["tags"] = 1 to family.sealedTags(1, """{"version":2,"tags":[{"id":"t1","name":"Recipes"}],"items":{}}""")
            val staged = kept(first).single().entry
            // The process dies as the rebuilt call is written: any write of a call other than the one on disk.
            FamilyOutbox.beforeWrite = { _, entry -> if (entry != staged) { killed++; throw IllegalStateException("killed") } }
            409 to JSONObject().put("code", "epoch-stale").put("message", "Draw a new epoch.")
        }
        // The call first staged is still there and goes on by itself: said as that.
        try {
            assertTrue(remove(first) is RemovalEnd.Pending)
        } finally {
            FamilyOutbox.beforeWrite = { _, _ -> }
        }
        assertTrue("never written again", killed > 0)
        assertEquals(listOf("tags"), first.sync.outbox.cleared(family.member.id, family.groupId, kept(first).single().outboxId))
        val next = phone(first.folder)
        assertEquals(listOf(CallEnd.Landed), next.sync.resumeOutbox(summary).values.toList())
        assertEquals("the landed call emptied the tags: said", listOf(clearedWords("tags")), next.sync.takeCleared(family.groupId))
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 9, the recheck's own write: the folder's tags don't open when the removal is staged, and read again
     * they do, so the call is rebuilt carrying them. The process dies as that is written. After a relaunch the entry on disk
     * is still the one staged, still marked: it is read again first, and the call that lands carries the tags as they read,
     * with nothing said. Fails if the notes and the marker can be settled apart from the call they describe (the staged
     * call, which empties the tags, would then be sent unmarked and unannounced).
     */
    @Test
    fun aCrashWhileARecheckIsSettledLeavesTheCallAndItsMarkerTogether() {
        val first = phone()
        val tags = """{"version":2,"tags":[{"id":"t1","name":"Recipes"}],"items":{}}"""
        family.documents["tags"] = 1 to com.hushos.core.base64urlEncode(ByteArray(80) { 7 })
        var reads = 0
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path.endsWith("/documents/tags") && ++reads == 2) family.documents["tags"] = 1 to family.sealedTags(1, tags)
        }
        var staged: String? = null
        var killed = 0
        FamilyOutbox.beforeWrite = { _, entry -> if (staged == null) staged = entry else if (entry != staged) { killed++; throw IllegalStateException("killed") } }
        // The call first staged is still there and goes on by itself: said as that.
        try {
            assertTrue(remove(first) is RemovalEnd.Pending)
        } finally {
            FamilyOutbox.beforeWrite = { _, _ -> }
            server.beforeAnswer = null
        }
        assertTrue("never written again", killed > 0)
        assertTrue(bodies("remove").isEmpty())
        assertEquals("the staged call, still marked", listOf(com.hushos.core.ReplacedDocument(family.workspaceId, "tags")),
            first.sync.outbox.recheck(family.member.id, family.groupId, kept(first).single().outboxId)?.replaced)
        val next = phone(first.folder)
        server.requests.clear()
        assertEquals(listOf(CallEnd.Landed), next.sync.resumeOutbox(summary).values.toList())
        val order = server.requests.filter { it.contains("/documents/tags") || it.endsWith("/remove") }
        assertTrue("read again before it was sent: $order", order.first().contains("/documents/tags"))
        assertTrue("nothing emptied, nothing said", next.sync.takeCleared(family.groupId).isEmpty())
    }

    /*
     * Codex #281 round 10: Grace manages the family; taking that from her gets no answer and stays kept. Meanwhile Sam
     * continues with her changed account at the very version the demotion would have taken, which names her new keys and
     * also takes managing away. After a relaunch the kept demotion is overtaken, and her entry has the demotion's version
     * and roles but not the keys anyone confirmed: the removal ends as moved, nothing staged. Fails if the binding matches
     * a version (and roles) without the keys, removing a membership nobody confirmed.
     */
    @Test
    fun aDemotionOvertakenByAnotherManagersContinuationNeverRemovesTheNewMembership() {
        val first = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, first.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        repeat(4) { family.memberAnswers.add { _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        val end = first.sync.removeMember(summary, graceId, "Grace", graceEntry(first), demoteFirst = true)
        assertTrue("$end", end is RemovalEnd.Pending)
        val version = view(first).rosterVersion
        server.startOverGrace()
        family.samContinuesWith(server.grace, emptyList())
        val next = phone(first.folder)
        val now = graceEntry(next)
        assertEquals("at the version the demotion would have taken", version + 1uL, now.since)
        assertTrue("members" !in now.roles)
        val continued = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, it -> continued.add(it) })
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Failed("Grace wasn’t removed from ${summary.name}. Remove them again if you still want to.")), continued)
        assertTrue("nothing staged", bodies("remove").isEmpty())
        assertTrue(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
        assertTrue(next.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
    }

    /*
     * Codex #281 round 11: Grace's removal is kept unanswered. Before the next open Ada leaves, so the replayed call is
     * refused `left-due`. That ends the call, never the removal: its intent stays, the continuation marks Ada left, then
     * removes Grace (still bound to the membership confirmed). Fails if a replay's `left-due` retires the intent, leaving the
     * departure marked and the person confirmed never removed.
     */
    @Test
    fun aReplayMeetingLeftDueStillRemovesThePersonConfirmed() {
        val first = phone()
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.waiting(ada, "ada@example.org", "Ada Lovelace")
        assertEquals(LetIn.Landed, first.sync.letIn(summary, family.pendingRows.map(PendingPerson::from).single()))
        val adaId = ada.id.lowercase()
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        family.rotatingAnswers.add { _, _ -> leftDue(adaId) }
        val next = phone(first.folder)
        val continued = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, end -> continued.add(end) })
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), continued)
        val members = view(next).members.map { it.userId.lowercase() }
        assertFalse(adaId in members || graceId in members)
        assertTrue(next.sync.outbox.removals(family.member.id, family.groupId).isEmpty())
    }

    /*
     * Codex #281 round 11, the other "not yet": the replayed removal is refused `busy` (a plan's lock, for a moment). The
     * call ends, the removal doesn't: the continuation makes it again and Grace is removed. Fails if a refusal that only
     * means "try again in a moment" ends a removal the person confirmed.
     */
    @Test
    fun aReplayMeetingABusyPlanStillRemovesThePersonConfirmed() {
        val first = phone()
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        family.rotatingAnswers.add { _, _ -> refuse("busy") }
        val next = phone(first.folder)
        val continued = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, continued = { _, end -> continued.add(end) })
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), continued)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Codex #281 round 12, 2: the folder's tags don't open, and it also holds a settings document this phone doesn't read
     * on its own, so the server names it (`document-stale`). The rebuild gathers both; the recheck that follows reads the
     * tags again and must gather the settings too. The call lands carrying the settings, and the tags warning is said.
     * Fails if a recheck gathers only the kinds it reads again (the settings dropped, `document-stale` at every send, the
     * removal pending for good and the family blocked behind it).
     */
    @Test
    fun aRecheckKeepsEveryKindTheRotationCarries() {
        val first = phone()
        family.documents["tags"] = 1 to com.hushos.core.base64urlEncode(ByteArray(80) { 7 })
        family.documents["settings"] = 1 to family.sealedDocument("settings", 1, """{"colour":"blue"}""")
        assertEquals(RemovalEnd.Removed, remove(first))
        val landed = rotation(bodies("remove").last()).getJSONArray("documents")
        assertEquals(listOf("settings", "tags"), (0 until landed.length()).map { landed.getJSONObject(it).getString("kind") }.sorted())
        assertEquals(listOf(clearedWords("tags")), first.sync.takeCleared(family.groupId))
        assertTrue(kept(first).isEmpty())
    }

    private fun intents(phone: FamilyFixture.Phone) = phone.sync.outbox.removals(family.member.id, family.groupId)
    private fun stale(): Pair<Int, JSONObject> {
        family.samChangesTheList()
        return 409 to JSONObject().put("code", "stale").put("message", "Another change to the family landed first.")
    }
    /* The next process opens the family's page: what the removals kept there came to. */
    private fun reopened(first: FamilyFixture.Phone, told: (CallEnd) -> Unit = {}): Pair<FamilyFixture.Phone, List<RemovalEnd>> {
        val next = phone(first.folder)
        val ended = ArrayList<RemovalEnd>()
        next.sync.resumeOutbox(summary, told = { _, end -> told(end) }, continued = { _, end -> ended.add(end) })
        return next to ended
    }

    /* Kept with nothing signed: the first question gets no answer. */
    private fun keptUnsigned(phone: FamilyFixture.Phone) {
        unanswered { assertTrue(remove(phone) is RemovalEnd.Pending) }
    }
    private fun <T> unanswered(run: () -> T): T {
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "remove-preview") 503 to JSONObject().put("message", "Unavailable.") else served?.invoke(method, segments, query, body)
        }
        return run().also { server.extraRoutes = served }
    }
    /* Its record as it is `days` later. */
    private fun age(phone: FamilyFixture.Phone, days: Double) {
        val kept = intents(phone).single()
        phone.sync.outbox.keepRemoval(family.member.id, family.groupId, kept.copy(at = kept.at!! - (days * 24 * 60 * 60_000).toLong()))
    }

    /*
     * Kept with nothing signed, and nobody opened the family for three days: let go of at the next open, and said. Until then
     * it goes on. Fails if Grace is removed weeks after the press.
     */
    @Test
    fun aKeptRemovalGoesOnForThreeDays() {
        val first = phone()
        keptUnsigned(first)
        age(first, 3.01)
        val (next, ended) = reopened(first)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Failed("Grace wasn’t removed from ${summary.name}. Remove them again if you still want to.")), ended)
        assertTrue(intents(next).isEmpty() && family.rotatingCalls.isEmpty())
        assertTrue(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
        // Asked for again, it counts from that press.
        keptUnsigned(next)
        age(next, 2.9)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(next).second)
    }

    /* A route's answer to a removal, until `run` is over: `place` is its last part (`remove-preview`, `hold`). */
    private fun <T> answering(place: String, status: Int, code: String?, run: () -> T): T {
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == place) status to JSONObject().put("message", "Something else first.").also { if (code != null) it.put("code", code) }
            else served?.invoke(method, segments, query, body)
        }
        return run().also { server.extraRoutes = served }
    }

    /*
     * Going on by itself, it meets something that isn't the server's no to it, at its first question, its pause or its call: a
     * wanted update, an answer with nothing definite in it, a folder or somebody else's change to finish first. Nothing is
     * said, and the next open removes her; so it does where a wanted update met the press. Fails if she stays with nobody told.
     */
    @Test
    fun aRemovalGoingOnWaitsForWhateverIsNotANo() {
        val answers = listOf(426 to "unsupported", 404 to null, 409 to "rotating", 409 to "succession-due", 409 to "members-changed")
        for (place in listOf("remove-preview", "hold", "remove")) for ((status, code) in answers) {
            val at = "$place: $status $code"
            family = FamilyFixture(server)
            val first = phone()
            keptUnsigned(first)
            val said = if (place == "remove") {
                repeat(4) { family.rotatingAnswers.add { _, _ -> status to JSONObject().put("message", "Something else first.").also { if (code != null) it.put("code", code) } } }
                reopened(first).also { family.rotatingAnswers.clear() }
            } else answering(place, status, code) { reopened(first) }
            assertTrue("$at: ${said.second}", said.second.all { it is RemovalEnd.Pending })
            assertEquals(at, 1, intents(said.first).size)
            assertEquals(at, emptyList<String>(), said(said.first))
            val (next, ended) = reopened(said.first)
            assertFalse("$at: $ended", view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
        }
    }

    @Test
    fun aPressedRemovalWaitsForAnUpdate() {
        val first = phone()
        val end = answering("remove-preview", 426, "unsupported") { remove(first) }
        assertTrue("$end", end is RemovalEnd.Pending)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(first).second)
    }

    /*
     * A folder's key change has to end before her removal, and only a newer HushOS finishes it: pressed or going on by itself, the
     * removal waits with nothing said, and once the key change can end she is removed. Fails if it is let go of there.
     */
    @Test fun aPressedRemovalWaitsForAKeyChangeOnlyAnUpdateFinishes() = waitsForTheUpdate(pressed = true)
    @Test fun soDoesOneGoingOn() = waitsForTheUpdate(pressed = false)
    private fun waitsForTheUpdate(pressed: Boolean) {
        val first = phone()
        family.replaceKeys()
        // The server's epochs are drawn past every running change's.
        server.epochsPast(server.node(family.rootId).keyEpoch)
        server.untaken[family.fileId] = Int.MAX_VALUE
        if (pressed) assertTrue(remove(first) is RemovalEnd.Pending) else keptUnsigned(first)
        val looked = if (pressed) first else reopened(first).also { assertTrue("${it.second}", it.second.single() is RemovalEnd.Pending) }.first
        assertEquals(1, intents(looked).size)
        assertTrue(server.running(family.rootId) && bodies("remove").isEmpty())
        assertEquals(emptyList<String>(), said(looked))
        server.untaken.clear()
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(looked).second)
    }

    /*
     * The server's no does end one that goes on by itself, wherever it says it, and what is said then names her: no sheet is
     * open that does. Fails if only the family, or a rule, is named, or the removal is tried for ever.
     */
    @Test
    fun aNoEndsARemovalGoingOnAndNamesThem() {
        val no = { 409 to JSONObject().put("code", "invalid").put("message", "Couldn’t save that change.") }
        for (place in listOf("remove-preview", "hold", "remove")) {
            family = FamilyFixture(server)
            val first = phone()
            keptUnsigned(first)
            if (place == "remove") family.rotatingAnswers.add { _, _ -> no() }
            val (next, ended) = answering(if (place == "remove") "nothing" else place, 409, "invalid") { reopened(first) }
            assertEquals(place, listOf<RemovalEnd>(RemovalEnd.Failed("Grace wasn’t removed from ${summary.name}. Remove them again if you still want to.")), ended)
            assertTrue(place, intents(next).isEmpty())
        }
    }

    /*
     * This phone refuses to sign it (the server drew an epoch the folder is past), which is no answer about her: nothing is
     * said, and the next open removes her. Fails if the removal ends there.
     */
    @Test
    fun whatThisPhoneWontSignIsNoAnswer() {
        val first = phone()
        keptUnsigned(first)
        family.replaceKeys()
        val (looked, waits) = reopened(first)
        assertTrue("$waits", waits.single() is RemovalEnd.Pending)
        assertTrue(bodies("remove").isEmpty())
        assertEquals(1, intents(looked).size)
        server.epochsPast(server.node(family.rootId).keyEpoch)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(looked).second)
    }

    /*
     * She pays for a plan, and the server says what to do about it: at the first question, at the call, or to the kept call.
     * Fails if the manager is only told to remove her again.
     */
    @Test
    fun aPayersReasonIsSaidWithHerName() {
        val words = "They paid for the family’s Plus plan this period. Contact support."
        val no = 409 to JSONObject().put("code", "payer").put("message", words)
        val said = "Grace wasn’t removed from ${summary.name}. $words"
        for (place in listOf("remove-preview", "remove")) {
            family = FamilyFixture(server)
            val first = phone()
            keptUnsigned(first)
            val served = server.extraRoutes
            if (place == "remove") family.rotatingAnswers.add { _, _ -> no }
            else server.extraRoutes = { method, segments, query, body -> if (segments.lastOrNull() == place) no else served?.invoke(method, segments, query, body) }
            val (_, ended) = reopened(first).also { server.extraRoutes = served }
            assertEquals(place, listOf<RemovalEnd>(RemovalEnd.Failed(said)), ended)
        }
        family = FamilyFixture(server)
        val first = phone()
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        family.rotatingAnswers.add { _, _ -> no }
        val told = ArrayList<CallEnd>()
        phone(first.folder).sync.resumeOutbox(summary, told = { _, end -> told.add(end) })
        assertEquals(listOf(said), told.filterIsInstance<CallEnd.Refused>().map { it.words })
    }

    /*
     * The kept call itself, sent again with nobody waiting: another change that landed first ends the call and the removal goes
     * on; the server's no ends both, and names her. Fails if a removal ends with only the family named.
     */
    @Test
    fun aKeptCallRefusedNamesThemAndOneOvertakenGoesOn() {
        for (code in listOf("stale", "members-changed", "unsupported", "forbidden")) {
            family = FamilyFixture(server)
            val first = phone()
            repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
            assertTrue(code, remove(first) is RemovalEnd.Pending)
            family.rotatingAnswers.clear()
            family.rotatingAnswers.add { _, _ -> 409 to JSONObject().put("code", code).put("message", "Not now.") }
            val next = phone(first.folder)
            val told = ArrayList<CallEnd>()
            val ended = ArrayList<RemovalEnd>()
            next.sync.resumeOutbox(summary, told = { _, end -> told.add(end) }, continued = { _, end -> ended.add(end) })
            val stays = view(next).members.any { it.userId.equals(graceId, ignoreCase = true) }
            assertEquals(code, code == "forbidden", stays)
            assertEquals(code, if (stays) listOf("Grace wasn’t removed from ${summary.name}.") else emptyList(), told.filterIsInstance<CallEnd.Refused>().map { it.words })
            assertEquals(code, if (stays) emptyList() else listOf<RemovalEnd>(RemovalEnd.Removed), ended)
            assertTrue(code, intents(next).isEmpty())
        }
    }

    /* A signed removal without an answer is asked about however old it is. Fails if it is given up on while it may have landed. */
    @Test
    fun aSignedRemovalIsAskedAboutHoweverOld() {
        val first = phone()
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(first) is RemovalEnd.Pending)
        age(first, 30.0)
        val (next, _) = reopened(first)
        assertEquals(listOf("Grace is no longer in ${summary.name}."), said(next))
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * One kept without a time, by a build from before: its three days count from the first look, and stopping again doesn't
     * start them anew. Fails if it is let go of unseen, or goes on for ever.
     */
    @Test
    fun aRemovalKeptWithoutATimeCountsFromTheFirstLook() {
        val first = phone()
        keptUnsigned(first)
        first.sync.outbox.keepRemoval(family.member.id, family.groupId, intents(first).single().copy(at = null))
        val looked = unanswered { reopened(first) }
        assertTrue(looked.second.single() is RemovalEnd.Pending)
        age(looked.first, 2.0)
        val again = unanswered { reopened(looked.first) }
        assertTrue(again.second.single() is RemovalEnd.Pending)
        age(again.first, 1.1)
        assertTrue(reopened(again.first).second.single() is RemovalEnd.Failed)
        assertTrue(family.rotatingCalls.isEmpty())
    }

    /*
     * Whoever confirmed it stops managing the family: let go of on the family's page and said once. Fails if it
     * waits unseen, to remove Grace when they manage it again.
     */
    @Test
    fun aRemovalOfSomeoneWhoManagesNoMoreIsLetGoOf() {
        val phone = phone()
        keptUnsigned(phone)
        // Still managing it: the page's look changes nothing.
        phone.sync.letGoOfRemovals(summary)
        assertEquals(1, intents(phone).size)
        family.samTakesManaging()
        phone.sync.letGoOfRemovals(summary)
        assertEquals(listOf("Grace wasn’t removed from ${summary.name}."), said(phone))
        assertTrue(intents(phone).isEmpty() && family.rotatingCalls.isEmpty())
        assertTrue(view(phone).members.any { it.userId.equals(graceId, ignoreCase = true) })
        // Said once: the next look finds nothing kept.
        phone.sync.letGoOfRemovals(summary)
        assertEquals(emptyList<String>(), said(phone))
    }

    /*
     * The same, with the removal signed and no answer to it: it may have landed, so it stays to be asked about. Fails if it
     * is said not to have happened.
     */
    @Test
    fun aSignedRemovalOutlastsManaging() {
        val phone = phone()
        repeat(3) { family.rotatingAnswers.add { _, _ -> 503 to JSONObject().put("message", "Unavailable.") } }
        assertTrue(remove(phone) is RemovalEnd.Pending)
        family.samTakesManaging()
        phone.sync.letGoOfRemovals(summary)
        assertEquals(emptyList<String>(), said(phone))
        assertTrue(kept(phone).size == 1 && intents(phone).size == 1)
    }

    /*
     * The server refuses before anything is signed, or the family keeps changing under the removal, and no call is left
     * unresolved: it is said as failed, and the next open removes nobody. Fails if someone is removed later with nobody
     * pressing again.
     */
    @Test
    fun aFailedRemovalNeverGoesOnByItself() {
        val first = phone()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "remove-preview") 403 to JSONObject().put("code", "forbidden").put("message", "Only a manager can do that.")
            else served?.invoke(method, segments, query, body)
        }
        val refused = remove(first)
        assertTrue("$refused", refused is RemovalEnd.Failed)
        assertTrue(intents(first).isEmpty())
        server.extraRoutes = served
        repeat(3) { family.rotatingAnswers.add { _, _ -> stale() } }
        assertEquals(RemovalEnd.Failed("${summary.name} kept changing. Try again in a moment."), remove(first))
        assertTrue(intents(first).isEmpty() && kept(first).isEmpty())
        val sent = bodies("remove").size
        val (next, ended) = reopened(first)
        assertTrue("$ended", ended.isEmpty())
        assertEquals(sent, bodies("remove").size)
        assertTrue(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * The server refuses, and what was kept of the removal can't be read then, so it can't be let go of either: it is said to go
     * on, and does at the next open. Fails if it is said as failed and Grace is removed behind a "Try again".
     */
    @Test
    fun aRecordThatCantBeReadIsNeverSaidToBeGone() {
        val first = phone()
        val served = server.extraRoutes
        var held: Pair<java.io.File, String>? = null
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "remove-preview") {
                val file = java.io.File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER).walk().single { it.name.endsWith(".removals") }
                held = file to file.readText()
                file.writeText("not a record")
                403 to JSONObject().put("code", "forbidden").put("message", "Only a manager can do that.")
            } else served?.invoke(method, segments, query, body)
        }
        val end = remove(first)
        assertTrue("$end", end is RemovalEnd.Pending)
        server.extraRoutes = served
        // Readable again, with what it held.
        held!!.let { (file, text) -> file.writeText(text) }
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), reopened(first).second)
    }

    /*
     * The family can't be checked for a moment just as the removal is about to be signed: nothing is in the outbox yet, and it
     * still waits and goes on at the next open. Fails if no answer there reads as a failure and the removal is let go of.
     */
    @Test
    fun noAnswerRightBeforeItIsSignedKeepsTheRemoval() {
        val first = phone()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.lastOrNull() == FAMILY_SHARES_KIND && family.holdsAsked.size >= 2) family.rostersFail = true
            served?.invoke(method, segments, query, body)
        }
        val end = remove(first)
        assertTrue("$end", family.rostersFail && end is RemovalEnd.Pending)
        assertTrue(kept(first).isEmpty() && bodies("remove").isEmpty())
        assertEquals(listOf(graceId), intents(first).map { it.userId })
        server.extraRoutes = served
        family.rostersFail = false
        val (next, ended) = reopened(first)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * Another change landed first and the removal is made again: its intent is on the phone at every read until then. Fails if
     * an app stopped in between forgets what was confirmed.
     */
    @Test
    fun anOvertakenRemovalStaysOnThePhoneWhileItIsMadeAgain() {
        val phone = phone()
        var missing = 0
        var overtaken = false
        family.rotatingAnswers.add { _, _ -> overtaken = true; stale() }
        family.rotatingAnswers.add { _, _ -> overtaken = false; null }
        family.onRosters = { if (overtaken && intents(phone).isEmpty()) missing++ }
        assertEquals(RemovalEnd.Removed, remove(phone))
        family.onRosters = null
        assertEquals("forgotten while it was made again", 0, missing)
        assertTrue(intents(phone).isEmpty())
    }

    /*
     * Stopping Grace managing the family is answered "someone left first": nobody refused it, so the removal waits and goes on
     * at the next open. Fails if a step that may pass next time ends the removal.
     */
    @Test
    fun aFirstStepWaitingOnALeavingKeepsTheRemoval() {
        val first = phone()
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(RoleEnd.Landed, first.sync.changeRole(summary, graceId, "Grace", MembersRole.GRANT))
        family.memberAnswers.add { _ -> refuse("left-due") }
        val end = first.sync.removeMember(summary, graceId, "Grace", graceEntry(first), demoteFirst = true)
        assertTrue("$end", end is RemovalEnd.Pending)
        assertEquals(listOf(graceId), intents(first).map { it.userId })
        val (next, ended) = reopened(first)
        assertEquals(listOf<RemovalEnd>(RemovalEnd.Removed), ended)
        assertFalse(view(next).members.any { it.userId.equals(graceId, ignoreCase = true) })
    }

    /*
     * The removal landed unheard, Sam let Grace in again, and Maya presses once more. On the page from before, Grace is never
     * said to be gone, nor removed again; pressed on her entry as it is now, she is. Fails if an old landing speaks for today,
     * or a press on what the page shows does nothing.
     */
    @Test
    fun anOldLandingNeverSpeaksForToday() {
        val phone = phone()
        val before = graceEntry(phone)
        family.repliesLost = 4
        assertTrue(phone.sync.removeMember(summary, graceId, "Grace", before) is RemovalEnd.Pending)
        family.repliesLost = 0
        family.samLetsInAgain(server.grace)
        assertEquals(RemovalEnd.Moved, phone.sync.removeMember(summary, graceId, "Grace", before))
        assertEquals("a second removal was signed", 1, family.rotatingCalls.filter { it.first == "remove" }.map { it.second }.toSet().size)
        assertTrue(kept(phone).isEmpty() && intents(phone).isEmpty())
        assertTrue(view(phone).members.any { it.userId.equals(graceId, ignoreCase = true) })
        assertEquals(RemovalEnd.Removed, remove(phone))
    }
}
