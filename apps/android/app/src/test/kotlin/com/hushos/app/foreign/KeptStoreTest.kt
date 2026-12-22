package com.hushos.app.foreign

import com.hushos.app.data.drive.KeepFailure
import com.hushos.app.data.drive.KeptDoubt
import com.hushos.app.data.drive.KeptList
import com.hushos.app.data.drive.KeptPlace
import com.hushos.app.data.drive.KeptPresence
import com.hushos.app.data.drive.KeptStore
import com.hushos.app.data.drive.KeptUnsure
import com.hushos.app.data.drive.Offline
import com.hushos.core.Content
import com.hushos.core.CopyCard
import com.hushos.core.CoreException
import com.hushos.core.KeptFileKey
import com.hushos.core.RunControl
import com.hushos.core.SettingsKeyEnvelope
import com.hushos.core.chunkEncrypt
import com.hushos.core.chunkLength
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
    private fun store(step: (String) -> Unit = {}) = KeptStore(root, userId, step)
    private fun key(): KeptFileKey = store().makeKey(accountKey, settings)
    private fun control() = RunControl(30_000uL, null)

    private fun place(node: String = UUID.randomUUID().toString(), version: String = UUID.randomUUID().toString(), family: String? = null) =
        KeptPlace.of(drive, node, version, family)!!

    /* An object as the server stores one, and its card. */
    private fun seal(name: String, plain: ByteArray, thumbnail: ByteArray = ByteArray(0)): Pair<CopyCard, ByteArray> {
        val content: Content = contentNew(drive, plain.size.toULong(), thumbnail.size.toUInt())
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
        store().partial(place).writeBytes(sealed)
        store().place(card, place, key(), control())
    }

    private fun keep(place: KeptPlace, text: String, store: KeptStore = store(), name: String = "$text.txt") {
        val key = key()
        val (card, sealed) = seal(name, text.toByteArray())
        store.partial(place).writeBytes(sealed)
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
            assertTrue("stopped at $stop", files().none { it.endsWith(".part") })
            keep(new, "new")
            assertEquals(setOf(new), named())
            assertEquals("stopped at $stop", listOf("card", "kept-key", "list", "object"), files().sorted())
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
        store().partial(place()).writeBytes(byteArrayOf(1))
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
        store().partial(other).writeBytes(sealed.also { it[0] = (it[0].toInt() xor 1).toByte() })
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
                store().partial(place).writeBytes(of.second)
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
            store().partial(place).writeBytes(sealed)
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
            store().partial(place).writeBytes(sealed.copyOf().also { it[at] = (it[at].toInt() xor 1).toByte() })
            assertThrows("byte $at", Exception::class.java) { store().place(card, place, key(), control()) }
            assertArrayEquals(before, file(place, "object").readBytes())
        }
        store().partial(place).writeBytes(sealed)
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
        refused(KeptDoubt.DAMAGED) { store().renewKey(next, settingsKeyCreate(userId, next).envelope) }
        assertArrayEquals(file, root.resolve("kept-key").readBytes())
    }

    @Test
    fun aStartThrowsAwayWhatNobodyIsWritingAndLeavesAFamilyBeingRemovedAlone() {
        val coming = place()
        val left = place()
        val family = UUID.randomUUID().toString()
        val leaving = place(family = family)
        keep(leaving, "family")
        val key = key()
        for (place in listOf(coming, left)) store().partial(place).writeBytes(byteArrayOf(1))
        // An object whose card never came: nothing can open it.
        val bare = place()
        store().partial(bare).renameTo(file(bare, "object"))
        file(bare, "object").writeBytes(byteArrayOf(1))
        root.resolve("list").delete()
        val found = store().recover(key, coming = { it == coming }, leaving = { group, workspace -> group == family && workspace == drive })
        assertEquals(KeptStore.Recovered(), found)
        assertTrue(file(coming, "object.part").isFile)
        assertFalse(store().folder(left).exists())
        assertFalse(store().folder(bare).exists())
        assertTrue(file(leaving, "card").isFile)
        assertTrue(list().entries.isEmpty())
        // Not being removed after all: it is the family's again.
        assertEquals(listOf(leaving), store().recover(key).adopted)
        assertEquals(family, list().entries.single().family?.groupId)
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
