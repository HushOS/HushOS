package com.hushos.app

import android.graphics.BitmapFactory
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.hushos.app.data.transfers.ImageConvert
import com.hushos.core.ImageFormat
import com.hushos.core.imageExif
import java.nio.ByteBuffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith

/*
 * Image conversion on a device (ImageDecoder and Bitmap.compress, which the JVM doesn't have), over
 * the shared fixtures (e2e/fixtures/images/convert: four coloured quadrants, so which way up an
 * output is shows in its corners), read back as a viewer reads them: upright, the size asked, the
 * Display P3 profile kept, the GPS kept unless removed, a decode bomb refused by its header.
 */
@RunWith(AndroidJUnit4::class)
class ImageConvertDeviceTest {
    private fun fixture(name: String) = InstrumentationRegistry.getInstrumentation().context.assets.open("convert/$name").use { it.readBytes() }

    private fun convert(name: String, format: ImageFormat, longest: UInt? = null, strip: Boolean = false) =
        ImageConvert.convert(fixture(name), format, longest, strip, 100_000_000L)

    private class Read(bytes: ByteArray) {
        val bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, _, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            // The file's own values, not converted to the screen's.
            decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.DISPLAY_P3))
        }
        val space: ColorSpace? = BitmapFactory.Options().also { options ->
            options.inJustDecodeBounds = true
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        }.outColorSpace
        fun at(x: Int, y: Int): IntArray = bitmap.getPixel(x, y).let { intArrayOf(it shr 16 and 255, it shr 8 and 255, it and 255, it ushr 24) }
    }

    private fun near(actual: IntArray, expected: IntArray, tolerance: Int = 30) =
        expected.indices.all { Math.abs(actual[it] - expected[it]) <= tolerance }

    private val blue = intArrayOf(20, 20, 230)
    private val green = intArrayOf(20, 200, 20)
    private val red = intArrayOf(230, 20, 20)
    private val yellow = intArrayOf(240, 240, 20)
    private val canary = "HushCanaryCam".toByteArray()

    private fun ByteArray.has(needle: ByteArray): Boolean {
        outer@ for (i in 0..size - needle.size) {
            for (j in needle.indices) if (this[i + j] != needle[j]) continue@outer
            return true
        }
        return false
    }

    @Test
    fun aSidewaysPhotoComesOutUprightWithItsProfileAndGpsKept() {
        for (format in listOf(ImageFormat.JPEG, ImageFormat.PNG, ImageFormat.WEBP)) {
            val made = convert("quadrants.jpg", format)
            val out = Read(made.bytes)
            assertEquals(48 to 64, out.bitmap.width to out.bitmap.height)
            assertTrue("$format top-left ${out.at(4, 4).toList()}", near(out.at(4, 4), blue))
            assertTrue("$format bottom-right", near(out.at(43, 59), green))
            assertEquals("$format keeps Display P3", ColorSpace.get(ColorSpace.Named.DISPLAY_P3), out.space)
            // The EXIF read back: the camera's make, upright.
            val exif = imageExif(made.bytes)
            assertNotNull("$format keeps its EXIF", exif)
            assertTrue(exif!!.has(canary))
            assertTrue(made.bytes.has(canary))
        }
    }

    @Test
    fun removingLocationLeavesNoneButKeepsTheProfile() {
        for (format in listOf(ImageFormat.JPEG, ImageFormat.PNG, ImageFormat.WEBP)) {
            val made = convert("quadrants.jpg", format, strip = true)
            assertFalse(made.bytes.has(canary))
            assertNull(imageExif(made.bytes))
            val out = Read(made.bytes)
            assertEquals(ColorSpace.get(ColorSpace.Named.DISPLAY_P3), out.space)
            assertTrue(near(out.at(4, 4), blue))
        }
    }

    /*
     * Remove location and camera details when sharing (ImageClean.cleaned): each image the sheet offers it for, cleaned
     * in what the sheet saves it as, comes out upright at its own size with no EXIF or canary and its profile kept.
     */
    @Test
    fun cleaningForSharingLeavesNoDetailsButKeepsTheProfileAndTheOrientation() {
        for ((name, format) in listOf("quadrants.jpg" to ImageFormat.JPEG, "quadrants.heic" to ImageFormat.JPEG)) {
            val source = fixture(name)
            assertTrue("$name carries its canary", source.has(canary))
            val made = com.hushos.app.data.transfers.ImageClean.cleaned(source, format, 100_000_000L, 256L shl 20)
            assertFalse("$name cleaned keeps no canary", made.bytes.has(canary))
            assertNull("$name cleaned keeps no EXIF", imageExif(made.bytes))
            val out = Read(made.bytes)
            assertEquals(48 to 64, out.bitmap.width to out.bitmap.height)
            assertEquals(ColorSpace.get(ColorSpace.Named.DISPLAY_P3), out.space)
            assertTrue("$name top-left ${out.at(4, 4).toList()}", near(out.at(4, 4), blue, 40))
        }
    }

    @Test
    fun aHeicFromAnIPhoneConvertsUprightWithItsGps() {
        val made = convert("quadrants.heic", ImageFormat.JPEG)
        val out = Read(made.bytes)
        assertEquals(48 to 64, out.bitmap.width to out.bitmap.height)
        assertTrue("top-left ${out.at(4, 4).toList()}", near(out.at(4, 4), blue, 40))
        assertTrue(imageExif(made.bytes)!!.has(canary))
    }

    @Test
    fun resizedKeepsTheAspectAndNeverEnlarges() {
        val made = convert("wide.png", ImageFormat.WEBP, longest = 100u)
        assertTrue(made.size.resized)
        val out = Read(made.bytes)
        assertEquals(100 to 67, out.bitmap.width to out.bitmap.height)
        assertTrue(near(out.at(2, 2), red))
        assertTrue(near(out.at(97, 64), yellow))
        val turned = convert("quadrants.jpg", ImageFormat.JPEG, longest = 32u)
        // Upright first: 48 x 64 brought to a longest side of 32 is 24 x 32, the blue still top-left.
        assertEquals(24 to 32, Read(turned.bytes).bitmap.width to Read(turned.bytes).bitmap.height)
        assertTrue(near(Read(turned.bytes).at(2, 2), blue))
        val kept = convert("wide.png", ImageFormat.WEBP, longest = 4096u)
        assertFalse(kept.size.resized)
        assertEquals(300 to 200, Read(kept.bytes).bitmap.width to Read(kept.bytes).bitmap.height)
    }

    @Test
    fun transparencyGoesOnWhiteForJpegAndStaysForWebpAndPng() {
        assertTrue(near(Read(convert("transparent.png", ImageFormat.JPEG).bytes).at(4, 16), intArrayOf(255, 255, 255), 4))
        for (format in listOf(ImageFormat.WEBP, ImageFormat.PNG)) {
            val out = Read(convert("transparent.png", format).bytes)
            assertEquals(0, out.at(4, 16)[3])
            assertEquals(255, out.at(28, 16)[3])
        }
    }

    @Test
    fun aHeaderOf400MegapixelsIsRefusedBeforeDecoding() {
        for (name in listOf("bomb.png", "bomb.jpg")) {
            val started = System.nanoTime()
            try {
                convert(name, ImageFormat.JPEG)
                fail("$name was converted")
            } catch (refused: ImageConvert.Refused) {
                assertEquals("too-many-pixels", refused.code)
            }
            assertTrue((System.nanoTime() - started) / 1_000_000 < 1_000)
        }
        // The phone's own cap holds too.
        ImageConvert.convert(fixture("quadrants.jpg"), ImageFormat.PNG, null, false, 3_072L)
        try {
            ImageConvert.convert(fixture("quadrants.jpg"), ImageFormat.PNG, null, false, 3_071L)
            fail("past the cap")
        } catch (refused: ImageConvert.Refused) {
            assertEquals("too-many-pixels", refused.code)
        }
    }

    @Test
    fun aResultPastTheHeapsShareIsRefusedWhileItIsWritten() {
        // A share of 32 bytes is less than any of the three can write a picture in: the encoder is stopped, in words.
        for (format in listOf(ImageFormat.PNG, ImageFormat.JPEG, ImageFormat.WEBP)) {
            try {
                ImageConvert.convert(fixture("wide.png"), format, null, true, 100_000_000L, maxOutput = 32L)
                fail("$format was kept past its share")
            } catch (refused: ImageConvert.Refused) {
                assertEquals("too-large-here", refused.code)
            }
        }
        // Within it, made as ever.
        assertTrue(ImageConvert.convert(fixture("wide.png"), ImageFormat.PNG, null, true, 100_000_000L, maxOutput = 1L shl 20).bytes.size > 32)
    }
}
