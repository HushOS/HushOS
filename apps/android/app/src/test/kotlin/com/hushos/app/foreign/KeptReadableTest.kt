package com.hushos.app.foreign

import android.content.Context
import android.content.ContextWrapper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.DecryptedCopies
import com.hushos.app.data.drive.KeptLists
import com.hushos.app.data.drive.KeptOwed
import com.hushos.app.data.drive.KeptReadable
import com.hushos.app.data.drive.KeptRemovals
import com.hushos.app.data.drive.KeptStore
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.PhoneFull
import com.hushos.app.data.drive.Shared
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
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.openKeptArchive
import kotlinx.coroutines.runBlocking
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
        val before = Offline.entries(app)
        val words = opens()
        assertEquals(rows.associate { (row, text) -> row.name to text } + ("family.txt" to "family"), words)

        val steps = mutableListOf<String>()
        assertEquals(emptySet<String>(), stepping({ steps += it }, ::start))
        assertEquals(words, opens())
        assertFalse(offline.exists())
        assertNull(Offline.clearLists(app))
        assertEquals(before.map { it.copy(sealed = true) }.toSet(), Offline.entries(app).toSet())
        // Once as they were taken over, once as they were sealed: not once for each.
        assertEquals(2, steps.count { it == "write list" })
        for (entry in Offline.entries(app)) {
            val sealed = String(File(Offline.sealedFolder(app, entry), "object").readBytes(), Charsets.ISO_8859_1)
            for (word in listOf("alone", "share", "family", "abcab")) assertFalse(word in sealed)
        }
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
        assertEquals(file, runBlocking { phone.openedCopy(Offline.entries(app).single()) { room } })
        room += 4
        assertNotEquals(file, runBlocking { phone.openedCopy(Offline.entries(app).single()) { room } })
        KeptReadable.seal(app, store, KeptLists.sealed(app)!!.key)
        assertFalse(file.exists())
        assertEquals(mapOf("plan.txt" to "plan"), opens())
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
        fun opened() = runBlocking { phone.openedCopy(entry(row))!! }
        val copy = opened()
        val picked = File(app.cacheDir, "files/${row.id}/v").apply { parentFile!!.mkdirs(); writeText("plan") }
        assertTrue(picked.setLastModified(copy.lastModified()))
        DecryptedCopies.dropOpened(app.cacheDir, since = copy.lastModified())
        assertTrue(copy.exists() && picked.exists())
        DecryptedCopies.dropOpened(app.cacheDir, since = copy.lastModified() + 1)
        assertFalse(copy.exists() || picked.exists())
        assertEquals("plan", opened().readText())
        // Written before the clock was set back.
        assertTrue(copy.setLastModified(System.currentTimeMillis() + 3_600_000))
        DecryptedCopies.dropOpened(app.cacheDir, since = 0)
        assertFalse(copy.exists())
    }

    /* A whole copy that has no room says that, and leaves nothing of it behind. */
    @Test
    fun aCopyWithoutRoomSaysSo() {
        val row = file("plan.txt", "plan".toByteArray())
        keepReadable(app, row, "plan".toByteArray())
        start()
        assertThrows(PhoneFull::class.java) { runBlocking { phone.openedCopy(entry(row)) { 3 } } }
        assertEquals(emptyList<File>(), File(app.cacheDir, "opened").walk().filter { it.isFile }.toList())
        assertEquals("plan", runBlocking { phone.openedCopy(entry(row)) { 4 } }!!.readText())
    }

    /* What is open or on its way to another app is held or a copy of its own, and stays there as the file is sealed. */
    @Test
    fun aFileHandedOnOutlivesItsSealing(): Unit = runBlocking {
        val zip = java.io.ByteArrayOutputStream().also { out -> java.util.zip.ZipOutputStream(out).use { it.putNextEntry(java.util.zip.ZipEntry("in.txt")); it.write("inside".toByteArray()); it.closeEntry() } }.toByteArray()
        val row = file("plan.zip", zip)
        val file = keepReadable(app, row, zip)
        val entry = entry(row)
        val opened = phone.openedCopy(entry)!!
        val sent = File(app.cacheDir, "sent.zip")
        assertTrue(phone.copyKept(phone.keptCopy(row), sent, row.node.workspaceId))
        val archive = phone.openKeptArchive(entry)
        start()
        assertFalse(file.exists())
        for (copy in listOf(opened, sent)) assertTrue(zip.contentEquals(copy.readBytes()))
        assertEquals("inside", archive.preview(0u, 100).decodeToString())
        // Asked for by the entry as it was before.
        assertTrue(Offline.isHere(app, entry))
        assertEquals(opened, phone.openedCopy(entry))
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
