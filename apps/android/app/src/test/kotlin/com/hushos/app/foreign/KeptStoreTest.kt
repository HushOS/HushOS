package com.hushos.app.foreign

import com.hushos.app.data.drive.KeepFailure
import com.hushos.app.data.drive.KeptDoubt
import com.hushos.app.data.drive.KeptList
import com.hushos.app.data.drive.KeptPlace
import com.hushos.app.data.drive.KeptPresence
import com.hushos.app.data.drive.KeptStore
import com.hushos.app.data.drive.KeptUnsure
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.SessionEnded
import com.hushos.core.Content
import com.hushos.core.CopyCard
import com.hushos.core.CoreException
import com.hushos.core.KeptFileKey
import com.hushos.core.RunControl
import com.hushos.core.SettingsKeyEnvelope
import com.hushos.core.chunkEncrypt
import com.hushos.core.chunkLength
import com.hushos.core.chunkRange
import com.hushos.core.contentLayout
import com.hushos.core.contentNew
import com.hushos.core.randomBytes
import com.hushos.core.settingsKeyCreate
import com.hushos.core.settingsKeyRewrap
import com.hushos.core.thumbnailEncrypt
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

/*
 * Kept files on the disk (KeptStore, docs/phone-lock-design.md section 3): the only copy of a file is never lost to a stop, to
 * an older list or to damage beside it, and a file the person removed never comes back. The iPhone's KeptStoreTests are the same.
 * Its objects are read through a foreign trait, so it runs apart from the other tests.
 */
class KeptStoreTest {
    @get:Rule val folder = TemporaryFolder()
    private val root by lazy { folder.root.resolve("kept") }
    private val userId = UUID.randomUUID().toString()
    private val accountKey = randomBytes(32u)
    private val settings: SettingsKeyEnvelope = settingsKeyCreate(userId, accountKey).envelope
    private val drive = UUID.randomUUID().toString()

    private class Stopped : RuntimeException()

    /* A store as the next start has it: nothing in memory, the kept key read from the disk. */
    private fun store(step: (String) -> Unit = {}) = KeptStore(root, userId, step = step)
    private fun key(): KeptFileKey = store().makeKey(accountKey, settings)
    private fun control() = RunControl(30_000uL, null)

    private fun place(node: String = UUID.randomUUID().toString(), version: String = UUID.randomUUID().toString(), family: String? = null) =
        KeptPlace.of(drive, node, version, family)!!

    /* An object as the server stores one, and its card. */
    private fun seal(name: String, plain: ByteArray, thumbnail: ByteArray = ByteArray(0), suite: UInt? = null): Pair<CopyCard, ByteArray> {
        val content: Content = contentNew(drive, plain.size.toULong(), thumbnail.size.toUInt()).let { if (suite == null) it else it.copy(suite = suite) }
        val out = ByteArrayOutputStream()
        for (index in 0uL until contentLayout(content.suite, content.plaintextSize, content.thumbnailBytes).chunkCount) {
            val start = minOf((index * 8uL * 1024uL * 1024uL).toLong(), plain.size.toLong()).toInt()
            out.write(chunkEncrypt(content, index, plain.copyOfRange(start, start + chunkLength(plain.size.toULong(), index).toInt())))
        }
        if (thumbnail.isNotEmpty()) out.write(thumbnailEncrypt(content, thumbnail))
        return CopyCard(content, name, "text/plain", "2026-12-22T10:00:00Z", false) to out.toByteArray()
    }

    private fun entry(place: KeptPlace, name: String) = Offline.Entry(place.nodeId, name, place.versionId, null, null, "2026-12-22T10:00:00Z", place.workspaceId,
        family = place.groupId?.let { Offline.Family(it, "Home") })

    /* As far as a keep that stopped before the list named it. */
    private fun put(place: KeptPlace, text: String) = seal("$text.txt", text.toByteArray()).let { (card, sealed) ->
        store().partial(place, card.content).writeBytes(sealed)
        store().place(card, place, key(), control())
    }

    private fun keep(place: KeptPlace, text: String, store: KeptStore = store(), name: String = "$text.txt") {
        val key = key()
        val (card, sealed) = seal(name, text.toByteArray())
        store.partial(place, card.content).writeBytes(sealed)
        store.place(card, place, key, control())
        store.record(entry(place, name), key)
    }

    private fun read(place: KeptPlace): String? = (store().open(place, key()) as? KeptPresence.There)?.value?.reader()?.use { String(it.readAt(0uL, it.size())) }
    private fun list(): KeptList = (store().openList(key()) as KeptPresence.There).value
    private fun named() = list().entries.map { KeptPlace.of(it)!! }.toSet()
    private fun files() = root.walk().filter { it.isFile }.map { it.name }.toList()
    private fun file(place: KeptPlace, name: String) = store().folder(place).resolve(name)
    private fun doubt(answer: KeptPresence<*>) = (answer as KeptPresence.CannotTell).doubt
    private fun refused(doubt: KeptDoubt, work: () -> Unit) = assertEquals(doubt, assertThrows(KeptUnsure::class.java) { work() }.doubt)
    private fun flip(file: File, at: Int) = file.writeBytes(file.readBytes().also { it[at] = (it[at].toInt() xor 1).toByte() })

    @Test
    fun aKeptFileOpensAfterARestartAndNothingOfItCanBeReadOnTheDisk() {
        val place = place()
        keep(place, "the words inside", name = "Passport.txt")
        assertEquals("the words inside", read(place))
        assertEquals("Passport.txt", list().entries.single().name)
        assertEquals(setOf("kept-key", "list", "object", "card"), files().toSet())
        for (file in root.walk().filter { it.isFile }) for (word in listOf("Passport", "the words inside")) assertFalse(file.path, String(file.readBytes(), Charsets.ISO_8859_1).contains(word))
    }

    @Test
    fun aKeepStoppedAnywhereLeavesTheFileInItsOldVersionOrItsNewOneAndCanBeMadeAgain() {
        val old = place()
        val new = place(old.nodeId)
        var steps = 0
        keep(old, "old")
        keep(new, "new", store { steps++ })
        assertTrue(steps > 8)
        for (stop in 0 until steps) {
            root.deleteRecursively()
            keep(old, "old")
            var at = 0
            assertThrows(Stopped::class.java) { keep(new, "new", store { if (at++ == stop) throw Stopped() }) }
            // Never a card without its object: that would look like a damaged file.
            assertTrue("stopped at $stop", store().recover(key()).unopened.isEmpty())
            val kept = named().single()
            assertEquals("stopped at $stop", if (kept == old) "old" else "new", read(kept))
            assertTrue("stopped at $stop", files().none { it == "card.part" || it == "list.part" })
            keep(new, "new")
            assertEquals(setOf(new), named())
            assertEquals("stopped at $stop", listOf("card", "kept-key", "list", "object"), files().sorted())
        }
    }

    /*
     * A file's newer version is here whole and its record stops anywhere, the list's own write among it; then what that keep put
     * there is cleared. Fails if the clearing takes the newer one after the older was already sent: the file stays kept, in one
     * or the other.
     */
    @Test
    fun aKeepGivenUpAfterItsRecordFailedLeavesTheFileInOneVersion() {
        val old = place()
        val new = place(old.nodeId)
        val steps = mutableListOf<String>()
        keep(old, "old")
        put(new, "new")
        store(steps::add).record(entry(new, "new.txt"), key())
        assertTrue("write list" in steps)
        for ((stop, step) in steps.withIndex()) {
            root.deleteRecursively()
            keep(old, "old")
            put(new, "new")
            var at = 0
            assertThrows(Stopped::class.java) { store { if (at++ == stop) throw Stopped() }.record(entry(new, "new.txt"), key()) }
            store().drop(new, key()) { false }
            store().recover(key())
            val kept = named().single()
            assertEquals("$step, $stop", if (kept == old) "old" else "new", read(kept))
        }
    }

    @Test
    fun aRemoveStoppedAnywhereNeverBringsTheFileBack() {
        val place = place()
        val other = place()
        val done = mutableListOf<String>()
        keep(place, "gone")
        store(done::add).remove(place, key())
        val noted = done.indexOf("move going")
        assertTrue(noted >= 0 && done.indexOf("delete card") > noted && done.indexOf("delete object") > done.indexOf("delete card"))
        for (stop in done.indices) {
            root.deleteRecursively()
            keep(other, "stays")
            keep(place, "gone")
            var at = 0
            assertThrows(Stopped::class.java) { store { if (at++ == stop) throw Stopped() }.remove(place, key()) }
            store().recover(key())
            // Before it was written down nothing happened, and the file is whole; from then on it is gone, its bytes too.
            assertEquals("stopped at $stop", if (stop <= noted) "gone" else null, read(place))
            assertEquals("stopped at $stop", if (stop <= noted) setOf(place, other) else setOf(other), named())
            assertEquals("stays", read(other))
            if (stop > noted) assertEquals("stopped at $stop", 2, files().count { it == "object" || it == "card" })
        }
    }

    @Test
    fun aFileKeptAgainAfterARemovalCutShortStays() {
        val place = place()
        val done = mutableListOf<String>()
        keep(place, "gone")
        store(done::add).remove(place, key())
        for (stop in done.indexOf("move going") + 1 until done.size) {
            root.deleteRecursively()
            keep(place, "gone")
            var at = 0
            assertThrows(Stopped::class.java) { store { if (at++ == stop) throw Stopped() }.remove(place, key()) }
            // Kept again in the same version before any start.
            keep(place, "again")
            store().recover(key())
            assertEquals("stopped at $stop", "again", read(place))
            assertEquals("stopped at $stop", setOf(place), named())
        }
    }

    /* Two versions here, and no list to be read then or by the next start: neither comes back, and nothing else goes. */
    @Test
    fun aRemoveWithoutItsListIsFinishedByTheNextStart() {
        val list = root.resolve("list")
        val lose = listOf<(Boolean) -> KeptFileKey?>(
            { before -> key().also { if (!before) flip(list, 5) } },
            { before -> key().also { if (!before) list.delete() } },
            { before -> key().also { if (before) flip(list, 5) } },
            { _ -> null },
        )
        for ((way, prepare) in lose.withIndex()) {
            var stop = 0
            while (true) {
                root.deleteRecursively()
                val old = place()
                val new = place(old.nodeId)
                val other = place()
                keep(old, "old")
                keep(other, "stays")
                put(new, "new")
                val key = prepare(true)
                val done = mutableListOf<String>()
                val stopped = try { store { if (done.size == stop) throw Stopped(); done += it }.remove(old, key); false } catch (_: Stopped) { true }
                prepare(false)
                val found = store().recover(key())
                val written = "move going" in done
                if (written) assertTrue("way $way stopped at $stop", found.adopted.none { it.item == old.item })
                assertEquals("way $way stopped at $stop", if (written) emptySet<KeptPlace>() else setOf(new, old), store().here().filter { it.item == old.item && read(it) != null }.toSet())
                assertEquals("way $way stopped at $stop", if (written) setOf(other.item) else setOf(old.item, other.item), named().map { it.item }.toSet())
                assertEquals("stays", read(other))
                assertFalse("way $way stopped at $stop", "going" in files())
                if (!stopped) break
                stop++
            }
            assertTrue("way $way", stop > 5)
        }
    }

    @Test
    fun whatIsToGoIsTakenFromNoFileButItsOwn() {
        val place = place()
        keep(place, "here")
        // Not written by HushOS: an id that is a path, beside one that is right. Neither is followed.
        val outside = root.resolve("drives/outside").apply { mkdirs() }.resolve("card").apply { writeText("x") }
        val going = root.resolve("going")
        fun one(version: String) = """{"groupId":null,"workspaceId":"$drive","nodeId":"${place.nodeId}","versionId":"$version"}"""
        for (text in listOf("[${one(place.versionId)},${one("../../outside")}]", "{", "")) {
            going.writeText(text)
            store().recover(key())
            assertTrue(outside.isFile)
            assertEquals("here", read(place))
        }
        store().remove(place, key())
        assertNull(read(place))
    }

    @Test
    fun whatIsHereIsKnownWithoutAKey() {
        val kept = place()
        val family = place(family = UUID.randomUUID().toString())
        val broken = place()
        keep(kept, "kept")
        keep(family, "family")
        keep(broken, "broken")
        store().partial(place(), seal("x", byteArrayOf(1)).first.content).writeBytes(byteArrayOf(1))
        flip(file(broken, "card"), 1)
        root.resolve("kept-key").delete()
        assertEquals(setOf(kept, family, broken), store().here().toSet())
        // One whose removal was cut short is no longer to be shown.
        assertThrows(Stopped::class.java) { store { if (it == "delete card") throw Stopped() }.remove(broken, null) }
        assertTrue(file(broken, "card").isFile)
        assertEquals(setOf(kept, family), store().here().toSet())
    }

    @Test
    fun aNewerVersionJustPutInItsPlaceIsNotTakenForAnOlderOne() {
        val first = place()
        val second = place(first.nodeId)
        val third = place(first.nodeId)
        keep(first, "first")
        put(second, "second")
        put(third, "third")
        for ((index, place) in listOf(first, second, third).withIndex()) assertTrue(file(place, "card").setLastModified(1_000_000_000_000 + index * 1000))
        store().record(entry(second, "second.txt"), key())
        assertEquals(setOf(second), named())
        assertEquals("third", read(third))
        store().record(entry(third, "third.txt"), key())
        assertEquals(setOf(third), named())
        assertEquals(listOf(third), store().here())
    }

    /* Which of two put there in the same moment is the newer can't be told: neither takes the other. */
    @Test
    fun aVersionPutInItsPlaceInTheSameMomentIsNotTakenForAnOlderOne() {
        val first = place()
        val second = place(first.nodeId)
        put(first, "first")
        put(second, "second")
        for (place in listOf(first, second)) assertTrue(file(place, "card").setLastModified(1_000_000_000_000))
        store().record(entry(first, "first.txt"), key())
        assertEquals("second", read(second))
        store().record(entry(second, "second.txt"), key())
        assertEquals(setOf(second), named())
        assertEquals("second", read(second))
    }

    @Test
    fun aDamagedFileWithNothingInItIsDamagedToo() {
        val place = place()
        keep(place, "")
        assertEquals("", read(place))
        flip(file(place, "object"), 0)
        assertEquals(KeptDoubt.DAMAGED, doubt(store().open(place, key())))
        val other = place()
        val (card, sealed) = seal("empty.txt", ByteArray(0))
        store().partial(other, card.content).writeBytes(sealed.also { it[0] = (it[0].toInt() xor 1).toByte() })
        assertThrows(CoreException.Sealed::class.java) { store().place(card, other, key(), control()) }
        assertFalse(file(other, "card").exists())
    }

    /* A delete that wasn't on the disk yet when the phone went off: what is read there again names nothing. */
    @Test
    fun aNoteOfWhatWentThatComesBackTakesNoFileKeptSince() {
        val place = place()
        keep(place, "gone")
        assertThrows(Stopped::class.java) { store { if (it == "delete going") throw Stopped() }.remove(place, key()) }
        val left = root.resolve("going").readBytes()
        keep(place, "again")
        assertFalse("going" in files())
        root.resolve("going").writeBytes(left)
        store().recover(key())
        assertEquals("again", read(place))
        assertFalse("going" in files())
    }

    /* A file kept before is still readable, and only its entry is the sealed list's: nothing done to a pair of it takes that away. */
    @Test
    fun theEntryOfAFileThatIsntSealedYetIsLeftAlone() {
        val old = place()
        val new = place(old.nodeId)
        val readable = entry(old, "Old.txt")
        store().change(key()) { it.copy(entries = listOf(readable)) }
        put(new, "new")
        store().remove(new, key())
        assertEquals(listOf(readable), list().entries)
        assertTrue(store().here().isEmpty())
        // Kept in its new version after all, by a keep or by a start that finds it: its entry says that it is sealed.
        for (kept in listOf({ store().record(entry(new, "new.txt"), key()) }, { store().recover(key()); Unit })) {
            store().change(key()) { it.copy(entries = listOf(readable)) }
            put(new, "new")
            kept()
            assertEquals(listOf(new to true), list().entries.map { KeptPlace.of(it) to it.sealed })
        }
    }

    /* Damage in the middle, which opening a file by its ends doesn't see. */
    @Test
    fun aFreshCopyTakesThePlaceOfOneDamagedInTheMiddle() {
        val plain = ByteArray(16 * 1024 * 1024 + 10) { (it / 1000).toByte() }
        val fetched = seal("long.bin", plain)
        // The same object again, as the server has it; and the version sealed anew.
        for (again in listOf(fetched, seal("long.bin", plain))) {
            root.deleteRecursively()
            val place = place()
            fun put(of: Pair<CopyCard, ByteArray>): KeptStore.Copy {
                store().partial(place, of.first.content).writeBytes(of.second)
                return store().place(of.first, place, key(), control())
            }
            put(fetched)
            flip(file(place, "object"), 9 * 1024 * 1024)
            assertTrue(store().open(place, key()) is KeptPresence.There)
            KeptStore.whole(put(again), control())
            assertEquals(listOf("card", "kept-key", "list", "object"), files().sorted())
        }
    }

    @Test
    fun theSameObjectFetchedAgainLeavesTheFileWholeWhereverItStops() {
        val place = place()
        val (card, sealed) = seal("here.txt", "here".toByteArray())
        fun again(step: (String) -> Unit = {}) {
            store().partial(place, card.content).writeBytes(sealed)
            store(step).place(card, place, key(), control())
        }
        again()
        store().record(entry(place, "here.txt"), key())
        var steps = 0
        again { steps++ }
        assertTrue(steps > 2)
        for (stop in 0 until steps) {
            var at = 0
            assertThrows(Stopped::class.java) { again { if (at++ == stop) throw Stopped() } }
            assertEquals("stopped at $stop", KeptStore.Recovered(), store().recover(key()))
            assertEquals("stopped at $stop", "here", read(place))
        }
    }

    @Test
    fun aListWithMoreInItThanThisHushOSKnowsIsLeftAlone() {
        val place = place()
        keep(place, "here")
        val list = root.resolve("list")
        val later = key().sealList(JSONObject(String(list().bytes())).put("version", 2).put("more", "x").toString().toByteArray())
        list.writeBytes(later)
        assertEquals(KeptDoubt.NEWER, doubt(store().openList(key())))
        refused(KeptDoubt.NEWER) { store().recover(key()) }
        refused(KeptDoubt.NEWER) { store().record(entry(place, "here.txt"), key()) }
        assertArrayEquals(later, list.readBytes())
        // The person's own Remove still goes through, and doesn't write over it either.
        store().remove(place, key())
        assertNull(read(place))
        assertArrayEquals(later, list.readBytes())
    }

    @Test
    fun aVersionThatIsHereAndWholeIsNotWrittenOver() {
        val place = place()
        keep(place, "here")
        val sealed = file(place, "object").readBytes()
        keep(place, "here")
        assertTrue(sealed.contentEquals(file(place, "object").readBytes()))
        assertEquals(listOf("card", "kept-key", "list", "object"), files().sorted())
    }

    @Test
    fun theListNeverNamesAFileThatIsntHere() {
        val here = place()
        keep(here, "here")
        refused(KeptDoubt.MISSING) { store().record(entry(place(here.nodeId), "missing.txt"), key()) }
        assertEquals(setOf(here), named())
        assertEquals("here", read(here))
        // Here and damaged is another answer than not here.
        flip(file(here, "object"), 3)
        refused(KeptDoubt.DAMAGED) { store().record(entry(here, "here.txt"), key()) }
    }

    @Test
    fun aDamagedListIsPutTogetherAgainOnlyOnceACardOpens() {
        val good = place()
        val broken = place()
        val list = root.resolve("list")
        keep(good, "good")
        keep(broken, "broken")
        flip(file(broken, "object"), 3)
        flip(list, 5)
        assertEquals(KeptDoubt.DAMAGED, doubt(store().openList(key())))
        refused(KeptDoubt.DAMAGED) { keep(place(), "more") }
        assertEquals(KeptStore.Recovered(listOf(good), mapOf(broken to KeptDoubt.DAMAGED)), store().recover(key()))
        assertEquals(setOf(good), named())
        // With no card that opens, the key may be the wrong one: the list stays as it is.
        flip(file(good, "object"), 3)
        flip(list, 5)
        val bytes = list.readBytes()
        refused(KeptDoubt.DAMAGED) { store().recover(key()) }
        assertTrue(bytes.contentEquals(list.readBytes()))
    }

    /* One store puts many files in their places and reads the list once: a list that goes in between is no list that is there. */
    @Test
    fun aListLostBetweenTwoFilesIsNoticedBeforeTheNextCard() {
        val store = store()
        keep(place(), "first", store)
        val next = place()
        val (card, sealed) = seal("next.txt", "next".toByteArray())
        store.partial(next, card.content).writeBytes(sealed)
        assertTrue(root.resolve("list").delete())
        refused(KeptDoubt.MISSING) { store.place(card, next, key(), control()) }
        assertFalse(file(next, "card").exists())
    }

    @Test
    fun anOlderListPutBackLosesNoFile() {
        val changed = place()
        val newer = place(changed.nodeId)
        val later = place()
        keep(changed, "first")
        val older = root.resolve("list").readBytes()
        keep(newer, "second")
        keep(later, "later")
        root.resolve("list").writeBytes(older)
        assertEquals(setOf(newer, later), store().recover(key()).adopted.toSet())
        assertEquals(setOf(newer, later), named())
        assertEquals("second", read(newer))
        assertEquals("later", read(later))
        assertEquals(KeptStore.Recovered(), store().recover(key()))
    }

    @Test
    fun ofTwoVersionsTheListKnowsNeitherOfTheNewestIsKept() {
        for (newest in 0..1) {
            root.deleteRecursively()
            val node = place().nodeId
            val both = listOf(place(node), place(node))
            both.forEachIndexed { index, place -> put(place, "version $index"); file(place, "card").setLastModified(if (index == newest) 2_000_000_000_000 else 1_000_000_000_000) }
            assertEquals(listOf(both[newest]), store().recover(key()).adopted)
            assertEquals(setOf(both[newest]), named())
            assertEquals("version ${1 - newest}", read(both[1 - newest]))
        }
    }

    @Test
    fun anOlderVersionNeverTakesThePlaceOfOneALaterHushOSSealed() {
        val kept = place()
        val older = place(kept.nodeId)
        keep(kept, "kept")
        file(kept, "card").let { it.writeBytes(it.readBytes().also { bytes -> bytes[0] = 2 }) }
        put(older, "older")
        assertEquals(KeptStore.Recovered(emptyList(), mapOf(kept to KeptDoubt.NEWER)), store().recover(key()))
        assertEquals(setOf(kept), named())
    }

    @Test
    fun noListBesideCardsIsNeverAnEmptyOne() {
        val place = place()
        val broken = place()
        keep(place, "here")
        keep(broken, "broken")
        flip(file(broken, "object"), 3)
        assertTrue(root.resolve("list").delete())
        assertEquals(KeptDoubt.MISSING, doubt(store().openList(key())))
        refused(KeptDoubt.MISSING) { store().change(key()) { it.copy(entries = emptyList()) } }
        val found = store().recover(key())
        assertEquals(listOf(place), found.adopted)
        assertEquals(mapOf(broken to KeptDoubt.DAMAGED), found.unopened)
        assertEquals("here.txt", list().entries.single().name)
        assertEquals("here", read(place))
        assertTrue(file(broken, "object").isFile && file(broken, "card").isFile)
    }

    @Test
    fun damageDeletesNothingAndOnlyTheOwnRemoveDoes() {
        for (name in listOf("object", "card")) {
            root.deleteRecursively()
            val place = place()
            keep(place, "damaged")
            flip(file(place, name), 1)
            assertEquals(mapOf(place to KeptDoubt.DAMAGED), store().recover(key()).unopened)
            assertEquals(setOf(place), named())
            assertTrue(file(place, "object").isFile && file(place, "card").isFile)
            store().remove(place, key())
            assertEquals(listOf("kept-key", "list"), files().sorted())
        }
    }

    @Test
    fun aDamagedFileGivesWayToTheSameVersionFetchedAgainButNeverToADamagedOne() {
        val place = place()
        keep(place, "whole")
        flip(file(place, "object"), 3)
        val before = file(place, "object").readBytes()
        val (card, sealed) = seal("whole.txt", "whole".toByteArray(), ByteArray(40) { 7 })
        for (at in listOf(3, sealed.size - 3)) {
            store().partial(place, card.content).writeBytes(sealed.copyOf().also { it[at] = (it[at].toInt() xor 1).toByte() })
            assertThrows("byte $at", Exception::class.java) { store().place(card, place, key(), control()) }
            assertArrayEquals(before, file(place, "object").readBytes())
        }
        store().partial(place, card.content).writeBytes(sealed)
        store().place(card, place, key(), control())
        assertEquals("whole", read(place))
    }

    @Test
    fun whatALaterHushOSWroteIsNeitherWrittenOverNorDeleted() {
        val old = place()
        val new = place(old.nodeId)
        keep(old, "old")
        val card = file(old, "card").also { it.writeBytes(it.readBytes().also { bytes -> bytes[0] = 2 }) }.readBytes()
        refused(KeptDoubt.NEWER) { keep(old, "again") }
        keep(new, "new")
        assertArrayEquals(card, file(old, "card").readBytes())
        assertEquals(mapOf(old to KeptDoubt.NEWER), store().recover(key()).unopened)

        val list = root.resolve("list").also { it.writeBytes(it.readBytes().also { bytes -> bytes[0] = 2 }) }.readBytes()
        assertEquals(KeptDoubt.NEWER, doubt(store().openList(key())))
        refused(KeptDoubt.NEWER) { store().recover(key()) }
        refused(KeptDoubt.NEWER) { keep(place(), "more") }
        assertArrayEquals(list, root.resolve("list").readBytes())

        val file = root.resolve("kept-key").also { it.writeText(it.readText().replaceFirst(",1,", ",2,")) }.readBytes()
        assertEquals(KeptDoubt.NEWER, doubt(store().openKey(accountKey)))
        refused(KeptDoubt.NEWER) { key() }
        refused(KeptDoubt.NEWER) { store().renewKey(accountKey, settings) }
        assertArrayEquals(file, root.resolve("kept-key").readBytes())
    }

    @Test
    fun aDiskThatDoesntAnswerIsNotNothing() {
        val place = place()
        keep(place, "kept")
        val key = key()
        // A folder where a file was: there, and it can't be read.
        for (name in listOf("list", "kept-key")) {
            val file = root.resolve(name)
            val bytes = file.readBytes()
            assertTrue(file.delete() && file.mkdir() && file.resolve("x").createNewFile())
            if (name == "list") {
                assertEquals(KeptDoubt.UNREADABLE, doubt(store().openList(key)))
                refused(KeptDoubt.UNREADABLE) { store().recover(key) }
            } else {
                assertEquals(KeptDoubt.UNREADABLE, doubt(store().openKey(accountKey)))
                refused(KeptDoubt.UNREADABLE) { key() }
            }
            assertTrue(file.deleteRecursively())
            file.writeBytes(bytes)
        }
        assertEquals("kept", read(place))
    }

    @Test
    fun theKeptKeyIsMadeOnceAndNeverAgainBesideACard() {
        assertEquals(KeptPresence.None, store().openKey(accountKey))
        val place = place()
        keep(place, "kept")
        val file = root.resolve("kept-key").readBytes()
        store().makeKey(accountKey, settings)
        assertArrayEquals(file, root.resolve("kept-key").readBytes())
        root.resolve("kept-key").delete()
        assertEquals(KeptDoubt.MISSING, doubt(store().openKey(accountKey)))
        refused(KeptDoubt.MISSING) { key() }
        // One that doesn't open is no different, until its last card is gone by the person's own Remove.
        root.resolve("kept-key").writeText("[]")
        refused(KeptDoubt.DAMAGED) { key() }
        store().remove(place, null)
        // Written down until the list, which nothing can read here, no longer names it.
        assertEquals(listOf("going", "kept-key", "list"), files().sorted())
        keep(place, "again")
        assertEquals("again", read(place))
        assertEquals(listOf("card", "kept-key", "list", "object"), files().sorted())
    }

    @Test
    fun aChangedAccountKeyLosesNothing() {
        val place = place()
        keep(place, "kept")
        val next = randomBytes(32u)
        assertEquals(KeptDoubt.NEEDS_SETTINGS_KEY, doubt(store().openKey(next)))
        refused(KeptDoubt.NEEDS_SETTINGS_KEY) { store().makeKey(next, settings) }
        val key = store().renewKey(next, settingsKeyRewrap(userId, accountKey, next, settings))
        assertTrue(store().openKey(next) is KeptPresence.There)
        assertTrue(store().open(place, key) is KeptPresence.There)
        assertEquals("kept.txt", (store().openList(key) as KeptPresence.There).value.entries.single().name)
        // Another settings key: the file stays as it is.
        val file = root.resolve("kept-key").readBytes()
        val other = settingsKeyCreate(userId, next).envelope
        refused(KeptDoubt.DAMAGED) { store().renewKey(next, other) }
        assertArrayEquals(file, root.resolve("kept-key").readBytes())
        // With the last card gone it opened nothing any more, and must not keep anything new from being kept.
        store().remove(place, null)
        store().renewKey(next, other)
        assertTrue(store().openKey(next) is KeptPresence.There)
    }

    /*
     * A version is being sealed, or comes down, while another of the same file does: neither is taken from the other. Only what a
     * download that isn't under way left goes. Fails if a file on its way in is deleted, so that its keep never comes to an end.
     */
    @Test
    fun whatIsOnItsWayInIsNobodyElsesToDelete() {
        val old = place()
        val new = place(old.nodeId)
        fun begin(place: KeptPlace, here: Boolean = false, coming: Set<KeptPlace> = emptySet()) =
            store().partial(place, seal("x", byteArrayOf(1)).first.content, here) { it in coming }.also { it.writeBytes(byteArrayOf(1)) }
        val downloads = listOf(old, new).map { begin(it, coming = setOf(old, new)) }
        val sealing = begin(old, here = true)
        val said = { (downloads + sealing).map { it.exists() } }
        assertEquals(listOf(true, true, true), said())
        begin(place(old.nodeId), coming = setOf(new))
        assertEquals(listOf(false, true, true), said())
        begin(place(old.nodeId))
        assertEquals(listOf(false, false, true), said())
        // Asked for twice, and one of the two is done.
        com.hushos.app.data.drive.KeptLists.whileComing(new) {
            com.hushos.app.data.drive.KeptLists.whileComing(new) {}
            assertTrue(com.hushos.app.data.drive.KeptLists.isComing(new))
        }
        assertFalse(com.hushos.app.data.drive.KeptLists.isComing(new))
    }

    @Test
    fun aStartThrowsAwayWhatNobodyIsWritingAndLeavesAFamilyBeingRemovedAlone() {
        val coming = place()
        val left = place()
        val family = UUID.randomUUID().toString()
        val leaving = place(family = family)
        keep(leaving, "family")
        val key = key()
        val content = seal("x", byteArrayOf(1)).first.content
        val days = 86_400_000L
        val parts = listOf(coming, left).map { place -> store().partial(place, content).also { it.writeBytes(byteArrayOf(1)); it.setLastModified(System.currentTimeMillis() - 31 * days) } }
        // An object whose card never came: nothing can open it.
        val bare = place()
        store().folder(bare).mkdirs()
        file(bare, "object").writeBytes(byteArrayOf(1))
        root.resolve("list").delete()
        val found = store().recover(key, coming = { it == coming }, leaving = { group, workspace -> group == family && workspace == drive })
        assertEquals(KeptStore.Recovered(), found)
        assertTrue(parts[0].isFile)
        assertFalse(store().folder(left).exists())
        assertFalse(store().folder(bare).exists())
        assertTrue(file(leaving, "card").isFile)
        assertTrue(list().entries.isEmpty())
        // Not being removed after all: it is the family's again.
        assertEquals(listOf(leaving), store().recover(key).adopted)
        assertEquals(family, list().entries.single().family?.groupId)
    }

    // A keep that was cut off

    private val long by lazy { ByteArray(20 * 1024 * 1024) { (it / 1000).toByte() } }

    /* As Vault.download fetches one: the pieces asked for, cut off at `stop`. */
    private fun fetch(place: KeptPlace, of: Pair<CopyCard, ByteArray>, stop: ULong? = null, store: KeptStore = store()): List<ULong> {
        val content = of.first.content
        val layout = contentLayout(content.suite, content.plaintextSize, content.thumbnailBytes)
        val asked = mutableListOf<ULong>()
        val part = store.partial(place, content)
        Resumable.download(File(part.path.removeSuffix(".part")), layout.chunkCount, (layout.chunkBytes + layout.tagBytes).toLong(), finish = false, held = { KeptStore.pieces(it, content) }) { index ->
            if (index == stop) throw Stopped()
            asked += index
            chunkRange(content.suite, content.plaintextSize, content.thumbnailBytes, index).let { of.second.copyOfRange(it.start.toInt(), it.end.toInt() + 1) }
        }
        return asked
    }
    private fun cutOff(place: KeptPlace, of: Pair<CopyCard, ByteArray>, stop: ULong) { assertThrows(Stopped::class.java) { fetch(place, of, stop) } }
    private fun parts() = root.walk().filter { it.name.endsWith(".part") }.toList()

    /* HushOS closed with two of three pieces here, then with all of them: only what is missing is asked for. */
    @Test
    fun aKeepCutOffGoesOnWhereItWas() {
        val place = place()
        val sealed = seal("long.bin", long, ByteArray(5000) { 7 })
        cutOff(place, sealed, 2uL)
        assertEquals(KeptStore.Recovered(), store().recover(key()))
        assertEquals(listOf(2uL), fetch(place, sealed))
        assertEquals(KeptStore.Recovered(), store().recover(key()))
        assertEquals(emptyList<ULong>(), fetch(place, sealed))
        store().place(sealed.first, place, key(), control())
        store().record(entry(place, "long.bin"), key())
        assertArrayEquals(sealed.second, file(place, "object").readBytes())
        assertTrue(parts().isEmpty())
    }

    /* Closed with the whole text here and nothing of the thumbnail behind it. */
    @Test
    fun aKeepCutOffBeforeItsThumbnailAsksForItsLastPieceAgain() {
        val place = place()
        // One from before objects were padded, whose text ends with a piece.
        val sealed = seal("full.bin", long.copyOf(16 * 1024 * 1024), ByteArray(5000) { 7 }, suite = 2u)
        val text = 2 * (8 * 1024 * 1024 + 16)
        assertEquals(text + 5016, sealed.second.size)
        store().partial(place, sealed.first.content).writeBytes(sealed.second.copyOf(text))
        assertEquals(listOf(1uL), fetch(place, sealed))
        store().place(sealed.first, place, key(), control())
        assertArrayEquals(sealed.second, file(place, "object").readBytes())
    }

    /* The length of the second piece was on the disk, its bytes weren't. */
    @Test
    fun aPieceThatDidntReachTheDiskIsFetchedAgain() {
        val place = place()
        val sealed = seal("long.bin", long)
        cutOff(place, sealed, 2uL)
        flip(parts().single(), 9 * 1024 * 1024)
        assertEquals(listOf(1uL, 2uL), fetch(place, sealed))
        store().place(sealed.first, place, key(), control())
        assertArrayEquals(sealed.second, file(place, "object").readBytes())
    }

    /* Changed meanwhile, as a new version or as another object of the same one: from nothing, and the old pieces go. Another file's stay. */
    @Test
    fun anotherObjectStartsOver() {
        val place = place()
        val other = place()
        val sealed = seal("long.bin", long)
        val again = seal("long.bin", long)
        cutOff(other, sealed, 1uL)
        for (now in listOf(place(place.nodeId), place)) {
            cutOff(place, sealed, 2uL)
            assertEquals(listOf(0uL, 1uL, 2uL), fetch(now, again))
            store().place(again.first, now, key(), control())
            assertArrayEquals(again.second, file(now, "object").readBytes())
            assertEquals(1, parts().size)
        }
        assertEquals(listOf(1uL, 2uL), fetch(other, sealed))
    }

    /* Its room is given back: after a month, once the file is here another way, and at once when its keep is cancelled or the file removed. */
    @Test
    fun whatWasCutOffGoesWithItsKeep() {
        val sealed = seal("long.bin", long)
        fun age(days: Long) = parts().single().setLastModified(System.currentTimeMillis() - days * 86_400_000)
        val place = place()
        // On a phone with little room left: what was written to today is a keep still going on, anything older isn't worth its room.
        cutOff(place, sealed, 1uL)
        val full = KeptStore(root, userId, room = { 1023L * 1024 * 1024 })
        full.recover(key())
        assertEquals(1, parts().size)
        age(2)
        full.recover(key())
        assertTrue(parts().isEmpty())
        cutOff(place, sealed, 1uL)
        age(29)
        store().recover(key())
        assertEquals(1, parts().size)
        age(31)
        store().recover(key())
        assertFalse(store().folder(place).exists())

        val kept = place()
        cutOff(kept, sealed, 1uL)
        val aside = folder.root.resolve("aside").also { parts().single().copyTo(it) }
        put(kept, "kept")
        aside.copyTo(File(store().folder(kept), "object-${sealed.first.content.objectId.lowercase()}-${sealed.second.size}.part"))
        store().recover(key())
        assertTrue(parts().isEmpty())
        assertEquals("kept", read(kept))

        val others = place()
        cutOff(place, sealed, 1uL)
        cutOff(others, sealed, 1uL)
        store().dropUnfinished({ it.item == place.item }) { false }
        assertEquals(listOf(store().folder(others)), parts().map { it.parentFile })
        store().dropUnfinished({ true }) { it == others }
        assertEquals(1, parts().size)
        store().remove(others, key())
        assertFalse(store().folder(others).exists())
    }

    /* The server picks the object's id, and it is part of a file's name here. */
    @Test
    fun anObjectIdThatIsNoIdNamesNoFile() {
        val content = seal("x", byteArrayOf(1)).first.content
        refused(KeptDoubt.DAMAGED) { store().partial(place(), content.copy(objectId = "../../../list")) }
    }

    // The lists in clear of before

    private val before = KeptList(
        listOf(Offline.Entry(UUID.randomUUID().toString(), "Old.txt", UUID.randomUUID().toString(), 3, null, "2026-12-01T10:00:00Z", UUID.randomUUID().toString())),
        listOf(Offline.Folder(UUID.randomUUID().toString(), "Old", "2026-12-01T10:00:00Z", UUID.randomUUID().toString())), emptyList())

    @Test
    fun theOldListsGoAwayOnlyOnceTheSealedOneHoldsThemWhereverItStops() {
        var steps = 0
        store { steps++ }.begin(key(), { before }) {}
        assertTrue(steps > 2)
        for (stop in 0 until steps) {
            root.deleteRecursively()
            var old: KeptList? = before
            val key = key()
            var at = 0
            assertThrows(Stopped::class.java) { store { if (at++ == stop) throw Stopped() }.begin(key, { old }) { old = null } }
            if (old == null) assertEquals("stopped at $stop", before, list())
            store().begin(key, { old }) { old = null }
            assertEquals("stopped at $stop", before, list())
            assertNull(old)
        }
    }

    @Test
    fun aFileWhoseFamilyWasLetGoOfWhileItCameDownIsntPut() {
        val place = place()
        val key = key()
        val (card, sealed) = seal("late.txt", "late".toByteArray())
        store().partial(place, card.content).writeBytes(sealed)
        assertThrows(Stopped::class.java) { store().place(card, place, key, control()) { throw Stopped() } }
        assertTrue(store().here().isEmpty())
    }

    /* Stopped between the sealed list and the end of the old ones: from there on the sealed one counts alone. */
    @Test
    fun whatWasRemovedSinceNeverComesBackOutOfTheOldLists() {
        var old: KeptList? = before
        assertThrows(Stopped::class.java) { store { if (it == "drop the old lists") throw Stopped() }.begin(key(), { old }) { old = null } }
        store().change(key()) { it.copy(entries = emptyList()) }
        store().begin(key(), { old }) { old = null }
        assertTrue(list().entries.isEmpty())
        assertNull(old)
    }

    /* A lost list is put together from the cards alone: one in clear that couldn't be deleted may still name what was removed since. */
    @Test
    fun aLostListTakesNothingFromTheOldOnesThatAreStillHere() {
        val place = place()
        var old: KeptList? = before
        keep(place, "sealed")
        root.resolve("list").delete()
        store().begin(key(), { old }) { old = null }
        assertEquals("they stay while the sealed one can't be told", before, old)
        store().recover(key())
        assertEquals(setOf(place) to emptyList<Offline.Folder>(), named() to list().folders)
        store().begin(key(), { old }) { old = null }
        assertNull(old)
        assertEquals(setOf(place), named())
    }

    // What lands in the middle of a start

    /* On another thread, as a job's or a screen's is: were the start to hold the lock from one file to the next, this would wait for it. */
    private fun meanwhile(work: () -> Unit) {
        var failed: Throwable? = null
        val thread = Thread { try { work() } catch (error: Throwable) { failed = error } }.apply { isDaemon = true; start() }
        thread.join(10_000)
        assertFalse("it had to wait for the start", thread.isAlive)
        failed?.let { throw it }
    }

    /* A start that `work` lands in, before its file number `at` or, as the last, before it writes the list. */
    private fun startMeeting(at: Int, within: (() -> Unit) -> Boolean = { it(); true }, work: () -> Unit): KeptStore.Recovered {
        var next = 0
        val key = key()
        val found = KeptStore(root, userId, within) { if (it == "next" && next++ == at) meanwhile(work) }.recover(key)
        assertEquals(3, next)
        return found
    }

    @Test
    fun aFileKeptInTheMiddleOfAStartIsTheOneTheListNames() {
        for (at in 0..2) for (newer in listOf(false, true)) {
            root.deleteRecursively()
            val other = place()
            // Here, and not in the list: what a start takes back.
            val old = place()
            val new = place(old.nodeId)
            keep(other, "other")
            put(old, "old")
            if (newer) assertTrue(file(old, "card").setLastModified(System.currentTimeMillis() + 3_600_000))
            startMeeting(at) { keep(new, "new") }
            assertEquals("$at", setOf(other, new), named())
            assertEquals("new", read(new))
            assertEquals("other", read(other))
        }
    }

    @Test
    fun aFileRemovedInTheMiddleOfAStartStaysGone() {
        for (at in 0..2) for (listed in listOf(false, true)) {
            root.deleteRecursively()
            val other = place()
            val gone = place()
            keep(other, "other")
            if (listed) keep(gone, "gone") else put(gone, "gone")
            val found = startMeeting(at) { store().remove(gone, key()) }
            assertEquals("$at", KeptStore.Recovered(), found)
            assertEquals(setOf(other), named())
            assertEquals(listOf("card", "kept-key", "list", "object"), files().sorted())
        }
    }

    @Test
    fun aSignOutInTheMiddleOfAStartLeavesTheNextAccountsFilesAlone() {
        val nextId = UUID.randomUUID().toString()
        val nextKey = randomBytes(32u)
        val nextSettings = settingsKeyCreate(nextId, nextKey).envelope
        for (at in 0..2) for (lost in listOf(false, true)) {
            root.deleteRecursively()
            var ended = false
            val coming = place()
            var part: File? = null
            val folder = Offline.Folder(UUID.randomUUID().toString(), "Next", "2026-12-22T10:00:00Z", drive)
            keep(place(), "one")
            put(place(), "two")
            if (lost) root.resolve("list").delete()
            assertThrows(SessionEnded::class.java) {
                startMeeting(at, { work -> !ended && run { work(); true } }) {
                    ended = true
                    root.deleteRecursively()
                    val next = KeptStore(root, nextId)
                    next.change(next.makeKey(nextKey, nextSettings)) { it.copy(folders = listOf(folder)) }
                    part = next.partial(coming, seal("x", byteArrayOf(1)).first.content).also { it.writeBytes(byteArrayOf(1)); it.setLastModified(1000) }
                }
            }
            val next = KeptStore(root, nextId)
            assertEquals("$at", listOf(folder), (next.openList(next.makeKey(nextKey, nextSettings)) as KeptPresence.There).value.folders)
            assertTrue(part!!.isFile)
        }
    }

    /* A job that was still writing as the account left. */
    @Test
    fun nothingIsKeptForAnAccountThatLeft() {
        var ended = false
        val store = KeptStore(root, userId, { work -> !ended && run { work(); true } })
        val place = place()
        val key = key()
        val (card, sealed) = seal("late.txt", "late".toByteArray())
        val part = store.partial(place, card.content)
        part.writeBytes(sealed)
        ended = true
        assertThrows(SessionEnded::class.java) { store.place(card, place, key, control()) }
        assertThrows(SessionEnded::class.java) { store.record(entry(place, "late.txt"), key) }
        assertThrows(SessionEnded::class.java) { store.change(key) { it.copy(entries = listOf(entry(place, "late.txt"))) } }
        assertEquals(listOf("kept-key", part.name), files().sorted())
    }

    @Test
    fun oneIdInTwoDrivesOrFamiliesIsTwoFiles() {
        val own = place()
        val family = KeptPlace.of(drive, own.nodeId, own.versionId, UUID.randomUUID().toString())!!
        val shared = KeptPlace.of(UUID.randomUUID().toString(), own.nodeId, own.versionId)!!
        keep(own, "own")
        keep(family, "family")
        assertEquals(2, listOf(own, family, shared).count { read(it) != null })
        store().remove(shared, key())
        store().remove(own, key())
        assertNull(read(own))
        assertEquals("family", read(family))
        assertEquals(setOf(family), named())
    }

    @Test
    fun anIdThatIsNoIdNamesNoPlace() {
        val id = UUID.randomUUID().toString()
        for (bad in listOf("", "..", "../$id", "$id/..", "x")) {
            assertNull(KeptPlace.of(bad, id, id))
            assertNull(KeptPlace.of(id, bad, id))
            assertNull(KeptPlace.of(id, id, bad))
            assertNull(KeptPlace.of(id, id, id, bad))
        }
        assertEquals(KeptPlace.of(id, id, id, id), KeptPlace.of(id.uppercase(), id.uppercase(), id.uppercase(), id.uppercase()))
    }

    @Test
    fun theListComesBackWithEverythingInIt() {
        val folder = Offline.Folder(UUID.randomUUID().toString(), "Holiday", "2026-12-22T10:00:00Z", drive, "root", Offline.Family(UUID.randomUUID().toString(), "Home"), 7)
        val failure = KeepFailure("f", folder.id, "a.txt", "No room.", 2, 99, drive, null)
        val list = KeptList(listOf(entry(place(family = folder.family!!.groupId), "a").copy(via = folder.id, seq = 3, behind = true, sealed = true)), listOf(folder), listOf(failure))
        store().change(key()) { list }
        assertEquals(list, list())
        // Part of a list is not the list.
        assertThrows(Exception::class.java) { KeptList.of(JSONObject(String(list.bytes())).apply { remove("failures") }.toString().toByteArray()) }
    }
}
