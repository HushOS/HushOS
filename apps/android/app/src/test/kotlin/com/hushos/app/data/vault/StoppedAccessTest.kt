package com.hushos.app.data.vault

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.SharedAgain
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.freshMirror
import com.hushos.app.data.trust.addContact
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/* Stopping someone's access, and the key change it owes the item, when the stop itself doesn't go smoothly. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StoppedAccessTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val file = server.file(server.root, "plan.txt", "plan".toByteArray())
    private lateinit var vault: Vault

    @Before
    fun share() {
        FamilyFixture.signIn(server, "stopped-access-test")
        freshMirror()
        server.pinGrace()
        vault = vault()
        vault.listChildren(server.root)
    }

    @After
    fun close() {
        freshMirror()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun vault() = Vault(app, DriveApi(Shared.session(app)!!))
    private fun owed() = PendingRotations.of(app).all()

    private fun sharedWithBoth(item: Opened): List<com.hushos.app.data.trust.OwnedShare> {
        server.another("henry@example.org", "Henry")
        vault.addContact("henry@example.org", null)
        return listOf("Grace", "Henry").map { name -> vault.share(item, vault.loadSettings().contacts.values.single { it.name == name }, "viewer").share }
    }

    /*
     * The server ends Grace's share and the answer never comes. Her row is gone from the sheet, so nobody presses Stop again:
     * the next start changes the file's keys, which her old one still opened. Fails if the key change is forgotten with the
     * answer, and a later version of the file opens with the key she has.
     */
    @Test
    fun aStopWhoseAnswerIsLostStillChangesTheKeys() {
        val item = vault.item(file)!!
        val shared = vault.share(item, vault.contacts().single(), "viewer").share
        val before = server.node(file).keyEpoch
        server.dropReply = { method, path -> method == "DELETE" && path.startsWith("drive/shares/") }
        try { assertThrows(StopUnanswered::class.java) { vault.revokeShare(shared, item) } } finally { server.dropReply = null }
        assertTrue("it landed", server.liveShares.isEmpty())

        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertTrue("new keys", server.node(file).keyEpoch > before)
        assertEquals("plan.txt", server.record(file).name)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /*
     * A stop the server refuses changes nothing, so it owes no key change; one an earlier stop still owes stays owed. Fails
     * if a refusal has every key of the item changed at the next start, or forgets the earlier stop's change.
     */
    @Test
    fun aRefusedStopOwesNothingOfItsOwn() {
        val item = vault.item(file)!!
        val shared = vault.share(item, vault.contacts().single(), "viewer").share
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "DELETE" && segments.getOrNull(1) == "shares") 409 to JSONObject().put("code", "conflict").put("message", "Shared again") else null
        }
        assertThrows(SharedAgain::class.java) { vault.revokeShare(shared, item) }
        assertEquals(emptyList<Pair<String, String>>(), owed())
        PendingRotations.of(app).add(server.workspace, file)
        assertThrows(SharedAgain::class.java) { vault.revokeShare(shared, item) }
        assertEquals(listOf(server.workspace to file), owed())
        server.extraRoutes = null
    }

    /*
     * Henry's access is stopped while the file's keys change for Grace's stop, which had read the ledger with him still in
     * it; the app stops before his own key change has its turn. The file is owed one still, and the next start does it. Fails
     * if the first run's end clears what the second stop owes: the keys it sealed stay open to Henry for good.
     */
    @Test
    fun aStopDuringAnothersKeyChangeIsStillOwedItsOwn() {
        val item = vault.item(file)!!
        val (grace, henry) = sharedWithBoth(item)
        vault.revokeShare(grace, item)
        var stopped = false
        server.beforeAnswer = { _, path -> if (path.endsWith("rotation/nodes") && !stopped) { stopped = true; vault.revokeShare(henry, item) } }
        try { vault.rotate(item) } finally { server.beforeAnswer = null }
        assertTrue("stopped meanwhile", stopped && server.liveShares.isEmpty())
        assertEquals(listOf(server.workspace to file), owed())
        val first = server.node(file).keyEpoch

        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertTrue("new keys again", server.node(file).keyEpoch > first)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /*
     * Grace's stop is refused, and while it was out Henry's of the same file landed. Fails if the refusal takes Henry's record
     * with its own: the app stopped before his key change, nothing would change the keys he has.
     */
    @Test
    fun aRefusedStopLeavesTheOneThatLandedMeanwhileOwed() {
        val item = vault.item(file)!!
        val (grace, henry) = sharedWithBoth(item)
        var other = false
        server.beforeAnswer = { method, path -> if (method == "DELETE" && path.endsWith(grace.id) && !other) { other = true; vault.revokeShare(henry, item) } }
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "DELETE" && segments.last() == grace.id) 409 to JSONObject().put("code", "conflict").put("message", "Shared again") else null
        }
        try { assertThrows(SharedAgain::class.java) { vault.revokeShare(grace, item) } } finally { server.beforeAnswer = null; server.extraRoutes = null }
        assertTrue(other)
        assertEquals(listOf(server.workspace to file), owed())
    }

    /* A phone with no room to note the key change. Fails if the stop then leaves the file under the keys Grace has. */
    @Test
    fun aFullPhoneStillChangesTheKeys() {
        val item = vault.item(file)!!
        val shared = vault.share(item, vault.contacts().single(), "viewer").share
        val before = server.node(file).keyEpoch
        // Where the record is written first: nothing can be.
        assertTrue(java.io.File(app.filesDir, PendingRotations.FILE + ".next").mkdir())
        vault.revokeShare(shared, item)
        assertEquals(1, vault.rotate(item).done)
        assertTrue(server.node(file).keyEpoch > before)
    }

    /*
     * Two key changes are owed, and another run finishes the second while the first is under way. Fails if its keys are
     * changed once more for nothing.
     */
    @Test
    fun aKeyChangeFinishedMeanwhileIsNotDoneAgain() {
        val other = server.file(server.root, "other.txt", "other".toByteArray())
        vault.buildCatalogue()
        val pending = PendingRotations.of(app)
        pending.add(server.workspace, file)
        pending.add(server.workspace, other)
        val before = server.node(other).keyEpoch
        server.beforeAnswer = { _, path -> if (path.endsWith("$file/rotation/nodes")) pending.remove(server.workspace, other) }
        try { assertEquals(1, vault.finishRotations()) } finally { server.beforeAnswer = null }
        assertEquals(before, server.node(other).keyEpoch)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /*
     * Three key changes are owed; the second's file is in a folder in the Trash, which the server doesn't list. The third goes
     * ahead, and the second stays owed until the folder is back. Fails if it holds up the third, or is let go of: restored,
     * the file would open with the keys the stopped share had.
     */
    @Test
    fun aKeyChangeInATrashedFolderStaysOwedAndHoldsUpNoOther() {
        val folder = server.folder(server.root, "Folder")
        val inside = server.file(folder, "inside.txt", "inside".toByteArray())
        val third = server.file(server.root, "third.txt", "third".toByteArray())
        val pending = PendingRotations.of(app)
        listOf(file, inside, third).forEach { pending.add(server.workspace, it) }
        server.trash(folder)
        val (held, before) = server.node(inside).keyEpoch to server.node(third).keyEpoch
        vault.buildCatalogue()
        assertEquals(2, vault.finishRotations())
        assertTrue(server.node(third).keyEpoch > before)
        assertEquals(held, server.node(inside).keyEpoch)
        assertEquals(listOf(server.workspace to inside), owed())

        server.node(folder).trashedAt = null
        server.touch(folder)
        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertTrue(server.node(inside).keyEpoch > held)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /*
     * A key change is owed for a file that its folder's listing no longer has, and the server is asked for the file itself. Only
     * its own word that there is none, from a drive it serves, lets go of the change; any other answer leaves it owed. Fails if
     * another 404, a refused drive, an error or no answer forgets it: a stopped share's key would still open the file. A note
     * waits for new keys too, and has them in the same run, whatever was said of the file: fails if one item holds up the rest.
     * A session that is over ends the run, and so does a refused drive, which goes from this phone as wherever that is heard:
     * fails if its keys stay.
     */
    @Test fun anOwedKeyChangeGoesWithItsFile() = owedAfter("gone", stays = false)
    @Test fun anOwedKeyChangeStaysWhileTheDriveIsRefused() = owedAfter("refused", stays = true)
    @Test fun anOwedKeyChangeStaysWhenTheDriveWasRefusedAtFirst() = owedAfter("served again", stays = true)
    @Test fun anOwedKeyChangeStaysAfterANoWithoutWords() = owedAfter("no words", stays = true)
    @Test fun anOwedKeyChangeStaysAfterAnUnknownAddress() = owedAfter("other words", stays = true)
    @Test fun anOwedKeyChangeStaysWhileTheServerIsBusy() = owedAfter("busy", stays = true)
    @Test fun anOwedKeyChangeStaysWithoutAnAnswer() = owedAfter("no answer", stays = true)
    @Test fun anOwedKeyChangeStaysAfterANoAboutTheSession() = owedAfter("feed 403", stays = true)
    @Test fun anOwedKeyChangeStaysAfterTooManyRequests() = owedAfter("feed 429", stays = true)
    @Test fun everyOwedKeyChangeStaysOnceTheSessionIsOver() = owedAfter("feed 401", stays = true)
    @Test fun anOwedKeyChangeOfAFolderElsewhereStays() = owedAfter("there", stays = true, folder = true)
    @Test fun anOwedKeyChangeOfAFileElsewhereStays() = owedAfter("there", stays = true)

    private fun owedAfter(answer: String, stays: Boolean, folder: Boolean = false) {
        val item = if (folder) server.folder(server.root, "Trip") else file
        val next = vault()
        PendingRotations.of(app).add(server.workspace, item)
        val notes = server.folder(server.root, "Notes")
        val note = server.file(notes, "note.txt", "note".toByteArray())
        // Held as last listed here: its folder is known, its own row isn't.
        next.listChildren(server.root)
        next.listChildren(notes)
        next.nodes.forget(server.workspace, item)
        PendingRotations.of(app).add(server.workspace, note)
        var asked = 0
        var feedAsked = 0
        fun no(message: String?, code: String? = null) = 404 to JSONObject().apply { message?.let { put("message", it) }; code?.let { put("code", it) } }
        val gone = no("This item no longer exists.", "not-found")
        server.extraRoutes = { method, segments, query, _ ->
            when {
                method != "GET" -> null
                segments == listOf("drive", "nodes", server.root, "children") -> 200 to JSONObject()
                    .put("folder", server.node(server.root).json()).put("ancestors", org.json.JSONArray()).put("children", org.json.JSONArray().put(server.node(notes).json())).put("nextCursor", JSONObject.NULL)
                segments.last() == "changes" && answer == "refused" -> no("This workspace does not exist.", "not-found")
                segments.last() == "changes" && answer == "feed 403" && ++feedAsked == 1 -> 403 to JSONObject().put("message", "This needs your second step.").put("code", "forbidden")
                segments.last() == "changes" && answer == "feed 401" && ++feedAsked == 1 -> 401 to JSONObject().put("message", "Sign in.")
                segments.last() == "changes" && answer == "feed 429" && ++feedAsked == 1 -> 429 to JSONObject().put("message", "Too many requests.")
                segments.getOrNull(2) != item || answer == "there" -> null
                else -> when (answer) {
                    "gone", "refused", "feed 401", "feed 403", "feed 429" -> gone
                    "served again" -> if (++asked <= 2) gone else null
                    "no words" -> no(null)
                    "other words" -> no("Not found.")
                    "busy" -> 503 to JSONObject().put("message", "Try again in a moment.")
                    else -> null
                }
            }
        }
        if (answer == "no answer") server.dropReply = { _, path -> path.contains(item) }
        try { runCatching { next.finishRotations() } } finally { server.extraRoutes = null; server.dropReply = null }
        val refused = answer == "refused"
        assertEquals(listOfNotNull(item.takeIf { stays }, note.takeIf { refused || answer == "feed 401" }).map { server.workspace to it }, owed())
        assertEquals("keys of the drive left", !refused, next.nodes.key(server.workspace, server.root) != null)
        if (!stays) return
        assertEquals(if (refused || answer == "feed 401") 2 else 1, vault().also { it.buildCatalogue() }.finishRotations())
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /*
     * A key change that doesn't finish, with a sync every ten seconds: tried with the next one, then after 30 seconds, two
     * minutes and every ten. One the server says no to is tried once more, ten minutes on. Fails if whoever was stopped keeps
     * a key for as long as the app runs, or if every sync asks the server for what it just refused.
     */
    @Test
    fun anOwedKeyChangeIsTriedAgainWithTheSyncs() {
        assertEquals(listOf(0, 10, 40, 160, 760, 1360, 1960), triesWithin(2000, 500))
        vault = vault()
        assertEquals(listOf(0, 600), triesWithin(2000, 400))
        // An answer the app itself can make nothing of is no last word either.
        vault = vault()
        assertEquals(listOf(0, 10, 40, 160, 760, 1360, 1960), triesWithin(2000, 200))
        // Another person stopped since: theirs waits for none of that.
        val item = vault.also { it.listChildren(server.root) }.item(file)!!
        vault.revokeShare(vault.share(item, vault.contacts().single(), "viewer").share, item)
        assertTrue(vault.rotationsDue())
        val before = server.node(file).keyEpoch
        assertEquals(1, vault.finishRotations(again = true))
        assertTrue("new keys", server.node(file).keyEpoch > before)
        assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /* The seconds at which a sync every ten seconds had the file's key change asked for, each answered with `status`: with 200, its work is another drive's. */
    private fun triesWithin(seconds: Int, status: Int): List<Int> {
        if (owed().isEmpty()) PendingRotations.of(app).add(server.workspace, file)
        var now = 0
        val tries = ArrayList<Int>()
        vault.owedClock = { now * 1000L }
        server.extraRoutes = { method, segments, _, _ ->
            val rotation = listOf("drive", "nodes", file, "rotation")
            when {
                method == "POST" && segments == rotation -> { tries.add(now); if (status == 200) null else status to JSONObject().put("message", "No").apply { if (status == 400) put("code", "invalid") } }
                method == "GET" && segments == rotation + "work" -> 200 to JSONObject().put("rotation", JSONObject().put("targetEpoch", server.node(file).keyEpoch + 1))
                    .put("nodes", org.json.JSONArray().put(server.node(file).json().put("workspaceId", java.util.UUID.randomUUID().toString())
                        .put("versions", org.json.JSONArray()).put("shares", org.json.JSONArray()).put("links", org.json.JSONArray())))
                    .put("nextCursor", JSONObject.NULL).put("done", false)
                else -> null
            }
        }
        try {
            while (now < seconds) {
                if (vault.rotationsDue()) runCatching { vault.finishRotations(again = true) }
                now += 10
            }
        } finally { server.extraRoutes = null }
        return tries
    }

    /* A sync ends while the start's own run is still out. Fails if a second run queues behind it, to ask for the same again. */
    @Test
    fun owedKeyChangesAreFinishedInOneRunAtATime() {
        PendingRotations.of(app).add(server.workspace, file)
        val other = java.util.concurrent.Executors.newSingleThreadExecutor()
        var second: Int? = null
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path.endsWith("rotation") && second == null) second = other.submit<Int> { vault.finishRotations(again = true) }.get(10, java.util.concurrent.TimeUnit.SECONDS)
        }
        try { assertEquals(1, vault.finishRotations()) } finally { server.beforeAnswer = null; other.shutdown() }
        assertEquals(0, second)
    }

    /*
     * The folder's keys change for Grace's stop: its own new key goes out, sealed to Henry too, and the app loses the server
     * before the batch with what is in it. Henry is stopped then. Asked for a key change, the server hands back the one still
     * running, which already gave him the folder's key: it is finished, and a new one follows, whether in the same run of the
     * app or the next. Fails if the one he had a key from is taken for his own stop's, and the folder stays open to him.
     */
    @Test
    fun aStopAfterAKeyChangeWasCutShortGetsOneOfItsOwn() = stopAfterOneCutShort(restarted = false)

    @Test
    fun aStopAfterAKeyChangeWasCutShortGetsOneOfItsOwnAfterARestart() = stopAfterOneCutShort(restarted = true)

    /* The same with no room on the phone to note his stop, and the first change's record still there. */
    @Test
    fun aStopThatCouldNotBeNotedNeverTakesAnOlderRecordsKeyChange() = stopAfterOneCutShort(restarted = false, full = true)

    private fun stopAfterOneCutShort(restarted: Boolean, full: Boolean = false) {
        val folder = server.folder(server.root, "Folder")
        val inside = server.file(folder, "inside.txt", "inside".toByteArray())
        vault = vault().also { it.buildCatalogue() }
        val item = vault.item(folder)!!
        val (grace, henry) = sharedWithBoth(item)
        vault.revokeShare(grace, item)
        server.beforeAnswer = { _, path -> if (path.endsWith("rotation/nodes") && server.node(folder).keyEpoch == server.rotationTarget(folder)) throw java.io.IOException("no network") }
        try { assertThrows(Unreachable::class.java) { vault.rotate(item) } } finally { server.beforeAnswer = null }
        val first = server.rotationTarget(folder)!!
        assertEquals("the folder has its new key, what is in it waits", setOf(folder), server.appliedIn(folder))

        if (full) assertTrue(java.io.File(app.filesDir, PendingRotations.FILE + ".next").mkdir())
        vault.revokeShare(henry, item)
        assertEquals("promised for the next start only if it is kept", !full, vault.keysOwed(item))
        if (restarted) assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations()) else vault.rotate(item)
        assertTrue("a key change of his own", server.node(folder).keyEpoch > first)
        assertEquals(server.node(folder).keyEpoch, server.node(inside).keyEpoch)
        assertEquals("inside.txt", server.record(inside).name)
        assertTrue("finished", !server.running(folder))
        if (!full) assertEquals(emptyList<Pair<String, String>>(), owed())
    }

    /*
     * Another key change of the file starts and ends while Grace's stop is on its way to the server. Fails if that one, begun
     * before her access ended, is taken for the stop's.
     */
    @Test
    fun aKeyChangeThatEndsBeforeTheStopLandsDoesNotCountForIt() {
        val item = vault.item(file)!!
        val shared = vault.share(item, vault.contacts().single(), "viewer").share
        server.beforeAnswer = { method, _ -> if (method == "DELETE") { server.beforeAnswer = null; vault.rotate(item) } }
        vault.revokeShare(shared, item)
        assertEquals(listOf(server.workspace to file), owed())
    }

    /*
     * One item's key change was cut short, and an older one owed is refused while that runs. Fails if the refusal keeps the
     * first from ever being finished, and with it every other: each start would stop at the same place.
     */
    @Test
    fun aKeyChangeRefusedWhileAnotherRunsLetsItFinish() {
        val other = server.file(server.root, "other.txt", "other".toByteArray())
        vault.buildCatalogue()
        PendingRotations.of(app).add(server.workspace, other)
        server.failRotationSend = true
        assertThrows(ApiError::class.java) { vault.rotate(vault.item(file)!!) }
        server.failRotationSend = false
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments.takeLast(2) == listOf(other, "rotation") && server.running(file)) 409 to JSONObject().put("code", "rotating").put("message", "Another rotation is still running") else null
        }
        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertEquals(listOf(server.workspace to other), owed())
        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertEquals(emptyList<Pair<String, String>>(), owed())
        server.extraRoutes = null
    }
}
