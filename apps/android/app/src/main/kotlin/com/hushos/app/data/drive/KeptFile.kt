package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.transfers.ArchiveWords
import com.hushos.app.data.transfers.ImagesPdf
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.attempt
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.requireFamilyEpoch
import com.hushos.core.CoreException
import com.hushos.core.FetchException
import com.hushos.core.LocalSource
import com.hushos.core.PhotoInfo
import com.hushos.core.RunControl
import com.hushos.core.VersionReader
import com.hushos.core.ZipArchiveSession
import com.hushos.core.photoInfo
import com.hushos.core.photoInfoLocal
import java.io.File
import java.io.IOException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/*
 * A file kept on this phone, for whoever reads it: sealed (KeptStore), and opened piece by piece into memory, or readable, as an
 * earlier HushOS kept it. What may no longer be shown is stopped by its reader (ArchiveScope, photoRefusal), never by the file
 * being gone.
 */
sealed interface KeptFile {
    fun archive(tar: Boolean, control: RunControl): ZipArchiveSession
    fun photoInfo(control: RunControl): PhotoInfo
    /* All of it, in memory: `size` is judged first (ViewerPages.fits). */
    val size: Long
    fun bytes(control: RunControl): ByteArray

    class Readable(val file: File) : KeptFile {
        override fun archive(tar: Boolean, control: RunControl): ZipArchiveSession =
            HeldSource(file).let { if (tar) ZipArchiveSession.openLocalTar(it, control) else ZipArchiveSession.openLocal(it, control) }
        override fun photoInfo(control: RunControl): PhotoInfo = photoInfoLocal(HeldSource(file), control)
        override val size: Long get() = file.length()
        override fun bytes(control: RunControl): ByteArray = file.readBytes()
    }

    class Sealed internal constructor(private val copy: KeptStore.Copy) : KeptFile {
        override fun archive(tar: Boolean, control: RunControl): ZipArchiveSession =
            KeptFileSource(copy.objectFile).let { if (tar) ZipArchiveSession.openSealedTar(it, copy.card.content, control) else ZipArchiveSession.openSealed(it, copy.card.content, control) }
        override fun photoInfo(control: RunControl): PhotoInfo = reader(control).use { photoInfo(it) }
        override val size: Long get() = copy.card.content.plaintextSize.toLong()
        override fun bytes(control: RunControl): ByteArray = reader(control).use { reader ->
            ImagesPdf.readWhole(size) { offset, length -> reader.readAt(offset.toULong(), length.toULong()) }
        }
        internal fun reader(control: RunControl? = null): VersionReader = copy.reader(control)
    }
}

/* A readable file held open, so whoever is reading it reads on once it is sealed and deleted (KeptReadable). It closes when nothing holds this any more. */
private class HeldSource(file: File) : LocalSource {
    private val open = java.io.RandomAccessFile(file, "r")
    private val length = open.length()
    override fun size(): ULong = length.toULong()
    override fun readAt(offset: ULong, length: ULong): ByteArray = synchronized(open) {
        try { ByteArray(length.toInt()).also { open.seek(offset.toLong()); open.readFully(it) } } catch (_: IOException) { throw FetchException.Failed(ArchiveWords.KEPT_UNREADABLE) }
    }
}

/*
 * This version's file, from what is sealed or else the readable copy; null when neither is here or opens. `key` is the row's own
 * (Vault.keepKey). It reads the file's first and last piece: never on the main thread.
 */
internal fun Offline.kept(context: Context, key: Offline.Key, item: Opened): KeptFile? = item.node.currentVersion?.let { version ->
    sealed(context, KeptPlace.of(item.node.workspaceId, item.id, version.id, key.groupId)) ?: KeptReadable.file(context, key, item)?.let(KeptFile::Readable)
}

internal fun Offline.kept(context: Context, entry: Offline.Entry): KeptFile? =
    KeptReadable.current(context, entry)?.let { if (it.sealed) sealed(context, KeptPlace.of(it)) else KeptReadable.file(context, it)?.let(KeptFile::Readable) }

private fun sealed(context: Context, place: KeptPlace?): KeptFile? {
    val kept = place?.let { KeptLists.sealed(context) } ?: return null
    return (kept.store.open(place, kept.key) as? KeptPresence.There)?.let { KeptFile.Sealed(it.value) }
}

/*
 * What a kept file is handed on from where only a file will do: a whole copy of it where the copies made to open a file lie, so
 * it goes when they do (DecryptedCopies). Null when it isn't here or doesn't open; PhoneFull where there is no room for it.
 */
internal suspend fun Vault.openedCopy(entry: Offline.Entry, room: () -> Long = { context.filesDir.usableSpace }): File? {
    val epoch = entry.workspaceId?.let(::familyEpoch) ?: 0L
    val kept = Offline.kept(context, entry) ?: return null
    // Its place is a share's or this account's own: none before the own drive is known, and one still readable opens from where it is.
    val itself = (kept as? KeptFile.Readable)?.file
    if (entry.family == null && ownWorkspaceId == null) attempt { loadWorkspace() }.getOrNull() ?: return itself
    inPlace(kept, room)?.let { return it }
    val folder = openedCopyFolder(entry.workspaceId ?: return itself, family = entry.family != null) ?: return null
    val file = File(folder, "${entry.id}/${entry.versionId}/${Offline.leaf(entry.name)}")
    // One still readable may be sealed, and gone, before it is copied: then it is copied from that.
    return OneCopy.at(file) { file.takeIf { it.isFile && it.length() == kept.size || copyKept(kept, it, entry.workspaceId, epoch, room) ||
        (itself != null && copyKept(Offline.kept(context, entry), it, entry.workspaceId, epoch, room)) } }
}

/* One still readable, itself, while there is no room for a copy of it: it isn't sealed without that room either. */
internal fun Vault.inPlace(kept: KeptFile?, room: () -> Long = { context.filesDir.usableSpace }): File? =
    (kept as? KeptFile.Readable)?.file?.takeIf { room() < kept.size + KeptReadable.SPARE_ROOM }

/* No room here for a whole copy of a kept file. Said after what couldn't be done ("Couldn’t open …"). */
internal class PhoneFull : Refused("Not enough room", "Not enough room on this phone.")

/*
 * One copy at a time to a path: who comes second waits for the first one's and finds it whole. Two at once would each take the
 * other's place, under a reader that has the first one open.
 */
internal object OneCopy {
    private class Turn { val mutex = Mutex(); var asked = 0 }
    private val turns = HashMap<String, Turn>()

    suspend fun <T> at(destination: File, work: suspend () -> T): T {
        val turn = synchronized(turns) { turns.getOrPut(destination.path) { Turn() }.also { it.asked++ } }
        try { return turn.mutex.withLock { work() } } finally { synchronized(turns) { if (--turn.asked == 0) turns.remove(destination.path) } }
    }
}

/* What is kept by its pieces, null for one that doesn't open or can't be read: damaged, or not to be read now. */
private fun <T> KeptFile.pieces(work: (size: Long, piece: (Long) -> ByteArray?) -> T): T = when (this) {
    is KeptFile.Sealed -> reader().use { reader ->
        work(reader.size().toLong()) { at -> try { reader.readAt(at.toULong(), (1 shl 22).toULong()) } catch (_: CoreException) { null } }
    }
    is KeptFile.Readable -> java.io.RandomAccessFile(file, "r").use { open ->
        val size = open.length()
        work(size) { at -> try { ByteArray(minOf(size - at, 1L shl 22).toInt()).also { open.seek(at); open.readFully(it) } } catch (_: IOException) { null } }
    }
}

/*
 * A readable copy of a kept file at `destination`, for what takes only a file (another app), there only once it is whole. One
 * still readable is copied too: it goes as soon as it is sealed. False when there is none or a piece of it doesn't open: it is fetched then. Written as a download is, only while this vault's
 * session and account last and the file's folder stands (`workspaceId`, its count as it was at `epoch`).
 */
internal fun Vault.copyKept(kept: KeptFile?, destination: File, workspaceId: String?, epoch: Long = workspaceId?.let { familyEpoch(it) } ?: 0L,
    room: () -> Long = { context.filesDir.usableSpace }): Boolean {
    if (kept == null) return false
    if (room() < kept.size) throw PhoneFull()
    fun held(step: () -> Unit) = synchronized(FamilyCopies.LOCK) {
        if (closed) throw SessionEnded()
        workspaceId?.let { requireFamilyEpoch(it, epoch) }
        Reservations.whileAccount(ledgerGeneration) { step() } ?: throw SessionEnded()
    }
    // A name of this run's own: another to the same place writes nothing into it, and deletes nothing of it.
    val part = File(destination.parentFile, "${java.util.UUID.randomUUID()}.part")
    try {
        return kept.pieces { size, piece ->
            held { destination.parentFile?.mkdirs(); part.writeBytes(ByteArray(0)) }
            val whole = java.io.FileOutputStream(part).use { out ->
                var at = 0L
                while (at < size) {
                    // Nothing of it is handed on then.
                    val bytes = piece(at)?.takeIf { it.isNotEmpty() } ?: break
                    try { held { out.write(bytes) } } finally { bytes.fill(0) }
                    at += bytes.size
                }
                at == size
            }
            if (whole) held { if (part.length() != size || !part.renameTo(destination)) throw IOException("The file couldn't be kept.") }
            whole
        }
    } catch (_: java.io.FileNotFoundException) {
        return false
    } catch (error: IOException) {
        throw if ((error.cause as? android.system.ErrnoException)?.errno == android.system.OsConstants.ENOSPC) PhoneFull() else error
    } finally { part.delete() }
}
