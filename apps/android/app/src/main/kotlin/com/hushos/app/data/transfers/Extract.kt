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
 * room for every file declared, before anything is made; then the folders, then each file: inflated
 * whole when it is small enough to hold (extractFile: its size, CRC or AES code checked to its end),
 * else streamed into its upload a MiB at a time as it is inflated (extractFileTo into an EntryStream,
 * its last bytes handed over only once it checked out); each charged to the process's budget for what
 * it holds (at most 512 MB waiting for upload) and saved into its folder. The reading is one tool run
 * (ToolRuns). Any failure, Stop, a 402 or a sign-out cancels the save run, which deletes the new
 * folder with everything in it: all or nothing.
 */
object Extract {
    /* This phone's caps: the core's by its memory, an entry held whole no larger than a third of the app's heap (one Java array). */
    fun limits(deviceMemory: Long, heapBytes: Long): ExtractLimits {
        val core = extractLimits(deviceMemory.toULong())
        return core.copy(holdBytes = minOf(core.holdBytes, (heapBytes / 3).coerceAtLeast(1).toULong()))
    }

    /*
     * What a streamed file holds at most while it uploads, charged for it: the stream's 8 MiB between the core and the
     * upload, the chunk being sealed and its sealed copy kept for a resend.
     */
    const val STREAM_BYTES = 24L shl 20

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
                // Nothing left, or only "." or "..", which no folder may be named: the archive's own name.
                if (stripped.isNotBlank() && stripped != "." && stripped != "..") return stripped
            }
        }
        return archive
    }

    private const val DAMAGED = "This archive is damaged, or isn’t something HushOS can read."
    private const val ON_COMPUTER = "Download it to extract it on your computer."

    /* The words for a refusal, as the web's extractRefusals (lib/extract/words.ts) and iOS's Extract.words. */
    fun words(code: String): String = when (code) {
        "too-many-entries" -> "This archive has more than 10,000 items, too many to extract here. $ON_COMPUTER"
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
        val session = AtomicReference<Throwable?>(null)
        fun refuse(code: String) { refused.compareAndSet(null, ExtractRefused(words(code))) }
        /*
         * What says itself after the clean-up, never as ToolFailed: the save path's own refusal (no room, read-only) or
         * stop, and the family's words when the archive's folder was let go of or proven a family's.
         */
        val saved = AtomicReference<Throwable?>(null)
        fun save(error: Throwable) {
            when (error) {
                is ArchiveSessionRefused, is NotAuthenticated -> session.compareAndSet(null, error)
                is SaveRefused, is SaveRunStopped, is com.hushos.app.data.families.FamilyFailure -> saved.compareAndSet(null, error)
            }
        }
        fun thrown(error: Throwable): Throwable = session.get() ?: saved.get() ?: refused.get() ?: error
    }

    /*
     * The save run once it has started, for the clean-up wherever the run stops. Once stopped, a run
     * registered late (its start answered after the Stop) is refused, and cancels itself before its first write.
     */
    internal class LateHolder<T : Any> {
        private val lock = Any()
        private var held: T? = null
        private var stopped = false
        val run: T? get() = synchronized(lock) { held }
        /* False when the run was stopped first: the caller cancels it. */
        fun set(run: T): Boolean = synchronized(lock) {
            if (stopped) return false
            held = run
            true
        }
        /* Stops it: the run held now, for its clean-up. */
        fun stop(): T? = synchronized(lock) { stopped = true; held }
    }

    /*
     * The arrays waiting for upload, held to the app's heap: each file's declared size is reserved
     * before it is inflated and given back when its upload lets the array go, so several files of a
     * sixty-fourth of memory never fill a heap the budget's 512 MB knows nothing of. One file always
     * fits when nothing else is held (the entry cap is at most a third of the heap already). At most
     * `uploads` uploads at once, however small the files.
     */
    internal class Allowance(private val bytes: Long, uploads: Int = UPLOADS_AT_ONCE) {
        private val lock = Object()
        private var held = 0L
        private val slots = java.util.concurrent.Semaphore(uploads)

        val holding: Long get() = synchronized(lock) { held }

        /* Waits, the watchdog told it is waiting, for room and a slot; fails when the run ends. */
        fun take(size: Long, control: RunControl) {
            while (!slots.tryAcquire(500, TimeUnit.MILLISECONDS)) control.progress()
            try {
                synchronized(lock) {
                    while (held > 0 && held + size > bytes) {
                        lock.wait(500)
                        control.progress()
                    }
                    held += size
                }
            } catch (error: Throwable) {
                slots.release()
                throw error
            }
        }

        fun give(size: Long) {
            synchronized(lock) {
                held = (held - size).coerceAtLeast(0)
                lock.notifyAll()
            }
            slots.release()
        }
    }

    const val UPLOADS_AT_ONCE = 4

    /* One file's hold on the budget's lease and the heap's allowance: given back exactly once, by its upload or by the clean-up. */
    internal class Held(private val lease: ImagesPdf.Lease, private val allowance: Allowance, private val size: Long) {
        private val given = java.util.concurrent.atomic.AtomicBoolean(false)
        fun lease() = lease
        fun release() {
            if (!given.compareAndSet(false, true)) return
            lease.release()
            allowance.give(size)
        }
    }

    /*
     * `work` on the run's thread over `open`'s session, under the run's `control` (OpenArchive.onRun): its reads under
     * the run, its close by a family's forget or proof ending the run, the family's words once it no longer stands.
     * A core refusal is kept by its code, the family's words and a 401 as themselves.
     */
    internal fun <T> reading(open: OpenArchive, control: RunControl, kept: Kept, work: (ZipArchiveSession) -> T): T =
        try {
            open.onRun(control, work)
        } catch (refused: ArchiveException.Refused) {
            kept.refuse(refused.code)
            throw refused
        } catch (error: Throwable) {
            kept.save(error)
            throw error
        }

    /* The words if `open` no longer stands (its family let go of, its workspace proven a family's): what it made is then removed. */
    private fun standing(open: OpenArchive) {
        open.refusal()?.let { throw com.hushos.app.data.families.FamilyFailure(it) }
    }

    /* The sheet's look: what the archive holds, and whether `password` opens it; throws ExtractRefused for a refusal. */
    suspend fun inspect(vault: Vault, archive: Opened, password: String?, limits: ExtractLimits): Inspection {
        // The archive's scope is taken before its key (Vault.openArchive), and it is registered: a family's forget or
        // proof closes it, and with it this look.
        val open = vault.openArchive(archive)
        val kept = Kept()
        return try {
            ToolRuns.shared.run("Reading ${archive.name}") { control ->
                reading(open, control, kept) { session ->
                    val plan = session.extractionPlan()
                    val said = when {
                        !plan.locked -> Password.NONE
                        password.isNullOrEmpty() -> Password.NEEDED
                        session.unlock(password, plan.lockedIndex, control) -> Password.OK
                        else -> Password.WRONG
                    }
                    Inspection(plan.files.size, plan.folders.size, plan.total.toLong(), plan.depth, plan.left.size, said)
                }
            }.also { standing(open) }
        } catch (error: kotlinx.coroutines.CancellationException) {
            throw kept.session.get() ?: kept.saved.get() ?: error
        } catch (error: Throwable) {
            throw kept.thrown(error)
        } finally {
            open.close()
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
     * (after the clean-up), ToolFailed or SaveRunStopped; whatever was made is gone by then. `heapBytes`:
     * the app's heap, a third of which the arrays waiting for upload may take together.
     */
    suspend fun run(writer: VaultSaveWriter, vault: Vault, journal: SaveRunJournal, archive: Opened, folder: Opened, password: String?,
                    limits: ExtractLimits, heapBytes: Long, progress: (Progress) -> Unit = {}, stopped: (SaveRunStopped) -> Unit = {}): Extracted {
        if (archive.node.parentId != folder.id || !archive.node.workspaceId.equals(folder.node.workspaceId, ignoreCase = true))
            throw ExtractRefused(toolFailedMessage())
        val job = kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]
        val stillOn = { job?.isActive != false }
        val destinationDepth = vault.api.children(folder.id, folder.node.workspaceId, null).ancestors.size
        val sources = writer.copySources(archive)
        // The archive's scope is taken before its key, and it is registered (Vault.openArchive): a family's forget or
        // proof closes it, ends the run, and what the run made is removed.
        val open = vault.openArchive(archive)
        val kept = Kept()
        val holdBytes = limits.holdBytes
        val name = folderName(archive.name)
        val holder = LateHolder<SaveRun>()
        val folders = AtomicReference<List<Opened>>(emptyList())
        val failure = AtomicReference<Throwable?>(null)
        val landed = AtomicInteger(0)
        val allowance = Allowance((heapBytes / 3).coerceAtLeast(holdBytes.toLong()))
        // Every file's hold not yet given back: the clean-up gives back what a dropped upload never ran to.
        val outstanding = java.util.concurrent.ConcurrentHashMap.newKeySet<Held>()
        val uploads = Executors.newFixedThreadPool(UPLOADS_AT_ONCE) { Thread(it, "extract-upload").apply { isDaemon = true } }
        val saving = java.util.Collections.synchronizedList(mutableListOf<Future<*>>())
        try {
            val left = ToolRuns.shared.run("Extracting ${archive.name}") { control ->
                reading(open, control, kept) { session ->
                        run {
                            val plan = session.extractionPlan()
                            if (plan.locked) {
                                if (password.isNullOrEmpty()) { kept.refuse("password"); throw ExtractRefused(words("password")) }
                                if (!session.unlock(password, plan.lockedIndex, control)) {
                                    kept.refuse("wrong-password")
                                    throw ExtractRefused(words("wrong-password"))
                                }
                            }
                            if (!fits(destinationDepth, plan.depth, limits)) {
                                kept.refuse("too-deep-here")
                                throw ExtractRefused(words("too-deep-here"))
                            }
                            // The room, the record and the whole tree, before the first file is inflated.
                            waiting(control) {
                                try {
                                    val started = SaveRun.start(writer, listOf(folder), plan.files.map { PlannedResult.Known(it.size, false) }, journal)
                                    // Stopped while it started: it is cancelled here, before its first write.
                                    if (!holder.set(started)) {
                                        started.cancel()
                                        throw kotlinx.coroutines.CancellationException("Cancelled.")
                                    }
                                    // No upload completes once the person stopped: what landed first is removed by the clean-up.
                                    started.holdTo(stillOn)
                                    val made = mutableListOf(started.folder(name, sources, folder))
                                    plan.folders.forEachIndexed { index, each ->
                                        made.add(started.folder(each.name, sources, made[each.parent.toInt()]))
                                        progress(Progress.Folders(index + 1, plan.folders.size))
                                    }
                                    folders.set(made)
                                } catch (error: Throwable) {
                                    kept.save(error)
                                    throw error
                                }
                            }
                            val started = holder.run ?: throw kotlinx.coroutines.CancellationException("Cancelled.")
                            val tree = folders.get()
                            for (file in plan.files) {
                                failure.get()?.let { throw it }
                                // Held whole, the file's declared size is charged; streamed, only what its stream holds.
                                val held = file.size <= holdBytes
                                val charge = if (held) file.size.toLong() else STREAM_BYTES
                                // Room on the heap and an upload slot, before a byte is inflated.
                                allowance.take(charge, control)
                                val hold = Held(ImagesPdf.Lease(), allowance, charge)
                                outstanding.add(hold)
                                val into = tree[file.folder.toInt()]
                                val stream = if (held) null else EntryStream(file.size.toLong(), control = control)
                                try {
                                    // Charged before a byte is inflated: waits while the process holds 512 MB of results not yet
                                    // uploaded, so a large file never sits in memory beside the ones waiting.
                                    hold.lease().take(charge.toULong(), ToolRuns.budget.produce(charge.toULong(), control))
                                    val bytes = if (held) session.extractFile(file.index, holdBytes, control) else null
                                    saving.add(uploads.submit {
                                        try {
                                            // Its folder let go of or proven a family's: nothing more lands.
                                            standing(open)
                                            if (stream != null) started.file(stream, file.name, null, sources, into)
                                            else started.file(bytes!!, file.name, null, sources, null, into)
                                            progress(Progress.Files(landed.incrementAndGet(), plan.files.size))
                                        } catch (error: Throwable) {
                                            // The entry refused or the run stopped (said by the run) is never the save path's failure.
                                            if (stream?.abandoned != true) kept.save(error)
                                            failure.compareAndSet(null, error)
                                            stream?.fail(error)
                                        } finally {
                                            hold.release()
                                            outstanding.remove(hold)
                                        }
                                    })
                                } catch (error: Throwable) {
                                    hold.release()
                                    outstanding.remove(hold)
                                    throw error
                                }
                                if (stream != null) {
                                    try {
                                        // Too large to hold: its upload reads it as the core inflates it, on this thread.
                                        session.extractFileTo(file.index, stream, control)
                                        // Every byte came and checked out: its last chunk may go.
                                        stream.finish()
                                    } catch (error: Throwable) {
                                        // Nothing of it completes: its upload fails reading, and is aborted.
                                        stream.abandon(error)
                                        throw error
                                    }
                                }
                            }
                            plan.left
                        }
                }
            }
            // Every upload, waited for as a coroutine: a Stop meanwhile ends the wait at once.
            for (each in saving.toList()) while (!each.isDone) kotlinx.coroutines.delay(50)
            failure.get()?.let { throw it }
            val started = holder.run ?: throw kotlinx.coroutines.CancellationException("Cancelled.")
            progress(Progress.Saving)
            if (!stillOn()) throw kotlinx.coroutines.CancellationException("Cancelled.")
            // Revoked while it saved: what it made is removed, never kept.
            standing(open)
            TextSave.end(started)
            return Extracted(folders.get().first(), left)
        } catch (error: Throwable) {
            // From here a run registered late cancels itself before its first write.
            val started = holder.stop()
            val how = started?.cancel()
            uploads.shutdownNow()
            // Uploads dropped from the queue never ran their finally: their holds go back here, once each.
            for (held in outstanding.toList()) held.release()
            outstanding.clear()
            if (how != null) stopped(how)
            kept.session.get()?.let { throw it }
            // Its folder let go of or proven a family's: the family's words, what was made removed.
            ((kept.saved.get() ?: error) as? com.hushos.app.data.families.FamilyFailure)?.let { throw it }
            if (how != null && (error is kotlinx.coroutines.CancellationException || !stillOn())) throw how
            kept.saved.get()?.let { throw it }
            val said = kept.thrown(error)
            // What could not be removed is said with the failure.
            if (how != null && how.cleanup == SaveCleanup.LEFT) throw ExtractRefused("${said.message ?: toolFailedMessage()} ${how.message}")
            if (error is kotlinx.coroutines.CancellationException) throw error
            throw said
        } finally {
            uploads.shutdown()
            open.close()
        }
    }
}

/* Why Extract stopped before anything was made, or what it found while inflating, in the person's words. */
class ExtractRefused(message: String) : Exception(message)
