package com.hushos.app.ui.viewers

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import kotlin.math.min

/*
 * When a video's controls stand. Paused, at its end, with a finger on the scrubber, or while a screen reader runs
 * they stay; while it plays they go `RESTS` after the last touch, or at a tap on the picture, and a tap brings them back.
 * One that waits for its next piece, or that a call interrupts, takes none of them away.
 */
data class VideoControls(
    /* What the person asked for. */
    val playing: Boolean = false,
    /* The picture goes on. */
    val moves: Boolean = false,
    /* A finger is on the scrubber, or something is open over the page. */
    val held: Boolean = false,
    /* A screen reader is in use: they never go. */
    val stay: Boolean = false,
    /* Fingers zoom or pan the picture. */
    private val fingers: Boolean = false,
    private val away: Boolean = false,
    private val touches: Int = 0,
) {
    private val mayGo get() = playing && !held && !stay
    val shown get() = !away || !mayGo
    /* Which wait is on, null where they stay: a new one starts over with each touch. */
    val wait: Int? get() = if (mayGo && moves && !away && !fingers) touches else null

    fun touched() = copy(away = false, touches = touches + 1)
    fun plays(playing: Boolean) = if (playing == this.playing) this else copy(playing = playing).touched()
    /* Those that are gone stay gone through a short wait; the others have their time from when it goes on. */
    fun moves(moves: Boolean) = if (moves == this.moves) this else copy(moves = moves, touches = touches + 1)
    fun holds(held: Boolean) = if (held == this.held) this else copy(held = held).touched()
    /* Fingers came to zoom or pan the picture, or left it: they count as a touch, but bring nothing back. */
    fun pictured(fingers: Boolean) = if (fingers && this.fingers) this else copy(fingers = fingers, touches = touches + 1)
    /* The picture was tapped. */
    fun tapped() = if (mayGo && moves && !away) copy(away = true) else touched()
    /* The wait is over, unless something was touched meanwhile. */
    fun rested(wait: Int) = if (wait == this.wait) copy(away = true) else this

    companion object { const val RESTS = 3_000L }
}

/* The page the viewer rests on, with what its row says now (null: there is none yet). */
data class VideoHere(val key: String, val row: Row?) {
    data class Row(val version: String?, val video: Boolean)

    /* Whether the video there, `key` at `version`, is this page's. */
    fun shows(key: String, version: String?) = key == this.key && (row == null || row.video && row.version == version)

    /* Whether it stays, silent or not: while the row slides past other files it does. */
    fun keeps(key: String, version: String?, sliding: Boolean) = sliding || shows(key, version)
}

/* A video zoomed in: where its picture is, on a screen of which size, and how many times larger than its least that is. */
data class VideoZoom(val at: Rect, val on: Size, val times: Float)

/*
 * Where a video is drawn: between the header and its controls while they stand (`standing`), and as large as the screen lets
 * it once they are gone. Zoomed in it is panned to its own edges.
 */
data class VideoPlace(val video: Size, val standing: Rect, val screen: Size) {
    private fun within(shown: Boolean) = if (shown) standing else Rect(Offset.Zero, screen)

    /*
     * Where a picture of `size` stands for one that is `at`. Smaller than its room it stays where it stood, moved no further
     * than it takes to be on the screen: one as wide as the screen already doesn't move at all. Larger, it leaves no room
     * without a picture.
     */
    private fun kept(at: Offset, size: Size, shown: Boolean): Rect {
        val room = within(shown)
        fun side(at: Float, long: Float, middle: Float, from: Float, to: Float) =
            if (long < to - from) (middle - long / 2).coerceIn(from, to - long) else at.coerceIn(minOf(to - long, from), from)
        return Rect(Offset(side(at.x, size.width, standing.center.x, room.left, room.right), side(at.y, size.height, standing.center.y, room.top, room.bottom)), size)
    }

    /* Not zoomed in. */
    fun least(shown: Boolean): Rect {
        val room = within(shown)
        return kept(Offset.Zero, video * min(room.width / video.width, room.height / video.height), shown)
    }

    fun rect(zoom: VideoZoom?, shown: Boolean): Rect {
        val least = least(shown)
        if (zoom == null) return least
        // Turned, it is as many times larger as it was, about the same place.
        val turned = zoom.on != screen
        val size = least.size * if (turned) zoom.times else (zoom.at.width / least.width).coerceIn(1f, MOST)
        val by = size.width / zoom.at.width
        val middle = if (turned) Offset(zoom.on.width / 2, zoom.on.height / 2) else zoom.at.center
        val to = if (turned) Offset(screen.width / 2, screen.height / 2) else middle
        return kept(to - (middle - zoom.at.topLeft) * by, size, shown)
    }

    /* Two fingers `at` moved by `pan` and `zoom` times further apart: what was under them stays there. Null: at its least again. */
    fun pinched(from: VideoZoom?, at: Offset, pan: Offset, zoom: Float, shown: Boolean): VideoZoom? {
        val (least, was) = least(shown) to rect(from, shown)
        val times = (was.width / least.width * zoom).coerceIn(1f, MOST)
        if (times <= 1f) return null
        val size = least.size * times
        return VideoZoom(kept(at - (at - was.topLeft) * (size.width / was.width) + pan, size, shown), screen, times)
    }

    /* Two taps `at`: in to there, in the middle of where it is shown. */
    fun into(at: Offset, shown: Boolean): VideoZoom = pinched(null, at, within(shown).center - at, TAPPED, shown)!!

    /* The settled form of one from before the phone was turned. */
    fun settled(zoom: VideoZoom, shown: Boolean): VideoZoom = if (zoom.on == screen) zoom else VideoZoom(rect(zoom, shown), screen, zoom.times)

    /* The part of the screen it may be drawn on. */
    fun edges(shown: Boolean) = within(shown)

    companion object {
        const val MOST = 5f
        const val TAPPED = 2.5f
    }
}
