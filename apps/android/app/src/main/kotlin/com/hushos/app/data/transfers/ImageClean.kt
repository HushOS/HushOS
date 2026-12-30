package com.hushos.app.data.transfers

import com.hushos.app.data.vault.ChangesShown
import com.hushos.app.data.editor.TextSave
import com.hushos.app.data.families.requireShareableNow
import com.hushos.app.data.vault.FileHistory
import com.hushos.app.data.vault.FileVersions
import com.hushos.app.data.vault.HistoryPurge
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.VaultHistory
import com.hushos.app.data.vault.versionsNow
import com.hushos.core.ImageFormat
import com.hushos.core.PlannedResult
import com.hushos.core.imageConvertLimits
import com.hushos.core.imageConvertedName
import com.hushos.core.toolFailedMessage
import kotlinx.coroutines.async
import kotlinx.coroutines.ensureActive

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

    /* Remove location and camera details as it stands when Share or New link is pressed: frozen then. */
    enum class Choice(val mode: Mode?) { OFF(null), COPY(Mode.COPY), REPLACE(Mode.REPLACE), CANT(null) }

    /*
     * What a share or a new link goes to. Only the option switched off (`on` false) leads to the item as it is: switched on,
     * an item that can't be cleaned any more (`plan` null: renamed out of the only sign of its format, its object missing)
     * or not in its place now (`offered` null) is CANT, and nothing is shared (cantWords).
     */
    fun choice(on: Boolean, mode: Mode, plan: Plan?, offered: Plan?): Choice = when {
        !on -> Choice.OFF
        plan == null || offered == null -> Choice.CANT
        offered.replaceable && mode == Mode.REPLACE -> Choice.REPLACE
        else -> Choice.COPY
    }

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

    /* Said of the copy, after why the share or link failed: kept for someone's change or share, or not removed. */
    fun changedCopyWords(copy: String) = "“$copy” was changed or shared meanwhile, so it was kept."
    fun leftCopyWords(copy: String) = "“$copy” is still in the folder."
    fun unsureWords(copy: String) = "“$copy” may have been shared, so it was kept. Check who can open it."
    fun cantWords(name: String) = "Nothing was shared: “$name” can’t be cleaned now. Turn the option off to share it with its details."

    fun unknownVersionWords(name: String) =
        "“$name” was cleaned but not shared: HushOS couldn’t tell which version is new. Check Versions, then try again."
    fun animatedWords(name: String) = "“$name” is animated, so it can’t be cleaned. Nothing was shared."

    fun staleWords(name: String) = "“$name” changed, so nothing was shared. Try again."
    /*
     * Whether this person may replace a file and delete the original: only when every version it has, the current one
     * included, is theirs to delete. Otherwise the original would stay in the file's history after they were told it goes. Null:
     * the server doesn't tell this account of every version, and never then.
     */
    fun mayReplaceOriginal(now: FileVersions?): Boolean = now != null && now.versions.isNotEmpty() && now.versions.all { it.mayDelete }

    /*
     * Asked as "Replace and delete the original?" opens: every version is this person's to delete, or it says no, and the file's
     * changes as they are then, null where the server doesn't say. The answer to the question is good for those alone (`make`), so
     * without them there is none to give.
     */
    fun asks(now: FileVersions?, name: String): ChangesShown? {
        if (!mayReplaceOriginal(now)) throw ImageConvertRefused(notYoursToReplaceWords(name))
        return ChangesShown.of(now)
    }

    const val UNCOUNTED = "Couldn’t check its earlier versions."

    fun notYoursToReplaceWords(name: String) =
        "Only a family manager can delete the original of “$name”. Save a new file instead."

    fun purgeWords(name: String) =
        "“$name” was cleaned but not shared: earlier versions are still there. Delete them in Versions, then try again."

    /* The same for whoever may not delete them there either. */
    fun purgeNotYoursWords(name: String) = "“$name” was cleaned but not shared: earlier versions are still there."

    fun purgeUnsupportedWords(name: String) =
        "“$name” was cleaned but not shared: this server can’t delete its earlier versions until it’s updated."

    /*
     * The cleaning itself: Convert's conversion in the image's own format, at its own size, no EXIF put back (only the
     * colour profile stays) and the orientation drawn into the pixels.
     */
    fun cleaned(bytes: ByteArray, format: ImageFormat, maxPixels: Long, maxOutput: Long, check: () -> Unit = {}): ImageConvert.Converted {
        // All of it or nothing: a moving image would come out as its first frame.
        if (isAnimated(bytes)) throw ImageConvert.Refused("animated")
        // Nor a photo with a video beside it: the picture would come out, the video wouldn't.
        if (isMotionPhoto(bytes)) throw ImageConvert.Refused("motion")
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
            // Each brand compared where it lies, never collected, and only so many read: a file claiming more is refused.
            val sequence = listOf("msf1", "hevs", "avis")
            if (ascii(8, 4) in sequence) return true
            val end = minOf(u32be(0), bytes.size.toLong()).toInt()
            var at = 16
            var read = 0
            while (at + 4 <= end) {
                if (++read > MAX_BRANDS) return true
                if (ascii(at, 4) in sequence) return true
                at += 4
            }
            return false
        }
        return false
    }

    /* At most this many compatible brands are read; a longer list is taken for a sequence. */
    private const val MAX_BRANDS = 64

    /*
     * Whether a photo carries a video beside its picture: a motion photo as a Pixel or a Samsung phone writes one, a JPEG with
     * a short MP4 after it (named in its XMP, GCamera:MotionPhoto or the older MicroVideo set to 1, or marked by Samsung's
     * MotionPhoto_Data trailer), or a HEIF one with its video in a top-level mpvd box. Cleaning keeps only the picture, and a
     * replacement would delete the only version with the video, so such a file is refused. The web's isMotionPhoto
     * (animated.ts), held to the same fixtures (make_motion.py). Bounded by the bytes.
     */
    fun isMotionPhoto(bytes: ByteArray): Boolean {
        fun ascii(at: Int, length: Int) = if (at < 0 || at + length > bytes.size) "" else String(bytes, at, length, Charsets.ISO_8859_1)
        fun u8(at: Int) = bytes[at].toInt() and 0xFF
        fun u32be(at: Int) = if (at < 0 || at + 4 > bytes.size) 0L
            else (u8(at).toLong() shl 24) or (u8(at + 1).toLong() shl 16) or (u8(at + 2).toLong() shl 8) or u8(at + 3).toLong()
        fun find(text: String, from: Int): Int {
            val needle = text.toByteArray(Charsets.ISO_8859_1)
            var at = maxOf(from, 0)
            while (at + needle.size <= bytes.size) {
                if (bytes[at] == needle[0]) {
                    var match = true
                    for (i in 1 until needle.size) if (bytes[at + i] != needle[i]) { match = false; break }
                    if (match) return at
                }
                at++
            }
            return -1
        }
        if (bytes.size >= 4 && u8(0) == 0xFF && u8(1) == 0xD8) {
            var at = 2
            var scan = bytes.size
            while (at + 4 <= bytes.size) {
                if (u8(at) != 0xFF) break
                val marker = u8(at + 1)
                if (marker == 0xFF) { at += 1; continue }
                if (marker == 0x01 || marker in 0xD0..0xD8) { at += 2; continue }
                if (marker == 0xDA || marker == 0xD9) { scan = at; break }
                val length = (u8(at + 2) shl 8) or u8(at + 3)
                val start = at + 4
                val end = minOf(at + 2 + length, bytes.size)
                if (marker == 0xE1 && end - start > XMP_SIGNATURE.length && ascii(start, XMP_SIGNATURE.length) == XMP_SIGNATURE &&
                    MOTION_XMP.containsMatchIn(String(bytes, start, end - start, Charsets.ISO_8859_1))) return true
                if (length < 2) break
                at += 2 + length
            }
            if (find("MotionPhoto_Data", scan) >= 0) return true
            var ftyp = find("ftyp", maxOf(scan, 4))
            while (ftyp >= 0 && ftyp + 8 <= bytes.size) {
                val size = u32be(ftyp - 4)
                if (size in 16..4096 && ascii(ftyp + 4, 4) in VIDEO_BRANDS) return true
                ftyp = find("ftyp", ftyp + 1)
            }
            return false
        }
        if (bytes.size >= 12 && ascii(4, 4) == "ftyp") {
            var at = 0L
            repeat(MAX_BRANDS) {
                if (at + 8 > bytes.size) return false
                val i = at.toInt()
                var size = u32be(i)
                if (ascii(i + 4, 4) == "mpvd") return true
                if (size == 1L) {
                    if (i + 16 > bytes.size || u32be(i + 8) != 0L) return false
                    size = u32be(i + 12)
                }
                if (size < 8) return false
                at += size
            }
        }
        return false
    }

    private const val XMP_SIGNATURE = "http://ns.adobe.com/xap/1.0/\u0000"
    private val MOTION_XMP = Regex("""(?:MotionPhoto|MicroVideo)(?:="1"|>1<)""")
    private val VIDEO_BRANDS = setOf("mp41", "mp42", "isom", "iso2", "iso4", "iso5", "iso6", "avc1", "qt  ")

    /* The save run as cleaning uses it: one result, a new file or a new version, then kept or deleted. */
    interface Run {
        /* The new file, and the version it minted (null when that can't be told). */
        fun file(bytes: ByteArray, name: String, mime: String, sources: SaveSources, thumbnail: ByteArray?, folder: Opened): Pair<Opened, String?>
        fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String,
                    thumbnail: ByteArray?): VersionSaved
        fun end()
        /*
         * The new file is the folder's like any other: the run is over and its record gone, so neither a cancel, a sign-out
         * nor the next launch's recovery deletes it by its id. False when the record couldn't be retired.
         */
        fun retire(): Boolean
        fun cancel(): SaveRunStopped?
        /* Asked right before the completion is sent (SaveRun.holdTo): once false, nothing lands. */
        fun holdTo(stillOn: () -> Boolean)
    }

    /* The vault's side: the file in its folder as listed now, its bytes cleaned, the save path, its versions. */
    interface Drive {
        /* Throws, in words, when `item` may not be shared as things are now (a family's setting and roles asked afresh). */
        fun requireShareable(item: Opened)
        fun target(item: Opened): Pair<Opened, Opened?>
        /* `item` read in a tool run and cleaned (ImageClean.cleaned) as `format`; the result's room goes back through the second. */
        suspend fun clean(item: Opened, format: ImageFormat): Pair<ImageConvert.Converted, () -> Unit>
        fun sources(item: Opened): SaveSources
        fun start(targets: List<Opened>, results: List<PlannedResult>): Run
        /* Every version the file has now; null where the server doesn't tell of all of them. */
        fun versionsNow(item: Opened): FileVersions?
        fun history(item: Opened): FileHistory
        /* Whether the original may still be deleted for good for this, asked again as the request goes. */
        fun mayDelete(): Boolean
        /* The copy removed only while it is as it was saved, `versionId` its one version, into the folder `madeIn` (Vault.removeCopy). */
        fun removeCopy(copy: Opened, versionId: String, madeIn: String): com.hushos.app.data.vault.CopyRemoval
    }

    /*
     * What the sheet shares now (the new copy, or the original once replaced), and the cleaned version as this save minted it
     * (the grant is held to it). `remove`: what takes a copy nobody was given away again; null for a replaced original, which
     * stays as it now is.
     */
    class Cleaned(val item: Opened, val versionId: String, private val remove: (() -> com.hushos.app.data.vault.CopyRemoval)?) {
        val isCopy: Boolean get() = remove != null
        /* The same version, `item` opened again since. */
        fun opened(item: Opened) = Cleaned(item, versionId, remove)
        /* The share or link wasn't made: the copy goes, unless someone changed or shared it since. What to say of one that stays. */
        fun drop(): String? = when (remove?.let { it() }) {
            null, com.hushos.app.data.vault.CopyRemoval.REMOVED -> null
            com.hushos.app.data.vault.CopyRemoval.CHANGED -> changedCopyWords(item.name)
            com.hushos.app.data.vault.CopyRemoval.LEFT -> leftCopyWords(item.name)
        }
    }

    /*
     * A share or link that wasn't made (`why`), and what became of its copy when there is something to say (`copy`). `replaced`:
     * the original, already replaced for it: another try goes to that, and never replaces it again.
     */
    class NotShared(val why: Exception, val copy: String?, val replaced: Cleaned? = null) : Exception(why.message, why) {
        val stopped: Boolean get() = why is kotlinx.coroutines.CancellationException
        /* The reason in words, then the copy's. */
        fun words(reason: String): String = listOfNotNull(reason, copy).joinToString(" ")
    }

    /*
     * The share or link to what was cleaned: `send` makes it, calling `onSend` right before its request goes out. Until then a
     * stop (the sheet closed) or a failure makes nothing, and the copy goes (NotShared). From then on only the outcome counts,
     * whatever happens to the sheet: made is made (also when only its note failed, GrantUnrecorded), a refusal the server
     * explained takes the copy away, and no definite answer (no network, a timeout, the server's own failure, an answer that
     * can't be read) keeps it and says so.
     */
    fun <T> grant(cleaned: Cleaned, stillOn: () -> Boolean, send: (onSend: () -> Unit) -> T): T {
        var sent = false
        fun on() { if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.") }
        return try {
            on()
            send { on(); sent = true }
        } catch (made: com.hushos.app.data.vault.GrantUnrecorded) {
            throw made
        } catch (failure: Exception) {
            if (sent && cleaned.isCopy && !refused(failure)) throw ImageConvertRefused(unsureWords(cleaned.item.name))
            throw NotShared(failure, cleaned.drop(), cleaned.takeUnless { it.isCopy })
        }
    }

    /*
     * `grant` for a sheet that may close while it runs: run in `scope` to its end, whatever happens to the caller, since once
     * its request is out only its outcome says whether the copy stays (a result lost on the way back to a closed sheet would
     * take away what someone was just given). The caller's cancel still stops one not sent yet. `after` hears the outcome, and
     * whether the sheet has closed, in `scope` and before the caller does.
     */
    suspend fun <T> seeThrough(scope: kotlinx.coroutines.CoroutineScope, io: kotlinx.coroutines.CoroutineDispatcher, cleaned: Cleaned,
                               after: (outcome: Result<T>, closed: Boolean) -> Unit, send: (onSend: () -> Unit) -> T): T {
        val sheet = kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]
        val stillOn = { sheet?.isActive != false }
        val seen = scope.async(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
            kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
                val outcome = kotlinx.coroutines.withContext(io) { runCatching { grant(cleaned, stillOn, send) } }
                after(outcome, !stillOn())
                outcome
            }
        }.await()
        // An outcome already there is handed over by `await` without a look at the caller's cancel: a closed sheet has had it in `after`.
        kotlinx.coroutines.currentCoroutineContext().ensureActive()
        return seen.getOrThrow()
    }

    /* A definite refusal: the server answered, and made nothing. So is one after which anything stopped or failed before the next request (`Vault.asShown`). */
    private fun refused(failure: Throwable): Boolean = failure.suppressed.any { it is com.hushos.app.data.drive.ApiError && refused(it) } || when (failure) {
        is com.hushos.app.data.drive.ApiError -> failure.status in 400..499 && failure.status != 408
        is com.hushos.app.data.drive.NotFound, is com.hushos.app.data.drive.NotAuthenticated, is com.hushos.app.data.drive.Refused -> true
        else -> false
    }

    /*
     * Makes the cleaned image and saves it as `mode` asks; returns what to share. `startedFrom` is the version the sheet
     * opened: what is read and what a replacement saves on top of, never one a refresh brought in since. Throws when
     * nothing may be shared: a cancel, a refusal (in words), a moving image, a stale original, a version that can't be
     * told, or earlier versions that couldn't all be deleted. `asked`: for a replacement, the file's changes as `asks` gave
     * them for the question. On a throw, any new file it made is gone again; one stopped
     * once it was published is handed back, for `grant` to take away. Blocking
     * but for the clean; call it on Dispatchers.IO.
     */
    suspend fun make(drive: Drive, item: Opened, mode: Mode, startedFrom: String, asked: ChangesShown? = null): Cleaned {
        val plan = plan(item)
        if (plan == null) throw ImageConvertRefused(cantWords(item.name))
        if (mode == Mode.REPLACE && !plan.replaceable) throw ImageConvertRefused(toolFailedMessage())
        // Nothing is made, replaced or deleted for a share that would then be refused.
        drive.requireShareable(item)
        val (folder, listed) = drive.target(item)
        val file = listed ?: throw ImageConvertRefused("This file isn’t in its folder any more.")
        // What is about to be read, checked as it is listed now (never only as the sheet saw it): the version the sheet
        // opened, of a kind this cleans the same way, within the size; else nothing is read.
        if (file.node.currentVersion?.id != startedFrom || plan(file) != plan) throw ImageConvertRefused(staleWords(item.name))
        if ((file.size ?: 0L).toULong() > imageConvertLimits(0uL).maxBytes)
            throw ImageConvertRefused("“${item.name}” is over 64 MB, too large to clean.")
        // Before anything is saved: a replacement whose original can't be deleted is never made.
        // Nor one over a version that came since the question, though it isn't the current one any more.
        // Without a count nothing could be deleted, so nothing is replaced.
        if (mode == Mode.REPLACE) {
            val now = asks(drive.versionsNow(file), item.name)
            if (asked == null) throw ImageConvertRefused(UNCOUNTED)
            if (now?.number != asked.number) throw ImageConvertRefused(staleWords(item.name))
        }
        val sources = drive.sources(file)
        val job = kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]
        val stillOn = { job?.isActive != false }
        if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
        val run = drive.start(listOf(if (mode == Mode.COPY) folder else file), listOf(PlannedResult.FromSources((file.size ?: 0L).toULong(), true)))
        var ended = false
        try {
            // A blocking upload doesn't hear the coroutine's cancel: its completion asks this first, so a sheet closed while
            // it uploads sends none (a replacement never becomes current after it, a copy never lands).
            run.holdTo(stillOn)
            val (converted, release) = drive.clean(file, plan.format)
            try {
                if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
                when (mode) {
                    Mode.COPY -> {
                        val (copy, versionId) = run.file(converted.bytes, cleanedName(item.name, plan.format), ImageConvert.mime(plan.format), sources,
                            converted.thumbnail, folder)
                        // Its version as minted, or the grant can't be held to it: the copy goes with its run.
                        if (versionId == null) throw ImageConvertRefused(toolFailedMessage())
                        // Published and known: someone may save into it from now on, so nothing takes it away by its id any
                        // more. One that isn't shared (a stop while it uploaded included) goes by its version (Cleaned.drop).
                        val retired = run.retire()
                        ended = true
                        val cleaned = Cleaned(copy, versionId) { drive.removeCopy(copy, versionId, folder.id) }
                        // Its record couldn't be let go of: never shared, or the next launch could delete what someone was given.
                        if (!retired) throw ImageConvertRefused(listOfNotNull(toolFailedMessage(), cleaned.drop()).joinToString(" "))
                        return cleaned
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
                                // Asked again, after an upload that may have taken a while: nothing is deleted for good for a
                                // share that won't be made. The cleaned version stays.
                                drive.requireShareable(item)
                                Cleaned(purgeEarlier(drive, saved.item, versionId, asked, item.name, stillOn), versionId, null)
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
     * Deletes every version of the file but `kept` (the one this save minted), as the image editor does (`FileHistory.purgeAfterSave`):
     * all of them in one request or none, and nothing once a save or a restore came since `asked`, or the sheet closed before it
     * went. The history is read again after: only `kept` may be left.
     */
    internal fun purgeEarlier(drive: Drive, landed: Opened, kept: String, asked: ChangesShown?, name: String, stillOn: () -> Boolean = { true }): Opened {
        val history = drive.history(landed)
        val purged = history.purgeAfterSave(kept, asked) { stillOn() && drive.mayDelete() }
        if (!stillOn()) throw kotlinx.coroutines.CancellationException("Stopped.")
        when (purged) {
            HistoryPurge.DELETED -> {}
            HistoryPurge.UNSUPPORTED -> throw ImageConvertRefused(purgeUnsupportedWords(name))
            HistoryPurge.NOT_YOURS -> throw ImageConvertRefused(purgeNotYoursWords(name))
            HistoryPurge.CHANGED, HistoryPurge.LEFT -> throw ImageConvertRefused(purgeWords(name))
        }
        val left = history.now()
        if (left?.alone != true || left.currentVersionId != kept) throw ImageConvertRefused(purgeWords(name))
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
    /* Whether something may still be deleted for good for this (`Vault.deletingForGood`). */
    private val deletes: () -> Boolean,
) : ImageClean.Drive {
    override fun requireShareable(item: Opened) = vault.requireShareableNow(item)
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
            override fun retire(): Boolean {
                // Finished, never cancelled: a run's cancel deletes what it made by its id (a finished run refuses one).
                for (attempt in 1..3) {
                    try { run.finish(); return true } catch (error: Exception) { if (attempt < 3) Thread.sleep(250L * attempt) }
                }
                return false
            }
            override fun cancel(): SaveRunStopped? = run.cancel()
            override fun holdTo(stillOn: () -> Boolean) = run.holdTo(stillOn)
        }
    }
    override fun removeCopy(copy: Opened, versionId: String, madeIn: String) = vault.removeCopy(copy, versionId, madeIn)
    override fun versionsNow(item: Opened): FileVersions? = vault.versionsNow(item)
    override fun history(item: Opened): FileHistory = VaultHistory(vault, item)
    override fun mayDelete() = deletes()
}
