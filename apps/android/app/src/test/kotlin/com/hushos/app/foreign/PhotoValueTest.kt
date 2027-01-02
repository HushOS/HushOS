package com.hushos.app.foreign

import android.content.Context
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.transfers.EntryStream
import com.hushos.app.data.transfers.SaveRuns
import com.hushos.app.data.transfers.SaveUnchecked
import com.hushos.app.data.vault.settleUpload
import com.hushos.app.data.vault.EditSessionSave
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.vault.OwedPhoto
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.ownPhoto
import com.hushos.app.data.vault.sealedPhoto
import com.hushos.app.data.drive.sync
import com.hushos.core.OpenedPhoto
import com.hushos.core.PhotoContext
import com.hushos.core.PhotoDetails
import com.hushos.core.PhotoKind
import com.hushos.core.PhotoSpot
import com.hushos.core.PhotoTaken
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.photoAttribute
import com.hushos.core.photoOpen
import com.hushos.core.photoUnread
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * The sealed `photo` value (PhotoValue.kt), against the fake Drive server, each opened as a reader opens it: under the content
 * key of the version it stands on. A wrong one sorts a photo on another day, names a place that was removed, or makes backup
 * take a file for one it isn't. Here because the core reads a picture through a source of the app's own (AGENTS.md).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PhotoValueTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private lateinit var context: Context

    private val photo = File("../../../e2e/fixtures/images/edit/details/camera.jpg")
    private val taken = PhotoTaken.Local(1_796_055_605_000, 60)
    private val place = PhotoSpot.At(51_507_361, -127_500)
    private val marked = mapOf("zz-later_client" to "kept")
    private val g = server.file(server.root, "g.jpg", ByteArray(300) { it.toByte() }, marked, mime = "image/jpeg")

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("photo-value-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        // One store for the whole process, so for the test before as well.
        Mirror.shared(context).clear()
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        vault.listChildren(server.root)
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun hash(bytes: ByteArray) = base64urlEncode(MessageDigest.getInstance("SHA-256").digest(bytes))

    /* A file of the test's own, which it may change. */
    private fun file(name: String, bytes: ByteArray) =
        File(File(context.cacheDir, "photo-" + UUID.randomUUID()).also { it.mkdirs() }, name).also { it.writeBytes(bytes) }

    /* Whatever the server's record of `id` says of its photo, whoever sealed it; null where nothing opens. */
    private fun said(id: String): PhotoDetails? {
        val content = vault.openVersion(vault.item(id)!!).content
        val opened = photoOpen(server.record(id).attributes[photoAttribute()] ?: return null, content.key, PhotoContext(server.workspace, content.objectId), null)
        return (opened as? OpenedPhoto.Open)?.details
    }

    @Test
    fun aNewFileSaysWhatItsOwnBytesSayAndADocumentIsNoShorter() {
        val made = vault.upload(photo, "IMG_1.jpg", "image/jpeg", server.root, null)
        val own = vault.ownPhoto(made)!!
        assertEquals(PhotoDetails(PhotoKind.PICTURE, false, taken, place, null, own.pair, hash(photo.readBytes())), own)
        assertEquals(own, said(made.id))
        // Empty, a document, and larger than one read: the server must not tell from the record what a file is.
        for ((name, bytes) in listOf("empty" to ByteArray(0), "notes.pdf" to "%PDF".toByteArray(), "long.bin" to ByteArray((3 shl 20) or 1) { 7 })) {
            val other = vault.upload(file(name, bytes), name, "application/pdf".takeIf { name == "notes.pdf" }, server.root, null)
            assertEquals(name, hash(bytes), vault.ownPhoto(other)?.fingerprint)
            assertEquals(name, vault.sealedPhoto(made)!!.length, vault.sealedPhoto(other)?.length)
        }
    }

    /* The job's own second try (a key change waited out) seals the value for the object it then sends. */
    @Test
    fun aNewVersionsRecordSpeaksOfTheNewBytes() {
        val first = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        assertEquals(place, said(g)?.place)
        val next = "the place is gone".toByteArray()
        vault.upload(file("g.jpg", next), "g.jpg", "image/jpeg", server.root, first, job = "job-1")
        val now = said(g)!!
        assertEquals(hash(next), now.fingerprint)
        assertNotEquals(place, now.place)
        assertEquals(PhotoTaken.Unknown, now.taken)
        assertEquals(marked, server.record(g).attributes - photoAttribute())
    }

    @Test
    fun aFileThatChangesOnItsWayIsSentAgainAndSaysNothingItMayNotBe() {
        val before = photo.readBytes()
        val staged = file("IMG_1.jpg", before)
        // As long as it was, so that only its bytes tell.
        val after = before.reversedArray()
        server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("drive/uploads")) staged.writeBytes(after) }
        val made = vault.upload(staged, "IMG_1.jpg", "image/jpeg", server.root, null, job = "job-1")
        server.beforeAnswer = null
        assertEquals(2, server.begins.size)
        assertEquals("the old bytes' hash, time or place on the new ones", photoUnread("IMG_1.jpg", "image/jpeg"), vault.ownPhoto(made))
        val read = File(context.cacheDir, "read-" + UUID.randomUUID() + "/a").also { it.parentFile!!.mkdirs() }
        vault.download(made.id, read)
        assertArrayEquals(after, read.readBytes())
    }

    @Test
    fun aToolsNewVersionTakesTheOldValueOutOfTheRecordInOneStep() {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        val before = server.record(g)
        val version = server.node(g).metadataVersion
        val old = vault.openVersion(item).content
        assertEquals(place, said(g)?.place)
        // What "Remove details" saves: the photo without its place.
        val clean = "the place is gone".toByteArray()
        val saved = vault.uploadResult(clean, item.name, "image/jpeg", server.root, item, item.node.currentVersion?.id, copy = null)
        // Put in with the version: no moment, and no lost answer, in which the record still holds the place.
        assertEquals(1, server.completedNames.size)
        assertEquals(version + 1, server.node(g).metadataVersion)
        val record = server.record(g)
        val value = record.attributes.getValue(photoAttribute())
        assertNotEquals(before.attributes[photoAttribute()], value)
        assertFalse("the version before still speaks through the record", photoOpen(value, old.key, PhotoContext(server.workspace, old.objectId), null) is OpenedPhoto.Open)
        assertEquals(hash(clean), vault.ownPhoto(saved)?.fingerprint)
        // All else as it was, attributes this app doesn't know included.
        assertEquals(before.copy(attributes = before.attributes - photoAttribute()), record.copy(attributes = record.attributes - photoAttribute()))
    }

    @Test
    fun aSessionsLaterSaveTakesAPicturesRecordAlongAndADocumentsNot() {
        // Cropped first, the place still in it; then its details removed, before the editor closes.
        val item = vault.resolve(g)
        val cropped = vault.uploadResult(photo.readBytes(), item.name, "image/jpeg", server.root, item, item.node.currentVersion?.id, copy = null,
            editSession = EditSessionSave("session-1", null))
        assertEquals(place, said(g)?.place)
        val clean = "the place is gone".toByteArray()
        val current = server.node(g).version!!.id
        vault.uploadResult(clean, item.name, "image/jpeg", server.root, cropped, current, copy = null, editSession = EditSessionSave("session-1", current))
        assertEquals("the crop's value, its place in it, is still in the record", hash(clean), said(g)?.fingerprint)

        // A video's as well.
        val clip = server.file(server.root, "clip.mp4", ByteArray(3), mime = "video/mp4")
        vault.listChildren(server.root)
        val film = vault.resolve(clip)
        val cut = vault.uploadResult("a".toByteArray(), film.name, "video/mp4", server.root, film, film.node.currentVersion?.id, copy = null,
            editSession = EditSessionSave("session-3", null))
        val first = server.node(clip).version!!.id
        vault.uploadResult("ab".toByteArray(), film.name, "video/mp4", server.root, cut, first, copy = null, editSession = EditSessionSave("session-3", first))
        assertEquals(hash("ab".toByteArray()), said(clip)?.fingerprint)

        // A text file, saved every few seconds while somebody types.
        val notes = server.file(server.root, "notes.txt", ByteArray(3), mime = "text/plain")
        vault.listChildren(server.root)
        val before = vault.resolve(notes)
        val typed = vault.uploadResult("a".toByteArray(), before.name, "text/plain", server.root, before, before.node.currentVersion?.id, copy = null,
            editSession = EditSessionSave("session-2", null))
        val records = server.completedNames.size
        val version = server.node(notes).version!!.id
        vault.uploadResult("ab".toByteArray(), before.name, "text/plain", server.root, typed, version, copy = null, editSession = EditSessionSave("session-2", version))
        assertEquals(records, server.completedNames.size)
    }

    /* The phone can't tell whose signatures count, from the next write on, until `failSettingsReads` ends. */
    private fun withoutTrust(): Vault {
        server.failSettingsReads = true
        return Vault(context, DriveApi(Shared.session(context)!!)).also { it.listChildren(server.root) }
    }

    @Test
    fun removingDetailsWithoutKnowingWhomToTrustChangesNothing() {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        val blind = withoutTrust()
        val begins = server.begins.size
        val refused = runCatching { blind.uploadResult("the place is gone".toByteArray(), item.name, "image/jpeg", server.root, blind.resolve(g), item.node.currentVersion?.id, copy = null) }
        assertEquals("Nothing was saved. Check your connection and try again.", refused.exceptionOrNull()?.let(SaveRuns::reason))
        assertEquals("sent, the place still in the file's record", begins, server.begins.size)
        assertEquals(item.node.currentVersion?.id, server.node(g).version!!.id)
        assertEquals(emptyList<Any>(), blind.owedPhotos.all())
    }

    private fun later(ms: Long) { vault.owedPhotos.clock = { System.currentTimeMillis() + ms } }

    /* Owed to `version` of the file, as a save that is about to land notes it. */
    private fun owe(item: Opened, version: String = item.node.currentVersion!!.id) =
        OwedPhoto(item.node.workspaceId, item.id, version, "sealed", System.currentTimeMillis()).also(vault.owedPhotos::add)

    @Test
    fun aVersionThatWentWithoutItsRecordGetsItOnceTheTrustIsBack() = owed(newer = false)

    /* Another version landed before the record could follow: what is owed speaks of bytes that are gone. */
    @Test
    fun aRecordOwedToAVersionReplacedSinceIsNotSent() = owed(newer = true)

    private fun owed(newer: Boolean) {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        // Turned by a quarter, say: other bytes, the same time and place.
        var last = photo.readBytes() + ByteArray(1)
        vault = withoutTrust()
        val saved = vault.uploadResult(last, item.name, "image/jpeg", server.root, vault.resolve(g), item.node.currentVersion?.id, copy = null)
        assertEquals(0, server.completedNames.size)
        assertNull(said(g))
        // Its details removed next: whether the value there says a place can't be told, so nothing is sent either.
        assertTrue(runCatching { vault.uploadResult("the place is gone".toByteArray(), item.name, "image/jpeg", server.root, saved, saved.node.currentVersion?.id, copy = null) }.isFailure)
        assertEquals(saved.node.currentVersion?.id, server.node(g).version!!.id)
        vault.payOwedPhotos()
        assertEquals("forgotten while it couldn't be sealed", 1, vault.owedPhotos.all().size)

        server.failSettingsReads = false
        if (newer) {
            last += ByteArray(1)
            vault.upload(file("g.jpg", last), item.name, "image/jpeg", server.root, saved)
        }
        vault.payOwedPhotos()
        if (newer) {
            assertEquals(1, vault.owedPhotos.all().size)
            later(OwedPhoto.LANDS_WITHIN_MS)
            vault.payOwedPhotos()
        }
        assertEquals(hash(last) to place, said(g)?.let { it.fingerprint to it.place })
        assertEquals(marked, server.record(g).attributes - photoAttribute())
        assertEquals(emptyList<Any>(), vault.owedPhotos.all())
        // Paid once.
        val version = server.node(g).metadataVersion
        vault.payOwedPhotos()
        assertEquals(version, server.node(g).metadataVersion)
    }

    /* The phone can't tell whose signatures count, so a version whose bytes say the same place goes without its record, and is noted. */
    private fun save(over: Opened, bytes: ByteArray, onCompleting: (String) -> Unit = {}) =
        vault.uploadResult(bytes, over.name, "image/jpeg", server.root, over, over.node.currentVersion?.id, copy = null, onCompleting = onCompleting)

    private fun versions() = vault.owedPhotos.all().map { it.versionId }

    /*
     * A version landed without its record, and the next save is stopped, or refused, as it is about to land. Fails if that one
     * has wiped the note of the first, whose record then never comes, or leaves one of its own; or if the first one's stays once
     * another has landed.
     */
    @Test
    fun aSaveThatNeverLandsLeavesTheNoteOfTheVersionBefore() {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        val first = photo.readBytes() + ByteArray(1)
        val saved = save(vault.resolve(g), first)
        val held = listOf(saved.node.currentVersion!!.id)
        assertTrue(runCatching { save(saved, first + ByteArray(1)) { throw kotlinx.coroutines.CancellationException() } }.isFailure)
        assertEquals("stopped", held, versions())
        assertEquals("stopped, and its room is still taken", emptySet<String>(), server.uploadsHeld)
        val version = server.node(g).version!!
        server.beforeAnswer = { _, path -> if (path.endsWith("/complete")) server.node(g).version = FakeDrive.Version(UUID.randomUUID().toString(), version.objectId, version.contentKeyEnvelope, version.suite, version.chunkCount, version.contentNonce, version.signer, version.signature) }
        assertTrue(runCatching { save(saved, first + ByteArray(1)) }.isFailure)
        server.beforeAnswer = null
        server.node(g).version = version
        assertEquals("refused", held, versions())

        val next = save(saved, first + ByteArray(1))
        assertEquals(listOf(next.node.currentVersion!!.id), versions())
        server.failSettingsReads = false
        vault.payOwedPhotos()
        assertEquals(hash(first + ByteArray(1)), said(g)?.fingerprint)
        assertEquals(item.id, g)
    }

    /*
     * A completion without an answer, and the next one is refused. Where the first made the version, its record is still to
     * come. Fails if its note is taken for one of a save that never lands, or is left behind where the upload was let go of.
     */
    @Test
    fun aRefusalAfterAnAnswerThatNeverCameDropsNoNoteThatCounts() {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        val turned = photo.readBytes() + ByteArray(1)
        val pause = Resumable.pause
        Resumable.pause = {}
        try {
            for (landed in listOf(false, true)) {
                var sent = 0
                server.extraRoutes = { _, segments, _, _ ->
                    // Nor does the abort say that it landed: this person may no longer ask.
                    if (segments.last() == "abort" && landed) 403 to JSONObject().put("code", "forbidden").put("message", "You can only view this.")
                    else if (segments.last() != "complete" || ++sent == 1 && landed) null
                    else if (sent == 1) 503 to JSONObject().put("message", "Down.")
                    else 403 to JSONObject().put("code", "forbidden").put("message", "You can only view this.")
                }
                server.dropReply = { _, path -> landed && sent == 1 && path.endsWith("/complete") }
                assertTrue(runCatching { save(vault.resolve(g), turned) }.isFailure)
                assertEquals(2, sent)
                server.extraRoutes = null
                server.dropReply = null
                assertEquals("$landed", if (landed) 1 else 0, vault.owedPhotos.all().size)
                assertEquals("$landed", landed, server.node(g).version!!.id != item.node.currentVersion!!.id)
            }
        } finally {
            Resumable.pause = pause
        }
        server.failSettingsReads = false
        // The next listing says that it landed.
        vault.list(server.root, server.workspace, fresh = true)
        vault.payOwedPhotos()
        assertEquals(hash(turned), said(g)?.fingerprint)
    }

    /*
     * A completion lands and is answered by a page in front of the server, or with a no of the server's, and the abort says that
     * it landed or is finishing, or is answered by that page too. Fails if the note is taken for one of a save that never lands.
     */
    @Test
    fun aSaveThatLandedUnheardIsStillPaid() {
        vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        val turned = photo.readBytes() + ByteArray(1)
        val page = 404 to JSONObject()
        val finishing = 409 to JSONObject().put("code", "conflict").put("message", "This upload is finishing.").put("data", JSONObject().put("upload", "completing"))
        val no = 403 to JSONObject().put("code", "forbidden").put("message", "You can only view this.")
        for ((name, complete, abort) in listOf(Triple("landed", page, null), Triple("pages", page, page), Triple("a 200", page, 200 to JSONObject()),
            Triple("a 400", 400 to JSONObject().put("code", "BadRequest").put("message", "Bad request."), no),
            Triple("a page and a no", page, no), Triple("a no", no, null), Triple("a no and a page", no, page), Triple("a no and a bare 403", no, 403 to JSONObject()), Triple("finishing", no, finishing))) {
            val before = server.node(g).version!!.id
            server.falseReply = { _, path -> if (path.endsWith("/complete")) complete else if (path.endsWith("/abort")) abort else null }
            assertTrue(name, runCatching { save(vault.resolve(g), turned) }.isFailure)
            server.falseReply = null
            val landed = server.node(g).version!!.id
            assertNotEquals(name, before, landed)
            assertTrue(name, landed in versions())
            // The next save starts from what landed.
            vault.list(server.root, server.workspace, fresh = true)
        }
        server.failSettingsReads = false
        vault.list(server.root, server.workspace, fresh = true)
        vault.payOwedPhotos()
        assertEquals(hash(turned), said(g)?.fingerprint)
    }

    /* This person may no longer write there: the server refuses a save and what is asked of its upload. Fails if the note stays. */
    @Test
    fun aSaveRefusedForGoodLeavesNoNote() {
        vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        server.extraRoutes = { _, segments, _, _ ->
            if (segments.last() in listOf("complete", "abort")) 403 to JSONObject().put("code", "forbidden").put("message", "You can only view this.") else null
        }
        assertTrue(runCatching { save(vault.resolve(g), photo.readBytes() + ByteArray(1)) }.isFailure)
        assertEquals(emptyList<String>(), versions())
    }

    /*
     * Nobody could say what became of a refused save's upload, and the save run asks again as it cleans up. Fails if the note stays
     * once the server let go of it, or has none it refused; if it goes though the save may have landed; or if an upload that was
     * let go of counts as unknown because a page answers the second time.
     */
    @Test
    fun aCleanUpThatHearsOfTheReleaseTakesTheNote() {
        vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        val stale = 409 to JSONObject().put("code", "stale").put("message", "This item changed.")
        val page = 502 to JSONObject()
        val no = 403 to JSONObject().put("code", "forbidden").put("message", "You can only view this.")
        val let = 200 to JSONObject().put("aborted", true)
        // A page in the completion's place is asked past, after waits that hold nothing here.
        val pause = Resumable.pause
        Resumable.pause = {}
        try {
            for ((name, answers, stays) in listOf(Triple("let go", listOf(stale, page, let), 0), Triple("none there", listOf(stale, page, no), 0), Triple("nobody knows", listOf(stale, page, page), 1),
                Triple("in doubt, let go", listOf(page, page, let), 0), Triple("in doubt, none there", listOf(page, page, no), 1), Triple("said before", listOf(stale, let, 200 to JSONObject()), 0))) {
                val (complete, first, second) = answers
                // Refused, the save before told its vault that somebody else changed the file.
                vault = withoutTrust()
                val writer = com.hushos.app.data.transfers.VaultSaveWriter(vault) { throw IllegalStateException("not asked") }
                var later = false
                var upload = ""
                server.falseReply = { _, path -> if (path.endsWith("/complete")) complete else if (path.endsWith("/abort")) (if (later) second else first) else null }
                val saved = runCatching { save(vault.resolve(g), photo.readBytes() + ByteArray(1)) { upload = it } }
                assertTrue("$name ${saved.exceptionOrNull()}", saved.isFailure && upload != "")
                later = true
                val fate = writer.abortUpload(upload, server.workspace, 0)
                assertEquals(name, stays, versions().size)
                if (name == "said before") assertEquals(com.hushos.app.data.transfers.SaveAbortFate.ABORTED, fate)
                vault.owedPhotos.all().forEach(vault.owedPhotos::drop)
            }
        } finally {
            Resumable.pause = pause
        }
        // The process ended before that clean-up: the start of the next one lets go of it by its own list.
        server.falseReply = { _, path -> if (path.endsWith("/complete")) stale else if (path.endsWith("/abort")) page else null }
        vault = withoutTrust()
        var left = ""
        runCatching { save(vault.resolve(g), photo.readBytes() + ByteArray(1)) { left = it } }
        assertEquals(1, versions().size)
        server.falseReply = { _, path -> if (path.endsWith("/abort")) let else null }
        vault.settleUpload(left, server.workspace)
        assertEquals("let go of at a start", 0, versions().size)
        server.falseReply = null
    }

    /* The last look on this phone refuses the save, its note already written, and nothing goes out. Fails if the note stays, whatever becomes of the upload. */
    @Test
    fun aSaveRefusedOnThePhoneLeavesNoNote() {
        vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        server.extraRoutes = { _, segments, _, _ -> if (segments.last() == "abort") 503 to JSONObject().put("message", "Down.") else null }
        val before = server.requests.size
        val saved = runCatching { save(vault.resolve(g), photo.readBytes() + ByteArray(1)) { vault.beforeWriteGate = { throw GuardUnsaved() } } }
        vault.beforeWriteGate = null
        assertTrue("${saved.exceptionOrNull()}", saved.exceptionOrNull() is GuardUnsaved)
        assertTrue(server.requests.drop(before).none { it.endsWith("/complete") })
        assertEquals(emptyList<String>(), versions())
    }

    /*
     * While the answer to one save is on its way another vault notes what the next version is owed, and the same id stands for a
     * file of another drive. Fails if the answer takes either for a note of the versions before it, or leaves one of those.
     */
    @Test
    fun anAnswerDropsOnlyWhatItsSaveReplaced() {
        for (withRecord in listOf(false, true)) {
            vault = Vault(context, DriveApi(Shared.session(context)!!)).also { it.listChildren(server.root) }
            val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
            owe(item)
            val elsewhere = OwedPhoto(UUID.randomUUID().toString(), item.id, item.node.currentVersion!!.id, "sealed", System.currentTimeMillis()).also(vault.owedPhotos::add)
            if (!withRecord) vault = withoutTrust()
            val other = Vault(context, DriveApi(Shared.session(context)!!))
            server.beforeAnswer = { _, path -> if (path.endsWith("/complete")) other.owedPhotos.add(OwedPhoto(item.node.workspaceId, item.id, "the next one", "sealed", System.currentTimeMillis())) }
            val saved = save(vault.resolve(g), if (withRecord) "the place is gone".toByteArray() else photo.readBytes() + ByteArray(1))
            server.beforeAnswer = null
            server.failSettingsReads = false
            assertEquals("$withRecord", listOf(elsewhere.versionId) + listOfNotNull(saved.node.currentVersion!!.id.takeIf { !withRecord }) + "the next one", versions())
            vault.owedPhotos.all().forEach(vault.owedPhotos::drop)
        }
    }

    /*
     * A hundred files wait for their records. Fails if one more save takes the place of one of them, lands without its note or
     * keeps its room, or if a file that has a note already can't be saved again.
     */
    @Test
    fun aFullListLosesNoFilesNote() {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        val others = List(OwedPhoto.FILES) { OwedPhoto(server.workspace, UUID.randomUUID().toString(), "v", "sealed", System.currentTimeMillis()).also(vault.owedPhotos::add) }
        val bytes = photo.readBytes() + ByteArray(1)
        assertTrue(runCatching { save(vault.resolve(g), bytes) }.isFailure)
        assertEquals(item.node.currentVersion?.id, server.node(g).version!!.id)
        assertEquals(emptySet<String>(), server.uploadsHeld)
        assertEquals(others, vault.owedPhotos.all())

        vault.owedPhotos.drop(others.last())
        owe(item)
        val saved = save(vault.resolve(g), bytes)
        assertEquals(others.dropLast(1).map { it.versionId } + saved.node.currentVersion!!.id, versions())
    }

    /* An older app's save left a value that doesn't open, and no note: what it says can't be told, so taking it out isn't done halfway. */
    @Test
    fun aValueNobodyCanReadIsTakenForOneThatSaysAPlace() {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        val saved = vault.uploadResult(photo.readBytes() + ByteArray(1), item.name, "image/jpeg", server.root, vault.resolve(g), item.node.currentVersion?.id, copy = null)
        vault.owedPhotos.drop(vault.owedPhotos.all().single())
        val refused = runCatching { vault.uploadResult("the place is gone".toByteArray(), item.name, "image/jpeg", server.root, saved, saved.node.currentVersion?.id, copy = null) }
        assertTrue("${refused.exceptionOrNull()}", refused.exceptionOrNull() is SaveUnchecked)
        assertEquals(saved.node.currentVersion?.id, server.node(g).version!!.id)
    }

    /* A picture that never said when or where, turned twice while the trust is out: nothing is taken out, so nothing is refused. */
    @Test
    fun aPictureWithoutDetailsIsSavedTwiceWithoutTheTrust() {
        vault.upload(file("g.jpg", "a".toByteArray()), "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault = withoutTrust()
        var item = vault.resolve(g)
        for (bytes in listOf("ab", "abc")) item = vault.uploadResult(bytes.toByteArray(), item.name, "image/jpeg", server.root, item, item.node.currentVersion?.id, copy = null)
        server.failSettingsReads = false
        vault.payOwedPhotos()
        assertEquals(hash("abc".toByteArray()), said(g)?.fingerprint)
    }

    /* A text file's first save went without its record: the next of the session, which brings none otherwise, takes it along. */
    @Test
    fun aRecordStillOwedGoesWithTheSessionsNextSave() {
        val notes = server.file(server.root, "notes.txt", ByteArray(3), mime = "text/plain")
        // Something was saved here before: this phone knows its own keys.
        vault.upload(file("other.txt", ByteArray(1)), "other.txt", "text/plain", server.root, null)
        vault = withoutTrust()
        val before = vault.resolve(notes)
        val typed = vault.uploadResult("a".toByteArray(), before.name, "text/plain", server.root, before, before.node.currentVersion?.id, copy = null,
            editSession = EditSessionSave("session-1", null))
        assertEquals(0, server.completedNames.size)
        server.failSettingsReads = false
        val version = server.node(notes).version!!.id
        vault.uploadResult("ab".toByteArray(), before.name, "text/plain", server.root, typed, version, copy = null, editSession = EditSessionSave("session-1", version))
        assertEquals(hash("ab".toByteArray()), said(notes)?.fingerprint)
        // Nothing is owed any more, so the saves after it bring none again.
        assertEquals(emptyList<Any>(), vault.owedPhotos.all())
    }

    /* Removed with its record in one step: nothing is owed, so no second record goes out. */
    @Test
    fun aRecordThatLandedIsNotSentAgain() {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        vault.uploadResult("the place is gone".toByteArray(), item.name, "image/jpeg", server.root, item, item.node.currentVersion?.id, copy = null)
        val version = server.node(g).metadataVersion
        vault.payOwedPhotos()
        assertEquals(version, server.node(g).metadataVersion)
        assertEquals(emptyList<Any>(), vault.owedPhotos.all())
    }

    /* The server left the record as it was: what was taken out of the photo goes with the next sync. */
    @Test
    fun detailsTheServerLeftInTheRecordGoWithTheNextSync() {
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        server.keepsNames = true
        val clean = "the place is gone".toByteArray()
        vault.uploadResult(clean, item.name, "image/jpeg", server.root, item, item.node.currentVersion?.id, copy = null)
        assertEquals(item.node.metadataVersion, vault.resolve(g).node.metadataVersion)
        // Refused for now, by a manager's pause or because a second step is due: it waits.
        for (code in listOf("held", "forbidden")) {
            server.refusesRenames = 403 to JSONObject().put("code", code).put("message", "Not now.")
            vault.payOwedPhotos()
            assertEquals(code, 1, vault.owedPhotos.all().size)
        }
        server.refusesRenames = null
        val owed = vault.owedPhotos.all().single()
        vault.payOwedPhotos()
        assertEquals(hash(clean), said(g)?.fingerprint)
        assertEquals(emptyList<Any>(), vault.owedPhotos.all())
        // The app ended after the record landed and before its note was dropped: the same one isn't sealed a second time.
        val version = server.node(g).metadataVersion
        vault.owedPhotos.add(owed)
        vault.payOwedPhotos()
        assertEquals(version to emptyList<Any>(), server.node(g).metadataVersion to vault.owedPhotos.all())
    }

    /* A sync between the note and its version's landing finds the version before: the note is still there when it has landed. */
    @Test
    fun aRecordOwedToAVersionStillOnItsWayOutlivesASync() {
        val item = vault.resolve(g)
        owe(item, UUID.randomUUID().toString())
        later(OwedPhoto.LANDS_WITHIN_MS - 60_000)
        vault.payOwedPhotos()
        assertEquals(1, vault.owedPhotos.all().size)
        later(OwedPhoto.LANDS_WITHIN_MS)
        vault.payOwedPhotos()
        assertEquals(emptyList<Any>(), vault.owedPhotos.all())
        assertEquals(item.node.metadataVersion.toLong(), server.node(g).metadataVersion)
    }

    /* Its file is gone, or in a family folder that isn't open here: kept for that, but not for good. */
    @Test
    fun aRecordOwedToAFileThatNeverComesIsGivenUpInTheEnd() {
        vault.owedPhotos.add(OwedPhoto(UUID.randomUUID().toString(), UUID.randomUUID().toString(), UUID.randomUUID().toString(), "sealed", System.currentTimeMillis()))
        later(OwedPhoto.GIVEN_UP_MS - 60_000)
        vault.payOwedPhotos()
        assertEquals(1, vault.owedPhotos.all().size)
        later(OwedPhoto.GIVEN_UP_MS)
        vault.payOwedPhotos()
        assertEquals(emptyList<Any>(), vault.owedPhotos.all())
    }

    /*
     * A family's file that somebody else named. Whoever manages the family puts their save's value in its record; another member's
     * save leaves the record, and what they owe it is forgotten: each such record the server keeps for the owner to look into.
     */
    @Test
    fun onlyAManagersWordGoesIntoARecordSomebodyElseSealed() = somebodyElses(manages = true)

    @Test
    fun anotherMembersWordStaysOutOfARecordSomebodyElseSealed() = somebodyElses(manages = false)

    private fun somebodyElses(manages: Boolean) {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        if (manages) family.mayaManages()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        vault = phone.vault
        val item = vault.listChildren(family.rootId).single { it.id == family.fileId }
        val version = item.node.metadataVersion
        val saved = vault.uploadResult("a".toByteArray(), item.name, "text/plain", family.rootId, item, item.node.currentVersion?.id, copy = null)
        assertEquals(if (manages) 1 else 0, server.completedNames.size)
        assertEquals(version + if (manages) 1uL else 0uL, saved.node.metadataVersion)
        // Theirs again, and one owed to it.
        server.renameAs(family.fileId, "Recipes.txt")
        val theirs = server.node(family.fileId).metadataVersion
        vault.list(family.rootId, family.workspaceId, fresh = true)
        owe(vault.resolve(family.fileId))
        // Until the family's member list is here, nobody can tell: it waits.
        vault.familyJudge = null
        vault.payOwedPhotos()
        assertEquals(1, vault.owedPhotos.all().size)
        vault.familyJudge = phone.sync
        vault.payOwedPhotos()
        assertEquals(emptyList<Any>(), vault.owedPhotos.all())
        assertEquals(theirs + if (manages) 1 else 0, server.node(family.fileId).metadataVersion)
    }

    /* A file this person named, in a folder shared with them to edit and since then only to look at: given up without asking. */
    @Test
    fun aRecordThisPersonMayNoLongerWriteIsGivenUp() {
        val shared = server.folder(server.graceRoot, "S")
        val id = server.file(shared, "t.jpg", ByteArray(3), mime = "image/jpeg")
        server.shareWithMe(shared)
        server.pinGrace()
        assertNull(vault.mountShares().single().error)
        val item = vault.listChildren(shared).single()
        val named = vault.rename(item.node.workspaceId, id, "u.jpg")
        owe(named)
        server.refusesRenames = 403 to JSONObject().put("code", "forbidden").put("message", "You can only view this.")
        vault.payOwedPhotos()
        assertEquals("given up on the answer alone", 1, vault.owedPhotos.all().size)
        server.refusesRenames = null
        server.shareRole = "viewer"
        vault.mountShares()
        vault.payOwedPhotos()
        assertEquals(emptyList<Any>(), vault.owedPhotos.all())
        assertEquals(named.node.metadataVersion.toLong(), server.node(id).metadataVersion)
    }

    /* The app, its jobs and the Files app's provider each have a vault, and none loses what another noted. */
    @Test
    fun notesOfTwoVaultsAtOnceAreAllKept() {
        val vaults = List(2) { Vault(context, DriveApi(Shared.session(context)!!)) }
        vaults.map { each ->
            Thread { repeat(40) { each.owedPhotos.add(OwedPhoto(server.workspace, UUID.randomUUID().toString(), "v", "sealed", 0)) } }.apply { start() }
        }.forEach(Thread::join)
        assertEquals(80, vault.owedPhotos.all().size)
    }

    @Test
    fun aRecordTheServerLeavesAloneIsNotTakenForTheOneSent() {
        val item = vault.resolve(g)
        // Someone else's file, whose name isn't this person's to replace.
        server.keepsNames = true
        val saved = vault.uploadResult(byteArrayOf(1, 2), item.name, null, server.root, item, item.node.currentVersion?.id, copy = null)
        assertEquals(1, server.completedNames.size)
        assertEquals(item.metadata, saved.metadata)
        assertEquals(item.node.metadataVersion, saved.node.metadataVersion)
    }

    /* Signing out takes what is owed with the rest, and a save it overtook writes none back. */
    @Test
    fun aRecordStillOwedLeavesWithTheAccount() {
        WorkManagerTestInitHelper.initializeTestWorkManager(context)
        val item = vault.upload(photo, "g.jpg", "image/jpeg", server.root, vault.resolve(g))
        server.keepsNames = true
        vault.uploadResult("the place is gone".toByteArray(), item.name, "image/jpeg", server.root, item, item.node.currentVersion?.id, copy = null)
        val owed = vault.owedPhotos.all().single()
        AccountStore.of(context).wipe()
        vault.owedPhotos.add(owed)
        assertNull(Mirror.shared(context).document("photo-owed:${server.userId}"))
    }

    @Test
    fun aResultSaysItsHashAndAStreamOnlyWhatItIs() {
        val bytes = photo.readBytes()
        val result = vault.uploadResult(bytes, "IMG_1 (edited).jpg", "image/jpeg", server.root, null, null, copy = null)
        assertEquals(hash(bytes) to place, vault.ownPhoto(result)!!.let { it.fingerprint to it.place })
        val stream = EntryStream(bytes.size.toLong())
        stream.write(bytes)
        stream.finish()
        val streamed = vault.uploadStreamed(stream, "IMG_2.jpg", "image/jpeg", server.root, copy = null)
        assertEquals(photoUnread("IMG_2.jpg", "image/jpeg"), vault.ownPhoto(streamed))
    }

    @Test
    fun aCopyInTheSameDriveKeepsAValueThatStillOpens() {
        val made = vault.upload(photo, "IMG_1.jpg", "image/jpeg", server.root, null)
        val folder = server.folder(server.root, "Copies")
        vault.listChildren(server.root)
        assertEquals(place, vault.ownPhoto(vault.copy(made.id, folder))?.place)
    }

    @Test
    fun aFileWithoutAValueOrWithSomebodyElsesSaysNothingOfOnesOwn() {
        // As an app before this one left it.
        assertNull(vault.ownPhoto(vault.resolve(g)))
        // Sealed by another account, which may have made it say anything: marked with its key, not this one's.
        val made = vault.upload(photo, "IMG_1.jpg", "image/jpeg", server.root, null)
        assertNotNull(vault.ownPhoto(made))
        val content = vault.openVersion(made).content
        val theirs = com.hushos.core.photoSeal(said(made.id)!!, content.key, PhotoContext(server.workspace, content.objectId),
            com.hushos.core.PhotoOwner(server.userId, ByteArray(32) { 1 }))
        server.renameAs(made.id, "IMG_1.jpg", mapOf(photoAttribute() to theirs), mime = "image/jpeg")
        vault.sync()
        assertEquals(theirs, vault.sealedPhoto(vault.item(made.id)!!))
        assertNull(vault.ownPhoto(vault.item(made.id)!!))
    }
}
