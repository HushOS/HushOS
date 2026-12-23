package com.hushos.app.data.photos

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.sync
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.core.PhotoStep
import com.hushos.core.deviceRemember
import com.hushos.core.photoAttribute
import com.hushos.core.photoSeal
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

    /* A library that can do what the real ones do. */
    private class Phone : PhotoLibrary {
        val bytes = HashMap<String, ByteArray>()
        val marks = HashMap<String, String?>()
        override var era = "library-1"
        override var exact = true
        var shows = true
        var reads = 0
        var whileReading: () -> Unit = {}

        fun take(id: String, text: String, mark: String?) { bytes[id] = text.toByteArray(); marks[id] = mark }
        override fun whole() = shows
        override fun mark(photo: PhotoRef) = marks[photo.id]
        override fun holds(photo: PhotoRef) = photo.id in bytes
        override fun open(photo: PhotoRef): InputStream {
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
        server.extraRoutes = { method, path, _, body ->
            when {
                path.takeLast(2) == listOf("copies", "check") -> {
                    asked += body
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
                    sharingDown -> 503 to JSONObject().put("message", "Down.")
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
    private fun row(): ListedPhoto? = PhotoList(context, vault.mirror).of(place, one)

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
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(old, row()!!.copy.id)
        assertFalse("found there, not sent by this backup", row()!!.sent.ours)
        fun fetched() = server.requests.count { "/store/objects/" in it }
        val before = fetched()
        goes(PhotoStep.SEND, look(PhotoRef("2")))
        goes(PhotoStep.SEND, look(PhotoRef("2")))
        assertEquals("each of the two read once", 2, fetched().also { assertEquals(before, it) })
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
        fun month(at: PhotoTarget = place): Int { clock += 31L * 24 * 60 * 60_000; vault.sync(); return finder(at).recheck() }
        clock += 29L * 24 * 60 * 60_000
        assertEquals("not asked twice in a month", 0, finder().recheck())
        refuses = 503
        said[copy.id] = "missing" to true
        assertEquals(0, month())
        assertEquals(PhotoFound.Settled(one), look())
        refuses = null
        assertEquals(1, month())
        goes(PhotoStep.SEND, look()).let { goes -> finder().landed(goes, copy, asRead = true) }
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
