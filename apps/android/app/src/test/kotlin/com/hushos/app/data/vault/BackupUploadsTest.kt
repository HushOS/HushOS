package com.hushos.app.data.vault

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.PastShelf
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.freshMirror
import com.hushos.app.data.photos.Copy
import com.hushos.app.data.photos.PhotoList
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.core.BackupPlace
import com.hushos.core.BackupRefused
import com.hushos.core.BackupStop
import com.hushos.core.base64urlEncode
import com.hushos.core.historyKeyId
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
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
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * Photos sent to HushOS in batches (BackupUploads.kt), through the real vault against FakeDrive. Going wrong shows photos to
 * people the person never agreed to, sends a long video over and over, or has the phone call a photo backed up that isn't. The
 * iPhone's twin is BackupUploadsTests.swift; how the server's words are read is held in the core.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BackupUploadsTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val camera = server.folder(server.root, "Camera")
    private val place = BackupPlace(server.workspace, camera)
    private lateinit var vault: Vault

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "backup-uploads-test")
        freshMirror()
        Resumable.pause = {}
        vault = Vault.fromShared(app)!!
        vault.listChildren(server.root)
    }

    @After
    fun close() {
        Reservations.now = System::currentTimeMillis
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun photo(text: String, name: String = "IMG_1.HEIC") = File(app.cacheDir, "photo-${System.nanoTime()}").apply { writeText(text) }
        .let { BackupFile(Plain.OnDisk(it), name, "image/heic") }

    /* As many batches as it takes. */
    private fun begin(vararg photos: BackupFile, audience: List<String> = emptyList()): List<BackupBegun> {
        val all = ArrayList<BackupBegun>()
        while (all.size < photos.size) all += vault.beginBackup(place, audience, photos.drop(all.size)) {}
        return all
    }
    private fun send(vararg photos: BackupFile, audience: List<String> = emptyList()) = begin(*photos, audience = audience).map { vault.sendBackup(it as BackupBegun.Ready, before = {}) }
    private fun finish(photos: List<BackupSent>, audience: List<String> = emptyList()) = vault.finishBackup(photos, { audience })
    private fun stopped(why: BackupStop, kept: Boolean) = BackupEnd.Stopped(BackupRefused(why, kept))
    /* Whether the version there now is on record under the key the file has. */
    private fun PastShelf.names(id: String) = names[server.node(id).version!!.id] == base64urlEncode(historyKeyId(server.keyOf(id))) to server.node(id).keyEpoch
    private fun posts(step: String) = server.requests.count { it.startsWith("POST") && it.endsWith("/uploads/$step") }
    /* What an earlier process left goes at the app's next start. */
    private fun restarted() = Reservations.settleAll(app) { upload, ws -> vault.api.abortUpload(upload, ws) }

    /* A folder's files as the account's other device opens them. */
    private fun there(): Map<String, String> {
        val other = Vault(app, vault.api)
        other.listChildren(server.root)
        return other.listChildren(camera).associate { file ->
            val out = File(app.cacheDir, "read-${System.nanoTime()}/${file.name}")
            other.download(file.id, out)
            file.id to file.name + ": " + out.readText()
        }
    }

    /*
     * More photos than one request takes, and another device opens each. Fails if they go one at a time or through the routes
     * that ask nobody who may open the folder, if one is given another's name or bytes, if a request is too long to answer, or if
     * one doesn't name its key: the next key change would have to look for it.
     */
    @Test
    fun aFolderOfPhotosGoesUpInBatches() {
        val past = PastShelf().also { server.past = it }
        val ends = finish(send(*(1..51).map { photo("photo $it", "IMG_$it.HEIC") }.toTypedArray()))
        val ids = ends.map { (it as BackupEnd.Landed).copy.id }
        assertEquals((1..51).map { "IMG_$it.HEIC: photo $it" }, there().let { files -> ids.map { files[it] } })
        ids.forEach { assertTrue(past.names(it)) }
        assertEquals(listOf(2, 2), listOf(posts("begin-batch"), posts("complete-batch")))
        assertEquals("one at a time", 0, server.requests.count { it.endsWith("/uploads") || it.endsWith("/complete") })
        assertEquals("left on record", emptyList<Reservations.Record>(), Reservations.all(app))
        assertEquals(emptyList<BackupSent>(), vault.keptBackups())
        assertEquals(emptyList<BackupBegun>(), vault.beginBackup(place, emptyList(), emptyList()) {})
    }

    /* Fails if a second batch is begun before the first is in anybody's hands: the app closed then, nobody could send those. */
    @Test
    fun oneBatchAtATime() {
        assertEquals(50, vault.beginBackup(place, emptyList(), (1..51).map { photo("photo $it") }) {}.size)
        assertEquals(1, posts("begin-batch"))
    }

    /*
     * What the server began of a request without an answer is let go of by asking again, but for what is on the phone's
     * list; nothing else is begun by that. The request is written down first, or it isn't made.
     */
    @Test
    fun whatWasBegunUnheardIsLetGoOf() {
        val full = CopyOnWriteArrayList<String>()
        server.refusesInBatch = { id -> if (full.isEmpty() || id in full) "over-quota".also { full += id } else null }
        server.dropReply = { _, path -> path.endsWith("begin-batch") }
        assertEquals(List(3) { BackupBegun.Stopped(BackupStop.LATER) }, begin(photo("full"), photo("one"), photo("two")))
        assertEquals(3, posts("begin-batch"))
        val list = PhotoList(app, vault.mirror, server.userId)
        val note = list.asks().single()
        val (one, two) = server.uploadsHeld.toList()
        list.wait(BackupSent(one, note.space, note.folder, Copy("node", "version"), listOf("etag"), null, "sealed"))
        // Nobody answers: it stays on the list.
        assertNull(vault.dropUnheard {})
        assertEquals(note.id, list.asks().single().id)
        server.dropReply = null
        server.refusesInBatch = { null }
        // The first one may still be under way, and begin the one that isn't there yet.
        assertEquals(false, vault.dropUnheard {})
        assertEquals(note.id, list.asks().single().id)
        assertEquals("$two goes", setOf(one), server.uploadsHeld)
        Reservations.now = { note.at + 16 * 60_000 }
        assertEquals(true, vault.dropUnheard {})
        assertEquals("the third is begun", 2, server.begins.size)
        assertEquals(emptyList<String>(), list.asks().map { it.id })
        val asked = posts("begin-batch")
        // As old as the server keeps any: there is nothing left to ask about.
        list.ask(UnheardBegin("old", note.space, note.folder, note.files, note.at - UnheardBegin.KEPT_MS))
        assertEquals(true, vault.dropUnheard {})
        assertEquals(emptyList<String>() to asked, list.asks().map { it.id } to posts("begin-batch"))

        // It can still be read there, as on a full disk.
        vault.mirror.photoRows { it.execSQL("CREATE TRIGGER full BEFORE INSERT ON photos_state BEGIN SELECT RAISE(ABORT, 'full'); END") }
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.LATER)), vault.beginBackup(place, emptyList(), listOf(photo("three")), choice = 0) {})
        assertEquals("asked for room unnoted", asked, posts("begin-batch"))
    }

    /* Fails if photos go the old way to a server that can't hold them to who may open the folder. */
    @Test
    fun aServerFromBeforeGetsNothing() {
        server.batches = false
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.SERVER)), begin(photo("one")))
        assertEquals(0, server.begins.size)
        assertEquals("asked once", 1, posts("begin-batch"))
    }

    /* Fails if one that is refused takes the others down with it, or if its answer is taken for another's. */
    @Test
    fun eachIsAnsweredForItself() {
        val refused = CopyOnWriteArrayList<String>()
        server.refusesInBatch = { id -> if (refused.isEmpty() || id in refused) "over-quota".also { refused += id } else null }
        val begun = begin(photo("one"), photo("two"))
        assertEquals(BackupBegun.Stopped(BackupStop.FULL), begun[0])
        assertEquals("all were answered", 0, PhotoList(app, vault.mirror, server.userId).asks().size)
        val more = begin(photo("three")).single() as BackupBegun.Ready
        val sent = listOf(begun[1] as BackupBegun.Ready, more).map { vault.sendBackup(it, before = {}) }
        server.refusesInBatch = { id -> if (id == sent[0].uploadId) "frozen" else null }
        val ends = finish(sent)
        assertEquals(stopped(BackupStop.SET_ASIDE, false), ends[0])
        assertEquals(mapOf((ends[1] as BackupEnd.Landed).copy.id to "IMG_1.HEIC: three"), there())
        assertEquals("what won't be finished keeps no room", emptySet<String>(), server.uploadsHeld)
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
    }

    /* Fails if a photo is begun in a folder that somebody else can open, unknown to the person. */
    @Test
    fun aFolderOthersCanOpenTakesNothingUnasked() {
        server.audiences[camera] = listOf(server.userId, "somebody")
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.AUDIENCE)), begin(photo("one")))
        assertTrue(begin(photo("one"), audience = listOf("somebody", server.userId)).single() is BackupBegun.Ready)
    }

    /*
     * Somebody is let into the folder while a video goes up. It waits at the server, and once the person agreed it is finished
     * without a byte sent again, also after the app was closed. Fails if it shows before, if the phone doesn't keep it, or if
     * the next start lets go of it.
     */
    @Test
    fun oneThatWaitsIsFinishedLater() {
        val sent = send(photo("a long video"))
        server.audiences[camera] = listOf("somebody")
        assertEquals(listOf(stopped(BackupStop.AUDIENCE, true)), finish(sent))
        assertEquals("shown before anybody agreed", emptyMap<String, String>(), there())
        restarted()
        assertEquals(setOf(sent.single().uploadId), server.uploadsHeld)
        assertEquals(sent, Vault.fromShared(app)!!.keptBackups())
        val began = server.begins.size
        assertEquals(listOf(BackupEnd.Landed(sent.single().copy)), finish(sent, listOf("somebody")))
        assertEquals(listOf("IMG_1.HEIC: a long video"), there().values.toList())
        assertEquals(began, server.begins.size)
        assertEquals(emptyList<BackupSent>(), vault.keptBackups())
    }

    /*
     * The app is closed between the two lists a photo is on once it is sent, or the disk refused the second write. Fails if the
     * next start lets go of a video that is all there, also where that start can't read what waits.
     */
    @Test
    fun whatIsOnBothListsIsNotLetGoOf() {
        val sent = send(photo("a long video")).single()
        Reservations.reserved(app, sent.uploadId, sent.space, "", Reservations.now(), null)
        Reservations.idle(sent.uploadId)
        renamed("photos_waiting", "elsewhere")
        restarted()
        assertEquals("nobody knew whether it waits", setOf(sent.uploadId), server.uploadsHeld)
        renamed("elsewhere", "photos_waiting")
        restarted()
        assertEquals(setOf(sent.uploadId), server.uploadsHeld)
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
        assertEquals(listOf(BackupEnd.Landed(sent.copy)), finish(listOf(sent)))
    }
    private fun renamed(from: String, to: String) = vault.mirror.photoRows { it.execSQL("ALTER TABLE $from RENAME TO $to") }

    /* The phone can't put a photo on its list. Fails if it still holds room at the server, where nobody would know of it. */
    @Test
    fun oneThatCannotBeKeptIsLetGoOf() {
        val begun = begin(photo("one")).single() as BackupBegun.Ready
        renamed("photos_waiting", "elsewhere")
        assertThrows(Exception::class.java) { vault.sendBackup(begun, before = {}) }
        renamed("elsewhere", "photos_waiting")
        restarted()
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /* The session ends as photos are begun and as they are finished. Fails if room is held for nobody, or if whole ones go again. */
    @Test
    fun aSessionThatEndsLosesNothing() {
        val sent = send(photo("whole"))
        fun ends(step: String, before: Int) {
            var asked = 0
            server.extraRoutes = { _, path, _, _ -> if (path.last() == step && asked++ >= before) 401 to JSONObject().put("message", "Sign in.") else null }
        }
        ends("complete-batch", 0)
        assertThrows(NotAuthenticated::class.java) { finish(sent) }
        ends("begin-batch", 1)
        var refused = false
        server.refusesInBatch = { _ -> if (refused) null else "unavailable".also { refused = true } }
        assertThrows(NotAuthenticated::class.java) { begin(photo("one"), photo("two")) }
        assertEquals(2, server.uploadsHeld.size)
        server.extraRoutes = null
        restarted()
        assertEquals(setOf(sent.single().uploadId), server.uploadsHeld)
        assertEquals(listOf(BackupEnd.Landed(sent.single().copy)), finish(vault.keptBackups()))
    }

    /* The store fails for one photo of a batch. Fails if it is begun a second time under other ids, for the first may hold room by then. */
    @Test
    fun oneTheStoreFailedForGoesAgainAsItWas() {
        val asked = CopyOnWriteArrayList<List<String>>()
        server.extraRoutes = { _, path, _, body ->
            if (path.last() == "begin-batch") asked += body.getJSONArray("files").let { all -> (0 until all.length()).map { all.getJSONObject(it).toString() } }
            null
        }
        var fails = 2
        server.refusesInBatch = { id -> if (asked.first()[0].contains(id) && fails-- > 0) "unavailable" else null }
        assertTrue(begin(photo("one"), photo("two")).all { it is BackupBegun.Ready })
        assertEquals(listOf(2, 1, 1), asked.map { it.size })
        assertEquals("the same request", setOf(asked[0][0]), asked.drop(1).flatten().toSet())
        asked.clear()
        fails = Int.MAX_VALUE
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.LATER)), begin(photo("three")))
        assertEquals("and not for ever", 3, asked.size)
    }

    /* A video longer than one upload can be. Fails if the whole batch is refused for it, or if it is read through for that. */
    @Test
    fun aVideoOfTooManyPartsHoldsUpNoOther() {
        val video = File(app.cacheDir, "long-${System.nanoTime()}")
        java.io.RandomAccessFile(video, "rw").use { it.setLength(10_001L * 8 * (1 shl 20)) }
        try {
            val begun = begin(BackupFile(Plain.OnDisk(video), "MOV_1.MOV", "video/quicktime"), photo("one"))
            assertEquals(BackupBegun.Stopped(BackupStop.TOO_LARGE), begun[0])
            assertTrue(begun[1] is BackupBegun.Ready)
        } finally { video.delete() }
    }

    /*
     * The server did its part and its answer was lost. Fails if the photo is there twice, if an upload is left behind, or if
     * one that landed is said not to have.
     */
    @Test
    fun aLostAnswerIsAskedForAgain() {
        val lost = HashSet<String>()
        server.dropReply = { _, path -> path.substringAfterLast('/').let { it.endsWith("-batch") && lost.add(it) } }
        val ends = finish(send(photo("one"), photo("two")))
        assertEquals(setOf("begin-batch", "complete-batch"), lost)
        assertEquals(ends.map { (it as BackupEnd.Landed).copy.id }.toSet(), there().keys)
        assertEquals(2, server.begins.size)
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /*
     * The server is down as the bytes are all there. Fails if they are given up, or if it is asked without end; and too many
     * requests in a minute, whose code says something else of one file, is no reason to begin a photo again either.
     */
    @Test
    fun noByteIsGivenUpForAServerThatIsDown() {
        for (status in listOf(503, 429)) {
            val sent = send(photo("one $status"))
            val asked = posts("complete-batch")
            server.extraRoutes = { _, path, _, _ -> if (path.last() == "complete-batch") status to JSONObject().put("code", if (status == 429) "conflict" else "down").put("message", "No.") else null }
            assertEquals(listOf(stopped(BackupStop.LATER, true)), finish(sent))
            assertTrue("asked ${posts("complete-batch") - asked} times", posts("complete-batch") - asked <= 3)
            assertEquals(sent, vault.keptBackups())
            server.extraRoutes = null
            assertEquals(listOf(BackupEnd.Landed(sent.single().copy)), finish(sent))
        }
    }

    /* Fails if anything but the server's plain word on this very photo counts: the phone would call one backed up that isn't. */
    @Test
    fun anAnswerForAnotherFileIsNone() {
        val other = server.node((finish(send(photo("one"))).single() as BackupEnd.Landed).copy.id).json()
        val sent = send(photo("two"))
        val here = JSONObject(other.toString()).put("id", sent.single().copy.id)
        for ((what, said) in listOf(
            "another file" to JSONObject().put("status", "completed").put("node", other),
            "one of this name in another drive" to JSONObject().put("status", "completed").put("node", JSONObject(here.toString()).put("workspaceId", "55555555-0000-4000-8000-000000000005")),
            "no word of the file at all" to JSONObject().put("status", "completed"),
            "a word this app doesn't know" to JSONObject().put("status", "waiting").put("node", here),
            "the word of another request" to JSONObject().put("status", "begun").put("node", here),
            "a word in the file's place" to JSONObject().put("status", "completed").put("node", "gone"),
            "a list in the file's place" to JSONObject().put("status", "completed").put("node", JSONArray().put(here)),
            "a file that can't be read" to JSONObject().put("status", "completed").put("node", JSONObject().put("id", sent.single().copy.id)),
            "made just now, and nothing there" to JSONObject().put("status", "completed").put("node", JSONObject.NULL),
            // `here` is the first photo's file under this one's id: another version.
            "made just now, of other bytes" to JSONObject().put("status", "completed").put("node", here),
            "no word of when it was made" to JSONObject().put("status", "completed").put("node", here).put("published", JSONObject.NULL),
        )) {
            if (!said.has("published")) said.put("published", true)
            server.extraRoutes = { _, path, _, _ -> if (path.last() != "complete-batch") null else 200 to JSONObject().put("results", JSONArray().put(said.put("id", sent.single().uploadId))) }
            assertEquals(what, listOf(stopped(BackupStop.LATER, true)), finish(sent))
        }
        // One that can't be read holds up no other of its batch.
        server.extraRoutes = null
        val some = send(photo("four"), photo("five"))
        server.dropReply = { _, path -> path.endsWith("complete-batch") }
        finish(some)
        server.dropReply = null
        val said = listOf(JSONObject().put("node", JSONObject().put("id", some[0].copy.id)), JSONObject().put("node", server.node(some[1].copy.id).json()))
        server.extraRoutes = { _, path, _, _ ->
            if (path.last() != "complete-batch") null else 200 to JSONObject().put("results", JSONArray(some.zip(said) { one, it -> it.put("id", one.uploadId).put("status", "completed").put("published", false) }))
        }
        assertEquals(listOf(stopped(BackupStop.LATER, true), BackupEnd.Landed(some[1].copy)), finish(some))
        // Each answer is good, and in the other's place.
        server.extraRoutes = null
        val two = sent + send(photo("three"))
        server.extraRoutes = { _, path, _, _ ->
            if (path.last() != "complete-batch") null else 200 to JSONObject().put("results", JSONArray(two.reversed().map {
                JSONObject().put("id", it.uploadId).put("status", "refused").put("code", "frozen")
            }))
        }
        assertEquals(List(2) { stopped(BackupStop.LATER, true) }, finish(two))
    }

    /*
     * The photo landed, and no answer came. By the next look it was edited on another device, or deleted for good. Fails if the
     * phone waits for ever for the file as it sent it, or sends it again: it would be back in a folder it was deleted from.
     */
    @Test
    fun whatBecameOfItSinceIsNotThisPhonesToMend() {
        val (edited, deleted) = send(photo("one"), photo("two"))
        server.dropReply = { _, path -> path.endsWith("complete-batch") }
        assertEquals(List(2) { stopped(BackupStop.LATER, true) }, finish(listOf(edited, deleted)))
        server.dropReply = null
        val later = server.node(edited.copy.id).json().apply { getJSONObject("currentVersion").put("id", "55555555-0000-4000-8000-000000000005") }
        server.extraRoutes = { _, path, _, _ ->
            if (path.last() != "complete-batch") null else 200 to JSONObject().put("results", JSONArray(listOf(edited to later, deleted to JSONObject.NULL).map { (one, node) ->
                JSONObject().put("id", one.uploadId).put("status", "completed").put("published", false).put("node", node)
            }))
        }
        assertEquals(listOf(BackupEnd.Landed(edited.copy), BackupEnd.Landed(deleted.copy)), finish(listOf(edited, deleted)))
        assertEquals(emptyList<BackupSent>(), vault.keptBackups())
    }

    /*
     * The person chooses another folder while the phone has no connection. Fails if a photo that is let go of then holds its room
     * for days because nobody asks again, or if nothing at all knows of it where the disk is full as well.
     */
    @Test
    fun oneLetGoOfWithoutAnAnswerIsAskedAboutAgain() {
        val (one, two) = send(photo("one"), photo("two"))
        server.extraRoutes = { _, path, _, _ -> if (path.last() == "abort") 503 to JSONObject().put("message", "Down.") else null }
        vault.dropBackup(one)
        assertEquals(listOf(two), vault.keptBackups())
        val rename = Reservations.rename
        Reservations.rename = { _, _ -> false }
        vault.dropBackup(two)
        Reservations.rename = rename
        assertEquals("still there to be finished", emptyList<BackupSent>(), vault.keptBackups())
        assertEquals("nobody knows of it", listOf(two.uploadId), vault.leftBackups().map { it.uploadId })
        server.extraRoutes = null
        restarted()
        vault.leftBackups().forEach(vault::dropBackup)
        assertEquals(emptySet<String>() to emptyList<BackupSent>(), server.uploadsHeld to vault.leftBackups())
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
    }

    /*
     * The same as photos are begun. Fails if a byte is sent on an answer that is about another upload: it would lie there under
     * a record that isn't its own.
     */
    @Test
    fun anUploadThatIsNotThisPhotosTakesNoBytes() {
        fun answered(change: (List<JSONObject>) -> List<JSONObject>) {
            server.extraRoutes = { _, path, _, body ->
                if (path.last() != "begin-batch") null else {
                    val files = body.getJSONArray("files").let { all -> (0 until all.length()).map(all::getJSONObject) }
                    val uploads = change(files.map { JSONObject().put("id", "of-${it.getString("versionId")}").put("status", "open").put("versionId", it.getString("versionId"))
                        .put("nodeId", it.getJSONObject("node").getString("id")).put("chunkCount", it.getLong("chunkCount")) })
                    200 to JSONObject().put("results", JSONArray(files.zip(uploads) { file, upload ->
                        JSONObject().put("id", file.getString("versionId")).put("status", upload.remove("said") ?: "begun").put("upload", upload).put("parts", JSONArray())
                    }))
                }
            }
        }
        val none = List(2) { BackupBegun.Stopped(BackupStop.LATER) }
        fun both() = begin(photo("one"), photo("two"))
        answered { it.reversed() }
        assertEquals("swapped", none, both())
        for ((field, wrong) in listOf<Pair<String, Any>>("versionId" to "another", "nodeId" to "another", "chunkCount" to 2, "said" to "completed", "said" to "taken")) {
            answered { all -> all.onEach { it.put(field, wrong) } }
            assertEquals("$field $wrong", none, both())
        }
        answered { it }
        assertTrue(both().all { it is BackupBegun.Ready })
    }

    /*
     * The folder is gone, by the server's own word. Fails if the photos are asked about for ever, or if a hotel's sign-in page,
     * which says "not found" of everything, has the phone ask for another folder and give up what is sent already.
     */
    @Test
    fun onlyTheServerSaysThatTheFolderIsGone() {
        val sent = send(photo("one"))
        val gone = JSONObject().put("code", "not-found").put("message", "No.")
        for ((answer, why) in listOf((404 to JSONObject()) to BackupStop.LATER, (501 to JSONObject()) to BackupStop.LATER, (404 to gone) to BackupStop.FOLDER_GONE)) {
            server.extraRoutes = { _, path, _, _ -> if (path.last().endsWith("-batch")) answer else null }
            assertEquals(listOf(BackupBegun.Stopped(why)), begin(photo("two")))
            assertEquals(listOf(stopped(why, why == BackupStop.LATER)), finish(sent))
        }
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /*
     * The person signs out while photos are begun, finished or given new keys. Fails if that is taken for the photos' trouble or the folder's:
     * the run would go on, or let go of what the next session finishes.
     */
    @Test
    fun aSessionThatEndsEndsItAll() {
        val sent = send(photo("one"), photo("two"))
        fun endsAt(step: String, ask: () -> Unit) {
            server.extraRoutes = { _, path, _, _ -> if (path.last() == step) vault.close(); null }
            assertThrows(SessionEnded::class.java) { ask() }
            server.extraRoutes = null
            vault = Vault.fromShared(app)!!
            vault.listChildren(server.root)
        }
        // Heard of nothing since: the folder isn't open here either.
        endsAt("begin-batch") { begin(photo("three")) }
        // As the first of the two is on the phone's list with its new place.
        keysChange()
        heard()
        vault.mirror.photoRows { db ->
            db.setCustomScalarFunction("signs_out") { vault.close(); it }
            db.execSQL("CREATE TRIGGER leaves BEFORE INSERT ON photos_waiting BEGIN SELECT signs_out('now'); END")
        }
        endsAt("none") { finish(sent) }
        vault.mirror.photoRows { it.execSQL("DROP TRIGGER leaves") }
        endsAt("complete-batch") { finish(sent) }
        assertEquals(0, posts("attach-batch"))
        assertEquals(2, vault.keptBackups().size)
        assertTrue(finish(vault.keptBackups()).all { it is BackupEnd.Landed })
        assertEquals(2, there().size)
    }

    /* The upload the server names is over already. Fails if bytes are sent for it. */
    @Test
    fun anUploadThatIsOverTakesNoBytes() {
        server.extraRoutes = { _, path, _, body ->
            if (path.last() != "begin-batch") null else body.getJSONArray("files").getJSONObject(0).let { file ->
                200 to JSONObject().put("results", JSONArray().put(JSONObject().put("id", file.getString("versionId")).put("status", "begun")
                    .put("upload", JSONObject().put("id", "over").put("status", "aborted").put("versionId", file.getString("versionId"))
                        .put("nodeId", file.getJSONObject("node").getString("id")).put("chunkCount", file.getLong("chunkCount"))).put("parts", JSONArray())))
            }
        }
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.AGAIN)), begin(photo("one")))
    }

    /* The bytes are others than those that were compared. Fails if they go up, or if room is asked for them. */
    @Test
    fun onlyTheBytesThatWereComparedGoUp() {
        val file = photo("others").let { BackupFile(it.plain, it.name, it.mime, fingerprint = base64urlEncode(ByteArray(32))) }
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.AGAIN)), begin(file))
        assertEquals(0, server.begins.size)
    }

    /* The photo is edited as it goes up. Fails if what the record says isn't what is sent, or if room is held for it. */
    @Test
    fun aPhotoThatChangesOnTheWayIsLetGoOf() {
        val photo = photo("as it was")
        val begun = begin(photo).single() as BackupBegun.Ready
        (photo.plain as Plain.OnDisk).file.writeText("as it is!")
        assertThrows(SourceChanged::class.java) { vault.sendBackup(begun, before = {}) }
        assertEquals(emptySet<String>(), server.uploadsHeld)
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
    }

    /* The phone leaves its Wi-Fi halfway through a long video. Fails if the rest goes over the mobile network. */
    @Test
    fun aVideoStopsWhereTheWifiEnds() {
        val part = 8 * (1 shl 20)
        val video = File(app.cacheDir, "video-${System.nanoTime()}").apply { writeBytes(ByteArray(3 * part)) }
        val begun = begin(BackupFile(Plain.OnDisk(video), "MOV_1.MOV", "video/quicktime")).single() as BackupBegun.Ready
        class Left : Exception()
        val parts = CopyOnWriteArrayList<String>()
        server.storeStatus = { method, path -> if (method == "PUT") parts += path; null }
        assertThrows(Left::class.java) { vault.sendBackup(begun, before = { if (parts.isNotEmpty()) throw Left() }) }
        assertEquals(1, parts.size)
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /* Another device changed the folder's keys, and this phone has heard of it once `heard`. */
    private fun keysChange(folder: String = camera) = server.rekeyFolderAs(folder)
    private fun heard(by: Vault = vault) = by.also { it.listChildren(server.root) }
    /* The ids a photo was asked to be under, as it was given new keys. */
    private fun attached(): List<String> = CopyOnWriteArrayList<String>().also { ids ->
        val inner = server.extraRoutes
        server.extraRoutes = { method, path, query, body ->
            if (path.last() == "attach-batch") body.getJSONArray("uploads").let { all -> repeat(all.length()) { ids += all.getJSONObject(it).getJSONObject("attach").getJSONObject("node").getString("id") } }
            inner?.invoke(method, path, query, body)
        }
    }

    /*
     * The folder's keys change while photos wait, as when somebody is removed from it. Fails if one is sent a second time, is
     * given up because this phone hadn't heard of the change, or can't be opened by another device under its own name and bytes.
     * The app was started anew meanwhile: what gives them new keys is on the phone's list. Or if one goes on naming the key it had.
     */
    @Test
    fun keysThatChangeCostNoByte() {
        val past = PastShelf().also { server.past = it }
        val sent = send(photo("one", "IMG_1.HEIC"), photo("two", "IMG_2.HEIC"))
        keysChange()
        val next = Vault.fromShared(app)!!
        next.listChildren(server.root)
        val stored = server.requests.count { it.startsWith("PUT") }
        vault.finishBackup(sent, { emptyList() }).forEach { assertEquals(stopped(BackupStop.KEYS, true), it) }
        val ends = heard(next).finishBackup(next.keptBackups(), { emptyList() }).map { (it as BackupEnd.Landed).copy }
        assertEquals(mapOf(ends[0].id to "IMG_1.HEIC: one", ends[1].id to "IMG_2.HEIC: two"), there())
        ends.forEach { assertTrue(past.names(it.id)) }
        assertEquals("the same versions", sent.map { it.copy.versionId }, ends.map { it.versionId })
        assertEquals("sent again", listOf(stored, 2), listOf(server.requests.count { it.startsWith("PUT") }, server.begins.size))
        assertEquals(emptyList<BackupSent>(), next.keptBackups())
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /*
     * The server gave a photo its new keys, and none of its answers came. Fails if the phone doesn't know the file for this
     * photo's afterwards, which would then be there twice. And one it failed for is asked for under the same id again.
     */
    @Test
    fun newKeysWhoseAnswerIsLostAreTheSamePhotos() {
        val sent = send(photo("one"), photo("two"))
        keysChange()
        heard()
        val asked = attached()
        server.refusesInBatch = { if (it == sent[1].uploadId && posts("attach-batch") > 0) "unavailable" else null }
        server.dropReply = { _, path -> path.endsWith("attach-batch") }
        assertEquals(List(2) { stopped(BackupStop.LATER, true) }, finish(sent))
        server.dropReply = null
        assertEquals(1, there().size)
        server.refusesInBatch = { null }
        val ends = finish(vault.keptBackups()).map { (it as BackupEnd.Landed).copy.id }
        assertEquals(ends.toSet(), there().keys)
        assertEquals("one id for each", ends.toSet(), asked.toSet())
    }

    /*
     * New keys come while the server still puts a long video together. Fails if the phone takes that for an upload somebody
     * cancelled: it would let go of the video and send every byte again.
     */
    @Test
    fun newKeysThatComeTooEarlyCostNoByte() {
        val sent = send(photo("a long video"))
        keysChange()
        heard()
        val stored = server.requests.count { it.startsWith("PUT") }
        server.extraRoutes = { _, path, _, _ ->
            if (path.last() != "attach-batch") null else 200 to JSONObject().put("results", JSONArray().put(JSONObject().put("id", sent.single().uploadId)
                .put("status", "refused").put("code", "conflict").put("message", "This upload is completing.").put("data", JSONObject().put("status", "completing"))))
        }
        assertEquals(listOf(stopped(BackupStop.LATER, true)), finish(sent))
        server.extraRoutes = null
        val end = finish(vault.keptBackups()).single() as BackupEnd.Landed
        assertEquals(mapOf(end.copy.id to "IMG_1.HEIC: a long video"), there())
        assertEquals("sent again", listOf(stored, 1), listOf(server.requests.count { it.startsWith("PUT") }, server.begins.size))
    }

    /* The phone's list can't take one photo's new place. Fails if the others wait for that, or if that one is lost or sent again. */
    @Test
    fun oneThatGetsNoNewKeysHoldsUpNoOther() {
        val (one, two) = send(photo("one"), photo("two"))
        keysChange()
        heard()
        vault.mirror.photoRows { it.execSQL("CREATE TRIGGER stuck BEFORE INSERT ON photos_waiting WHEN NEW.upload_id = '${one.uploadId}' BEGIN SELECT RAISE(ABORT, 'stuck'); END") }
        val ends = finish(listOf(one, two))
        vault.mirror.photoRows { it.execSQL("DROP TRIGGER stuck") }
        assertEquals(stopped(BackupStop.LATER, true), ends[0])
        assertEquals(mapOf((ends[1] as BackupEnd.Landed).copy.id to "IMG_1.HEIC: two"), there())
        assertTrue(finish(vault.keptBackups()).single() is BackupEnd.Landed)
        assertEquals(listOf("IMG_1.HEIC: one", "IMG_1.HEIC: two"), there().values.sorted())
        assertEquals(1, posts("begin-batch"))
    }

    /* Somebody is let into the folder with the new keys, or it goes to the Trash. Fails if a photo shows there unasked, or is given up. */
    @Test
    fun newKeysAskWhoMayOpenTheFolderToo() {
        val sent = send(photo("one"))
        keysChange()
        heard()
        // Between the two requests: the first one heard of the keys alone.
        server.extraRoutes = { _, path, _, _ -> if (path.last() == "attach-batch") server.audiences[camera] = listOf("somebody"); null }
        assertEquals(listOf(stopped(BackupStop.AUDIENCE, true)), finish(sent))
        assertEquals(emptyMap<String, String>(), there())
        server.extraRoutes = null
        server.node(camera).trashedAt = "2026-10-01T00:00:00Z"
        assertEquals(listOf(stopped(BackupStop.TRASH, true)), finish(vault.keptBackups(), listOf("somebody")))
        server.node(camera).trashedAt = null
        assertTrue(finish(vault.keptBackups(), listOf("somebody")).single() is BackupEnd.Landed)
    }

    /*
     * What the phone kept of a photo doesn't open: the account's key changed since, or it is another's. Fails if a file is made
     * that nobody can open, if the photo waits for ever, or if it is there twice once it went from its beginning; nobody else's does.
     */
    @Test
    fun oneWhoseKeyIsLostGoesFromItsBeginning() {
        val (one, two) = send(photo("one"), photo("two"))
        keysChange()
        heard()
        val ends = finish(listOf(one.copy(sealed = two.sealed), two))
        assertEquals(stopped(BackupStop.AGAIN, false), ends[0])
        assertEquals(listOf("IMG_1.HEIC: two"), there().values.toList())
        assertEquals(listOf((ends[1] as BackupEnd.Landed).copy.id), there().keys.toList())
        assertEquals(emptySet<String>(), server.uploadsHeld)
        assertEquals(emptyList<BackupSent>(), vault.keptBackups())
        assertTrue(finish(send(photo("one"))).single() is BackupEnd.Landed)
        assertEquals(listOf("IMG_1.HEIC: one", "IMG_1.HEIC: two"), there().values.sorted())
        assertEquals(emptySet<String>(), server.uploadsHeld)
    }

    /*
     * A photo became a file under its new keys, the answer was lost, and then the account's key changed. Fails if the phone calls
     * it lost because it can't open what it kept: sent again, it would be there twice.
     */
    @Test
    fun oneThatIsThereAlreadyNeedsNoKey() {
        val (one, other) = send(photo("one"), photo("two"))
        keysChange()
        heard()
        server.dropReply = { _, path -> path.endsWith("attach-batch") }
        assertEquals(listOf(stopped(BackupStop.LATER, true)), finish(listOf(one)))
        server.dropReply = null
        val kept = vault.keptBackups().single { it.uploadId == one.uploadId }
        val end = finish(listOf(kept.copy(sealed = other.sealed))).single() as BackupEnd.Landed
        assertEquals(mapOf(end.copy.id to "IMG_1.HEIC: one"), there())
    }

    /* Fails if the phone's list says a photo's name or its key to whoever reads the phone's storage. */
    @Test
    fun theListSaysNoNameAndNoKey() {
        val begun = begin(photo("one", "The harbour.HEIC")).single() as BackupBegun.Ready
        vault.sendBackup(begun, before = {})
        val row = vault.mirror.photosRead { db -> db.rawQuery("SELECT record FROM photos_waiting", null).use { it.moveToFirst(); it.getString(0) } }
        assertTrue(row, "harbour" !in row && com.hushos.core.base64urlEncode(begun.content.key) !in row)
    }

    /*
     * Into a family's folder: at an epoch the server gave, under keys this phone forgets for what never got there. Fails if
     * another member can't open the photo, or if the ledger fills with the keys of files that don't exist.
     */
    @Test
    fun aFamilyFolderTakesThemToo() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val refused = ArrayList<String>()
        server.refusesInBatch = { id -> if (refused.isEmpty()) "over-quota".also { refused += id } else null }
        val asked = CopyOnWriteArrayList<String>()
        val inner = server.extraRoutes
        server.extraRoutes = { method, path, query, body ->
            if (path.last() == "begin-batch") body.getJSONArray("files").let { files -> repeat(files.length()) { asked += files.getJSONObject(it).getJSONObject("node").getString("id") } }
            inner?.invoke(method, path, query, body)
        }
        val begun = phone.vault.beginBackup(BackupPlace(family.workspaceId, family.rootId), emptyList(), listOf(photo("no"), photo("yes"))) {}
        assertEquals(BackupBegun.Stopped(BackupStop.FULL), begun[0])
        val sent = phone.vault.sendBackup(begun[1] as BackupBegun.Ready, before = {})
        val landed = phone.vault.finishBackup(listOf(sent), { emptyList() }).single() as BackupEnd.Landed
        assertNotNull(phone.vault.areaLedger.nodeKey(family.workspaceId, landed.copy.id))
        val dropped = phone.vault.beginBackup(BackupPlace(family.workspaceId, family.rootId), emptyList(), listOf(photo("dropped"))) {}.single() as BackupBegun.Ready
        phone.vault.dropBackup(dropped)
        assertEquals(3, asked.size)
        assertNull("the refused one's key", phone.vault.areaLedger.nodeKey(family.workspaceId, asked[0]))
        assertNull("the dropped one's key", phone.vault.areaLedger.nodeKey(family.workspaceId, dropped.copy.id))
        val out = File(app.cacheDir, "family-${System.nanoTime()}/it")
        family.phone().also { it.sync.sync(family.summary) }.vault.run { listChildren(family.rootId, family.workspaceId); download(landed.copy.id, out, workspaceId = family.workspaceId) }
        assertEquals("yes", out.readText())
    }

    /*
     * A family this vault hasn't checked yet, as after a start of the app. Fails if its folder is taken for the person's own
     * drive, whose keys and rules are others, or if what waits there is given up. And only the batch's own answer says that the
     * folder is gone: another request's "not found" would have the phone ask for a new one.
     */
    @Test
    fun aFamilyThatIsNotKnownYetTakesNothing() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val into = BackupPlace(family.workspaceId, family.rootId)
        val sent = phone.vault.sendBackup(phone.vault.beginBackup(into, emptyList(), listOf(photo("one"))) {}.single() as BackupBegun.Ready, before = {})
        val inner = server.extraRoutes
        server.extraRoutes = { method, path, query, body -> if (path.last() == "epochs") 404 to JSONObject().put("code", "not-found").put("message", "No.") else inner?.invoke(method, path, query, body) }
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.LATER)), phone.vault.beginBackup(into, emptyList(), listOf(photo("two"))) {})
        server.extraRoutes = inner
        val asked = posts("begin-batch") + posts("complete-batch")
        phone.vault.familyAreas.remove(family.workspaceId)
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.KEYS)), phone.vault.beginBackup(into, emptyList(), listOf(photo("three"))) {})
        assertEquals(listOf(stopped(BackupStop.KEYS, true)), phone.vault.finishBackup(listOf(sent), { emptyList() }))
        assertEquals("nothing was asked", asked, posts("begin-batch") + posts("complete-batch"))
        val again = family.phone().also { it.sync.sync(family.summary) }.vault
        assertTrue(again.finishBackup(again.keptBackups(), { emptyList() }).single() is BackupEnd.Landed)
    }

    /*
     * The same in a family's folder, where new keys come after every removal. Fails if a photo goes under an epoch the server
     * didn't give, if another member can't open it, or if the ledger keeps the key of the file that never came to be.
     */
    @Test
    fun aFamilyFolderWhoseKeysChangedTakesThemToo() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val into = server.folder(family.rootId, "Camera")
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        fun look(vault: Vault) = vault.run { listChildren(family.rootId, family.workspaceId); listChildren(into, family.workspaceId) }
        look(phone.vault)
        val begun = phone.vault.beginBackup(BackupPlace(family.workspaceId, into), emptyList(), listOf(photo("one"), photo("two"))) {}
        val sent = begun.map { phone.vault.sendBackup(it as BackupBegun.Ready, before = {}) }
        keysChange(into)
        look(phone.vault)
        val ends = phone.vault.finishBackup(sent, { emptyList() }).map { (it as BackupEnd.Landed).copy.id }
        assertEquals("an epoch of its own for each", 3, (ends + into).map { server.node(it).keyEpoch }.toSet().size)
        assertTrue(ends.all { server.node(it).keyEpoch > server.node(into).keyEpoch })
        fun held(id: String) = phone.vault.areaLedger.nodeKey(family.workspaceId, id) != null
        assertEquals(listOf(false, false, true, true), (sent.map { it.copy.id } + ends).map(::held))
        val other = family.phone().also { it.sync.sync(family.summary) }.vault
        look(other)
        assertEquals(listOf("one", "two"), ends.map { id -> File(app.cacheDir, "family-${System.nanoTime()}/it").also { other.download(id, it, workspaceId = family.workspaceId) }.readText() })
    }

    /*
     * Photos wait for new keys in four of a family's folders. One of those can't be written to now, the server refuses a photo in
     * another for good, and the phone's list can't take a third. Fails if the last one's photo waits for any of them, or if the
     * ledger keeps the key of a file that will never be.
     */
    @Test
    fun aFamilyFolderThatIsShutHoldsUpNoOther() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val folders = listOf("Shut", "Refused", "Stuck", "Camera").map { server.folder(family.rootId, it) }
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        fun look() = phone.vault.run { (listOf(family.rootId) + folders).forEach { listChildren(it, family.workspaceId) } }
        look()
        val sent = folders.map { phone.vault.sendBackup(phone.vault.beginBackup(BackupPlace(family.workspaceId, it), emptyList(), listOf(photo("one"))) {}.single() as BackupBegun.Ready, before = {}) }
        folders.forEach(::keysChange)
        look()
        phone.vault.areaLedger.forgetNodeKey(family.workspaceId, folders[0])
        val asked = attached()
        server.refusesInBatch = { if (it == sent[1].uploadId && posts("attach-batch") > 0) "frozen" else null }
        var stuck = ""
        phone.vault.mirror.photoRows { db ->
            db.setCustomScalarFunction("names") { record -> stuck = JSONObject(record).getString("node"); record }
            db.execSQL("CREATE TRIGGER stuck BEFORE INSERT ON photos_waiting WHEN NEW.upload_id = '${sent[2].uploadId}' BEGIN SELECT names(NEW.record); SELECT RAISE(ABORT, 'stuck'); END")
        }
        val ends = phone.vault.finishBackup(sent, { emptyList() })
        phone.vault.mirror.photoRows { it.execSQL("DROP TRIGGER stuck") }
        assertTrue(stuck != "" && stuck != sent[2].copy.id)
        assertNull(phone.vault.areaLedger.nodeKey(family.workspaceId, stuck))
        assertEquals(listOf(true, false, true), ends.take(3).map { (it as BackupEnd.Stopped).refused.kept })
        assertEquals((ends[3] as BackupEnd.Landed).copy.id, asked[1])
        assertEquals("only what is there has a key", listOf(false, true), asked.map { phone.vault.areaLedger.nodeKey(family.workspaceId, it) != null })
        // Its folder opens again under its next keys.
        keysChange(folders[0])
        look()
        val then = phone.vault.finishBackup(phone.vault.keptBackups(), { emptyList() })
        assertTrue("$then", then.size == 2 && then.all { it is BackupEnd.Landed })
    }
}
