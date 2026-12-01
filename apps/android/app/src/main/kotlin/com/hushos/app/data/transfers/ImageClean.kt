package com.hushos.app.data.transfers

import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.editor.TextSave
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.core.ImageFormat
import com.hushos.core.PlannedResult
import com.hushos.core.imageConvertLimits
import com.hushos.core.imageConvertedName
import com.hushos.core.toolFailedMessage

/*
 * Sharing a photo without where it was taken (docs/editing-design.md, "As built: cleaned share copies"), as the web's
 * `lib/images/clean-copy.ts` and the iPhone's ImageClean.swift do: Who can open this?'s Remove location and camera
 * details. The image goes through Convert's own path (ImageConvert.produce: ImageDecoder, Bitmap.compress) in its own
 * format at its own size, with nothing but the colour profile kept (no EXIF is put back) and the orientation drawn into
 * the pixels, and is saved through the save path, signed as its source is. Then either a new file beside it,
 * "<name> (cleaned).<ext>" (the next free name on a clash), which the sheet shares or links in its place, or a new version
 * of the original after which every earlier version is deleted, so the file shared holds none of them. Uploads are never
 * cleaned; only what the person asks for here.
 */
object ImageClean {
    enum class Mode { COPY, REPLACE }

    /* What the cleaned image is written as (its own format, JPEG for HEIC), and whether the original may be replaced. */
    data class Plan(val format: ImageFormat, val replaceable: Boolean)

    private val BY_MIME = mapOf(
        "image/jpeg" to "jpeg", "image/jpg" to "jpeg", "image/pjpeg" to "jpeg", "image/png" to "png", "image/webp" to "webp",
        "image/heic" to "heic", "image/heif" to "heic", "image/heic-sequence" to "heic", "image/heif-sequence" to "heic",
    )
    private val BY_EXTENSION = mapOf(
        "jpg" to "jpeg", "jpeg" to "jpeg", "jpe" to "jpeg", "png" to "png", "webp" to "webp", "heic" to "heic", "heif" to "heic",
    )

    /*
     * Whether Remove location and camera details is offered for `item`, and how: JPEG, PNG and WebP cleaned as themselves,
     * HEIC as JPEG. Null for folders, everything else (GIF, AVIF, BMP among them, as on the web) and a file with no
     * content. A typed kind decides; the name only without one.
     */
    fun plan(item: Opened): Plan? {
        if (item.isFolder || item.node.currentVersion == null || item.node.parentId == null) return null
        val mime = item.metadata.mime?.lowercase()?.substringBefore(';')?.trim()
        val kind = if (!mime.isNullOrEmpty() && mime != "application/octet-stream") BY_MIME[mime]
        else BY_EXTENSION[item.name.substringAfterLast('.', "").lowercase().takeIf { item.name.lastIndexOf('.') > 0 } ?: ""]
        return when (kind) {
            "jpeg" -> Plan(ImageFormat.JPEG, true)
            "png" -> Plan(ImageFormat.PNG, true)
            "webp" -> Plan(ImageFormat.WEBP, true)
            "heic" -> Plan(ImageFormat.JPEG, false)
            else -> null
        }
    }

    /* "IMG_0001.HEIC" cleaned: "IMG_0001 (cleaned).jpg", the core's converted name of "IMG_0001 (cleaned).HEIC". */
    fun cleanedName(name: String, format: ImageFormat): String = imageConvertedName(sourceForCopy(name), format, false)

    internal fun sourceForCopy(name: String): String {
        val dot = name.lastIndexOf('.')
        val base = (if (dot > 0) name.substring(0, dot) else name).trim().ifEmpty { "Image" }
        return "$base (cleaned)" + (if (dot > 0) name.substring(dot) else "")
    }

    /* "Maya Lee, Sam Park and anyone with a link could already have opened or kept it.", or nothing. */
    fun alreadyOpened(names: List<String>, linked: Boolean): String {
        val shown = if (names.size <= 3) names else names.take(2) + "${names.size - 2} others"
        val parts = shown + if (linked) listOf("anyone with a link") else emptyList()
        if (parts.isEmpty()) return ""
        val subject = if (parts.size == 1) parts[0] else parts.dropLast(1).joinToString(", ") + " and " + parts.last()
        return "$subject could already have opened or kept it."
    }

    fun staleWords(name: String) = "“$name” changed since you opened it, so nothing was replaced or shared. Try again."
    fun purgeWords(name: String) =
        "“$name” was saved without location and camera details, but its earlier versions couldn’t all be deleted, so nothing was shared. Delete them from Versions, then try again."

    /*
     * The cleaning itself: Convert's conversion in the image's own format, at its own size, no EXIF put back (only the
     * colour profile stays) and the orientation drawn into the pixels.
     */
    fun cleaned(bytes: ByteArray, format: ImageFormat, maxPixels: Long, maxOutput: Long, check: () -> Unit = {}): ImageConvert.Converted =
        ImageConvert.convert(bytes, format, longest = null, strip = true, maxPixels = maxPixels, maxOutput = maxOutput, check = check)

    /* The save run as cleaning uses it: one result, a new file or a new version, then kept or deleted. */
    interface Run {
        fun file(bytes: ByteArray, name: String, mime: String, sources: SaveSources, thumbnail: ByteArray?, folder: Opened): Opened
        fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String,
                    thumbnail: ByteArray?): VersionSaved
        fun end()
        fun cancel()
    }

    /* The vault's side: the file in its folder as listed now, its bytes cleaned, the save path, its versions. */
    interface Drive {
        fun target(item: Opened): Pair<Opened, Opened?>
        /* `item` read in a tool run and cleaned (ImageClean.cleaned) as `format`; the result's room goes back through the second. */
        suspend fun clean(item: Opened, format: ImageFormat): Pair<ImageConvert.Converted, () -> Unit>
        fun sources(item: Opened): SaveSources
        fun start(targets: List<Opened>, results: List<PlannedResult>): Run
        fun versions(item: Opened): List<VersionListView>
        fun discard(version: VersionListView, item: Opened)
    }

    /* What the sheet shares now (the new copy, or the original once replaced), and what becomes of it after. */
    class Cleaned(val item: Opened, private val run: Run?) {
        /* The share or link was made: the copy is kept and its run's record goes. */
        fun keep() { run?.end() }
        /* The share or link wasn't made: the copy is deleted for good. A replaced original stays as it now is. */
        fun drop() { run?.cancel() }
    }

    /*
     * Makes the cleaned image and saves it as `mode` asks; returns what to share. Throws when nothing may be shared: a
     * cancel, a refusal (in words), a stale original, or earlier versions that couldn't all be deleted. On a throw, any
     * new file it made is gone again. Blocking but for the clean; call it on Dispatchers.IO.
     */
    suspend fun make(drive: Drive, item: Opened, mode: Mode): Cleaned {
        val plan = plan(item)
        if (plan == null || (mode == Mode.REPLACE && !plan.replaceable)) throw ImageConvertRefused(toolFailedMessage())
        if ((item.size ?: 0L).toULong() > imageConvertLimits(0uL).maxBytes)
            throw ImageConvertRefused("“${item.name}” is larger than 64 MB, too large to clean here.")
        val (folder, listed) = drive.target(item)
        val file = listed ?: throw ImageConvertRefused("This file isn’t in its folder any more.")
        val startedFrom = item.node.currentVersion?.id
        val sources = drive.sources(file)
        val job = kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]
        val stillOn = { job?.isActive != false }
        val run = drive.start(listOf(if (mode == Mode.COPY) folder else file), listOf(PlannedResult.FromSources((file.size ?: 0L).toULong(), true)))
        var ended = false
        try {
            val (converted, release) = drive.clean(file, plan.format)
            try {
                if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
                when (mode) {
                    Mode.COPY -> {
                        val copy = run.file(converted.bytes, cleanedName(item.name, plan.format), ImageConvert.mime(plan.format), sources,
                            converted.thumbnail, folder)
                        // Stopped while it uploaded: what landed goes, never handed over.
                        if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
                        return Cleaned(copy, run)
                    }
                    Mode.REPLACE -> {
                        val saved = run.version(converted.bytes, file, folder, startedFrom, sources, ImageConvert.mime(plan.format),
                            converted.thumbnail)
                        // The new version is kept whatever happens next: the run's record goes now.
                        ended = true
                        run.end()
                        return when (saved) {
                            is VersionSaved.Stale -> throw ImageConvertRefused(staleWords(item.name))
                            is VersionSaved.Saved -> Cleaned(purgeEarlier(drive, saved.item, saved.versionId, item.name), null)
                        }
                    }
                }
            } finally {
                release()
            }
        } catch (error: Throwable) {
            // What the run made goes (a copy); a version that landed stays, its run already ended.
            if (!ended) run.cancel()
            throw error
        }
    }

    /*
     * Deletes every version of the file but `kept` (the one the cleaning published), as Versions deletes one, then reads
     * the list again: only the cleaned version may be left.
     */
    internal fun purgeEarlier(drive: Drive, landed: Opened, kept: String?, name: String): Opened {
        val listed = drive.versions(landed)
        val current = listed.firstOrNull { it.current }
        if (current == null || (kept != null && current.id != kept)) throw ImageConvertRefused(purgeWords(name))
        for (version in listed) if (version.id != current.id) runCatching { drive.discard(version, landed) }
        val left = drive.versions(landed)
        if (left.size != 1 || left[0].id != current.id) throw ImageConvertRefused(purgeWords(name))
        return landed
    }
}

/* The app's drive: the vault, Convert's own conversion, the save path. Call from Dispatchers.IO. */
class VaultCleanDrive(
    private val writer: VaultSaveWriter,
    private val vault: Vault,
    private val journal: SaveRunJournal,
    private val deviceMemory: Long,
    private val heapBytes: Long,
) : ImageClean.Drive {
    override fun target(item: Opened): Pair<Opened, Opened?> = writer.editTarget(item)
    override suspend fun clean(item: Opened, format: ImageFormat): Pair<ImageConvert.Converted, () -> Unit> {
        val lease = ImagesPdf.Lease()
        val maxPixels = ImageConvert.maxPixels(deviceMemory)
        return try {
            ImageConvert.produce(vault, item, heapBytes, lease) { bytes, check ->
                // A third of the heap for the result, as Convert's: the source has another third.
                ImageClean.cleaned(bytes, format, maxPixels, heapBytes / 6, check)
            } to { lease.release() }
        } catch (error: Throwable) {
            lease.release()
            throw error
        }
    }
    override fun sources(item: Opened): SaveSources = writer.copySources(item)
    override fun start(targets: List<Opened>, results: List<PlannedResult>): ImageClean.Run {
        val run = SaveRun.start(writer, targets, results, journal)
        return object : ImageClean.Run {
            override fun file(bytes: ByteArray, name: String, mime: String, sources: SaveSources, thumbnail: ByteArray?, folder: Opened) =
                run.file(bytes, name, mime, sources, thumbnail, folder)
            override fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String,
                                 thumbnail: ByteArray?) = run.version(bytes, file, folder, startedFrom, sources, mime, thumbnail)
            override fun end() { TextSave.end(run) }
            override fun cancel() { run.cancel() }
        }
    }
    override fun versions(item: Opened): List<VersionListView> = vault.versions(item.id)
    override fun discard(version: VersionListView, item: Opened) = vault.discardVersion(item, version)
}
