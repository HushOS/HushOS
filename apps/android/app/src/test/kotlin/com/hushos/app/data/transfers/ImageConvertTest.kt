package com.hushos.app.data.transfers

import com.hushos.core.ImageFormat
import com.hushos.core.imageAddExif
import com.hushos.core.imageConvertSize
import com.hushos.core.imageConvertedName
import com.hushos.core.imageExif
import java.io.File
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * Image conversion's rules on Android, through the core as the app calls it (decoding needs a
 * device: ImageConvertDeviceTest): the names and sizes of the shared table, the custom side, the
 * EXIF a JPEG or HEIC carries carried into what Bitmap.compress makes, upright.
 */
class ImageConvertTest {
    private val fixtures = File("../../../e2e/fixtures/images/convert")
    private fun fixture(name: String) = File(fixtures, name).readBytes()

    private fun ByteArray.has(needle: ByteArray): Boolean {
        outer@ for (i in 0..size - needle.size) {
            for (j in needle.indices) if (this[i + j] != needle[j]) continue@outer
            return true
        }
        return false
    }

    @Test
    fun namesAndSizesAreTheSharedTables() {
        val table = File(fixtures, "convert.json").readText()
        // Spot checks against the table make.py wrote (the core's own tests walk all of it).
        assertTrue(table.contains("\"IMG_0001 (resized).jpg\""))
        assertEquals("IMG_0001 (resized).jpg", imageConvertedName("IMG_0001.HEIC", ImageFormat.JPEG, true))
        assertEquals("photo.webp", imageConvertedName("photo.png", ImageFormat.WEBP, false))
        val size = imageConvertSize(4032u, 3024u, 2048u)
        assertEquals(Triple(2048u, 1536u, true), Triple(size.width, size.height, size.resized))
        val kept = imageConvertSize(240u, 160u, 1024u)
        assertEquals(Triple(240u, 160u, false), Triple(kept.width, kept.height, kept.resized))
    }

    @Test
    fun customSidesAreWholePixelsWithinBounds() {
        assertEquals(1600u, ImageConvert.parseLongest("1600"))
        assertEquals(16u, ImageConvert.parseLongest(" 16 "))
        for (bad in listOf("15", "65501", "1e3", "12.5", "-20", "", "٣٠٠", "abc")) assertNull(bad, ImageConvert.parseLongest(bad))
    }

    @Test
    fun theSourcesExifGoesIntoTheResultUpright() {
        for (source in listOf("quadrants.jpg", "quadrants.heic")) {
            val exif = imageExif(fixture(source))!!
            assertTrue(exif.has("HushCanaryCam".toByteArray()))
            // Into a PNG Bitmap.compress could have made: read back the same.
            val png = imageAddExif(fixture("wide.png"), exif)
            assertArrayEquals(exif, imageExif(png))
            val jpeg = imageAddExif(fixture("quadrants-420.jpg"), exif)
            assertArrayEquals(exif, imageExif(jpeg))
        }
    }

    @Test
    fun wordsNameTheImage() {
        assertEquals("“a.jpg” is too large to convert on this phone.", ImageConvert.words("too-many-pixels", "a.jpg"))
        assertEquals("“a.jpg” is damaged, or isn’t an image HushOS can convert.", ImageConvert.words("damaged", "a.jpg"))
    }
}
