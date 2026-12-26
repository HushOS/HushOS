package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.transfers.ArchiveWords
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.core.CoreException
import com.hushos.core.FetchException
import com.hushos.core.LocalSource
import com.hushos.core.RunControl
import com.hushos.core.toolWatchdogMillis
import java.io.File
import java.io.IOException
import java.nio.file.DirectoryIteratorException
import java.nio.file.Files
import java.nio.file.NoSuchFileException

/*
 * What an earlier HushOS kept readable, in `offline/`, until each file is sealed on this phone (docs/phone-lock-design.md,
 * section 3; the iPhone's KeptReadable, the same). Only the list says that one is there: an entry not marked sealed. So nothing
 * is looked for on the disk, and what no entry names (a removal the disk refused, a version since replaced, files whose list was
 * lost, somebody else's) is never shown, and goes with the folder once no entry's file is left in it (`dropFolder`). All of it
 * can be fetched again: only keeps ever wrote there.
 */
internal object KeptReadable {
    /* What isn't a kept file there: what a removal still has to do and to say (KeptRemovals, Offline.removed). */
    private val NOTES = listOf("removals.json", "removed.json", "gone")
    /* Left free on the phone when a file is sealed beside itself: with less it stays as it is, and the next start tries again. */
    const val SPARE_ROOM = 200L shl 20
    private const val MANY = 100
    private const val MUCH = 64L shl 20

    /*
     * A version's own folder: a family's under that family's folder, any other's by its id. Every id in the path is an id (a
     * UUID) or there is no path: the server picks them, and one that were a path would reach another copy.
     */
    fun version(context: Context, entry: Offline.Entry): File? {
        if (!FamilyRecords.valid(entry.id.lowercase()) || !FamilyRecords.valid(entry.versionId.lowercase())) return null
        val drive = if (entry.family == null) Offline.root(context) else Offline.familyFolder(context, entry.family.groupId, entry.workspaceId ?: return null) ?: return null
        return File(File(drive, entry.id), entry.versionId)
    }

    /* What is there, under the name it has or another it had; null for nothing. Throws where that can't be told. */
    private fun content(context: Context, entry: Offline.Entry): File? {
        val folder = version(context, entry) ?: return null
        fun size(name: String) = Files.size(File(folder, name).toPath())
        val names = try { Files.newDirectoryStream(folder.toPath()).use { all -> all.map { it.fileName.toString() } } } catch (_: NoSuchFileException) { return null }
            catch (error: DirectoryIteratorException) { throw error.cause!! }
        val others = names.sorted().groupBy { it.endsWith(KeptStore.PART) }
        // An earlier version called what came down of a file by its name and `.part`. A file of such a name is told from that by its length.
        val name = names.firstOrNull { it == Offline.leaf(entry.name) } ?: others[false]?.first()
            ?: others[true]?.let { parts -> parts.firstOrNull { size(it) == (entry.size ?: throw IOException("No length to tell it by.")) } }
        return name?.let { File(folder, it) }
    }

    /* The list's own entry of this very version, a family's being removed too: whoever has held one for a while is answered by what the list says now. */
    fun current(context: Context, entry: Offline.Entry): Offline.Entry? =
        KeptLists.listed(context)?.of(entry.id)?.firstOrNull { it.key.names(entry) && it.versionId.equals(entry.versionId, ignoreCase = true) }

    /* A file that is still readable: the one way to it, for an entry that is on the list and nobody else. */
    fun file(context: Context, entry: Offline.Entry): File? =
        current(context, entry)?.takeIf { !it.sealed }?.let { try { content(context, it) } catch (_: IOException) { null } }

    /* This version's, where it is kept: `key` is the row's own (Vault.keepKey), so a share's row never gets a family's. */
    fun file(context: Context, key: Offline.Key, item: Opened): File? =
        Offline.entry(context, key)?.takeIf { it.versionId.equals(item.node.currentVersion?.id, ignoreCase = true) }?.let { file(context, it) }

    fun isHere(context: Context, entry: Offline.Entry): Boolean = file(context, entry) != null && KeptPlace.of(entry)?.let(KeptLists::isUnread) != true

    /*
     * Two files in one place, a share's and an own one of one id and version (a server picks ids): the bytes there may be
     * either's, so they are neither's. Each counts as missing, in no known version, and comes down again.
     */
    fun apart(context: Context, entries: List<Offline.Entry>): List<Offline.Entry> {
        fun place(entry: Offline.Entry) = if (entry.sealed) null else version(context, entry)?.path?.lowercase()
        val shared = entries.mapNotNull(::place).groupingBy { it }.eachCount().filterValues { it > 1 }
        return if (shared.isEmpty()) entries else entries.map { if (place(it) in shared) it.copy(versionId = "") else it }
    }

    /* Off the disk, once the list has let go of it. False when it isn't known to be gone. */
    fun drop(context: Context, entry: Offline.Entry): Boolean = synchronized(FamilyCopies.LOCK) {
        val version = (if (entry.sealed) null else version(context, entry)) ?: return true
        // Another name since, and still on the list: that one's file.
        val listed = KeptLists.listed(context) ?: return false
        if (listed.of(entry.id).any { !it.sealed && version(context, it)?.path.equals(version.path, ignoreCase = true) }) return false
        KeptOwed.delete(version).also { version.parentFile?.delete() }
    }

    /*
     * Each file sealed here, one at a time: written, read back from the disk and compared (`KeptStore.seal`), then named sealed
     * in the list, then the readable one deleted. The list is written for many small ones at once, for a large one at once.
     * Stopped anywhere, the next start goes on from what the list says. `store` does nothing once its session has ended, and
     * nothing is fetched. Returns the ids of those that can't be read, to be fetched again.
     */
    fun seal(context: Context, store: KeptStore, key: com.hushos.core.KeptFileKey): Set<String> {
        val sealed = mutableListOf<Offline.Entry>()
        var size = 0L
        fun finish() {
            if (sealed.isEmpty()) return
            KeptLists.marking(context) { store.mark(sealed, key) }
            for (entry in sealed) if (!store.held { store.step("delete the readable file"); drop(context, entry) }) throw SessionEnded()
            sealed.clear()
            size = 0
        }
        for (entry in KeptLists.listed(context)?.readable.orEmpty()) {
            if (entry.family != null && KeptRemovals.covers(context, entry.family.groupId, entry.workspaceId)) continue
            val place = KeptPlace.of(entry) ?: continue
            val file = file(context, entry) ?: continue
            val control = RunControl(toolWatchdogMillis(), null)
            try {
                val source = ReadableSource(try { KeptFileSource(file) } catch (_: IOException) { throw ReadableSource.Unread() }, store.within)
                if (!KeptLists.whileComing(place) { store.seal(entry, source, key, control) { current(context, entry)?.let { !it.sealed && KeptPlace.of(it) == place } == true } }) continue
                sealed += entry
                size += source.size().toLong()
            } catch (_: ReadableSource.Unread) {
                KeptLists.unread(place)
            } catch (ended: SessionEnded) {
                throw ended
            } catch (error: Exception) {
                if (error !is IOException && error !is CoreException && error !is FetchException) throw error
                // Its type alone: the text can carry a name.
                android.util.Log.w("HushOSOffline", "a kept file couldn't be sealed: ${error.javaClass.name}")
            } finally { control.finish() }
            if (sealed.size >= MANY || size >= MUCH) finish()
        }
        finish()
        store.held { dropFolder(context, store.step) }
        return KeptLists.listed(context)?.readable.orEmpty().filter { entry -> KeptPlace.of(entry)?.let(KeptLists::isUnread) == true }.mapTo(HashSet()) { it.id }
    }

    /* What is there apart from a removal's notes; null while that can't be told. */
    fun left(context: Context): List<File>? {
        val root = Offline.root(context)
        if (KeptOwed.isGone(root)) return emptyList()
        return root.listFiles()?.filter { file -> NOTES.none { file.name == it || file.name == "$it.next" } }
    }

    /*
     * All that is kept readable, whoever's what is left of it is. Only once it is certain that no file of this account's is:
     * none of the lists in clear is here, the sealed one opens and has no entry whose file is still there, and nothing of the
     * last account's is owed (KeptOwed).
     */
    fun dropFolder(context: Context, step: (String) -> Unit = {}) = synchronized(FamilyCopies.LOCK) {
        val root = Offline.root(context)
        if (KeptOwed.isGone(root)) return
        val kept = KeptLists.sealed(context) ?: return
        val certain = try { Offline.clearLists(context) == null && kept.listed.readable.all { content(context, it) == null } } catch (_: IOException) { false }
        val left = left(context) ?: return
        if (!certain) return
        if (left.isNotEmpty()) step("delete the old folder")
        left.forEach { KeptOwed.delete(it) }
        // With nothing of a removal's in it either.
        root.delete()
        Unit
    }
}

/* A readable file as it is sealed from and compared with: from the disk, not from memory, and only while the session it is read for stands. */
internal class ReadableSource(private val file: KeptFileSource, private val within: (() -> Unit) -> Boolean) : LocalSource {
    /* The disk doesn't give it back whole. */
    class Unread : IOException("This kept file couldn’t be read.")

    override fun size(): ULong = file.size()

    override fun readAt(offset: ULong, length: ULong): ByteArray =
        if (within {}) file.readAt(offset, length) else throw FetchException.Failed(ArchiveWords.KEPT_UNREADABLE)

    /* The same for the sealing itself, which tells the two apart. */
    fun piece(at: ULong, length: ULong): ByteArray {
        if (!within {}) throw SessionEnded()
        return try { file.readAt(at, length) } catch (_: FetchException) { throw Unread() }
    }
}
