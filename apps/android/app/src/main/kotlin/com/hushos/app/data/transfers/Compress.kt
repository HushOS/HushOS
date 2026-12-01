package com.hushos.app.data.transfers

import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.editor.TextSave
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.core.ArchiveException
import com.hushos.core.CompressItem
import com.hushos.core.CompressLimits
import com.hushos.core.CompressPlan
import com.hushos.core.PlannedResult
import com.hushos.core.ZipComposer
import com.hushos.core.compressLimits
import com.hushos.core.compressPlan
import com.hushos.core.compressZipName
import com.hushos.core.toolFailedMessage
import java.time.Instant
import kotlinx.coroutines.ensureActive
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicReference

/*
 * Compress (docs/file-tools-design.md, feature (f)), as the web and iOS do it: a selection of files and
 * folders into one zip in the folder they are in, "<name>.zip" for one item, else the folder's name
 * ("HushOS files.zip" at the top), the next free name there. The plan and the zip are the core's
 * (compressPlan, ZipComposer), held to the web's by e2e/fixtures/archives/compress.json: every folder
 * walked first (a directory entry each, empty ones kept), the caps counted as it goes; then, in one tool
 * run, every file read once for its CRC and packed size, the zip's exact length worked out, one upload
 * begun at that length, and the zip streamed into it through an EntryStream as each file is read again
 * and packed again (or taken from what the core kept). The save run is started first, room asked for
 * the zip at its most; a Stop, a refusal, a 402 or a sign-out cancels it, which aborts the upload or
 * removes the zip: all or nothing.
 */
object Compress {
    val limits: CompressLimits = compressLimits()

    /* What the zip's stream holds at most while it uploads, charged to the budget: the stream's 8 MiB, the chunk being sealed and its copy. */
    const val STREAM_BYTES = 24L shl 20

    /* Offered on any selection not in the Trash; where it may be saved is the caller's (mayEdit). */
    fun takes(items: List<Opened>): Boolean = items.isNotEmpty() && items.all { it.node.trashedAt == null }

    /* The zip's name before the next free number: the core's, as the web's compressZipName. */
    fun zipName(items: List<Opened>, folder: Opened): String =
        compressZipName(items.map { it.name }, if (folder.node.parentId == null) null else folder.name)

    private const val ON_COMPUTER = "Download them to make a zip on your computer."
    const val MIXED_FOLDERS = "These items are in different folders. Compress from one folder at a time."

    /* The words for a refusal, as the web's compressRefusals (lib/compress/words.ts) and iOS's Compress.words. */
    fun words(code: String): String = when (code) {
        "empty" -> "There’s nothing here to compress."
        "too-many-files" -> "These items hold more than 10,000 files, too many to compress here. $ON_COMPUTER"
        "too-many-folders" -> "These items hold more than 10,000 folders, too many to compress here. $ON_COMPUTER"
        "too-many-items" -> "These items hold more than 10,000 files and folders, too many to compress here. $ON_COMPUTER"
        "too-large" -> "These items come to more than 1 GB, too much to compress here. $ON_COMPUTER"
        "directory-too-large" -> "These items’ names are too long together to fit in a zip HushOS can open. Choose fewer items."
        else -> toolFailedMessage()
    }

    fun unreadable(name: String) = "“$name” can’t be read here, so it can’t go into a zip."

    /* A listing that files a row under another folder or drive, or answers for another folder: nothing of it goes into a zip. */
    const val LISTING_MISMATCH = "HushOS was sent a list of a folder that doesn’t match it, so no zip was made. Try again."

    /* The selection as walked: the plan, each item's node (by the plan's item), the items selected, and what the zip is made from. */
    class Walked internal constructor(val plan: CompressPlan, internal val nodes: List<Opened>, internal val top: List<Opened>, internal val sources: List<SaveSource>)

    /*
     * Walks the selection a level at a time and each folder a page at a time, each item after its folder
     * (Vault.listChildren, strict: every row opened and the folder's own, or the run refused), a file with no content or
     * size, or whose bytes the store lost, refusing the run by its name, the caps counted page by page: a selection past
     * them stops at the page that passes them, and a closed sheet stops it between pages. Blocking: call it on
     * Dispatchers.IO. Throws CompressRefused.
     */
    suspend fun walk(vault: Vault, selected: List<Opened>): Walked {
        val context = kotlinx.coroutines.currentCoroutineContext()
        val items = mutableListOf<CompressItem>()
        val nodes = mutableListOf<Opened>()
        var files = 0uL
        var folders = 0uL
        var total = 0uL
        fun add(node: Opened, parent: UInt?): UInt {
            if (node.isFolder) {
                if (++folders > limits.folders) throw CompressRefused(words("too-many-folders"))
            } else {
                val size = node.size
                val version = node.node.currentVersion
                if (version == null || version.objectStatus == "missing" || size == null) throw CompressRefused(unreadable(node.name))
                if (++files > limits.files) throw CompressRefused(words("too-many-files"))
                total += size.toULong()
                if (total > limits.inputBytes) throw CompressRefused(words("too-large"))
            }
            if (files + folders > limits.items) throw CompressRefused(words("too-many-items"))
            val modified = node.modifiedMillis
            items.add(
                CompressItem(
                    parent, node.name, node.isFolder, if (node.isFolder) 0uL else node.size!!.toULong(), modified,
                    modified?.let { TimeZone.getDefault().getOffset(it) / 1000 } ?: 0,
                ),
            )
            nodes.add(node)
            return (items.size - 1).toUInt()
        }
        var level = selected.mapNotNull { node -> add(node, null).takeIf { node.isFolder }?.let { it to node } }
        val children = HashMap<UInt, MutableList<UInt>>()
        while (level.isNotEmpty()) {
            val next = mutableListOf<Pair<UInt, Opened>>()
            for ((item, folder) in level) {
                // A closed sheet stops the walk between listings, and between pages of one.
                context.ensureActive()
                // From the server, never the catalogue, and nothing left out that didn't open: a zip quietly missing a file is
                // worse than none. Each page is counted as it comes, so a cap stops the listing at the page that passes it.
                try {
                    vault.listChildren(folder.id, folder.node.workspaceId, strict = true) { page ->
                        for (child in page) {
                            if (child.node.trashedAt != null) continue
                            val added = add(child, item)
                            children.getOrPut(item) { mutableListOf() }.add(added)
                            if (child.isFolder) next.add(added to child)
                        }
                        context.ensureActive()
                    }
                } catch (_: com.hushos.app.data.vault.ChildUnreadable) {
                    throw CompressRefused("An item in “${folder.name}” can’t be read here, so it can’t go into a zip.")
                } catch (_: com.hushos.app.data.vault.ListingMismatch) {
                    throw CompressRefused(LISTING_MISMATCH)
                }
            }
            level = next
        }
        // Sources bottom up: every item after its folder, so the last first.
        val built = HashMap<UInt, SaveSource>()
        // One trust snapshot for the walk, never a settings read per item.
        val priorOf = vault.copyPriors()
        for (index in items.indices.reversed()) {
            context.ensureActive()
            val node = nodes[index]
            val prior = priorOf(node)
            built[index.toUInt()] = if (node.isFolder) {
                SaveSource.OfFolder(prior.metadata, children[index.toUInt()].orEmpty().mapNotNull { built[it] }, prior.fromLink)
            } else SaveSource.of(prior)
        }
        val top = items.indices.filter { items[it].parent == null }
        val plan = try {
            compressPlan(items)
        } catch (refused: ArchiveException.Refused) {
            throw CompressRefused(words(refused.code))
        }
        return Walked(plan, nodes, top.map { nodes[it] }, top.map { built[it.toUInt()]!! })
    }

    sealed interface Progress {
        data class Reading(val done: Int, val of: Int) : Progress
        data object Saving : Progress
    }

    /*
     * Compresses `walked` into `folder` (the folder its items are in) as `name`, the next free name there. Blocking but
     * for the run, which suspends; call it from a coroutine on Dispatchers.IO. Throws SaveRefused (nothing was started),
     * CompressRefused, NotAuthenticated, CancellationException (after the clean-up), ToolFailed or SaveRunStopped;
     * whatever was made is gone by then.
     */
    suspend fun run(writer: VaultSaveWriter, vault: Vault, journal: SaveRunJournal, walked: Walked, folder: Opened, name: String,
                    progress: (Progress) -> Unit = {}, stopped: (SaveRunStopped) -> Unit = {}): Opened {
        if (walked.top.any { it.node.parentId != folder.id || !it.node.workspaceId.equals(folder.node.workspaceId, ignoreCase = true) })
            throw CompressRefused(MIXED_FOLDERS)
        val job = kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]
        val stillOn = { job?.isActive != false }
        val run = SaveRun.start(writer, listOf(folder), listOf(PlannedResult.Known(walked.plan.most, false)), journal)
        run.holdTo(stillOn)
        val composer = ZipComposer(walked.plan, limits.keepBytes)
        val refused = AtomicReference<String?>(null)
        // A 401 asking for an object's address mid-read: thrown as itself, for the session check.
        val session = AtomicReference<NotAuthenticated?>(null)
        val upload = Executors.newSingleThreadExecutor { Thread(it, "compress-upload").apply { isDaemon = true } }
        val saving = AtomicReference<Future<Opened>?>(null)
        val failure = AtomicReference<Throwable?>(null)
        val lease = ImagesPdf.Lease()
        val plan = walked.plan
        try {
            ToolRuns.shared.run("Compressing $name") { control ->
                try {
                    val files = plan.entries.count { !it.folder }
                    var done = 0
                    plan.entries.forEachIndexed { index, entry ->
                        if (entry.folder) return@forEachIndexed
                        // Each reader let go of (its chunks and key) as soon as its file is measured.
                        vault.toolReader(walked.nodes[entry.item.toInt()], control, refused = session).use { reader ->
                            composer.measure(index.toUInt(), reader, control)
                        }
                        progress(Progress.Reading(++done, files))
                    }
                    val length = composer.length()
                    // Charged before the upload holds a byte: waits while the process holds 512 MB of results not yet uploaded.
                    lease.take(STREAM_BYTES.toULong(), ToolRuns.budget.produce(STREAM_BYTES.toULong(), control))
                    val stream = EntryStream(length.toLong(), control = control)
                    saving.set(upload.submit<Opened> {
                        try {
                            run.file(stream, name, "application/zip", SaveSources.From(walked.sources), folder)
                        } catch (error: Throwable) {
                            failure.compareAndSet(null, error)
                            stream.fail(error)
                            throw error
                        }
                    })
                    progress(Progress.Saving)
                    try {
                        plan.entries.forEachIndexed { index, entry ->
                            if (composer.needsReading(index.toUInt())) {
                                vault.toolReader(walked.nodes[entry.item.toInt()], control, refused = session).use { reader ->
                                    composer.write(index.toUInt(), reader, stream, control)
                                }
                            } else composer.write(index.toUInt(), null, stream, control)
                        }
                        composer.finish(stream, control)
                        // Every byte written and every file checked: the last chunk may go.
                        stream.finish()
                    } catch (error: Throwable) {
                        // Nothing of it completes: its upload fails reading, and is aborted.
                        stream.abandon(error)
                        throw error
                    }
                } catch (core: ArchiveException.Refused) {
                    refused.compareAndSet(null, core.code)
                    throw core
                }
            }
            // The upload, waited for as a coroutine: a Stop meanwhile ends the wait at once.
            val future = saving.get() ?: throw ToolFailed()
            while (!future.isDone) kotlinx.coroutines.delay(50)
            failure.get()?.let { throw it }
            val saved = try {
                future.get()
            } catch (failed: java.util.concurrent.ExecutionException) {
                throw failed.cause ?: failed
            }
            if (!stillOn()) throw kotlinx.coroutines.CancellationException("Cancelled.")
            TextSave.end(run)
            return saved
        } catch (error: Throwable) {
            val how = run.cancel()
            saving.get()?.cancel(true)
            stopped(how)
            session.get()?.let { throw it }
            if (error is kotlinx.coroutines.CancellationException || !stillOn()) throw how
            failure.get()?.let { if (it is SaveRefused || it is SaveRunStopped) throw it }
            if (error is SaveRefused || error is SaveRunStopped) throw error
            refused.get()?.let { code ->
                val words = words(code)
                throw CompressRefused(if (how.cleanup == SaveCleanup.LEFT) "$words ${how.message}" else words)
            }
            throw error
        } finally {
            lease.release()
            upload.shutdown()
            composer.closeComposer()
        }
    }
}

/* Why Compress stopped before anything was made, or what it found, in the person's words. */
class CompressRefused(message: String) : Exception(message)
