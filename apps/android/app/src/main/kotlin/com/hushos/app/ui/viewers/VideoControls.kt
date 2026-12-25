package com.hushos.app.ui.viewers

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import kotlin.math.max
import kotlin.math.min

/*
 * When a video's controls stand. Paused, at its end, with a finger on the scrubber, or while a screen reader runs
 * they stay; while it plays they go `RESTS` after the last touch, or at a tap on the picture, and a tap brings them back.
 */
data class VideoControls(
    val playing: Boolean = false,
    /* A finger is on the scrubber, or something is open over the page. */
    val held: Boolean = false,
    /* A screen reader is in use: they never go. */
    val stay: Boolean = false,
    private val away: Boolean = false,
    private val touches: Int = 0,
) {
    private val mayGo get() = playing && !held && !stay
    val shown get() = !away || !mayGo
    /* Which wait is on, null where they stay: a new one starts over with each touch. */
    val wait: Int? get() = if (mayGo && !away) touches else null

    fun touched() = copy(away = false, touches = touches + 1)
    fun plays(playing: Boolean) = if (playing == this.playing) this else copy(playing = playing).touched()
    fun holds(held: Boolean) = if (held == this.held) this else copy(held = held).touched()
    /* The picture was tapped. */
    fun tapped() = if (mayGo && !away) copy(away = true) else touched()
    /* The wait is over, unless something was touched meanwhile. */
    fun rested(wait: Int) = if (wait == this.wait) copy(away = true) else this

    companion object { const val RESTS = 3_000L }
}

/* Where a video is drawn: between the header and its controls while they stand, and as large as the screen lets it once they are gone. */
object VideoPlace {
    /*
     * It grows from where it stood, moved no further than it takes to stay on the screen: one as wide as the screen already
     * doesn't move at all.
     */
    fun rect(video: Size, standing: Rect, screen: Rect, shown: Boolean): Rect {
        val room = if (shown) standing else screen
        val fit = min(room.width / video.width, room.height / video.height)
        val size = Size(video.width * fit, video.height * fit)
        val at = Rect(standing.center - Offset(size.width / 2, size.height / 2), size)
        if (shown) return at
        return at.translate(max(0f, screen.left - at.left) - max(0f, at.right - screen.right), max(0f, screen.top - at.top) - max(0f, at.bottom - screen.bottom))
    }
}
