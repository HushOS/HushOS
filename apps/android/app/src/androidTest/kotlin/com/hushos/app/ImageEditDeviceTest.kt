package com.hushos.app

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.editor.ImageRender
import com.hushos.core.EditColour
import com.hushos.core.EditPoint
import com.hushos.core.ImageEditOp
import com.hushos.core.imageExif
import com.hushos.core.imageHasLocation
import java.nio.ByteBuffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith

/*
 * The image editor's renderer on a device (ImageDecoder, Canvas and Bitmap.compress, which the JVM doesn't have), held to
 * the shared table (e2e/fixtures/images/edit/edit.json, worked out by make.py with Pillow, never by a client): every
 * `pixels` case's size, its points within 16 (PNG sources) or 28 (JPEG) per channel, alpha exact where given, `solid`
 * rectangles one colour throughout (exact for PNG) in the result and its thumbnail. Then the photos: an edited JPEG, HEIC
 * and WebP keep the Display P3 profile and nothing else (no EXIF, GPS, XMP or IPTC, no camera canary), and a sideways
 * phone photo comes out upright with no orientation left to apply.
 */
@RunWith(AndroidJUnit4::class)
class ImageEditDeviceTest {
    private fun asset(name: String) = InstrumentationRegistry.getInstrumentation().context.assets.open(name).use { it.readBytes() }

    private val table = JSONObject(String(asset("edit/edit.json")))

    /* A case's source, named relative to edit/ ("../convert/quadrants.jpg" is convert/quadrants.jpg). */
    private fun source(name: String) = asset(if (name.startsWith("../")) name.removePrefix("../") else "edit/$name")

    private fun colour(name: String) = when (name) {
        "red" -> EditColour.RED
        "yellow" -> EditColour.YELLOW
        "blue" -> EditColour.BLUE
        "black" -> EditColour.BLACK
        "white" -> EditColour.WHITE
        else -> error(name)
    }

    /* The table's operations as the core's. */
    private fun ops(list: JSONArray): List<ImageEditOp> = (0 until list.length()).map { at ->
        val op = list.getJSONObject(at)
        fun u(name: String) = op.getInt(name).toUInt()
        when (op.getString("op")) {
            "crop" -> ImageEditOp.Crop(u("left"), u("top"), u("width"), u("height"))
            "rotate" -> ImageEditOp.Rotate(u("turns"))
            "flip" -> ImageEditOp.Flip(op.getString("direction") == "horizontal")
            "resize" -> ImageEditOp.Resize(u("width"), u("height"))
            "redact" -> ImageEditOp.Redact(u("left"), u("top"), u("width"), u("height"), colour(op.getString("colour")))
            "box" -> ImageEditOp.Box(op.getInt("left"), op.getInt("top"), u("width"), u("height"), colour(op.getString("colour")), u("stroke"))
            "arrow" -> ImageEditOp.Arrow(op.getInt("x1"), op.getInt("y1"), op.getInt("x2"), op.getInt("y2"), colour(op.getString("colour")), u("stroke"))
            "highlight" -> ImageEditOp.Highlight(op.getJSONArray("points").let { points ->
                (0 until points.length()).map { EditPoint(points.getJSONArray(it).getInt(0), points.getJSONArray(it).getInt(1)) }
            }, colour(op.getString("colour")), u("stroke"))
            "text" -> ImageEditOp.Text(op.getInt("x"), op.getInt("y"), op.getString("text"), colour(op.getString("colour")), u("size"))
            else -> error(op.toString())
        }
    }

    /* Decoded as a viewer reads it, in the file's own colour space (its values, not converted to the screen's). */
    private fun read(bytes: ByteArray): Bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        info.colorSpace?.let { decoder.setTargetColorSpace(it) }
    }

    private fun space(bytes: ByteArray): ColorSpace? = BitmapFactory.Options().also { options ->
        options.inJustDecodeBounds = true
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
    }.outColorSpace

    /* (r, g, b, a) unpremultiplied. */
    private fun Bitmap.at(x: Int, y: Int): IntArray = getPixel(x, y).let { intArrayOf(it shr 16 and 255, it shr 8 and 255, it and 255, it ushr 24) }

    private fun ByteArray.has(text: String): Boolean {
        val needle = text.toByteArray(Charsets.ISO_8859_1)
        outer@ for (i in 0..size - needle.size) {
            for (j in needle.indices) if (this[i + j] != needle[j]) continue@outer
            return true
        }
        return false
    }

    private fun render(bytes: ByteArray, operations: List<ImageEditOp>) = ImageRender.render(bytes, operations, 100_000_000L, 256L shl 20)

    @Test
    fun everyPixelCaseIsTheTables() {
        val cases = table.getJSONArray("pixels")
        var checked = 0
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val name = case.getString("name")
            val bytes = source(case.getString("source"))
            val png = ImageEditing.kind(bytes) == ImageEditing.Kind.PNG
            val tolerance = if (png) 16 else 28
            val made = render(bytes, ops(case.getJSONArray("ops")))
            val out = read(made.bytes)
            val size = case.getJSONObject("out")
            assertEquals(name, size.getInt("width") to size.getInt("height"), out.width to out.height)
            val points = case.getJSONArray("points")
            for (p in 0 until points.length()) {
                val point = points.getJSONObject(p)
                val (x, y) = point.getInt("x") to point.getInt("y")
                val rgb = point.getJSONArray("rgb")
                val got = out.at(x, y)
                for (c in 0..2) assertTrue("$name ($x, $y) ${got.toList()} against $rgb", Math.abs(got[c] - rgb.getInt(c)) <= tolerance)
                if (point.has("alpha")) assertEquals("$name ($x, $y) alpha", point.getInt("alpha"), got[3])
                checked++
            }
            val solid = case.getJSONArray("solid")
            if (solid.length() > 0) assertNotNull("$name has a thumbnail", made.thumbnail)
            val thumbnail = made.thumbnail?.let { read(it) }
            for (s in 0 until solid.length()) {
                val box = solid.getJSONObject(s)
                val rgb = box.getJSONArray("rgb").let { a -> IntArray(3) { a.getInt(it) } }
                val (left, top, width, height) = listOf("left", "top", "width", "height").map(box::getInt)
                for (y in top until top + height) for (x in left until left + width) {
                    val got = out.at(x, y)
                    // One colour throughout, opaque: exact for a PNG.
                    for (c in 0..2) assertTrue("$name solid ($x, $y) ${got.toList()}", Math.abs(got[c] - rgb[c]) <= if (png) 0 else tolerance)
                    assertEquals("$name solid ($x, $y) alpha", 255, got[3])
                }
                // The thumbnail is made from the saved pixels: the box is there too. It is a JPEG at 70 with its colour
                // halved, so its edges ring up to half a block (4 pixels) into the box; inside that, the box's colour.
                val thumb = thumbnail!!
                val fx = thumb.width.toDouble() / out.width
                val fy = thumb.height.toDouble() / out.height
                for (y in Math.ceil(top * fy).toInt() + 4 until Math.floor((top + height) * fy).toInt() - 4)
                    for (x in Math.ceil(left * fx).toInt() + 4 until Math.floor((left + width) * fx).toInt() - 4) {
                        val got = thumb.at(x, y)
                        for (c in 0..2) assertTrue("$name thumbnail solid ($x, $y) ${got.toList()}", Math.abs(got[c] - rgb[c]) <= 28)
                    }
            }
        }
        assertTrue(checked > 1000)
    }

    /* What a camera leaves in a file, none of which an edit may keep. */
    private fun assertNothingButTheProfile(name: String, bytes: ByteArray) {
        assertNull("$name EXIF", imageExif(bytes))
        assertFalse("$name location", imageHasLocation(bytes))
        for (marker in listOf("HushCanaryCam", "HushCanaryModel", "Exif\u0000\u0000", "http://ns.adobe.com/xap/1.0/", "Photoshop 3.0", "8BIM"))
            assertFalse("$name holds $marker", bytes.has(marker))
        assertEquals("$name keeps Display P3", ColorSpace.get(ColorSpace.Named.DISPLAY_P3), space(bytes))
    }

    /*
     * The camera's photo (Display P3, GPS, make and model) edited: crop, redact, turn. The result is a JPEG with the profile
     * and nothing else, the redaction solid over the busy detail. Fails if Bitmap.compress or the render left anything of
     * the EXIF, or dropped the profile.
     */
    @Test
    fun anEditedJpegKeepsOnlyItsProfile() {
        val source = source("photo.jpg")
        assertTrue(imageHasLocation(source))
        assertTrue(source.has("HushCanaryCam"))
        val made = render(source, listOf(ImageEditOp.Crop(16u, 16u, 200u, 160u), ImageEditOp.Redact(10u, 10u, 60u, 40u, EditColour.BLACK), ImageEditOp.Rotate(1u)))
        assertEquals(ImageEditing.Kind.JPEG, ImageEditing.kind(made.bytes))
        assertNothingButTheProfile("photo.jpg", made.bytes)
        val out = read(made.bytes)
        assertEquals(160 to 200, out.width to out.height)
        // The redaction after the turn: x' = 160 - 1 - y, y' = x, so x 110 to 149 and y 10 to 69. Black throughout, within a
        // JPEG's tolerance (28, the contract's), clear of the blocks its edges share with the busy detail beside it.
        for (y in 18 until 62) for (x in 118 until 142) assertTrue("($x, $y) ${out.at(x, y).toList()}", out.at(x, y).take(3).all { it <= 28 })
    }

    /* An iPhone's HEIC edited: a new JPEG, upright, Display P3 kept, nothing else. */
    @Test
    fun anEditedHeicIsAJpegWithOnlyItsProfile() {
        val source = source("photo.heic")
        assertEquals(ImageEditing.Kind.HEIC, ImageEditing.kind(source))
        val made = render(source, listOf(ImageEditOp.Redact(0u, 0u, 20u, 20u, EditColour.WHITE)))
        assertEquals(ImageEditing.Kind.JPEG, ImageEditing.kind(made.bytes))
        assertNothingButTheProfile("photo.heic", made.bytes)
        val out = read(made.bytes)
        assertEquals(256 to 192, out.width to out.height)
        assertTrue(out.at(8, 8).take(3).all { it >= 243 })
    }

    /* A lossy WebP stays a WebP; a JPEG with nothing to say keeps nothing to say. */
    @Test
    fun anEditedWebpStaysWebpWithNoMetadata() {
        val made = render(source("photo.webp"), listOf(ImageEditOp.Flip(true)))
        assertEquals(ImageEditing.Kind.WEBP, ImageEditing.kind(made.bytes))
        assertFalse(ImageEditing.losslessWebp(made.bytes))
        assertNull(imageExif(made.bytes))
        assertEquals(96 to 64, read(made.bytes).let { it.width to it.height })
    }

    /*
     * The sideways phone photo (orientation 6): upright in the result's pixels, and no orientation left in it (no EXIF at
     * all, so a viewer turns nothing). Fails if the orientation were dropped before being applied, or kept and applied twice.
     */
    @Test
    fun aSidewaysPhotoIsBakedUpright() {
        val source = asset("convert/quadrants.jpg")
        assertNotNull(imageExif(source))
        val made = render(source, emptyList())
        assertNull(imageExif(made.bytes))
        val out = read(made.bytes)
        assertEquals(48 to 64, out.width to out.height)
        // Blue top-left, green bottom-right, as ImageConvertDeviceTest reads the same photo upright.
        assertTrue(out.at(4, 4).let { it[0] < 80 && it[1] < 80 && it[2] > 170 })
        assertTrue(out.at(43, 59).let { it[0] < 80 && it[1] > 150 && it[2] < 80 })
    }

    /* Past this phone's cap by its header: refused before a pixel is decoded; a list the core refuses saves nothing. */
    @Test
    fun tooManyPixelsOrARefusedListIsNeverRendered() {
        try {
            ImageRender.render(source("grid.png"), emptyList(), 96L * 64 - 1, 1L shl 20)
            fail("past the cap")
        } catch (refused: ImageRender.Refused) {
            assertEquals("too-many-pixels", refused.code)
        }
        try {
            render(source("grid.png"), listOf(ImageEditOp.Crop(1u, 0u, 96u, 64u)))
            fail("a crop outside the image")
        } catch (refused: ImageRender.Refused) {
            assertEquals("refused", refused.code)
        }
        try {
            ImageRender.render(source("photo.jpg"), emptyList(), 100_000_000L, 1_000L)
            fail("past the output's bound")
        } catch (refused: ImageRender.Refused) {
            assertEquals("too-large-here", refused.code)
        }
    }
}
