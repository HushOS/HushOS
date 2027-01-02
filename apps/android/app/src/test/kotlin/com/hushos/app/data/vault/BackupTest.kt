package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.servedRosters
import com.hushos.app.data.freshMirror
import com.hushos.core.BackupAsked
import com.hushos.core.BackupChange
import com.hushos.core.BackupMark
import com.hushos.core.BackupPlace
import com.hushos.core.BackupReading
import com.hushos.core.BackupRow
import com.hushos.core.BackupState
import com.hushos.core.DocumentContext
import com.hushos.core.FamilyListEntry
import com.hushos.core.backupRecordRead
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.documentOpen
import com.hushos.core.documentSeal
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * The `backup` record as a phone uses it (Backup.kt): what the core can't see to by itself (docs/photos-design.md 3.3). Each of
 * these going wrong sends photos where somebody can open them whom nobody said yes to, or has a phone ask for ever. The core's
 * own answers are held to `backup-record-cases.json`; the iPhone's twin of this is BackupRecordTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BackupTest {
    private val server = FakeDrive()
    private lateinit var context: Context
    private lateinit var vault: Vault
    private val a = server.folder(server.root, "Summer")
    private val b = server.folder(server.root, "Winter")
    private val summer = BackupPlace(server.workspace, a)
    private val maya = "22222222-0000-4000-8000-000000000002"
    private val erik = "22222222-0000-4000-8000-000000000001"
    private val phone = "11111111-0000-4000-8000-000000000001"
    private val tablet = "11111111-0000-4000-8000-000000000002"
    private val one = "33333333-0000-4000-8000-000000000001"
    private val two = "33333333-0000-4000-8000-000000000002"

    // The server's side: the record, compare-and-set, and what each folder is shared with.
    @Volatile private var stored: Pair<Int, String>? = null
    private val shares = java.util.concurrent.CopyOnWriteArrayList<Pair<String, JSONObject>>()
    private val links = java.util.concurrent.CopyOnWriteArrayList<Pair<String, JSONObject>>()
    @Volatile private var reads = 0
    @Volatile private var puts = 0
    /* Runs as the record's nth read, or write, arrives. */
    private var onRead: (Int) -> Unit = {}
    private var onPut: (Int) -> Unit = {}
    @Volatile private var recordDown = false
    /* Which of a folder's two lists gets no answer: "shares" or "links". */
    @Volatile private var sharingDown: String? = null

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences("backup-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        freshMirror()
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        server.extraRoutes = { method, path, _, body ->
            val down = 503 to JSONObject().put("message", "Down.")
            when {
                path.takeLast(2) == listOf("documents", "backup") -> if (method == "GET") {
                    onRead(++reads)
                    if (recordDown) down else 200 to JSONObject().put("document", stored?.let(::view) ?: JSONObject.NULL)
                } else {
                    onPut(++puts)
                    if (body.getInt("version") != (stored?.first ?: 0)) 409 to JSONObject().put("code", "stale").put("message", "Changed.")
                    else 200 to JSONObject().put("document", view(((stored?.first ?: 0) + 1 to body.getString("envelope")).also { stored = it }))
                }
                method == "GET" && path.size == 4 && path[1] == "nodes" && path[3] in listOf("shares", "links") -> if (sharingDown == path[3]) down else
                    200 to JSONObject().put(path[3], JSONArray((if (path[3] == "shares") shares else links).filter { it.first == path[2] }.map { it.second }))
                else -> null
            }
        }
        vault = launched()
    }

    /* The app as its next launch finds this phone: what is on disk. */
    private fun launched() = Vault(context, DriveApi(Shared.session(context)!!)).also {
        it.listChildren(server.root)
        it.backup.deviceId = phone
        it.backup.rest = {}
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun view(row: Pair<Int, String>) = JSONObject().put("kind", "backup").put("version", row.first).put("envelope", row.second).put("updatedAt", "")
    private fun sealed(version: Int) = DocumentContext(server.workspace, "backup", version.toULong())
    private fun text() = stored?.let { documentOpen(sealed(it.first), server.workspaceKey, base64urlDecode(it.second)) }
    private fun store(text: String) {
        val version = (stored?.first ?: 0) + 1
        stored = version to base64urlEncode(documentSeal(sealed(version), server.workspaceKey, text))
    }
    private fun reading(): BackupReading = backupRecordRead(stored?.let { BackupRow.Served(it.first.toULong(), text(), null) } ?: BackupRow.Missing, null, tablet)
    /* What another device of the account writes over the record as it is. */
    private fun elsewhere(changes: (BackupAsked) -> List<BackupChange>) {
        val reading = reading()
        val write = reading.change(changes(reading.asked()))
        assertFalse(false in write.applied)
        store(write.document!!)
    }
    private fun startedElsewhere(place: BackupPlace) = store(reading().change(listOf(BackupChange.Start(tablet), BackupChange.Device("Tablet", listOf(place)))).document!!)
    /* Whom the record has a yes for at `folder`, and on which shares. */
    private fun yeses(folder: String = a): Map<String, List<String>> {
        val folders = JSONObject(text()!!).getJSONArray("folders").let { all -> (0 until all.length()).map(all::getJSONObject) }
        val yes = folders.firstOrNull { it.getString("folder") == folder }?.getJSONArray("yes") ?: return emptyMap()
        return (0 until yes.length()).map(yes::getJSONObject).associate { one ->
            one.getString("who") to (one.optJSONArray("seen")?.let { seen -> (0 until seen.length()).map(seen::getString) } ?: emptyList())
        }
    }

    private fun share(folder: String, id: String, person: String = maya) {
        shares += folder to JSONObject().put("id", id).put("role", "viewer").put("keyEpoch", 1).put("createdAt", "2026-12-01T00:00:00.000Z").put("suite", 4)
            .put("grantee", JSONObject().put("id", person).put("name", "Maya").put("email", "maya@example.org"))
    }
    private fun link(id: String, expiresAt: String? = null) {
        links += a to JSONObject().put("id", id).put("keyEpoch", 1).put("secretEnvelope", JSONObject.NULL).put("hasPassword", false)
            .put("expiresAt", expiresAt ?: JSONObject.NULL).put("useCount", 0).put("lastUsedAt", JSONObject.NULL).put("createdAt", "2026-12-01T00:00:00.000Z")
    }

    private val who get() = "person:$maya"
    private fun decision(into: String = a) = BackupSpot(summer, into).let { vault.backup.check(listOf(it)).decisions[it] }
    private fun question() = vault.backup.check(listOf(BackupSpot(summer))).question
    /* A phone that backs up to folder A, which nobody else can open. */
    private fun chosen() {
        assertEquals(BackupSaved.Saved, vault.backup.choose("Maya’s Pixel") { listOf(summer) })
        assertEquals(BackupDecision.Go(emptyList()), decision())
    }
    private fun answered() = assertEquals(BackupSaved.Saved, vault.backup.answer(question()!!))

    /*
     * Maya is let in on the web, and its tab closes before her yes is written (or she is let in here, and the app ends): a live
     * share without a yes. Nothing may go up before the answer. Fails if such a share passes.
     */
    @Test
    fun aShareWithoutAYesIsAskedAboutBeforeAnythingGoesUp() {
        chosen()
        share(a, two)
        asked(who)
        assertEquals(mapOf(who to listOf(two)), yeses())
    }

    @Test
    fun aYesToAnOlderShareDoesNotCoverANewOne() {
        chosen()
        elsewhere { listOf(BackupChange.Yes(summer, who, listOf(one), it)) }
        share(a, two)
        asked(who)
    }

    @Test
    fun aLinkWithoutAYesIsAskedAboutToo() {
        chosen()
        link(erik)
        asked("link:$erik")
    }

    private fun asked(who: String) {
        val before = reads
        val check = vault.backup.check(listOf(BackupSpot(summer)))
        assertEquals(mapOf(BackupSpot(summer) to BackupDecision.Ask), check.decisions)
        assertTrue("asked on the first look, while the yes may be on its way", reads >= before + 2)
        assertEquals(listOf(summer to listOf(who)), check.question!!.folders.map { folder -> folder.place to folder.who.map { it.who } })
        // Not answered: still nothing, however often it is looked at.
        assertEquals(BackupDecision.Ask, decision())
        assertEquals(BackupSaved.Saved, vault.backup.answer(check.question!!))
        assertEquals(BackupDecision.Go(listOf(who)), decision())
    }

    /* The browser's yes lands in the second between the two looks: nobody is asked. */
    @Test
    fun aYesOnItsWayIsNotAskedAbout() {
        chosen()
        share(a, one)
        val next = reads + 2
        onRead = { if (it == next) elsewhere { asked -> listOf(BackupChange.Yes(summer, who, listOf(one), asked)) } }
        assertEquals(BackupDecision.Go(listOf(who)), decision())
    }

    /* Let in on this phone: one yes, with the share's id. Fails if the person is asked about what they just did. */
    @Test
    fun lettingSomebodyInHereIsTheirYes() {
        chosen()
        val asked = vault.backup.read().asked()
        share(a, one)
        assertEquals(BackupSaved.Saved, vault.backup.agreeTo(who, one, listOf(summer), asked))
        assertEquals(mapOf(who to listOf(one)), yeses())
        assertFalse(text()!!.contains("sharing"))
        assertEquals(BackupDecision.Go(listOf(who)), decision())
        // Taken back elsewhere since the dialog was shown: that yes no longer stands.
        elsewhere { listOf(BackupChange.TakeBack(summer, who)) }
        assertEquals(BackupSaved.AskAgain, vault.backup.agreeTo(who, one, listOf(summer), asked))
        assertEquals(emptyMap<String, List<String>>(), yeses())
    }

    /*
     * Maya left the share herself, and only the account's own list still names her: no share for a yes to name, so the phone keeps
     * the answer. Fails if she is asked about at every look, if the answer outlives a take-back or a new share, or if the upload
     * names somebody the server doesn't list (it would refuse every one).
     */
    @Test
    fun somebodyOnTheOwnListOnlyIsAskedAboutOnce() {
        chosen()
        server.editSettings { it.addShare(a, maya) }
        val question = question()!!
        assertEquals(listOf(who), question.folders.single().who.map { it.who })
        assertEquals(BackupSaved.Saved, vault.backup.answer(question))
        assertEquals(emptyMap<String, List<String>>(), yeses())
        assertEquals(BackupDecision.Go(emptyList()), decision())
        // After the app was closed, too.
        vault = launched()
        assertEquals(BackupDecision.Go(emptyList()), decision())

        // Somebody else's yes taken back: the count grew, and this answer is as old as it.
        elsewhere { listOf(BackupChange.TakeBack(summer, "person:$erik")) }
        assertNotNull("an answer from before a take-back still counts", question())
        answered()
        assertEquals(BackupDecision.Go(emptyList()), decision())

        // Given the folder anew.
        share(a, two)
        assertEquals(BackupDecision.Ask, decision())
    }

    /*
     * A share of one year's folder is a share of that year. Fails if it is asked about for another year, or if its yes comes to
     * cover a second share to the same person, on the whole folder.
     */
    @Test
    fun aShareOfOneYearSaysNothingOfTheNext() {
        val this26 = server.folder(a, "2026")
        val next27 = server.folder(a, "2027")
        chosen()
        share(this26, one)
        assertEquals(BackupDecision.Go(emptyList()), decision(next27))
        assertEquals(BackupSaved.Saved, vault.backup.answer(vault.backup.check(listOf(BackupSpot(summer, this26))).question!!))
        // Now the whole folder as well.
        share(a, two)
        assertEquals(BackupDecision.Go(listOf(who)), decision(this26))
        assertEquals(mapOf(who to listOf(one)), yeses())
        assertEquals("2027 goes to somebody who was only ever let into 2026", BackupDecision.Ask, decision(next27))
    }

    /* A second share, of a folder whose first she said yes to: named by a look, so that ending the first one asks nothing. */
    @Test
    fun aSecondShareIsNamedInTheYes() {
        chosen()
        share(a, one)
        answered()
        share(a, two)
        assertEquals(BackupDecision.Go(listOf(who)), decision())
        shares.removeAll { it.second.getString("id") == one }
        assertEquals(BackupDecision.Go(listOf(who)), decision())
    }

    /*
     * A folder others can open, added: named to the person first, and the folder and the yeses go in one write. Fails if a yes
     * another device had there passes for this answer, or if the folder is chosen though the answer no longer stood.
     */
    @Test
    fun addingAFolderOthersCanOpenIsAQuestionOfItsOwn() {
        val question = tabletIsThere()
        val before = puts
        assertEquals(BackupSaved.Saved, vault.backup.choose("Maya’s Pixel", question) { listOf(summer) })
        assertEquals(before + 1, puts)
        assertEquals("the first folder's answer is asked for twice", BackupDecision.Go(listOf(who)), decision())
    }

    @Test
    fun aFolderWhoseAnswerNoLongerStandsIsNotChosen() {
        val question = tabletIsThere()
        elsewhere { listOf(BackupChange.TakeBack(summer, who)) }
        val before = puts
        assertEquals(BackupSaved.AskAgain, vault.backup.choose("Maya’s Pixel", question) { listOf(summer) })
        assertEquals(before, puts)
        assertEquals(emptyList<BackupPlace>(), vault.backup.places())
    }

    /* The tablet backs up to a shared folder already, with a yes there. */
    private fun tabletIsThere(): BackupQuestion {
        share(a, one)
        startedElsewhere(summer)
        elsewhere { listOf(BackupChange.Yes(summer, who, listOf(one), it)) }
        return vault.backup.questionAdding(summer)!!.also { question -> assertEquals(listOf(who), question.folders.single().who.map { it.who }) }
    }

    /*
     * The tablet starts the record as this phone does: this one's never landed, so it hasn't agreed to anything there. Fails if a
     * refused write's mark is kept, and the tablet's yeses then count here unasked.
     */
    @Test
    fun aWriteTheServerRefusedAgreesToNothing() {
        share(a, one)
        onPut = {
            if (it == 1) {
                startedElsewhere(summer)
                elsewhere { asked -> listOf(BackupChange.Yes(summer, who, listOf(one), asked)) }
            }
        }
        assertEquals(BackupSaved.Saved, vault.backup.choose("Maya’s Pixel") { listOf(summer) })
        assertEquals(tablet, reading().asked().record)
        assertEquals(listOf("Maya’s Pixel", "Tablet"), reading().devices().map { it.name }.sorted())
        assertNotNull("the tablet's yeses count here, though nobody was asked on this phone", question())
        answered()
        assertEquals(BackupDecision.Go(listOf(who)), decision())
    }

    /*
     * The tablet chose again, and this phone's own entry didn't get through as it put it back. Fails if it asks about the folder
     * all the same, or if an answer to that takes the folder out: backup would be off, and nobody turned it off.
     */
    @Test
    fun anAnswerNeverTakesTheFolderOut() {
        chosen()
        share(a, one)
        val question = question()!!
        elsewhere { listOf(BackupChange.DropDevice(phone), BackupChange.Device("Tablet", listOf(summer))) }
        val routes = server.extraRoutes!!
        // No answer, and another device that is first each time.
        for ((status, code, thrown) in listOf(Triple(503, "down", com.hushos.app.data.drive.ApiError::class.java), Triple(409, "stale", BackupUntold::class.java))) {
            server.extraRoutes = { method, path, query, body -> if (method == "PUT") status to JSONObject().put("code", code).put("message", "No.") else routes(method, path, query, body) }
            assertThrows(thrown) { decision() }
        }
        server.extraRoutes = routes
        assertEquals(BackupSaved.Saved, vault.backup.answer(question))
        assertEquals(listOf(summer), vault.backup.lastPlaces())
        assertEquals(BackupDecision.Go(listOf(who)), decision())
        assertEquals(listOf(summer), reading().devices().first { it.id == phone }.to)
    }

    /*
     * Who can open the folder is named before the yes, by the address. Fails if it is another than the server's, or if a contact
     * only this account's own list has goes without the one it keeps.
     */
    @Test
    fun whoCanOpenItIsNamedByTheAddress() {
        chosen()
        vault.updateSettings { it.pin(com.hushos.app.data.trust.ContactPin(maya, "kept@example.org", "Maya from work", "enc", "sig", "f", "2026-10-01T00:00:00Z", null, null)) }
        vault.updateSettings { it.json.put("sharing", JSONObject().put("shares", JSONObject().put(a, JSONArray(listOf(maya)))).put("links", JSONObject())) }
        assertEquals(listOf("kept@example.org" to false), question()!!.folders.single().who.map { it.email to it.served })
        share(a, one)
        assertEquals(listOf("maya@example.org" to true), question()!!.folders.single().who.map { it.email to it.served })
    }

    /* The folder was moved on the web, which wrote `moved`. Fails if this phone puts the old one back, or goes on there. */
    @Test
    fun aMovedFolderIsFollowed() {
        chosen()
        val to = BackupPlace(server.workspace, b)
        elsewhere { listOf(BackupChange.Moved(summer, to)) }
        assertEquals(listOf(to), vault.backup.places())
        vault.backup.check(listOf(BackupSpot(to)))
        assertEquals(listOf(to), reading().devices().single().to)
        // With the record out of reach it is the new one that counts as this phone's: the old one would be put back from here.
        recordDown = true
        assertEquals(listOf(to), vault.backup.places())
        recordDown = false
        // Changed here next: made on the entry as it is now.
        val third = BackupPlace(server.workspace, server.root)
        assertEquals(BackupSaved.Saved, vault.backup.choose("Maya’s Pixel") { it + third })
        assertEquals(listOf(to, third), vault.backup.places())
    }

    /*
     * No answer, an older record, none any more, one that doesn't open, one of a later app: a folder others can open waits, one
     * only she can open goes on, and nothing is written over it unasked. "Choose again" starts one only where it can't be used.
     */
    @Test
    fun aRecordThatCantBeGoneByIsNeverAYes() {
        fun case(state: BackupState, spoil: (older: Pair<Int, String>?) -> Unit) {
            stored = null; recordDown = false; shares.clear()
            vault = launched()
            vault.keepDocument("backup:${server.userId}", BackupKept().json())
            chosen()
            val older = stored
            share(a, one)
            answered()
            spoil(older)
            val before = puts
            assertEquals(BackupDecision.Wait(state), decision())
            shares.clear()
            assertEquals(BackupDecision.Go(emptyList()), decision())
            assertEquals(before, puts)
            share(a, one)
            val again = vault.backup.startAgain("Maya’s Pixel")
            if (state == BackupState.OLDER || state == BackupState.BROKEN) {
                assertEquals(BackupSaved.Saved, again)
                assertEquals(listOf(listOf(summer)) to emptyMap<String, List<String>>(), reading().devices().map { it.to } to yeses())
                assertEquals(BackupDecision.Ask, decision())
            } else {
                assertEquals(BackupSaved.Wait(state), again)
                assertEquals(before, puts)
            }
        }
        case(BackupState.NO_ANSWER) { recordDown = true }
        case(BackupState.OLDER) { stored = it }
        case(BackupState.OLDER) { stored = null }
        case(BackupState.BROKEN) { stored = stored!!.first to base64urlEncode(ByteArray(64) { 1 }) }
        case(BackupState.LATER) { store(JSONObject(text()!!).put("version", 2).toString()) }
    }

    /* The tablet chose again: this phone puts its own folder back, says who did it, and asks once about everybody. */
    @Test
    fun aRecordStartedAgainElsewhereGetsThisPhoneBackAndAsks() {
        chosen()
        share(a, one)
        answered()
        val at = stored!!.first.toULong()
        // As the tablet's core writes it over one it couldn't use twice.
        val unread = backupRecordRead(BackupRow.Served(at, null, null), BackupMark(at, reading().asked().record, true, emptyList(), at), tablet)
        store(unread.change(listOf(BackupChange.Start(tablet), BackupChange.Device("Tablet", listOf(BackupPlace(server.workspace, b))))).document!!)
        // Photos looked at its folders first: that says nothing to anybody, and leaves it to be said.
        assertEquals(setOf(b), vault.backup.folders())
        // Nor does a pass of photo backup that plans by it, and may be stopped before its run asks.
        assertEquals(listOf(summer), vault.backup.places(noting = false))
        val check = vault.backup.check(listOf(BackupSpot(summer)))
        assertEquals("Tablet" to listOf<BackupDecision>(BackupDecision.Ask), check.restartedBy to check.decisions.values.toList())
        assertEquals(listOf(summer), reading().devices().single { it.id == phone }.to)
        // "Choose again" pressed here too, on a screen from before: done already, not a question to ask once more.
        val before = puts
        assertEquals(BackupSaved.Saved, vault.backup.startAgain("Maya’s Pixel"))
        assertEquals(before to tablet, puts to reading().asked().record)
    }

    /*
     * The person turns backup off through another vault, as the app's two screens have. Fails if the first one, which knew the
     * old choice, puts this phone back into the record at its next look.
     */
    @Test
    fun turnedOffThroughAnotherVaultStaysOff() {
        chosen()
        assertEquals(BackupSaved.Saved, launched().backup.choose("Phone") { emptyList() })
        assertEquals(emptyList<BackupPlace>(), vault.backup.check(emptyList()).chosen)
        assertEquals(emptyList<BackupPlace>(), vault.backup.places())
        assertEquals(0, reading().devices().size)
    }

    /*
     * Another device took this phone's entry out, and then the person turned backup off here: there is nothing to write any more.
     * Fails if the phone doesn't remember, for at its next look it would put itself back.
     */
    @Test
    fun turnedOffWithoutAnEntryStaysOff() {
        chosen()
        elsewhere { listOf(BackupChange.DropDevice(phone)) }
        assertEquals(BackupSaved.Saved, vault.backup.choose("Phone") { emptyList() })
        assertEquals(emptyList<BackupPlace>(), vault.backup.check(emptyList()).chosen)
        assertEquals(0, reading().devices().size)
    }

    /* Who can open it couldn't be asked: not "nobody", whichever of the two lists is missing. */
    @Test
    fun anUnansweredSharingListIsNotNobody() {
        chosen()
        for (list in listOf("shares", "links")) {
            sharingDown = list
            assertThrows(list, Exception::class.java) { decision() }
        }
    }

    /* The server leaves out the folder that is shared: what it answered doesn't lead to the top, or skips one. */
    @Test
    fun aPathWithAFolderLeftOutIsRefused() {
        val page = DriveApi(Shared.session(context)!!).children(a, server.workspace, null)
        val root = page.ancestors.single()
        assertEquals(listOf(a, server.root), FolderSharing.path(a, listOf(root, page.folder)))
        for (short in listOf(listOf(page.folder), listOf(root), emptyList())) assertThrows(BackupUntold::class.java) { FolderSharing.path(a, short) }
    }

    /* A link past its end lets nobody in: named to the person, since it can be given a new end, and never to the server. */
    @Test
    fun aLinkPastItsEndIsNotNamedToTheServer() {
        chosen()
        link(erik, expiresAt = "2020-01-01T00:00:00.000Z")
        answered()
        assertEquals(BackupDecision.Go(emptyList()), decision())
    }
}

/*
 * The same in a family folder: the family itself is there without a share, and the list beside the server's is the folder's
 * own, which its members sign. Fails if the family goes unnamed (the server refuses each upload then, or worse, one after
 * "Only you" was shown), or if somebody the server keeps quiet about passes unasked.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BackupInFamilyTest {
    private val server = FakeDrive()
    private val priya = "22222222-0000-4000-8000-000000000003"
    private val lou = "22222222-0000-4000-8000-000000000004"

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    @Test
    fun theFamilyAndItsFoldersOwnListAreAskedAbout() {
        FamilyFixture.signIn(server, "backup-family-test")
        freshMirror()
        val family = FamilyFixture(server)
        var record: Pair<Int, String>? = null
        val before = server.extraRoutes!!
        server.extraRoutes = { method, path, query, body ->
            fun view() = record?.let { JSONObject().put("kind", "backup").put("version", it.first).put("envelope", it.second) } ?: JSONObject.NULL
            when {
                path.takeLast(3) == listOf(server.workspace, "documents", "backup") -> {
                    if (method == "PUT") record = (record?.first ?: 0) + 1 to body.getString("envelope")
                    200 to JSONObject().put("document", view())
                }
                method == "GET" && path.size == 4 && path[1] == "nodes" && path[3] == "links" -> 200 to JSONObject().put("links", JSONArray())
                method == "GET" && path.size == 4 && path[1] == "nodes" && path[3] == "shares" -> 200 to JSONObject().put("shares", JSONArray().apply {
                    if (path[2] == family.rootId) put(JSONObject().put("id", lou).put("role", "viewer").put("keyEpoch", 1).put("createdAt", "2026-12-01T00:00:00.000Z")
                        .put("suite", 4).put("grantee", JSONObject().put("id", priya).put("name", "Priya").put("email", "priya@example.com")))
                })
                else -> before(method, path, query, body)
            }
        }
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        // The folder's own list names Lou as well, whom the server says nothing of.
        val ledger = phone.vault.areaLedger
        val entry = FamilyListEntry(base64urlEncode(ByteArray(32) { 7 }), family.rootId.lowercase(), lou)
        val signed = ledger.familySharesSign(family.workspaceId, null, null, phone.sync.servedRosters(family.groupId), listOf(entry), phone.vault.identityKeys(), null)
        family.documents["family-shares"] = 1 to base64urlEncode(ledger.sealDocument(family.workspaceId, "family-shares", 1uL, signed.document).envelope)

        val backup = phone.vault.backup.also { it.deviceId = "11111111-0000-4000-8000-000000000001"; it.rest = {} }
        val place = BackupPlace(family.workspaceId, family.rootId)
        val question = backup.questionAdding(place)!!
        val group = "family:${family.groupId.lowercase()}"
        assertEquals(listOf(group, "person:$priya", "person:$lou"), question.folders.single().who.map { it.who })
        assertEquals(BackupSaved.Saved, backup.choose("Maya’s Pixel", question) { listOf(place) })
        // An upload names those the server knows of, and nobody else, or it is refused.
        assertEquals(BackupDecision.Go(listOf(group, "person:$priya")), backup.check(listOf(BackupSpot(place))).decisions[BackupSpot(place)])
    }
}
