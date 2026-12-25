package com.hushos.app.ui.viewers

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.PagerState
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Density
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.freshCompose
import com.hushos.core.NodeMetadata
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowChoreographer

/*
 * Sliding along the row of small pictures: which photo is on the page, and which of them may be fetched. A mistake downloads
 * every photo that goes by, or leaves the page on another one than the row.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-mdpi")
class PreviewSlideTest {
    /* A PDF between them, so that a place in the row isn't a page's number. */
    private val rows = List(40) { at ->
        val name = if (at == 3) "lease.pdf" else "IMG_$at.jpg"
        Opened(NodeView(name, "ws", "folder", "file", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(name, null, 10uL, null, emptyMap()))
    }
    private var files by mutableStateOf(ListedFiles(rows))
    private lateinit var pager: PagerState
    private lateinit var slide: PreviewSlide
    private val seen = LinkedHashSet<Int>()
    private val fetched = LinkedHashSet<Int>()

    @Before
    fun open() {
        freshCompose()
        // A frame every 16 ms of the test's clock: otherwise the next comes at once, and the row is there before a finger can stop it.
        ShadowChoreographer.setPaused(true)
        ShadowChoreographer.setFrameDelay(java.time.Duration.ofMillis(16))
        Robolectric.buildActivity(ComponentActivity::class.java).setup().get().setContent {
            pager = rememberPagerState { files.size }
            val scope = rememberCoroutineScope()
            slide = remember { PreviewSlide(pager, scope) }
            slide.files = files
            HorizontalPager(pager) { at ->
                val resting = !slide.sliding
                SideEffect { seen += at; if (resting) fetched += at }
                Box(Modifier.fillMaxSize())
            }
        }
        frames()
    }

    private fun frames(count: Int = 10) = repeat(count) { shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(20)) }
    private fun rests() = repeat(200) { if (slide.held) frames(1) }

    @Test
    fun onlyTheOneItRestsOnIsFetchedOfAllThatGoBy() {
        slide.begin()
        repeat(12) { assertTrue(slide.by(0.5f)); frames(2) }
        assertEquals(setOf(0), fetched)
        assertTrue(seen.containsAll(listOf(1, 2, 4, 5, 6)))
        assertFalse("the PDF has no place in the row", 3 in seen)
        slide.end(0f, Density(1f), 48f)
        rests()
        frames()
        assertEquals(setOf(0, 7), fetched)
        assertEquals(6f, slide.at(files), 0f)
    }

    /* As the viewer goes on to other files. */
    private fun become(left: List<Opened>) {
        slide.stop()
        files = ListedFiles(left)
        frames(1)
    }

    @Test
    fun aRowThatStillRollsEndsWithThePicturesItHad() {
        slide.begin()
        slide.by(6f)
        slide.end(60f, Density(1f), 48f)
        frames(2)
        assertTrue("it still rolls", slide.held)
        // The lease alone is left.
        become(rows.filter { it.name == "lease.pdf" })
        assertFalse(slide.held || slide.sliding)
        assertFalse("nor does a finger that is still down move anything", slide.by(1f))
        slide.end(60f, Density(1f), 48f)
        frames()
        assertEquals(0, pager.currentPage)
        // And tapped, with none there.
        slide.go(0)
        slide.begin()
        slide.by(1f)
        frames()
        assertEquals(0, pager.currentPage)
    }

    @Test
    fun theFilesChangeUnderARowThatRollsOrIsHeld() {
        // Each time the first is gone, and the viewer stays on its photo, one place further forward.
        fun firstGoes(): Int {
            val on = pager.currentPage - 1
            pager.requestScrollToPage(on)
            become(files.rows.drop(1))
            return on
        }
        slide.begin()
        slide.by(6f)
        slide.end(60f, Density(1f), 48f)
        frames(2)
        val rolled = firstGoes()
        frames(30)
        assertEquals("it rolls no further", rolled, pager.currentPage)

        slide.begin()
        slide.by(2f)
        frames(2)
        val slid = firstGoes()
        assertFalse(slide.by(4f))
        slide.end(60f, Density(1f), 48f)
        frames(30)
        assertEquals("nor does the finger that is still down", slid, pager.currentPage)
    }

    @Test
    fun letGoBetweenTwoItRestsOnOne() {
        slide.begin()
        slide.by(2.3f)
        slide.end(0f, Density(1f), 48f)
        frames(2)
        assertTrue("it jumps there", slide.at(files) > 2f)
        rests()
        assertFalse(slide.held)
        assertEquals(2f, slide.at(files), 0f)
        assertEquals(2, pager.currentPage)
    }

    @Test
    fun aTapPassesNoneOfThoseBetween() {
        slide.go(20)
        frames()
        assertEquals(21, pager.currentPage)
        assertEquals("fetched at once, before the row is there", setOf(0, 21), fetched)
        rests()
        assertEquals(setOf(0, 21), seen)
    }

    @Test
    fun itEndsAtTheFirstAndTheLast() {
        slide.begin()
        assertFalse(slide.by(-4f))
        assertEquals(0f, slide.at(files), 0f)
        assertTrue(slide.by(1f))
        assertEquals("what was pulled past the end isn't to be pulled back first", 1f, slide.at(files), 0f)
        slide.end(100_000f, Density(1f), 48f)
        rests()
        assertEquals(38f, slide.at(files), 0f)
        assertEquals(39, pager.currentPage)
    }

    /* The finger comes down again while the row still rolls: it stops there, and what it rolled towards isn't opened. */
    @Test
    fun aFingerStopsIt() {
        slide.begin()
        slide.end(30f, Density(1f), 48f)
        frames(3)
        slide.begin()
        val at = slide.at(files)
        frames(30)
        assertTrue(at > 0f && at < 38f)
        assertEquals(at, slide.at(files), 0f)
        assertEquals(setOf(0), fetched)
    }
}
