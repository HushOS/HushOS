package com.hushos.app.data.photos

import com.hushos.core.PhotoMonth
import com.hushos.core.PhotoZone
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sign

/* How large the photos are: at least `fewest` stand in a row, and more where there is room for them at about `side` dp. */
enum class PhotoSize(val fewest: Int, private val side: Int) {
    TWO(2, 194), THREE(3, 128), FIVE(5, 80), EIGHT(8, 51);

    val larger get() = entries.getOrNull(ordinal - 1)
    val smaller get() = entries.getOrNull(ordinal + 1)

    /* `width` and the tile in pixels, of which `density` are one dp. */
    fun columns(width: Int, density: Float): Int = gap(density).let { max(fewest, ((width + it) / (side * density + it)).roundToInt()) }
    fun tile(width: Int, density: Float): Int = columns(width, density).let { max(1, (width - gap(density) * (it - 1)) / it) }

    companion object {
        const val FILE = "photo-size"

        /* The one chosen on this phone, until the account leaves it. */
        fun kept(files: File): PhotoSize = runCatching { valueOf(File(files, FILE).readText()) }.getOrDefault(THREE)

        fun gap(density: Float): Int = (2 * density).roundToInt()

        /* The one that photos of this size are nearest to: as many times larger as the other is smaller. */
        fun nearest(tile: Float, width: Int, density: Float): PhotoSize = entries.minBy { abs(ln(it.tile(width, density) / tile)) }
    }
}

/*
 * Where every photo of the timeline stands on the page, worked out from the months alone: tiles are squares and headings one
 * height, so nothing has to be drawn to know where 2014 is. In whole pixels, and in lines: a month's heading is one, a row of
 * photos another. The iPhone's twin is PhotoPlaces.swift, the web's apps/web/src/lib/photos/layout.ts.
 */
class PhotoPlaces private constructor(counted: List<PhotoMonth>, val width: Int, val heading: Int, val gap: Int, val columns: Int, val tile: Int) {
    constructor(counted: List<PhotoMonth>, width: Int, heading: Int, density: Float, size: PhotoSize) :
        this(counted, width, heading, PhotoSize.gap(density), size.columns(width, density), size.tile(width, density))

    companion object {
        /*
         * While two fingers hold them at a size between two others: in the rows of the smaller, which reach across the page and
         * beyond it. At a size's own tile they are exactly that size's, so one becomes the other without a jump.
         */
        fun pinched(counted: List<PhotoMonth>, width: Int, heading: Int, density: Float, tile: Float): PhotoPlaces {
            val held = tile.roundToInt().coerceIn(PhotoSize.EIGHT.tile(width, density), PhotoSize.TWO.tile(width, density))
            val size = PhotoSize.entries.first { it.tile(width, density) <= held }
            return PhotoPlaces(counted, width, heading, PhotoSize.gap(density), size.columns(width, density), held)
        }
    }

    /* `first`: its first photo's place in the timeline. `line`: its heading's among the lines. */
    class Month(val year: Int, val month: Int, val first: Int, val count: Int, val top: Int, val bottom: Int, val rows: Int, val line: Int) {
        val name get() = PhotoWords.month(year, month)
    }

    private val step = tile + gap
    /* How far the photos are moved aside: nothing, or less while fingers hold them larger than the page is wide for. */
    var left = 0
        private set
    val months: List<Month>
    val lines: Int
    val height: Int get() = months.lastOrNull()?.bottom ?: 0
    val count: Int get() = months.lastOrNull()?.let { it.first + it.count } ?: 0

    init {
        var top = 0
        var line = 0
        months = counted.map { month ->
            val count = month.count.toInt()
            val rows = (count + columns - 1) / columns
            val bottom = top + heading + rows * step - gap
            Month(month.year, month.month.toInt(), month.first.toInt(), count, top, bottom, rows, line).also { top = bottom + gap; line += rows + 1 }
        }
        lines = line
    }

    /* The last month `before` is true of: they stand in order, so it is halved to. */
    private inline fun last(before: (Month) -> Boolean): Int {
        var low = 0
        var high = months.size - 1
        while (low < high) {
            val middle = (low + high + 1) / 2
            if (before(months[middle])) low = middle else high = middle - 1
        }
        return low
    }

    /* The month at a height: the first above the page, the last below it. There must be one. */
    fun monthAt(y: Int): Int = last { it.top <= y }
    fun monthOf(photo: Int): Int = last { it.first <= photo }
    fun monthOfLine(line: Int): Int = last { it.line <= line }

    /* The photos of a line; none for a month's heading. */
    fun photosOf(line: Int): IntRange {
        val month = months[monthOfLine(line)]
        val row = line - month.line - 1
        if (row < 0) return IntRange.EMPTY
        return month.first + row * columns..month.first + min(month.count, (row + 1) * columns) - 1
    }

    fun lineOf(photo: Int): Int {
        val month = months[monthOf(photo)]
        return month.line + 1 + (photo - month.first) / columns
    }

    fun topOf(line: Int): Int {
        val month = months[monthOfLine(line)]
        val row = line - month.line - 1
        return if (row < 0) month.top else month.top + heading + row * step
    }

    /* With the space below it. */
    fun heightOf(line: Int): Int = if (line == months[monthOfLine(line)].line) heading else step

    /* The line at a height, the nearest where there is none. */
    fun lineAt(y: Int): Int {
        val month = months[monthAt(y)]
        val under = y - month.top - heading
        return if (under < 0) month.line else month.line + 1 + min(month.rows - 1, under / step)
    }

    /* The month beside the date's handle, with `top` of the photos above the page: the first and the last are both reached. */
    fun monthBeside(top: Int, screen: Int): Int {
        val rest = max(1, height - screen)
        return monthAt((top.coerceIn(0, rest).toLong() * height / rest).toInt())
    }

    /*
     * Where the page's top is with the handle beside `month`. Not that month's own place: of those that stand together on the
     * last screen each would leave the page at its end, and nobody would come from one to the next.
     */
    fun topBeside(month: Int, screen: Int): Int =
        if (month == 0) 0 else ((months[month].top + heading / 2).toLong() * max(1, height - screen) / height).toInt()

    /*
     * The month TalkBack's step leads to, `by` years on (later ones, above 0) of those that have photos: the same month, or
     * the one that comes after it on the page, else that year's last. Null where there is no such year.
     */
    fun monthYearsOn(by: Int, from: Int): Int? {
        val years = years
        val to = years.getOrNull(years.indexOf(months[from].year) + by)?.takeIf { by != 0 } ?: return null
        return months.indexOfFirst { it.year == to && it.month <= months[from].month }.takeIf { it >= 0 } ?: months.indexOfLast { it.year == to }
    }

    /* The years that have photos, the oldest first. */
    val years: List<Int> by lazy { months.map { it.year }.distinct().reversed() }

    /*
     * How many of its years TalkBack moved the handle by, from `at` to `to`. It moves a slider of two by a twentieth, which is a
     * year there too.
     */
    fun yearsMoved(at: Int, to: Float): Int = (to.roundToInt() - at).let { if (it != 0) it else sign(to - at).toInt() }

    /*
     * What the page is held by when others come in, the best first, and how far each is below `top`: the photo that was
     * opened, else those on the screen. Nothing at the very top where none was: the page stays there, where the new ones appear.
     */
    fun looked(top: Int, screen: Int, opened: Int?): List<Pair<Int, Int>> {
        if (lines == 0) return emptyList()
        val seen = (lineAt(top)..lineAt(top + screen)).flatMap(::photosOf)
        val first = opened?.takeIf { it in seen }
        if (top <= 0 && first == null) return emptyList()
        return (listOfNotNull(first) + seen.filter { it != first }.take(40)).map { it to topOf(lineOf(it)) - top }
    }

    /* Of a row, what a tile takes: the last of one that ends with the page, whatever doesn't divide as well. */
    fun widthOf(column: Int): Int = if (column == columns - 1) max(tile, width - column * step) else tile
    fun leftOf(column: Int): Int = left + column * step

    /* A photo and where in it, in parts of its side: what fingers hold. */
    class Grip(val photo: Int, internal val x: Float, internal val y: Float)

    /* The photo at a point, or the nearest to it. There must be one. */
    fun gripAt(x: Float, y: Float): Grip {
        val month = months[monthAt(floor(y).toInt())]
        val row = floor((y - month.top - heading) / step).toInt().coerceIn(0, month.rows - 1)
        val column = floor((x - left) / step).toInt().coerceIn(0, columns - 1)
        val at = min(month.count - 1, row * columns + column)
        val top = month.top + heading + at / columns * step
        return Grip(month.first + at, ((x - leftOf(at % columns)) / tile).coerceIn(0f, 1f), ((y - top) / tile).coerceIn(0f, 1f))
    }

    /*
     * Puts what is held under a point of the screen: how high the page's top is then. Sideways only as far as the rows reach
     * over the page's edges, so there is never a gap beside them.
     */
    fun hold(grip: Grip, x: Float, y: Float): Int {
        val month = months[monthOf(grip.photo)]
        val over = columns * step - gap - width
        left = (x - (grip.photo - month.first) % columns * step - grip.x * tile).roundToInt().coerceIn(-max(0, over), 0)
        return (topOf(lineOf(grip.photo)) + grip.y * tile - y).roundToInt()
    }

    /* The date's handle: there from two screens of photos until they are down to one and a half, so that it doesn't come and go with one photo. */
    fun hasHandle(screen: Int, had: Boolean): Boolean = screen > 0 && height >= (if (had) 1.5f else 2f) * screen
}

/* What HushOS says of a photo in the timeline, as the web does. */
object PhotoWords {
    private val months = listOf("January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December")

    fun month(year: Int, month: Int): String = "${months[month.coerceIn(1, 12) - 1]} $year"

    /* What a screen reader hears: what it is, and the day it was taken. `clock`: in milliseconds, as if that were UTC. */
    fun name(video: Boolean, clock: Long): String {
        val day = Instant.ofEpochMilli(clock).atOffset(ZoneOffset.UTC)
        return "${if (video) "Video" else "Photo"}, ${day.dayOfMonth} ${month(day.year, day.monthValue)}"
    }

    /* 0:12, 1:02:03; null where nobody knows it. */
    fun length(ms: UInt?): String? {
        if (ms == null || ms == 0u) return null
        val seconds = max(1L, (ms.toLong() + 500) / 1000)
        val (hours, minutes, rest) = Triple(seconds / 3600, seconds / 60 % 60, seconds % 60)
        fun two(number: Long) = number.toString().padStart(2, '0')
        return if (hours > 0) "$hours:${two(minutes)}:${two(rest)}" else "$minutes:${two(rest)}"
    }
}

/* This phone's clock against UTC, by the moments it was changed: what the timeline places a photo by that only knows its moment. */
object PhotoZones {
    fun of(zone: ZoneId, until: Instant = Instant.now().plusSeconds(2 * 365 * 86_400L)): List<PhotoZone> {
        // Before the first camera nobody changed a clock for a photo.
        var at = Instant.ofEpochSecond(-5_364_662_400)
        fun minutes(moment: Instant) = (zone.rules.getOffset(moment).totalSeconds / 60.0).roundToInt()
        val parts = arrayListOf(PhotoZone(null, minutes(at)))
        while (true) {
            val next = zone.rules.nextTransition(at)?.instant ?: break
            if (next >= until) break
            if (minutes(next) != parts.last().offsetMinutes) parts.add(PhotoZone(next.toEpochMilli(), minutes(next)))
            at = next
        }
        return parts
    }
}
