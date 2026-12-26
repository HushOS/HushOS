package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.KeptShelf
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.PastShelf
import com.hushos.app.data.ReplacedShelf
import com.hushos.app.data.Wrapped
import com.hushos.app.data.batchedBy
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.movedBy
import com.hushos.app.data.renamedBy
import com.hushos.app.data.trust.TrustUnavailable
import com.hushos.app.data.vault.KeptLooks
import com.hushos.app.data.vault.KeptSaid
import com.hushos.app.data.vault.replacedDue
import com.hushos.app.data.vault.replacedLooks
import com.hushos.app.data.vault.RestoredItem
import com.hushos.app.data.vault.checkKept
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.keptToCheck
import com.hushos.app.data.vault.read
import com.hushos.app.data.vault.shownVersions
import com.hushos.core.Integrity
import com.hushos.core.Listed
import com.hushos.core.VersionContext
import com.hushos.core.VersionStatement
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.historyKeyId
import com.hushos.core.randomBytes
import com.hushos.core.versionOpen
import com.hushos.core.versionReseal
import com.hushos.core.versionSign
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

/*
 * Earlier versions of a family's file through a key change of this phone's, and what a manager's phone puts right of its past
 * keys after somebody else's (vault/Replaced.kt), with the real core. The iPhone's twin is FamilyPastKeysTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyPastKeysTest {
    private val server = FakeDrive()
    private val past = PastShelf().also { server.past = it }
    private val shelf = ReplacedShelf().also { it.past = past }
    private lateinit var family: FamilyFixture
    private lateinit var phone: FamilyFixture.Phone
    private lateinit var sub: String
    private lateinit var deep: String
    private val first = "first".toByteArray()

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-past-keys-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        sub = server.folder(family.rootId, "Trips")
        deep = server.file(sub, "Packing.txt", first)
        LiveVaults.app = null
        server.replaced = shelf
        phone = open()
    }

    @After
    fun close() = server.close()

    /* This account's phone, just opened: it holds no key but those the server's rows open. */
    private fun open() = family.phone().also { phone ->
        phone.vault.filesCost = { false }
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
    }
    private fun FamilyFixture.Phone.file() = vault.item(family.workspaceId, deep)!!
    /* The whole family's keys changed by this phone. */
    private fun changeKeys() {
        family.replaceKeys()
        val view = (phone.sync.sync(family.summary) as FamilyState.Accepted).view
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, view.areas.single().walkTarget()!!))
    }

    /* The first version opens to its own bytes on a phone that never had its key, and is as well attested as before. */
    private fun firstStillReads(old: String): com.hushos.core.VersionRead {
        val fresh = open()
        val version = fresh.vault.versions(fresh.file()).single { it.id == old }
        val to = File.createTempFile("past", ".txt").apply { deleteOnExit() }
        fresh.vault.download(deep, to, version, workspaceId = family.workspaceId)
        assertArrayEquals(first, to.readBytes())
        return fresh.vault.read(listOf(version), fresh.file()).single()
    }

    /*
     * Fails if the walk sends no past keys, doesn't say who may close one, or if a reader asks the version's own signature alone: it
     * would never be confirmed, or a version from before would read as nobody's.
     */
    @Test
    fun anEarlierVersionReadsAndGoesBackAfterAKeyChange() {
        val old = server.node(deep).version!!
        server.newVersion(deep, "second".toByteArray())
        phone = open()
        changeKeys()
        val read = firstStillReads(old.id)
        assertEquals(Listed.LISTED to true, read.listed to read.confirmed)
        assertEquals(Integrity.VERIFIED, read.restoreAs)

        phone = open()
        phone.vault.restoreVersion(phone.vault.versions(phone.file()).single { it.id == old.id }, family.workspaceId, deep)
        val now = server.node(deep).version!!
        assertEquals(old.objectId, now.objectId)
        assertEquals(base64urlEncode(historyKeyId(server.keyOf(deep))) to server.node(deep).keyEpoch, past.names[now.id])
        assertEquals(1, server.restores.size)
    }

    /*
     * While a tool saves the file, a member's move gives it another key at the same epoch, so the row that answers the save isn't the
     * key's this phone has. Fails if a restore goes by that key: the version it makes would open for nobody.
     */
    @Test
    fun aRestoreNeverGoesUnderAKeyTheRowDoesntHold() {
        val old = server.node(deep).version!!.id
        server.shelf = KeptShelf()
        server.beforeAnswer = { _, path ->
            if (path.endsWith("/complete")) {
                server.beforeAnswer = null
                server.movedBy(family.creator.id, deep, sub, Wrapped.Swapped(randomBytes(32u)))
            }
        }
        phone.vault.uploadResult("saved".toByteArray(), "Packing.txt", "text/plain", sub, phone.file(), old, null)
        val saved = server.node(deep).version!!.id
        assertNotEquals(old, saved)
        assertEquals(server.node(deep).keyEnvelope, phone.file().node.keyEnvelope)
        val from = phone.vault.versions(phone.file()).single { it.id == old }
        assertEquals("stale", assertThrows(ApiError::class.java) { phone.vault.restoreVersion(from, family.workspaceId, deep) }.code)
        assertEquals(saved, server.node(deep).version!!.id)
    }

    /*
     * Somebody's batch ended a key without its entry, under a list nobody signed: a manager's phone puts the key in, signs a list of
     * what it found, says so, and has nothing left to compare. Fails if what is served of the past doesn't reach the comparison, if
     * the change goes out without it, or if the confirm doesn't say that past keys were compared.
     */
    @Test
    fun aListNobodySignedIsMadeAgainByAManagersPhone() {
        val old = server.node(deep).version!!
        server.newVersion(deep, "second".toByteArray())
        val ended = base64urlEncode(historyKeyId(server.keyOf(deep)))
        server.batchedBy(family.creator, deep)
        past.closedUnsigned(server.node(deep), ended, family.creator.id, base64urlEncode(historyKeyId(server.keyOf(deep))))
        phone = open()
        assertEquals(listOf(RestoredItem(family.workspaceId, deep, family.creator.id)), look())
        assertTrue(shelf.isEmpty)
        assertEquals(listOf(deep), server.repairs)
        val entry = past.entries.getValue(deep).getValue(ended)
        assertNotNull(entry.envelope)
        assertEquals(family.member.id.lowercase(), entry.signer)
        val read = firstStillReads(old.id)
        assertEquals(Listed.LISTED to true, read.listed to read.confirmed)
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(1, server.repairs.size)
    }

    /*
     * An earlier version nothing opens: a member's phone sends the file with it, is refused, and leaves it to a manager's, whose
     * phone ends the change with the version taken along. Fails if the member is told to update the app, or if nobody is asked to look.
     */
    @Test
    fun whatAMembersPhoneCantOpenIsLeftToAManagers() {
        val old = server.node(deep).version!!
        server.newVersion(deep, "second".toByteArray())
        past.names.remove(old.id)
        old.contentKeyEnvelope = base64urlEncode(randomBytes(84u))
        server.shelf = KeptShelf()
        phone = open()
        family.replaceKeys()
        val target = (phone.sync.sync(family.summary) as FamilyState.Accepted).view.areas.single().walkTarget()!!
        server.holds = { false }
        val stopped = runCatching { phone.sync.walk(family.groupId, target) }.exceptionOrNull()
        assertTrue("$stopped", stopped is WalkStopped && stopped !is WalkOutdated)
        assertTrue(server.rotationBatches.any { deep in it } && server.looks.any { deep in it })
        assertTrue(past.rings.isEmpty() && server.freezes.isEmpty())
        assertEquals(0u, phone.vault.areaLedger.rotateDropAll(family.workspaceId))
        server.holds = { true }
        phone = open()
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        assertTrue(old.unopened)
        assertEquals(server.node(sub).keyEpoch, server.node(deep).keyEpoch)
    }

    /* What was sent of a past nobody can read as one: the file waits, with the key it had. Fails if it is sent without its past. */
    @Test
    fun aPastThatCantBeReadKeepsTheFileWaiting() {
        val old = server.node(deep).version!!
        server.newVersion(deep, "second".toByteArray())
        val had = server.node(deep).keyEpoch
        past.names[old.id] = "x" to had
        phone = open()
        assertTrue(runCatching { changeKeys() }.isFailure)
        assertEquals(had, server.node(deep).keyEpoch)
        assertTrue(server.rotationBatches.isNotEmpty() && server.rotationBatches.none { deep in it })
    }

    /*
     * The server doesn't take the list made anew, with the file as it was: its keys change without it, and what waits is there for the
     * next look. Fails if the same is sent again and again.
     */
    @Test
    fun aListThatIsntTakenHoldsNoChangeUp() {
        server.newVersion(deep, "second".toByteArray())
        val ended = base64urlEncode(historyKeyId(server.keyOf(deep)))
        server.batchedBy(family.creator, deep)
        past.closedUnsigned(server.node(deep), ended, family.creator.id, base64urlEncode(historyKeyId(server.keyOf(deep))))
        val had = server.node(deep).keyEpoch
        phone = open()
        server.refusesBack = "stale"
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(1, server.refusedBack.get())
        assertTrue(server.node(deep).keyEpoch != had && !shelf.isEmpty)
        server.refusesBack = null
        assertEquals(listOf(RestoredItem(family.workspaceId, deep, family.creator.id)), look())
        assertTrue(shelf.isEmpty)
    }

    /*
     * In the change that runs, a member's device gave the folder a key that opens for nobody and the file one under it, and ended the
     * file's own: the file gets another from the key it had then, and that key ends anew, under this phone's list. Fails if the
     * change doesn't say that it goes from before: the list of that batch would stay.
     */
    @Test
    fun aFileGivenAnotherKeyEndsTheOneBeforeAnew() {
        val old = server.node(deep).version!!
        server.newVersion(deep, "second".toByteArray())
        val ended = base64urlEncode(historyKeyId(server.keyOf(deep)))
        // Not reached by that device: what says that the folder's key opens for nobody.
        server.file(sub, "Old.txt", first)
        server.shelf = KeptShelf()
        phone = open()
        family.replaceKeys()
        server.epochsPast(server.node(family.rootId).keyEpoch)
        for (id in listOf(sub, deep)) server.rekeyedElsewhere(family.rootId, id, member = true)
        past.closedUnsigned(server.node(deep), ended, family.creator.id, base64urlEncode(historyKeyId(server.keyOf(deep))))
        server.node(sub).keyEnvelope = base64urlEncode(randomBytes(72u))
        server.touch(sub)
        val target = (phone.sync.sync(family.summary) as FamilyState.Accepted).view.areas.single().walkTarget()!!
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, target))
        assertTrue(server.freezes.isEmpty() && past.rings.last().getBoolean("fromBefore"))
        assertEquals(family.member.id.lowercase(), past.entries.getValue(deep).getValue(ended).signer)
        val read = firstStillReads(old.id)
        assertEquals(Listed.LISTED to true, read.listed to read.confirmed)
    }

    /*
     * A version an earlier change sealed again, whose key has ended since: its record is checked at the epoch it was sealed at. Fails if
     * that epoch isn't passed on: the version's writer would be lost.
     */
    @Test
    fun aVersionSealedAgainBeforeItsKeyEndedKeepsItsWriter() {
        val old = server.node(deep).version!!
        // Another key was put in the place of the file's own: this phone gives it a new one, on a server that keeps no past keys yet.
        server.past = null
        val kept = KeptShelf().also { server.shelf = it }
        server.movedBy(family.creator.id, deep, sub, Wrapped.Garbage)
        look(kept = true)
        assertTrue(kept.isEmpty && old.rekey != null)
        server.past = past
        past.names[old.id] = base64urlEncode(historyKeyId(server.keyOf(deep))) to server.node(deep).keyEpoch
        server.newVersion(deep, "second".toByteArray())
        phone = open()
        changeKeys()
        val read = firstStillReads(old.id)
        assertEquals(Listed.LISTED to true, read.listed to read.confirmed)
        assertEquals(Integrity.VERIFIED, read.restoreAs)
    }

    /*
     * What the versions list shows of a family's file: each version judged as its key's list has it. Fails if one that was sealed again
     * after its key ended passes for its writer's.
     */
    @Test
    fun aVersionThatIsntOnItsListCouldntBeChecked() {
        server.newVersion(deep, "second".toByteArray())
        phone = open()
        val ended = server.keyOf(deep)
        changeKeys()
        fun marks() = open().let { fresh ->
            val shown = fresh.vault.shownVersions(fresh.file())
            assertEquals(2, shown.sizes.size)
            fresh.sync.verdicts(shown.versions, shown.item.node, family.groupId).map { it.mark?.label }
        }
        assertEquals(listOf(null, null), marks())
        // One read before the file's key was known says nothing, whoever signed it.
        open().let { fresh ->
            val shown = fresh.vault.shownVersions(fresh.file())
            assertTrue(fresh.sync.verdicts(shown.versions.map { it.copy(unsure = true) }, shown.item.node, family.groupId).all { it.mark?.label == FamilyVerdict.unchecked.mark?.label })
        }
        server.node(deep).versions[1].let {
            val at = VersionContext(family.workspaceId, deep, it.id, it.objectId)
            val again = versionReseal(at, it.suite, ended, versionOpen(at, it.suite, ended, base64urlDecode(it.contentKeyEnvelope), null))
            it.contentKeyEnvelope = base64urlEncode(again)
            it.signature = base64urlEncode(versionSign(server.me.keys.signingSeed, VersionStatement(family.workspaceId, deep, it.id, it.objectId, it.suite), again))
        }
        assertEquals(listOf(null, "Couldn’t check"), marks())
    }

    /* What the server says of who `who` is has no keys, until its routes are the ones returned. */
    private fun keepsKeysOf(who: FakeDrive.Person): (String, List<String>, Map<String, String>, JSONObject) -> Pair<Int, JSONObject>? {
        val routes = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            routes(method, segments, query, body).also { answer ->
                if (method == "GET" && segments.lastOrNull() == "identities" && answer != null) answer.second.getJSONArray("identities").let { rows ->
                    for (at in 0 until rows.length()) rows.getJSONObject(at).let { if (it.getString("userId").equals(who.id, ignoreCase = true)) it.remove("identity") }
                }
            }
        }
        return routes
    }

    /*
     * A list that can't be read, said to be by somebody whose keys this phone wasn't told: no word of theirs would make it one. Fails
     * if a version under it waits for them, as one whose list can be read does.
     */
    @Test
    fun aListThatCantBeReadWaitsForNobody() {
        val old = server.node(deep).version!!.id
        server.newVersion(deep, "second".toByteArray())
        phone = open()
        changeKeys()
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        keepsKeysOf(ada)
        past.entries.getValue(deep).values.single().signer = ada.id
        phone = open()
        val served = phone.vault.versions(phone.file()).single { it.id == old }
        fun read(version: VersionListView) = phone.vault.read(listOf(version), phone.file()).single().let { it.listed to it.restoreAs }
        assertEquals(Listed.UNCHECKED to null, read(served))
        assertEquals(Listed.UNLISTED to Integrity.RESEALED, read(served.copy(pastKey = JSONObject(served.pastKey!!).put("listed", "%").toString())))
    }

    /*
     * A key closed by somebody whose keys this phone wasn't told: the member list names them, and what the server says of who they are
     * has no keys. Nothing is written, restored, or asked for again until they are known; then their list is judged. Fails if they are
     * taken for nobody, if the look runs again and again meanwhile, or if knowing them doesn't bring it back.
     */
    @Test
    fun aKeyClosedBySomebodyNotKnownYetWaitsForThem() {
        val old = server.node(deep).version!!
        server.newVersion(deep, "second".toByteArray())
        val ended = base64urlEncode(historyKeyId(server.keyOf(deep)))
        val ada = server.another("ada@example.org", "Ada Lovelace").also(family::samLetsIn)
        server.batchedBy(ada, deep)
        past.closedUnsigned(server.node(deep), ended, ada.id, base64urlEncode(historyKeyId(server.keyOf(deep))))
        val routes = keepsKeysOf(ada)
        phone = open()
        assertEquals(emptyList<RestoredItem>(), look())
        val pages = shelf.asked.count { it == "page" }
        assertEquals(1, pages)
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(pages, shelf.asked.count { it == "page" })
        assertTrue(server.repairs.isEmpty() && !shelf.isEmpty)
        // Nor is the server asked at every sync whether that has changed.
        val asked = server.requests.size
        assertEquals(false, phone.vault.replacedDue(family.workspaceId.lowercase(), KeptSaid(false, server.head, replaced = true)))
        assertEquals(asked, server.requests.size)
        // Nor again right away where the answer can't be had.
        clock += KeptLooks.LONG_REST
        val answers = server.extraRoutes
        server.extraRoutes = { _, _, _, _ -> 500 to JSONObject().put("message", "Not now") }
        fun due() = phone.vault.replacedDue(family.workspaceId.lowercase(), KeptSaid(false, server.head, replaced = true)).also { assertEquals(false, it) }
        due()
        val tried = server.requests.size
        assertTrue(tried > asked)
        due()
        assertEquals(tried, server.requests.size)
        server.extraRoutes = answers
        val from = phone.vault.versions(phone.file()).single { it.id == old.id }
        assertThrows(TrustUnavailable::class.java) { phone.vault.restoreVersion(from, family.workspaceId, deep) }
        assertTrue(server.restores.isEmpty())

        server.extraRoutes = routes
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        assertEquals(listOf(RestoredItem(family.workspaceId, deep, ada.id)), look())
        assertTrue(shelf.isEmpty)
    }

    /*
     * Somebody is let in while this phone's walk runs, and has closed a key of a file still to come: the walk goes by the member list
     * as it is at that batch. Fails if who may close a key is said once for the whole walk: the key would go on without its entry.
     */
    @Test
    fun aWalkGoesByWhoIsAMemberWhenItGetsThere() {
        val old = server.node(deep).version!!
        val ended = base64urlEncode(historyKeyId(server.keyOf(deep)))
        val above = server.file(family.rootId, "Above.txt", first)
        server.newVersion(above, "second".toByteArray())
        // Another key was put in the place of the file's own, and it was saved since: what is kept has the one that ended.
        server.shelf = KeptShelf()
        server.movedBy(family.creator.id, deep, sub, Wrapped.Swapped(randomBytes(32u)))
        server.renamedBy(family.creator.id, deep, "Packing.txt")
        server.newVersion(deep, "second".toByteArray())
        val ada = server.another("ada@example.org", "Ada Lovelace")
        past.closedUnsigned(server.node(deep), ended, ada.id, base64urlEncode(historyKeyId(server.keyOf(deep))))
        phone = open()
        family.replaceKeys()
        val view = (phone.sync.sync(family.summary) as FamilyState.Accepted).view
        server.rotationBatch = 1
        var letIn = false
        val end = phone.sync.walk(family.groupId, view.areas.single().walkTarget()!!, progress = {
            if (!letIn && server.rotationBatches.any { above in it }) {
                letIn = true
                assertTrue(server.rotationBatches.none { deep in it })
                family.samLetsIn(ada)
                assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
            }
        })
        assertEquals(WalkEnd.WALKED, end)
        assertNotNull(past.entries.getValue(deep).getValue(ended).envelope)
        assertEquals(old.id, server.node(deep).versions.last().id)
    }

    /* Every sync comes by here: a folder looked at a moment ago isn't due, and nothing is asked of the server to say so. */
    @Test
    fun aFolderLookedAtJustNowCostsNoRequest() {
        phone = open()
        assertEquals(emptyList<RestoredItem>(), run { phone.vault.keptNow = { clock }; look() })
        phone.vault.replacedLooks.ended(family.workspaceId.lowercase(), server.head, moved = true)
        val before = server.requests.size
        assertEquals(false, phone.vault.replacedDue(family.workspaceId.lowercase(), KeptSaid(false, server.head + 1, replaced = true)))
        assertEquals(before, server.requests.size)
    }

    private var clock = 1_800_000_000_000L
    private fun look(kept: Boolean = false): List<RestoredItem> {
        clock += KeptLooks.LONG_REST
        phone.vault.keptNow = { clock }
        phone.vault.heardKept(family.workspaceId, kept, server.head, !shelf.isEmpty)
        return ArrayList<RestoredItem>().also { restored -> for (ws in phone.vault.keptToCheck()) phone.vault.checkKept(ws, restored::add) }
    }
}
