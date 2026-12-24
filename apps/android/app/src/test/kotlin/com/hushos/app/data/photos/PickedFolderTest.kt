package com.hushos.app.data.photos

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/* A folder picked with Android's picker (PickedFolder), over a provider that answers as Android's own does for its storage. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PickedFolderTest {
    class Storage : ContentProvider() {
        class Entry(val folder: String?, val mime: String, var bytes: String, var size: Long?, var modified: Long?)
        val entries = LinkedHashMap<String, Entry>()
        var granted = true
        val extras = Bundle()

        private fun found(id: String): Entry {
            if (!granted) throw SecurityException("No grant.")
            return entries[id] ?: throw IllegalArgumentException("Failed to determine if $id is child: FileNotFoundException")
        }
        override fun query(uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, sort: String?): Cursor {
            val id = DocumentsContract.getDocumentId(uri)
            found(id)
            val rows = if (uri.lastPathSegment == "children") entries.filterValues { it.folder == id } else entries.filterKeys { it == id }
            return MatrixCursor(projection!!).apply {
                extras = this@Storage.extras
                for ((its, entry) in rows) addRow(projection.map {
                    when (it) {
                        Document.COLUMN_DOCUMENT_ID -> its
                        Document.COLUMN_DISPLAY_NAME -> its.substringAfterLast('/')
                        Document.COLUMN_MIME_TYPE -> entry.mime
                        Document.COLUMN_SIZE -> entry.size
                        else -> entry.modified
                    }
                })
            }
        }
        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
            val bytes = found(DocumentsContract.getDocumentId(uri)).bytes
            val file = File.createTempFile("picked", null).apply { writeText(bytes); deleteOnExit() }
            return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        }
        override fun onCreate() = true
        override fun getType(uri: Uri) = null
        override fun insert(uri: Uri, values: ContentValues?) = null
        override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0
    }

    private lateinit var storage: Storage
    private val camera = "primary:DCIM/Camera"

    @Before
    fun pick() {
        storage = Robolectric.buildContentProvider(Storage::class.java).create("photos.test").get()
        folder(camera, null)
    }

    private fun folder(id: String, within: String?) { storage.entries[id] = Storage.Entry(within, Document.MIME_TYPE_DIR, "", null, 1) }
    private fun file(id: String, mime: String = "image/jpeg", size: Long? = 5, modified: Long? = 7) {
        storage.entries[id] = Storage.Entry(id.substringBeforeLast('/'), mime, "bytes of $id", size, modified)
    }
    private fun picked(keyed: (String) -> String = { it.reversed() }) =
        PickedFolder(RuntimeEnvironment.getApplication().contentResolver, DocumentsContract.buildTreeDocumentUri("photos.test", camera), keyed)
    private fun names() = picked().photos().map { it.name }

    @Test
    fun photosAndVideosOfTheFolderAndThoseInItAreFoundAndNothingHiddenIs() {
        file("$camera/.nomedia", "application/octet-stream")
        file("$camera/IMG_1.jpg")
        file("$camera/VID_1.mp4", "video/mp4")
        file("$camera/note.pdf", "application/pdf")
        file("$camera/.pending-170-IMG_2.jpg")
        folder("$camera/Burst", camera)
        file("$camera/Burst/IMG_3.jpg")
        folder("$camera/.thumbnails", camera)
        file("$camera/.thumbnails/IMG_1.jpg")
        folder("$camera/Private", camera)
        file("$camera/Private/IMG_4.jpg")
        file("$camera/Private/.nomedia", "application/octet-stream")
        folder("$camera/Private/More", "$camera/Private")
        file("$camera/Private/More/IMG_5.jpg")
        assertEquals(listOf("IMG_1.jpg", "VID_1.mp4", "IMG_3.jpg"), names())
    }

    /* The phone's list keeps the id: what the folder calls the file is its name. */
    @Test
    fun aPhotoGoesByAnIdThatIsntItsName() {
        file("$camera/Anna in hospital.jpg")
        val asked = ArrayList<String>()
        val folder = picked { asked += it; "k${asked.size}" }
        val photo = folder.photos().single().photo
        assertEquals(PhotoRef("k1"), photo)
        assertTrue(asked.single().endsWith("$camera/Anna in hospital.jpg"))
        assertEquals("bytes of $camera/Anna in hospital.jpg", folder.open(photo).use { String(it.readBytes()) })
    }

    @Test
    fun theMarkMovesWithTheSizeAndWithTheDateAndIsNoneWithoutBoth() {
        file("$camera/IMG_1.jpg")
        val folder = picked()
        val photo = folder.photos().single().photo
        val entry = storage.entries.getValue("$camera/IMG_1.jpg")
        val marks = arrayListOf(folder.mark(photo)!!)
        entry.size = 6
        marks += folder.mark(photo)!!
        entry.modified = 8
        marks += folder.mark(photo)!!
        // Not one number run into the other.
        entry.size = 68
        marks += folder.mark(photo)!!
        entry.size = 6; entry.modified = 88
        marks += folder.mark(photo)!!
        assertEquals(5, marks.toSet().size)
        entry.size = null
        assertNull(folder.mark(photo))
        entry.size = 6; entry.modified = 0
        assertNull(folder.mark(photo))
        assertFalse(folder.exact)
    }

    /* A new process has the phone's list and asks whether a photo is still here before it has looked at the folder. */
    @Test
    fun aPhotoFromTheListIsKnownAgain() {
        file("$camera/IMG_1.jpg")
        val photo = picked().photos().single().photo
        assertEquals("5 7", picked().mark(photo))
        for (gone in listOf(PhotoRef("another"), photo.also { storage.entries.remove("$camera/IMG_1.jpg") })) {
            assertNull(picked().mark(gone))
            assertThrows(NoSuchPhoto::class.java) { picked().open(gone) }
        }
    }

    /* Taken for "every photo was deleted", the phone would say so of all of them. */
    @Test
    fun aFolderThatCantBeReadIsntAnEmptyOne() {
        file("$camera/IMG_1.jpg")
        val folder = picked()
        val photo = folder.photos().single().photo
        val gone = PhotoRef("$camera/IMG_1.jpg")
        for (closed in listOf({ storage.granted = false }, { storage.granted = true; storage.entries.remove(camera); Unit })) {
            closed()
            assertThrows(PhotosClosed::class.java) { folder.photos() }
            assertThrows(PhotosClosed::class.java) { picked().mark(gone) }
            storage.entries.remove("$camera/IMG_1.jpg")
            assertThrows(PhotosClosed::class.java) { folder.mark(photo) }
            assertThrows(PhotosClosed::class.java) { folder.open(photo) }
        }
    }

    @Test
    fun aPhotoDeletedSinceTheLookIsGoneAndTheRestStays() {
        file("$camera/IMG_1.jpg")
        file("$camera/IMG_2.jpg")
        val folder = picked()
        val (first, second) = folder.photos().map { it.photo }
        storage.entries.remove("$camera/IMG_1.jpg")
        assertNull(folder.mark(first))
        assertThrows(NoSuchPhoto::class.java) { folder.open(first) }
        assertEquals("5 7", folder.mark(second))
    }

    /* Part of a folder would make the rest look deleted. */
    @Test
    fun aFolderInsideThatCantBeReadStopsTheLook() {
        file("$camera/IMG_1.jpg")
        folder("$camera/Burst", camera)
        val listed = storage.entries
        val folder = PickedFolder(RuntimeEnvironment.getApplication().contentResolver, DocumentsContract.buildTreeDocumentUri("photos.test", camera)) { it }
        var looked = 0
        for (said in listOf<(Bundle) -> Unit>({ it.putBoolean(DocumentsContract.EXTRA_LOADING, true) }, { it.putString(DocumentsContract.EXTRA_ERROR, "Offline") })) {
            storage.extras.clear()
            said(storage.extras)
            assertThrows(PhotosClosed::class.java) { folder.photos() }
        }
        storage.extras.clear()
        assertEquals(1, folder.photos().size)
        assertThrows(PhotosClosed::class.java) { folder.photos { if (++looked == 2) listed.remove("$camera/Burst") } }
    }
}
