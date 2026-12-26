package com.hushos.app.data.photos

import android.database.sqlite.SQLiteException
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.RowUnread
import com.hushos.app.data.drive.atHand
import com.hushos.app.data.drive.liveRule
import com.hushos.app.data.drive.millisOf
import com.hushos.app.data.drive.whole
import com.hushos.app.data.drive.wholeOrNull
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.PHOTO
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.sealedPhoto
import com.hushos.core.Photo
import com.hushos.core.PhotoDue
import com.hushos.core.PhotoIndex
import com.hushos.core.PhotoOwner
import com.hushos.core.PhotoRow
import com.hushos.core.PhotoValue
import com.hushos.core.photoIndex
import kotlinx.coroutines.CoroutineScope
import org.json.JSONArray

/*
 * What the photos' keeper (`PhotoKeeper`) asks of the vault: the catalogue's files as the core's index takes them, a few
 * hundred at a time, and what their `photo` values open with. This account's own drive alone. The catalogue decides what is
 * there: nothing is asked of the server but the backup record, for the folders photos are backed up to.
 */
/* `away`: some of them wait to be opened again, and nothing was said of those. */
internal class PhotoRows(val rows: List<PhotoRow>, val gone: List<String>, val away: Boolean)
/* `left`: nothing can be said of these just now. */
internal class PhotoValues(val values: List<PhotoValue>, val gone: List<String>, val left: List<String>)

/* What the vault holds for the photos. */
internal class PhotosHere {
    val news = PhotoNews()
    @Volatile var keeper: PhotoKeeper? = null
    /* The folders the account's devices back up to, once known. */
    @Volatile var backedUp: Set<String>? = null
}

/* Another number since: the drive was refused, by whichever vault heard it, and what was read before counts for nothing. */
internal val Vault.photoLife: Int get() = mirror.refusals

/* An index opened; `life`: `photoLife` from before it was. */
internal class PhotoBook(val space: String, val index: PhotoIndex, val life: Int) {
    /* What of it is on the disk. */
    @Volatile var kept: ULong = index.progress().revision
}

private val Vault.photosOnKey get() = "photos-on:${api.session.userId}"
private val Vault.backedUpKey get() = Mirror.photoFoldersKey(api.session.userId)

/* What keeps this account's photos, while the server has Photos switched on (`keepPhotos`). */
val Vault.photoKeeper: PhotoKeeper? get() = photos.keeper

/*
 * Keeps this account's photos in step from now on, in `scope`, where the server has Photos switched on: what it said last until
 * it answers, so they are there without a network too. Where it hasn't, there is no keeper, and nothing is kept. Throws where
 * the server didn't answer: ask again. Off the main thread.
 */
fun Vault.keepPhotos(scope: CoroutineScope) {
    keptPhotos(scope)
    val on = api.photosOn()
    if (!on) closePhotos()
    // Written first, or the keeper couldn't keep what it reads; that it couldn't be is said once there is a keeper.
    val written = runCatching { mirror.putPhotos(on, photosOnKey) }
    if (on) beginPhotos(scope)
    written.getOrThrow()
}

/* The first half of it, with nothing asked of the server: as it said last. */
internal fun Vault.keptPhotos(scope: CoroutineScope) {
    if (mirror.document(photosOnKey) == "true") beginPhotos(scope)
}

private fun Vault.beginPhotos(scope: CoroutineScope) {
    val space = workspaceId
    synchronized(photos) {
        if (photos.keeper != null) return
        // Under the lock a session's end takes too: it comes before, or stops this one.
        standing()
        PhotoKeeper(space, this).also(::begin)
    }.start(scope)
}

internal fun Vault.begin(keeper: PhotoKeeper) {
    photos.keeper = keeper
    nodes.onOwnRow = photos.news::row
    photos.news.listen(keeper::hear)
}

/* The session's end (`letGo`), another vault's turn, or Photos switched off: nothing keeps them any more. The disk isn't touched. */
internal fun Vault.closePhotos() {
    synchronized(photos) {
        photos.keeper?.stop()
        photos.keeper = null
        nodes.onOwnRow = null
        photos.news.listen(null)
        photos.backedUp = null
    }
}

/*
 * The index of the drive this vault has open, or of `last` while it has none: as this phone kept it, or an empty one. Throws
 * where that can't be told just now, and while a refused drive's copy is still on the disk.
 */
internal fun Vault.openPhotoIndex(last: String): PhotoBook {
    standing()
    if (!refusedCopyGone()) throw SQLiteException("a refused drive is still on disk")
    // The refusals first: one heard after this has moved them, and nothing is written behind it.
    val life = photoLife
    val space = ownWorkspaceId ?: last
    // As the disk has them: they went from there with the index.
    photos.backedUp = null
    return PhotoBook(space, photoIndex(PhotoOwner(api.session.userId, unlockAccount()), space, mirror.photoIndex(space)), life)
}

/* Whether it was kept; `Mirror.keepPhotoIndex` says when it isn't. */
internal fun Vault.keepPhotoIndex(book: PhotoBook, sealed: ByteArray): Boolean = try {
    mirror.keepPhotoIndex(book.space, sealed, photosOnKey, book.life)
} catch (error: Exception) {
    // The disk, a refusal, or the session's end.
    error.rethrowIfCancelled()
    false
}

/* Whether `book` is of the drive there is: not once it was refused, nor once this vault has another one open. */
internal fun Vault.isOpen(book: PhotoBook): Boolean = photoLife == book.life && ownWorkspaceId.let { it == null || it.equals(book.space, ignoreCase = true) }

/*
 * The book's own workspace, while the catalogue can say everything that is in it: not while it is built, nor one from before the
 * drive was refused, whichever vault heard that.
 */
private fun Vault.photoSpace(book: PhotoBook): String? = ownWorkspaceId?.takeIf {
    catalogueState == CatalogueState.READY && catalogueWhole && rowsMissed.isEmpty() && catalogueUnder == book.life && isOpen(book)
}

/* Whether a walk under way named all there is. */
internal fun Vault.photosStand(book: PhotoBook): Boolean = photoSpace(book) != null

/*
 * A photo's own row, for whatever is done with it: its picture, opening it. The index is only a copy, so it is the tree that says
 * whether it is still there. `Gone`: not there as it was drawn, in the Trash or replaced by another version. `Unread`: its row
 * isn't open yet, and it may be asked for again.
 */
sealed interface PhotoRowNow {
    class There(val item: Opened) : PhotoRowNow
    data object Gone : PhotoRowNow
    data object Unread : PhotoRowNow
}

/* `version`: the one it was drawn with. Null takes whichever it has: an open photo's neighbours are looked at as they are now. */
fun Vault.photo(id: String, version: String?): PhotoRowNow {
    val space = photoRowsOf() ?: return PhotoRowNow.Unread
    val item = liveItem(id, space)
    return when {
        // It doesn't open, or hasn't yet; what is said of nothing else is that it left.
        item == null -> if (holds(id, space) || removed(space, id)) PhotoRowNow.Gone else PhotoRowNow.Unread
        version != null && item.node.currentVersion?.id != version -> PhotoRowNow.Gone
        else -> PhotoRowNow.There(item)
    }
}

/*
 * The workspace whose rows a photo is looked for in: the account's own, and none from before the drive was refused, whichever
 * vault heard that. Before the catalogue was built the rows are this phone's copy, as old as the index that names them.
 */
private fun Vault.photoRowsOf(): String? {
    standing()
    val life = photoLife
    val stands = if (catalogueUnder == -1) photos.keeper?.life == life else catalogueUnder == life
    return ownWorkspaceId?.takeIf { stands }
}

/* What changed since it was last asked; null while the catalogue can't say it all. It says so once it can, as news of everything. */
internal fun Vault.takePhotoNews(book: PhotoBook, keeper: PhotoKeeper?): PhotoNews.Changed? = photoSpace(book)?.let {
    // One that was stopped while it was about to ask would take the next one's news with it.
    synchronized(photos) { if (photos.keeper === keeper) photos.news.take() else null }
}

/*
 * Every file the tree has: walked a few hundred at a time (`photoRows`). Null while it can't be told. With them what stands in the
 * tree while its row was dropped to be read again: a walk that didn't name it would drop its photo.
 */
internal fun Vault.photoFiles(book: PhotoBook): List<String>? {
    val space = photoSpace(book) ?: return null
    val files = nodes.rowsIn(space).mapNotNullTo(ArrayList()) { if (it.isFolder) null else it.id }
    for (inside in catalogueChildren.values) for (id in inside) if (nodes.row(space, id) == null) files.add(id)
    return files
}

/* As `ids` stand now: the files among them, and what isn't there to be seen any more. A row that waits to be opened is neither. */
internal fun Vault.photoRows(ids: List<String>, book: PhotoBook): PhotoRows? {
    val look = PhotoLook(this, photoSpace(book) ?: return null)
    val rows = ArrayList<PhotoRow>()
    val gone = ArrayList<String>()
    for (id in ids) look.at(id, gone)?.let(look::row)?.let(rows::add)
    // Withdrawn, or begun again, meanwhile: what was missing isn't gone.
    return photoSpace(book)?.let { PhotoRows(rows, gone, look.away) }
}

/* What the index asked for next, with the keys of their contents. */
internal fun Vault.photoValues(due: List<PhotoDue>, book: PhotoBook): PhotoValues? {
    val look = PhotoLook(this, photoSpace(book) ?: return null)
    val values = ArrayList<PhotoValue>()
    val gone = ArrayList<String>()
    val there = due.mapNotNull { ask -> look.at(ask.id, gone)?.let { ask.turn to it } }
    // A version that another row has the envelope of is read by itself. One whose envelopes can't be read back just now is asked for again: without its key it would count as damaged.
    for ((ask, node) in there.zip(there.map { (_, item) -> item.node }.whole())) {
        val item = ask.second.copy(node = (if (node?.atHand == false) node.wholeOrNull() else node) ?: continue)
        // Without a value now: it changed, and its row is on its way.
        val value = try { sealedPhoto(item) } catch (_: RowUnread) { null } ?: continue
        val row = look.row(item) ?: continue
        val key = try { openVersion(item).content.key } catch (error: Exception) { error.rethrowIfCancelled(); null }
        values.add(PhotoValue(ask.first, row, item.node.currentVersion!!.objectId, value, key))
    }
    val read = values.mapTo(HashSet()) { it.turn }
    return photoSpace(book)?.let { PhotoValues(values, gone, due.mapNotNull { ask -> ask.id.takeIf { ask.turn !in read && it !in gone } }) }
}

/* One look at some of the tree: what it found of a folder holds for all it is asked. */
private class PhotoLook(private val vault: Vault, private val space: String) {
    private val live = vault.liveRule(space)
    private val folders = vault.backupFolders()
    private val backedUp = HashMap<String, Boolean>()
    /* Something asked for was only dropped to be read again. */
    var away = false

    /* The row as it stands, where it can be seen; named in `gone` where it can't any more. */
    fun at(id: String, gone: MutableList<String>): Opened? {
        val row = vault.nodes.row(space, id)
        if (row != null && live(row)) return row
        // One that doesn't open is no photo. One only dropped to be read again is heard of when it is.
        if (row != null || vault.nodes.unread(space, id) != null || vault.removed(space, id) || !vault.catalogueParents.containsKey(id)) gone.add(id) else away = true
        return null
    }

    fun row(item: Opened): PhotoRow? {
        val version = item.node.currentVersion ?: return null
        val folder = item.node.parentId ?: return null
        if (item.isFolder) return null
        // Never the row's own time, which a move changes too.
        val changed = item.metadata.modified?.let(::millisOf) ?: version.createdMillis ?: version.readyMillis ?: item.node.createdMillis ?: 0L
        return PhotoRow(
            id = item.id, versionId = version.id, detailsVersion = item.node.metadataVersion.coerceAtMost(UInt.MAX_VALUE.toULong()).toUInt(),
            name = item.name, mime = item.metadata.mime, folderId = folder, backedUp = isBackedUp(folder), changedAt = changed,
            thumbnail = item.hasPicture, hasValue = PHOTO in item.metadata.attributes,
        )
    }

    /* Whether `folder` is one photos are backed up to, or stands in one at any depth. */
    private fun isBackedUp(folder: String): Boolean {
        if (folders.isEmpty()) return false
        val path = ArrayList<String>()
        var at: String? = folder
        var found = false
        while (at != null && path.size < 256) {
            val known = backedUp[at]
            if (known != null) { found = known; break }
            path.add(at)
            if (at.lowercase() in folders) { found = true; break }
            at = vault.nodes.row(space, at)?.node?.parentId ?: vault.catalogueParents[at]
        }
        for (id in path) backedUp[id] = found
        return found
    }
}

/*
 * Which folders the account's devices back up to, asked again: a picture without a date of its own counts as a photo there.
 * While the record can't be read, or can't be gone by, what was known stays. Another answer is news of the whole tree.
 */
internal fun Vault.lookAtBackupFolders(book: PhotoBook) {
    val now = try { backup.folders() } catch (error: Exception) { error.rethrowIfCancelled(); null }
    if (now == null || now == backupFolders()) return
    // Kept, or every start would let go of those pictures and take them in again. Not once the index itself wouldn't be: refused, or Photos switched off meanwhile.
    val stands = try {
        mirror.keepPhotoFolders(backedUpKey, JSONArray(now.sorted()).toString(), photosOnKey, book.life)
    } catch (_: SQLiteException) {
        true
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        false
    }
    if (!stands) return
    synchronized(photos) { if (photos.keeper != null) photos.backedUp = now else return }
    photos.news.everything()
}

private fun Vault.backupFolders(): Set<String> = photos.backedUp ?: (mirror.document(backedUpKey)?.let { text ->
    runCatching { JSONArray(text).let { all -> (0 until all.length()).mapTo(HashSet(), all::getString) } }.getOrNull()
} ?: emptySet<String>()).also { photos.backedUp = it }
