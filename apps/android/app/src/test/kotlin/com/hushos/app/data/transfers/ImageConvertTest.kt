package com.hushos.app.data.transfers

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * Image conversion's rules that are Android's own: the custom side, the limit on what Bitmap.compress makes, and what a
 * failed run says. Names, sizes and EXIF are the core's (image_convert.rs); decoding needs a device: ImageConvertDeviceTest.
 */
class ImageConvertTest {
    @Test
    fun customSidesAreWholePixelsWithinBounds() {
        assertEquals(1600u, ImageConvert.parseLongest("1600"))
        assertEquals(16u, ImageConvert.parseLongest(" 16 "))
        for (bad in listOf("15", "65501", "1e3", "12.5", "-20", "", "٣٠٠", "abc")) assertNull(bad, ImageConvert.parseLongest(bad))
    }

    @Test
    fun theEncodersOutputStopsAtItsLimitWithoutGrowingPastIt() {
        val out = ImageConvert.BoundedBytes(100_000)
        val piece = ByteArray(30_000) { it.toByte() }
        repeat(3) { out.write(piece, 0, piece.size) }
        assertEquals(90_000, out.bytes().size)
        // One more byte than the limit allows fails, and keeps failing: compress swallows the first.
        assertThrows(java.io.IOException::class.java) { out.write(piece, 0, 10_001) }
        assertTrue(out.overflowed)
        assertThrows(java.io.IOException::class.java) { out.write(1) }
        // Exactly the limit fits, handed back without a copy past it.
        val full = ImageConvert.BoundedBytes(65_536 * 3)
        repeat(3) { full.write(ByteArray(65_536), 0, 65_536) }
        assertEquals(65_536 * 3, full.bytes().size)
        assertTrue(!full.overflowed)
    }

    @Test
    fun aFailedRunSaysWhatMayStillBeThere() {
        val reason = ImageConvertRefused("“b.jpg” is damaged, or isn’t an image HushOS can convert.")
        val left = SaveRunStopped(SaveRunStopped.Reason.FAILED, "Some of what was made may still be there.", SaveCleanup.LEFT)
        assertEquals("“b.jpg” is damaged, or isn’t an image HushOS can convert. Some of what was made may still be there.",
            ImageConvert.stoppedWith(reason, left).message)
        // Cleaned up: the refusal alone.
        val clean = SaveRunStopped(SaveRunStopped.Reason.FAILED, "Nothing was saved.", SaveCleanup.DELETED)
        assertSame(reason, ImageConvert.stoppedWith(reason, clean))
        // A cancel says how the clean-up ended, whatever it was.
        assertSame(left, ImageConvert.stoppedWith(kotlinx.coroutines.CancellationException(), left))
    }
}
