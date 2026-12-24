package com.hushos.app.data.photos

import android.content.ContentResolver
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream

/* The phone's photos can't be read at all now: the person took the folder back, or its card is out. Says nothing of any photo. */
class PhotosClosed : IOException("HushOS can’t open the photos on this phone.")

/* One file as the folder lists it: `modified` in milliseconds, null where the folder doesn't say. */
data class PickedPhoto(val photo: PhotoRef, val name: String, val mime: String, val size: Long?, val modified: Long?)

/*
 * The photos and videos in a folder the person picked with Android's own picker, and in the folders inside it: for that the app
 * needs no permission. Android hides no places there.
 *
 * What the folder calls a file is its path, name and all, and the phone's list keeps no names: so a photo goes by `keyed` of it,
 * and the folder is read once to know which is which.
 */
class PickedFolder internal constructor(private val resolver: ContentResolver, private val tree: Uri, private val keyed: (String) -> String) : PhotoLibrary {
    /* Paths aren't ids of the system's library, nor sizes and dates its marks: a phone that goes over to that one starts anew. */
    override val era = "picked-1"
    override val exact = false
    override fun whole() = true

    private val root = DocumentsContract.getTreeDocumentId(tree)
    @Volatile private var paths: Map<String, String>? = null

    /*
     * All of them, as they are now. PhotosClosed rather than some of them: a folder that wasn't read to its end would show the
     * rest as gone from the phone. Left out as the phone's own gallery does: what is hidden, a file still being written among
     * them, and folders that say they aren't for it.
     */
    fun photos(check: () -> Unit = {}): List<PickedPhoto> {
        val found = ArrayList<PickedPhoto>()
        val known = HashMap<String, String>()
        val seen = hashSetOf(root)
        val folders = ArrayDeque(listOf(root))
        while (folders.isNotEmpty()) {
            check()
            val folder = folders.removeFirst()
            val here = ArrayList<PickedPhoto>()
            val inside = ArrayList<String>()
            var hidden = false
            val rows = asked { resolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, folder), COLUMNS, null, null, null) } ?: throw PhotosClosed()
            rows.use {
                // A folder kept elsewhere may hand over what it has so far.
                if (it.extras.getBoolean(DocumentsContract.EXTRA_LOADING) || it.extras.getString(DocumentsContract.EXTRA_ERROR) != null) throw PhotosClosed()
                while (it.moveToNext()) {
                    val id = it.getString(0) ?: continue
                    val name = it.getString(1) ?: continue
                    val mime = it.getString(2).orEmpty()
                    when {
                        name == ".nomedia" -> hidden = true
                        name.startsWith(".") -> {}
                        mime == Document.MIME_TYPE_DIR -> inside += id
                        mime.startsWith("image/") || mime.startsWith("video/") -> {
                            val photo = keyed("photo $id")
                            known[photo] = id
                            here += PickedPhoto(PhotoRef(photo), name, mime, it.said(3), it.said(4))
                        }
                    }
                }
            }
            // The folder that was picked is meant, whatever it says of itself.
            if (hidden && folder != root) continue
            found += here
            inside.filterTo(folders) { seen.add(it) }
        }
        paths = known
        return found
    }

    /* Its size and date, or null where the folder gives only one of them. */
    override fun mark(photo: PhotoRef): String? = path(photo)?.let { id ->
        row(id) { rows -> rows.said(3)?.let { size -> rows.said(4)?.let { "$size $it" } } }
    }

    override fun open(photo: PhotoRef): InputStream {
        val id = path(photo) ?: throw NoSuchPhoto()
        return one { resolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, id)) } ?: throw NoSuchPhoto()
    }

    private fun path(photo: PhotoRef): String? {
        if (paths == null) photos()
        return paths!![photo.id]
    }

    /* What the folder says of one file now, null for one it doesn't have. */
    private fun <T> row(id: String, body: (Cursor) -> T?): T? =
        one { resolver.query(DocumentsContract.buildDocumentUriUsingTree(tree, id), COLUMNS, null, null, null) }?.use { if (it.moveToFirst()) body(it) else null }

    /* A file that is gone and a folder that can't be read look the same: where one gives nothing, the folder itself is asked. */
    private fun <T : Any> one(body: () -> T?): T? = asked(body) ?: run {
        val there = asked { resolver.query(DocumentsContract.buildDocumentUriUsingTree(tree, root), COLUMNS, null, null, null) }?.use { it.moveToFirst() }
        if (there == true) null else throw PhotosClosed()
    }

    /* Android's own folders answer for a file that is gone with IllegalArgumentException, and for a grant that is with SecurityException. */
    private fun <T : Any> asked(body: () -> T?): T? = try { body() } catch (_: FileNotFoundException) { null } catch (_: SecurityException) { null } catch (_: IllegalArgumentException) { null }

    /* A number the folder doesn't know is missing, or 0. */
    private fun Cursor.said(column: Int): Long? = if (isNull(column)) null else getLong(column).takeIf { it > 0 }

    companion object {
        private val COLUMNS = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED)
    }
}
