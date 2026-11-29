package com.hushos.app.data.transfers

import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.editor.TextSave
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.core.ArchiveException
import com.hushos.core.ExtractLeft
import com.hushos.core.ExtractLimits
import com.hushos.core.PlannedResult
import com.hushos.core.RunControl
import com.hushos.core.ZipArchiveSession
import com.hushos.core.extractLimits
import com.hushos.core.toolFailedMessage
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/*
 * Extract (docs/file-tools-design.md, feature (d)), as the web does it: a zip into a new folder beside
 * it, named after it ("Photos.zip" is "Photos", the next free name there), its tree made inside. The
 * plan is the core's (ZipArchiveSession.extractionPlan: the caps, the one path function, names in a
 * folder, what is left out), held to the web's by the shared fixtures. Every cap is checked, and the
 * room for every file declared, before anything is made; then the folders, then each file inflated
 * whole (extractFile: its size, CRC or AES code checked to its end), charged to the process's budget
 * (at most 512 MB waiting for upload) and saved into its folder. The reading is one tool run
 * (ToolRuns). Any failure, Stop, a 402 or a sign-out cancels the save run, which deletes the new
 * folder with everything in it: all or nothing.
 */
object Extract {
    /* This phone's caps: the core's by its memory, an entry no larger than a third of the app's heap (one Java array). */
    fun limits(deviceMemory: Long, heapBytes: Long): ExtractLimits {
        val core = extractLimits(deviceMemory.toULong())
        return core.copy(entryBytes = minOf(core.entryBytes, (heapBytes / 3).coerceAtLeast(1).toULong()))
    }

    private val types = setOf("application/zip", "application/x-zip-compressed")

    /* A zip, by its recorded type or its name: as the web's isExtractable. tar joins with (g). */
    fun takes(item: Opened): Boolean {
        if (item.isFolder) return false
        if (item.metadata.mime?.lowercase() in types) return true
        return item.name.substringAfterLast('.', "").lowercase() == "zip" && item.name.contains('.')
    }

    /* The new folder's name: the archive's without its extension. */
    fun folderName(archive: String): String {
        val lower = archive.lowercase()
        for (suffix in listOf(".tar.gz", ".tgz", ".tar", ".zip")) {
            if (lower.endsWith(suffix) && archive.length > suffix.length) {
                val stripped = archive.dropLast(suffix.length)
                if (stripped.isNotBlank()) return stripped
            }
        }
        return archive
    }

    private const val DAMAGED = "This archive is damaged, or isn’t something HushOS can read."
    private const val ON_COMPUTER = "Download it to extract it on your computer."

    /* The words for a refusal, as the web's extractRefusals (lib/extract/words.ts) and iOS's Extract.words. */
    fun words(code: String, entryBytes: ULong = 256uL shl 20): String = when (code) {
        "too-many-entries" -> "This archive has more than 10,000 items, too many to extract here. $ON_COMPUTER"
        "entry-too-large" -> "An item in this archive is larger than ${entryBytes.toLong() shr 20} MB, too large to extract here. $ON_COMPUTER"
        "too-large" -> "This archive expands to more than 4 GB, too much to extract here. $ON_COMPUTER"
        "ratio" -> "An item in this archive expands far more than ordinary files do, which is how some zip bombs work. HushOS won’t extract it."
        "method" -> "This archive uses a kind of compression HushOS can’t open. $ON_COMPUTER"
        "encryption" -> "This archive uses a kind of encryption HushOS can’t open. $ON_COMPUTER"
        "too-many-folders" -> "This archive makes more than 10,000 folders, too many to extract here. $ON_COMPUTER"
        "empty" -> "Nothing in this archive can be extracted."
        "password" -> "This archive needs its password."
        "wrong-password" -> "That password doesn’t open this archive."
        "password-unproven" -> "An item didn’t open with that password. It may be wrong: try again."
        "too-deep-here" -> "This folder is too deep to extract this archive into. Extract it into a folder nearer the top."
        "directory-too-large" -> "This archive’s list of contents is too large to open here. Download it to open it on your computer."
        "encrypted-directory" -> "This archive’s list of contents is encrypted. HushOS can’t open it."
        "split" -> "This is one part of an archive split into several. HushOS can’t open it."
        "overlap" -> "This archive’s items overlap each other, which is how some zip bombs work. HushOS won’t open it."
        else -> DAMAGED
    }

    private fun reason(code: String) = when (code) {
        "link" -> "a link"
        "special" -> "a special file"
        "too-deep" -> "too deep"
        else -> "outside the folder"
    }

    /* What a run left out: up to three named, with why, and how many more (the web's leftWords). */
    fun leftWords(left: List<ExtractLeft>): String {
        if (left.isEmpty()) return ""
        val named = left.take(3).map { "“${it.path}” (${reason(it.reason)})" }
        val more = left.size - named.size
        val list = when {
            more > 0 -> "${named.joinToString(", ")} and $more more"
            named.size > 1 -> "${named.dropLast(1).joinToString(", ")} and ${named.last()}"
            else -> named[0]
        }
        return "Left out: $list."
    }

    /* Whether the plan fits under a destination `depth` deep: Drive holds 64 levels, the new folder among them. */
    fun fits(destinationDepth: Int, depth: UInt, limits: ExtractLimits = extractLimits(0uL)): Boolean =
        destinationDepth + 1 + depth.toInt() <= limits.driveDepth.toInt()

    enum class Password { NONE, NEEDED, OK, WRONG }

    data class Inspection(val files: Int, val folders: Int, val total: Long, val depth: UInt, val left: Int, val password: Password)

    sealed interface Progress {
        data class Folders(val done: Int, val of: Int) : Progress
        data class Files(val done: Int, val of: Int) : Progress
        data object Saving : Progress
    }

    data class Extracted(val folder: Opened, val left: List<ExtractLeft>)

    /* The refusal a run met, kept apart from ToolRuns, which turns a work's errors into ToolFailed; and a 401 under a read. */
    internal class Kept {
        val refused = AtomicReference<ExtractRefused?>(null)
        val session = AtomicReference<NotAuthenticated?>(null)
        fun refuse(code: String, entryBytes: ULong) { refused.compareAndSet(null, ExtractRefused(words(code, entryBytes))) }
        fun thrown(error: Throwable): Throwable = session.get() ?: refused.get() ?: error
    }

    /* `work` on the run's thread with the archive's source under `control`; a core refusal kept by its code. */
    internal fun <T> reading(control: RunControl, current: CallControl, kept: Kept, entryBytes: ULong, work: () -> T): T {
        current.set(control)
        try {
            return work()
        } catch (refused: ArchiveException.Refused) {
            kept.refuse(refused.code, entryBytes)
            throw refused
        } catch (error: NotAuthenticated) {
            kept.session.compareAndSet(null, error)
            throw error
        } finally {
            if (current.refusedHere()) kept.session.compareAndSet(null, NotAuthenticated())
            current.set(null)
        }
    }

    /* The archive's version, read as the archive viewer reads it: the store's ranges under whichever run is reading. */
    private fun source(vault: Vault, archive: Opened, current: CallControl, online: () -> Boolean, metered: () -> Boolean) =
        vault.openVersion(archive).let { opened ->
            archiveSourceOf(vault.api, opened.versionId, archive.node.workspaceId, current, online, metered) to opened.content
        }

    /* The sheet's look: what the archive holds, and whether `password` opens it; throws ExtractRefused for a refusal. */
    suspend fun inspect(vault: Vault, archive: Opened, password: String?, limits: ExtractLimits,
                        online: () -> Boolean = { true }, metered: () -> Boolean = { false }): Inspection {
        val current = CallControl()
        val (source, content) = source(vault, archive, current, online, metered)
        val kept = Kept()
        return try {
            ToolRuns.shared.run("Reading ${archive.name}") { control ->
                reading(control, current, kept, limits.entryBytes) {
                    ZipArchiveSession.open(source, content, control).use { session ->
                        try {
                            val plan = session.extractionPlan(limits.entryBytes)
                            val said = when {
                                !plan.locked -> Password.NONE
                                password.isNullOrEmpty() -> Password.NEEDED
                                session.unlock(password, null, control) -> Password.OK
                                else -> Password.WRONG
                            }
                            Inspection(plan.files.size, plan.folders.size, plan.total.toLong(), plan.depth, plan.left.size, said)
                        } finally {
                            session.closeArchive()
                        }
                    }
                }
            }
        } catch (error: kotlinx.coroutines.CancellationException) {
            throw error
        } catch (error: Throwable) {
            throw kept.thrown(error)
        }
    }

    /*
     * A step the run's thread waits for (the save path making folders), on a thread of its own, the
     * watchdog told twice a second that the run is waiting: a wait on the save path is no stall. Ends,
     * failing, when the run does (the step's thread is left to finish; the save run refuses what it asks after a stop).
     */
    internal fun <T> waiting(control: RunControl, step: () -> T): T {
        val worker = Executors.newSingleThreadExecutor { Thread(it, "extract-wait").apply { isDaemon = true } }
        try {
            val future: Future<T> = worker.submit<T>(step)
            while (true) {
                try {
                    return future.get(500, TimeUnit.MILLISECONDS)
                } catch (_: java.util.concurrent.TimeoutException) {
                    try {
                        control.progress()
                    } catch (ended: Exception) {
                        future.cancel(true)
                        throw ended
                    }
                } catch (failed: java.util.concurrent.ExecutionException) {
                    throw failed.cause ?: failed
                }
            }
        } finally {
            worker.shutdown()
        }
    }

    /*
     * Extracts `archive` into a new folder in `folder` (the folder it is in), with `password` when a file
     * needs one. Blocking but for the run, which suspends; call it from a coroutine on Dispatchers.IO.
     * Throws SaveRefused (nothing was started), ExtractRefused, NotAuthenticated, CancellationException
     * (after the clean-up), ToolFailed or SaveRunStopped; whatever was made is gone by then.
     */
    suspend fun run(writer: VaultSaveWriter, vault: Vault, journal: SaveRunJournal, archive: Opened, folder: Opened, password: String?,
                    limits: ExtractLimits, online: () -> Boolean = { true }, metered: () -> Boolean = { false },
                    progress: (Progress) -> Unit = {}, stopped: (SaveRunStopped) -> Unit = {}): Extracted {
        if (archive.node.parentId != folder.id || !archive.node.workspaceId.equals(folder.node.workspaceId, ignoreCase = true))
            throw ExtractRefused(toolFailedMessage())
        val destinationDepth = vault.api.children(folder.id, folder.node.workspaceId, null).ancestors.size
        val sources = writer.copySources(archive)
        val current = CallControl()
        val (source, content) = source(vault, archive, current, online, metered)
        val kept = Kept()
        val entryBytes = limits.entryBytes
        val name = folderName(archive.name)
        val run = AtomicReference<SaveRun?>(null)
        val folders = AtomicReference<List<Opened>>(emptyList())
        val failure = AtomicReference<Throwable?>(null)
        val landed = AtomicInteger(0)
        // Two uploads at a time, the budget holding the reading back while 512 MB wait.
        val uploads = Executors.newFixedThreadPool(2) { Thread(it, "extract-upload").apply { isDaemon = true } }
        val saving = java.util.Collections.synchronizedList(mutableListOf<Future<*>>())
        try {
            val left = ToolRuns.shared.run("Extracting ${archive.name}") { control ->
                reading(control, current, kept, entryBytes) {
                    ZipArchiveSession.open(source, content, control).use { session ->
                        try {
                            val plan = session.extractionPlan(entryBytes)
                            if (plan.locked) {
                                if (password.isNullOrEmpty()) { kept.refuse("password", entryBytes); throw ExtractRefused(words("password")) }
                                if (!session.unlock(password, null, control)) {
                                    kept.refuse("wrong-password", entryBytes)
                                    throw ExtractRefused(words("wrong-password"))
                                }
                            }
                            if (!fits(destinationDepth, plan.depth, limits)) {
                                kept.refuse("too-deep-here", entryBytes)
                                throw ExtractRefused(words("too-deep-here"))
                            }
                            // The room, the record and the whole tree, before the first file is inflated.
                            waiting(control) {
                                val started = SaveRun.start(writer, listOf(folder), plan.files.map { PlannedResult.Known(it.size, false) }, journal)
                                run.set(started)
                                val made = mutableListOf(started.folder(name, sources, folder))
                                plan.folders.forEachIndexed { index, each ->
                                    made.add(started.folder(each.name, sources, made[each.parent.toInt()]))
                                    progress(Progress.Folders(index + 1, plan.folders.size))
                                }
                                folders.set(made)
                            }
                            val started = run.get() ?: throw kotlinx.coroutines.CancellationException("Cancelled.")
                            val tree = folders.get()
                            for (file in plan.files) {
                                failure.get()?.let { throw it }
                                val bytes = session.extractFile(file.index, entryBytes, control)
                                val lease = ImagesPdf.Lease()
                                // Waits while the process holds 512 MB of results not yet uploaded.
                                lease.take(bytes.size.toULong(), ToolRuns.budget.produce(bytes.size.toULong(), control))
                                val into = tree[file.folder.toInt()]
                                saving.add(uploads.submit {
                                    try {
                                        started.file(bytes, file.name, null, sources, null, into)
                                        progress(Progress.Files(landed.incrementAndGet(), plan.files.size))
                                    } catch (error: Throwable) {
                                        failure.compareAndSet(null, error)
                                    } finally {
                                        lease.release()
                                    }
                                })
                            }
                            plan.left
                        } finally {
                            session.closeArchive()
                        }
                    }
                }
            }
            for (each in saving.toList()) each.get()
            failure.get()?.let { throw it }
            val started = run.get() ?: throw kotlinx.coroutines.CancellationException("Cancelled.")
            progress(Progress.Saving)
            kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]?.let { if (!it.isActive) throw kotlinx.coroutines.CancellationException("Cancelled.") }
            TextSave.end(started)
            return Extracted(folders.get().first(), left)
        } catch (error: Throwable) {
            uploads.shutdownNow()
            val started = run.get()
            if (started != null) {
                val how = started.cancel()
                stopped(how)
                if (error is kotlinx.coroutines.CancellationException) throw how
                if (error is SaveRefused || error is SaveRunStopped) throw error
                val said = kept.thrown(error)
                // What could not be removed is said with the failure.
                if (how.cleanup == SaveCleanup.LEFT && said !is NotAuthenticated) throw ExtractRefused("${said.message ?: toolFailedMessage()} ${how.message}")
                throw said
            }
            if (error is kotlinx.coroutines.CancellationException) throw error
            throw kept.thrown(error)
        } finally {
            uploads.shutdown()
        }
    }
}

/* Why Extract stopped before anything was made, or what it found while inflating, in the person's words. */
class ExtractRefused(message: String) : Exception(message)
