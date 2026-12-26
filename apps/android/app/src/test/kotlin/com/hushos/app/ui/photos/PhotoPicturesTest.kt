package com.hushos.app.ui.photos

import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.ImageBitmapConfig
import androidx.compose.ui.graphics.colorspace.ColorSpaces
import com.hushos.core.Photo
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class PhotoPicturesTest {
    private val pictures = PhotoPictures(CoroutineScope(Dispatchers.Unconfined))
    private fun photos(some: IntRange) = some.map { Photo(0u, "$it", "v$it", false, null, true, 0L, true) }

    /*
     * The page's tiles hold their slots while a photo is open over them. Fails if the short row under it takes some of them away:
     * after it those tiles stay blank, as what is fetched then goes to other slots.
     */
    @Test fun thePagesOwnStayUnderAnOpenPhoto() {
        val (page, beside) = photos(0..199) to photos(200..299)
        pictures.show(page, beside, side = 130)
        val held = (page + beside).associateWith(pictures::slot)
        pictures.hide()
        // As the row goes along: photos the page doesn't have are let go of again.
        val far = photos(1000..1007)
        val gone = far.map(pictures::slot)
        for (from in 1000..1200 step 8) pictures.show(photos(from..from + 7), photos(from + 8..from + 11))
        // Back a little: those it went past last are still there.
        val last = photos(1192..1199)
        val stays = last.map(pictures::slot)
        pictures.show(photos(1300..1307), emptyList())
        assertSame(stays[0], pictures.slot(last[0]))
        pictures.hide()
        for ((photo, slot) in held) assertSame(photo.id, slot, pictures.slot(photo))
        assertNotSame(gone[0], pictures.slot(far[0]))
    }

    /* Fails if every small picture the row went past stays at the size it was drawn there: hundreds, of a page of many small ones. */
    @Test fun whatTheRowMadeLargerDoesntAllStay() {
        val page = photos(0..299)
        pictures.show(page, emptyList(), side = 130)
        fun drawn(photo: Photo, side: Int) = pictures.slot(photo).also { it.picture = Picture; it.side = side }
        for (photo in page) drawn(photo, 130)
        for (from in 0..292) {
            val row = photos(from..from + 7)
            pictures.show(row, emptyList())
            row.forEach { drawn(it, 360) }
        }
        val slots = page.map(pictures::slot)
        assertTrue(slots.count { it.side == 360 && it.picture != null } <= 40)
        // The row itself, and what it went past last.
        assertTrue(slots.takeLast(30).all { it.picture != null })
    }

    private object Picture : ImageBitmap {
        override val width = 1
        override val height = 1
        override val colorSpace get() = ColorSpaces.Srgb
        override val hasAlpha = false
        override val config = ImageBitmapConfig.Argb8888
        override fun readPixels(buffer: IntArray, startX: Int, startY: Int, width: Int, height: Int, bufferOffset: Int, stride: Int) = Unit
        override fun prepareToDraw() = Unit
    }
}
