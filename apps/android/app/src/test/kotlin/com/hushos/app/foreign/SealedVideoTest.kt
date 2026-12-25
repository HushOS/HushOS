package com.hushos.app.foreign

import com.hushos.app.data.drive.KeptReadable
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.PhoneFull
import com.hushos.app.data.transfers.CallControl
import com.hushos.app.data.transfers.SealedVideo
import com.hushos.app.data.transfers.VideoDamaged
import com.hushos.app.data.transfers.VideoUnread
import com.hushos.app.data.vault.OpenedVersion
import com.hushos.core.ByteRange
import com.hushos.core.Content
import com.hushos.core.FetchException
import com.hushos.core.ObjectSource
import com.hushos.core.chunkEncrypt
import com.hushos.core.chunkLength
import com.hushos.core.contentLayout
import com.hushos.core.randomBytes
import com.hushos.core.thumbnailEncrypt
import java.io.ByteArrayOutputStream
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/*
 * A video read in any order from the store. Fails if a part is fetched twice, the player waits behind what is only fetched ahead,
 * a changed byte reaches the picture, the store learns where the file ends, or anything of it is left on the phone.
 */
class SealedVideoTest {
    @get:Rule val folder = TemporaryFolder()
    @get:Rule val timeout = DumpOnTimeout(60)

    private val part = 8 * 1024 * 1024
    private val sealedPart = part + 16
    /* Four parts of the file, more than the core keeps opened, and with its small picture one of padding behind them. */
    private val plain = ByteArray(4 * part - 10) { ((it.toLong() * 2_654_435_761L) ushr 13).toByte() }
    private val content = Content("11111111-1111-4111-8111-111111111111", "66666666-6666-4666-8666-666666666666", 3u, randomBytes(32u), randomBytes(16u), plain.size.toULong(), 60_000u)
    private val stored = ByteArrayOutputStream().also { out ->
        for (index in 0uL until contentLayout(content.suite, content.plaintextSize, content.thumbnailBytes).chunkCount) {
            val start = minOf(index.toLong() * part, plain.size.toLong()).toInt()
            out.write(chunkEncrypt(content, index, plain.copyOfRange(start, start + chunkLength(plain.size.toULong(), index).toInt())))
        }
        out.write(thumbnailEncrypt(content, ByteArray(60_000)))
    }.toByteArray()

    /* The store: which parts were asked of it, and those that only come once let go of. */
    private inner class Store : ObjectSource {
        val fetched: MutableList<Int> = Collections.synchronizedList(ArrayList())
        val owed = ArrayList<ByteRange>()
        val holds = HashMap<Int, CountDownLatch>()
        @Volatile var fails = false
        override fun fetch(range: ByteRange, drain: Boolean): ByteArray {
            val at = (range.start.toLong() / sealedPart).toInt()
            fetched += at
            holds[at]?.await(30, TimeUnit.SECONDS)
            if (fails) throw FetchException.Failed("Offline.")
            return stored.copyOfRange(range.start.toInt(), range.end.toInt() + 1)
        }
        override fun drainLater(ranges: List<ByteRange>) { owed += ranges }
    }

    private val store = Store()
    private val open = ArrayList<SealedVideo>()
    private fun video(room: Long = Long.MAX_VALUE) = SealedVideo.of(OpenedVersion(content, "v"), folder.root, { room }) { store }.also(open::add)

    @After fun close() {
        store.holds.values.forEach { it.countDown() }
        open.forEach { it.close() }
    }

    private fun eventually(condition: () -> Boolean) {
        repeat(1000) { if (condition()) return; Thread.sleep(10) }
        fail("the condition never held")
    }

    @Test fun eachPartIsFetchedOnceHoweverItIsScrubbed() {
        val video = video()
        assertEquals(plain.size.toLong(), video.size)
        for (at in listOf(plain.size - 100, 0, part + 7, 2 * part - 50, 3, part * 2 + 9, part - 20, 0, plain.size - 40, part + 7, 2 * part, 5)) {
            val length = minOf(100, plain.size - at)
            assertArrayEquals("at $at", plain.copyOfRange(at, at + length), video.readAt(at.toLong(), 100))
        }
        assertEquals(listOf(0, 1, 2, 3), store.fetched.sorted())
        assertEquals("nothing of it has a name on the phone", emptyList<String>(), folder.root.walk().filter { it != folder.root }.map { it.name }.toList())
    }

    @Test fun theRestComesWhileThePageIsOnTheScreenAndOnlyThen() {
        val video = video()
        video.readAt(0, 10)
        Thread.sleep(100)
        assertEquals("not asked for", listOf(0), store.fetched.toList())
        store.holds[1] = CountDownLatch(1)
        video.ahead(true)
        eventually { store.fetched.size == 2 }
        video.ahead(false)
        store.holds.getValue(1).countDown()
        video.readAt(part.toLong(), 10)
        Thread.sleep(100)
        assertEquals(listOf(0, 1), store.fetched.toList())
        video.ahead(true)
        eventually { store.fetched.size == 5 }
        assertEquals("on from there, the padding too, each once", listOf(0, 1, 2, 3, 4), store.fetched.toList())
    }

    @Test fun whatThePlayerAsksForDoesNotWaitForWhatIsFetchedAhead() {
        val video = video()
        store.holds[0] = CountDownLatch(1)
        video.ahead(true)
        eventually { store.fetched.toList() == listOf(0) }
        var came: ByteArray? = null
        val reads = thread { came = video.readAt(2L * part, 10) }
        reads.join(5_000)
        assertArrayEquals("behind the first, which still hasn't come", plain.copyOfRange(2 * part, 2 * part + 10), came)
    }

    @Test fun aPlayerThatGoesElsewhereIsNotHeldUp() {
        val video = video()
        store.holds[0] = CountDownLatch(1)
        var said: Throwable? = null
        val reads = thread { said = runCatching { video.readAt(0, 10) }.exceptionOrNull() }
        eventually { store.fetched.size == 1 }
        reads.interrupt()
        reads.join(5_000)
        assertTrue("it still waits", !reads.isAlive && said is VideoUnread)
        // It came all the same, and is there when the player is back.
        store.holds.getValue(0).countDown()
        assertArrayEquals(plain.copyOfRange(0, 10), video.readAt(0, 10))
        assertEquals(listOf(0), store.fetched.toList())
    }

    @Test fun aChangedByteInALaterPartEndsIt() {
        stored[sealedPart + 4321] = (stored[sealedPart + 4321] + 1).toByte()
        val video = video()
        assertArrayEquals(plain.copyOfRange(part - 100, part), video.readAt(part - 100L, 100))
        // Also for a read that begins in the part before.
        for (at in listOf(part.toLong(), part + 9_000L, part - 5L)) assertThrows(VideoDamaged::class.java) { video.readAt(at, 10) }
    }

    @Test fun onePartThatDidNotComeIsAskedForAgain() {
        val video = video()
        store.fails = true
        assertEquals("Offline.", assertThrows(VideoUnread::class.java) { video.readAt(0, 10) }.message)
        store.fails = false
        assertArrayEquals(plain.copyOfRange(0, 10), video.readAt(0, 10))
    }

    @Test fun theStoreDoesNotLearnWhereTheFileEnds() {
        // An index at the end of it: that part alone is asked for, then the viewer is closed.
        val video = video()
        video.readAt(plain.size - 10L, 10)
        video.close()
        assertEquals(listOf(ByteRange((4L * sealedPart).toULong(), (stored.size - 1).toULong())), store.owed)

        val begun = video()
        begun.readAt(0, 10)
        store.owed.clear()
        begun.close()
        assertEquals(emptyList<ByteRange>(), store.owed)

        // Left open, that comes before anything of the file.
        val stays = video()
        stays.readAt(plain.size - 10L, 10)
        stays.readAt(0, 10)
        store.fetched.clear()
        stays.ahead(true)
        eventually { store.fetched.size == 3 }
        assertEquals(listOf(4, 1, 2), store.fetched.toList())
    }

    /* Fails if a session that ended is found out only once the player runs out of what it has. */
    @Test fun aSessionThatEndsWhileTheRestComesIsSaidAtOnce() {
        val said = AtomicInteger()
        lateinit var current: CallControl
        val ends = object : ObjectSource by store {
            override fun fetch(range: ByteRange, drain: Boolean): ByteArray {
                if (range.start > 0uL) { current.refuse(NotAuthenticated()); throw FetchException.Failed("Sign in again.") }
                return store.fetch(range, drain)
            }
        }
        val video = SealedVideo.of(OpenedVersion(content, "v"), folder.root, { Long.MAX_VALUE }, { said.incrementAndGet() }) { current = it; ends }.also(open::add)
        assertArrayEquals(plain.copyOfRange(0, 10), video.readAt(0, 10))
        assertEquals("nothing of it was refused", 0, said.get())
        video.ahead(true)
        eventually { said.get() == 1 }
        // What is here still plays.
        assertArrayEquals(plain.copyOfRange(part - 10, part), video.readAt(part - 10L, 10))
    }

    @Test fun itLeavesThePhoneTheRoomAKeptFileLeaves() {
        assertThrows(PhoneFull::class.java) { video(room = stored.size + KeptReadable.SPARE_ROOM - 1) }
        assertEquals(emptyList<Int>(), store.fetched.toList())
        video(room = stored.size + KeptReadable.SPARE_ROOM).readAt(0, 10)
    }

    @Test fun itsEndCutsOffWhoStillWaits() {
        val video = video()
        store.holds[0] = CountDownLatch(1)
        var said: Throwable? = null
        val reads = thread { said = runCatching { video.readAt(0, 10) }.exceptionOrNull() }
        eventually { store.fetched.size == 1 }
        video.close()
        reads.join(5_000)
        assertTrue(!reads.isAlive && said is VideoUnread)
    }
}
