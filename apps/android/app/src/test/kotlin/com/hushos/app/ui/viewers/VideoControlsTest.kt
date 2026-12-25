package com.hushos.app.ui.viewers

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * When a video's controls stand and go. Fails if they are hidden before anything was tapped, go from a paused video or from
 * under a finger, go too early after a touch, or never come back.
 */
class VideoControlsTest {
    private val playing = VideoControls().plays(true).moves(true)

    @Test fun theyStandBeforeItPlaysAndAfter() {
        val opened = VideoControls().tapped()
        assertTrue(opened.shown)
        assertNull(opened.wait)
        val gone = opened.plays(true).moves(true).let { it.rested(it.wait!!) }
        assertFalse(gone.shown)
        // Paused, by a call or at its end: back, and they stay.
        val paused = gone.plays(false).moves(false)
        assertTrue(paused.shown)
        assertNull(paused.wait)
        assertTrue(paused.plays(true).shown)
    }

    @Test fun aTouchMeanwhileStartsTheWaitOver() {
        val touched = playing.touched()
        assertTrue(touched.rested(playing.wait!!).shown)
        assertFalse(touched.rested(touched.wait!!).shown)
    }

    @Test fun aTapPutsThemAwayAndBringsThemBack() {
        val gone = playing.tapped()
        assertFalse(gone.shown)
        assertNull(gone.wait)
        assertTrue(gone.tapped().shown)
        assertNotNull(gone.tapped().wait)
    }

    /* Fails if they go from a picture that stands still although it was told to play. */
    @Test fun theyStayWhileItWaitsForItsNextPiece() {
        val waits = playing.moves(false)
        assertTrue(waits.playing && waits.shown)
        assertNull(waits.wait)
        assertTrue(waits.tapped().shown)
        // On it goes: they have their time from then.
        val on = waits.moves(true)
        assertTrue(on.rested(playing.wait!!).shown)
        assertFalse(on.rested(on.wait!!).shown)
        // Those that were gone don't flicker, and come at a tap.
        val gone = playing.tapped().moves(false)
        assertFalse(gone.shown)
        assertFalse(gone.moves(true).shown)
        assertTrue(gone.tapped().shown)
    }

    /* Fails if a video goes on, heard and fetched, under a page that shows something else, or begins anew as the row slides back. */
    @Test fun theVideoStaysOnlyWithItsOwnFile() {
        val page = VideoHere("a", VideoHere.Row("1", video = true))
        assertTrue(page.shows("a", "1"))
        assertFalse("another file", page.shows("b", "1"))
        assertFalse("another version", page.shows("a", "2"))
        assertFalse("no video any more", page.copy(row = VideoHere.Row("1", video = false)).shows("a", "1"))
        // Its row isn't here yet.
        assertTrue(page.copy(row = null).shows("a", "1"))
        assertFalse(page.copy(row = null).shows("b", "1"))
        assertTrue(page.keeps("b", "1", sliding = true))
        assertFalse(page.keeps("b", "1", sliding = false))
        assertTrue(page.keeps("a", "1", sliding = false))
    }

    @Test fun theyStayUnderAFingerAndForAScreenReader() {
        val held = playing.holds(true)
        assertTrue(held.shown)
        assertNull(held.wait)
        assertNotNull(held.holds(false).wait)
        // Let go of, or a speed chosen: the wait starts over.
        assertTrue(held.holds(false).rested(playing.wait!!).shown)
        val read = playing.tapped().copy(stay = true)
        assertTrue(read.shown)
        assertNull(read.wait)
    }

    @Test fun fingersOnThePictureHoldTheWait() {
        val on = playing.pictured(true)
        assertTrue(on.shown)
        assertNull(on.wait)
        val off = on.pictured(false)
        assertTrue(off.rested(playing.wait!!).shown)
        val gone = off.rested(off.wait!!)
        assertFalse(gone.shown)
        // They bring nothing back.
        assertFalse(gone.pictured(true).shown)
        assertFalse(gone.pictured(true).pictured(false).shown)
    }

    private fun near(expected: Rect, was: Rect) = assertArrayEquals(
        floatArrayOf(expected.left, expected.top, expected.right, expected.bottom), floatArrayOf(was.left, was.top, was.right, was.bottom), 0.01f)

    private val screen = Size(400f, 800f)
    private val whole = Rect(0f, 0f, 400f, 800f)
    private val standing = Rect(0f, 100f, 400f, 600f)
    private val wide = VideoPlace(Size(1600f, 900f), standing, screen)
    private val tall = VideoPlace(Size(900f, 1800f), standing, screen)

    @Test fun aWideVideoDoesNotMoveAsTheControlsGo() {
        for (shown in listOf(true, false)) near(Rect(0f, 237.5f, 400f, 462.5f), wide.rect(null, shown))
    }

    @Test fun aTallOneGrowsAndStaysOnTheScreen() {
        near(Rect(75f, 100f, 325f, 600f), tall.rect(null, shown = true))
        near(whole, tall.rect(null, shown = false))
        // Nearer the lower edge it is the other way it is moved.
        near(whole, tall.copy(standing = standing.translate(Offset(0f, 150f))).rect(null, shown = false))
        val less = VideoPlace(Size(800f, 1200f), standing.translate(Offset(0f, 200f)), screen)
        near(Rect(0f, 200f, 400f, 800f), less.rect(null, shown = false))
    }

    @Test fun aPinchKeepsWhatIsUnderTheFingers() {
        val at = Offset(100f, 300f)
        val twice = wide.pinched(null, at, Offset.Zero, 2f, shown = true)
        near(Rect(-100f, 125f, 700f, 575f), twice!!.at)
        // Four times, and the fingers go on by a little.
        near(Rect(-290f, -55f, 1310f, 845f), wide.pinched(twice, at, Offset(10f, -5f), 2f, shown = true)!!.at)
        // No larger than five times, and back at its least there is no zoom left.
        near(Rect(-400f, -137.5f, 1600f, 987.5f), wide.pinched(twice, at, Offset.Zero, 9f, shown = true)!!.at)
        assertNull(wide.pinched(twice, at, Offset.Zero, 0.4f, shown = true))
    }

    @Test fun aZoomedOneIsPannedToItsEdgesAndStaysAsTheControlsGo() {
        val twice = wide.into(Offset(200f, 350f), shown = true).let { wide.pinched(it, Offset.Zero, Offset.Zero, 0.8f, shown = true) }!!
        fun panned(by: Offset, shown: Boolean = true) = wide.pinched(twice, Offset.Zero, by, 1f, shown)!!
        // Not as high as its room: nowhere to go up or down.
        near(Rect(0f, 125f, 800f, 575f), panned(Offset(999f, 999f)).at)
        near(Rect(-400f, 125f, 400f, 575f), panned(Offset(-999f, -999f)).at)
        // Larger than the screen both ways it doesn't move at all as they go.
        val large = tall.pinched(null, Offset(200f, 350f), Offset(-30f, 20f), 5f, shown = true)!!
        for (shown in listOf(true, false)) near(large.at, tall.rect(large, shown))
        // Nor does a wide one, unless it left room at the edges of the screen.
        near(panned(Offset(-50f, 0f)).at, wide.rect(panned(Offset(-50f, 0f)), shown = false))
    }

    @Test fun aSmallZoomIsThereAgainWithTheControls() {
        val zoom = tall.pinched(null, Offset(200f, 350f), Offset.Zero, 1.2f, shown = true)!!
        near(Rect(50f, 50f, 350f, 650f), tall.rect(zoom, shown = true))
        // The least it may be has grown past it meanwhile.
        near(whole, tall.rect(zoom, shown = false))
        near(Rect(50f, 50f, 350f, 650f), tall.rect(zoom, shown = true))
    }

    @Test fun twoTapsBringThePlaceToTheMiddle() {
        near(Rect(-425f, 68.75f, 575f, 631.25f), wide.into(Offset(250f, 350f), shown = true).at)
        // As far as there is picture.
        near(Rect(-300f, 37.5f, 700f, 600f), wide.into(Offset(200f, 462.5f), shown = true).at)
    }

    @Test fun turnedItIsAsMuchLargerAboutTheSamePlace() {
        val at = wide.into(Offset(200f, 350f), shown = true)
        val turned = wide.copy(standing = Rect(0f, 50f, 800f, 350f), screen = Size(800f, 400f))
        val now = turned.settled(at, shown = true)
        near(Rect(-266.67f, -241.67f, 1066.67f, 508.33f), now.at)
        // From there on it is one of this screen's.
        near(now.at, turned.rect(now, shown = true))
    }
}
