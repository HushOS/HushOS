package com.hushos.app.foreign

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.transfers.EntryStream
import com.hushos.app.data.vault.EditSessionSave
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.ownPhoto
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
            assertEquals(name, made.metadata.attributes[photoAttribute()]!!.length, other.metadata.attributes[photoAttribute()]?.length)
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

        // A session's later save brings none.
        val current = server.node(g).version!!.id
        vault.uploadResult("later".toByteArray(), item.name, "image/jpeg", server.root, saved, current, copy = null, editSession = EditSessionSave("session-1", current))
        assertEquals(1, server.completedNames.size)
        assertEquals(version + 1, server.node(g).metadataVersion)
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
        assertNull(vault.ownPhoto(made.copy(metadata = made.metadata.copy(attributes = made.metadata.attributes + (photoAttribute() to theirs)))))
        assertTrue(server.record(made.id).attributes.containsKey(photoAttribute()))
    }
}
