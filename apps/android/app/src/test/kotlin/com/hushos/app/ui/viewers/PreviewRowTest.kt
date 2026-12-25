package com.hushos.app.ui.viewers

import androidx.compose.ui.unit.Density
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.photos.PhotoRowNow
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
    fun aVideoOpensBesideThePhotos() {
        assertEquals(listOf("a.jpg", "clip.mp4", "lease.pdf", "b.jpg", "notes.txt", "c.heic"), ViewerPages.of(listed[0], listed)!!.pages.map { it.name })
        val tapped = ViewerPages.of(listed[1], listed)!!
        assertEquals("clip.mp4", tapped.pages[tapped.start].name)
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

    /* A timeline of these photos, which the index still has. */
    private fun timelineOf(vararg ids: String): PhotosNow = PhotosNow(true, object : com.hushos.core.PhotoTimeline(com.hushos.core.NoHandle) {
        override fun count() = ids.size.toUInt()
        override fun indexOf(id: String) = ids.indexOf(id).takeIf { it >= 0 }?.toUInt()
        override fun photos(first: UInt, count: UInt) = ids.drop(first.toInt()).take(count.toInt()).map { com.hushos.core.Photo(0u, it, "$it-1", false, null, true, 0, true) }
    }, emptyList())

    /* Fails if a photo in the Trash stays on the screen until the timeline is drawn without it, or another is shown by a wrong name. */
    @Test
    fun aPhotoThatIsGoneLeavesTheTimelineAtOnce() {
        val all = timelineOf("a", "b", "c", "d", "e")
        val before = TimelineFiles(all, "WS")
        val now = TimelineFiles(all, "WS", setOf("d", "b", "elsewhere"))
        assertEquals(listOf("ws/a", "ws/c", "ws/e"), (0 until now.size).map(now::key))
        assertEquals(listOf(0, -1, 1, -1, 2), (0 until before.size).map { now.find(before.key(it)) })
        assertEquals(3, now.pictures)
        assertNull(now.photo(3))
        assertEquals("the one after it has its place", "ws/c", now.key(before.follow(now, 1)))
        assertEquals("ws/e", now.key(before.follow(now, 3)))
    }

    /* One that has left the timeline since it was tapped: fails if the newest photo opens in its place. */
    @Test
    fun aTappedPhotoThatLeftTheTimelineIsShownAlone() {
        val timeline = photoTimeline(emptyList(), PhotoZones.of(ZoneId.of("UTC"))).let { TimelineFiles(PhotosNow(true, it, it.months()), "ws") }
        val alone = ListedFiles(listed.take(1))
        val tapped = alone.key(0)
        val opened = filesNow(timeline, alone, null, tapped)
        assertTrue(opened === alone)
        assertTrue("nor a moment later", filesNow(timeline, alone, opened, tapped) === alone)
        // One the viewer went through the timeline with is let go of with its photo.
        assertTrue(filesNow(timeline, alone, timeline, tapped) === timeline)
        assertTrue(filesNow(null, alone, timeline, tapped) === alone)
    }

    /* The page that came to rest, by the files that go. */
    @Test
    fun theOneOnTheScreenStaysThereAmongTheNewer() {
        val newer = ListedFiles(listed.drop(2))
        assertEquals(1, files.follow(newer, 3))
        assertEquals("the one after it has its place", 1, files.follow(newer, 1))
        assertEquals(newer.size - 1, files.follow(newer, 999))
        assertEquals(-1, files.follow(ListedFiles(emptyList()), 1))
    }

    /* A photo whose row isn't here yet: fails if it is asked for once and then waited for without an end, or one that is gone is. */
    @Test
    fun aRowThatIsNotHereYetIsAskedForAgain() = kotlinx.coroutines.runBlocking<Unit> {
        val asked = mutableListOf<String>()
        val said = mutableListOf<Pair<String, PhotoRowNow>>()
        val row = PhotoRowNow.There(listed[0])
        photosNear(listOf("a" to "1", "b" to "2", "c" to "3"), { id -> asked += id; if (id == "3") PhotoRowNow.Gone else if (id == "1" || asked.count { it == id } == 3) row else PhotoRowNow.Unread }) { key, now -> said += key to now }
        assertEquals(listOf("1", "2", "3", "2", "2"), asked)
        assertEquals("b" to row, said.last())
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
