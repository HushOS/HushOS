package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.transfers.FileLocalSource
import com.hushos.app.data.transfers.ImagesPdf
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.attempt
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.requireFamilyEpoch
import com.hushos.core.CoreException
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
            FileLocalSource(file).let { if (tar) ZipArchiveSession.openLocalTar(it, control) else ZipArchiveSession.openLocal(it, control) }
        override fun photoInfo(control: RunControl): PhotoInfo = photoInfoLocal(FileLocalSource(file), control)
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

/*
 * This version's file, from what is sealed or else the readable copy; null when neither is here or opens. `key` is the row's own
 * (Vault.keepKey). It reads the file's first and last piece: never on the main thread.
 */
internal fun Offline.kept(context: Context, key: Offline.Key, item: Opened): KeptFile? = item.node.currentVersion?.let { version ->
    sealed(context, KeptPlace.of(item.node.workspaceId, item.id, version.id, key.groupId)) ?: copy(context, key, item)?.let(KeptFile::Readable)
}

internal fun Offline.kept(context: Context, entry: Offline.Entry): KeptFile? =
    if (entry.sealed) sealed(context, KeptPlace.of(entry)) else file(context, entry).takeIf { it.isFile }?.let(KeptFile::Readable)

private fun sealed(context: Context, place: KeptPlace?): KeptFile? {
    val kept = place?.let { KeptLists.sealed(context) } ?: return null
    return (kept.store.open(place, kept.key) as? KeptPresence.There)?.let { KeptFile.Sealed(it.value) }
}

/*
 * What a kept file is handed on from where only a file will do: its readable copy, or a whole one of the sealed file where the
 * copies made to open a file lie, so it goes when they do. Null when neither is here or opens.
 */
internal suspend fun Vault.openedCopy(entry: Offline.Entry): File? {
    val epoch = entry.workspaceId?.let(::familyEpoch) ?: 0L
    val kept = Offline.kept(context, entry) ?: return null
    if (kept is KeptFile.Readable) return kept.file
    // Its place is a share's or this account's own: none before the own drive is known.
    if (entry.family == null && ownWorkspaceId == null) attempt { loadWorkspace() }.getOrNull() ?: return null
    val folder = openedCopyFolder(entry.workspaceId ?: return null, family = entry.family != null) ?: return null
    val file = File(folder, "${entry.id}/${entry.versionId}/${Offline.leaf(entry.name)}")
    return OneCopy.at(file) { file.takeIf { it.isFile && it.length() == kept.size || copySealed(kept, it, entry.workspaceId, epoch) } }
}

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

/*
 * A readable copy of a sealed file at `destination`, for what takes only a file (another app), there only once it is whole. False
 * when `kept` isn't sealed or a piece of it doesn't open: it is fetched then. Written as a download is, only while this vault's
 * session and account last and the file's folder stands (`workspaceId`, its count as it was at `epoch`).
 */
internal fun Vault.copySealed(kept: KeptFile?, destination: File, workspaceId: String?, epoch: Long = workspaceId?.let { familyEpoch(it) } ?: 0L): Boolean {
    if (kept !is KeptFile.Sealed) return false
    fun held(step: () -> Unit) = synchronized(FamilyCopies.LOCK) {
        if (closed) throw SessionEnded()
        workspaceId?.let { requireFamilyEpoch(it, epoch) }
        Reservations.whileAccount(ledgerGeneration) { step() } ?: throw SessionEnded()
    }
    // A name of this run's own: another to the same place writes nothing into it, and deletes nothing of it.
    val part = File(destination.parentFile, "${java.util.UUID.randomUUID()}.part")
    try {
        return kept.reader().use reading@{ reader ->
            held { destination.parentFile?.mkdirs(); part.writeBytes(ByteArray(0)) }
            val size = reader.size().toLong()
            java.io.FileOutputStream(part).use { out ->
                var at = 0L
                while (at < size) {
                    // Damaged, or not to be read now: nothing of it is handed on, and it is fetched.
                    val piece = try { reader.readAt(at.toULong(), (1 shl 22).toULong()) } catch (_: CoreException) { return@reading false }
                    if (piece.isEmpty()) return@reading false
                    try { held { out.write(piece) } } finally { piece.fill(0) }
                    at += piece.size
                }
            }
            held { if (part.length() != size || !part.renameTo(destination)) throw IOException("The file couldn't be kept.") }
            true
        }
    } finally { part.delete() }
}
