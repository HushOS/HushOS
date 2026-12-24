package com.hushos.app.data.vault

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.core.BackupPlace
import com.hushos.core.BackupRefused
import com.hushos.core.BackupStop
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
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
    private val kept = ArrayList<Pair<BackupSent, BackupStop>>()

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
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun photo(text: String, name: String = "IMG_1.HEIC") = File(app.cacheDir, "photo-${System.nanoTime()}").apply { writeText(text) }
        .let { BackupFile(Plain.OnDisk(it), name, "image/heic") }

    private fun begin(vararg photos: BackupFile, audience: List<String> = emptyList()) = vault.beginBackup(place, audience, photos.toList())
    private fun send(vararg photos: BackupFile, audience: List<String> = emptyList()) = begin(*photos, audience = audience).map { vault.sendBackup(it as BackupBegun.Ready) }
    private fun finish(photos: List<BackupSent>, audience: List<String> = emptyList()) = vault.finishBackup(photos, audience) { photo, why -> kept += photo to why }
    private fun stopped(why: BackupStop, kept: Boolean) = BackupEnd.Stopped(BackupRefused(why, kept))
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
     * that ask nobody who may open the folder, if one is given another's name or bytes, or if a request is too long to answer.
     */
    @Test
    fun aFolderOfPhotosGoesUpInBatches() {
        val ends = finish(send(*(1..51).map { photo("photo $it", "IMG_$it.HEIC") }.toTypedArray()))
        val ids = ends.map { (it as BackupEnd.Landed).copy.id }
        assertEquals((1..51).map { "IMG_$it.HEIC: photo $it" }, there().let { files -> ids.map { files[it] } })
        assertEquals(listOf(2, 2), listOf(posts("begin-batch"), posts("complete-batch")))
        assertEquals("one at a time", 0, server.requests.count { it.endsWith("/uploads") || it.endsWith("/complete") })
        assertEquals("left on record", emptyList<Reservations.Record>(), Reservations.all(app))
        assertTrue(kept.isEmpty())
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
        val more = begin(photo("three")).single() as BackupBegun.Ready
        val sent = listOf(begun[1] as BackupBegun.Ready, more).map { vault.sendBackup(it) }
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
        var onRecord = 0
        assertEquals(listOf(stopped(BackupStop.AUDIENCE, true)), vault.finishBackup(sent, emptyList()) { photo, why ->
            onRecord = Reservations.all(app).size
            kept += photo to why
        })
        assertEquals("shown before anybody agreed", emptyMap<String, String>(), there())
        assertEquals(listOf(sent.single() to BackupStop.AUDIENCE), kept)
        assertEquals("kept before it goes off the record, or a phone that dies between them has neither", 1, onRecord)
        restarted()
        assertEquals(setOf(sent.single().uploadId), server.uploadsHeld)
        val began = server.begins.size
        assertEquals(listOf(BackupEnd.Landed(sent.single().copy)), finish(sent, listOf("somebody")))
        assertEquals(listOf("IMG_1.HEIC: a long video"), there().values.toList())
        assertEquals(began, server.begins.size)
    }

    /* The phone couldn't put a waiting one on its list. Fails if it goes off the record all the same: nobody would know of it. */
    @Test
    fun oneThatCouldNotBeKeptStaysOnRecord() {
        val sent = send(photo("one"))
        server.audiences[camera] = listOf("somebody")
        assertThrows(java.io.IOException::class.java) { vault.finishBackup(sent, emptyList()) { _, _ -> throw java.io.IOException("the disk is full") } }
        assertEquals(1, Reservations.all(app).size)
        restarted()
        assertEquals(emptySet<String>(), server.uploadsHeld)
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
            kept.clear()
            val sent = send(photo("one $status"))
            val asked = posts("complete-batch")
            server.extraRoutes = { _, path, _, _ -> if (path.last() == "complete-batch") status to JSONObject().put("code", if (status == 429) "conflict" else "down").put("message", "No.") else null }
            assertEquals(listOf(stopped(BackupStop.LATER, true)), finish(sent))
            assertTrue("asked ${posts("complete-batch") - asked} times", posts("complete-batch") - asked <= 3)
            assertEquals(1, kept.size)
            server.extraRoutes = null
            assertEquals(listOf(BackupEnd.Landed(sent.single().copy)), finish(sent))
        }
    }

    /* Fails if an answer that names another file counts as this photo's: the phone would call it backed up. */
    @Test
    fun anAnswerForAnotherFileIsNone() {
        val other = finish(send(photo("one"))).single() as BackupEnd.Landed
        val sent = send(photo("two"))
        server.extraRoutes = { _, path, _, body ->
            if (path.last() != "complete-batch") null else 200 to JSONObject().put("results", org.json.JSONArray().put(JSONObject()
                .put("id", body.getJSONArray("uploads").getJSONObject(0).getString("id")).put("status", "completed").put("published", true).put("node", server.node(other.copy.id).json())))
        }
        assertEquals(listOf(stopped(BackupStop.LATER, true)), finish(sent))
        // Each answer is good, and in the other's place.
        server.extraRoutes = null
        val two = sent + send(photo("three"))
        server.extraRoutes = { _, path, _, _ ->
            if (path.last() != "complete-batch") null else 200 to JSONObject().put("results", org.json.JSONArray(two.reversed().map {
                JSONObject().put("id", it.uploadId).put("status", "refused").put("code", "frozen")
            }))
        }
        assertEquals(List(2) { stopped(BackupStop.LATER, true) }, finish(two))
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

    /* The upload the server names is over already. Fails if bytes are sent for it. */
    @Test
    fun anUploadThatIsOverTakesNoBytes() {
        server.extraRoutes = { _, path, _, body ->
            if (path.last() != "begin-batch") null else 200 to JSONObject().put("results", org.json.JSONArray().put(JSONObject()
                .put("id", body.getJSONArray("files").getJSONObject(0).getString("versionId")).put("status", "begun")
                .put("upload", JSONObject().put("id", "over").put("status", "aborted")).put("parts", org.json.JSONArray())))
        }
        assertEquals(listOf(BackupBegun.Stopped(BackupStop.AGAIN)), begin(photo("one")))
    }

    /* The photo is edited as it goes up. Fails if what the record says isn't what is sent, or if room is held for it. */
    @Test
    fun aPhotoThatChangesOnTheWayIsLetGoOf() {
        val photo = photo("as it was")
        val begun = begin(photo).single() as BackupBegun.Ready
        (photo.plain as Plain.OnDisk).file.writeText("as it is!")
        assertThrows(SourceChanged::class.java) { vault.sendBackup(begun) }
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
        val begun = phone.vault.beginBackup(BackupPlace(family.workspaceId, family.rootId), emptyList(), listOf(photo("no"), photo("yes")))
        assertEquals(BackupBegun.Stopped(BackupStop.FULL), begun[0])
        val sent = phone.vault.sendBackup(begun[1] as BackupBegun.Ready)
        val landed = phone.vault.finishBackup(listOf(sent), emptyList()) { _, _ -> }.single() as BackupEnd.Landed
        assertNotNull(phone.vault.areaLedger.nodeKey(family.workspaceId, landed.copy.id))
        val dropped = phone.vault.beginBackup(BackupPlace(family.workspaceId, family.rootId), emptyList(), listOf(photo("dropped"))).single() as BackupBegun.Ready
        phone.vault.dropBackup(dropped)
        assertEquals(3, asked.size)
        assertNull("the refused one's key", phone.vault.areaLedger.nodeKey(family.workspaceId, asked[0]))
        assertNull("the dropped one's key", phone.vault.areaLedger.nodeKey(family.workspaceId, dropped.copy.id))
        val out = File(app.cacheDir, "family-${System.nanoTime()}/it")
        family.phone().also { it.sync.sync(family.summary) }.vault.run { listChildren(family.rootId, family.workspaceId); download(landed.copy.id, out, workspaceId = family.workspaceId) }
        assertEquals("yes", out.readText())
    }
}
