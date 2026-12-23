package com.hushos.app.data.photos

import android.content.Context
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.sync
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoSent
import com.hushos.core.PhotoStep
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.photoAttribute
import com.hushos.core.photoSeal
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.security.MessageDigest
import java.util.UUID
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
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * What the core can't see to by itself of "never twice, and never left out" (docs/photos-design.md 3.5): that each of its
 * answers is taken and each of its questions truly asked. Going wrong fills somebody's space with copies, or leaves a photo
 * without a backup while the phone says it has one. The core's own rules are held in `tests/backup_photo.rs`; the iPhone's twin
 * of this is PhotoFinderTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PhotoFinderTest {
    private val server = FakeDrive()
    private lateinit var context: Context
    private lateinit var vault: Vault
    private val camera = server.folder(server.root, "Camera")
    private val place = PhotoTarget(server.workspace, camera, open = false)
    private val phone = Phone()
    private val one = PhotoRef("1")
    private var clock = 1_800_000_000_000L

    // The server's word: what each file is said to be, where it isn't simply there and nobody else's to open.
    private val said = HashMap<String, Pair<String, Boolean>>()
    private val linked = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    @Volatile private var refuses: Int? = null
    @Volatile private var sharingDown = false
    private val asked = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
    /* Whose shares or links were asked for. */
    private val sharing = java.util.concurrent.CopyOnWriteArrayList<String>()

    /* A library that can do what the real ones do. */
    private class Phone : PhotoLibrary {
        val bytes = HashMap<String, ByteArray>()
        val marks = HashMap<String, String?>()
        override var era = "library-1"
        override var exact = true
        /* What was taken is what begins with an "a", as in "a|home": anything else is an edit. */
        var knows = true
        var shows = true
        var reads = 0
        val broken = HashSet<String>()
        var whileReading: () -> Unit = {}

        fun take(id: String, text: String, mark: String?) { bytes[id] = text.toByteArray(); marks[id] = mark }
        override fun whole() = shows
        override fun mark(photo: PhotoRef) = marks[photo.id]
        override fun untouched(photo: PhotoRef) = knows && bytes[photo.id]?.firstOrNull() == 'a'.code.toByte()
        override fun open(photo: PhotoRef): InputStream {
            if (photo.id in broken) throw java.io.IOException("the phone can't read it now")
            val whole = bytes[photo.id] ?: throw NoSuchPhoto()
            reads++
            whileReading()
            // The place is the part after the bar; a phone that hides it hands over the rest.
            return ByteArrayInputStream(if (shows) whole else String(whole).substringBefore('|').toByteArray())
        }
    }

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences("photo-finder-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        freshMirror()
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        Resumable.pause = {}
        server.extraRoutes = handler@{ method, path, _, body ->
            when {
                path.takeLast(2) == listOf("copies", "check") -> {
                    asked += body
                    // As the server does (packages/drive, checkCopies): one file named twice, or more than 200, and nothing is answered.
                    val named = items(body).map { it.first.lowercase() }
                    if (named.isEmpty() || named.size > 200 || named.toSet().size != named.size) return@handler 400 to JSONObject().put("code", "invalid").put("message", "An item is named twice.")
                    refuses?.let { it to JSONObject().put("code", if (it == 404) "not-found" else "down").put("message", "No.") } ?: (200 to JSONObject().put("results", JSONArray(items(body).map { (id, version) ->
                        val held = runCatching { server.node(id) }.getOrNull()
                        val (state, placed) = said[id] ?: when {
                            held == null -> "gone" to false
                            held.trashedAt != null -> "trashed" to true
                            else -> (if (held.version?.id == version) "there" else "replaced") to true
                        }
                        JSONObject().put("id", id).put("state", state).put("placed", placed)
                    })))
                }
                method == "GET" && path.size == 4 && path[1] == "nodes" && path[3] in listOf("shares", "links") -> when {
                    !sharing.add(path[2]) || sharingDown -> 503 to JSONObject().put("message", "Down.")
                    path[3] == "links" && path[2] in linked -> 200 to JSONObject().put("links", JSONArray().put(link(path[2])))
                    else -> 200 to JSONObject().put(path[3], JSONArray())
                }
                else -> null
            }
        }
        vault = launched()
    }

    /* The app as its next launch finds this phone: what is on disk. */
    private fun launched() = Vault(context, DriveApi(Shared.session(context)!!)).also { it.listChildren(server.root); it.buildCatalogue() }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun items(body: JSONObject) = body.getJSONArray("items").let { all -> (0 until all.length()).map { all.getJSONObject(it) } }.map { it.getString("id") to it.getString("versionId") }
    private fun link(node: String) = JSONObject().put("id", UUID.randomUUID().toString()).put("nodeId", node).put("createdAt", "2026-12-01T00:00:00Z")
        .put("expiresAt", JSONObject.NULL).put("hasPassword", false).put("keyEpoch", 1).put("secretEnvelope", "").put("tokenEnvelope", "").put("suspendedAt", JSONObject.NULL)

    private fun finder(at: PhotoTarget = place) = PhotoFinder(vault, phone, at) { clock }
    private fun look(photo: PhotoRef = one, at: PhotoTarget = place, all: Boolean = false): PhotoFound { vault.sync(); return finder(at).find(listOf(photo), all).single() }
    private fun goes(step: PhotoStep, found: PhotoFound): PhotoFound.Goes = (found as PhotoFound.Goes).also { assertEquals(step, it.step) }

    /* Sent the way any file is, by the app's own upload; the list isn't told. */
    private fun send(goes: PhotoFound.Goes, name: String = "IMG_1.HEIC"): Copy {
        val file = File(context.cacheDir, UUID.randomUUID().toString()).apply { writeBytes(phone.open(goes.photo).use { it.readBytes() }) }
        val over = goes.over?.let { vault.item(it.id) }
        val up = vault.upload(file, name, "image/heic", camera, over)
        return Copy(up.id, up.node.currentVersion!!.id)
    }
    private fun back(step: PhotoStep, photo: PhotoRef = one, at: PhotoTarget = place): Copy {
        val goes = goes(step, look(photo, at))
        return send(goes).also { finder(at).landed(goes, it, asRead = true) }
    }
    private fun files() = server.children(camera).size
    private fun list() = PhotoList(context, vault.mirror, server.userId)
    private fun row(photo: PhotoRef = one): ListedPhoto? = list().of(place, photo)
    private fun month(at: PhotoTarget = place): Int { clock += 31L * 24 * 60 * 60_000; vault.sync(); return finder(at).recheck() }
    /* What the app keeps on the disk outside its databases. */
    private fun kept() = listOf(context.cacheDir, context.filesDir, context.noBackupFilesDir).flatMap { it.walkTopDown().filter(File::isFile).map(File::getPath) }.toSet()

    /*
     * The photo is in HushOS and the phone stops before its list is written: the next start finds it there by its fingerprint.
     * Fails if it goes up a second time.
     */
    @Test
    fun aPhotoWhoseListWasNeverWrittenIsNotSentTwice() {
        phone.take("1", "a|home", "7")
        send(goes(PhotoStep.SEND, look()))
        assertNull(row())
        vault = launched()
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(1, files())
        // And its list has it now: nothing is read or asked the next time.
        val (reads, questions) = phone.reads to asked.size
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(reads to questions, phone.reads to asked.size)
    }

    /* A photo saved twice on the phone is one file in HushOS, also when both are looked at at once. */
    @Test
    fun aPhotoTheLibraryHasTwiceGoesOnce() {
        val two = PhotoRef("2")
        for (photo in listOf(one, two)) phone.take(photo.id, "a|home", "7")
        val both = finder().find(listOf(one, two))
        assertEquals(PhotoFound.Waits(two), both[1])
        val goes = goes(PhotoStep.SEND, both[0])
        finder().landed(goes, send(goes), asRead = true)
        assertEquals(PhotoFound.Settled(two), look(two))
        assertEquals(1, files())
    }

    /* A favourite moves the mark and not the picture; an edit goes beside the original, and the next one over the edited file alone. */
    @Test
    fun anEditNeverGoesOverTheOriginal() {
        phone.take("1", "a|home", "7")
        val original = back(PhotoStep.SEND)
        phone.marks["1"] = "8"
        assertEquals(PhotoFound.Settled(one), look())
        val reads = phone.reads
        look()
        assertEquals("read once for each move of the mark", reads, phone.reads)
        phone.take("1", "b|home", "9")
        val first = goes(PhotoStep.EDITED, look())
        assertNull("not over the original", first.over)
        val edited = send(first, "IMG_1 (edited).HEIC").also { finder().landed(first, it, asRead = true) }
        phone.take("1", "c|home", "10")
        assertEquals(edited, goes(PhotoStep.EDITED, look()).over)
        // Not one with a link of its own, whose people see no change; and nothing is known without an answer.
        linked += edited.id
        assertNull(goes(PhotoStep.EDITED, look()).over)
        sharingDown = true
        assertEquals(PhotoFound.Waits(one), look())
        // Undone: HushOS has these bytes, as the original. Another edit must not take it for the edited file.
        sharingDown = false
        phone.take("1", "a|home", "11")
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(original.id, row()!!.copy.id)
        phone.take("1", "d|home", "12")
        assertNull(goes(PhotoStep.EDITED, look()).over)
        // Nor where the phone can't say that the first it sent was the photo as it was taken: it may have been undone since.
        phone.knows = false
        val two = PhotoRef("2")
        phone.take("2", "e|home", "7")
        back(PhotoStep.SEND, two)
        phone.take("2", "a2|home", "8")
        back(PhotoStep.EDITED, two)
        phone.take("2", "f|home", "9")
        assertNull(goes(PhotoStep.EDITED, look(two)).over)
    }

    /* Uploaded by hand before backup was on. Only a copy the server vouches for, where a copy counts, stands for the photo. */
    @Test
    fun onlyACopyThatIsThereStandsForAPhoto() {
        phone.take("1", "a|home", "7")
        val hand = send(goes(PhotoStep.SEND, look()))
        for ((state, placed) in listOf("missing" to true, "there" to false, "gone" to false, "replaced" to true, "a later server's" to true)) {
            said[hand.id] = state to placed
            goes(PhotoStep.SEND, look())
        }
        said.clear()
        for (status in listOf(503, 429, 404)) {
            refuses = status
            assertEquals("no answer ($status)", PhotoFound.Waits(one), look())
        }
        refuses = null
        assertNull(row())
        // Thrown away in HushOS: it doesn't come back.
        server.trash(hand.id)
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals("asked where nobody else can open it", false, asked.last().has("within"))
        look(at = PhotoTarget(server.workspace, server.root, open = true))
        assertEquals("asked of the folder others can open", server.root, asked.last().getString("within"))
    }

    /* Whoever may write to a file can put any fingerprint in its record. Fails if a planted one leaves the photo without a backup. */
    @Test
    fun aFingerprintSomebodyElseWroteLeavesNothingOut() {
        phone.take("1", "a|home", "7")
        val goes = goes(PhotoStep.SEND, look())
        val planted = send(goes)
        // Other bytes of another length, whose record claims to be the photo.
        server.newVersion(planted.id, "something else entirely".toByteArray())
        vault.sync()
        val content = vault.openVersion(vault.item(planted.id)!!).content
        val says = com.hushos.core.photoUnread("IMG_1.HEIC", "image/heic").copy(fingerprint = goes.fingerprint)
        val value = photoSeal(says, content.key, com.hushos.core.PhotoContext(server.workspace, content.objectId), null)
        server.renameAs(planted.id, "IMG_1.HEIC", mapOf(photoAttribute() to value))
        goes(PhotoStep.SEND, look())
    }

    /* An older app's upload says nothing of its bytes: one of the same exact size is read from HushOS, once, and compared. */
    @Test
    fun aFileThatSaysNothingIsReadOnceAndCompared() {
        val old = server.file(camera, "IMG_1.HEIC", "a|home".toByteArray())
        server.file(camera, "IMG_2.HEIC", "z|home".toByteArray())
        phone.take("1", "a|home", "7")
        phone.take("2", "b|home", "7")
        // As long as both, and neither.
        goes(PhotoStep.SEND, look(PhotoRef("2")))
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(old, row()!!.copy.id)
        assertFalse("found there, not sent by this backup", row()!!.sent.ours)
        fun fetched() = server.requests.count { "/store/objects/" in it }
        val (before, disk) = fetched() to kept()
        goes(PhotoStep.SEND, look(PhotoRef("2")))
        assertEquals("each of the two read once", 2, fetched().also { assertEquals(before, it) })
        // One HushOS can't hand over now may be this very photo: it waits. One that isn't in its store any more is no copy.
        val big = "q".repeat(9_000_000)
        server.file(camera, "IMG_3.HEIC", big.toByteArray())
        phone.take("3", big, "7")
        var pieces = 0
        server.storeStatus = { _, _ -> if (pieces++ == 0) null else 500 }
        assertEquals(PhotoFound.Waits(PhotoRef("3")), look(PhotoRef("3")))
        assertTrue("stopped between two pieces", pieces > 1)
        server.storeStatus = { _, _ -> 404 }
        goes(PhotoStep.SEND, look(PhotoRef("3")))
        // Signed out between two pieces: the rest is nobody's here.
        val leaving = launched()
        server.storeStatus = { _, _ -> leaving.close(); null }
        val file = leaving.item(old)!!
        assertThrows(SessionEnded::class.java) { leaving.readThrough(file, file.node.currentVersion!!.id) { throw AssertionError("handed over after the sign-out") } }
        assertEquals("nothing of a file that was looked at stays on the phone", disk, kept())
    }

    /*
     * Files the phone has twice over, or HushOS has: each is asked about once, however many photos wait for the answer, and
     * in as many questions as it takes. Fails if the server refuses, or if one of the copies is never asked about.
     */
    @Test
    fun everyCopyIsAskedAboutOnce() {
        val two = PhotoRef("2")
        for (photo in listOf(one, two)) phone.take(photo.id, "a|home", "7")
        send(goes(PhotoStep.SEND, look()))
        vault.sync()
        assertEquals(listOf(PhotoFound.Settled(one), PhotoFound.Settled(two)), finder().find(listOf(one, two)))
        assertEquals("the month's question too", 2, month())
        val many = List(201) { server.file(camera, "$it.HEIC", "z|home".toByteArray()) }
        vault.sync()
        val print = list().keyed(base64urlEncode(MessageDigest.getInstance("SHA-256").digest("z|home".toByteArray())))
        for (id in many) list().keepRead(vault.item(id)!!.node.currentVersion!!.id, print)
        for (id in many) said[id] = "gone" to false
        asked.clear()
        phone.take("3", "z|home", "7")
        goes(PhotoStep.SEND, look(PhotoRef("3")))
        assertEquals(many.toSet(), asked.flatMap { items(it) }.map { it.first }.toSet())
        said[items(asked.last()).last().first] = "there" to true
        assertEquals(PhotoFound.Settled(PhotoRef("3")), look(PhotoRef("3")))
        val sent = PhotoSent("7", "x", blanked = false, hidden = false, ours = true, original = true, edited = false, lost = null, owed = emptyList())
        clock += 31L * 24 * 60 * 60_000
        repeat(201) { list().put(place, PhotoRef("m$it"), ListedPhoto(sent, Copy(UUID.randomUUID().toString(), UUID.randomUUID().toString()), clock, false), phone.era) }
        clock += 31L * 24 * 60 * 60_000
        assertEquals("the month's question", 204, finder().recheck(most = 300))
    }

    /* The phone hid the place, then shows it: the original goes over the very version that was sent, unless somebody was given that file. */
    @Test
    fun anOriginalWaitsForTheServersWordOnWhoHasTheFile() {
        phone.shows = false
        phone.take("1", "a|home", "7")
        val blanked = back(PhotoStep.SEND)
        phone.shows = true
        sharingDown = true
        assertEquals(PhotoFound.Waits(one), look())
        sharingDown = false
        assertEquals(blanked, goes(PhotoStep.ORIGINAL, look()).over)
        // A link made a moment ago, which this phone's tree hasn't heard of.
        linked += blanked.id
        assertNull(goes(PhotoStep.EDITED, look()).over)
        // A mark that an edit can keep doesn't say that this is the picture that was sent.
        linked.clear()
        phone.exact = false
        assertNull(goes(PhotoStep.EDITED, look()).over)
    }

    /*
     * Somebody was given the copy without its place, so the original goes beside it. It is found there if the phone stops
     * before its list has it, and stays when the photo is edited. Fails if the only whole original is replaced.
     */
    @Test
    fun anOriginalBesideItsBlankedCopyStaysForGood() {
        phone.shows = false
        phone.take("1", "a|home", "7")
        linked += back(PhotoStep.SEND).id
        phone.shows = true
        val beside = goes(PhotoStep.EDITED, look())
        val original = send(beside)
        val row = row()
        assertEquals("found, not sent once more", PhotoFound.Settled(one), look())
        assertEquals(original, row()!!.copy)
        assertEquals(2, files())
        // The same, had its landing been written.
        list().put(place, one, row!!, phone.era)
        finder().landed(beside, original, asRead = true)
        phone.take("1", "b|home", "8")
        assertNull(goes(PhotoStep.EDITED, look()).over)
    }

    /*
     * The edited file of one photo is the backup of another, which has the same bytes: the next edit doesn't take it away. Fails
     * if the other photo is called backed up while its only copy is an earlier version that goes.
     */
    @Test
    fun aFileAnotherPhotoStandsAtIsNotReplaced() {
        val (two, three) = PhotoRef("2") to PhotoRef("3")
        phone.take("1", "a|home", "7")
        back(PhotoStep.SEND)
        phone.take("1", "b|home", "8")
        val edited = back(PhotoStep.EDITED)
        phone.take("1", "c|home", "9")
        phone.take("2", "b|home", "7")
        // Both looked at at once, the edit first.
        vault.sync()
        val (edit, found) = finder().find(listOf(one, two))
        assertEquals(PhotoFound.Settled(two), found)
        assertNull(goes(PhotoStep.EDITED, edit).over)
        assertNull(goes(PhotoStep.EDITED, look()).over)
        // Found there while the edit was on its way over it: that one has to go up again, and isn't called backed up until then.
        phone.bytes.remove("2")
        context.openOrCreateDatabase("mirror.db", Context.MODE_PRIVATE, null).use { it.delete("photos_sent", "photo = '2'", null) }
        val over = goes(PhotoStep.EDITED, look())
        assertEquals(edited, over.over)
        phone.take("3", "b|home", "7")
        assertEquals(PhotoFound.Settled(three), look(three))
        finder().landed(over, send(over), asRead = true)
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        val again = goes(PhotoStep.SEND, look(three))
        finder().landed(again, send(again, "IMG_3.HEIC"), asRead = true)
        assertEquals(emptyMap<PhotoLoss, Int>(), finder().lost())
    }

    /*
     * Edits that wait for one another: 3 is found where 1 was going over, and 4 where 2 was. Each photo is decided and each
     * question asked once, or a phone would go on asking for as long as it is awake.
     */
    @Test
    fun aLookEndsHoweverThePhotosStandToEachOther() {
        val photos = (1..4).map { PhotoRef("$it") }
        phone.take("1", "a|home", "7")
        phone.take("2", "a2|home", "7")
        for (photo in photos.take(2)) back(PhotoStep.SEND, photo)
        phone.take("1", "b|home", "8")
        phone.take("2", "c|home", "8")
        for (photo in photos.take(2)) back(PhotoStep.EDITED, photo)
        phone.take("1", "d|home", "9")
        phone.take("2", "e|home", "9")
        phone.take("3", "b|home", "7")
        phone.take("4", "c|home", "7")
        vault.sync()
        phone.reads = 0
        asked.clear()
        sharing.clear()
        val found = finder().find(photos)
        assertEquals(photos.drop(2).map { PhotoFound.Settled(it) }, found.drop(2))
        for (photo in found.take(2)) assertNull(goes(PhotoStep.EDITED, photo).over)
        assertEquals(4 to 1, phone.reads to asked.size)
        // The shares and the links of the two files, once.
        assertEquals(4, sharing.size)
    }

    /* Another device put its own version over the edited file: the next edit doesn't name the one that was, and isn't refused for ever. */
    @Test
    fun onlyTheVersionThatWasSentIsReplaced() {
        phone.take("1", "a|home", "7")
        back(PhotoStep.SEND)
        phone.take("1", "b|home", "8")
        val edited = back(PhotoStep.EDITED)
        phone.take("1", "c|home", "9")
        assertEquals(edited, goes(PhotoStep.EDITED, look()).over)
        server.newVersion(edited.id, "somebody's own".toByteArray())
        assertNull("the server knows, the tree not yet", goes(PhotoStep.EDITED, finder().find(listOf(one)).single()).over)
        said[edited.id] = "there" to true
        assertNull("the tree knows", goes(PhotoStep.EDITED, look()).over)
    }

    /* Half of the old bytes and half of the new ones: nothing is decided, and it is read again though the mark is what it was. */
    @Test
    fun aPhotoThatChangesWhileItIsReadIsReadAgain() {
        phone.take("1", "a|home", "7")
        back(PhotoStep.SEND)
        phone.marks["1"] = "8"
        phone.whileReading = { phone.marks["1"] = "9" }
        assertEquals(PhotoFound.Waits(one), look())
        phone.whileReading = {}
        phone.take("1", "b|home", "7")
        goes(PhotoStep.EDITED, look())
        // Also where nobody could say what is in HushOS meanwhile.
        phone.take("2", "a2|home", "7")
        val two = PhotoRef("2")
        back(PhotoStep.SEND, two)
        phone.marks["2"] = "8"
        phone.whileReading = { phone.marks["2"] = "9" }
        val before = vault
        vault = Vault(context, DriveApi(Shared.session(context)!!)).also { it.listChildren(server.root) }
        assertEquals(PhotoFound.Waits(two), finder().find(listOf(two)).single())
        vault = before
        phone.whileReading = {}
        phone.take("2", "b2|home", "7")
        goes(PhotoStep.EDITED, look(two))
        // Changed on its way up: nobody knows what went, so the mark alone doesn't make it backed up.
        val goes = goes(PhotoStep.EDITED, look())
        finder().landed(goes, send(goes), asRead = false)
        val reads = phone.reads
        look()
        assertEquals(reads + 1, phone.reads)
    }

    /* The library starts over and its marks begin again: an edit has the mark the photo was sent with. Fails if it is passed over. */
    @Test
    fun noMarkOutlivesTheLibraryItCameFrom() {
        phone.take("1", "a|home", "7")
        back(PhotoStep.SEND)
        phone.era = "library-2"
        phone.take("1", "b|home", "7")
        goes(PhotoStep.EDITED, look())
        // Nothing changed otherwise: read, and nothing goes up.
        phone.take("1", "a|home", "7")
        assertEquals(PhotoFound.Settled(one), look())
        // The same finder, asked again after its library began again.
        val kept = finder()
        assertEquals(PhotoFound.Settled(one), kept.find(listOf(one)).single())
        phone.era = "library-3"
        phone.take("1", "b|home", "7")
        val goes = goes(PhotoStep.EDITED, kept.find(listOf(one)).single())
        // It began again while that one was on its way up: its mark is an old one too.
        phone.era = "library-4"
        assertEquals(PhotoFound.Gone(PhotoRef("9")), look(PhotoRef("9")))
        finder().landed(goes, send(goes), asRead = true)
        phone.take("1", "c|home", "7")
        goes(PhotoStep.EDITED, look())
        // Or in the middle of a look.
        phone.whileReading = { phone.era = "library-5" }
        assertEquals(PhotoFound.Waits(one), look())
    }

    /* One photo the phone can't read now stops none of the others, and isn't taken for a different one. */
    @Test
    fun aPhotoThatCantBeReadWaitsByItself() {
        phone.take("1", "a|home", "7")
        phone.take("2", "b|home", "7")
        phone.broken += "1"
        val (first, second) = finder().find(listOf(one, PhotoRef("2")))
        assertEquals(PhotoFound.Waits(one), first)
        goes(PhotoStep.SEND, second)
    }

    /* A mark that an edit can keep: found when everything is read again. */
    @Test
    fun aMonthsReadingFindsAnEditThatKeptItsMark() {
        phone.exact = false
        phone.take("1", "a|home", "size and date")
        back(PhotoStep.SEND)
        phone.take("1", "b|home", "size and date")
        assertEquals(PhotoFound.Settled(one), look())
        goes(PhotoStep.EDITED, look(all = true))
    }

    /* Without the whole tree nobody knows what is there: nothing is sent twice, and nothing called backed up. */
    @Test
    fun nothingIsDecidedWithoutTheTree() {
        phone.take("1", "a|home", "7")
        send(goes(PhotoStep.SEND, look()))
        vault = Vault(context, DriveApi(Shared.session(context)!!)).also { it.listChildren(server.root) }
        assertEquals(PhotoFound.Waits(one), finder().find(listOf(one)).single())
    }

    /*
     * The month's question. A lost file goes up again while the phone has the photo; what others threw away is shown, not
     * argued with; without an answer nothing changes.
     */
    @Test
    fun aLossIsRepairedOrShown() {
        phone.take("1", "a|home", "7")
        val copy = back(PhotoStep.SEND)
        clock += 29L * 24 * 60 * 60_000
        assertEquals("not asked twice in a month", 0, finder().recheck())
        refuses = 503
        said[copy.id] = "missing" to true
        assertEquals(0, month())
        assertEquals(PhotoFound.Settled(one), look())
        refuses = null
        assertEquals(1, month())
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        goes(PhotoStep.SEND, look()).let { goes -> finder().landed(goes, copy, asRead = true) }
        assertEquals(emptyMap<PhotoLoss, Int>(), finder().lost())
        // The phone has it no longer: it may exist nowhere, and that is said.
        phone.bytes.clear()
        month()
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        said[copy.id] = "trashed" to true
        month()
        assertEquals("where nobody else can change anything it was the person", emptyMap<PhotoLoss, Int>(), finder().lost())
        // Others could open it when it was last there.
        said[copy.id] = "there" to false
        month()
        said[copy.id] = "gone" to false
        month()
        assertEquals(mapOf(PhotoLoss.LOST_THERE to 1), finder().lost())
        said.clear()
        month()
        assertEquals("back again", emptyMap<PhotoLoss, Int>(), finder().lost())
    }

    /* A lost original, and the photo was edited before it could go up again. Fails if the edit makes the phone forget the loss. */
    @Test
    fun aLossIsSaidUntilTheSameBytesAreBack() {
        phone.take("1", "a|home", "7")
        val original = back(PhotoStep.SEND)
        phone.take("1", "b|home", "8")
        // Found lost while the edit is on its way.
        val edit = goes(PhotoStep.EDITED, look())
        said[original.id] = "missing" to true
        assertEquals(1, month())
        finder().landed(edit, send(edit), asRead = true)
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        phone.take("1", "c|home", "9")
        back(PhotoStep.EDITED)
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        phone.take("1", "a|home", "10")
        val undone = goes(PhotoStep.EDITED, look())
        assertNull(undone.over)
        finder().landed(undone, send(undone), asRead = true)
        assertEquals(emptyMap<PhotoLoss, Int>(), finder().lost())
    }

    /* The server says the file has a new version. Whose it is can't be told from the one the phone still knows, which is its own. */
    @Test
    fun aReplacementIsJudgedByItsOwnAuthor() {
        phone.take("1", "a|home", "7")
        val copy = back(PhotoStep.SEND)
        said[copy.id] = "replaced" to true
        assertEquals("no answer yet, and asked again", 0, month())
        said.clear()
        server.newVersion(copy.id, "her own edit".toByteArray())
        clock += 31L * 24 * 60 * 60_000
        assertEquals("the tree is brought up to date first", 1, finder().recheck())
        assertEquals(emptyMap<PhotoLoss, Int>(), finder().lost())
    }

    /* Its list's key is made for the account that is signed in, and goes with it. Fails if one is made after a sign-out, or passed on. */
    @Test
    fun theListsKeyIsTheAccountsAlone() {
        val held = context.getSharedPreferences("photo-finder-test", Context.MODE_PRIVATE)
        val other = UUID.randomUUID().toString()
        assertNull(Shared.photoListKey(context, other))
        val key = Shared.photoListKey(context, server.userId)!!
        assertTrue(key.contentEquals(Shared.photoListKey(context, server.userId)))
        WorkManagerTestInitHelper.initializeTestWorkManager(context)
        AccountStore.of(context).claim(other)
        assertFalse("another account signs in", held.contains("photo-list"))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, other, "her@example.org"))
        assertNull(Shared.photoListKey(context, server.userId))
        assertFalse(key.contentEquals(Shared.photoListKey(context, other)))
        Shared.clearAccount(context)
        assertNull(Shared.photoListKey(context, other))
        assertFalse(held.contains("photo-list"))
    }

    /*
     * The database holds no fingerprint anybody could test a file against, and nothing at all once the account left. A list whose
     * key is gone compares equal to nothing: read again, never taken for a library full of edits.
     */
    @Test
    fun theListSaysNothingWithoutItsKeyAndGoesWithTheAccount() {
        phone.take("1", "a|home", "7")
        val goes = goes(PhotoStep.SEND, look())
        finder().landed(goes, send(goes), asRead = true)
        fun disk() = context.getDatabasePath("mirror.db").parentFile!!.listFiles()!!.filter { it.name.startsWith("mirror.db") }.joinToString("") { String(it.readBytes(), Charsets.ISO_8859_1) }
        assertTrue("the list is there", row() != null)
        assertFalse(goes.fingerprint in disk())
        // Read from HushOS, for its record doesn't say what it is: that is kept under the same key.
        val two = PhotoRef("2")
        server.file(camera, "IMG_2.HEIC", "bb|home".toByteArray())
        phone.take("2", "bb|home", "7")
        assertEquals(PhotoFound.Settled(two), look(two))
        context.getSharedPreferences("photo-finder-test", Context.MODE_PRIVATE).edit().remove("photo-list").commit()
        assertEquals(PhotoFound.Settled(one), look())
        phone.marks["2"] = "8"
        assertEquals(PhotoFound.Settled(two), look(two))
        assertEquals(2, files())
        Mirror.shared(context).clear()
        assertNull(row())
    }

    private fun Vault.item(id: String): Opened? = nodes.row(workspaceId, id)
}
