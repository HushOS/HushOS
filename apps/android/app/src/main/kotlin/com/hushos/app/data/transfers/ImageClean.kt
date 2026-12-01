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
        "image/heic" to "heic", "image/heif" to "heic",
    )
    private val BY_EXTENSION = mapOf(
        "jpg" to "jpeg", "jpeg" to "jpeg", "jpe" to "jpeg", "png" to "png", "webp" to "webp", "heic" to "heic", "heif" to "heic",
    )

    /*
     * Whether Remove location and camera details is offered for `item`, and how: JPEG, PNG and WebP cleaned as themselves,
     * HEIC as JPEG. Null for folders, everything else (GIF, APNG and HEIF sequences, which move, AVIF and BMP, as on
     * the web) and a file with no content or whose object is missing. A typed kind decides; the name only without one.
     * A file whose bytes move although its type says still is refused when it is read (`cleaned`).
     */
    fun plan(item: Opened): Plan? {
        val version = item.node.currentVersion
        if (item.isFolder || version == null || version.objectStatus == "missing" || item.node.parentId == null) return null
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

    fun unknownVersionWords(name: String) =
        "“$name” was saved without location and camera details, but HushOS couldn’t tell which version that is, so nothing was deleted or shared. Check Versions, then try again."
    fun animatedWords(name: String) = "“$name” moves, and only its first frame would be kept, so it wasn’t cleaned or shared."

    fun staleWords(name: String) = "“$name” changed since you opened it, so nothing was replaced or shared. Try again."
    fun purgeWords(name: String) =
        "“$name” was saved without location and camera details, but its earlier versions couldn’t all be deleted, so nothing was shared. Delete them from Versions, then try again."

    /*
     * The cleaning itself: Convert's conversion in the image's own format, at its own size, no EXIF put back (only the
     * colour profile stays) and the orientation drawn into the pixels.
     */
    fun cleaned(bytes: ByteArray, format: ImageFormat, maxPixels: Long, maxOutput: Long, check: () -> Unit = {}): ImageConvert.Converted {
        // All of it or nothing: a moving image would come out as its first frame.
        if (isAnimated(bytes)) throw ImageConvert.Refused("animated")
        return ImageConvert.convert(bytes, format, longest = null, strip = true, maxPixels = maxPixels, maxOutput = maxOutput, check = check)
    }

    /*
     * Whether the bytes hold more than one picture to show in turn: an animated WebP (its extended header's flag, or an
     * animation chunk), an animated PNG (acTL before the image data), a GIF of several frames, or a HEIF sequence (by its
     * brands). The web's `lib/images/animated.ts`, held to the same fixtures. Reads only the container's structure.
     */
    fun isAnimated(bytes: ByteArray): Boolean {
        fun ascii(at: Int, length: Int) = if (at + length > bytes.size) "" else String(bytes, at, length, Charsets.ISO_8859_1)
        fun u8(at: Int) = bytes[at].toInt() and 0xFF
        fun u32be(at: Int) = (u8(at).toLong() shl 24) or (u8(at + 1).toLong() shl 16) or (u8(at + 2).toLong() shl 8) or u8(at + 3).toLong()
        fun u32le(at: Int) = (u8(at + 3).toLong() shl 24) or (u8(at + 2).toLong() shl 16) or (u8(at + 1).toLong() shl 8) or u8(at).toLong()
        val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
        if (bytes.size >= 12 && ascii(0, 4) == "RIFF" && ascii(8, 4) == "WEBP") {
            var at = 12L
            while (at + 8 <= bytes.size) {
                val i = at.toInt()
                val type = ascii(i, 4)
                val size = u32le(i + 4)
                if (type == "VP8X" && i + 9 <= bytes.size && (u8(i + 8) and 0x02) != 0) return true
                if (type == "ANIM" || type == "ANMF") return true
                at += 8 + size + (size and 1)
            }
            return false
        }
        if (bytes.size >= 8 && bytes.copyOfRange(0, 8).contentEquals(png)) {
            var at = 8L
            while (at + 8 <= bytes.size) {
                val i = at.toInt()
                val length = u32be(i)
                when (ascii(i + 4, 4)) {
                    "acTL" -> return true
                    "IDAT", "IEND" -> return false
                }
                at += 12 + length
            }
            return false
        }
        if (bytes.size >= 13 && ascii(0, 4) == "GIF8") {
            var at = 13
            if (u8(10) and 0x80 != 0) at += 3 * (1 shl ((u8(10) and 0x07) + 1))
            var frames = 0
            fun skipSubBlocks() {
                while (at < bytes.size) {
                    val size = u8(at)
                    at += 1
                    if (size == 0) return
                    at += size
                }
            }
            while (at < bytes.size && frames < 2) {
                when (u8(at)) {
                    0x3B -> break
                    0x21 -> { at += 2; skipSubBlocks() }
                    0x2C -> {
                        frames++
                        if (at + 10 > bytes.size) break
                        val flags = u8(at + 9)
                        at += 10
                        if (flags and 0x80 != 0) at += 3 * (1 shl ((flags and 0x07) + 1))
                        at += 1
                        skipSubBlocks()
                    }
                    else -> break
                }
            }
            return frames > 1
        }
        if (bytes.size >= 12 && ascii(4, 4) == "ftyp") {
            val end = minOf(u32be(0), bytes.size.toLong()).toInt()
            val brands = mutableSetOf(ascii(8, 4))
            var at = 16
            while (at + 4 <= end) { brands += ascii(at, 4); at += 4 }
            return listOf("msf1", "hevs", "avis").any { it in brands }
        }
        return false
    }

    /* The save run as cleaning uses it: one result, a new file or a new version, then kept or deleted. */
    interface Run {
        /* The new file, and the version it minted (null when that can't be told). */
        fun file(bytes: ByteArray, name: String, mime: String, sources: SaveSources, thumbnail: ByteArray?, folder: Opened): Pair<Opened, String?>
        fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String,
                    thumbnail: ByteArray?): VersionSaved
        fun end()
        fun cancel(): SaveRunStopped?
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

    /*
     * What the sheet shares now (the new copy, or the original once replaced), the cleaned version as this save minted it
     * (the grant is held to it), and what becomes of it after.
     */
    class Cleaned(val item: Opened, val versionId: String, private val run: Run?) {
        /* The share or link was made: the copy is kept and its run's record goes. */
        fun keep() { run?.end() }
        /*
         * The share or link wasn't made: the copy is deleted for good, and how that went comes back (null with no copy), so
         * one that may still be there is said. A replaced original stays as it now is.
         */
        fun drop(): SaveRunStopped? = run?.cancel()
    }

    /*
     * Makes the cleaned image and saves it as `mode` asks; returns what to share. `startedFrom` is the version the sheet
     * opened: what is read and what a replacement saves on top of, never one a refresh brought in since. Throws when
     * nothing may be shared: a cancel, a refusal (in words), a moving image, a stale original, a version that can't be
     * told, or earlier versions that couldn't all be deleted. On a throw, any new file it made is gone again. Blocking
     * but for the clean; call it on Dispatchers.IO.
     */
    suspend fun make(drive: Drive, item: Opened, mode: Mode, startedFrom: String): Cleaned {
        val plan = plan(item)
        if (plan == null || (mode == Mode.REPLACE && !plan.replaceable)) throw ImageConvertRefused(toolFailedMessage())
        val (folder, listed) = drive.target(item)
        val file = listed ?: throw ImageConvertRefused("This file isn’t in its folder any more.")
        // What is about to be read, checked as it is listed now (never only as the sheet saw it): the version the sheet
        // opened, of a kind this cleans the same way, within the size; else nothing is read.
        if (file.node.currentVersion?.id != startedFrom || plan(file) != plan) throw ImageConvertRefused(staleWords(item.name))
        if ((file.size ?: 0L).toULong() > imageConvertLimits(0uL).maxBytes)
            throw ImageConvertRefused("“${item.name}” is larger than 64 MB, too large to clean here.")
        val sources = drive.sources(file)
        val job = kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]
        val stillOn = { job?.isActive != false }
        if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
        val run = drive.start(listOf(if (mode == Mode.COPY) folder else file), listOf(PlannedResult.FromSources((file.size ?: 0L).toULong(), true)))
        var ended = false
        try {
            val (converted, release) = drive.clean(file, plan.format)
            try {
                if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
                when (mode) {
                    Mode.COPY -> {
                        val (copy, versionId) = run.file(converted.bytes, cleanedName(item.name, plan.format), ImageConvert.mime(plan.format), sources,
                            converted.thumbnail, folder)
                        // Stopped while it uploaded: what landed goes, never handed over.
                        if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
                        // Its version as minted, or the grant can't be held to it: the copy goes.
                        return Cleaned(copy, versionId ?: throw ImageConvertRefused(toolFailedMessage()), run)
                    }
                    Mode.REPLACE -> {
                        val saved = run.version(converted.bytes, file, folder, startedFrom, sources, ImageConvert.mime(plan.format),
                            converted.thumbnail)
                        // The new version is kept whatever happens next: the run's record goes now.
                        ended = true
                        run.end()
                        return when (saved) {
                            is VersionSaved.Stale -> throw ImageConvertRefused(staleWords(item.name))
                            is VersionSaved.Saved -> {
                                // Nothing is deleted on a guess about which version this save made.
                                val versionId = saved.versionId ?: throw ImageConvertRefused(unknownVersionWords(item.name))
                                Cleaned(purgeEarlier(drive, saved.item, versionId, item.name, stillOn), versionId, null)
                            }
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
     * Deletes every version of the file but `kept` (the one this save minted), as Versions deletes one. The list deleted
     * from is the one checked: its current version must be `kept` before anything goes, so someone else's save since is
     * never touched. A stop (the sheet closed) ends it before the next deletion. The list is read again after: only
     * `kept` may be left.
     */
    internal fun purgeEarlier(drive: Drive, landed: Opened, kept: String, name: String, stillOn: () -> Boolean = { true }): Opened {
        val listed = drive.versions(landed)
        val current = listed.firstOrNull { it.current }
        if (current == null || current.id != kept) throw ImageConvertRefused(purgeWords(name))
        for (version in listed) {
            if (version.id == kept) continue
            if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
            runCatching { drive.discard(version, landed) }
        }
        val left = drive.versions(landed)
        if (left.size != 1 || left[0].id != kept || !left[0].current) throw ImageConvertRefused(purgeWords(name))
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
            override fun file(bytes: ByteArray, name: String, mime: String, sources: SaveSources, thumbnail: ByteArray?, folder: Opened): Pair<Opened, String?> {
                val minted = java.util.concurrent.atomic.AtomicReference<String?>(null)
                return run.file(bytes, name, mime, sources, thumbnail, folder, minted) to minted.get()
            }
            override fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String,
                                 thumbnail: ByteArray?) = run.version(bytes, file, folder, startedFrom, sources, mime, thumbnail)
            override fun end() { TextSave.end(run) }
            override fun cancel(): SaveRunStopped? = run.cancel()
        }
    }
    override fun versions(item: Opened): List<VersionListView> = vault.versions(item.id)
    override fun discard(version: VersionListView, item: Opened) = vault.discardVersion(item, version)
}
