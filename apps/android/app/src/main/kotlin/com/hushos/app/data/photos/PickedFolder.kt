package com.hushos.app.data.photos

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import com.hushos.app.data.drive.ItemKind
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream

/* The phone's photos can't be read at all now: the person took the folder back, or its card is out. Says nothing of any photo. */
class PhotosClosed : IOException("HushOS can’t open the photos on this phone.")

/* The folder has the file and can't hand it over now: says nothing of what became of it. */
private class NotNow : IOException("HushOS can’t read this photo now.")

/* One file as the folder lists it: `modified` in milliseconds, null where the folder doesn't say. */
data class PickedPhoto(val photo: PhotoRef, val name: String, val mime: String, val size: Long?, val modified: Long?) {
    /* By what its app says, also of a kind HushOS has no player for: with videos off none goes. */
    val isVideo get() = mime.startsWith("video/", ignoreCase = true) || ItemKind.file(name, mime) == ItemKind.VIDEO
}

/*
 * The photos and videos in a folder the person picked with Android's own picker, and in the folders inside it: for that the app
 * needs no permission. Android hides no places there.
 *
 * What the folder calls a file is its path, name and all, and the phone's list keeps no names: so a photo goes by `keyed` of it,
 * and the folder is read once to know which is which. With the folder's app in it, for another app's folder may use the same path.
 * `turn`: which time it was picked (`BackupChoice.turns`). `besides`: folders inside it that are none of its own (`BackupChoice.besides`).
 */
class PickedFolder internal constructor(private val resolver: ContentResolver, private val tree: Uri, private val keyed: (String) -> String, private val turn: String? = null, private val besides: Set<String> = emptySet()) : PhotoLibrary {
    /* Paths aren't ids of the system's library, nor sizes and dates its marks: a phone that goes over to that one starts anew. */
    override val era = ERA
    override val source by lazy { keyed(tree.toString()) }
    override val picking by lazy { keyed("$tree $turn") }
    override val exact = false
    override fun whole() = true

    private val root = DocumentsContract.getTreeDocumentId(tree)
    @Volatile private var paths: Map<String, String>? = null
    /* Those the last listing left out because their files weren't whole yet. */
    @Volatile override var unlisted: List<PhotoRef> = emptyList()
        private set
    /* Each folder that was read, and its date just before. */
    @Volatile private var dates: Map<String, Long> = emptyMap()

    /*
     * All of them, as they are now. PhotosClosed rather than some of them: a folder that wasn't read to its end would show the
     * rest as gone from the phone. Left out as the phone's own gallery does: what is hidden, a file still being written among
     * them, and folders that say they aren't for it. One in two folders counts once.
     * `check`: asked before each folder and every so many files of one, and throws to stop.
     */
    fun photos(check: () -> Unit): List<PickedPhoto> {
        val found = ArrayList<PickedPhoto>()
        val known = HashMap<String, String>()
        val seen = hashSetOf(root)
        val folders = ArrayDeque(listOf(root))
        val dated = HashMap<String, Long>()
        date(root)?.let { dated[root] = it }
        while (folders.isNotEmpty()) {
            check()
            val folder = folders.removeFirst()
            val here = ArrayList<PickedPhoto>()
            val ids = HashMap<String, String>()
            val inside = ArrayList<String>()
            var hidden = false
            val rows = asked { resolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, folder), COLUMNS, null, null, null) } ?: throw PhotosClosed()
            rows.use {
                // A folder kept elsewhere may hand over what it has so far.
                if (it.unfinished()) throw PhotosClosed()
                var rowsRead = 0
                while (it.moveToNext()) {
                    if (++rowsRead % 500 == 0) check()
                    val id = it.getString(0) ?: continue
                    val name = it.getString(1) ?: continue
                    val mime = it.getString(2).orEmpty()
                    when {
                        name == ".nomedia" -> hidden = true
                        name.startsWith(".") -> {}
                        mime == Document.MIME_TYPE_DIR -> { inside += id; it.row().modified?.let { date -> dated[id] = date } }
                        mime.startsWith("image/") || mime.startsWith("video/") -> {
                            // Not whole yet: known, so that it isn't taken for a deleted one, and left out until it is.
                            val photo = keyed("photo ${DocumentsContract.buildDocumentUri(tree.authority, id)}")
                            val row = it.row()
                            ids[photo] = id
                            if (!row.partial) here += PickedPhoto(PhotoRef(photo), name, mime, row.size, row.modified)
                        }
                    }
                }
                // A long list comes in pieces, and one that can't be had looks like the end.
                if (rowsRead != it.count) throw PhotosClosed()
            }
            // The folder that was picked is meant, whatever it says of itself.
            if (hidden && folder != root) continue
            here.filterTo(found) { it.photo.id !in known }
            known += ids
            inside.filterTo(folders) { it !in besides && seen.add(it) }
        }
        paths = known
        dates = dated
        unlisted = (known.keys - found.mapTo(HashSet()) { it.photo.id }).map { PhotoRef(it) }
        return found
    }

    /*
     * Whether a photo came or went since `photos`, by the dates of the folders: a few questions, where listing them all is
     * thousands of rows. A folder that has no date never says so, and its new photos wait for the next pass.
     */
    fun changed(): Boolean = dates.any { (folder, was) -> date(folder).let { it != null && it != was } }
    private fun date(folder: String): Long? = try {
        asked { resolver.query(DocumentsContract.buildDocumentUriUsingTree(tree, folder), COLUMNS, null, null, null) }?.use { if (it.moveToFirst()) it.row().modified else null }
    } catch (_: RuntimeException) { null }

    override fun has(photo: PhotoRef) = paths?.containsKey(photo.id) == true

    /* Its size and date, or null where the folder gives only one of them, or can't say now: then it is read. */
    override fun mark(photo: PhotoRef): String? {
        val row = try { path(photo)?.let(::row) } catch (error: PhotosClosed) { throw error } catch (_: IOException) { null }
        return row?.takeUnless { it.partial }?.let { mark(it.size, it.modified) }
    }
    override fun markOf(listed: PickedPhoto) = mark(listed.size, listed.modified)
    private fun mark(size: Long?, modified: Long?) = size?.let { modified?.let { "$size $modified" } }

    override fun open(photo: PhotoRef): InputStream {
        val id = path(photo) ?: throw NoSuchPhoto()
        if ((row(id) ?: throw NoSuchPhoto()).partial) throw NotNow()
        // Listed and not opened: deleted this moment, or kept elsewhere and out of reach. Only its own row says which.
        return asked { resolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, id)) } ?: throw if (row(id) == null) NoSuchPhoto() else NotNow()
    }

    private fun path(photo: PhotoRef): String? {
        // A run has listed it by now, and asks before each photo it opens.
        if (paths == null) photos {}
        return paths!![photo.id]
    }

    /* What the folder says of one file now, null for one it doesn't have. NotNow where it gives no answer. */
    private fun row(id: String): Row? {
        val rows = try {
            resolver.query(DocumentsContract.buildDocumentUriUsingTree(tree, id), COLUMNS, null, null, null) ?: throw NotNow()
        } catch (_: SecurityException) { null } catch (_: IllegalArgumentException) { null }
        rows?.use {
            if (it.moveToFirst()) return it.row()
            if (it.count > 0 || it.unfinished()) throw NotNow()
        }
        // A file that is gone and a folder that can't be read look the same: so the folder itself is asked.
        val there = asked { resolver.query(DocumentsContract.buildDocumentUriUsingTree(tree, root), COLUMNS, null, null, null) }?.use { it.moveToFirst() }
        if (there == true) return null else throw PhotosClosed()
    }

    /* Android's own folders answer for a file that is gone with IllegalArgumentException, and for a grant that is with SecurityException. */
    private fun <T : Any> asked(body: () -> T?): T? = try { body() } catch (_: FileNotFoundException) { null } catch (_: SecurityException) { null } catch (_: IllegalArgumentException) { null }

    private class Row(val size: Long?, val modified: Long?, val partial: Boolean)

    private fun Cursor.row() = Row(said(3), said(4), !isNull(5) && getInt(5) and Document.FLAG_PARTIAL != 0)
    private fun Cursor.unfinished() = extras.getBoolean(DocumentsContract.EXTRA_LOADING) || extras.getString(DocumentsContract.EXTRA_ERROR) != null

    /* A number the folder doesn't know is missing, or 0. */
    private fun Cursor.said(column: Int): Long? = if (isNull(column)) null else getLong(column).takeIf { it > 0 }

    companion object {
        const val ERA = "picked-1"
        /*
         * Gives back every folder but these: Android keeps a folder open to the app for good otherwise, and lets it have only so
         * many. Nothing else in the app asks for one to keep.
         */
        fun release(context: Context, but: Collection<Uri>) {
            for (one in context.contentResolver.persistedUriPermissions) if (one.uri !in but && DocumentsContract.isTreeUri(one.uri)) {
                // Its app may be gone, and the folder with it.
                try { context.contentResolver.releasePersistableUriPermission(one.uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) } catch (_: SecurityException) {}
            }
        }
        private val COLUMNS = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS)
    }
}
