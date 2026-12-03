package com.hushos.app

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import android.media.ExifInterface
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.editor.ImageRender
import com.hushos.app.data.editor.PictureEdit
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
 * rectangles one colour throughout (exact for PNG) in the result and its thumbnail. Then the photos: with Remove location
 * and camera details an edited JPEG, HEIC and WebP keep the Display P3 profile and nothing else (no EXIF, GPS, XMP or IPTC,
 * no camera canary); without it they keep exactly the EXIF of details.json, worked out by make_details.py, and no picture
 * of the photo before the edit. A sideways phone photo comes out upright, its orientation never applied twice.
 */
@RunWith(AndroidJUnit4::class)
class ImageEditDeviceTest {
    private fun asset(name: String) = InstrumentationRegistry.getInstrumentation().context.assets.open(name).use { it.readBytes() }

    private val table = JSONObject(String(asset("edit/edit.json")))

    /* A case's source, named relative to edit/ ("../convert/quadrants.jpg" is convert/quadrants.jpg). */
    private fun source(name: String) = asset(if (name.startsWith("../")) name.removePrefix("../") else "edit/$name")

    /* The table's operations as the core's. */
    private fun ops(list: JSONArray): List<ImageEditOp> = (0 until list.length()).map { at ->
        val op = list.getJSONObject(at)
        fun u(name: String) = op.getInt(name).toUInt()
        when (op.getString("op")) {
            "crop" -> ImageEditOp.Crop(u("left"), u("top"), u("width"), u("height"))
            "rotate" -> ImageEditOp.Rotate(u("turns"))
            "flip" -> ImageEditOp.Flip(op.getString("direction") == "horizontal")
            "resize" -> ImageEditOp.Resize(u("width"), u("height"))
            "redact" -> ImageEditOp.Redact(u("left"), u("top"), u("width"), u("height"), u("colour"))
            "box" -> ImageEditOp.Box(op.getInt("left"), op.getInt("top"), u("width"), u("height"), u("colour"), u("stroke"), u("angle"))
            "arrow" -> ImageEditOp.Arrow(op.getInt("x1"), op.getInt("y1"), op.getInt("x2"), op.getInt("y2"), u("colour"), u("stroke"))
            "highlight" -> ImageEditOp.Highlight(op.getJSONArray("points").let { points ->
                (0 until points.length()).map { EditPoint(points.getJSONArray(it).getInt(0), points.getJSONArray(it).getInt(1)) }
            }, u("colour"), u("stroke"), u("angle"))
            "text" -> ImageEditOp.Text(op.getInt("x"), op.getInt("y"), op.getString("text"), u("colour"), u("size"), u("angle"), op.getBoolean("mirrored"))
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

    private fun render(bytes: ByteArray, operations: List<ImageEditOp>, removeDetails: Boolean = false) =
        ImageRender.render(bytes, PictureEdit(operations, removeDetails), 100_000_000L, 256L shl 20)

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
            // Saved in the source's own linear greys' colours, an sRGB colour is a level off at most.
            val exact = if (case.getString("source") == "grey-linear.png") 1 else 0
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
                    // One colour throughout, opaque: exact for a PNG in sRGB.
                    for (c in 0..2) assertTrue("$name solid ($x, $y) ${got.toList()}", Math.abs(got[c] - rgb[c]) <= if (png) exact else tolerance)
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

    private fun white(width: Int = 400, height: Int = 300) = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also { it.eraseColor(android.graphics.Color.WHITE) }

    private fun drawn(operations: List<ImageEditOp>) = ImageRender.apply(white(), operations).first

    /* How many pixels of two pictures differ by more than an edge's smoothing. */
    private fun off(a: Bitmap, b: Bitmap): Int {
        assertEquals(a.width to a.height, b.width to b.height)
        var count = 0
        for (y in 0 until a.height) for (x in 0 until a.width) {
            val (p, q) = a.at(x, y) to b.at(x, y)
            if ((0..2).any { Math.abs(p[it] - q[it]) > 60 }) count++
        }
        return count
    }

    private val marks = listOf(
        ImageEditOp.Text(150, 90, "Two\nlines", 0x0071E3u, 40u, 330u, false),
        ImageEditOp.Box(150, 110, 110u, 60u, 0xE53935u, 8u, 200u),
        ImageEditOp.Highlight(listOf(EditPoint(120, 110), EditPoint(220, 160), EditPoint(260, 120)), 0x7C5CBFu, 20u, 2_750u),
        ImageEditOp.Arrow(130, 90, 250, 180, 0xE53935u, 8u),
    )

    /*
     * A mark brought to the front past a crop, turns and flips, its text's turn and mirroring with it: the picture is as it was.
     * Fails if a text comes out upright or the right way round once the flip is under it.
     */
    @Test
    fun aMarkBroughtOverAFlipLooksTheSame() {
        val between = listOf(ImageEditOp.Crop(40u, 20u, 300u, 240u), ImageEditOp.Rotate(1u), ImageEditOp.Flip(true), ImageEditOp.Rotate(2u), ImageEditOp.Flip(false),
            ImageEditOp.Flip(true))
        for (mark in marks) {
            val list = listOf(mark) + between + ImageEditOp.Redact(0u, 0u, 6u, 6u, 0x808080u)
            val after = com.hushos.core.imageMarkReordered(400u, 300u, list, 0u, com.hushos.core.MarkOrder.FRONT)!!
            val before = drawn(list)
            assertTrue("nothing drawn by $mark", off(before, drawn(list.drop(1))) > 300)
            assertTrue("$mark", off(before, drawn(after.operations)) < 40)
        }
    }

    /*
     * The picture with a mark between its two layers, as the screen draws it under a finger, is the picture: what is over the
     * mark stays over it. Fails if a mark jumps to the front while it is moved, or a later crop or turn misses a layer.
     */
    @Test
    fun theLayersRoundAMarkMakeThePicture() {
        val list = listOf(marks[1], ImageEditOp.Crop(40u, 20u, 300u, 240u), marks[2], ImageEditOp.Rotate(1u),
            ImageEditOp.Redact(100u, 100u, 60u, 60u, 0x0A7C5Cu), marks[3])
        val whole = drawn(list)
        for (index in listOf(0, 2, 4, 5)) {
            val layers = ImageRender.layers(white(), ImageRender.Scale.FULL, list, index)
            val made = layers.below.copy(Bitmap.Config.ARGB_8888, true)
            val canvas = android.graphics.Canvas(made)
            val kept = canvas.save()
            canvas.concat(ImageRender.matrix(com.hushos.core.imageMarkMap(400u, 300u, list, index.toUInt())!!))
            ImageRender.draw(list[index], canvas)
            canvas.restoreToCount(kept)
            layers.above?.let { canvas.drawBitmap(it, 0f, 0f, null) }
            assertTrue("mark $index", off(made, whole) < 40)
        }
    }

    /* A colour chosen for a photo with a wider profile is that colour in it, not its numbers. */
    @Test
    fun aChosenColourIsItselfInADisplayP3Photo() {
        val made = render(source("photo.jpg"), listOf(ImageEditOp.Redact(16u, 16u, 96u, 96u, 0xE53935u)))
        val srgb = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(made.bytes))) { decoder, _, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB))
        }.at(64, 64)
        for ((band, want) in listOf(0xE5, 0x39, 0x35).withIndex()) assertTrue("${srgb.toList()}", Math.abs(srgb[band] - want) <= 8)
    }

    /* What a camera leaves in a file, none of which an edit keeps once asked to remove it. */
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
    fun anEditedJpegKeepsOnlyItsProfileWhenAsked() {
        val source = source("photo.jpg")
        assertTrue(imageHasLocation(source))
        assertTrue(source.has("HushCanaryCam"))
        val made = render(source, listOf(ImageEditOp.Crop(16u, 16u, 200u, 160u), ImageEditOp.Redact(10u, 10u, 60u, 40u, 0x000000u), ImageEditOp.Rotate(1u)),
            removeDetails = true)
        assertEquals(ImageEditing.Kind.JPEG, ImageEditing.kind(made.bytes))
        assertNothingButTheProfile("photo.jpg", made.bytes)
        val out = read(made.bytes)
        assertEquals(160 to 200, out.width to out.height)
        // The redaction after the turn: x' = 160 - 1 - y, y' = x, so x 110 to 149 and y 10 to 69. Black throughout, within a
        // JPEG's tolerance (28, the contract's), clear of the blocks its edges share with the busy detail beside it.
        for (y in 18 until 62) for (x in 118 until 142) assertTrue("($x, $y) ${out.at(x, y).toList()}", out.at(x, y).take(3).all { it <= 28 })
    }

    /* An iPhone's HEIC edited, its details removed: a new JPEG, upright, Display P3 kept, nothing else. */
    @Test
    fun anEditedHeicIsAJpegWithOnlyItsProfile() {
        val source = source("photo.heic")
        assertEquals(ImageEditing.Kind.HEIC, ImageEditing.kind(source))
        val made = render(source, listOf(ImageEditOp.Redact(0u, 0u, 20u, 20u, 0xFFFFFFu)), removeDetails = true)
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

    /* Everything a file holds, a PNG's deflated profile as it was. */
    private fun open(bytes: ByteArray): ByteArray {
        val png = if (ImageEditing.kind(bytes) == ImageEditing.Kind.PNG) bytes.indexOf("iCCP") else -1
        if (png < 0) return bytes
        val length = java.nio.ByteBuffer.wrap(bytes, png - 4, 4).int
        // A name, its end and the compression's kind before the zlib stream.
        val from = (png + 4 until png + 4 + length).first { bytes[it] == 0.toByte() } + 2
        return bytes + java.util.zip.InflaterInputStream(bytes.copyOfRange(from, png + 4 + length).inputStream()).readBytes()
    }

    private fun ByteArray.indexOf(text: String) = String(this, Charsets.ISO_8859_1).indexOf(text)

    /*
     * A profile says how long it is, and what a file holds after it is no part of it (make_details.py: a marker after the
     * profile's end, or after one that says it is longer, or cuts its last tag). Fails if an encoder carried the source's profile over whole.
     */
    @Test
    fun nothingAfterAProfileIsWritten() {
        for (kind in listOf("jpg", "png", "webp")) for (end in listOf("after", "longer", "cut")) {
            val source = source("details/profile-$end.$kind")
            assertTrue("$kind $end", open(source).has("HushMarker:51.507361"))
            for (removeDetails in listOf(true, false)) for (operations in listOf(emptyList(), listOf(ImageEditOp.Rotate(2u))))
                assertFalse("$kind $end", open(render(source, operations, removeDetails).bytes).has("HushMarker:51.507361"))
        }
    }

    private val details = JSONObject(String(asset("edit/details/details.json")))

    /*
     * The photo's details kept: each result's EXIF is the table's, byte for byte, read back by Android's own ExifInterface
     * as the date and place it was taken, upright and at the result's size; and not one of the pictures of the photo as it
     * was taken that the source hides (IFD1, the maker note, XMP, Photoshop, MPF, JFXX, after the end). Fails if a source's
     * block were copied, a tag lost, the size left the source's, or the details put into the thumbnail.
     */
    @Test
    fun anEditKeepsTheDetailsAndNoEarlierPicture() {
        val crop = ImageEditOp.Crop(32u, 16u, 64u, 48u)
        val cases = mapOf(
            "camera.jpg" to listOf(crop, ImageEditOp.Redact(8u, 8u, 40u, 30u, 0x000000u)),
            "camera-turned.jpg" to emptyList(),
            "camera.png" to listOf(ImageEditOp.Flip(true)),
            "camera.webp" to listOf(ImageEditOp.Rotate(1u)),
        )
        val markers = details.getJSONObject("markers").let { all -> all.keys().asSequence().map(all::getString).toList() }
        val rows = details.getJSONArray("files").let { all -> (0 until all.length()).map(all::getJSONObject) }
        for ((name, operations) in cases) {
            val source = source("details/$name")
            assertTrue(name, markers.count { source.has(it) } > 7)
            val row = rows.single { it.getString("file") == "details/$name" }
            val made = render(source, operations)
            val (width, height) = row.getInt("width") to row.getInt("height")
            assertEquals(name, width to height, read(made.bytes).let { it.width to it.height })
            assertEquals(name, row.getString("exif"), imageExif(made.bytes)!!.joinToString("") { "%02x".format(it) })
            val read = ExifInterface(made.bytes.inputStream())
            assertEquals(name, "2026:11:30 16:20:05", read.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL))
            assertEquals(name, ExifInterface.ORIENTATION_NORMAL, read.getAttributeInt(ExifInterface.TAG_ORIENTATION, 0))
            val place = FloatArray(2)
            assertTrue(name, read.getLatLong(place))
            assertEquals(name, 51.507f, place[0], 0.001f)
            assertFalse(name, read.hasThumbnail())
            val removed = render(source, operations, removeDetails = true)
            assertNull(name, imageExif(removed.bytes))
            for (bytes in listOf(made.bytes, made.thumbnail!!, removed.bytes, removed.thumbnail!!))
                for (marker in markers) assertFalse("$name holds $marker", bytes.has(marker))
            assertNull(name, imageExif(made.thumbnail!!))
        }
    }

    /*
     * The bound is the finished file's, its details included: at exactly its size it is made, a byte under it is refused
     * though the picture alone fits. Fails if only the encoder's bytes are counted.
     */
    @Test
    fun theLimitCountsTheDetails() {
        for (name in listOf("camera.jpg", "camera.png", "camera.webp")) {
            val source = source("details/$name")
            fun made(limit: Long, removeDetails: Boolean = false) =
                ImageRender.render(source, PictureEdit(listOf(ImageEditOp.Flip(true)), removeDetails), 100_000_000L, limit).bytes.size.toLong()
            val size = made(256L shl 20)
            assertEquals(name, size, made(size))
            assertTrue(name, made(256L shl 20, removeDetails = true) < size - 1)
            try {
                made(size - 1)
                fail("$name past the limit")
            } catch (refused: ImageRender.Refused) {
                assertEquals(name, "too-large-here", refused.code)
            }
        }
    }

    /* A HEIC's new JPEG keeps the HEIC's date, camera and place. Fails if only a JPEG's own EXIF were read. */
    @Test
    fun aHeicsJpegKeepsItsDetails() {
        val row = details.getJSONArray("files").let { all -> (0 until all.length()).map(all::getJSONObject) }.single { it.getString("file") == "photo.heic" }
        val made = render(source("photo.heic"), listOf(ImageEditOp.Crop(0u, 0u, 30u, 40u)))
        assertEquals(ImageEditing.Kind.JPEG, ImageEditing.kind(made.bytes))
        assertEquals(row.getString("exif"), imageExif(made.bytes)!!.joinToString("") { "%02x".format(it) })
    }

    /*
     * The sideways phone photo (orientation 6): upright in the result's pixels, and no orientation left to apply, its
     * details removed or kept. Fails if the orientation were dropped before being applied, or kept and applied twice.
     */
    @Test
    fun aSidewaysPhotoIsBakedUpright() {
        val source = asset("convert/quadrants.jpg")
        assertNotNull(imageExif(source))
        for (removeDetails in listOf(true, false)) {
            val made = render(source, emptyList(), removeDetails)
            assertEquals(removeDetails, imageExif(made.bytes) == null)
            val out = read(made.bytes)
            assertEquals(48 to 64, out.width to out.height)
            // Blue top-left, green bottom-right, as ImageConvertDeviceTest reads the same photo upright.
            assertTrue(out.at(4, 4).let { it[0] < 80 && it[1] < 80 && it[2] > 170 })
            assertTrue(out.at(43, 59).let { it[0] < 80 && it[1] > 150 && it[2] < 80 })
        }
    }

    /* Past this phone's cap by its header: refused before a pixel is decoded; a list the core refuses saves nothing. */
    @Test
    fun tooManyPixelsOrARefusedListIsNeverRendered() {
        try {
            ImageRender.render(source("grid.png"), PictureEdit(), 96L * 64 - 1, 1L shl 20)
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
            ImageRender.render(source("photo.jpg"), PictureEdit(), 100_000_000L, 1_000L)
            fail("past the output's bound")
        } catch (refused: ImageRender.Refused) {
            assertEquals("too-large-here", refused.code)
        }
    }

    private fun drawn(op: ImageEditOp.Text, width: Int, height: Int) = IntArray(width * height).also { pixels ->
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        ImageRender.draw(op, android.graphics.Canvas(bitmap))
        bitmap.getPixels(pixels, 0, width, 0, 0, width, height)
    }

    /*
     * Where a text's letters are is where they are drawn, whatever they are: an accent over the line, an emoji, letters that run
     * left. Fails if a redaction over part of one is taken to miss it.
     */
    @Test
    fun aTextsLettersAreWhereItSaysTheyAre() {
        for (text in listOf("Our house", "ÅÊŐ\u0301\u0301\u0301", "👩‍👩‍👧 home 🏠", "שלום עולם", "مرحبا بالعالم", "Wj\nﷺ yg")) {
            val op = ImageEditOp.Text(600, 200, text, 0xE53935u, 60u, 0u, false)
            val ink = ImageRender.ink(op)
            var (inside, outside) = 0 to 0
            drawn(op, 1_600, 600).forEachIndexed { at, pixel ->
                if (pixel ushr 24 <= 8) return@forEachIndexed
                val (x, y) = at % 1_600 - 600.0 to at / 1_600 - 200.0
                if (x in ink.left - 2..ink.right + 2 && y in ink.top - 2..ink.bottom + 2) inside++ else outside++
            }
            assertTrue("$text: $outside of ${inside + outside} outside $ink", outside == 0 && inside > 500)
        }
    }

    /* An emoji keeps its own colours in the saved pixels, the letters beside it theirs. */
    @Test
    fun anEmojiKeepsItsColours() {
        val pixels = drawn(ImageEditOp.Text(20, 40, "🟩a", 0x0071E3u, 100u, 0u, false), 400, 200).filter { it ushr 24 > 200 }
        fun channel(pixel: Int, shift: Int) = pixel shr shift and 255
        val green = pixels.count { channel(it, 8) > channel(it, 0) + 60 }
        val blue = pixels.count { channel(it, 0) > channel(it, 8) + 60 }
        assertTrue("$green $blue", green > 2_000 && blue > 300)
    }

    /*
     * The screen's smaller copy never shows more of a redaction than the file has: one 3 pixels wide, on a copy a quarter of the
     * size and then a resize to a tenth, covers a third of a column in both: rounded out on the copy, it would be most of one.
     */
    @Test
    fun theScreenShowsNoMoreCoverThanTheFileHas() {
        val full = Bitmap.createBitmap(800, 400, Bitmap.Config.ARGB_8888).apply { eraseColor(-1) }
        val copy = Bitmap.createScaledBitmap(full, 200, 100, true)
        val list = listOf(ImageEditOp.Redact(403u, 0u, 3u, 400u, 0u), ImageEditOp.Redact(101u, 0u, 200u, 400u, 0u), ImageEditOp.Resize(80u, 40u))
        val file = ImageRender.apply(full.copy(Bitmap.Config.ARGB_8888, true), list).first
        val (screen, _) = ImageRender.apply(copy.copy(Bitmap.Config.ARGB_8888, true), list, ImageRender.Scale(0.25, 0.25))
        // How much is covered, in columns of the file: the narrow one, and the wide one with its edges.
        fun cover(image: Bitmap, from: Int, to: Int) = (from * image.width / 80 until to * image.width / 80).sumOf { (255 - (image.getPixel(it, image.height / 2) and 255)) / 255.0 } * 80 / image.width
        for ((from, to) in listOf(37 to 44, 6 to 34)) {
            val (shown, saved) = cover(screen, from, to) to cover(file, from, to)
            // Give or take what two filters make of an edge.
            assertTrue("$from to $to: $shown on screen, $saved in the file", kotlin.math.abs(shown - saved) < 0.2)
        }
    }
}
