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
    private val playing = VideoControls().plays(true)

    @Test fun theyStandBeforeItPlaysAndAfter() {
        val opened = VideoControls().tapped()
        assertTrue(opened.shown)
        assertNull(opened.wait)
        val gone = opened.plays(true).let { it.rested(it.wait!!) }
        assertFalse(gone.shown)
        // Paused, by a call or at its end: back, and they stay.
        val paused = gone.plays(false)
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

    @Test fun theyStayUnderAFingerAndForAScreenReader() {
        val held = playing.holds(true)
        assertTrue(held.shown)
        assertNull(held.wait)
        assertNotNull(held.holds(false).wait)
        val read = playing.tapped().copy(stay = true)
        assertTrue(read.shown)
        assertNull(read.wait)
    }

    private fun near(expected: Rect, was: Rect) = assertArrayEquals(
        floatArrayOf(expected.left, expected.top, expected.right, expected.bottom), floatArrayOf(was.left, was.top, was.right, was.bottom), 0.01f)

    private val screen = Rect(0f, 0f, 400f, 800f)
    private val standing = Rect(0f, 100f, 400f, 600f)

    @Test fun aWideVideoDoesNotMoveAsTheControlsGo() {
        val wide = Size(1600f, 900f)
        near(Rect(0f, 237.5f, 400f, 462.5f), VideoPlace.rect(wide, standing, screen, shown = true))
        near(Rect(0f, 237.5f, 400f, 462.5f), VideoPlace.rect(wide, standing, screen, shown = false))
    }

    @Test fun aTallOneGrowsAndStaysOnTheScreen() {
        val tall = Size(900f, 1800f)
        near(Rect(75f, 100f, 325f, 600f), VideoPlace.rect(tall, standing, screen, shown = true))
        near(screen, VideoPlace.rect(tall, standing, screen, shown = false))
        // Nearer the lower edge it is the other way it is moved.
        near(screen, VideoPlace.rect(tall, standing.translate(Offset(0f, 150f)), screen, shown = false))
    }
}
