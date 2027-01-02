package com.hushos.app.data.families

import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.KeepWorker
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.FamilyKeeps
import com.hushos.app.data.drive.KeptLists
import com.hushos.app.data.drive.KeptOwed
import com.hushos.app.data.drive.KeptReadable
import com.hushos.app.data.drive.KeptRemovals
import com.hushos.app.data.drive.KeptUnsure
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.StillKept
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.bytes
import com.hushos.app.data.drive.copyKept
import com.hushos.app.data.drive.everything
import com.hushos.app.data.drive.familyFileStale
import com.hushos.app.data.drive.familyFolderStale
import com.hushos.app.data.drive.indexAreas
import com.hushos.app.data.drive.keepKey
import com.hushos.app.data.drive.keepReadable
import com.hushos.app.data.drive.keptCopy
import com.hushos.app.data.drive.mayJudge
import com.hushos.app.data.drive.openedCopy
import com.hushos.app.data.drive.sealedFolder
import com.hushos.app.data.drive.sync
import com.hushos.app.data.drive.versionFolder
import com.hushos.app.data.drive.familyStanding
import com.hushos.app.data.drive.FamilyStanding
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.FailedTransfer
import com.hushos.app.data.transfers.FailedTransfers
import com.hushos.app.data.transfers.JobNames
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.keptAdmits
import com.hushos.app.data.vault.keptMayLeave
import com.hushos.app.ui.viewers.ViewerRead
import com.hushos.app.ui.viewers.ViewerRefused
import com.hushos.app.ui.viewers.ViewerTooLarge
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * Keep on this phone for family folders (FamilyKeeps, Offline.Family) through the real Vault, GroupsApi and the core's area
 * ledger against FakeDrive: what is kept from a family is the family's, comes down only once the family was accepted, stays
 * through a check that got no answer or was refused, and leaves the phone, records and bytes, with the family.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyKeepsTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val app get() = RuntimeEnvironment.getApplication()
    private val place get() = TransferQueue.Family(family.groupId, family.workspaceId)
    private val areas get() = mapOf(family.workspaceId to family.groupId)

    @Before
    fun signIn() {
        freshMirror()
        FamilyFixture.signIn(server, "family-keeps-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        // A kept file is only this account's to keep.
        AccountStore.of(app).adopt(Shared.session(app)!!.userId)
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build())
    }

    @After
    fun close() {
        server.beforeAnswer = null
        FamilyKeeps.afterRead = null
        Resumable.pause = Thread::sleep
        KeptRemovals.beforeWrite = null
        KeptRemovals.afterListed = null
        KeptRemovals.clear()
        TransferQueue.beforeKeepsEnd = null
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /* The cleanup a start began in the background, done. */
    private fun cleaned(vault: Vault): Vault = vault.also { KeptRemovals.last?.get(10, TimeUnit.SECONDS) }

    /* A vault as the app, the Files app or a job makes one: the session's, with a ledger of its own. */
    private fun vault(): Vault = Vault.fromShared(app)!!

    /* The app as it is after its first pass: its drive's catalogue, the family accepted, its folder's feed read. */
    private fun appVault(): Vault = vault().also {
        it.buildCatalogue()
        assertTrue(it.families.sync(family.summary) is FamilyState.Accepted)
        it.indexAreas(areas)
    }

    private fun keep(id: String, folder: Boolean = false, vault: Vault = vault()) { FamilyKeeps.run(vault, place, id, folder) { _, _, _ -> } }

    /* What is applied, not committed, never reaches the disk. */
    private class Late(private val editor: android.content.SharedPreferences.Editor) : android.content.SharedPreferences.Editor by editor {
        override fun putString(key: String, value: String?) = apply { editor.putString(key, value) }
        override fun remove(key: String) = apply { editor.remove(key) }
        override fun commit() = editor.commit()
        override fun apply() {}
    }

    private val shareKey = { id: String -> Offline.Key(id, family.workspaceId) }
    /* What a process holds of the removals is gone with it: the next one has what is on disk. */
    private fun newProcess() { KeptRemovals.clear(); KeptLists.clear() }

    /* The process killed, as a test can: nothing after it runs (no catch). */
    private class Killed : Error()

    private fun entry(id: String) = Offline.entries(app).firstOrNull { it.id == id }
    private fun text(id: String) = Offline.bytes(app, entry(id)!!)?.decodeToString()
    /* Every kept file on the disk, whatever the records say. */
    private fun bytes(): List<String> = Offline.everything(app)
    /* Everything sealed that is of the family. */
    private fun sealedFamily() = File(app.filesDir, "kept/family/${family.groupId}")

    /* This account's own file and folder, and one Grace shares, kept beside the family's. */
    private fun keepOthers(): Set<String> {
        val notes = server.file(server.root, "Notes.txt", "mine".toByteArray())
        val taxes = server.folder(server.root, "Taxes")
        val bill = server.file(taxes, "Bill.txt", "also mine".toByteArray())
        val plan = server.file(server.graceRoot, "Plan.txt", "grace's".toByteArray())
        server.shareWithMe(plan)
        server.pinGrace()
        val vault = vault()
        vault.buildCatalogue()
        vault.keepDownloaded(vault.resolve(notes))
        vault.keepFolder(vault.resolve(taxes))
        vault.keepDownloaded(vault.mountShares().single().root!!)
        return setOf(notes, bill, plan)
    }

    /*
     * A job with the app closed keeps a file and a folder of the family folder: recorded as the family's, with its name for
     * the notice, the bytes under the family's own folder. Fails if a keep goes through this account's own path (it would
     * not open), or is recorded as nobody's family.
     */
    @Test
    fun aJobKeepsAFamilysFileAndFolderAsTheFamilys() {
        val trips = server.folder(family.rootId, "Trips")
        val rome = server.file(server.folder(trips, "Italy"), "Rome.txt", "rome".toByteArray())
        keep(family.fileId)
        keep(trips, folder = true)
        assertEquals("marker-family", text(family.fileId))
        assertEquals("rome", text(rome))
        for (id in listOf(family.fileId, rome)) {
            assertEquals(Offline.Family(family.groupId, "Lindqvist family"), entry(id)!!.family)
            assertEquals(family.workspaceId, entry(id)!!.workspaceId)
            assertTrue(Offline.sealedFolder(app, entry(id)!!).path.startsWith(File(sealedFamily(), family.workspaceId.lowercase()).path))
        }
        assertNull(entry(family.fileId)!!.via)
        assertEquals(trips, entry(rome)!!.via)
        val folder = Offline.folders(app).single()
        assertEquals(Triple(trips, family.workspaceId, family.groupId), Triple(folder.id, folder.workspaceId, folder.family?.groupId))
    }

    /*
     * Removed by a manager, found by the background check or the app: the family's kept files, folder records and bytes go;
     * this account's own and a share's stay; the person is told once, until it is read. Fails if a wipe leaves a kept copy.
     */
    @Test
    fun aRemovalTakesWhatWasKeptFromTheFamilyAndNothingElse() {
        val others = keepOthers()
        val trips = server.folder(family.rootId, "Trips")
        server.file(trips, "Rome.txt", "rome".toByteArray())
        keep(family.fileId)
        keep(trips, folder = true)
        family.notMember = true
        family.listed = false
        val (_, gone) = vault().families.listReconciling()
        assertEquals(listOf(FamilyState.Wiped), gone.map { it.state })
        assertEquals(others, Offline.entries(app).map { it.id }.toSet())
        assertEquals(listOf("Taxes"), Offline.folders(app).map { it.name })
        assertEquals(listOf("also mine", "grace's", "mine"), bytes())
        assertFalse(Offline.familyFolder(app, family.groupId)!!.exists() || sealedFamily().exists())
        val notice = Offline.removed(app).single()
        assertEquals("2 files and folders were removed from this phone: you’re no longer in Lindqvist family.", notice.words)
        Offline.dropRemoved(app, notice.id)
        vault().families.listReconciling()
        assertEquals(emptyList<Offline.Removed>(), Offline.removed(app))
    }

    /* A version from before files were sealed, that a stop left readable beside the sealed one: nothing opens it, and it goes with the old folder. */
    @Test
    fun aReadableVersionAStopLeftGoes() {
        val trips = server.folder(family.rootId, "Trips")
        val rome = server.file(trips, "Rome.txt", "rome".toByteArray())
        for (way in listOf("start", "file", "folder")) {
            keep(trips, folder = true)
            val entry = entry(rome)!!
            assertTrue(entry.sealed)
            for ((version, text) in listOf(java.util.UUID.randomUUID().toString() to "before", entry.versionId to "same"))
                File(Offline.versionFolder(app, entry.key, version)!!, "Rome.txt").run { parentFile!!.mkdirs(); writeText(text) }
            when (way) {
                "start" -> newProcess()
                "file" -> Offline.forget(app, entry.key)
                else -> Offline.forgetFolder(app, Offline.folders(app).single().key)
            }
            assertEquals(way, if (way == "start") "rome" else null, Offline.entries(app).singleOrNull()?.let { text(it.id) })
            vault().sealKept()
            assertEquals(way, if (way == "start") listOf("rome") else emptyList(), bytes())
        }
    }

    /*
     * The sealed list is lost, and the lists in clear went into it before: it is put together from what is sealed. What was still
     * readable has nothing to say whose it is, or whether it was removed: it isn't kept any more, and goes with the old folder.
     */
    @Test
    fun aLostListTakesBackOnlyWhatIsSealed() {
        val rome = server.file(family.rootId, "Rome.txt", "rome".toByteArray())
        val early = server.file(server.root, "early.txt", "early".toByteArray())
        val phone = appVault()
        keepReadable(app, phone.resolve(early), "early".toByteArray())
        keepReadable(app, phone.item(family.workspaceId, rome)!!, "rome".toByteArray(), Offline.Family(family.groupId, "Lindqvist family"))
        keep(family.fileId)
        assertEquals(listOf(false, false, true), listOf(early, rome, family.fileId).map { entry(it)!!.sealed })
        assertTrue(File(app.filesDir, "kept/list").delete())
        newProcess()
        val next = vault()
        next.startKept()
        assertEquals(listOf(family.fileId to "marker-family"), Offline.entries(app).map { it.id to text(it.id) })
        assertFalse(phone.isHereNow(early))
        next.sealKept()
        assertEquals(listOf("marker-family"), bytes())
    }

    /*
     * A start under the update's screen: what a stop left off the list is found again, and nothing is asked of a server that
     * refuses this version. Fails if a file kept here stays unseen until the update, or if a request goes out.
     */
    @Test
    fun whatIsKeptIsFoundAgainWithoutTheServer() {
        keep(family.fileId)
        assertTrue(File(app.filesDir, "kept/list").delete())
        newProcess()
        val phone = vault()
        server.requests.clear()
        phone.startKept(asking = false)
        assertEquals(listOf(family.fileId to "marker-family"), Offline.entries(app).map { it.id to text(it.id) })
        // Nothing kept here yet: the key waits for a start that may ask.
        Offline.clear(app)
        newProcess()
        assertThrows(com.hushos.app.data.drive.Unreachable::class.java) { phone.startKept(asking = false) }
        assertEquals(emptyList<String>(), server.requests.toList())
        phone.startKept()
        assertTrue("one that may ask didn't", server.requests.isNotEmpty())
    }

    private fun Vault.isHereNow(id: String) = resolve(id).let { Offline.isHere(app, keepKey(it), it) || keptCopy(it) != null }

    /*
     * The last account couldn't delete a file it had kept, one this account has too. This one is shown none of it, nor is it
     * opened for this account, and nothing is begun until it can go; then this account keeps its own. The same where the disk
     * doesn't even say what is in the folder. Fails if the other's is on this one's list, or opens as this one's.
     */
    @Test
    fun whatTheAccountBeforeLeftNeverComesOnTheList() {
        val mine = server.file(server.root, "mine.txt", "mine".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        val row = phone.resolve(mine)
        val key = Offline.Key(mine, row.node.workspaceId)
        for (locked in listOf<(File, Boolean) -> Boolean>(File::setWritable, File::setReadable)) {
            keepReadable(app, row, "theirs".toByteArray())
            val version = Offline.versionFolder(app, key, row.node.currentVersion!!.id)!!
            File(app.filesDir, "offline/removed.json").writeText("""[{"id":"1","family":null,"name":"Tax return.pdf","count":1}]""")
            assertTrue(locked(version, false))
            assertTrue("the sign-out waits for it", Offline.clear(app))
            assertThrows(KeptUnsure::class.java) { phone.startKept() }
            assertEquals(emptyList<Offline.Entry>(), Offline.entries(app))
            assertFalse(Offline.isKnown(app))
            assertNull(phone.keptCopy(row))
            Offline.dropOwed(app)
            assertTrue(KeptOwed.stands(app.filesDir))

            assertTrue(locked(version, true))
            phone.startKept()
            assertFalse(version.exists() || KeptOwed.stands(app.filesDir))
            phone.keepDownloaded(row)
            assertEquals(listOf(mine) to listOf("mine"), Offline.entries(app).map { it.id } to bytes())
            Offline.clear(app)
        }
    }

    /* What the last account had to be told of a family's files, still on the disk, names one: it is not this account's to read. */
    @Test
    fun aNoticeOfTheAccountBeforeIsNotShown() {
        val offline = File(app.filesDir, "offline")
        // Not even to be listed, in the second: it isn't gone for that.
        for (locked in listOf<(File, Boolean) -> Boolean>(File::setWritable, File::setReadable)) {
            offline.mkdirs()
            File(offline, "removed.json").writeText("""[{"id":"1","family":null,"name":"Tax return.pdf","count":1}]""")
            assertEquals(1, Offline.removed(app).size)
            assertTrue(locked(offline, false))
            try {
                assertTrue(Offline.clear(app))
                assertTrue(KeptOwed.stands(app.filesDir))
                assertEquals(emptyList<Offline.Removed>(), Offline.removed(app))
            } finally { assertTrue(locked(offline, true)) }
            Offline.dropOwed(app)
            assertFalse(offline.exists() || KeptOwed.stands(app.filesDir))
        }
    }

    /*
     * The one look finds something owed and waits for the other, which is through with it and keeps a file before it lets go of
     * the lists. Fails if the one that waited doesn't ask again: it would take the new file for the last account's.
     */
    @Test
    fun aRetryThatWaitedTakesNothingKeptMeanwhile() {
        val mine = server.file(server.root, "mine.txt", "mine".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        val row = phone.resolve(mine)
        val theirs = File(app.filesDir, "offline/${UUID.randomUUID()}/${UUID.randomUUID()}/theirs.txt").apply { parentFile!!.mkdirs(); writeText("left") }
        assertTrue(theirs.parentFile!!.setWritable(false))
        assertTrue(Offline.clear(app) && KeptOwed.stands(app.filesDir))
        assertTrue(theirs.parentFile!!.setWritable(true))
        val other = Thread { Offline.dropOwed(app) }
        KeptOwed.looked = {
            KeptOwed.looked = null
            other.start()
            // It has asked, and waits for the lists.
            Thread.sleep(500)
        }
        try {
            synchronized(com.hushos.app.data.drive.FamilyCopies.LOCK) {
                Offline.dropOwed(app)
                phone.keepDownloaded(row)
            }
        } finally { KeptOwed.looked = null }
        other.join(30_000)
        assertFalse(theirs.exists() || KeptOwed.stands(app.filesDir))
        assertEquals(listOf(mine) to listOf("mine"), Offline.entries(app).map { it.id } to bytes())
    }

    /*
     * What the last account left is tried again by two looks at the same moment, and this account keeps a file as soon as one of
     * them is through. Fails if the other goes on deleting then: it would take the new file.
     */
    @Test
    fun aKeepAsWhatWasLeftIsTriedAgainStays() {
        val mine = server.file(server.root, "mine.txt", "mine".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        val row = phone.resolve(mine)
        val theirs = File(app.filesDir, "offline/${UUID.randomUUID()}/${UUID.randomUUID()}/theirs.txt").apply { parentFile!!.mkdirs(); writeText("left") }
        assertTrue(theirs.parentFile!!.setWritable(false))
        assertTrue(Offline.clear(app) && KeptOwed.stands(app.filesDir))
        assertTrue(theirs.parentFile!!.setWritable(true))
        var failure: Throwable? = null
        val other = Thread { failure = runCatching { Offline.dropOwed(app); phone.keepDownloaded(row) }.exceptionOrNull() }
        KeptOwed.looked = {
            KeptOwed.looked = null
            other.start()
            // Held back by the lock, or through already: either way this one goes on after two seconds.
            other.join(2000)
        }
        try { Offline.dropOwed(app) } finally { KeptOwed.looked = null }
        other.join(30_000)
        assertNull(failure)
        assertFalse(theirs.exists() || KeptOwed.stands(app.filesDir))
        assertEquals(listOf(mine) to listOf("mine"), Offline.entries(app).map { it.id } to bytes())
    }

    /* Before anything is kept sealed: a folder that went with its files is said to be gone. */
    @Test
    fun aFolderOfReadableFilesIsGoneOnceTheyAre() {
        val trip = server.folder(server.root, "Trip")
        val rome = server.file(trip, "Rome.txt", "rome".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        keepReadable(app, phone.resolve(rome), "rome".toByteArray(), via = trip)
        Offline.rememberFolder(app, phone.resolve(trip))
        assertTrue(Offline.forgetFolder(app, Offline.folders(app).single().key))
        assertEquals(emptyList<String>(), bytes())
    }

    /*
     * Kept early, without a word of its drive, and now in a newer version: one entry, and the older one is gone. The same where
     * a start finds the newer one. Fails if the two are taken for two files.
     */
    @Test
    fun aFileKeptEarlyIsReplacedByItsNewerVersion() {
        val mine = server.file(server.root, "mine.txt", "one".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        for (found in listOf(false, true)) {
            Offline.forget(app, Offline.Key(mine, null))
            val row = phone.resolve(mine)
            keepReadable(app, row, "older".toByteArray())
            phone.startKept()
            KeptLists.change(app) { list -> list.copy(entries = list.entries.map { it.copy(workspaceId = null) }) }
            val early = entry(mine)!!
            server.newVersion(mine, "newer".toByteArray())
            phone.sync()
            phone.keepDownloaded(phone.resolve(mine))
            if (found) {
                // As a stop before the list named it leaves it.
                KeptLists.change(app) { it.copy(entries = listOf(early)) }
                File(Offline.versionFolder(app, early.key, early.versionId)!!, "mine.txt").run { parentFile!!.mkdirs(); writeText("older") }
                newProcess()
                phone.sealKept()
            }
            assertEquals("found: $found", listOf(mine to true), Offline.entries(app).map { it.id to it.sealed })
            assertEquals(listOf("newer"), bytes())
        }
    }

    /*
     * What a start finds that can't be opened here is said until the person removes it, one of a later HushOS apart, and Remove
     * takes that and no other version. Fails if it is hidden, if a good file goes with it, or if one kept anew is still said to be shut.
     */
    @Test
    fun whatDoesntOpenIsSaidAndGoesByItself() {
        val rome = server.file(family.rootId, "Rome.txt", "rome".toByteArray())
        keep(family.fileId)
        keep(rome)
        val (first, second) = entry(family.fileId)!! to entry(rome)!!
        val (later, broken) = Offline.sealedFolder(app, first) to Offline.sealedFolder(app, second)
        // Its card says another version: it opens nowhere else, and no list names it.
        val stray = File(broken.parentFile, java.util.UUID.randomUUID().toString())
        assertTrue(broken.copyRecursively(stray))
        File(later, "card").run { writeBytes(readBytes().also { it[0] = 3 }) }
        File(broken, "card").run { writeBytes(readBytes().also { it[9] = it[9].toInt().inv().toByte() }) }
        newProcess()
        vault().startKept()
        val shut = Offline.unopened(app)
        assertEquals(listOf(true, false), listOf(first, second).map(shut::isNewer))
        assertEquals(listOf(1 to false), shut.unnamed.map { it.count to it.newer })
        assertTrue(Offline.forget(app, shut.unnamed.single()))
        assertEquals(listOf(false, true, true), listOf(stray, later, broken).map(File::exists))
        assertEquals(setOf(family.fileId, rome), Offline.entries(app).map { it.id }.toSet())

        assertTrue(Offline.forget(app, second.key))
        keep(rome)
        assertEquals(listOf(true, null), listOf(first, entry(rome)!!).map(Offline.unopened(app)::isNewer))
        assertTrue(Offline.forget(app, first.key))
        assertFalse(later.exists())
        assertEquals(Offline.Unopened(), Offline.unopened(app))
    }

    /*
     * The kept key is gone or damaged: everything here is said to be shut, and stays with the key as it is. Once the person has
     * removed it, files are kept again. Fails if nothing is shown, or if this phone never keeps a file again.
     */
    @Test
    fun whereTheKeyDoesntOpenRemoveIsTheWayOut() {
        val file = File(app.filesDir, "kept/kept-key")
        val rome = server.file(family.rootId, "Rome.txt", "rome".toByteArray())
        for (key in listOf(null, "damaged")) {
            keep(family.fileId)
            keep(rome)
            if (key == null) assertTrue(file.delete()) else file.writeText(key)
            newProcess()
            val phone = vault()
            repeat(2) { assertThrows(KeptUnsure::class.java) { phone.startKept() } }
            assertEquals(key, file.takeIf(File::exists)?.readText())
            val shut = Offline.unopened(app)
            assertEquals(emptyList<Offline.Entry>() to listOf(2), Offline.entries(app) to shut.unnamed.map { it.count })
            assertTrue(Offline.forget(app, shut.unnamed.single()))
            assertFalse(sealedFamily().exists())
            assertEquals(Offline.Unopened(), Offline.unopened(app))

            phone.startKept()
            keep(rome)
            assertEquals("rome", text(rome))
        }
    }

    /* A sealed file is removed while the list can't be told: it is still here and still on the list, and isn't said to be gone. */
    @Test
    fun aSealedFileIsntSaidToBeGoneWhileTheListCannotBeTold() {
        keep(family.fileId)
        val kept = entry(family.fileId)!!
        val list = File(app.filesDir, "kept/list")
        val good = list.readBytes()
        list.writeBytes(ByteArray(good.size))
        newProcess()
        assertFalse(Offline.forget(app, kept.key))
        list.writeBytes(good)
        newProcess()
        assertEquals(listOf(kept) to listOf("marker-family"), Offline.entries(app) to bytes())
    }

    /*
     * A keep of a file's newer version failed, while nothing can say that the older one, still readable, is kept, since the list
     * doesn't open: that one stays, and is there again with the list.
     */
    @Test
    fun aFailedKeepTakesNothingWhileTheListCannotBeTold() {
        val mine = server.file(server.root, "mine.txt", "one".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        phone.startKept()
        keepReadable(app, phone.resolve(mine), "older".toByteArray())
        val entry = entry(mine)!!
        val list = File(app.filesDir, "kept/list")
        val good = list.readBytes()
        list.writeBytes(ByteArray(200))
        newProcess()
        assertEquals(emptyList<Offline.Entry>() to false, Offline.entries(app) to Offline.isKnown(app))
        Offline.dropUnrecorded(app, entry.key, java.util.UUID.randomUUID().toString())
        // Its entry can't go with it: nor does the file.
        assertFalse(Offline.forget(app, entry.key))
        assertEquals(listOf("older"), bytes())
        list.writeBytes(good)
        newProcess()
        assertEquals(listOf(entry) to "older", Offline.entries(app) to text(mine))
    }

    /* The names of what an ended share took. */
    private fun unshared(folders: List<Offline.Folder> = emptyList(), files: List<Offline.Entry> = emptyList()): List<String> =
        Offline.forgetUnshared(app, folders, files).run { this.folders.map { it.name } + this.files.map { it.name } }

    /*
     * The person removes a readable file, or its share ends, and its bytes can't go, as where a stop comes between: it isn't said
     * to be gone, but it is off the list at once and nothing opens it any more, not by its record nor by the item, and what is left
     * goes at the next start. Not while the list can't be told.
     */
    @Test
    fun whatARemovalLeftReadableGoesAtTheNextStart() {
        val plan = server.file(server.graceRoot, "Plan.txt", "plan".toByteArray())
        server.shareWithMe(plan)
        server.pinGrace()
        val phone = vault().also { it.buildCatalogue() }
        phone.startKept()
        val row = phone.mountShares().single().root!!
        for (unshared in listOf(false, true)) {
            val version = keepReadable(app, row, "older".toByteArray()).parentFile!!
            val entry = entry(plan)!!
            assertTrue(version.setWritable(false))
            if (unshared) assertEquals(emptyList<String>(), unshared(files = listOf(entry))) else assertFalse(Offline.forget(app, entry.key))
            assertEquals(emptyList<Offline.Entry>() to listOf("older"), Offline.entries(app) to bytes())
            assertFalse(Offline.isHere(app, entry) || Offline.isHere(app, entry.key, row))
            assertNull(KeptReadable.file(app, entry))
            assertNull(phone.keptCopy(row))
            assertThrows("back on the list", java.io.IOException::class.java) { Offline.remember(app, row) }

            assertTrue(version.setWritable(true))
            val list = File(app.filesDir, "kept/list")
            val good = list.readBytes()
            list.writeBytes(ByteArray(good.size))
            newProcess()
            KeptReadable.dropFolder(app)
            assertEquals(listOf("older"), bytes())
            list.writeBytes(good)
            newProcess()
            vault().sealKept()
            assertFalse(File(app.filesDir, "offline").exists())
        }
    }

    /* A removal whose list can't be changed is none: the file stays, on the list, now and after the next start. Fails if its bytes go first. */
    @Test
    fun aRemovalThatCantBeWrittenDownTakesNothing() {
        val mine = server.file(server.root, "mine.txt", "one".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        keepReadable(app, phone.resolve(mine), "older".toByteArray())
        phone.startKept()
        val entry = entry(mine)!!
        val folder = File(app.filesDir, "kept")
        assertTrue(folder.setWritable(false))
        assertFalse(Offline.forget(app, entry.key))
        assertTrue(folder.setWritable(true))
        assertEquals(listOf("older"), bytes())
        newProcess()
        vault().startKept()
        assertEquals(listOf(entry) to listOf("older"), Offline.entries(app) to bytes())
    }

    /*
     * A share ended: every version of a file sealed from it goes, one a stop left unnamed too. Not one that was kept anew since the
     * shares were asked for, nothing while the list can't be told, and nothing is said to be gone that couldn't be deleted.
     */
    @Test
    fun anEndedShareTakesEveryVersionButNothingKeptSince() {
        val (plan, letter, stuck) = listOf("Plan.txt", "Letter.txt", "Stuck.txt").map { name -> server.file(server.graceRoot, name, name.toByteArray()).also(server::shareWithMe) }
        server.pinGrace()
        val phone = vault().also { it.buildCatalogue() }
        fun keepShared(id: String) = phone.keepDownloaded(phone.mountShares().first { it.root?.id == id }.root!!)
        for (id in listOf(plan, letter, stuck)) keepShared(id)
        val kept = Offline.entries(app)
        server.newVersion(letter, "anew".toByteArray())
        keepShared(letter)
        val before = KeptLists.sealed(app)!!.list
        server.newVersion(plan, "newer".toByteArray())
        keepShared(plan)
        // As a stop before the list named it leaves it.
        KeptLists.change(app) { before }
        newProcess()
        fun objects() = File(app.filesDir, "kept").walk().count { it.name == "object" }
        fun ended() = unshared(files = kept)

        val list = File(app.filesDir, "kept/list")
        val good = list.readBytes()
        list.writeBytes(ByteArray(good.size))
        newProcess()
        assertEquals(emptyList<String>() to 3, ended() to objects())
        list.writeBytes(good)
        newProcess()
        assertEquals(listOf("Plan.txt"), unshared(files = kept.filter { it.id != stuck }))
        val folder = Offline.sealedFolder(app, entry(stuck)!!)
        assertTrue(folder.setWritable(false))
        assertEquals(emptyList<String>(), ended())
        assertFalse(Offline.forget(app, entry(stuck)!!.key))
        assertNotNull(entry(stuck))
        assertTrue(folder.setWritable(true))
        assertEquals(listOf("Stuck.txt"), ended())
        newProcess()
        vault().startKept()
        assertEquals(listOf(letter) to 1, Offline.entries(app).map { it.id } to objects())
        assertEquals("anew", text(letter))
    }

    /* A folder is removed and one of its files can't be: it is still kept, with that file, until both can go. */
    @Test
    fun aFolderWhoseFileCouldntGoIsStillKept() {
        val docs = server.folder(server.root, "Docs")
        val mine = server.file(docs, "mine.txt", "one".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        phone.keepFolder(phone.resolve(docs))
        val folder = Offline.folders(app).single()
        val sealed = Offline.sealedFolder(app, entry(mine)!!)
        assertTrue(sealed.setWritable(false))
        assertFalse(Offline.forgetFolder(app, folder.key))
        assertTrue(sealed.setWritable(true))
        assertEquals(listOf(docs) to listOf(mine), Offline.folders(app).map { it.id } to Offline.entries(app).map { it.id })
        Offline.forgetFolder(app, folder.key)
        assertEquals(emptyList<String>() to emptyList<String>(), Offline.folders(app).map { it.id } to Offline.entries(app).map { it.id })
        assertEquals(emptyList<String>(), bytes())
    }

    /*
     * A family's file went to the Trash and can't be deleted from this phone: its job tries a few times and ends, still saying it
     * is kept, and the app's next look at its families takes it. Fails if the job runs for ever, or if it says the file left.
     */
    @Test
    fun aJobWhoseFileCouldntGoEndsAndTheNextLookTakesIt() {
        var pauses = 0
        Resumable.pause = { pauses++ }
        keep(family.fileId)
        server.trash(family.fileId)
        val sealed = Offline.sealedFolder(app, entry(family.fileId)!!)
        assertTrue(sealed.setWritable(false))
        assertThrows(StillKept::class.java) { keep(family.fileId) }
        assertEquals(3, pauses)
        assertEquals(ListenableWorker.Result.success(), run(worker()))
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        assertNotNull(entry(family.fileId))
        assertTrue(sealed.setWritable(true))
        assertEquals(emptyMap<String, Exception>(), appVault().refreshOffline(listOf(family.fileId)))
        assertNull(entry(family.fileId))
        assertEquals(emptyList<String>(), bytes())
    }

    /*
     * The list of what is kept can't be told as a job finds its file or folder gone: it waits, however often, and judges it once
     * the list opens. Fails if the job says it left the phone, or that the item no longer exists.
     */
    @Test
    fun aJobSaysNothingLeftWhileTheListCannotBeTold() {
        val trips = server.folder(family.rootId, "Trips")
        server.file(trips, "Rome.txt", "rome".toByteArray())
        keep(trips, folder = true)
        keep(family.fileId)
        server.trash(trips)
        server.trash(family.fileId)
        val list = File(app.filesDir, "kept/list")
        val good = list.readBytes()
        FamilyKeeps.afterRead = { list.writeBytes(ByteArray(good.size)); newProcess() }
        repeat(4) {
            assertThrows(Unreachable::class.java) { keep(trips, folder = true) }
            assertThrows(Unreachable::class.java) { keep(family.fileId) }
        }
        assertEquals(ListenableWorker.Result.retry(), run(worker()))
        FamilyKeeps.afterRead = { list.writeBytes(good); newProcess() }
        assertFalse(FamilyKeeps.run(vault(), place, trips, folder = true) { _, _, _ -> })
        assertFalse(FamilyKeeps.run(vault(), place, family.fileId, folder = false) { _, _, _ -> })
        assertEquals(emptyList<String>(), bytes())
    }

    /* A folder goes with a file that couldn't be deleted: the folder isn't said to be gone either. */
    @Test
    fun aFolderIsntSaidToBeGoneWhileAFileOfItIsHere() {
        val trip = server.folder(server.root, "Trip")
        val rome = server.file(trip, "Rome.txt", "rome".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        val left = keepReadable(app, phone.resolve(rome), "left".toByteArray(), via = trip)
        Offline.rememberFolder(app, phone.resolve(trip))
        val folder = Offline.folders(app).single()
        assertTrue(left.parentFile!!.setWritable(false))
        assertEquals(emptyList<String>(), unshared(folders = listOf(folder)))
        assertEquals(listOf("left"), bytes())
        assertTrue(left.parentFile!!.setWritable(true))
    }

    /* The phone goes off right after a readable file was removed, before anything written late is on the disk: the file isn't on the list again. */
    @Test
    fun aPhoneThatGoesOffDoesntBringARemovedFileBack() {
        val mine = server.file(server.root, "mine.txt", "one".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        keepReadable(app, phone.resolve(mine), "older".toByteArray())
        val disk = app.getSharedPreferences("offline", 0)
        assertTrue(mine in disk.getString("entries", null)!!)
        val goingOff = object : android.content.ContextWrapper(app) {
            override fun getApplicationContext(): android.content.Context = this
            override fun getSharedPreferences(name: String, mode: Int) = object : android.content.SharedPreferences by app.getSharedPreferences(name, mode) {
                override fun edit() = Late(app.getSharedPreferences(name, mode).edit())
            }
        }
        assertTrue(Offline.forget(goingOff, entry(mine)!!.key))
        assertEquals(emptyList<String>(), bytes())
        assertFalse(mine in disk.getString("entries", null)!!)
    }

    private fun copy(vault: Vault, entry: Offline.Entry) = runBlocking { vault.openedCopy(entry)?.file }

    /*
     * A sealed file is handed on twice at once: the second waits for the first one's copy, and both get all of it. Two copies to
     * one place write nothing into each other either. Fails if a piece of one is in the other, or if what is read is replaced.
     */
    @Test
    fun aSealedFileHandedOnTwiceAtOnceIsWholeBothTimes() {
        val long = ByteArray(20 * 1024 * 1024) { (it / 1000).toByte() }
        val id = server.file(server.root, "Long.bin", long)
        val phone = vault().also { it.buildCatalogue() }
        phone.keepDownloaded(phone.resolve(id))
        val entry = entry(id)!!
        for (turns in listOf(true, false)) repeat(4) {
            val out = File(app.cacheDir, "opened/$id/${entry.versionId}/Long.bin")
            out.parentFile!!.deleteRecursively()
            val made = java.util.concurrent.ConcurrentLinkedQueue<Any?>()
            val start = CountDownLatch(1)
            val both = List(2) {
                Thread {
                    start.await()
                    if (it == 1) Thread.sleep(5)
                    val whole = runCatching { if (turns) copy(phone, entry) else out.takeIf { phone.copyKept(phone.keptCopy(phone.resolve(id)), it, entry.workspaceId) } }.getOrElse { it }
                    made += whole to (whole as? File)?.let { java.nio.file.Files.readAttributes(it.toPath(), java.nio.file.attribute.BasicFileAttributes::class.java).fileKey() }
                }.apply { start() }
            }
            start.countDown()
            both.forEach { it.join() }
            val answers = made.map { it as Pair<*, *> }
            val whole = answers.first().first as File
            assertEquals("turns: $turns", listOf<Any?>(whole, whole), answers.map { it.first })
            if (turns) assertEquals("made once", 1, answers.map { it.second }.toSet().size)
            assertTrue(long.contentEquals(whole.readBytes()))
            assertEquals(listOf("Long.bin"), whole.parentFile!!.list()!!.toList())
        }
    }

    /*
     * Another app takes only a file: a sealed keep is copied where the copies opened of its drive lie, so a share's go with the
     * share and a family's with the family. Damaged or removed, there is none.
     */
    @Test
    fun aSealedFileIsHandedOnFromItsOwnPlace() {
        val others = keepOthers()
        keep(family.fileId)
        val phone = appVault()
        val copies = Offline.entries(app).filter { it.id in others || it.id == family.fileId }.associate { it.name to copy(phone, it)!!.relativeTo(app.cacheDir).path }
        assertEquals(4, copies.size)
        for ((name, path) in copies) assertTrue("$name is in $path", path.startsWith(when (name) {
            "Plan.txt" -> "opened/share/"
            "Recipes.txt" -> "opened/family/${family.workspaceId}/"
            else -> "opened/${Offline.entries(app).first { it.name == name }.id}/"
        }))
        assertEquals("grace's", File(app.cacheDir, copies["Plan.txt"]!!).readText())

        val notes = Offline.entries(app).first { it.name == "Notes.txt" }
        File(app.cacheDir, copies["Notes.txt"]!!).delete()
        File(Offline.sealedFolder(app, notes), "object").run { writeBytes(readBytes().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 1).toByte() }) }
        assertNull(copy(phone, notes))
        assertTrue(Offline.forget(app, notes.key))
        assertNull(copy(phone, notes))

        // An own file's never lies with a share's, though nothing here has asked for the own drive yet; one that went is made again.
        val bill = Offline.entries(app).first { it.name == "Bill.txt" }
        assertTrue(File(app.cacheDir, copies["Bill.txt"]!!).delete())
        val again = copy(vault(), bill)!!
        assertTrue(again.path, again.startsWith(File(app.cacheDir, "opened/${bill.id}")))
        assertEquals("also mine", again.readText())
    }

    /*
     * A picture, text or table kept sealed is read for the viewer into memory, with nothing written; its own size decides. One
     * that doesn't open is read from the drive, but never for a page that is the kept copy's alone.
     */
    @Test
    fun theViewerReadsASealedFileIntoMemory() = runBlocking {
        val id = server.file(server.root, "mine.txt", "one".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        phone.keepDownloaded(phone.resolve(id))
        val row = phone.resolve(id)
        suspend fun read(heap: Long, keptOnly: Boolean) = ViewerRead.bytes(row, heap, phone.keptCopy(row), admitted = true, keptOnly = keptOnly, current = { it }) { "the drive's".toByteArray() }.decodeToString()
        assertEquals("one", read(1L shl 20, keptOnly = true))
        assertTrue(runCatching { read(3, keptOnly = true) }.exceptionOrNull() is ViewerTooLarge)
        assertFalse(File(app.cacheDir, "opened").exists())

        val damaged = phone.keptCopy(row)
        File(Offline.sealedFolder(app, entry(id)!!), "object").run { writeBytes(readBytes().also { it[0] = (it[0].toInt() xor 1).toByte() }) }
        suspend fun again(keptOnly: Boolean) = runCatching { ViewerRead.bytes(row, 1L shl 20, damaged, admitted = true, keptOnly = keptOnly, current = { it }) { "the drive's".toByteArray() }.decodeToString() }
        assertEquals("the drive's", again(keptOnly = false).getOrThrow())
        assertTrue(again(keptOnly = true).exceptionOrNull() is ViewerRefused)
    }

    /*
     * A folder is proven a family's while the list of what is kept can't be told: what was kept of it as a share's goes once it can.
     */
    @Test
    fun whatWasKeptAsAShareGoesOnceTheListCanBeTold() {
        val rome = server.file(family.rootId, "Rome.txt", "rome".toByteArray())
        val phone = appVault()
        keepReadable(app, phone.item(family.workspaceId, rome)!!, "rome".toByteArray())
        // Sealed by a session that doesn't know yet that the folder is a family's.
        phone.familyAreas.clear()
        phone.startKept()
        val list = File(app.filesDir, "kept/list")
        val good = list.readBytes()
        list.writeBytes(ByteArray(good.size))
        newProcess()
        val next = vault()
        assertTrue(next.families.sync(family.summary) is FamilyState.Accepted)
        assertFalse(Offline.isKnown(app))
        assertEquals(listOf("rome"), bytes())
        list.writeBytes(good)
        next.startKept()
        assertEquals(emptyList<String>() to emptyList<String>(), Offline.entries(app).map { it.id } to bytes())
    }

    /* A file is removed just as the lists in clear go into the sealed one: it stays gone. */
    @Test
    fun aFileRemovedAsTheListsAreSealedStaysGone() {
        val mine = server.file(server.root, "mine.txt", "one".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        keepReadable(app, phone.resolve(mine), "older".toByteArray())
        val key = entry(mine)!!.key
        val removal = Thread { Offline.forget(app, key) }
        KeptLists.begun = { if (removal.state == Thread.State.NEW) { removal.start(); removal.join(1000) } }
        try { phone.startKept() } finally { KeptLists.begun = {} }
        removal.join()
        assertEquals(emptyList<String>() to emptyList<String>(), Offline.entries(app).map { it.id } to bytes())
    }

    /*
     * A stop left a file's newer version before the list named it, and the person removes the file, still readable, before that
     * start's check has run. It stays gone, removed by itself or with its folder, and also where its drive was never recorded.
     */
    @Test
    fun aFileRemovedBeforeTheCheckOfAStopStaysGone() {
        val docs = server.folder(server.root, "Docs")
        val mine = server.file(docs, "mine.txt", "one".toByteArray())
        val phone = vault().also { it.buildCatalogue() }
        for (way in listOf("file", "folder", "early")) {
            keepReadable(app, phone.resolve(mine), "older".toByteArray(), via = docs.takeIf { way == "folder" })
            if (way == "folder") Offline.rememberFolder(app, phone.resolve(docs))
            phone.startKept()
            if (way == "early") KeptLists.change(app) { list -> list.copy(entries = list.entries.map { it.copy(workspaceId = null) }) }
            val before = KeptLists.sealed(app)!!.list
            val early = entry(mine)!!
            assertFalse(early.sealed)
            server.newVersion(mine, "newer".toByteArray())
            phone.sync()
            phone.keepDownloaded(phone.resolve(mine))
            // As a stop before the list named it leaves it.
            KeptLists.change(app) { before }
            File(Offline.versionFolder(app, early.key, early.versionId)!!, "mine.txt").run { parentFile!!.mkdirs(); writeText("older") }
            newProcess()
            assertEquals(way, listOf(mine to false), Offline.entries(app).map { it.id to it.sealed })

            if (way == "folder") Offline.forgetFolder(app, Offline.folders(app).single().key) else Offline.forget(app, early.key)
            newProcess()
            phone.startKept()
            assertEquals(way, emptyList<String>(), Offline.entries(app).map { it.id })
            assertEquals(way, emptyList<String>(), bytes())
        }
    }

    /* An early version kept files of one id in one folder, whoever shared them: one sealed since takes nothing of the other's. */
    @Test
    fun aReadableFileStaysBesideASealedOneOfItsId() {
        val mine = server.file(server.root, "mine.txt", "mine".toByteArray())
        vault().let { it.buildCatalogue(); it.keepDownloaded(it.resolve(mine)) }
        val sealed = entry(mine)!!
        val other = sealed.copy(workspaceId = java.util.UUID.randomUUID().toString(), versionId = java.util.UUID.randomUUID().toString(), sealed = false)
        val file = File(Offline.versionFolder(app, other.key, other.versionId)!!, "mine.txt")
        file.run { parentFile!!.mkdirs(); writeText("other") }
        KeptLists.change(app) { it.copy(entries = it.entries + other) }
        newProcess()
        vault().startKept()
        assertEquals(listOf("mine", "other"), bytes())
        assertTrue(Offline.forget(app, sealed.key))
        assertEquals(listOf("other"), bytes())
    }

    /* What another app is handed of a sealed file: all of it or nothing, and nothing once its folder was let go of. */
    @Test
    fun aSealedFileIsCopiedOutWholeOrNotAtAll() {
        val long = ByteArray(20 * 1024 * 1024) { (it / 1000).toByte() }
        val id = server.file(family.rootId, "Long.bin", long)
        keep(id)
        val phone = appVault()
        val ws = family.workspaceId
        val out = File(app.cacheDir, "handed/Long.bin")
        val row = phone.item(ws, id)!!
        val epoch = phone.familyEpoch(ws)
        assertTrue(phone.copyKept(phone.keptCopy(row), out, ws, epoch))
        assertTrue(long.contentEquals(out.readBytes()))
        out.delete()

        // Damage behind its first piece, which only the reading finds.
        java.io.RandomAccessFile(File(Offline.sealedFolder(app, entry(id)!!), "object"), "rw").use {
            it.seek(9L * 1024 * 1024)
            val byte = it.read()
            it.seek(9L * 1024 * 1024)
            it.write(byte xor 1)
        }
        assertFalse(phone.copyKept(phone.keptCopy(row)!!, out, ws, epoch))
        assertEquals(emptyList<String>(), out.parentFile!!.list()!!.toList())

        val kept = phone.keptCopy(row)
        phone.familyEpochs.compute(ws.lowercase()) { _, old -> ((old?.first ?: 0L) + 1) to com.hushos.app.data.families.FamilyWords.OPEN_AGAIN }
        assertThrows(FamilyFailure::class.java) { phone.copyKept(kept, out, ws, epoch) }
        assertEquals(emptyList<String>(), out.parentFile!!.list()!!.toList())
    }

    /*
     * The list of what is kept can't be opened as the family goes: the family's files go all the same, nobody else's do, and
     * the removal stays noted until the list names none of them. Fails if the files wait for the list, or if one that is read
     * again later names what is gone.
     */
    @Test
    fun aRemovalNeedsNoListThatOpensAndIsFinishedOnceOneDoes() {
        val others = keepOthers()
        keep(family.fileId)
        val list = File(app.filesDir, "kept/list")
        val good = list.readBytes()
        list.writeBytes(ByteArray(good.size))
        newProcess()
        family.notMember = true
        val first = vault()
        assertEquals(FamilyState.Wiped, first.families.sync(family.summary))
        assertFalse(sealedFamily().exists() || "set aside" in bytes())
        assertEquals(1, KeptRemovals.all(app).size)
        first.close()

        list.writeBytes(good)
        newProcess()
        server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") }
        cleaned(vault())
        assertEquals(others, Offline.entries(app).map { it.id }.toSet())
        assertEquals(listOf("also mine", "grace's", "mine"), bytes())
        assertEquals(emptyList<KeptRemovals.Removal>(), KeptRemovals.all(app))
    }

    /*
     * A name that is a path out of its folder, as only a changed client could have sealed it (the core refuses to seal one,
     * and opens it): the copy sits among the family's all the same, and goes with them. Fails if a name decides where bytes
     * land, past what the removal deletes.
     */
    @Test
    fun aFilesNameNeverPutsItsCopyPastTheRemoval() {
        val phone = appVault()
        val row = phone.item(family.workspaceId, family.fileId)!!
        phone.keepDownloaded(row.copy(metadata = row.metadata.copy(name = "../../../../../escaped.txt")))
        assertEquals("marker-family", text(family.fileId))
        assertEquals(listOf("marker-family"), bytes())
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.families.sync(family.summary))
        assertEquals(emptyList<File>(), app.filesDir.walkTopDown().filter { it.name.contains("escaped") }.toList())
    }

    /* The account leaves the phone as a keep is about to be recorded: no record, no bytes. Fails if it is written after the wipe. */
    @Test
    fun aKeepThatFinishesAfterASignOutLeavesNothing() {
        val job = vault()
        job.beforeKeptRecorded = { AccountStore.of(app).wipe(); AccountStore.of(app).adopt(Shared.session(app)!!.userId) }
        assertNotNull(runCatching { keep(family.fileId, vault = job) }.exceptionOrNull())
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
    }

    /* One thing kept is named in the notice; leaving from this phone deletes it and says nothing (the confirmation did). */
    @Test
    fun oneFileIsNamedAndALeaveSaysNothing() {
        keep(family.fileId)
        assertTrue(Offline.keepsOf(app, family.groupId))
        family.notMember = true
        assertEquals(FamilyState.Wiped, vault().families.sync(family.summary))
        assertEquals("“Recipes.txt” was removed from this phone: you’re no longer in Lindqvist family.", Offline.removed(app).single().words)
        Offline.dropRemoved(app, Offline.removed(app).single().id)

        family.notMember = false
        keep(family.fileId)
        val phone = vault()
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        assertTrue(phone.families.leave(family.groupId) is FamilySync.Leaving.Left)
        assertEquals(emptyList<Offline.Entry>(), Offline.entries(app))
        assertEquals(emptyList<String>(), bytes())
        assertEquals(emptyList<Offline.Removed>(), Offline.removed(app))
    }

    /*
     * No answer, a server error, and a family refused (shown differently): nothing kept leaves, the copy opens and may be
     * sent on as before, and nothing is refreshed until a check is accepted. Fails if a refusal's clear, or a job that
     * couldn't check the family, deletes a copy or takes another way to the bytes.
     */
    @Test
    fun aCheckThatGetsNoAnswerOrIsRefusedDeletesAndRefreshesNothing() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        keep(family.fileId)
        server.newVersion(family.fileId, "replaced".toByteArray())
        family.groupsFail = true
        assertThrows(Unreachable::class.java) { keep(family.fileId) }
        family.groupsFail = false
        family.rostersFail = true
        assertThrows(Unreachable::class.java) { keep(family.fileId) }
        family.rostersFail = false
        val phone = appVault()
        // Another history from roster 3 than the one accepted: a fork, so nothing of it opens here.
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        assertTrue(phone.families.sync(family.summary) is FamilyState.Fork)
        val refused = runCatching { keep(family.fileId) }.exceptionOrNull()
        assertTrue("$refused", refused is FamilyFailure && !FamilyUploads.removed(refused))
        phone.refreshOffline(listOf(family.fileId))
        assertEquals("marker-family", text(family.fileId))
        for (vault in listOf(phone, vault())) {
            assertTrue(vault.keptAdmits(family.workspaceId, family.fileId))
            assertTrue(vault.keptMayLeave(family.workspaceId, family.fileId))
        }
        // Accepted again: the copy follows the file.
        family.chain = listOf(family.r1, family.r2, family.r3)
        keep(family.fileId)
        assertEquals("replaced", text(family.fileId))
        assertEquals("the version before stayed", listOf("replaced"), bytes())
    }

    /* A keep held as its file's address is asked for, and what lets it go on. */
    private fun holdVersionUrl(): Pair<CountDownLatch, CountDownLatch> {
        val waiting = CountDownLatch(1)
        val release = CountDownLatch(1)
        var held = false
        server.beforeAnswer = { method, path ->
            if (!held && method == "GET" && path.startsWith("drive/versions/") && path.endsWith("/url")) {
                held = true
                waiting.countDown()
                release.await(10, TimeUnit.SECONDS)
            }
        }
        return waiting to release
    }

    /*
     * A keep still coming down as the app's check finds the removal, and one whose last byte landed before it: neither leaves
     * bytes or a record. Fails if a keep records without asking, under the wipe's lock, whether its family still stands.
     */
    @Test
    fun aKeepThatFinishesAfterTheWipeLeavesNothing() {
        val phone = appVault()
        fun remove() {
            family.notMember = true
            assertEquals(FamilyState.Wiped, phone.families.sync(family.summary))
        }
        val (waiting, release) = holdVersionUrl()
        var failure: Throwable? = null
        val late = kotlin.concurrent.thread { failure = runCatching { keep(family.fileId) }.exceptionOrNull() }
        assertTrue("the keep never asked for its address", waiting.await(10, TimeUnit.SECONDS))
        remove()
        release.countDown()
        late.join(10_000)
        assertTrue("$failure", failure?.let(FamilyUploads::removed) == true)
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())

        family.notMember = false
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        val job = vault()
        job.beforeKeptRecorded = { remove() }
        val recorded = runCatching { keep(family.fileId, vault = job) }.exceptionOrNull()
        assertTrue("$recorded", recorded?.let(FamilyUploads::removed) == true)
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
        assertEquals("a removal with nothing kept was announced", emptyList<Offline.Removed>(), Offline.removed(app))
    }

    /*
     * A new process whose device record of the family is gone proves its folder again: what was kept as the family's stays.
     * (A share's copy in the same folder goes: FamilySyncTest.aShareFileKeptOnThisPhoneGoesWhenItsFolderIsProven.) Fails if
     * the proof purges by workspace alone, or purges nothing of a share's beside it.
     */
    @Test
    fun aProofKeepsWhatWasKeptAsTheFamilysAndPurgesAShares() {
        keep(family.fileId)
        val shared = server.file(family.rootId, "Menu.txt", "from the share".toByteArray())
        server.shareWithMe(shared)
        server.pinGrace()
        val first = vault()
        FamilyRecords.of(app).delete(family.member.id, family.groupId)
        first.close()
        val second = vault()
        second.keepDownloaded(second.mountShares().single().root!!)
        assertNull(entry(shared)!!.family)
        assertTrue(second.families.sync(family.summary) is FamilyState.Accepted)
        assertNull("a share's copy outlived its folder becoming the family's", entry(shared))
        assertEquals("marker-family", text(family.fileId))
        assertEquals(listOf("marker-family"), bytes())
    }

    /*
     * Before that proof, the server shares the very file kept as the family's, and its folder, with this account: the share's
     * row never gets the family's copy, and what is kept of it is the share's own record and copy beside the family's, so
     * taking the share's off leaves the family's and the removal still takes exactly the family's. Fails if records are told
     * apart by the node's id alone, or a copy is handed to any row with its ids.
     */
    @Test
    fun aShareOfWhatIsKeptFromTheFamilyIsAnotherCopy() {
        val trips = server.folder(family.rootId, "Trips")
        val rome = server.file(trips, "Rome.txt", "rome".toByteArray())
        keep(family.fileId)
        keep(trips, folder = true)
        server.shareWithMe(family.fileId)
        server.shareWithMe(trips)
        server.pinGrace()
        val first = vault()
        FamilyRecords.of(app).delete(family.member.id, family.groupId)
        first.close()
        val second = vault()
        val mounts = second.mountShares().associate { it.root!!.id to it.root!! }
        val file = mounts.getValue(family.fileId)
        assertNull("a share's row was handed the family's copy", second.keptCopy(file))
        second.keepDownloaded(file)
        second.keepFolder(mounts.getValue(trips), shareRoot = trips)
        assertNotNull(second.keptCopy(file))
        assertEquals(listOf(null, family.groupId), Offline.folders(app).map { it.family?.groupId }.sortedBy { it.orEmpty() })
        assertEquals(4, Offline.entries(app).size)
        // The share stopped, then its file taken off the phone: the family's stay as they were.
        Offline.forgetFolder(app, shareKey(trips))
        Offline.forget(app, shareKey(family.fileId))
        assertEquals(setOf(family.fileId, rome), Offline.entries(app).map { it.id }.toSet())
        assertTrue(Offline.entries(app).all { it.family?.groupId == family.groupId })
        assertEquals(listOf("marker-family", "rome"), bytes())
        second.keepDownloaded(file)
        family.notMember = true
        family.listed = false
        // No device record is left to name the family: what is kept of it does.
        second.families.listReconciling()
        assertEquals(listOf(null), Offline.entries(app).map { it.family })
        assertEquals(emptyList<Offline.Folder>(), Offline.folders(app))
        assertEquals(listOf("marker-family"), bytes())
    }

    /*
     * The process dies once the removal is settled, before its copies are gone: the next start deletes them, with no network,
     * and says it once. Fails if a wipe cut short leaves copies until the server is asked again.
     */
    @Test
    fun aWipeCutShortIsFinishedAtTheNextStart() {
        keep(family.fileId)
        val first = vault()
        // The kept file can't be deleted as the removal runs: what a process killed there leaves.
        val version = Offline.sealedFolder(app, entry(family.fileId)!!)
        assertTrue(version.setWritable(false))
        family.notMember = true
        assertEquals(FamilyState.Wiped, first.families.sync(family.summary))
        assertEquals(emptyList<Offline.Entry>(), Offline.entries(app))
        assertEquals(listOf("set aside"), bytes())
        Offline.root(app).walkTopDown().filter { it.isDirectory }.forEach { it.setWritable(true) }
        first.close()
        server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") }
        cleaned(vault())
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
        assertEquals("the note of a finished removal stayed", emptyList<KeptRemovals.Removal>(), KeptRemovals.all(app))
        assertFalse(Offline.familyFolder(app, family.groupId)!!.exists() || sealedFamily().exists())
        assertEquals(listOf("“Recipes.txt” was removed from this phone: you’re no longer in Lindqvist family."), Offline.removed(app).map { it.words })
    }

    /*
     * Killed as the core is about to let go of the family: the removal is on disk already, nothing it covers is listed, nothing
     * new joins it, and the next start finishes it with no network. Fails if it is noted only once the core forgot the family.
     */
    @Test
    fun aRemovalIsNotedBeforeTheCoreForgetsTheFamily() {
        val trips = server.folder(family.rootId, "Trips")
        server.file(trips, "Rome.txt", "rome".toByteArray())
        keep(trips, folder = true)
        val first = vault()
        assertTrue(first.families.sync(family.summary) is FamilyState.Accepted)
        family.notMember = true
        var noted = emptyList<KeptRemovals.Removal>()
        first.families.beforeForget = { noted = KeptRemovals.all(app); throw Killed() }
        assertThrows(Killed::class.java) { first.families.sync(family.summary) }
        assertEquals(listOf(family.groupId), noted.map { it.groupId })
        assertEquals("what is being removed was still listed", emptyList<Offline.Folder>(), Offline.folders(app))
        first.close()
        newProcess()
        server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") }
        cleaned(vault())
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
        assertEquals(emptyList<Offline.Folder>(), Offline.folders(app))
        assertEquals(listOf("“Trips” was removed from this phone: you’re no longer in Lindqvist family."), Offline.removed(app).map { it.words })
    }

    /*
     * Nothing is kept from the family yet when it is let go of, and a job's first keep is recorded after the removal is noted,
     * before the folders' counts moved, with another vault's cleanup run in between: it leaves no record and no bytes, and
     * there is no notice, as nothing went. Fails if a removal is noted only when something is on disk, or its note goes before
     * the counts moved.
     */
    @Test
    fun aFirstKeepDuringARemovalLeavesNothing() {
        val job = appVault()
        val row = job.item(family.workspaceId, family.fileId)!!
        val phone = vault()
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        var late: Throwable? = null
        phone.families.beforeForget = {
            KeptRemovals.finish(app, job.api.session.userId, job.ledgerGeneration)
            late = runCatching { job.keepDownloaded(row) }.exceptionOrNull()
        }
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.families.sync(family.summary))
        assertTrue("$late", late is FamilyFailure)
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
        assertEquals(emptyList<Offline.Removed>() to emptyList<KeptRemovals.Removal>(), Offline.removed(app) to KeptRemovals.all(app))
    }

    /*
     * The disk takes no note: what was kept is out of the way before the core forgets the family, so a process dying right
     * there opens nothing at the next start, offline. When it can't be moved or deleted either, the core keeps the family and
     * the next check tries again. Fails if the core forgets on a note only this process has.
     */
    @Test
    fun aFullDiskNeverLeavesCopiesReadableOnceTheCoreForgets() {
        keep(family.fileId)
        val first = vault()
        assertTrue(first.families.sync(family.summary) is FamilyState.Accepted)
        KeptRemovals.beforeWrite = { throw java.io.IOException("No space left on device") }
        family.notMember = true
        var asked = 0
        val kept = File(Offline.sealedFolder(app, entry(family.fileId)!!), "object")
        val places = listOf(sealedFamily().parentFile!!, kept.parentFile!!)
        places.forEach { assertTrue(it.setWritable(false)) }
        first.families.beforeForget = { asked++ }
        val stuck = first.families.sync(family.summary)
        assertTrue("$stuck", stuck is FamilyState.Failed && stuck.removal)
        assertEquals("the core let go of a family whose copies stood", 0, asked)
        assertTrue(kept.isFile)

        places.forEach { assertTrue(it.setWritable(true)) }
        first.families.beforeForget = { throw Killed() }
        assertThrows(Killed::class.java) { first.families.sync(family.summary) }
        assertFalse("a copy still opens though nothing on disk says it goes", kept.exists())
        first.close()
        newProcess()
        KeptRemovals.beforeWrite = null
        server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") }
        cleaned(vault())
        assertEquals(emptyList<String>(), bytes())
        assertTrue(Offline.entries(app).none { Offline.isHere(app, it) })
    }

    /*
     * The list says accepted, not let in yet, and this phone has nothing of the family. The server still serves its member list, or gives no
     * answer: it waits. Its not-member is an end. Fails if somebody turned down waits for good, or a busy server ends it.
     */
    @Test
    fun somebodyTurnedDownWhileWaitingWaitsNoMore() {
        val phone = vault()
        val waiting = family.summary.copy(state = "accepted", roles = emptyList())
        assertEquals(FamilyState.Waiting, phone.families.sync(waiting))
        val plain = server.extraRoutes!!
        for (status in listOf(429, 503)) {
            server.extraRoutes = { method, segments, query, body ->
                if (segments.lastOrNull() == "rosters") status to org.json.JSONObject().put("message", "Try again in a moment.") else plain(method, segments, query, body)
            }
            assertEquals(FamilyState.Waiting, phone.families.sync(waiting))
        }
        server.extraRoutes = plain
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.families.sync(waiting))
    }

    /*
     * A refresh of version 2 came down and waits; a job keeps version 3 meanwhile, which takes version 2's bytes. The refresh
     * goes on: version 3 stays, recorded and readable. Fails if a keep
     * records, or deletes another version, without looking at what is kept by then.
     */
    @Test
    fun overlappingKeepsOfOneFileLeaveTheNewerReadable() {
        server.newVersion(family.fileId, "version 2".toByteArray())
        val phone = appVault()
        val old = phone.item(family.workspaceId, family.fileId)!!
        phone.beforeKeptRecorded = {
            phone.beforeKeptRecorded = null
            assertNotNull(phone.keptCopy(old))
            server.newVersion(family.fileId, "version 3".toByteArray())
            keep(family.fileId)
            assertNull(phone.keptCopy(old))
        }
        phone.keepDownloaded(old)
        assertEquals(server.node(family.fileId).version!!.id, entry(family.fileId)!!.versionId)
        assertEquals("version 3", text(family.fileId))
        assertEquals(listOf("version 3"), bytes())
    }

    /*
     * Two cleanups have the same note in hand: one finishes it, the person is back in the family and keeps the file again, and
     * then the other goes on. The new copy stays. Fails if a cleanup acts on the note as it was when it began.
     */
    @Test
    fun aLateCleanupNeverTakesWhatWasKeptAfterARejoin() {
        keep(family.fileId)
        val phone = vault()
        val user = phone.api.session.userId
        assertNotNull(KeptRemovals.note(app, user, phone.ledgerGeneration, family.groupId, null, null, tell = false))
        KeptRemovals.afterListed = {
            KeptRemovals.afterListed = null
            KeptRemovals.finish(app, user, phone.ledgerGeneration)
            assertEquals(emptyList<Offline.Entry>(), Offline.entries(app))
            keep(family.fileId)
        }
        KeptRemovals.finish(app, user, phone.ledgerGeneration)
        assertEquals("marker-family", text(family.fileId))
        assertEquals(listOf("marker-family"), bytes())
    }

    /*
     * A kept family folder follows its feed: what Sam replaces, adds, trashes, moves out, deletes for good or renames. The
     * app says its job has work, and the job leaves the phone with exactly what the folder holds. Fails if a file trashed or
     * moved out of it stays on the phone.
     */
    @Test
    fun aKeptFamilyFolderFollowsWhatHappensInIt() {
        val trips = server.folder(family.rootId, "Trips")
        val italy = server.folder(trips, "Italy")
        val rome = server.file(italy, "Rome.txt", "rome".toByteArray())
        val trashed = server.file(trips, "Trashed.txt", "trashed".toByteArray())
        val moved = server.file(italy, "Moved.txt", "moved".toByteArray())
        val deleted = server.file(trips, "Deleted.txt", "deleted".toByteArray())
        val inside = server.file(server.folder(trips, "Old"), "Old.txt", "in a trashed folder".toByteArray())
        val renamed = server.file(trips, "Before.txt", "renamed".toByteArray())
        val phone = appVault()
        keep(trips, folder = true)
        assertEquals(6, bytes().size)
        // The app's own reading, under the family's latest check, as its next pass has it.
        fun stale() = phone.indexAreas(areas).let { phone.familyFolderStale(Offline.folders(app).single { it.id == trips }) }
        assertFalse(stale())

        server.newVersion(rome, "rome, again".toByteArray())
        server.trash(trashed)
        server.moveAs(moved, family.rootId)
        server.bury(deleted)
        server.trash(server.node(inside).parentId!!)
        server.renameAs(renamed, "After.txt")
        val added = server.file(italy, "Pisa.txt", "pisa".toByteArray())
        assertTrue("the app saw no work for the folder's job", stale())
        // What left it is off the phone at once, before the job runs.
        assertEquals(setOf(rome, renamed), Offline.entries(app).map { it.id }.toSet())
        keep(trips, folder = true)
        assertEquals(setOf(rome, renamed, added), Offline.entries(app).map { it.id }.toSet())
        assertEquals(listOf("pisa", "renamed", "rome, again"), bytes())
        assertEquals("After.txt", entry(renamed)!!.name)
        assertFalse(stale())

        // The folder itself trashed: off the phone, its family folder still the family's.
        server.trash(trips)
        assertFalse(stale())
        assertEquals(emptyList<Offline.Folder>() to emptyList<String>(), Offline.folders(app) to bytes())
    }

    /*
     * A loose kept file follows its folder's feed as the app reads it: replaced, then trashed. One kept since the feed was
     * last read, and one whose row doesn't open yet, say nothing and stay. Fails if absence from an older reading is taken
     * for a deletion.
     */
    @Test
    fun aKeptFamilyFileFollowsItsFeedAndAbsenceFromAnOlderReadingProvesNothing() {
        val phone = appVault()
        val note = server.file(family.rootId, "Note.txt", "one".toByteArray())
        keep(note)
        phone.refreshOffline(listOf(note))
        assertEquals("a file kept since the feed was read was taken for deleted", "one", text(note))
        server.newVersion(note, "two".toByteArray())
        phone.indexAreas(areas)
        // Come down, and stopped before it was recorded: the older one still is the one that is kept, so the next look takes this up.
        phone.beforeKeptRecorded = { throw Unreachable() }
        assertEquals(setOf(note), phone.refreshOffline(listOf(note)).keys)
        phone.beforeKeptRecorded = null
        assertEquals("one", text(note))
        assertTrue(phone.familyFileStale(entry(note)!!))
        assertEquals(emptyMap<String, Exception>(), phone.refreshOffline(listOf(note)))
        assertEquals("two", text(note))
        assertFalse(phone.familyFileStale(entry(note)!!))
        server.trash(note)
        phone.indexAreas(areas)
        phone.refreshOffline(listOf(note))
        assertNull(entry(note))

        // In a folder the feed left out of this reading, one from the start: its row waits for the folder's key, and the copy with it.
        val trips = server.folder(family.rootId, "Trips")
        val rome = server.file(trips, "Rome.txt", "rome".toByteArray())
        keep(rome)
        phone.close()
        server.missedByFeed.add(trips)
        server.touch(family.rootId)
        server.tombstonesDroppedThrough = server.head
        val next = appVault()
        next.refreshOffline(listOf(rome))
        assertEquals("rome", text(rome))
        assertThrows(Unreachable::class.java) { keep(rome) }
        assertEquals("rome", text(rome))
        server.missedByFeed.remove(trips)
    }

    /*
     * A check that found the family folder missing and then didn't end accepted (no answer, then a fork) deletes nothing; the
     * next accepted one does. Fails if the folder's copies go as route 25 is read, before the check's end is known.
     */
    @Test
    fun aFolderMissingFromACheckThatDoesntEndAcceptedKeepsItsCopies() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        keep(family.fileId)
        val phone = vault()
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        family.areaListed = false
        // Route 6, read after the folders: no answer.
        family.identityReadsLeft = 0
        assertTrue(phone.families.sync(family.summary) is FamilyState.Failed)
        assertEquals("marker-family", text(family.fileId))
        family.identityReadsLeft = -1
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
    }

    /*
     * The family was accepted, its next check gets no answer (route 5, then route 2), and the feed still answers that the kept
     * file and folder are in the Trash: both stay, and nothing is fetched, until a check ends accepted. Fails if what was open
     * from an earlier check is enough to delete a copy.
     */
    @Test
    fun theFeedIsHeardOnlyUnderTheLatestCheckAccepted() {
        val trips = server.folder(family.rootId, "Trips")
        val rome = server.file(trips, "Rome.txt", "rome".toByteArray())
        keep(family.fileId)
        keep(trips, folder = true)
        val phone = appVault()
        server.trash(family.fileId)
        server.trash(trips)
        fun look() {
            phone.indexAreas(areas)
            phone.refreshOffline(listOf(family.fileId))
            Offline.folders(app).forEach { assertFalse(phone.familyFolderStale(it)) }
        }
        family.rostersFail = true
        assertTrue(phone.families.sync(family.summary) is FamilyState.Failed)
        look()
        assertEquals(setOf(family.fileId, rome), Offline.entries(app).map { it.id }.toSet())
        family.rostersFail = false
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        family.groupsFail = true
        assertNotNull(runCatching { phone.families.listReconciling() }.exceptionOrNull())
        look()
        assertEquals(setOf(family.fileId, rome), Offline.entries(app).map { it.id }.toSet())
        assertEquals(listOf(trips), Offline.folders(app).map { it.id })
        family.groupsFail = false
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        look()
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
    }

    /*
     * The app's reading still has the file in the Trash; it was put back and a job kept it since. The app's pull of that folder
     * fails, and a pass runs over what it has: the newer keep stays. Fails if a reading from before the keep may delete it.
     */
    @Test
    fun anOlderReadingNeverDeletesANewerKeep() {
        val phone = appVault()
        server.trash(family.fileId)
        phone.indexAreas(areas)
        server.node(family.fileId).trashedAt = null
        server.touch(family.fileId)
        keep(family.fileId)
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        val index = phone.areaIndexes.values.single()
        server.changePagesLeft = 0
        phone.indexAreas(areas)
        phone.refreshOffline(listOf(family.fileId))
        assertEquals("marker-family", text(family.fileId))
        // Nor when it was read under the latest check, but only to before the keep.
        index.check = phone.familyState.acceptedCheck(family.groupId)
        assertTrue(phone.mayJudge(index, index.cursor))
        phone.refreshOffline(listOf(family.fileId))
        assertEquals("marker-family", text(family.fileId))
        server.changePagesLeft = null
    }

    /*
     * Another vault finds the removal once a job had accepted the family and read its feed, before the folder is recorded:
     * nothing is written back. Fails if the job takes the folder's invalidation count only after the wipe moved it.
     */
    @Test
    fun aRemovalAfterAJobsCheckLetsItRecordNothing() {
        val trips = server.folder(family.rootId, "Trips")
        val phone = appVault()
        FamilyKeeps.afterRead = {
            family.notMember = true
            assertEquals(FamilyState.Wiped, phone.families.sync(family.summary))
        }
        val ended = runCatching { keep(trips, folder = true) }.exceptionOrNull()
        assertTrue("$ended", ended?.let(FamilyUploads::removed) == true)
        assertEquals(emptyList<Offline.Folder>() to emptyList<Offline.Entry>(), Offline.folders(app) to Offline.entries(app))
        assertFalse("a folder's name was written after the wipe", Offline.root(app).walkTopDown().any { it.isFile && it.readText().contains("Trips") })
    }

    /*
     * The server names a version whose id is a path to another kept file: nothing is found under it, nothing is moved there,
     * and the other file stays as it was. Fails if a server's id is used as a path before it is an id.
     */
    @Test
    fun aVersionIdIsNeverAPath() {
        val other = server.file(family.rootId, "Other.txt", "other".toByteArray())
        keep(other)
        // Its own folder is there, so a path out of it would resolve.
        keep(family.fileId)
        val phone = appVault()
        val row = phone.item(family.workspaceId, family.fileId)!!
        val version = row.node.currentVersion!!
        val redirected = row.copy(node = row.node.copy(currentVersion = version.copy(id = "../$other/${entry(other)!!.versionId}")))
        assertNull("another file's copy was served", phone.keptCopy(redirected))
        assertNotNull(runCatching { phone.keepDownloaded(redirected) }.exceptionOrNull())
        assertEquals("marker-family" to version.id, text(family.fileId) to entry(family.fileId)!!.versionId)
        assertEquals("Other.txt", entry(other)!!.name)
        assertEquals("other", text(other))
    }

    /*
     * A folder above what is kept goes to the Trash: a file kept on its own, and a kept folder below it, leave the phone. Fails
     * if only an item's own row in the Trash counts.
     */
    @Test
    fun aTrashedFolderAboveTakesWhatIsKeptBelowIt() {
        val trips = server.folder(family.rootId, "Trips")
        val italy = server.folder(trips, "Italy")
        server.file(italy, "Rome.txt", "rome".toByteArray())
        val note = server.file(trips, "Note.txt", "note".toByteArray())
        keep(note)
        keep(italy, folder = true)
        server.trash(trips)
        val phone = appVault()
        phone.refreshOffline(listOf(note))
        assertFalse(phone.familyFolderStale(Offline.folders(app).single()))
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
        assertEquals(emptyList<Offline.Folder>(), Offline.folders(app))
    }

    /*
     * Deleted for good so long ago that its tombstone went: the whole feed leaves it out, and the server's 404 says so. Not while
     * it answers 404 for the family folder too, nor by a proxy's 404. Fails if either takes what was kept from the folder.
     */
    @Test
    fun aFileTheFeedLeavesOutGoesOnlyOnTheServersWord() {
        val note = server.file(family.rootId, "Note.txt", "note".toByteArray())
        keep(family.fileId)
        keep(note)
        // Left out by this reading, and still there.
        server.missedByFeed.add(family.fileId)
        server.drop(note)
        server.touch(family.rootId)
        // The phone read the folder to its end before that, so it is told to read it from the start.
        server.tombstonesDroppedThrough = server.head
        val phone = appVault()
        val noteAsked = listOf("drive", "nodes", note, "versions")
        server.extraRoutes = { _, segments, _, _ -> if (segments == noteAsked) 404 to org.json.JSONObject().put("message", "Not found.") else null }
        phone.refreshOffline(listOf(note))
        assertEquals("a proxy's 404", setOf(family.fileId, note), Offline.entries(app).map { it.id }.toSet())
        var whole = false
        server.extraRoutes = { _, segments, _, _ ->
            if (segments == noteAsked) whole = true
            if (whole && segments == listOf("drive", "workspaces", family.workspaceId, "changes")) 404 to org.json.JSONObject().put("code", "not-found").put("message", "Not here.") else null
        }
        phone.refreshOffline(listOf(note))
        assertEquals(setOf(family.fileId, note), Offline.entries(app).map { it.id }.toSet())
        server.extraRoutes = null
        phone.refreshOffline(listOf(family.fileId, note))
        assertEquals(listOf(family.fileId), Offline.entries(app).map { it.id })
        server.missedByFeed.remove(family.fileId)
    }

    /*
     * The only file of a kept folder is renamed, its bytes the same: the folder's job has work, nothing comes down again, and
     * the copy and its record take the new name. Fails if only a version counts as a change. A process that died between the
     * two still finds the copy.
     */
    @Test
    fun aRenameInAKeptFolderReachesItsCopy() {
        val trips = server.folder(family.rootId, "Trips")
        val rome = server.file(trips, "Rome.txt", "rome".toByteArray())
        keep(trips, folder = true)
        server.renameAs(rome, "Roma.txt")
        val phone = appVault()
        assertTrue("a rename is no work for the folder's job", phone.familyFolderStale(Offline.folders(app).single()))
        val fetched = server.requests.count { it.contains("/url") }
        keep(trips, folder = true)
        assertEquals("the same version came down again", fetched, server.requests.count { it.contains("/url") })
        assertEquals("Roma.txt" to "rome", entry(rome)!!.name to text(rome))
    }

    /* The same of a readable copy an earlier version kept: it opens under the new name, whatever its file is called. */
    @Test
    fun aRenameInAKeptFolderReachesAReadableCopy() {
        val trips = server.folder(family.rootId, "Trips")
        val rome = server.file(trips, "Rome.txt", "rome".toByteArray())
        keep(trips, folder = true)
        Offline.forget(app, entry(rome)!!.key)
        val phone = appVault()
        keepReadable(app, phone.item(family.workspaceId, rome)!!, "rome".toByteArray(), Offline.Family(family.groupId, null), via = trips)
        server.renameAs(rome, "Roma.txt")
        val fetched = server.requests.count { it.contains("/url") }
        keep(trips, folder = true)
        assertEquals("the same version came down again", fetched, server.requests.count { it.contains("/url") })
        assertEquals(Triple("Roma.txt", false, "rome"), entry(rome)!!.let { Triple(it.name, it.sealed, text(rome)) })
    }

    /* A queued refresh of a folder that went to the Trash meanwhile says it was removed, never that it was kept. */
    @Test
    fun aKeepThatFindsItsFolderGoneIsNoKeep() {
        val trips = server.folder(family.rootId, "Trips")
        server.file(trips, "Rome.txt", "rome".toByteArray())
        assertTrue(FamilyKeeps.run(vault(), place, trips, folder = true) { _, _, _ -> })
        server.trash(trips)
        assertFalse(FamilyKeeps.run(vault(), place, trips, folder = true) { _, _, _ -> })
        assertEquals(emptyList<Offline.Folder>() to emptyList<String>(), Offline.folders(app) to bytes())
    }

    /*
     * Leave family lands, and another vault hears not-member before its answer is back: the copies go without a notice. A leave
     * the server refuses, or one never answered by a server that still counts them in, leaves no such note: a removal later is
     * said. Fails if only the leave's own answer silences the notice, or the silence outlives the leave.
     */
    @Test
    fun aLeaveIsSilentWhicheverVaultHearsOfItAndOnlyALeave() {
        keep(family.fileId)
        val phone = vault()
        val files = vault()
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        server.beforeAnswer = { method, path ->
            // It lands, and the other vault asks before its answer is back.
            if (method == "POST" && path.endsWith("/leave")) {
                server.beforeAnswer = null
                family.notMember = true
                family.listed = false
                files.families.listReconciling()
            }
        }
        assertTrue(phone.families.leave(family.groupId) is FamilySync.Leaving.Left)
        assertEquals(emptyList<Offline.Entry>() to emptyList<Offline.Removed>(), Offline.entries(app) to Offline.removed(app))
        assertEquals(emptyList<KeptRemovals.Removal>(), KeptRemovals.all(app))

        // Refused; then no answer, and still a member.
        fun removedIsSaid() {
            family.notMember = true
            family.listed = false
            vault().families.listReconciling()
            assertEquals(1, Offline.removed(app).size)
            Offline.dropRemoved(app, Offline.removed(app).single().id)
        }
        family.notMember = false
        family.listed = true
        keep(family.fileId)
        family.leaveRefusal = 409 to org.json.JSONObject().put("code", "organizer").put("message", "Hand it over first.")
        assertTrue(vault().families.leave(family.groupId) is FamilySync.Leaving.Refused)
        removedIsSaid()
        family.notMember = false
        family.listed = true
        keep(family.fileId)
        family.leaveRefusal = 503 to org.json.JSONObject().put("message", "Unavailable.")
        assertTrue(vault().families.leave(family.groupId) is FamilySync.Leaving.Refused)
        assertEquals(1, KeptRemovals.all(app).size)
        assertTrue(vault().families.sync(family.summary) is FamilyState.Accepted)
        removedIsSaid()
    }

    /*
     * One family folder's removal cut short with its bytes still there: the next start deletes them, with no network. Fails if
     * only a whole family's removal is noted.
     */
    @Test
    fun aFoldersRemovalCutShortIsFinishedAtTheNextStart() {
        keep(family.fileId)
        val version = Offline.sealedFolder(app, entry(family.fileId)!!)
        assertTrue(version.setWritable(false))
        family.areaListed = false
        val first = vault()
        assertTrue(first.families.sync(family.summary) is FamilyState.Accepted)
        assertEquals(emptyList<Offline.Entry>(), Offline.entries(app))
        assertEquals(listOf("set aside"), bytes())
        Offline.root(app).walkTopDown().filter { it.isDirectory }.forEach { it.setWritable(true) }
        first.close()
        server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") }
        cleaned(vault())
        assertEquals(emptyList<String>() to emptyList<Offline.Removed>(), bytes() to Offline.removed(app))
    }

    /*
     * The removal's cleanup pauses before it ends the family's keeps, another account signs in and queues one from the same
     * family: its job stays. Fails if jobs are ended by the family alone.
     */
    @Test
    fun aRemovalNeverEndsTheNextAccountsKeep() {
        val phone = vault()
        TransferQueue.keep(app, family.fileId, "Recipes.txt", family = place)
        val mine = WorkManager.getInstance(app).getWorkInfosByTag("node:${family.fileId}").get().single().id
        val theirs = UUID.randomUUID().toString()
        TransferQueue.beforeKeepsEnd = {
            TransferQueue.beforeKeepsEnd = null
            Shared.writeSession(app, Shared.Session(server.origin, "another", UUID.randomUUID().toString(), "grace@example.org"))
            TransferQueue.keep(app, theirs, "Grace's.txt", family = place)
        }
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.families.sync(family.summary))
        val work = WorkManager.getInstance(app)
        assertEquals(WorkInfo.State.ENQUEUED, work.getWorkInfosByTag("node:$theirs").get().single().state)
        assertEquals(WorkInfo.State.CANCELLED, work.getWorkInfoById(mine).get()!!.state)
    }

    /* Moved to this account's own files by the app: the copy recorded under the family folder goes at once. */
    @Test
    fun aKeptFileMovedOutOfTheFamilyLeavesNoCopyUnderItsOldPlace() {
        val phone = appVault()
        keep(family.fileId)
        phone.moveAcross(family.fileId, server.root, family.workspaceId)
        assertNull(entry(family.fileId))
        assertEquals(emptyList<String>(), bytes())
    }

    /*
     * One family folder deleted elsewhere (route 25 no longer has it), the family still accepted: what was kept from it goes,
     * without a removal's notice, and this account's own stays. Fails if only leaving the family deletes copies.
     */
    @Test
    fun aFamilyFolderTheFamilyNoLongerHasTakesItsCopies() {
        val others = keepOthers()
        keep(family.fileId)
        family.areaListed = false
        assertTrue(vault().families.sync(family.summary) is FamilyState.Accepted)
        assertEquals(others, Offline.entries(app).map { it.id }.toSet())
        assertEquals(listOf("also mine", "grace's", "mine"), bytes())
        assertEquals(emptyList<Offline.Removed>(), Offline.removed(app))
    }

    private fun worker(id: UUID = UUID.randomUUID()): KeepWorker {
        val request = TransferQueue.keepRequest(family.fileId, folder = false, shareRoot = null, session = TransferQueue.accountTag(Shared.session(app)!!), family = place)
        JobNames.of(app).put(id.toString(), "Recipes.txt")
        return TestListenableWorkerBuilder<KeepWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
    }

    private fun run(worker: KeepWorker) = runBlocking { worker.doWork() }

    /*
     * The queued job itself: no answer and a refused family both wait and run again, without a failed row; accepted, it keeps
     * the file. Fails if a family that can't be checked now fails the keep for good, or falls back to the drive's own path.
     */
    @Test
    fun theQueuedKeepWaitsUntilItsFamilyIsAccepted() {
        family.groupsFail = true
        assertEquals(ListenableWorker.Result.retry(), run(worker()))
        family.groupsFail = false
        // Another history of the family than the account's settings hold.
        family.chain = listOf(family.r1, family.r2Other)
        assertEquals(ListenableWorker.Result.retry(), run(worker()))
        assertEquals(emptyList<Offline.Entry>() to emptyList<String>(), Offline.entries(app) to bytes())
        assertEquals(emptyList<FailedTransfer>(), FailedTransfers.of(app).all())
        family.chain = listOf(family.r1, family.r2)
        assertTrue(run(worker()) is ListenableWorker.Result.Success)
        assertEquals("marker-family", text(family.fileId))
    }

    /*
     * A removal ends the family's queued keeps and takes their failed rows; this account's own keep stays queued, its failed
     * row too. Fails if a queued keep outlives its family, or its row stays with a Retry that can't work.
     */
    @Test
    fun aRemovalEndsTheFamilysQueuedKeeps() {
        val own = server.file(server.root, "Notes.txt", "mine".toByteArray())
        TransferQueue.keep(app, family.fileId, "Recipes.txt", family = place)
        TransferQueue.keep(app, own, "Notes.txt")
        val rows = FailedTransfers.of(app)
        rows.record(FailedTransfer("theirs", TransferQueue.KEEP, "Menu.txt", "The transfer failed.", 0, node = "n", family = family.groupId, familyWorkspace = family.workspaceId))
        rows.record(FailedTransfer("mine", TransferQueue.KEEP, "Notes.txt", "The transfer failed.", 0, node = own))
        fun state(id: String) = WorkManager.getInstance(app).getWorkInfosByTag("node:$id").get().single().state
        assertEquals(WorkInfo.State.ENQUEUED, state(family.fileId))
        family.notMember = true
        assertEquals(FamilyState.Wiped, vault().families.sync(family.summary))
        assertEquals(WorkInfo.State.CANCELLED, state(family.fileId))
        assertEquals(WorkInfo.State.ENQUEUED, state(own))
        assertEquals(listOf("mine"), rows.all().map { it.id })
    }

    /* A record from before families could be kept reads as it did: nobody's family, at no change. */
    @Test
    fun anOldRecordReadsAsBefore() {
        app.getSharedPreferences("offline", 0).edit().putString("entries",
            """[{"id":"00000000-0000-8000-8000-00000000000a","name":"A.txt","versionId":"00000000-0000-8000-8000-00000000000b","size":1,"mime":null,"keptAt":"2026-10-01T00:00:00Z","workspaceId":"w","via":null}]""").commit()
        Offline.root(app).mkdirs()
        File(Offline.root(app), "folders.json").writeText("""[{"id":"f","name":"F","keptAt":"2026-10-01T00:00:00Z","workspaceId":"w","shareRoot":"r"}]""")
        assertEquals(Offline.Entry("00000000-0000-8000-8000-00000000000a", "A.txt", "00000000-0000-8000-8000-00000000000b", 1, null, "2026-10-01T00:00:00Z", "w"), Offline.entries(app).single())
        assertEquals(Offline.Folder("f", "F", "2026-10-01T00:00:00Z", "w", "r"), Offline.folders(app).single())
        assertEquals(File(Offline.root(app), "00000000-0000-8000-8000-00000000000a/00000000-0000-8000-8000-00000000000b"), KeptReadable.version(app, Offline.entries(app).single()))
    }

    /* Every page of the family folder's changes after the next `after` contradicts itself: more to come, and nothing after it. */
    private fun contradict(after: Int, deleted: String? = null) {
        val routes = server.extraRoutes
        var pages = 0
        server.extraRoutes = { method, segments, query, body ->
            if (segments != listOf("drive", "workspaces", family.workspaceId, "changes") || ++pages <= after) routes?.invoke(method, segments, query, body) else {
                val next = query.getValue("since").toInt() + 1
                val changes = JSONArray()
                deleted?.let { changes.put(JSONObject().put("kind", "tombstone").put("changeSeq", next).put("nodeId", it).put("parentId", JSONObject.NULL)) }
                200 to JSONObject().put("changes", changes).put("nextCursor", next).put("hasMore", true).put("head", next).put("droppedThrough", 0).put("resync", false)
            }
        }
    }

    /*
     * A page that says the kept file was deleted, but contradicts itself, so none of it is taken: the file is still there. Fails if
     * the copy goes on the word of a page that was refused, now or at the next look.
     */
    @Test
    fun aDeletionOnARefusedPageDeletesNothing() {
        val phone = appVault()
        keep(family.fileId)
        val routes = server.extraRoutes
        contradict(after = 0, deleted = family.fileId)
        phone.indexAreas(areas)
        assertEquals(family.fileId, phone.item(family.workspaceId, family.fileId)?.id)
        server.extraRoutes = routes
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        phone.indexAreas(areas)
        phone.refreshOffline(listOf(family.fileId))
        assertEquals("marker-family", text(family.fileId))
    }

    /*
     * The kept file was deleted, and the page after the one that says so contradicts itself: nothing is decided until the list was read
     * to its end, and then the copy goes. Fails if it goes halfway, or if what the first page said is forgotten.
     */
    @Test
    fun aDeletionCountsOnceTheListWasReadToItsEnd() {
        val phone = appVault()
        keep(family.fileId)
        server.bury(family.fileId)
        server.touch(family.rootId)
        server.changesPage = 1
        val routes = server.extraRoutes
        contradict(after = 1)
        phone.indexAreas(areas)
        phone.refreshOffline(listOf(family.fileId))
        assertEquals("deleted halfway", family.fileId, phone.item(family.workspaceId, family.fileId)?.id)
        assertEquals("marker-family", text(family.fileId))
        server.extraRoutes = routes
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        phone.indexAreas(areas)
        assertEquals(FamilyStanding.Gone, phone.familyStanding(phone.areaIndexes.values.single(), family.fileId))
        phone.refreshOffline(listOf(family.fileId))
        assertNull(phone.item(family.workspaceId, family.fileId))
        assertNull(entry(family.fileId))
    }
}
