package com.hushos.app.data.drive

import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.transfers.FailedTransfers
import com.hushos.app.data.transfers.WriteBacks
import java.io.File

/*
 * Plaintext copies in the cache: files the Files app opened (files/) and edits it is writing back
 * (edits/), thumbnails from before they were piped (thumbnails/), files opened in another app
 * (opened/), from links (links/) or sent through the share sheet (share/), photos an earlier
 * version took for upload (camera/), and a copy across drives cut short (copy-*). They don't outlive a day: swept at every
 * process start, which is also when the Files app's provider first runs without the app. Those a file was opened from
 * (opened/, files/) go sooner, once the app itself starts (`atStart`): a kept file is sealed, and a copy of it is not. Kept files
 * are not here. A family file's copy is under opened/family/<workspace>, so a removal
 * deletes every copy of that family folder, those an earlier session opened included; a received share's is under
 * opened/share/<workspace>, so a proof that its folder is a family's deletes them all the same way. Only this account's
 * own drive's copies are under opened/<node>.
 */
object DecryptedCopies {
    val FOLDERS = listOf("files", "thumbnails", "opened", "links", "share", "edits", "camera")
    /* A copy across drives works in cache/copy-<uuid> and removes it when done; one a crash left is swept like the rest. */
    const val COPY_PREFIX = "copy-"
    const val MAX_AGE_MS = 86_400_000L

    private val started = java.util.concurrent.atomic.AtomicBoolean()

    /*
     * The app was opened, for the first time in this process: what an earlier one left to open a file from goes. Not at every
     * process start: Android also starts one to hand such a copy to the app it was sent to.
     */
    fun atStart(context: android.content.Context) {
        if (!started.compareAndSet(false, true)) return
        val since = System.currentTimeMillis() - (android.os.SystemClock.elapsedRealtime() - android.os.Process.getStartElapsedRealtime())
        val cache = context.cacheDir
        Thread({ runCatching { dropOpened(cache, since) } }, "HushOSOpened").start()
    }

    /*
     * The app locks: nothing readable of it stays. What another app has open it reads on, and what it writes back is in the edits
     * beside the saves, not here. A folder of the camera's goes too, since nothing is on its way from there while the app is locked.
     */
    fun dropAll(cache: File) {
        // What another app shares is on its way in, and stays for the sheet that holds it (SaveToHushOS).
        for (name in FOLDERS - "share") File(cache, name).listFiles()?.forEach { it.deleteRecursively() }
        // The 24 words, where another app was given them to save.
        File(cache, "kit").deleteRecursively()
        for (left in cache.listFiles { file -> file.isDirectory && file.name.startsWith(COPY_PREFIX) }.orEmpty()) left.deleteRecursively()
    }

    /*
     * Every such copy written before `since`, or in the future (the clock was set back): `now` is asked at each, after when it was
     * written, since this process may be making one meanwhile.
     */
    fun dropOpened(cache: File, since: Long, now: () -> Long = System::currentTimeMillis) {
        for (name in listOf("opened", "files")) for (copy in File(cache, name).walkBottomUp())
            if (copy.isFile && copy.lastModified().let { it < since || it > now() }) copy.delete()
    }

    /*
     * Removes every file under the folders older than a day, then the folders it leaves empty. A copy across drives a
     * stopped process left (copy-*) goes whole whatever its age: run as the process starts, none of them is this one's,
     * and its plaintext (a received share's, maybe) sits under no workspace a proof or a removal looks in.
     */
    fun sweep(cache: File, now: Long = System.currentTimeMillis()) {
        for (left in cache.listFiles { file -> file.isDirectory && file.name.startsWith(COPY_PREFIX) }.orEmpty()) left.deleteRecursively()
        for (name in FOLDERS) {
            val root = File(cache, name)
            if (!root.isDirectory) continue
            root.walkBottomUp().forEach { entry ->
                when {
                    entry == root -> Unit
                    entry.isFile -> if (now - entry.lastModified() > MAX_AGE_MS) entry.delete()
                    entry.isDirectory -> if (entry.list()?.isEmpty() == true) entry.delete()
                }
            }
        }
    }
}

/*
 * What lies on this phone of the files another app could be given: kept here, or read by one before and still in the cache (this
 * account's own under files/<node>, a family's under its folder's copies).
 */
object CopiesHere {
    private fun folder(context: android.content.Context, workspaceId: String, drive: Boolean): File? =
        if (drive) File(context.cacheDir, "files") else FamilyCopies.folder(context.cacheDir, workspaceId)?.let { File(it, "files") }

    fun any(context: android.content.Context): Boolean = Offline.entries(context).isNotEmpty() ||
        listOf("files", "opened/family").any { name -> File(context.cacheDir, name).walkTopDown().any { it.isFile } }

    /* The ids of those of one drive or family folder. */
    fun of(context: android.content.Context, workspaceId: String, drive: Boolean): Set<String> =
        folder(context, workspaceId, drive)?.list().orEmpty().toSet() +
            Offline.entries(context).filter { it.workspaceId.equals(workspaceId, ignoreCase = true) || (drive && it.workspaceId == null) }.map { it.id }

    fun read(context: android.content.Context, workspaceId: String, id: String, drive: Boolean): Boolean =
        folder(context, workspaceId, drive)?.let { File(it, if (drive) id else id.lowercase()).listFiles() }.orEmpty().any { it.isFile }
}

/*
 * Where a family file opened on this phone is copied: one folder per family workspace, under opened/ (the provider's
 * path and the sweep cover it, a sign-out clears it with the cache). A workspace id that isn't a UUID gets no folder.
 */
object ShareCopies {
    /* A received share's copies, one folder per workspace (none for a workspace id that isn't a UUID). */
    fun folder(cache: File, workspaceId: String): File? =
        if (FamilyRecords.valid(workspaceId.lowercase())) File(cache, "opened/share/${workspaceId.lowercase()}") else null

    /* An item in the workspace it is in. */
    class Place private constructor(val workspaceId: String, val nodeId: String, private val key: String) {
        constructor(workspaceId: String, nodeId: String) : this(workspaceId, nodeId, "${workspaceId.lowercase()}|${nodeId.lowercase()}")
        override fun equals(other: Any?) = other is Place && other.key == key
        override fun hashCode() = key.hashCode()
    }

    /* The received shares' items with an opened copy here: opened/share/<workspace>/<item>. */
    fun opened(cache: File): Set<Place> = folders(cache).keys

    /* Every opened copy of these items, gone (their share ended); of nothing else in their workspaces. */
    fun forget(cache: File, items: Set<Place>) {
        for ((item, folder) in folders(cache)) if (item in items) folder.deleteRecursively()
    }

    private fun folders(cache: File): Map<Place, File> =
        File(cache, "opened/share").listFiles().orEmpty().flatMap { workspace -> workspace.listFiles().orEmpty().map { Place(workspace.name, it.name) to it } }.toMap()
}

object FamilyCopies {
    /*
     * Process-wide: every vault's cleanup of family copies and records, a session's close, and a download's writes take it,
     * so an old vault's late cleanup and a new one's writes never interleave.
     *
     * The order, everywhere: this one, then the account's (Reservations.whileAccount), then a slot's. Whoever holds the
     * account's never asks for this one: two that took them the other way round would wait for each other for ever.
     */
    val LOCK = Any()

    fun folder(cache: File, workspaceId: String): File? =
        if (FamilyRecords.valid(workspaceId)) File(cache, "opened/family/${workspaceId.lowercase()}") else null

    /*
     * Where the Files app writes a family file's new bytes until they go up (filesDir/edits/family/<workspace>: durable, so
     * a save kept for a Retry outlives a cache clear): apart from the copies, not among them. Somebody's unsent work: only
     * the family's end deletes it (`deleteEdits`), or the account's.
     */
    fun edits(files: File, workspaceId: String): File? =
        if (FamilyRecords.valid(workspaceId)) File(files, "${WriteBacks.EDITS}/family/${workspaceId.lowercase()}") else null

    /* What a family's clear leaves of these workspaces' read copies: nothing. A folder the personal drive's id names holds none. */
    fun delete(cache: File, workspaceIds: Collection<String>) {
        for (id in workspaceIds) folder(cache, id)?.deleteRecursively()
    }

    /* A folder with an unsent edit, by the target beside it: the family it is in, and the account that made it. */
    data class Unsent(val workspaceId: String, val family: String, val account: String?)

    /* Every edit's own word for its family, its failed save's row among them. What can't be read, or says nothing, names none. */
    class Unsents(val named: Set<Unsent>, val all: Boolean)

    fun unsent(files: File): Unsents {
        val top = File(files, "${WriteBacks.EDITS}/family")
        fun folderOf(at: File) = at.relativeTo(top).path.substringBefore('/').lowercase()
        val named = HashSet<Unsent>()
        for (row in runCatching { FailedTransfers(File(files, FailedTransfers.FILE)).stored() }.getOrDefault(emptyList())) {
            val edit = row.file?.let(::File)?.takeIf { it.startsWith(top) && it.exists() } ?: continue
            val stage = row.stage ?: continue
            WriteBacks.decodeTarget(stage)?.family?.let { named.add(Unsent(folderOf(edit), it, WriteBacks.accountOf(stage))) }
        }
        top.walkTopDown().filter { it.isFile && it.name.endsWith(".json") }.forEach { target ->
            val text = runCatching { target.readText() }.getOrNull() ?: return@forEach
            WriteBacks.decodeTarget(text)?.family?.let { named.add(Unsent(folderOf(target), it, WriteBacks.accountOf(text))) }
        }
        return Unsents(named, top.list() != null || java.nio.file.Files.notExists(top.toPath()))
    }

    /*
     * The edits nothing says whose they are, as the process starts: of a day and more since their last write, their target gone or
     * without a word, and in a folder that no family here names (`named`, by the edits themselves too). Put aside, where nothing opens,
     * offers or sends them, for as long as a draft is kept (`dropUnknown`). One whose target the phone can't read now waits for
     * another start. No family's end asks for this or waits for it.
     */
    fun setAside(files: File, named: Set<String>) {
        val now = System.currentTimeMillis()
        val rows = runCatching { FailedTransfers(File(files, FailedTransfers.FILE)).stored() }.getOrElse { return }.mapNotNull { it.file }.toSet()
        for (folder in File(files, "${WriteBacks.EDITS}/family").listFiles().orEmpty().filter { it.name.lowercase() !in named }) {
            folder.walkTopDown().filter { it.isFile && WriteBacks.isRetainedEdit(it.name) && it.path !in rows && it.lastModified() in 1 until now - 86_400_000L }.toList().forEach { edit ->
                val target = WriteBacks.sidecarOf(edit)
                val silent = java.nio.file.Files.notExists(target.toPath()) || runCatching { target.readText() }.getOrNull()?.let { WriteBacks.decodeTarget(it) == null } == true
                if (silent) edit.renameTo(File(files, "$UNKNOWN/$now/${folder.name}/${edit.name}").apply { parentFile?.mkdirs() })
            }
        }
    }

    /* Thirty days after they were put aside, by the name of what they were put in. */
    fun dropUnknown(files: File) {
        val before = System.currentTimeMillis() - 30 * 86_400_000L
        File(files, UNKNOWN).listFiles().orEmpty().filter { (it.name.toLongOrNull() ?: 0L) < before }.forEach { it.deleteRecursively() }
    }

    /* Beside the edits, not among them: whatever goes over those never meets one. AccountStore lists it so it goes with the account. */
    const val UNKNOWN = "edits-unknown"

    /*
     * The unsent edits in these folders of a family that ended. Whether all of them went: only once the folders themselves are gone,
     * since an edit closed meanwhile is there under another name.
     */
    fun deleteEdits(files: File, workspaceIds: Collection<String>): Boolean =
        workspaceIds.mapNotNull { edits(files, it) }.map { it.deleteRecursively(); java.nio.file.Files.notExists(it.toPath()) }.all { it }
}
