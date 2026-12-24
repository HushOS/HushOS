package com.hushos.app.data.photos

import android.content.Context
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.ApiError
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
    @Volatile private var refuses: Int? = null
    /* What the server answers instead of the address of a version's bytes. */
    @Volatile private var noAddress: Pair<Int, JSONObject>? = null
    @Volatile private var whileAsked: () -> Unit = {}
    /* Whether the network and the battery let the phone read files from HushOS. */
    @Volatile private var may: () -> Boolean = { true }
    /* Whether a file is read once more, after that many readings that broke off. */
    private var again: (Int) -> Boolean = { it < 3 }
    private val asked = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()

    /* A library that can do what the real ones do. */
    private class Phone : PhotoLibrary {
        val bytes = HashMap<String, ByteArray>()
        val marks = HashMap<String, String?>()
        override var era = "library-1"
        override var source = "the phone"
        override var exact = true
        var shows = true
        var reads = 0
        val broken = HashSet<String>()
        var whileReading: () -> Unit = {}

        fun take(id: String, text: String, mark: String?) { bytes[id] = text.toByteArray(); marks[id] = mark }
        override fun whole() = shows
        override fun mark(photo: PhotoRef) = marks[photo.id]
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
                    whileAsked()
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
                noAddress != null && path.lastOrNull() == "url" -> noAddress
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

    private fun finder(at: PhotoTarget = place) = PhotoFinder(vault, phone, at, { may() }, { again(it) }) { clock }
    private fun look(photo: PhotoRef = one, at: PhotoTarget = place, all: Boolean = false): PhotoFound { vault.sync(); return finder(at).find(listOf(photo), all).single() }
    private fun goes(step: PhotoStep, found: PhotoFound): PhotoFound.Goes = (found as PhotoFound.Goes).also { assertEquals(step, it.step) }

    /* Sent the way any file is, by the app's own upload; the list isn't told. */
    private fun send(goes: PhotoFound.Goes, name: String = "IMG_1.HEIC"): Copy {
        val file = File(context.cacheDir, UUID.randomUUID().toString()).apply { writeBytes(phone.open(goes.photo).use { it.readBytes() }) }
        val up = vault.upload(file, name, "image/heic", camera, null)
        return Copy(up.id, up.node.currentVersion!!.id)
    }
    private fun back(step: PhotoStep, photo: PhotoRef = one, at: PhotoTarget = place): Copy {
        val goes = goes(step, look(photo, at))
        return send(goes).also { finder(at).landed(goes, it) }
    }
    private fun files() = server.children(camera).size
    private fun list() = PhotoList(context, vault.mirror, server.userId)
    private fun put(photo: PhotoRef, row: ListedPhoto) = list().change(place, photo, phone.era) { row }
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
        finder().landed(goes, send(goes))
        assertEquals(PhotoFound.Settled(two), look(two))
        assertEquals(1, files())
    }

    /*
     * A favourite moves the mark and not the picture; every edit is a photo of its own beside the others. Fails if one goes over
     * a file, or if the same picture goes up a second time: an edit undone, or made again, is what HushOS has already.
     */
    @Test
    fun everyEditGoesUpBesideWhatIsThere() {
        phone.take("1", "a|home", "7")
        val original = back(PhotoStep.SEND)
        phone.marks["1"] = "8"
        assertEquals(PhotoFound.Settled(one), look())
        val reads = phone.reads
        look()
        assertEquals("read once for each move of the mark", reads, phone.reads)
        phone.take("1", "b|home", "9")
        val first = back(PhotoStep.EDITED)
        phone.take("1", "c|home", "10")
        val sent = listOf(original, first, back(PhotoStep.EDITED))
        for ((mark, text, copy) in listOf(Triple("11", "a|home", original), Triple("12", "b|home", first), Triple("13", "a|home", original))) {
            phone.take("1", text, mark)
            assertEquals(PhotoFound.Settled(one), look())
            assertEquals(copy, row()!!.copy)
        }
        assertEquals("each as it was sent, and nothing else", sent.toSet(), server.children(camera).map { Copy(it.id, it.version!!.id) }.toSet())
        assertEquals(sent.map { camera }, sent.map { server.node(it.id).parentId })
        assertTrue(sent.none { server.node(it.id).trashedAt != null })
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
        // As long as both, and neither. Both asked about at once: a photo with many of its length would never get to the last.
        goes(PhotoStep.SEND, look(PhotoRef("2")))
        assertEquals(1, asked.size)
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(old, row()!!.copy.id)
        fun fetched() = server.requests.count { "/store/objects/" in it }
        val (before, disk) = fetched() to kept()
        goes(PhotoStep.SEND, look(PhotoRef("2")))
        assertEquals("each of the two read once", 2, fetched().also { assertEquals(before, it) })
        // Thrown away in HushOS, by a person who sent it with an older app: it doesn't come back.
        server.trash(server.file(camera, "IMG_4.HEIC", "thrown|home".toByteArray()))
        phone.take("4", "thrown|home", "7")
        asked.clear()
        assertEquals(PhotoFound.Settled(PhotoRef("4")), look(PhotoRef("4")))
        assertEquals("one answer, used to the end", 1, asked.size)
        // One HushOS can't hand over now may be this very photo: it waits. One that isn't in its store any more is no copy.
        val big = "q".repeat(9_000_000)
        server.file(camera, "IMG_3.HEIC", big.toByteArray())
        phone.take("3", big, "7")
        var pieces = 0
        server.storeStatus = { _, _ -> if (pieces++ == 0) null else 500 }
        assertEquals(PhotoFound.Waits(PhotoRef("3")), look(PhotoRef("3")))
        assertTrue("stopped between two pieces", pieces > 1)
        server.storeStatus = null
        server.storeSends = { it.copyOf(it.size - 1) }
        assertEquals("cut short on the way", PhotoFound.Waits(PhotoRef("3")), look(PhotoRef("3")))
        server.storeSends = null
        fun says(status: Int, code: String?) { noAddress = status to JSONObject().put("message", "No.").apply { code?.let { put("code", it) } } }
        for ((status, code) in listOf(404 to null, 400 to "invalid", 403 to "forbidden")) {
            says(status, code)
            assertEquals("not HushOS's word on the file ($status)", PhotoFound.Waits(PhotoRef("3")), look(PhotoRef("3")))
        }
        // Nothing gets further with this app, and the person has to hear of it.
        says(426, "outdated")
        assertEquals(426, assertThrows(ApiError::class.java) { look(PhotoRef("3")) }.status)
        for ((status, code) in listOf(404 to "not-found", 409 to "not-ready")) {
            says(status, code)
            goes(PhotoStep.SEND, look(PhotoRef("3")))
        }
        noAddress = null
        server.storeStatus = { _, _ -> 404 }
        goes(PhotoStep.SEND, look(PhotoRef("3")))
        // Signed out between two pieces: the rest is nobody's here.
        val leaving = launched()
        server.storeStatus = { _, _ -> leaving.close(); null }
        val file = leaving.item(old)!!
        assertThrows(SessionEnded::class.java) { leaving.readThrough(file, file.node.currentVersion!!.id) { throw AssertionError("handed over after the sign-out") } }
        // The account gone from the phone before its vault hears of it, as when it is deleted.
        val deleted = launched()
        server.storeStatus = { _, _ -> com.hushos.app.data.transfers.Reservations.wipe(context.filesDir); null }
        assertThrows(SessionEnded::class.java) { deleted.readThrough(file, file.node.currentVersion!!.id) { throw AssertionError("handed over after the account") } }
        assertEquals("nothing of a file that was looked at stays on the phone", disk, kept())
    }

    /*
     * A long video on a Wi-Fi that comes and goes. Fails if it is fetched from its beginning for ever, if a restart of the app
     * forgets the count, if one of the same length behind it is never compared, or if a night doesn't finish it.
     */
    @Test
    fun aFileThatBrokeOffThreeTimesIsLeftForTheNight() {
        val (video, other) = "q".repeat(9_000_000) to "r".repeat(9_000_000)
        server.file(camera, "VID_1.MOV", video.toByteArray())
        phone.take("1", video, "7")
        fun fetched() = server.requests.count { "/store/objects/" in it }
        var pieces = 0
        may = { pieces++ % 3 < 2 }
        repeat(3) {
            pieces = 0
            assertEquals(PhotoFound.Compares(one), look())
            assertEquals("each broke off after its first piece", it + 1, fetched())
            vault = launched()
        }
        may = { true }
        assertEquals(PhotoFound.Compares(one), look())
        assertEquals(3, fetched())
        val finder = finder()
        finder.find(listOf(one))
        val reads = phone.reads
        finder.find(listOf(one))
        assertEquals("nothing says that it changed", reads, phone.reads)
        finder.find(listOf(one), compareAll = true)
        assertEquals("read all the same when every photo is", reads + 1, phone.reads)
        phone.take("2", other, "7")
        val there = server.file(camera, "VID_2.MOV", other.toByteArray())
        assertEquals(PhotoFound.Settled(PhotoRef("2")), look(PhotoRef("2")))
        assertEquals(there, list().of(place, PhotoRef("2"))!!.copy.id)
        again = { true }
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals("and the count is over", 0, list().broken(row()!!.copy.versionId))
    }

    /*
     * The account key was replaced, so no file's code counts any more: the phone goes by what it sent itself. Fails if it fetches
     * its own files to compare them with every new photo of their size, if a file another device changed still passes for the
     * photo that was sent, or if one that went up without its place, or changed on its way, passes for what it isn't.
     */
    @Test
    fun whatThisPhoneSentIsntFetchedToBeCompared() {
        val (two, three) = PhotoRef("2") to PhotoRef("3")
        fun fetched() = server.requests.count { "/store/objects/" in it }
        /* The record's own word, coded under a key this account has no more. */
        fun codedBefore(id: String, text: String) {
            vault.sync()
            val content = vault.openVersion(vault.item(id)!!).content
            val print = base64urlEncode(java.security.MessageDigest.getInstance("SHA-256").digest(text.toByteArray()))
            server.renameAs(id, "IMG_1.HEIC", mapOf(photoAttribute() to photoSeal(com.hushos.core.photoUnread("IMG_1.HEIC", "image/heic").copy(fingerprint = print),
                content.key, com.hushos.core.PhotoContext(server.workspace, content.objectId), com.hushos.core.PhotoOwner(server.userId, com.hushos.core.randomBytes(32u)))))
        }
        phone.take("1", "a|home", "7")
        val sent = back(PhotoStep.SEND)
        codedBefore(sent.id, "a|home")
        val before = fetched()
        phone.take("2", "b|home", "7")
        goes(PhotoStep.SEND, look(two))
        phone.take("3", "a|home", "7")
        assertEquals(PhotoFound.Settled(three), look(three))
        assertEquals("nothing of its own fetched", before, fetched())
        // Uploaded by hand, and found by its code while that still counted.
        phone.take("7", "d|home", "7")
        val hand = send(goes(PhotoStep.SEND, look(PhotoRef("7"))))
        assertEquals(PhotoFound.Settled(PhotoRef("7")), look(PhotoRef("7")))
        codedBefore(hand.id, "d|home")
        phone.take("8", "e|home", "7")
        goes(PhotoStep.SEND, look(PhotoRef("8")))
        assertEquals("nor what it found there", before, fetched())
        // Another device put other bytes of the same length over it.
        server.newVersion(sent.id, "z|home".toByteArray())
        phone.take("4", "a|home", "7")
        goes(PhotoStep.SEND, look(PhotoRef("4")))
        assertEquals("compared again", before + 1, fetched())
        // Sent without its place, which is shown since: the row has the photo as it is, the file hasn't.
        phone.shows = false
        phone.take("5", "c|home", "7")
        val blanked = back(PhotoStep.SEND, PhotoRef("5"))
        codedBefore(blanked.id, "c")
        phone.shows = true
        assertEquals(PhotoFound.Settled(PhotoRef("5")), look(PhotoRef("5")))
        phone.take("6", "c|home", "7")
        goes(PhotoStep.SEND, look(PhotoRef("6")))
    }

    /*
     * Reading a file to compare it goes by the rule for uploads. Fails if gigabytes come down over mobile data, before the look
     * began or once the phone left its Wi-Fi, or if a photo whose file wasn't read passes for one that is there or has to go up.
     */
    @Test
    fun nothingIsReadToBeComparedWhereNothingMayGoUp() {
        fun fetched() = server.requests.count { "/store/objects/" in it }
        phone.take("1", "a|home", "7")
        val sent = back(PhotoStep.SEND)
        server.file(camera, "IMG_2.HEIC", "b|home".toByteArray())
        val (two, three) = PhotoRef("2") to PhotoRef("3")
        phone.take("2", "b|home", "7")
        val (before, questions) = fetched() to asked.size
        may = { false }
        assertEquals(PhotoFound.Compares(two), look(two))
        assertEquals("nor asked about", before to questions, fetched() to asked.size)
        // A favourite, and a photo that is there by its own file's word: neither needs the file nobody has read.
        phone.marks["1"] = "8"
        assertEquals(PhotoFound.Settled(one), look())
        phone.take("4", "a|home", "7")
        assertEquals(PhotoFound.Settled(PhotoRef("4")), look(PhotoRef("4")))
        assertEquals(sent, row(PhotoRef("4"))!!.copy)
        // Nor does a favourite the phone sees without its place, whose file no longer tells it that it is there.
        phone.take("5", "bb|home", "7")
        back(PhotoStep.SEND, PhotoRef("5"))
        server.file(camera, "IMG_5.HEIC", "cc".toByteArray())
        phone.shows = false
        phone.marks["5"] = "8"
        assertEquals(PhotoFound.Hidden(PhotoRef("5")), look(PhotoRef("5")))
        phone.shows = true
        // Two pieces, and no Wi-Fi any more after the first.
        val big = "q".repeat(9_000_000)
        server.file(camera, "IMG_3.HEIC", big.toByteArray())
        phone.take("3", big, "7")
        may = { fetched() == before }
        assertEquals(PhotoFound.Compares(three), look(three))
        assertEquals("the first piece alone", before + 1, fetched())
        // It broke off, and what came instead isn't to be used.
        server.storeStatus = { _, _ -> 500 }
        may = { fetched() == before + 1 }
        assertEquals(PhotoFound.Compares(three), look(three))
        assertEquals("not tried again", before + 2, fetched())
        server.storeStatus = null
        may = { true }
        assertEquals(PhotoFound.Settled(two), look(two))
        assertEquals(PhotoFound.Settled(three), look(three))
    }

    /*
     * The session ends before a file is read, and in the middle of one. Fails if the look comes back as if the photo only had to
     * wait: nobody would hear that the session is over.
     */
    @Test
    fun aLookEndsWithItsSession() {
        fun fetched() = server.requests.count { "/store/objects/" in it }
        val big = "q".repeat(9_000_000)
        phone.take("1", big, "7")
        server.file(camera, "IMG_1.HEIC", big.toByteArray())
        val before = fetched()
        may = { if (fetched() > before) vault.close(); true }
        assertThrows(com.hushos.app.data.vault.SessionEnded::class.java) { look() }
        assertEquals("the first piece alone", before + 1, fetched())
    }

    /*
     * One look reads a few files and leaves the rest for the next, or new photos would wait behind a whole library. Fails if
     * everything is read at once, if a large one is never read, or if what was read is read again.
     */
    @Test
    fun oneLookReadsAFewFilesAndTheNextGoesOn() {
        fun fetched() = server.requests.count { "/store/objects/" in it }
        val two = PhotoRef("2")
        for ((at, photo) in listOf(one, two).withIndex()) {
            val bytes = ByteArray(33 * (1 shl 20) + at) { 7 }
            phone.bytes[photo.id] = bytes
            phone.marks[photo.id] = "7"
            server.file(camera, "IMG_$at.DNG", bytes)
        }
        vault.sync()
        assertEquals(listOf(PhotoFound.Settled(one), PhotoFound.Compares(two)), finder().find(listOf(one, two)))
        val before = fetched()
        assertEquals(listOf(PhotoFound.Settled(one), PhotoFound.Settled(two)), finder().find(listOf(one, two)))
        assertEquals("the second alone", before * 2, fetched())
    }

    /*
     * A file that is broken at the server uses up what one look may read. Fails if it does so at every look, so that the photo's
     * own file behind it is never read and the photo never settled.
     */
    @Test
    fun aBrokenFileHoldsUpNoOther() {
        val bytes = ByteArray(33 * (1 shl 20)) { 7 }
        phone.bytes["1"] = bytes
        phone.marks["1"] = "7"
        repeat(2) { server.file(camera, "IMG_$it.DNG", bytes) }
        // Whichever is read first comes with its last piece spoiled.
        val pieces = java.util.Collections.synchronizedList(ArrayList<String>())
        server.storeStatus = { _, path -> pieces += path; null }
        server.storeSends = { piece -> if (pieces.last() == pieces.first() && pieces.count { it == pieces.first() } % 5 == 0) piece.apply { this[0] = (this[0] + 1).toByte() } else piece }
        assertEquals(PhotoFound.Compares(one), look())
        assertEquals("the broken one alone", 5, pieces.size)
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals("and only once", 10, pieces.size)
    }

    /*
     * Of the photo's own file nobody could say anything, so another as long as it wasn't looked at. Fails if a later answer in the
     * same look, that the first is gone, sends the photo though the second has its very bytes.
     */
    @Test
    fun anAnswerThatComesTooLateSendsNothing() {
        phone.take("1", "a|home", "7")
        val sent = back(PhotoStep.SEND)
        val other = server.file(camera, "IMG_2.HEIC", "a|home".toByteArray())
        said[sent.id] = "gone" to false
        val two = PhotoRef("2")
        phone.take("2", "a|home", "7")
        vault.sync()
        asked.clear()
        whileAsked = { refuses = if (asked.size == 1) 503 else null }
        assertEquals(listOf(PhotoFound.Waits(two)), finder().find(listOf(two)))
        assertEquals("one question", 1, asked.size)
        assertEquals(PhotoFound.Settled(two), look(two))
        assertEquals(other, row(two)!!.copy.id)
    }

    /*
     * Hundreds of files as long as one photo, as raw ones are. Fails if all are asked about or read though the first is the photo,
     * or if one that doesn't count anywhere keeps the photo from going up.
     */
    @Test
    fun manyFilesOfOneLengthAreLookedAtAsFarAsNeeded() {
        val files = (0 until 201).map { server.file(camera, "IMG_$it.DNG", "a|home".toByteArray()) }
        phone.take("1", "a|home", "7")
        for (id in files) said[id] = "gone" to false
        goes(PhotoStep.SEND, look())
        assertEquals("every one of them", files.toSet(), asked.flatMap(::items).map { it.first }.toSet())
        asked.clear()
        refuses = 503
        assertEquals(PhotoFound.Waits(one), look())
        assertEquals("a server that is down is asked once", 1, asked.size)
        refuses = null
        asked.clear()
        said.clear()
        fun fetched() = server.requests.count { "/store/objects/" in it }
        val before = fetched()
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals("one question, one file", 1 to before + 1, asked.size to fetched())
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
        val sent = PhotoSent("7", "x", blanked = false, hidden = false, lost = null, owed = emptyList())
        clock += 31L * 24 * 60 * 60_000
        repeat(201) { put(PhotoRef("m$it"), ListedPhoto(sent, Copy(UUID.randomUUID().toString(), UUID.randomUUID().toString()), clock, false)) }
        clock += 31L * 24 * 60 * 60_000
        assertEquals("the month's question", 204, finder().recheck(most = 300))
    }

    /*
     * The phone hid the place, then shows it: what was sent stays as it is, and nothing goes up for the place alone, nor for a
     * favourite after that. Fails if a whole library goes up a second time, or if an edit is passed over.
     */
    @Test
    fun aPlaceThatIsShownLaterSendsNothing() {
        phone.shows = false
        phone.take("1", "a|home", "7")
        val blanked = back(PhotoStep.SEND)
        phone.shows = true
        assertEquals(PhotoFound.Settled(one), look())
        val reads = phone.reads
        look()
        assertEquals("read once for it", reads, phone.reads)
        phone.marks["1"] = "8"
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(blanked, row()!!.copy)
        phone.take("1", "b|home", "9")
        back(PhotoStep.EDITED)
        assertEquals(blanked.versionId, server.node(blanked.id).version!!.id)
        assertEquals(2, files())
        // Edited before the phone had read it with its place: it can't tell, so it isn't passed over.
        val two = PhotoRef("2")
        phone.shows = false
        phone.take("2", "c|home", "7")
        back(PhotoStep.SEND, two)
        phone.shows = true
        phone.take("2", "d|home", "8")
        goes(PhotoStep.EDITED, look(two))
        // Nor can it by a mark that an edit may keep.
        val three = PhotoRef("3")
        phone.exact = false
        phone.shows = false
        phone.take("3", "e|home", "size and date")
        back(PhotoStep.SEND, three)
        phone.shows = true
        phone.take("3", "f|home", "size and date")
        goes(PhotoStep.EDITED, look(three))
    }

    /* The month's question answers while a look is under way. Fails if the look writes over it what it had read before. */
    @Test
    fun aLossFoundDuringALookStays() {
        fun found(photo: PhotoRef, copy: Copy) = list().checked(place, photo, copy, PhotoLoss.MISSING, clock, shared = false)
        phone.take("1", "a|home", "7")
        val copy = back(PhotoStep.SEND)
        phone.marks["1"] = "8"
        phone.whileReading = { found(one, copy) }
        assertEquals(PhotoFound.Settled(one), look())
        phone.whileReading = {}
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        // An edit that HushOS already has: the photo stands at that file from now on, and the original is still lost.
        val (two, three) = PhotoRef("2") to PhotoRef("3")
        phone.take("2", "a2|home", "7")
        val original = back(PhotoStep.SEND, two)
        phone.take("3", "b2|home", "7")
        back(PhotoStep.SEND, three)
        phone.take("2", "b2|home", "8")
        whileAsked = { found(two, original) }
        assertEquals(PhotoFound.Settled(two), look(two))
        whileAsked = {}
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 2), finder().lost())
        // Without the list's key nobody could ever tell that those bytes are back: it isn't said for good.
        context.getSharedPreferences("photo-finder-test", Context.MODE_PRIVATE).edit().remove("photo-list").commit()
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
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
        server.changePagesLeft = 0
        assertEquals(PhotoFound.Waits(two), finder().find(listOf(two)).single())
        server.changePagesLeft = null
        phone.whileReading = {}
        phone.take("2", "b2|home", "7")
        goes(PhotoStep.EDITED, look(two))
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
        finder().landed(goes, send(goes))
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

    /*
     * Without the whole tree as it is now nobody knows what is there: her other phone sent the photo a moment ago, or into a
     * folder this one never heard of, or this one has only half of a first fill, which opens like a whole one. Fails if the
     * photo is sent twice.
     */
    @Test
    fun nothingIsDecidedWithoutTheTree() {
        phone.take("1", "a|home", "7")
        server.file(camera, "IMG_1.HEIC", "a|home".toByteArray())
        server.changePagesLeft = 0
        assertEquals(PhotoFound.Waits(one), finder().find(listOf(one)).single())
        // Started without a connection: what the phone holds opens, and is of yesterday.
        server.changePagesLeft = null
        server.dropReply = { _, path -> path.endsWith("/changes") }
        vault = Vault(context, DriveApi(Shared.session(context)!!)).also { it.listChildren(server.root) }
        assertEquals(PhotoFound.Waits(one), finder().find(listOf(one)).single())
        server.dropReply = null
        val folder = server.folder(camera, "2026")
        server.missedByFeed += folder
        phone.take("2", "b|home", "7")
        server.file(folder, "IMG_2.HEIC", "b|home".toByteArray())
        assertEquals("in a folder nobody told of", PhotoFound.Waits(PhotoRef("2")), finder().find(listOf(PhotoRef("2"))).single())
        // The feed read from its beginning doesn't name it either: that is how HushOS has it, and the photo may be in there.
        assertEquals(PhotoFound.MayBeThere(PhotoRef("2")), finder().find(listOf(PhotoRef("2"))).single())
        phone.take("5", "another length".repeat(1000), "7")
        goes(PhotoStep.SEND, finder().find(listOf(PhotoRef("5"))).single())
        // Until something is done to the folder, and the feed names it.
        server.missedByFeed.clear()
        server.touch(folder)
        assertEquals(PhotoFound.Settled(PhotoRef("2")), finder().find(listOf(PhotoRef("2"))).single())
        freshMirror()
        server.changesPage = 1
        server.changePagesLeft = 2
        vault = Vault(context, DriveApi(Shared.session(context)!!)).also { it.listChildren(server.root) }
        assertEquals("half a fill", PhotoFound.Waits(one), finder().find(listOf(one)).single())
        server.changesPage = null
        server.changePagesLeft = null
        assertEquals(PhotoFound.Settled(one), finder().find(listOf(one)).single())
    }

    /* A file that doesn't open here may be the photo, and one whose name opens and whose version doesn't. Fails if it goes up beside it. */
    @Test
    fun aFileThatDoesNotOpenMayBeThePhoto() {
        phone.take("1", "a|home", "7")
        val id = send(goes(PhotoStep.SEND, look())).id
        val version = server.node(id).version!!
        val envelope = version.contentKeyEnvelope
        version.contentKeyEnvelope = envelope.reversed()
        server.renameAs(id, "IMG_1.HEIC")
        assertEquals(PhotoFound.MayBeThere(one), look())
        version.contentKeyEnvelope = envelope
        server.damage(id)
        assertEquals(PhotoFound.MayBeThere(one), look())
        assertNull("nothing is known of it", row())
        // One of another length says nothing of the first, nor the first of it.
        val two = PhotoRef("2")
        phone.take("2", "another length".repeat(20_000), "7")
        val other = send(goes(PhotoStep.SEND, look(two))).id
        server.damage(other)
        assertEquals(listOf(PhotoFound.MayBeThere(one), PhotoFound.MayBeThere(two)), finder().find(listOf(one, two)))
        server.bury(id)
        goes(PhotoStep.SEND, look())
    }

    /* In a folder of her own that others can open, the same picture from one of them is theirs to delete. Fails if hers counts as backed up by it. */
    @Test
    fun inASharedFolderOnlyHerOwnCopyCounts() {
        val shared = PhotoTarget(server.workspace, camera, open = true)
        phone.take("1", "a|home", "7")
        server.fileAs(server.grace, camera, "Graces.HEIC", "a|home".toByteArray())
        goes(PhotoStep.SEND, look(at = shared))
        val hers = server.fileAs(server.me, camera, "IMG_1.HEIC", "a|home".toByteArray())
        assertEquals(PhotoFound.Settled(one), look(at = shared))
        assertEquals(hers, list().of(shared, one)!!.copy.id)
    }

    /*
     * Sent, the phone stopped before its list had it, and somebody threw it away in a folder others can open. Not argued with, and
     * said now. Fails if it counts as backed up for a month.
     */
    @Test
    fun aMatchInASharedTrashIsLostAtOnce() {
        val shared = PhotoTarget(server.workspace, camera, open = true)
        phone.take("1", "a|home", "7")
        server.trash(send(goes(PhotoStep.SEND, look(at = shared))).id)
        assertEquals(PhotoFound.Settled(one), look(at = shared))
        assertEquals(mapOf(PhotoLoss.LOST_THERE to 1), finder(shared).lost())
        assertEquals("not sent again", PhotoFound.Settled(one), look(at = shared))
    }

    /* One photo nobody can say anything of now. Fails if those behind it are never asked about. */
    @Test
    fun aPhotoThatCantBeDecidedHoldsUpNoOther() {
        phone.take("1", "a|home", "7")
        phone.take("2", "b|home", "7")
        val first = back(PhotoStep.SEND)
        clock++
        val second = back(PhotoStep.SEND, PhotoRef("2"))
        // The phone still knows the version it asked about, so whose the new one is can't be told.
        said[first.id] = "replaced" to true
        said[second.id] = "missing" to true
        clock += 31L * 24 * 60 * 60_000
        assertEquals(0, finder().recheck(most = 1))
        clock++
        assertEquals(1, finder().recheck(most = 1))
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        asked.clear()
        finder().recheck()
        assertEquals("still due", listOf(first.id), items(asked.single()).map { it.first })
    }

    /*
     * More are due than one question takes. Fails if it ends after the first while there is time for more, if it goes on when
     * there is none, or if it asks for ever about one nobody can say anything of.
     */
    @Test
    fun theMonthsQuestionGoesOnWhileThereIsTime() {
        for (id in listOf("1", "2", "3", "4")) {
            phone.take(id, "$id|home", "7")
            val copy = back(PhotoStep.SEND, PhotoRef(id))
            if (id == "2") said[copy.id] = "replaced" to true
            clock++
        }
        clock += 31L * 24 * 60 * 60_000
        asked.clear()
        assertEquals(1, finder().recheck(most = 1, since = clock))
        assertEquals(2, finder().recheck(most = 1, since = clock, more = { true }))
        assertEquals(4, asked.size)
        // Another month, by a caller that names no beginning.
        clock += 31L * 24 * 60 * 60_000
        assertEquals(3, finder().recheck(most = 1, more = { asked.size < 20 }))
        assertEquals(8, asked.size)
    }

    /* A lost file goes back where it was, not where somebody has moved it out of since. */
    @Test
    fun aLostFileIsJudgedWhereItIsNow() {
        phone.take("1", "a|home", "7")
        val copy = back(PhotoStep.SEND)
        server.moveAs(copy.id, server.root)
        said[copy.id] = "missing" to true
        clock += 31L * 24 * 60 * 60_000
        server.changePagesLeft = 0
        assertEquals("nobody knows where it is, so it is asked again", 0, finder().recheck())
        server.changePagesLeft = null
        assertEquals(1, finder().recheck())
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        assertEquals("not put back", PhotoFound.Settled(one), look())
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
        goes(PhotoStep.SEND, look()).let { goes -> finder().landed(goes, copy) }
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
        finder().landed(edit, send(edit))
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        phone.take("1", "c|home", "9")
        back(PhotoStep.EDITED)
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), finder().lost())
        phone.take("1", "a|home", "10")
        val undone = goes(PhotoStep.EDITED, look())
        finder().landed(undone, send(undone))
        assertEquals(emptyMap<PhotoLoss, Int>(), finder().lost())
    }

    /*
     * What was lost is an earlier picture of the photo, and it is back without this phone: another one sent it. Fails if it is
     * said to be lost for good, or is taken off by the very file that was lost.
     */
    @Test
    fun aLossIsOverWhenAnotherPhoneSendsThePhoto() {
        phone.take("1", "a|home", "7")
        val original = back(PhotoStep.SEND)
        said[original.id] = "missing" to true
        month()
        phone.take("1", "b|home", "8")
        back(PhotoStep.EDITED)
        fun later(id: String): Map<PhotoLoss, Int> { phone.take(id, "$id|home", "7"); look(PhotoRef(id)); return finder().lost() }
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), later("2"))
        phone.take("another phone's", "a|home", "7")
        val another = send(goes(PhotoStep.SEND, look(PhotoRef("another phone's"))))
        said[another.id] = "gone" to false
        assertEquals(mapOf(PhotoLoss.NOT_BACKED_UP to 1), later("3"))
        said -= another.id
        assertEquals(emptyMap<PhotoLoss, Int>(), later("4"))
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
        finder().landed(goes, send(goes))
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
