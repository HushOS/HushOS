package com.hushos.app.data.editor

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import com.hushos.app.data.transfers.ImageConvert
import com.hushos.app.data.transfers.ImagesPdf
import com.hushos.core.EditColour
import com.hushos.core.ImageEditOp
import com.hushos.core.ImageFormat
import com.hushos.core.imageAddExif
import com.hushos.core.imageEditExif
import com.hushos.core.imageEditRgb
import com.hushos.core.imageEditSize
import java.nio.ByteBuffer
import kotlin.math.atan2
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

/*
 * The image editor's pixels on Android (the contract's "Saving"): ImageDecoder decodes the source upright (its EXIF
 * orientation, or a HEIC's rotation, applied) in its own colour space (a Display P3 photo stays P3), at full resolution
 * for a save or brought down for the screen; Canvas applies the operations in order, each on the image as the ones before
 * it left it; Bitmap.compress writes the source's format (a HEIC's as JPEG), which carries the colour profile and no other
 * metadata. The photo's details, unless the person asked for them to go, are then put in as the core rebuilds them
 * (image_edit_exif: a list of EXIF tags; never a thumbnail, a maker note, XMP or IPTC, which hold pictures of the original).
 * The same drawing serves the screen's copy, its coordinates scaled.
 * Plaintext stays in memory: the source's bytes, the Bitmap's native pixels, the encoded result.
 */
object ImageRender {
    class Refused(val code: String) : Exception(code)

    /* The screen's copy: at most this many pixels on its longer side. */
    const val SCREEN_LONGEST = 2048

    /* The highlighter's layer over the image: 40 % (the core's IMAGE_EDIT_HIGHLIGHT_PERCENT, which UniFFI doesn't export) of 255. */
    const val HIGHLIGHT_ALPHA = 102

    /* JPEG and lossy WebP at 92 (the contract's). */
    private const val QUALITY = 92

    /* The screen copy's pixels per full-resolution pixel, across and down; 1 for a save. */
    data class Scale(val x: Double, val y: Double) {
        val mean: Double get() = (x + y) / 2
        companion object {
            val FULL = Scale(1.0, 1.0)
        }
    }

    /* A decode: the pixels (mutable, upright) and the image's full upright size. */
    class Decoded(val bitmap: Bitmap, val width: Int, val height: Int) {
        val scale get() = Scale(bitmap.width.toDouble() / width, bitmap.height.toDouble() / height)
    }

    /*
     * The image upright in its own colour space, refused past `maxPixels` by its header before a pixel is decoded; whole,
     * or brought down to at most `longest` on its longer side.
     */
    fun decode(bytes: ByteArray, maxPixels: Long, longest: Int? = null): Decoded {
        var full: Pair<Int, Int>? = null
        val bitmap = try {
            ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
                val (w, h) = info.size.width to info.size.height
                if (w.toLong() * h.toLong() > maxPixels) throw Refused("too-many-pixels")
                full = w to h
                if (longest != null && max(w, h) > longest) {
                    val factor = longest.toDouble() / max(w, h)
                    decoder.setTargetSize(max(1, (w * factor).roundToInt()), max(1, (h * factor).roundToInt()))
                }
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                decoder.isMutableRequired = true
            }
        } catch (refused: Refused) {
            throw refused
        } catch (_: Exception) {
            throw Refused("damaged")
        }
        val (w, h) = full!!
        return Decoded(bitmap, w, h)
    }

    /* A blank bitmap like `like`: its pixel format, its transparency and its colour space. */
    private fun blank(width: Int, height: Int, like: Bitmap): Bitmap {
        val config = like.config?.takeIf { it != Bitmap.Config.HARDWARE } ?: Bitmap.Config.ARGB_8888
        val space = like.colorSpace ?: android.graphics.ColorSpace.get(android.graphics.ColorSpace.Named.SRGB)
        return Bitmap.createBitmap(width, height, config, like.hasAlpha(), space)
    }

    /* Copies, pixel for pixel: no filtering, no blending, no colour conversion. */
    private val exact = Paint().apply {
        isFilterBitmap = false
        isAntiAlias = false
        xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC)
    }

    private fun transformed(source: Bitmap, width: Int, height: Int, matrix: Matrix): Bitmap {
        val out = blank(width, height, source)
        Canvas(out).apply {
            concat(matrix)
            drawBitmap(source, 0f, 0f, exact)
        }
        source.recycle()
        return out
    }

    private fun cropped(source: Bitmap, area: Rect): Bitmap {
        val out = blank(area.width(), area.height(), source)
        Canvas(out).drawBitmap(source, area, Rect(0, 0, area.width(), area.height()), exact)
        source.recycle()
        return out
    }

    /* Brought down to `width` by `height`: halved while it can be (each a 2 by 2 average), then filtered once. */
    private fun resized(source: Bitmap, width: Int, height: Int, check: () -> Unit): Bitmap {
        val filtered = Paint().apply {
            isFilterBitmap = true
            xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC)
        }
        var at = source
        while (at.width / 2 >= width && at.height / 2 >= height) {
            check()
            val half = blank(at.width / 2, at.height / 2, at)
            Canvas(half).drawBitmap(at, null, Rect(0, 0, half.width, half.height), filtered)
            at.recycle()
            at = half
        }
        if (at.width == width && at.height == height) return at
        val out = blank(width, height, at)
        Canvas(out).drawBitmap(at, null, Rect(0, 0, width, height), filtered)
        at.recycle()
        return out
    }

    /* The colour as every client draws it, in sRGB: Canvas converts it to the image's colour space. */
    fun argb(colour: EditColour): Int {
        val rgb = imageEditRgb(colour)
        return Color.rgb(rgb[0].toInt() and 255, rgb[1].toInt() and 255, rgb[2].toInt() and 255)
    }

    private fun stroked(colour: EditColour, width: Float, round: Boolean) = Paint().apply {
        isAntiAlias = true
        style = Paint.Style.STROKE
        strokeWidth = width
        color = argb(colour)
        strokeCap = if (round) Paint.Cap.ROUND else Paint.Cap.BUTT
        strokeJoin = if (round) Paint.Join.ROUND else Paint.Join.MITER
    }

    /* The bold sans-serif text is drawn in, and where its baseline sits below the em box's top for a `size` px text. */
    private val bold: Typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)

    fun baseline(size: Float): Float {
        val paint = Paint().apply { typeface = bold; textSize = size }
        val metrics = paint.fontMetrics
        // The em box spans the ascent and descent in proportion: its top is the ascent's share of `size` above the baseline.
        return size * (-metrics.ascent / (metrics.descent - metrics.ascent))
    }

    /*
     * The operations on `start` (taken: it may be recycled), in order; each one's coordinates are full-resolution pixels of
     * the image as the ones before it left it, drawn at `scale` (the screen copy's; FULL for a save). Returns the result and
     * its scale. `check` is called between operations, so a stopped run ends there.
     */
    fun apply(start: Bitmap, operations: List<ImageEditOp>, scale: Scale = Scale.FULL, check: () -> Unit = {}): Pair<Bitmap, Scale> {
        var bitmap = start
        var s = scale
        for (op in operations) {
            check()
            when (op) {
                is ImageEditOp.Crop -> {
                    val left = floor(op.left.toDouble() * s.x).toInt().coerceIn(0, bitmap.width - 1)
                    val top = floor(op.top.toDouble() * s.y).toInt().coerceIn(0, bitmap.height - 1)
                    val right = ceil((op.left + op.width).toDouble() * s.x).toInt().coerceIn(left + 1, bitmap.width)
                    val bottom = ceil((op.top + op.height).toDouble() * s.y).toInt().coerceIn(top + 1, bitmap.height)
                    bitmap = cropped(bitmap, Rect(left, top, right, bottom))
                    s = Scale(bitmap.width.toDouble() / op.width.toDouble(), bitmap.height.toDouble() / op.height.toDouble())
                }
                is ImageEditOp.Rotate -> {
                    val (w, h) = bitmap.width to bitmap.height
                    val turns = op.turns.toInt() % 4
                    val matrix = Matrix().apply {
                        setRotate(90f * turns)
                        when (turns) {
                            1 -> postTranslate(h.toFloat(), 0f)
                            2 -> postTranslate(w.toFloat(), h.toFloat())
                            3 -> postTranslate(0f, w.toFloat())
                        }
                    }
                    if (turns != 0) {
                        bitmap = if (turns % 2 == 1) transformed(bitmap, h, w, matrix) else transformed(bitmap, w, h, matrix)
                        if (turns % 2 == 1) s = Scale(s.y, s.x)
                    }
                }
                is ImageEditOp.Flip -> {
                    val (w, h) = bitmap.width to bitmap.height
                    val matrix = Matrix().apply {
                        if (op.horizontal) {
                            setScale(-1f, 1f)
                            postTranslate(w.toFloat(), 0f)
                        } else {
                            setScale(1f, -1f)
                            postTranslate(0f, h.toFloat())
                        }
                    }
                    bitmap = transformed(bitmap, w, h, matrix)
                }
                is ImageEditOp.Resize -> {
                    val width = (op.width.toDouble() * s.x).roundToInt().coerceIn(1, bitmap.width)
                    val height = (op.height.toDouble() * s.y).roundToInt().coerceIn(1, bitmap.height)
                    if (width != bitmap.width || height != bitmap.height) bitmap = resized(bitmap, width, height, check)
                    s = Scale(bitmap.width.toDouble() / op.width.toDouble(), bitmap.height.toDouble() / op.height.toDouble())
                }
                is ImageEditOp.Redact -> {
                    val left = floor(op.left.toDouble() * s.x).toInt().coerceIn(0, bitmap.width)
                    val top = floor(op.top.toDouble() * s.y).toInt().coerceIn(0, bitmap.height)
                    val right = ceil((op.left + op.width).toDouble() * s.x).toInt().coerceIn(left, bitmap.width)
                    val bottom = ceil((op.top + op.height).toDouble() * s.y).toInt().coerceIn(top, bitmap.height)
                    // Opaque whatever was under it: a transparent source gets alpha 255 there, and nothing of it survives.
                    val fill = Paint().apply {
                        isAntiAlias = false
                        style = Paint.Style.FILL
                        color = argb(op.colour)
                        xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC)
                    }
                    Canvas(bitmap).drawRect(Rect(left, top, right, bottom), fill)
                }
                is ImageEditOp.Box -> {
                    // The stroke centred on the rectangle's edges, square corners.
                    val paint = stroked(op.colour, (op.stroke.toDouble() * s.mean).toFloat(), round = false)
                    Canvas(bitmap).drawRect(
                        (op.left * s.x).toFloat(), (op.top * s.y).toFloat(),
                        ((op.left + op.width.toInt()) * s.x).toFloat(), ((op.top + op.height.toInt()) * s.y).toFloat(), paint,
                    )
                }
                is ImageEditOp.Arrow -> {
                    val paint = stroked(op.colour, (op.stroke.toDouble() * s.mean).toFloat(), round = true)
                    val (x1, y1) = op.x1 * s.x to op.y1 * s.y
                    val (x2, y2) = op.x2 * s.x to op.y2 * s.y
                    // Two wings at the tip, each max(12, 4 x stroke) long at 28 degrees either side of the shaft, pointing back.
                    val wing = max(12.0, 4.0 * op.stroke.toDouble()) * s.mean
                    val angle = atan2(y2 - y1, x2 - x1)
                    val spread = Math.toRadians(28.0)
                    val path = Path().apply {
                        moveTo(x1.toFloat(), y1.toFloat())
                        lineTo(x2.toFloat(), y2.toFloat())
                        moveTo((x2 - wing * cos(angle - spread)).toFloat(), (y2 - wing * sin(angle - spread)).toFloat())
                        lineTo(x2.toFloat(), y2.toFloat())
                        lineTo((x2 - wing * cos(angle + spread)).toFloat(), (y2 - wing * sin(angle + spread)).toFloat())
                    }
                    Canvas(bitmap).drawPath(path, paint)
                }
                is ImageEditOp.Highlight -> {
                    val width = (op.stroke.toDouble() * s.mean).toFloat()
                    val paint = stroked(op.colour, width, round = true)
                    val path = Path()
                    op.points.forEachIndexed { at, point ->
                        val (x, y) = (point.x * s.x).toFloat() to (point.y * s.y).toFloat()
                        if (at == 0) path.moveTo(x, y) else path.lineTo(x, y)
                    }
                    // One point: a dot (a round cap on a line of no length).
                    if (op.points.size == 1) path.lineTo((op.points[0].x * s.x).toFloat(), (op.points[0].y * s.y).toFloat())
                    // The stroke at full strength in a layer of its own, then that layer at 40 % over the image: where the
                    // stroke crosses itself it never doubles.
                    val bounds = RectF().also { path.computeBounds(it, true) }
                    bounds.inset(-width, -width)
                    if (bounds.intersect(0f, 0f, bitmap.width.toFloat(), bitmap.height.toFloat())) {
                        val canvas = Canvas(bitmap)
                        val layer = canvas.saveLayerAlpha(bounds, HIGHLIGHT_ALPHA)
                        canvas.drawPath(path, paint)
                        canvas.restoreToCount(layer)
                    }
                }
                is ImageEditOp.Text -> {
                    val size = (op.size.toDouble() * s.mean).toFloat()
                    val paint = Paint().apply {
                        isAntiAlias = true
                        typeface = bold
                        textSize = size
                        color = argb(op.colour)
                    }
                    Canvas(bitmap).drawText(op.text, (op.x * s.x).toFloat(), (op.y * s.y).toFloat() + baseline(size), paint)
                }
            }
        }
        return bitmap to s
    }

    /* The encoded image, never past `maxOutput` while it is written (ImageConvert.BoundedBytes). */
    fun encode(bitmap: Bitmap, kind: ImageEditing.Kind, lossless: Boolean, maxOutput: Long): ByteArray {
        val format = when (kind) {
            ImageEditing.Kind.JPEG, ImageEditing.Kind.HEIC -> ImageFormat.JPEG
            ImageEditing.Kind.PNG -> ImageFormat.PNG
            ImageEditing.Kind.WEBP -> ImageFormat.WEBP
        }
        val out = ImageConvert.BoundedBytes(min(maxOutput, Int.MAX_VALUE.toLong()).toInt())
        val ok = try {
            ImageConvert.compress(bitmap, format, lossless, out)
        } catch (error: java.io.IOException) {
            if (!out.overflowed) throw error
            false
        }
        if (out.overflowed) throw Refused("too-large-here")
        if (!ok) throw Refused("damaged")
        return out.bytes()
    }

    /* A save's result: the encoded image, its thumbnail made from it, and its size. */
    class Rendered(val bytes: ByteArray, val thumbnail: ByteArray?, val width: Int, val height: Int)

    /*
     * A save's render (the work of a tool run): `source` decoded whole and upright, `operations` applied at full resolution,
     * encoded in the source's format (a HEIC's as JPEG, a lossless WebP's lossless), at most `maxOutput` bytes. Refused
     * ("refused") when the core refuses the list. `encodeAs`: the format the file being written is in (a HEIC's new JPEG,
     * edited again from the same source, stays JPEG). With the edit's `removeDetails` nothing but the colour profile is kept.
     */
    fun render(source: ByteArray, edit: PictureEdit, maxPixels: Long, maxOutput: Long,
               encodeAs: ImageEditing.Kind? = null, motion: Boolean = true, check: () -> Unit = {}): Rendered {
        val kind = encodeAs ?: ImageEditing.kind(source) ?: throw Refused("damaged")
        // As a cleaned copy is refused: the save would be the picture without its video.
        if (edit.removeDetails && motion && com.hushos.app.data.transfers.ImageClean.isMotionPhoto(source)) throw Refused("motion")
        val decoded = decode(source, maxPixels)
        val operations = edit.operations
        var bitmap = decoded.bitmap
        try {
            val size = imageEditSize(decoded.width.toUInt(), decoded.height.toUInt(), operations) ?: throw Refused("refused")
            bitmap = apply(bitmap, operations, Scale.FULL, check).first
            if (bitmap.width != size.width.toInt() || bitmap.height != size.height.toInt()) throw Refused("refused")
            check()
            val bytes = encode(bitmap, kind, kind == ImageEditing.Kind.WEBP && ImageEditing.losslessWebp(source), maxOutput)
            check()
            // Made from the saved pixels, as every upload's: never the source's.
            val thumbnail = ImagesPdf.Images.thumbnail(bytes)
            val details = if (edit.removeDetails) null else imageEditExif(source, size.width, size.height)
            val finished = details?.let { imageAddExif(bytes, it) } ?: bytes
            // The bound is the file's, its details and their container included.
            if (finished.size > maxOutput) throw Refused("too-large-here")
            return Rendered(finished, thumbnail, bitmap.width, bitmap.height)
        } finally {
            bitmap.recycle()
        }
    }
}
