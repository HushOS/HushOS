package com.hushos.app.foreign

import android.content.Context
import android.content.ContextWrapper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.CopyUse
import com.hushos.app.data.drive.DecryptedCopies
import com.hushos.app.data.drive.KeptLists
import com.hushos.app.data.drive.KeptOwed
import com.hushos.app.data.drive.KeptPlace
import com.hushos.app.data.drive.KeptReadable
import com.hushos.app.data.drive.KeptRemovals
import com.hushos.app.data.drive.KeptStore
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.PhoneFull
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.bytes
import com.hushos.app.data.drive.copyKept
import com.hushos.app.data.drive.keepKey
import com.hushos.app.data.drive.keepReadable
import com.hushos.app.data.drive.keptCopy
import com.hushos.app.data.drive.openedCopy
import com.hushos.app.data.drive.sealedFolder
import com.hushos.app.data.drive.sync
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.FailedTransfer
import com.hushos.app.data.transfers.FailedTransfers
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.openKeptArchive
import com.hushos.core.contentNew
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.util.UUID

/*
 * Files an earlier HushOS kept readable (KeptReadable): each opens until it is sealed here, none is lost to a stop, to damage or to
 * a disk that doesn't answer, and what no list names is nobody's. The iPhone's KeptReadableTests are the same.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class KeptReadableTest {
    private val server = FakeDrive()
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private val offline get() = File(app.filesDir, "offline")
    private val kept get() = File(app.filesDir, "kept")
    private lateinit var phone: Vault

    /* The process killed: nothing after it runs. */
    private class Stopped : Error()

    @Before
    fun signIn() {
        freshMirror()
        FamilyFixture.signIn(server, "kept-readable-test")
        assertTrue(AccountStore.of(app).adopt(Shared.session(app)!!.userId))
        phone = Vault.fromShared(app)!!.also { it.buildCatalogue() }
    }

    @After
    fun close() {
        KeptLists.step = {}
        KeptRemovals.clear()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun newProcess() { KeptRemovals.clear(); KeptLists.clear() }
    private fun fresh() { kept.deleteRecursively(); offline.deleteRecursively(); Offline.dropClearLists(app); newProcess() }
    /* A start with this version, whatever the one before left: the lists moved, what a stop left put right, then the files sealed. */
    private fun start(): Set<String> { newProcess(); return phone.sealKept() }
    private fun <T> stepping(step: (String) -> Unit, work: () -> T): T { KeptLists.step = step; try { return work() } finally { KeptLists.step = {} } }

    private fun file(name: String, bytes: ByteArray = name.toByteArray()): Opened = server.file(server.root, name, bytes).let { phone.sync(); phone.resolve(it) }
    private fun entry(row: Opened) = Offline.entries(app).first { it.id == row.id }
    /* What a person has: each kept file by its name, as it opens. */
    private fun opens(): Map<String, String?> = Offline.entries(app).associate { it.name to Offline.bytes(app, it)?.decodeToString() }
    private fun files() = kept.walk().filter { it.isFile }.map { it.name }.sorted().toList()
    private fun parts() = kept.walk().filter { it.name.endsWith(".part") }.toList()
    private fun flip(file: File, at: Int) = file.writeBytes(file.readBytes().also { it[at] = (it[at].toInt() xor 1).toByte() })
    private fun locked(file: File, work: () -> Unit) {
        assertTrue(file.setReadable(false))
        try { work() } finally { file.setReadable(true) }
    }

    @Test
    fun everyFileIsSealedAndNothingReadableIsLeft() {
        val long = String(CharArray((8 shl 20) + 5000) { 'a' + it / 1000 % 26 })
        val plan = server.file(server.graceRoot, "Plan.txt", "share".toByteArray())
        server.shareWithMe(plan)
        server.pinGrace()
        val rows = listOf("alone.txt" to "alone", "empty.txt" to "", "long.bin" to long).map { (name, text) -> file(name, text.toByteArray()) to text } +
            (phone.mountShares().single().root!! to "share")
        val family = Offline.Family(UUID.randomUUID().toString(), "Home")
        for ((row, text) in rows) keepReadable(app, row, text.toByteArray())
        keepReadable(app, file("family.txt"), "family".toByteArray(), family)
        // Somebody sent one through a link, and nobody wrote down where the others came from.
        KeptLists.change(app) { list -> list.copy(entries = list.entries.map { if (it.name == "alone.txt") it.copy(byLink = true) else it }) }
        val before = Offline.entries(app)
        val words = opens()
        assertEquals(rows.associate { (row, text) -> row.name to text } + ("family.txt" to "family"), words)
        // With a file still readable there is no app lock.
        assertEquals(words.keys, com.hushos.app.data.account.AppLock.readableKept(app)!!.map { it.name }.toSet())
        fun lock() = com.hushos.app.data.account.AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!,
            com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"), com.hushos.core.randomBytes(32u))
        assertFalse(lock())

        val steps = mutableListOf<String>()
        assertEquals(emptySet<String>(), stepping({ steps += it }, ::start))
        assertEquals(words, opens())
        assertFalse(offline.exists())
        assertEquals(emptyList<Offline.Entry>(), com.hushos.app.data.account.AppLock.readableKept(app))
        assertNull(Offline.clearLists(app))
        assertEquals(before.map { it.copy(sealed = true) }.toSet(), Offline.entries(app).toSet())
        // Once as they were taken over, once as they were sealed: not once for each.
        assertEquals(2, steps.count { it == "write list" })
        for (entry in Offline.entries(app)) {
            val sealed = String(File(Offline.sealedFolder(app, entry), "object").readBytes(), Charsets.ISO_8859_1)
            for (word in listOf("alone", "share", "family", "abcab")) assertFalse(word in sealed)
        }
        // Their names, in a list an earlier HushOS wrote: no lock over it either.
        val lists = app.getSharedPreferences("offline", android.content.Context.MODE_PRIVATE)
        lists.edit().putString("entries", "[]").commit()
        assertNull(com.hushos.app.data.account.AppLock.readableKept(app))
        assertFalse(lock())
        lists.edit().remove("entries").commit()
        // Something no entry names, which can't be deleted: there is no lock while it is there.
        val left = File(offline, "somebody").apply { mkdirs(); File(this, "left.txt").writeText("left") }
        assertTrue(left.setWritable(false))
        assertNull(com.hushos.app.data.account.AppLock.readableKept(app))
        assertFalse(lock())
        assertTrue(left.setWritable(true))
        try { assertTrue(lock()) } finally { com.hushos.app.data.account.AppLock.forget() }
        assertFalse(left.exists())
    }

    /* Wherever a phone goes off, every file opens as it was, and the next start comes to the same end. Fails if a file goes before its sealed one is named. */
    @Test
    fun aStopAnywhereLosesNothingAndTheNextStartEndsTheSame() {
        val rows = listOf(file("one.txt"), file("two.txt"))
        val words = rows.associate { it.name to it.name }
        fun keep() {
            fresh()
            for (row in rows) keepReadable(app, row, row.name.toByteArray())
            // And one that nothing names, for the folder's own going.
            File(offline, "${UUID.randomUUID()}/${UUID.randomUUID()}/left.txt").apply { parentFile!!.mkdirs(); writeText("left") }
        }
        val steps = mutableListOf<String>()
        keep()
        stepping({ steps += it }, ::start)
        for (step in listOf("drop the old lists", "compare", "write list", "delete the readable file", "delete the old folder")) assertTrue(step, step in steps)
        for (stop in steps.indices) {
            val said = "stopped at $stop, ${steps[stop]}"
            keep()
            var at = 0
            assertThrows(said, Stopped::class.java) { stepping({ if (at++ == stop) throw Stopped() }, ::start) }
            newProcess()
            assertEquals(said, words, opens())
            start()
            assertEquals(said, words, opens())
            assertTrue(said, Offline.entries(app).all { it.sealed } && !offline.exists())
            assertEquals(said, listOf("card", "card", "kept-key", "list", "object", "object"), files())
        }
    }

    /*
     * The sealed copy as the disk gives it back is damaged, or isn't the same as the readable one: that stays, and is the one that
     * opens, until one that is comes out. Fails if a copy is enough that opens, or that was written without an error.
     */
    @Test
    fun onlyACopyThatIsTheSameTakesAFilesPlace() {
        val row = file("plan.txt")
        for (what in listOf("damaged", "another")) {
            fresh()
            val file = keepReadable(app, row, "the plan".toByteArray())
            stepping({ if (it == "compare") { if (what == "damaged") flip(parts().single(), 3) else file.writeText("not this") } }, ::start)
            assertEquals(what, listOf(false), Offline.entries(app).map { it.sealed })
            assertEquals(mapOf("plan.txt" to if (what == "damaged") "the plan" else "not this"), opens())
            assertEquals(what, listOf("kept-key", "list"), files())
            file.writeText("the plan")
            start()
            assertEquals(mapOf("plan.txt" to "the plan"), opens())
            assertFalse(file.exists())
        }
    }

    /* One a stop left in its place isn't taken for the file unread. */
    @Test
    fun aCopyAStopLeftIsComparedToo() {
        val file = keepReadable(app, file("plan.txt"), "before".toByteArray())
        assertThrows(Stopped::class.java) { stepping({ if (it == "write list" && "card" in files()) throw Stopped() }, ::start) }
        assertTrue("card" in files() && file.exists())
        file.writeText("behind")
        start()
        assertEquals(mapOf("plan.txt" to "behind"), opens())
        assertFalse(file.exists())
    }

    /* Stopped while it was written, and removed since: what there is of it goes at the next start, not after 30 days as an unfinished download. */
    @Test
    fun whatAStoppedSealingLeftGoes() {
        val row = file("plan.txt", "plan".toByteArray())
        keepReadable(app, row, "plan".toByteArray())
        assertThrows(Stopped::class.java) { stepping({ if (it == "compare") throw Stopped() }, ::start) }
        assertEquals(1, parts().size)
        newProcess()
        assertTrue(Offline.forget(app, entry(row).key))
        assertEquals(1, parts().size)
        start()
        assertEquals(listOf("kept-key", "list"), files())
    }

    /* Removed as it is being sealed, by a disk that keeps the file, or renamed: it stays gone, or has its new name. */
    @Test
    fun whatIsDoneMeanwhileCounts() {
        val row = file("plan.txt", "plan".toByteArray())
        for (removed in listOf(false, true)) {
            fresh()
            val version = keepReadable(app, row, "plan".toByteArray()).parentFile!!
            if (removed) assertTrue(version.setWritable(false))
            stepping({ if (it == "compare") { if (removed) assertFalse(Offline.forget(app, entry(row).key)) else Offline.remember(app, row.copy(metadata = row.metadata.copy(name = "Plans.txt"))) } }, ::start)
            assertEquals(if (removed) emptyMap() else mapOf<String, String?>("Plans.txt" to "plan"), opens())
            assertEquals(if (removed) listOf("kept-key", "list") else listOf("card", "kept-key", "list", "object"), files())
            version.setWritable(true)
            start()
            assertEquals(if (removed) 0 else 1, Offline.entries(app).size)
            assertFalse(offline.exists())
        }
    }

    /* A sealed one that is gone again before the list says so: its file stays, and is sealed at the next start. */
    @Test
    fun aFileStaysWhileTheListNamesIt() {
        val files = listOf("one.txt", "two.txt").map { keepReadable(app, file(it), it.toByteArray()) }
        var at = 0
        stepping({ if (it == "compare" && at++ == 1) assertTrue(kept.walk().single { file -> file.name == "card" }.delete()) }, ::start)
        assertEquals(1, files.count { it.exists() })
        assertEquals(mapOf("one.txt" to "one.txt", "two.txt" to "two.txt"), opens())
        start()
        assertEquals(mapOf("one.txt" to "one.txt", "two.txt" to "two.txt") to false, opens() to offline.exists())
    }

    /* The session ends at any moment of it: from then on nothing here is written or deleted. Fails if a piece, a list or a deletion doesn't ask. */
    @Test
    fun aSignOutStopsItAtOnce() {
        val rows = listOf(file("one.txt"), file("two.txt"))
        fun everything() = listOf(kept, offline).flatMap { root -> root.walk().filter { it.isFile }.map { "${it.path} ${it.length()}" } }.sorted()
        for (end in 0 until 200) {
            fresh()
            for (row in rows) keepReadable(app, row, row.name.toByteArray())
            File(offline, "left").writeText("left")
            phone.startKept()
            // Over as soon as what was asked last is done, not at the next question.
            var asked = 0
            var inside = false
            var left = if (end == 0) everything() else null
            val store = KeptStore(kept, phone.api.session.userId, within = { work ->
                if (inside) { work(); true } else if (left != null) false else {
                    asked++
                    inside = true
                    try { work() } finally { inside = false; if (asked == end) left = everything() }
                    true
                }
            })
            runCatching { KeptReadable.seal(app, store, KeptLists.sealed(app)!!.key) }
            KeptLists.clear()
            left?.let { assertEquals("ended at $end", it, everything()) }
            assertEquals("ended at $end", rows.associate { it.name to it.name }, opens())
            if (left == null) { assertTrue(end > 10); return }
        }
        fail("it never came to its end")
    }

    /* A vault that closed (a sign-in as someone else is on its way) seals nothing more. */
    @Test
    fun aClosedVaultStopsItToo() {
        val file = keepReadable(app, file("plan.txt"), "plan".toByteArray())
        phone.startKept()
        stepping({ if (it == "compare") phone.close() }, ::start)
        newProcess()
        assertTrue(file.exists())
        assertEquals(listOf(false), Offline.entries(app).map { it.sealed })
    }

    @Test
    fun withoutRoomAFileStaysAsItIsUntilThereIs() {
        val file = keepReadable(app, file("plan.txt"), "plan".toByteArray())
        phone.startKept()
        var room = KeptReadable.SPARE_ROOM
        val store = KeptStore(kept, phone.api.session.userId, room = { room })
        assertEquals(emptySet<String>(), KeptReadable.seal(app, store, KeptLists.sealed(app)!!.key))
        assertTrue(file.exists())
        assertEquals(mapOf("plan.txt" to "plan") to listOf("kept-key", "list"), opens() to files())
        // Nor is there for a copy to open in another app: that gets the file itself.
        assertEquals(file, runBlocking { phone.openedCopy(Offline.entries(app).single()) { room } }?.file)
        room += 4
        assertNotEquals(file, runBlocking { phone.openedCopy(Offline.entries(app).single()) { room } }!!.file)
        KeptReadable.seal(app, store, KeptLists.sealed(app)!!.key)
        assertFalse(file.exists())
        assertEquals(mapOf("plan.txt" to "plan"), opens())
    }

    /*
     * Every step of a start and of a keep that changes something kept has the copies' lock, and had it before the account's: a copy
     * for another app takes the two in that order, and the other way round each would wait for the other for ever.
     */
    @Test
    fun whatChangesAKeptFileHasTheCopiesLock() {
        val account = com.hushos.app.data.transfers.Reservations::class.java.getDeclaredField("lock").apply { isAccessible = true }.get(null)!!
        keepReadable(app, file("one.txt"), "one".toByteArray())
        File(offline, "left").writeText("left")
        val steps = mutableListOf<String>()
        stepping({
            steps += it
            val held = Thread.holdsLock(com.hushos.app.data.drive.FamilyCopies.LOCK)
            if (it == "next" || it == "compare") assertFalse(it, Thread.holdsLock(account)) else assertTrue(it, held)
        }) {
            start()
            phone.keepDownloaded(file("two.txt"))
            Offline.forget(app, Offline.entries(app).first { it.name == "two.txt" }.key)
        }
        for (step in listOf("delete the readable file", "delete the old folder", "write card", "move going")) assertTrue(step, step in steps)
    }

    /* Whoever has the account's lock alone never comes by the copies' after it, the old folder's deletion included. */
    @Test
    fun theCopiesLockIsNeverAskedForLate() {
        keepReadable(app, file("one.txt"), "one".toByteArray())
        File(offline, "left").writeText("left")
        phone.startKept()
        var late = false
        val steps = mutableListOf<String>()
        fun held() = Thread.holdsLock(com.hushos.app.data.drive.FamilyCopies.LOCK)
        val store = KeptStore(kept, phone.api.session.userId, within = { work ->
            val before = late
            late = late || !held()
            try { work(); true } finally { late = before }
        }, step = { steps += it; assertFalse(it, late && held()) })
        KeptReadable.seal(app, store, KeptLists.sealed(app)!!.key)
        assertTrue("delete the old folder" in steps)
    }

    /* What is remembered of the account on this phone is damaged: nothing can be said of what is kept, and the screens stand. */
    @Test
    fun aPhoneThatCantOpenItsAccountCantTell() {
        phone.keepDownloaded(file("plan.txt", "plan".toByteArray()))
        val device = Shared.device(app)!!
        Shared.writeDevice(app, com.hushos.core.DeviceMemory(com.hushos.core.randomBytes(32u), device.bundle))
        newProcess()
        assertFalse(Offline.isKnown(app))
        assertEquals(emptyList<Offline.Entry>(), Offline.entries(app))
        Shared.writeDevice(app, com.hushos.core.DeviceMemory(device.deviceKey, device.bundle))
        assertEquals(mapOf("plan.txt" to "plan"), opens())
    }

    /*
     * The kept key is missing or damaged, and the last kept file's removal was cut short once it was written down: the next start
     * finishes it, and files are kept again. Fails if the card it left holds up a new key for ever.
     */
    @Test
    fun aRemovalCutShortHoldsUpNoNewKey() {
        val row = file("plan.txt", "plan".toByteArray())
        for (damaged in listOf(false, true)) {
            fresh()
            phone.keepDownloaded(row)
            val key = File(kept, "kept-key")
            if (damaged) key.writeText("[]") else assertTrue(key.delete())
            newProcess()
            assertThrows(IOException::class.java) { phone.startKept() }
            val gone = Offline.unopened(app).unnamed.single()
            assertThrows(Stopped::class.java) { stepping({ if (it == "delete card") throw Stopped() }) { Offline.forget(app, gone) } }
            assertTrue("card" in files())
            newProcess()
            phone.startKept()
            assertEquals(listOf("kept-key", "list"), files())
            phone.keepDownloaded(row)
            assertEquals(mapOf("plan.txt" to "plan"), opens())
        }
    }

    /*
     * A newer version came down and a stop left it unnamed: the next refresh names it, fetching nothing, and the older one goes.
     * Fails if the file that is here is taken for the one that is kept, so that both stay and the old one opens.
     */
    @Test
    fun aNewerVersionThatIsHereAlreadyIsRecorded() {
        val row = file("plan.txt", "one".toByteArray())
        phone.keepDownloaded(row)
        server.newVersion(row.id, "two".toByteArray())
        phone.sync()
        phone.beforeKeptRecorded = { throw Stopped() }
        assertThrows(Stopped::class.java) { phone.refreshOffline(listOf(row.id)) }
        phone.beforeKeptRecorded = null
        assertEquals(mapOf("plan.txt" to "one") to 2, opens() to files().count { it == "card" })
        val fetched = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { _, path -> if ("store/objects" in path) fetched.incrementAndGet() }
        assertEquals(emptyMap<String, Exception>(), phone.refreshOffline(listOf(row.id)))
        server.beforeAnswer = null
        assertEquals(mapOf("plan.txt" to "two") to 1, opens() to files().count { it == "card" })
        assertEquals(0, fetched.get())
        // Where it came from is written down with it: no question for want of that.
        assertEquals(false, Offline.entries(app).single().byLink)
    }

    /* A stop left a sealed one beside a file that is still readable, and the file is renamed before the next start: that is no comparison, so it stays readable until there was one. */
    @Test
    fun aRenameTakesNoCopyUncompared() {
        val row = file("plan.txt")
        val file = keepReadable(app, row, "before".toByteArray())
        assertThrows(Stopped::class.java) { stepping({ if (it == "write list" && "card" in files()) throw Stopped() }, ::start) }
        file.writeText("behind")
        newProcess()
        Offline.remember(app, row.copy(metadata = row.metadata.copy(name = "Plans.txt")))
        assertEquals(listOf("Plans.txt" to false) to true, Offline.entries(app).map { it.name to it.sealed } to file.exists())
        start()
        assertEquals(mapOf("Plans.txt" to "behind") to false, opens() to file.exists())
    }

    /*
     * An earlier version put a file under the name it had then, and called what was still coming down that name and `.part`. A file
     * that is itself called so is found after a rename all the same; an unfinished one is no file. Where no length tells the two
     * apart, neither is opened or deleted.
     */
    @Test
    fun aFileCalledPartIsAFile() {
        val row = file("report.part", "the report".toByteArray())
        val file = keepReadable(app, row, "the report".toByteArray())
        fun rename(size: Long?) = KeptLists.change(app) { list -> list.copy(entries = list.entries.map { it.copy(name = "Report.txt", size = size) }) }
        rename(null)
        phone.sealKept()
        assertEquals(true to mapOf<String, String?>("Report.txt" to null), file.exists() to opens())
        rename(row.size)
        assertEquals(mapOf("Report.txt" to "the report"), opens())
        file.writeText("the rep")
        assertFalse(Offline.isHere(app, entry(row)))
        file.writeText("the report")
        start()
        assertEquals(mapOf("Report.txt" to "the report") to false, opens() to offline.exists())
    }

    /* A folder the disk doesn't let anyone look into isn't one without a file: all of it stays. */
    @Test
    fun aFolderThatCantBeLookedIntoStays() {
        val version = keepReadable(app, file("plan.txt", "plan".toByteArray()), "plan".toByteArray()).parentFile!!
        val left = File(offline, "left").apply { writeText("left") }
        locked(version) {
            start()
            assertTrue(left.exists())
        }
        start()
        assertEquals(mapOf("plan.txt" to "plan") to false, opens() to offline.exists())
    }

    /* The disk doesn't give a file back: it isn't deleted, and is fetched again as one that is missing. Another beside it is sealed. */
    @Test
    fun aFileThatCantBeReadStaysAndIsAskedForAgain() {
        val row = file("plan.txt", "plan".toByteArray())
        val file = keepReadable(app, row, "plan".toByteArray())
        keepReadable(app, file("other.txt"), "other".toByteArray())
        assertTrue(Offline.isHere(app, entry(row)))
        locked(file) {
            assertEquals(setOf(row.id), start())
            assertTrue(file.exists())
            assertFalse(Offline.isHere(app, entry(row)) || Offline.isHere(app, phone.keepKey(row), row))
            assertEquals(mapOf("other.txt" to true, "plan.txt" to false), Offline.entries(app).associate { it.name to it.sealed })
            // Come down again: sealed, and the one that couldn't be read goes.
            assertEquals(emptyMap<String, Exception>(), phone.refreshOffline(listOf(row.id)))
            assertTrue(entry(row).sealed && Offline.isHere(app, entry(row)))
            assertFalse(file.exists())
        }
        start()
        assertFalse(offline.exists())
        assertEquals(mapOf("plan.txt" to "plan", "other.txt" to "other"), opens())
    }

    /* The app's files as another process of it finds them: its preferences couldn't be read, and look empty. */
    private inner class Unread : ContextWrapper(app) {
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String, mode: Int): android.content.SharedPreferences = app.getSharedPreferences(if (name == "offline") "offline-unread" else name, mode)
    }

    /*
     * Files whose list isn't here are nobody's: shown to nobody, not taken for the item this account has of the same id and version,
     * and gone with the folder. A list that is here and can't be read isn't a missing one: then nothing is begun and nothing goes,
     * and once it can be read all of it opens. Fails if a file is found by where it is, or if a disk that doesn't answer costs one.
     */
    @Test
    fun filesWithoutAListAreNobodys() {
        val row = file("plan.txt", "plan".toByteArray())
        val key = phone.keepKey(row)
        for (unread in listOf("none", "preferences", "folders")) {
            fresh()
            val file = keepReadable(app, row, "plan".toByteArray())
            val entry = entry(row)
            Offline.rememberFolder(app, phone.resolve(server.root))
            val context = if (unread == "preferences") Unread() else app
            val vault = if (unread == "preferences") Vault.fromShared(context)!! else phone
            if (unread == "none") Offline.dropClearLists(app)
            val shut = if (unread == "folders") File(offline, "folders.json").also { assertTrue(it.setReadable(false)) } else null
            newProcess()
            assertEquals(unread, emptyList<Offline.Entry>(), Offline.entries(context))
            assertFalse(unread, Offline.isHere(context, entry) || Offline.isHere(context, key, row))
            assertNull(unread, vault.keptCopy(row))
            assertThrows(unread, IOException::class.java) { Offline.remember(context, row) }
            assertEquals(unread, unread == "none", Offline.isKnown(context))
            if (unread == "none") {
                phone.sealKept()
                assertFalse(offline.exists())
                assertEquals(emptyList<Offline.Entry>(), Offline.entries(app))
                continue
            }
            repeat(2) { assertThrows(unread, IOException::class.java) { vault.sealKept() } }
            assertFalse("begun without it", "list" in files())
            shut?.setReadable(true)
            newProcess()
            assertTrue(file.exists())
            assertEquals(mapOf("plan.txt" to "plan"), opens())
            phone.sealKept()
            assertEquals(mapOf("plan.txt" to "plan") to 1, opens() to Offline.folders(app).size)
            assertFalse(offline.exists())
        }
    }

    /* A list that is there and is none any more is lost: what it named isn't kept, and isn't said to be. */
    @Test
    fun aListThatIsNoListIsLost() {
        val row = file("plan.txt", "plan".toByteArray())
        keepReadable(app, row, "plan".toByteArray())
        app.getSharedPreferences("offline", 0).edit().putString("entries", "[{").commit()
        newProcess()
        assertEquals(emptyList<Offline.Entry>() to true, Offline.entries(app) to Offline.isKnown(app))
        start()
        assertEquals(emptyList<Offline.Entry>() to listOf("kept-key", "list"), Offline.entries(app) to files())
        assertFalse(offline.exists() || Offline.isHere(app, phone.keepKey(row), row))
    }

    /* The old folder goes only once nothing says that a file of this account's is in it, and with all that no entry names; what a removal noted stays. */
    @Test
    fun theFolderStaysWhileItIsntCertain() {
        val mine = file("mine.txt", "mine".toByteArray())
        val plan = file("plan.txt", "plan".toByteArray())
        for (what in listOf("the lists in clear", "the sealed list", "an entry", "what is owed")) {
            fresh()
            phone.startKept()
            phone.keepDownloaded(mine)
            val nobodys = File(offline, "${UUID.randomUUID()}/${UUID.randomUUID()}/nobodys.txt").apply { parentFile!!.mkdirs(); writeText("theirs") }
            val list = File(kept, "list")
            val good = list.readBytes()
            when (what) {
                "the lists in clear" -> File(offline, "failures.json").writeText("[]")
                "the sealed list" -> list.writeBytes(ByteArray(good.size))
                // From before its drive was recorded: it can't be sealed yet.
                "an entry" -> { keepReadable(app, plan, "plan".toByteArray()); KeptLists.change(app) { all -> all.copy(entries = all.entries.map { if (it.id == plan.id) it.copy(workspaceId = null) else it }) } }
                else -> File(app.filesDir, KeptOwed.NAME).writeText("")
            }
            val store = KeptStore(kept, phone.api.session.userId)
            val key = KeptLists.sealed(app)!!.key
            newProcess()
            runCatching { KeptReadable.seal(app, store, key) }
            assertTrue(what, nobodys.exists())
            when (what) {
                "the lists in clear" -> Offline.dropClearLists(app)
                "the sealed list" -> list.writeBytes(good)
                "an entry" -> Offline.forget(app, entry(plan).key)
                else -> File(app.filesDir, KeptOwed.NAME).delete()
            }
            File(offline, "removed.json").writeText("[]")
            newProcess()
            KeptReadable.seal(app, store, key)
            assertEquals(what, listOf("removed.json"), offline.list()!!.toList())
            assertEquals(what, mapOf("mine.txt" to "mine"), opens())
        }
    }

    /* A share's file and an own one of one id and version lay in one place: the bytes may be either's, so neither is opened from there. */
    @Test
    fun aPathTwoDrivesClaimIsNobodys() {
        val row = file("plan.txt", "plan".toByteArray())
        val file = keepReadable(app, row, "whose".toByteArray())
        val theirs = entry(row).copy(workspaceId = UUID.randomUUID().toString())
        KeptLists.change(app) { it.copy(entries = it.entries + theirs) }
        newProcess()
        assertEquals(2, Offline.entries(app).size)
        assertTrue(Offline.entries(app).none { Offline.isHere(app, it) || Offline.bytes(app, it) != null })
        // Nor once one of the two is removed.
        assertTrue(Offline.forget(app, theirs.key))
        newProcess()
        assertNull(phone.keptCopy(row))
        start()
        assertFalse(file.exists())
        phone.refreshOffline(listOf(row.id))
        assertEquals(mapOf("plan.txt" to "plan"), opens())
    }

    /*
     * The copy a sealed file is opened from is no longer there once the app starts again, and is made anew from the sealed one;
     * this process's own stays. Fails if a file opened once stays readable on the phone.
     */
    @Test
    fun theCopyASealedFileIsOpenedFromGoesAtTheNextStart() {
        val row = file("plan.txt", "plan".toByteArray())
        keepReadable(app, row, "plan".toByteArray())
        start()
        fun opened() = runBlocking { phone.openedCopy(entry(row))!!.file }
        val copy = opened()
        val picked = listOf("files/${row.id}/v", "links/${row.id}/v/plan.txt").map { File(app.cacheDir, it).apply { parentFile!!.mkdirs(); writeText("plan") } }
        assertTrue(picked.all { it.setLastModified(copy.lastModified()) })
        DecryptedCopies.dropOpened(app.cacheDir, since = copy.lastModified())
        assertTrue(copy.exists() && picked.all { it.exists() })
        DecryptedCopies.dropOpened(app.cacheDir, since = copy.lastModified() + 1)
        assertFalse(copy.exists() || picked.any { it.exists() })
        val anew = opened()
        assertEquals("plan", anew.readText())
        // Written before the clock was set back.
        assertTrue(anew.setLastModified(System.currentTimeMillis() + 3_600_000))
        DecryptedCopies.dropOpened(app.cacheDir, since = 0)
        assertFalse(anew.exists())
    }

    private val place get() = File(app.cacheDir, "opened/a/v")
    private fun CopyUse.made(text: String = "plan") = also { runBlocking { whole { copy -> copy.write { copy.file.parentFile!!.mkdirs(); copy.file.writeText(text) } } } }

    /*
     * A copy goes with the last that has it, and never sooner; one another app was given stays, for whoever opens it again too. Fails if
     * one of two takes it from under the other, if a given one goes, if another version or name is taken for the same, or if a kept file
     * that is read where it is kept goes.
     */
    @Test
    fun aCopyGoesWithTheLastThatHasIt() {
        for (version in listOf(place, File(app.cacheDir, "links/b/v"))) {
            val reader = DecryptedCopies.use(version, "one.txt").made()
            val notice = DecryptedCopies.use(app.cacheDir, reader.file.relativeTo(app.cacheDir).path.split("/"))!!
            notice.close(); notice.close()
            assertTrue(reader.file.exists())
            reader.close()
            assertEquals(emptyList<String>(), version.list().orEmpty().toList())
        }
        val sent = DecryptedCopies.use(place, "sent.txt").made().apply { given(); close() }.file
        val again = DecryptedCopies.use(place, "sent.txt")
        assertEquals(sent, again.file)
        again.close()
        assertTrue(sent.exists())
        for (other in listOf(DecryptedCopies.use(place, "renamed.txt"), DecryptedCopies.use(File(app.cacheDir, "opened/a/w"), "sent.txt"))) other.use { assertNotEquals(sent, it.file) }
        assertEquals(null, DecryptedCopies.use(app.cacheDir, listOf("offline", "c", "v", "kept.txt")))
    }

    /*
     * Many open and close the same file at once. Fails if somebody is given a copy that is just going, so that it isn't there while they
     * have it, or if anything is left once all are done.
     */
    @Test
    fun nobodyIsGivenACopyThatIsGoing() {
        val missed = java.util.concurrent.atomic.AtomicInteger()
        List(4) { Thread { repeat(500) { runCatching { DecryptedCopies.use(place, "one.txt").made().use { if (it.file.readText() != "plan") missed.incrementAndGet() } }.onFailure { missed.incrementAndGet() } } }.apply { start() } }.forEach { it.join() }
        assertEquals(0, missed.get())
        assertEquals(emptyList<String>(), place.list().orEmpty().toList())
    }

    /*
     * Two wait for one download. Fails if the one who asked first takes it along as they go, if what broke it off is told to one of them
     * only, or if it writes on once nobody waits.
     */
    @Test
    fun aDownloadIsItsCopysAndNotWhoeversAskedFirst() = runBlocking(Dispatchers.Default) {
        var broken = CompletableDeferred<Unit>()
        val began = CompletableDeferred<Unit>()
        val stopped = CompletableDeferred<Throwable?>()
        val (first, second, third) = List(3) { DecryptedCopies.use(place, "long.txt") }
        suspend fun wait(use: CopyUse) = runCatching { use.whole { copy -> began.complete(Unit); broken.await(); copy.write { } } }
        val one = launch { wait(first) }
        began.await()
        val others = listOf(second, third).map { async { wait(it) } }
        one.cancelAndJoin(); first.close()
        repeat(20) { delay(5) }
        assertTrue(others.none { it.isCompleted })
        broken.completeExceptionally(IOException("cut off"))
        assertEquals(listOf("cut off", "cut off"), others.map { it.await().exceptionOrNull()?.message })
        third.close()

        broken = CompletableDeferred()
        val writing = CompletableDeferred<Unit>()
        val last = launch {
            second.whole { copy ->
                copy.write { copy.file.parentFile!!.mkdirs(); File(copy.file.path + ".part").writeText("pl") }
                writing.complete(Unit)
                withContext(NonCancellable) { broken.await(); stopped.complete(runCatching { copy.write { copy.file.parentFile!!.mkdirs(); copy.file.writeText("plan") } }.exceptionOrNull()) }
            }
        }
        writing.await()
        last.cancelAndJoin(); second.close()
        broken.complete(Unit)
        assertTrue(stopped.await() is com.hushos.app.data.vault.SessionEnded)
        assertEquals(emptyList<String>(), place.list().orEmpty().toList())
    }

    /*
     * A download broke off, is tried again, and that is called off. Fails if the next try starts from nothing, or if the one called off
     * comes down all the same.
     */
    @Test
    fun aRetryThatIsCalledOffEndsTheDownloadThatBrokeOff() = runBlocking(Dispatchers.Default) {
        val first = DecryptedCopies.use(place, "long.txt")
        assertTrue(runCatching { first.whole { copy -> copy.write { copy.file.parentFile!!.mkdirs(); File(copy.file.path + ".part").writeText("pl") }; throw IOException("cut off") } }.isFailure)
        DecryptedCopies.brokeOff(first); first.close()
        val again = DecryptedCopies.use(place, "long.txt")
        assertEquals("pl", File(again.file.path + ".part").readText())
        val began = CompletableDeferred<Unit>()
        val go = CompletableDeferred<Unit>()
        val retry = launch { again.whole { began.complete(Unit); go.await() } }
        began.await()
        retry.cancelAndJoin(); again.close()
        assertEquals(emptyList<String>(), place.list().orEmpty().toList())
    }

    /*
     * The app lock ends every copy there was. Fails if what a download still wrote after it stays, or if the next open joins one from
     * before it: one still on a page, one another app was given, or one that was still coming down and can never be whole.
     */
    @Test
    fun nobodyHasACopyAfterTheLock() {
        val page = DecryptedCopies.use(place, "one.txt").made()
        val sent = DecryptedCopies.use(place, "sent.txt").made().apply { given() }
        val link = File(app.cacheDir, "links/b/v")
        val download = DecryptedCopies.use(link, "two.txt")
        DecryptedCopies.dropAll(app.cacheDir)
        assertEquals(List(3) { false }, listOf(page, sent, download).map { it.stands })
        assertThrows(com.hushos.app.data.vault.SessionEnded::class.java) { download.made() }
        assertEquals(emptyList<File>(), listOf("opened", "links").flatMap { name -> File(app.cacheDir, name).walk().filter { it.isFile } })
        for ((version, before) in listOf(place to page, place to sent, link to download)) {
            val later = DecryptedCopies.use(version, before.file.name).made("anew")
            assertNotEquals(before.file, later.file)
            before.close()
            assertEquals("anew", later.file.readText())
            later.close()
            assertFalse(later.file.exists())
        }
    }

    /* One this process makes while the older ones are gone through isn't from the future. Fails if the time is asked once, before the walk. */
    @Test
    fun aCopyMadeDuringTheClearingStays() {
        val made = listOf("opened/a/v/one.txt" to 1_000_000L, "files/b/v/two.txt" to 9_000_000L).map { (path, at) ->
            File(app.cacheDir, path).apply { parentFile!!.mkdirs(); writeText("plan"); assertTrue(setLastModified(at)) }
        }
        var clock = 0L
        DecryptedCopies.dropOpened(app.cacheDir, since = 0) { clock += 5_000_000; clock }
        assertEquals(listOf(true, true), made.map { it.exists() })
    }

    /* What a given-up keep left unfinished: a part in each of these versions' folders. */
    private fun part(place: KeptPlace) = KeptLists.sealed(app)!!.store.partial(place, contentNew(place.workspaceId, 4uL, 0u)).also { it.writeText("x") }

    /*
     * A keep of one file is given up, from its job and from its failed row: only its own part goes, not another file's, nor that
     * of the same id in another drive, nor one another keep is writing to. Fails if a keep that doesn't say which stands for all.
     */
    @Test
    fun aKeepGivenUpTakesNoPartOfAnother() {
        phone.startKept()
        fun place(drive: String, node: String) = KeptPlace.of(drive, node, UUID.randomUUID().toString())!!
        val drive = UUID.randomUUID().toString()
        val mine = place(drive, UUID.randomUUID().toString())
        val others = listOf(place(drive, UUID.randomUUID().toString()), place(UUID.randomUUID().toString(), mine.nodeId)).map(::part)
        val queued = TransferQueue.keepRequest(mine.nodeId, folder = false, shareRoot = null, workspaceId = drive)
        val row = FailedTransfer("row", TransferQueue.KEEP, "plan.txt", "The transfer failed.", 0, node = mine.nodeId, workspace = drive)
        FailedTransfers.of(app).record(row)
        for (keep in listOf(TransferQueue.GivenUp.of(queued.tags), TransferQueue.GivenUp.of(FailedTransfers.of(app).all().single()))) {
            val part = part(mine)
            KeptLists.whileComing(mine) { TransferQueue.dropCutOff(app, keep!!) }
            assertTrue(part.exists())
            TransferQueue.dropCutOff(app, keep!!)
            assertEquals(listOf(false, true, true), (listOf(part) + others).map { it.exists() })
        }
        // Queued by an earlier HushOS, without its drive.
        assertNull(TransferQueue.GivenUp.of(row.copy(workspace = null)))
    }

    /*
     * Cancelled while a piece is coming: its job ends only after that piece, and the app has cleared its row from the queue by
     * then. Its part goes all the same, with the cancel or with the job. A job the phone only stopped still has its row, and goes
     * on from its part. Fails if a cancel is known by its row alone.
     */
    @Test
    fun aCancelledKeepsPartGoesThoughItsRowIsCleared() {
        androidx.work.testing.WorkManagerTestInitHelper.initializeTestWorkManager(app)
        val queue = androidx.work.WorkManager.getInstance(app)
        val row = file("plan.txt")
        fun request() = TransferQueue.keepRequest(row.id, folder = false, shareRoot = null, session = TransferQueue.accountTag(Shared.session(app)!!), workspaceId = row.node.workspaceId)
        // The cleared one first: a job that finds the other's part would have nothing left to fetch, so nothing to be stopped at.
        for (cleared in listOf(true, false)) {
            val request = request()
            if (!cleared) queue.enqueue(request).result.get()
            val worker = androidx.work.testing.TestListenableWorkerBuilder<com.hushos.app.data.KeepWorker>(app).setId(request.id)
                .setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
            server.storeStatus = { _, _ -> worker.stop(androidx.work.WorkInfo.STOP_REASON_CANCELLED_BY_APP); null }
            runBlocking { worker.doWork() }
            server.storeStatus = null
            assertEquals("cleared: $cleared", if (cleared) 0 else 1, parts().size)
        }
        // The cancel itself, of a job that waits for its next try.
        val waiting = request().also { queue.enqueue(it).result.get() }
        part(KeptPlace.of(row.node.workspaceId, row.id, row.node.currentVersion!!.id)!!)
        val cleared = java.util.concurrent.CountDownLatch(1)
        TransferQueue.cleanups.execute { cleared.await() }
        val cancelled = TransferQueue.cancel(app, waiting.id, null)
        try { queue.pruneWork().result.get() } finally { cleared.countDown() }
        cancelled.get()
        assertNull(queue.getWorkInfoById(waiting.id).get())
        assertEquals(emptyList<File>(), parts())
    }

    /* A folder's keep doesn't say which file it was at: what is unfinished in its drive goes, but not a file's whose own row can still be tried again. */
    @Test
    fun aFoldersKeepGivenUpTakesWhatNothingElseWants() {
        androidx.work.testing.WorkManagerTestInitHelper.initializeTestWorkManager(app)
        phone.startKept()
        val drive = UUID.randomUUID().toString()
        fun place(at: String = drive) = KeptPlace.of(at, UUID.randomUUID().toString(), UUID.randomUUID().toString())!!
        val (itsOwn, waiting, coming) = List(3) { place() }
        val parts = listOf(itsOwn, waiting, coming, place(UUID.randomUUID().toString())).map(::part)
        FailedTransfers.of(app).record(FailedTransfer("row", TransferQueue.KEEP, "plan.txt", "The transfer failed.", 0, node = waiting.nodeId, workspace = drive))
        val keep = TransferQueue.GivenUp.of(TransferQueue.keepRequest(UUID.randomUUID().toString(), folder = true, shareRoot = null, workspaceId = drive).tags)!!
        KeptLists.whileComing(coming) { TransferQueue.dropCutOff(app, keep) }
        assertEquals(listOf(false, true, true, true), parts.map { it.exists() })
    }

    /* A newer version that nothing records goes while the readable one is here, and stays where that is lost: then it is all there is of a kept file. */
    @Test
    fun aNewerVersionGoesOnlyBesideTheReadableOne() {
        val row = file("plan.txt", "new".toByteArray())
        for (lost in listOf(false, true)) {
            fresh()
            val file = keepReadable(app, row, "before".toByteArray())
            phone.startKept()
            val old = entry(row).copy(versionId = UUID.randomUUID().toString())
            KeptLists.change(app) { it.copy(entries = listOf(old)) }
            val moved = File(KeptReadable.version(app, old)!!, "plan.txt").apply { parentFile!!.mkdirs() }
            if (lost) file.delete() else assertTrue(file.renameTo(moved))
            val store = KeptLists.sealed(app)!!
            val place = KeptPlace.of(row.node.workspaceId, row.id, row.node.currentVersion!!.id)!!
            // As far as a keep whose record was refused.
            stepping({ if (it == "write list") throw IOException() }) { assertThrows(Exception::class.java) { phone.keepDownloaded(row) } }
            assertEquals(lost, store.store.has(place))
            assertEquals(listOf(old), Offline.entries(app))
        }
    }

    /* No connection while the settings key is asked for: the keep waits for one, whoever's words the failure came in. */
    @Test
    fun aKeepWithoutAConnectionWaitsForOne() {
        server.close()
        assertThrows(Unreachable::class.java) { phone.startKept() }
    }

    /* A whole copy that has no room says that, and leaves nothing of it behind. */
    @Test
    fun aCopyWithoutRoomSaysSo() {
        val row = file("plan.txt", "plan".toByteArray())
        keepReadable(app, row, "plan".toByteArray())
        start()
        assertThrows(PhoneFull::class.java) { runBlocking { phone.openedCopy(entry(row)) { 3 } } }
        assertEquals(emptyList<File>(), File(app.cacheDir, "opened").walk().filter { it.isFile }.toList())
        assertEquals("plan", runBlocking { phone.openedCopy(entry(row)) { 4 } }!!.file.readText())
    }

    /* What is open or on its way to another app is held or a copy of its own, and stays there as the file is sealed. */
    @Test
    fun aFileHandedOnOutlivesItsSealing(): Unit = runBlocking {
        val zip = java.io.ByteArrayOutputStream().also { out -> java.util.zip.ZipOutputStream(out).use { it.putNextEntry(java.util.zip.ZipEntry("in.txt")); it.write("inside".toByteArray()); it.closeEntry() } }.toByteArray()
        val row = file("plan.zip", zip)
        val file = keepReadable(app, row, zip)
        val entry = entry(row)
        val opened = phone.openedCopy(entry)!!.file
        val sent = File(app.cacheDir, "sent.zip")
        assertTrue(phone.copyKept(phone.keptCopy(row), sent, row.node.workspaceId))
        val archive = phone.openKeptArchive(entry)
        start()
        assertFalse(file.exists())
        for (copy in listOf(opened, sent)) assertTrue(zip.contentEquals(copy.readBytes()))
        assertEquals("inside", archive.preview(0u, 100).decodeToString())
        // Asked for by the entry as it was before.
        assertTrue(Offline.isHere(app, entry))
        assertEquals(opened, phone.openedCopy(entry)?.file)
        archive.close()
    }

    /* While the last account's files still have to go, what this one lets go of is noted for as long as the app runs, and nothing of it is kept meanwhile. */
    @Test
    fun aFamilyLetGoOfWhileFilesAreOwedStaysLetGoOf() {
        val group = UUID.randomUUID().toString()
        val theirs = File(offline, "${UUID.randomUUID()}/${UUID.randomUUID()}/theirs.txt").apply { parentFile!!.mkdirs(); writeText("left") }
        assertTrue(theirs.parentFile!!.setWritable(false))
        assertTrue(Offline.clear(app) && KeptOwed.stands(app.filesDir))
        val session = phone.api.session
        KeptRemovals.note(app, session.userId, phone.ledgerGeneration, group, null, "Home", tell = false)
        assertTrue(KeptRemovals.covers(app, group, null))
        assertFalse("written among the last account's", File(offline, "removals.json").exists())
        assertTrue(theirs.parentFile!!.setWritable(true))
        Offline.dropOwed(app)
        assertFalse(offline.exists() || KeptOwed.stands(app.filesDir))
        assertTrue(KeptRemovals.covers(app, group, null))
        KeptRemovals.finish(app, session.userId, phone.ledgerGeneration)
        assertFalse(KeptRemovals.covers(app, group, null))
    }
}
