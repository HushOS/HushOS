package com.hushos.app.ui.viewers

import androidx.compose.ui.unit.Density
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.photos.PhotoZones
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.photos.PhotosNow
import com.hushos.core.NodeMetadata
import com.hushos.core.photoTimeline
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

/* What the row of small pictures under a photo goes through, and where each stands. */
class PreviewRowTest {
    private fun file(name: String): Opened =
        Opened(NodeView(name, "ws", "folder", "file", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(name, null, 10uL, null, emptyMap()))

    private val listed = listOf(file("a.jpg"), file("clip.mp4"), file("lease.pdf"), file("b.jpg"), file("notes.txt"), file("c.heic"))
    private val files = ListedFiles(listed)

    @Test
    fun picturesAndVideosOnlyInTheListsOrder() {
        assertEquals(4, files.pictures)
        assertEquals(listOf("a.jpg", "clip.mp4", "b.jpg", "c.heic"), (0 until 4).map { files.rows[files.atPicture(it)].name })
        assertEquals(2, files.pictureAt(3))
        assertTrue(files.pictureAt(2) < 0)
    }

    @Test
    fun aVideoIsBesideThePhotosButTappedItOpensAsBefore() {
        assertEquals(listOf("a.jpg", "clip.mp4", "lease.pdf", "b.jpg", "notes.txt", "c.heic"), ViewerPages.of(listed[0], listed)!!.pages.map { it.name })
        assertNull(ViewerPages.of(listed[1], listed))
    }

    @Test
    fun theRowGoesWithASwipeAndWaitsBesideAnotherKindOfFile() {
        assertEquals(0.4f, files.stands(0, 0.4f), 0f)
        assertEquals(0.75f, files.stands(1, -0.25f), 0f)
        // The next page is a PDF: it stays on its video.
        assertEquals(1f, files.stands(1, 0.4f), 0f)
        assertEquals(3f, files.stands(5, 0.3f), 0f)
    }

    @Test
    fun theViewerKeepsItsPhotoWhileThePageHasNone() {
        fun timeline() = photoTimeline(emptyList(), PhotoZones.of(ZoneId.of("UTC"))).let { TimelineFiles(PhotosNow(true, it, it.months()), "ws") }
        val now = timeline()
        assertFalse("it would jump to the photo it was opened on", now.giveWay(files, moving = false))
        assertFalse("not under a finger", now.giveWay(timeline(), moving = true))
        assertTrue(now.giveWay(timeline(), moving = false))
        assertTrue("a list's file that is gone leaves at once", files.giveWay(ListedFiles(listed.drop(1)), moving = true))
    }

    @Test
    fun theOneInTheMiddleIsWiderAndHasAGapOnBothSidesWhereverTheRowIs() {
        val places = PreviewPlaces(Density(2f))
        fun left(off: Float) = places.middle(off) - places.width(off) / 2
        fun right(off: Float) = places.middle(off) + places.width(off) / 2
        assertTrue(places.width(0f) > places.width(1f))
        assertEquals(places.width(1f), places.width(4f), 0f)
        val plain = left(3f) - right(2f)
        assertTrue(left(1f) - right(0f) > plain && left(0f) - right(-1f) > plain)
        // Slid on, none ever covers another.
        for (part in 0..10) for (next in -4..4) assertTrue(left(next + 1 - part / 10f) - right(next - part / 10f) >= plain - 0.01f)
    }

    @Test
    fun aTapFindsThePictureUnderIt() {
        val places = PreviewPlaces(Density(3f))
        for (off in -5..5) for (edge in listOf(-0.49f, 0f, 0.49f)) assertEquals(off, places.under(places.middle(off.toFloat()) + edge * places.width(off.toFloat())))
        // Rows are made for what fits, and one more on each side.
        assertTrue(places.middle(places.reach(1080).toFloat()) - places.width(2f) / 2 >= 1080 / 2f - places.step)
        assertTrue(places.reach(1080) < 10)
    }
}
