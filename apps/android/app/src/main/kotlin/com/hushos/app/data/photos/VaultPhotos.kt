package com.hushos.app.data.photos

import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.liveRule
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.core.BackupState
import com.hushos.core.PhotoDue
import com.hushos.core.PhotoIndex
import com.hushos.core.PhotoOwner
import com.hushos.core.PhotoRow
import com.hushos.core.PhotoValue
import com.hushos.core.photoAttribute
import com.hushos.core.photoIndex
import kotlinx.coroutines.CoroutineScope
import org.json.JSONArray
import java.io.File
import java.time.Instant

/*
 * What the photos' keeper (`PhotoKeeper`) asks of the vault: the catalogue's files as the core's index takes them, a few
 * hundred at a time, and what their `photo` values open with. This account's own drive alone. The catalogue decides what is
 * there: nothing is asked of the server but the backup record, for the folders photos are backed up to.
 */
internal class PhotoRows(val rows: List<PhotoRow>, val gone: List<String>)
internal class PhotoValues(val values: List<PhotoValue>, val gone: List<String>)

/* What the vault holds for the photos. */
internal class PhotosHere {
    val news = PhotoNews()
    val name = photoAttribute()
    @Volatile var keeper: PhotoKeeper? = null
    /* The folders the account's devices back up to, once known. */
    @Volatile var backedUp: Set<String>? = null
}

/* Another number since: the drive was refused, or what is kept let go of, and what was read before counts for nothing. */
internal val Vault.photoLife: Int get() = mirror.refusals + PhotoFile.lives(photoFolder)
private val Vault.photoFolder get() = File(context.noBackupFilesDir, PhotoFile.DIR)
private val Vault.photosOnKey get() = "photos-on:${api.session.userId}"
private val Vault.backedUpKey get() = "photo-folders:${api.session.userId}"

/* What keeps this account's photos, while the server has Photos switched on (`keepPhotos`). */
val Vault.photoKeeper: PhotoKeeper? get() = photos.keeper

/*
 * Keeps this account's photos in step from now on, in `scope`, where the server has Photos switched on: what it said last until
 * it answers, so they are there without a network too. Where it hasn't, there is no keeper, and nothing is kept. Throws where
 * the server didn't answer: ask again. Off the main thread.
 */
fun Vault.keepPhotos(scope: CoroutineScope) {
    if (mirror.document(photosOnKey) == "true") beginPhotos(scope)
    val on = api.photosOn()
    keepDocument(photosOnKey, on.toString())
    if (on) beginPhotos(scope) else endPhotos()
}

private fun Vault.beginPhotos(scope: CoroutineScope) {
    val space = workspaceId
    synchronized(photos) {
        if (photos.keeper != null) return
        PhotoKeeper(space, this).also(::begin)
    }.start(scope)
}

internal fun Vault.begin(keeper: PhotoKeeper) {
    photos.keeper = keeper
    nodes.onOwnRow = photos.news::row
    photos.news.listen(keeper::hear)
}

private fun Vault.endPhotos() {
    closePhotos()
    PhotoFile.letGo(photoFolder)
}

/* The session's end here, or another vault's turn: nothing keeps them any more. What was kept stays until the account is wiped. */
internal fun Vault.closePhotos() {
    synchronized(photos) {
        photos.keeper?.stop()
        photos.keeper = null
        nodes.onOwnRow = null
        photos.news.listen(null)
    }
}

/* The drive was refused: its photos go with the rest of its copy, from the disk too, and the keeper begins again. */
internal fun Vault.forgetPhotos() {
    dropPhotoIndex()
    photos.news.everything()
}

/* Whether none is left on the disk. What is still to be written of the one there was, isn't. */
internal fun Vault.dropPhotoIndex(): Boolean = PhotoFile.letGo(photoFolder)

/* The keeper's index: as this phone kept it, or an empty one. Throws where that can't be told just now. */
internal fun Vault.openPhotoIndex(space: String): Pair<PhotoIndex, PhotoFile> {
    val file = PhotoFile(photoFolder, space)
    // After the file: a sign-out either moved this first, or finds what is written from here refused.
    if (api.session.generation != Reservations.generation) throw NotAuthenticated()
    return photoIndex(PhotoOwner(api.session.userId, unlockAccount()), space, file.read()) to file
}

/* The own workspace, while the catalogue can say everything that is in it: not while it is built, nor since the drive was refused. */
private fun Vault.photoSpace(life: Int): String? = ownWorkspaceId?.takeIf { catalogueState == CatalogueState.READY && catalogueWhole && photoLife == life }

/* What changed since it was last asked; null while the catalogue can't say it all. It says so once it can, as news of everything. */
internal fun Vault.takePhotoNews(life: Int): PhotoNews.Changed? = photoSpace(life)?.let { photos.news.take() }

/* Every file the tree has: walked a few hundred at a time (`photoRows`). Null while it can't be told. */
internal fun Vault.photoFiles(life: Int): List<String>? {
    val space = photoSpace(life) ?: return null
    return nodes.rowsIn(space).mapNotNull { if (it.isFolder) null else it.id }
}

/* As `ids` stand now: the files among them, and what isn't there to be seen any more. A row that waits to be opened is neither. */
internal fun Vault.photoRows(ids: List<String>, life: Int): PhotoRows? {
    val look = PhotoLook(this, photoSpace(life) ?: return null)
    val rows = ArrayList<PhotoRow>()
    val gone = ArrayList<String>()
    for (id in ids) look.at(id, gone)?.let(look::row)?.let(rows::add)
    // Withdrawn, or begun again, meanwhile: what was missing isn't gone.
    return photoSpace(life)?.let { PhotoRows(rows, gone) }
}

/* What the index asked for next, with the keys of their contents. */
internal fun Vault.photoValues(due: List<PhotoDue>, life: Int): PhotoValues? {
    val look = PhotoLook(this, photoSpace(life) ?: return null)
    val values = ArrayList<PhotoValue>()
    val gone = ArrayList<String>()
    for ((id, turn) in due) {
        val item = look.at(id, gone) ?: continue
        // Without a value now: it changed, and its row is on its way.
        val value = item.metadata.attributes[photos.name] ?: continue
        val row = look.row(item) ?: continue
        val key = try { openVersion(item).content.key } catch (error: Exception) { error.rethrowIfCancelled(); null }
        values.add(PhotoValue(turn, row, item.node.currentVersion!!.objectId, value, key))
    }
    return photoSpace(life)?.let { PhotoValues(values, gone) }
}

/* One look at some of the tree: what it found of a folder holds for all it is asked. */
private class PhotoLook(private val vault: Vault, private val space: String) {
    private val live = vault.liveRule(space)
    private val folders = vault.backupFolders()
    private val backedUp = HashMap<String, Boolean>()

    /* The row as it stands, where it can be seen; named in `gone` where it can't any more. */
    fun at(id: String, gone: MutableList<String>): Opened? {
        val row = vault.nodes.row(space, id)
        if (row != null && live(row)) return row
        // One that doesn't open is no photo. One only dropped to be read again is heard of when it is.
        if (row != null || vault.nodes.unread(space, id) != null || vault.removed(space, id) || !vault.catalogueParents.containsKey(id)) gone.add(id)
        return null
    }

    fun row(item: Opened): PhotoRow? {
        val version = item.node.currentVersion ?: return null
        val folder = item.node.parentId ?: return null
        if (item.isFolder) return null
        // Never the row's own time, which a move changes too.
        val changed = listOf(item.metadata.modified, version.createdAt, version.readyAt, item.node.createdAt)
            .firstNotNullOfOrNull { at -> at?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } } ?: 0L
        return PhotoRow(
            id = item.id, versionId = version.id, detailsVersion = item.node.metadataVersion.coerceAtMost(UInt.MAX_VALUE.toULong()).toUInt(),
            name = item.name, mime = item.metadata.mime, folderId = folder, backedUp = isBackedUp(folder), changedAt = changed,
            thumbnail = item.hasPicture, hasValue = vault.photos.name in item.metadata.attributes,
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
internal fun Vault.lookAtBackupFolders() {
    val now = try { foldersBackedUpTo() } catch (error: Exception) { error.rethrowIfCancelled(); null }
    if (now == null || now == backupFolders()) return
    photos.backedUp = now
    // Kept, or every start would let go of those pictures and take them in again.
    keepDocument(backedUpKey, JSONArray(now.sorted()).toString())
    photos.news.everything()
}

private fun Vault.backupFolders(): Set<String> = photos.backedUp ?: (mirror.document(backedUpKey)?.let { text ->
    runCatching { JSONArray(text).let { all -> (0 until all.length()).mapTo(HashSet(), all::getString) } }.getOrNull()
} ?: emptySet<String>()).also { photos.backedUp = it }

/* Every device's folders, this drive's own; none where nothing was ever backed up. Null while the record can't be gone by. */
private fun Vault.foldersBackedUpTo(): Set<String>? {
    val reading = backup.read()
    return when (reading.state()) {
        BackupState.NEW -> emptySet()
        BackupState.READY -> reading.devices().flatMapTo(HashSet()) { device -> device.to.map { it.folder.lowercase() } }
        else -> null
    }
}
