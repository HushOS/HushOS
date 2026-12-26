package com.hushos.app.data.photos

import com.hushos.core.PhotoMonth
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

/* Where photos stand (PhotoPlaces): a mistake draws a gap, two photos on one place, or goes to another year than the handle said. */
class PhotoPlacesTest {
    /* `counts`: photos a month, newest first, from December 2026 back. */
    private fun months(vararg counts: Int): List<PhotoMonth> {
        var first = 0
        return counts.mapIndexed { at, count -> PhotoMonth(2026 - at / 12, (12 - at % 12).toUByte(), first.toUInt(), count.toUInt()).also { first += count } }
    }
    private val density = 2.625f
    private fun places(vararg counts: Int, width: Int = 1080, heading: Int = 130, size: PhotoSize = PhotoSize.THREE) =
        PhotoPlaces(months(*counts), width, heading, density, size)

    @Test fun aPhoneHasTwoThreeFiveOrEightInARowAndAWiderScreenMoreOfTheSameSize() {
        for (dp in 320..440) assertEquals("at $dp dp", listOf(2, 3, 5, 8), PhotoSize.entries.map { it.columns((dp * density).toInt(), density) })
        val (phone, wide) = 1080 to 2700
        for (size in PhotoSize.entries) {
            assertTrue(size.columns(wide, density) > size.fewest)
            assertEquals("$size", 1f, size.tile(wide, density).toFloat() / size.tile(phone, density), 0.1f)
            // To the page's edge at every size.
            val all = places(100, width = wide, size = size)
            assertEquals(wide, all.leftOf(all.columns - 1) + all.widthOf(all.columns - 1))
        }
        assertEquals(listOf(null, PhotoSize.TWO, PhotoSize.THREE, PhotoSize.FIVE), PhotoSize.entries.map { it.larger })
        assertEquals(listOf(PhotoSize.THREE, PhotoSize.FIVE, PhotoSize.EIGHT, null), PhotoSize.entries.map { it.smaller })
    }

    /* A mistake here is a photo that slips from under the fingers, or a page that ends beside its rows. */
    @Test fun whatTheFingersHoldStaysUnderThemAtAnySize() {
        val counts = intArrayOf(1, 9, 40, 700, 2)
        val begun = places(*counts)
        // The first photo, the last, both sides of a month's edge, and one in the middle of many.
        for (photo in listOf(0, 1, 9, 10, 300, 751)) {
            val column = (photo - begun.months[begun.monthOf(photo)].first) % begun.columns
            val x = begun.leftOf(column) + 0.3f * begun.tile
            val grip = begun.gripAt(x, begun.topOf(begun.lineOf(photo)) + 0.8f * begun.tile)
            assertEquals(photo, grip.photo)
            for (tile in 60..700 step 19) {
                val now = PhotoPlaces.pinched(months(*counts), 1080, 130, density, tile.toFloat())
                val page = now.hold(grip, x, 900f)
                val said = "$photo at $tile"
                assertEquals(said, 900f, now.topOf(now.lineOf(photo)) + 0.8f * now.tile - page, 1f)
                // As far sideways as there are photos to show beside it.
                val end = now.leftOf(now.columns - 1) + now.widthOf(now.columns - 1)
                assertTrue(said, now.left <= 0 && end >= 1080)
                // Of whole tiles, not of a last one drawn wide: a pixel each at most is missing.
                assertTrue(said, now.columns * (now.tile + 6) >= 1080)
                val aside = now.leftOf((photo - now.months[now.monthOf(photo)].first) % now.columns) + 0.3f * now.tile - x
                assertTrue(said, if (aside > 1) end <= 1080 + now.columns else aside >= -1 || now.left == 0)
            }
        }
    }

    @Test fun heldAtASizesOwnTileTheyStandAsThatSizeDoes() {
        for (size in PhotoSize.entries) {
            val own = places(3, 41, 7, size = size)
            val held = PhotoPlaces.pinched(months(3, 41, 7), 1080, 130, density, own.tile.toFloat())
            assertEquals(listOf(own.columns, own.tile, own.lines, own.height, own.left), listOf(held.columns, held.tile, held.lines, held.height, held.left))
            assertEquals(size, PhotoSize.nearest(own.tile * 1.1f, 1080, density))
            assertEquals(size, PhotoSize.nearest(own.tile / 1.1f, 1080, density))
        }
        // No larger than the largest, however far the fingers go, and no smaller than the smallest.
        for ((tile, size) in listOf(9_000f to PhotoSize.TWO, 1f to PhotoSize.EIGHT)) assertEquals(size.tile(1080, density), PhotoPlaces.pinched(months(9), 1080, 130, density, tile).tile)
        // Between two it is as far from the one as from the other, by how many times.
        val between = kotlin.math.sqrt(PhotoSize.THREE.tile(1080, density).toFloat() * PhotoSize.FIVE.tile(1080, density))
        assertEquals(PhotoSize.THREE, PhotoSize.nearest(between + 2, 1080, density))
        assertEquals(PhotoSize.FIVE, PhotoSize.nearest(between - 2, 1080, density))
    }

    @Test fun aFingerOnAHeadingOrBesideALastRowHoldsTheNearestPhoto() {
        val all = places(1, 4, 5)
        assertEquals(2, all.gripAt(540f, all.months[1].top + 4f).photo)
        assertEquals(4, all.gripAt(1070f, all.topOf(all.lineOf(4)) + 60f).photo)
        assertEquals(9, all.gripAt(1070f, all.height + 900f).photo)
        assertEquals(0, all.gripAt(0f, -90f).photo)
        // Beside a row, not the last of the row above.
        assertEquals(8, all.gripAt(-4f, all.topOf(all.lineOf(8)) + 60f).photo)
    }

    @Test fun threeColumnsOnAPhoneAndMoreWhereThereIsRoom() {
        assertEquals(3, places(1, width = 840).columns)
        assertEquals(3, places(1, width = 1080).columns)
        assertEquals(7, places(1, width = 2400).columns)
        // The tiles and what is between them fill the width, but for what doesn't divide.
        val wide = places(1, width = 2400)
        val filled = wide.columns * (wide.tile + wide.gap) - wide.gap
        assertTrue(filled <= 2400 && 2400 - filled < wide.columns)
    }

    @Test fun everyPhotoStandsOnALineOfItsOwnMonthAndEveryLineAtItsHeight() {
        val all = places(1, 3, 4, 7, 2)
        var y = 0
        val seen = ArrayList<Int>()
        for (line in 0 until all.lines) {
            assertEquals("line $line", y, all.topOf(line))
            for (at in listOf(y, y + all.heightOf(line) - 1)) if (at < all.height) assertEquals("at $at", line, all.lineAt(at))
            y += all.heightOf(line)
            val photos = all.photosOf(line)
            for (photo in photos) {
                assertEquals(line, all.lineOf(photo))
                val month = all.months[all.monthOfLine(line)]
                assertTrue(photo in month.first until month.first + month.count)
            }
            seen += photos
        }
        assertEquals((0 until 17).toList(), seen)
        assertEquals(17, all.count)
        // The last line's gap is below everything.
        assertEquals(y - all.gap, all.height)
    }

    @Test fun aHeightIsInTheMonthItsHeadingBegins() {
        val all = places(1, 3, 4)
        assertEquals(0, all.monthAt(-50))
        assertEquals(0, all.monthAt(all.months[1].top - 1))
        assertEquals(1, all.monthAt(all.months[1].top))
        assertEquals(2, all.monthAt(all.height + 1000))
        assertEquals(all.lines - 1, all.lineAt(all.height + 1000))
        assertEquals(0, all.lineAt(-50))
    }

    @Test fun theHandleStaysUntilThereIsLittleLeft() {
        val all = places(60)
        assertFalse(all.hasHandle((all.height / 1.8).toInt(), had = false))
        assertTrue(all.hasHandle((all.height / 1.8).toInt(), had = true))
        assertTrue(all.hasHandle(all.height / 2, had = false))
        assertFalse(all.hasHandle((all.height / 1.4).toInt(), had = true))
        assertFalse(all.hasHandle(0, had = true))
    }

    /*
     * TalkBack's step of a year. Fails if the page, asked for a month, stands where the handle says another: several years on the
     * last screen each left it at its end, so nobody got past them.
     */
    @Test fun theHandleComesToEachMonthItIsSentTo() {
        for (all in listOf(places(3, 1, 2, 1, 1, 4), places(400, 1, 1, 1, 1), places(1, 1, 900, 1, 1), places(60, 60, 60)))
            for (part in listOf(1.5, 1.8, 2.0, 3.0, 9.0)) {
                val screen = (all.height / part).toInt()
                for (month in all.months.indices) {
                    val top = all.topBeside(month, screen)
                    assertTrue(top in 0..all.height - screen)
                    assertEquals("$part screens", month, all.monthBeside(top, screen))
                }
            }
    }

    /* Fails if TalkBack skips a year that has photos, stops at one that has none, or can't leave the first of two. */
    @Test fun aStepGoesToTheNextYearThereIs() {
        val all = PhotoPlaces(listOf(2026 to 12, 2026 to 3, 2024 to 6, 2024 to 1, 2019 to 8).mapIndexed { at, (year, month) ->
            PhotoMonth(year, month.toUByte(), at.toUInt(), 1u)
        }, 1080, 130, density, PhotoSize.THREE)
        assertEquals(listOf(2, 3, 4, 4, null), all.months.indices.map { all.monthYearsOn(-1, it) })
        assertEquals(listOf(null, null, 1, 1, 2), all.months.indices.map { all.monthYearsOn(1, it) })
        assertEquals(listOf(2019, 2024, 2026), all.years)
        assertEquals(1, all.monthYearsOn(2, 4))
        assertNull(all.monthYearsOn(0, 1))

        // From one end of two years to the other, a twentieth at a time.
        assertEquals(1, all.yearsMoved(0, 0.05f))
        assertEquals(-1, all.yearsMoved(1, 0.95f))
        assertEquals(-2, all.yearsMoved(3, 1f))
        assertEquals(0, all.yearsMoved(1, 1f))
    }

    /* Photos come in above. Fails if the one that was opened moves away at the very top, or the page leaves its top without one. */
    @Test fun thePageIsHeldByThePhotoThatWasOpened() {
        val all = places(2, 30)
        assertEquals(emptyList<Pair<Int, Int>>(), all.looked(0, 1500, null))
        assertEquals(listOf(1 to 130, 0 to 130, 2 to 130 + all.tile + 5 + 130), all.looked(0, 1500, 1).take(3))
        assertEquals(0 to 130 - 200, all.looked(200, 1500, null).first())
        // One that isn't on the screen any more holds nothing.
        assertEquals(0 to 130 - 200, all.looked(200, 1500, 31).first())
        assertEquals(emptyList<Pair<Int, Int>>(), all.looked(0, 1500, 31))
        assertEquals(emptyList<Pair<Int, Int>>(), places().looked(0, 1500, null))
    }

    @Test fun wordsAreTheWebs() {
        assertEquals("Photo, 24 December 2026", PhotoWords.name(false, 1_798_070_400_000))
        assertEquals("Video, 31 December 1969", PhotoWords.name(true, -1))
        assertNull(PhotoWords.length(null))
        assertNull(PhotoWords.length(0u))
        assertEquals("0:01", PhotoWords.length(400u))
        assertEquals("0:12", PhotoWords.length(12_400u))
        assertEquals("1:00", PhotoWords.length(59_600u))
        assertEquals("1:02:03", PhotoWords.length(3_723_000u))
        assertEquals("1193:02:47", PhotoWords.length(UInt.MAX_VALUE))
    }

    @Test fun aPhotoStandsAtWhatThisPhonesClockSaidThen() {
        for (name in listOf("Europe/London", "Asia/Kolkata", "Asia/Pyongyang", "Europe/Istanbul", "Australia/Lord_Howe", "UTC")) {
            val zone = ZoneId.of(name)
            val parts = PhotoZones.of(zone)
            assertNull(parts.first().from)
            assertEquals(parts.drop(1).map { it.from!! }.sorted(), parts.drop(1).map { it.from!! })
            // Every week since 1843: each change of the clock is somewhere in it. A town's own time had seconds, which nobody's camera did.
            for (moment in -4_000_000_000L until 1_790_000_000L step 43_200L * 7 + 1800) {
                val part = parts.last { (it.from ?: Long.MIN_VALUE) <= moment * 1000 }
                assertTrue("$name at $moment", kotlin.math.abs(zone.rules.getOffset(Instant.ofEpochSecond(moment)).totalSeconds - part.offsetMinutes * 60) <= 30)
            }
        }
    }
}

/* Which picture is asked for (PhotoAsks): a mistake is a grey square for ever, or a server asked without end. */
class PhotoAsksTest {
    private val asks = PhotoAsks<Int>(3)
    private fun begin(now: Long = 0, held: (Int) -> Boolean = { false }) = asks.begin(now, held)

    @Test fun whatIsOnTheScreenComesFirstAndOnlySoManyAtOnce() {
        asks.want(listOf(1, 2, 3, 4, 5))
        assertEquals(listOf(1, 3, 4), begin { it == 2 })
        assertEquals(emptyList<Int>(), begin())
        // Scrolled on: what waited is forgotten, and what is on its way holds its place until it ends.
        asks.want(listOf(4, 9, 8, 7))
        assertEquals(emptyList<Int>(), begin())
        asks.came(1)
        asks.came(3)
        assertEquals(listOf(9, 8), begin())
    }

    @Test fun oneThatFailedIsAskedForAgainLaterEachTime() {
        asks.want(listOf(1))
        var now = 0L
        for (wait in listOf(10, 20, 40, 80, 120, 120)) {
            assertEquals(listOf(1), begin(now))
            asks.failed(1, now)
            assertEquals(now + wait * 1000L, asks.due)
            assertEquals(emptyList<Int>(), begin(now + wait * 1000L - 1))
            now += wait * 1000L
        }
        // The network is back: at once.
        asks.again()
        assertEquals(listOf(1), begin(now))
    }

    /* Fails if a page flying by asks the server for everything on it, or if what wasn't here is never asked for. */
    @Test fun whatIsntHereIsFetchedOnceThePageRests() {
        asks.fetching = false
        asks.want(listOf(1, 2, 3, 4))
        assertEquals(listOf(1, 2, 3), begin())
        asks.isAway(1)
        asks.came(2)
        assertEquals(listOf(4), begin { it == 2 })
        // Still flying by: not looked for again, and no time is set for it.
        asks.want(listOf(1, 4, 5))
        assertEquals(listOf(5), begin())
        assertNull(asks.due)
        // It rests while one is still being looked for: that one is due at once, not lost.
        asks.fetching = true
        asks.isAway(5)
        asks.came(3)
        assertEquals(listOf(1, 5), begin())
    }

    @Test fun aRowThatIsStillOpeningIsNoFailure() {
        asks.want(listOf(1))
        var now = 0L
        repeat(20) {
            assertEquals(listOf(1), begin(now))
            asks.notYet(1, now)
            now += 1000
        }
        assertEquals(listOf(1), begin(now))
        asks.failed(1, now)
        assertEquals(now + 10_000, asks.due)
    }

    @Test fun oneScrolledAwayIsNotWaitedForAndBeginsAnew() {
        asks.want(listOf(1))
        begin()
        asks.failed(1, 0)
        asks.want(listOf(2))
        assertNull(asks.due)
        asks.want(listOf(1))
        assertEquals(listOf(1), begin())
        // One that fails once nobody wants it is due nowhere.
        asks.want(listOf(2))
        asks.failed(1, 0)
        assertNull(asks.due)
    }

    /* Fails if the page looks again and again for a place while all are taken: the next that ends begins what waits. */
    @Test fun nothingIsDueWhileNoMoreMayBegin() {
        val asks = PhotoAsks<Int>(2)
        asks.want(listOf(1, 2, 3))
        asks.begin(0) { false }
        asks.failed(1, 0)
        assertEquals(listOf(3), asks.begin(0) { false })
        assertNull(asks.due)
        asks.came(2)
        assertEquals(10_000L, asks.due)
    }

    /* Fails if the page looks again at once, over and over, for one that isn't on this phone or is there already. */
    @Test fun whatIsAwayOrThereIsDueNoMore() {
        asks.want(listOf(1, 2))
        begin()
        asks.notYet(1, 0)
        asks.failed(2, 0)
        asks.fetching = false
        assertEquals(listOf(1), begin(500) { it == 2 })
        asks.isAway(1)
        assertEquals(emptyList<Int>(), begin(600) { it == 2 })
        assertNull(asks.due)
        // It rests: what is away is asked for at once.
        asks.fetching = true
        assertEquals(listOf(1), begin(600) { it == 2 })
    }

    @Test fun anotherSessionsAnswerCountsForNothing() {
        asks.want(listOf(1))
        begin()
        asks.forget()
        asks.want(listOf(1))
        asks.failed(1, 0)
        assertEquals(listOf(1), begin())
    }
}
