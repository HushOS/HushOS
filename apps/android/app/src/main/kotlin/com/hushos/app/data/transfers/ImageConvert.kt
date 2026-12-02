package com.hushos.app.data.transfers

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.os.Build
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.editor.TextSave
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.core.ConvertedSize
import com.hushos.core.ImageConvertException
import com.hushos.core.ImageFormat
import com.hushos.core.PlannedResult
import com.hushos.core.imageAddExif
import com.hushos.core.imageConvertLimits
import com.hushos.core.imageConvertSize
import com.hushos.core.imageConvertedName
import com.hushos.core.imageExif
import com.hushos.core.imageExifResize
import com.hushos.core.toolFailedMessage
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicReference

/*
 * Convert, then Format or size (docs/file-tools-design.md, feature (e)), as the web converts: each
 * image to JPEG, PNG or WebP, upright, optionally brought down to a longest side (never enlarged),
 * in its own colour space (ImageDecoder keeps a Display P3 photo's), its EXIF kept with the
 * orientation reset to upright unless the person asked for location and camera details to be
 * removed. ImageDecoder reads HEIC (section 6); Bitmap.compress writes JPEG, PNG and WebP but no
 * metadata, so the core reads the source's EXIF and puts it in (`imageExif`, `imageAddExif`): never
 * ExifInterface, which writes only to a file, a plaintext copy on disk. Sizes and names are the
 * core's, held with the web's to one table. Each image is converted in a tool run of its own
 * (ToolRuns), charged to the budget until it is saved, and saved beside its source through the save
 * path, so a stop at any point leaves nothing.
 */
object ImageConvert {
    val LONGEST_SIDES = listOf(1024u, 2048u, 4096u)

    const val MIXED_FOLDERS = "These images are in different folders. Convert images from one folder at a time."

    fun takes(item: Opened): Boolean = ImagesPdf.takes(item)

    /* Past 200 images or one past 64 MB, nothing is converted here. */
    fun refusesSelection(items: List<Opened>): Boolean {
        val limits = imageConvertLimits(0uL)
        return items.size > limits.maxImages.toInt() || items.any { (it.size ?: 0L).toULong() > limits.maxBytes }
    }

    /* A custom longest side as typed: whole pixels from 16 to 65,500, or null. */
    fun parseLongest(text: String): UInt? {
        val trimmed = text.trim()
        if (trimmed.length !in 1..6 || !trimmed.all { it in '0'..'9' }) return null
        return trimmed.toUInt().takeIf { it in 16u..65_500u }
    }

    fun mime(format: ImageFormat): String = when (format) {
        ImageFormat.JPEG -> "image/jpeg"
        ImageFormat.PNG -> "image/png"
        ImageFormat.WEBP -> "image/webp"
    }

    /* The person's words for a refusal, naming the image. */
    fun words(code: String, name: String): String = when (code) {
        "too-many-pixels" -> "“$name” is too large to convert on this phone."
        "too-large-source" -> "“$name” is larger than 64 MB, too large to convert here."
        "too-large" -> "“$name” would be larger than 256 MB converted. Choose a smaller size or another format."
        "too-large-here" -> "“$name” would be too large converted to hold on this phone. Choose a smaller size or another format."
        "animated" -> "“$name” moves, and only its first frame would be kept, so it wasn’t cleaned or shared."
        "motion" -> "“$name” is a motion photo, and its video would be lost, so it wasn’t cleaned or shared."
        else -> "“$name” is damaged, or isn’t an image HushOS can convert."
    }

    class Refused(val code: String) : Exception(code)

    class Converted(val bytes: ByteArray, val thumbnail: ByteArray?, val size: ConvertedSize)

    /* JPEG and lossy WebP at 92, as editing saves. */
    private const val QUALITY = 92
    /* The largest result: what one in-memory upload holds (the web's RESULT_MAX_BYTES). */
    private const val RESULT_MAX_BYTES = 256 shl 20

    /*
     * The most pixels one image may be decoded to here: the core's cap from the device's memory (a
     * sixty-fourth of it, 16 to 100 megapixels). The decoded pixels are a Bitmap's, in native memory,
     * never copied onto the app's heap (compress reads the Bitmap itself), so the heap bounds only the
     * file's bytes and the result's (readWhole's own cap), unlike One PDF, which copies pixels into an array.
     */
    fun maxPixels(deviceMemory: Long): Long = imageConvertLimits(deviceMemory.toULong()).maxPixels.toLong()

    /*
     * One image converted, synchronously (a tool run's work): refused past `maxPixels` by its header,
     * before a pixel is decoded. `check` is called between steps, so a stopped run ends there.
     */
    fun convert(bytes: ByteArray, format: ImageFormat, longest: UInt?, strip: Boolean, maxPixels: Long,
                maxOutput: Long = RESULT_MAX_BYTES.toLong(), check: () -> Unit = {}): Converted {
        var size: ConvertedSize? = null
        val bitmap = try {
            ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
                // The size as shown: ImageDecoder turns the image upright and reports it so.
                if (info.size.width.toLong() * info.size.height.toLong() > maxPixels) throw Refused("too-many-pixels")
                val target = imageConvertSize(info.size.width.toUInt(), info.size.height.toUInt(), longest)
                if (target.resized) decoder.setTargetSize(target.width.toInt(), target.height.toInt())
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                size = target
            }
        } catch (refused: Refused) {
            throw refused
        } catch (_: Exception) {
            throw Refused("damaged")
        }
        val made = size!!
        try {
            check()
            // Bounded while the encoder writes, not after: the app's heap holds the result, and a copy of it with its Exif.
            val encoded = BoundedBytes(minOf(maxOutput, RESULT_MAX_BYTES.toLong()).toInt())
            // Bitmap.compress either swallows the stream's refusal (false) or passes it on: the same either way.
            val ok = try {
                compress(bitmap, format, lossless = ImagesPdf.Images.isPng(bytes) || bytes.startsWith("GIF8") || bytes.startsWith("BM"), encoded)
            } catch (error: java.io.IOException) {
                if (!encoded.overflowed) throw error
                false
            }
            if (encoded.overflowed) throw Refused(if (maxOutput < RESULT_MAX_BYTES) "too-large-here" else "too-large")
            if (!ok) throw Refused("damaged")
            check()
            var out = encoded.bytes()
            // The source's Exif, its size made this picture's (upright, perhaps resized).
            if (!strip) imageExif(bytes)?.let { imageExifResize(it, made.width, made.height) }?.let { exif ->
                out = try {
                    imageAddExif(out, exif)
                } catch (_: ImageConvertException) {
                    out
                }
            }
            if (out.size > RESULT_MAX_BYTES) throw Refused("too-large")
            return Converted(out, ImagesPdf.Images.thumbnail(out), made)
        } finally {
            bitmap.recycle()
        }
    }

    /*
     * The encoder's output, never past `limit`: the buffer grows no further than that (so the heap
     * holds at most twice it while it grows, and again while the result is copied out), and a write
     * past it fails. Bitmap.compress swallows a stream's exception and returns false, so the overflow
     * is kept here to say why.
     */
    class BoundedBytes(private val limit: Int) : java.io.OutputStream() {
        private var buffer = ByteArray(minOf(limit, 1 shl 16))
        private var count = 0
        var overflowed = false
            private set

        override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)

        override fun write(b: ByteArray, off: Int, len: Int) {
            if (overflowed || len > limit - count) {
                overflowed = true
                throw java.io.IOException("Over $limit bytes.")
            }
            if (count + len > buffer.size) {
                buffer = buffer.copyOf(minOf(limit.toLong(), maxOf(buffer.size * 2L, (count + len).toLong())).toInt())
            }
            b.copyInto(buffer, count, off, off + len)
            count += len
        }

        /* What was written, exactly: the buffer itself when it is full, else one copy. */
        fun bytes(): ByteArray = if (count == buffer.size) buffer else buffer.copyOf(count)
    }

    private fun ByteArray.startsWith(text: String) = size >= text.length && text.withIndex().all { (i, c) -> this[i] == c.code.toByte() }

    internal fun compress(bitmap: Bitmap, format: ImageFormat, lossless: Boolean, out: java.io.OutputStream): Boolean = when (format) {
        ImageFormat.JPEG -> onWhite(bitmap).let { flat ->
            try {
                flat.compress(Bitmap.CompressFormat.JPEG, QUALITY, out)
            } finally {
                if (flat !== bitmap) flat.recycle()
            }
        }
        ImageFormat.PNG -> bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        ImageFormat.WEBP -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            bitmap.compress(if (lossless) Bitmap.CompressFormat.WEBP_LOSSLESS else Bitmap.CompressFormat.WEBP_LOSSY,
                if (lossless) 100 else QUALITY, out)
        } else {
            // Android 10: quality 100 is lossless, anything less lossy.
            @Suppress("DEPRECATION")
            bitmap.compress(Bitmap.CompressFormat.WEBP, if (lossless) 100 else QUALITY, out)
        }
    }

    /* A JPEG holds no transparency: drawn on white, in the image's own colour space. */
    private fun onWhite(bitmap: Bitmap): Bitmap {
        if (!bitmap.hasAlpha()) return bitmap
        val space = bitmap.colorSpace ?: android.graphics.ColorSpace.get(android.graphics.ColorSpace.Named.SRGB)
        val flat = Bitmap.createBitmap(bitmap.width, bitmap.height, Bitmap.Config.ARGB_8888, false, space)
        Canvas(flat).apply {
            drawColor(Color.WHITE)
            drawBitmap(bitmap, 0f, 0f, null)
        }
        return flat
    }

    /*
     * Converts `images` into `folder` (where they are), each beside its source under the next free name:
     * the room checked and the run recorded first, then each image read, converted and saved in turn.
     * Blocking but for the runs, which suspend; call it from a coroutine on Dispatchers.IO. Any failure,
     * a cancel included, removes what the run saved and throws: SaveRefused (nothing was started),
     * ImageConvertRefused, NotAuthenticated (a 401 under a read), CancellationException (after the
     * clean-up), ToolFailed or SaveRunStopped.
     */
    suspend fun make(writer: VaultSaveWriter, vault: Vault, journal: SaveRunJournal, images: List<Opened>, folder: Opened,
                     format: ImageFormat, longest: UInt?, strip: Boolean, deviceMemory: Long, heapBytes: Long,
                     progress: (Int, Int) -> Unit = { _, _ -> }, stopped: (SaveRunStopped) -> Unit = {}): List<Opened> {
        if (!ImagesPdf.oneFolder(images) || images.any { it.node.parentId != folder.id }) throw ImageConvertRefused(MIXED_FOLDERS)
        images.firstOrNull { (it.size ?: 0L).toULong() > imageConvertLimits(0uL).maxBytes }?.let {
            throw ImageConvertRefused(words("too-large-source", it.name))
        }
        val job = kotlinx.coroutines.currentCoroutineContext()[kotlinx.coroutines.Job]
        val stillOn = { job?.isActive != false }
        val run = SaveRun.start(writer, listOf(folder), images.map { PlannedResult.FromSources((it.size ?: 0L).toULong(), true) }, journal)
        val maxPixels = maxPixels(deviceMemory)
        try {
            run.holdTo(stillOn)
            val saved = mutableListOf<Opened>()
            images.forEachIndexed { index, image ->
                progress(index, images.size)
                val sources = SaveSources.From((writer.copySources(image) as SaveSources.From).sources)
                val lease = ImagesPdf.Lease()
                try {
                    val converted = produce(vault, image, heapBytes, lease) { bytes, check ->
                        // A third of the heap for the result, as One PDF's writer: the source has another third.
                        convert(bytes, format, longest, strip, maxPixels, maxOutput = heapBytes / 6, check = check)
                    }
                    val name = imageConvertedName(image.name, format, converted.size.resized)
                    saved += run.file(converted.bytes, name, mime(format), sources, converted.thumbnail, folder)
                } finally {
                    // Its room in the budget goes back once the save has it, or the run ended without it.
                    lease.release()
                }
                // Stopped while it uploaded: what landed goes (the catch below cancels the run), never kept.
                if (!stillOn()) throw ImagesPdf.StoppedWhileSaving()
            }
            progress(images.size, images.size)
            TextSave.end(run)
            return saved
        } catch (error: Throwable) {
            val how = run.cancel()
            stopped(how)
            throw stoppedWith(error, how)
        }
    }

    /*
     * One image read whole and converted by `transform` (convert, as asked) in a tool run of its own (ToolRuns: one at a
     * time, the watchdog over it), the result charged to the budget through `lease` until the caller has saved it. A
     * refusal is thrown in the person's words (ImageConvertRefused); a 401 under the read as NotAuthenticated.
     */
    suspend fun produce(vault: Vault, image: Opened, heapBytes: Long, lease: ImagesPdf.Lease,
                        transform: (ByteArray, () -> Unit) -> Converted): Converted {
        val refusal = AtomicReference<ImageConvertRefused?>(null)
        val session = AtomicReference<NotAuthenticated?>(null)
        return try {
            ToolRuns.shared.run("Converting ${image.name}") { control ->
                try {
                    val bytes = vault.toolReader(image, control, refused = session).use { reader ->
                        ImagesPdf.readWhole(reader.size().toLong(), maxBytes = heapBytes / 3) { offset, length ->
                            reader.readAt(offset.toULong(), length.toULong())
                        }
                    }
                    val converted = transform(bytes) { control.progress() }
                    // Waits while the process holds 512 MB of results not yet uploaded.
                    lease.take(converted.bytes.size.toULong(), ToolRuns.budget.produce(converted.bytes.size.toULong(), control))
                    converted
                } catch (refused: Refused) {
                    throw ImageConvertRefused(words(refused.code, image.name)).also { refusal.set(it) }
                } catch (refused: ImagesPdf.Images.Refused) {
                    throw ImageConvertRefused(words(refused.code, image.name)).also { refusal.set(it) }
                }
            }
        } catch (error: ToolFailed) {
            throw session.get() ?: refusal.get() ?: error
        }
    }

    /*
     * What a failed run throws: a cancel, how its clean-up ended; a refusal, itself, with what may
     * still be there when the clean-up couldn't remove everything saved before it.
     */
    fun stoppedWith(error: Throwable, how: SaveRunStopped): Throwable {
        if (error is kotlinx.coroutines.CancellationException || error is ImagesPdf.StoppedWhileSaving) return how
        if (how.sessionRefused) return how
        if (error is NotAuthenticated) return error
        if (how.cleanup != SaveCleanup.LEFT) return error
        val reason = (error as? ImageConvertRefused)?.message ?: SaveRuns.reason(error) ?: (error as? ToolFailed)?.message
            ?: toolFailedMessage()
        return ImageConvertRefused("$reason ${how.message}")
    }
}

/* Why a conversion stopped before anything was saved, in the person's words. */
class ImageConvertRefused(message: String) : Exception(message)
