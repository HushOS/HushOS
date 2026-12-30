package com.hushos.app.data.vault

import androidx.work.ListenableWorker
import androidx.work.testing.TestListenableWorkerBuilder
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.KeepWorker
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.WebFixture
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.keepReadable
import com.hushos.app.data.drive.bytes
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.ItemUnreadable
import com.hushos.app.data.drive.LinkVault
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.KeptLists
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.catalogueAll
import com.hushos.app.data.drive.familyFolderStale
import com.hushos.app.data.drive.indexAreas
import com.hushos.app.data.drive.saveFromLink
import com.hushos.app.data.drive.sync
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.WalkOutdated
import com.hushos.app.data.families.WalkStopped
import com.hushos.app.data.families.walk
import com.hushos.app.data.families.walkTarget
import com.hushos.app.data.freshMirror
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.transfers.JobNames
import com.hushos.app.data.trust.openWaiting
import com.hushos.app.data.trust.remove
import com.hushos.app.ui.drive.EmptyTrashPlan
import com.hushos.app.ui.drive.TrashPlace
import com.hushos.app.ui.drive.TrashWords
import com.hushos.app.ui.sharing.LinkSession
import com.hushos.app.ui.sharing.LinkTrouble
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID

/*
 * One item whose envelope doesn't open (an editor of a shared folder can leave one there) is that item's problem alone:
 * through the real Vault, DriveApi and LinkVault against FakeDrive, the folder still lists, what is kept stays, a key change
 * after a share ended still reaches everything else, and no copy or move says it finished when it didn't.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DamagedItemTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private lateinit var vault: Vault

    @Before
    fun signIn() {
        freshMirror()
        FamilyFixture.signIn(server, "damaged-item-test")
        AccountStore.of(app).adopt(Shared.session(app)!!.userId)
        vault = vault()
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun vault() = Vault(app, DriveApi(Shared.session(app)!!))
    private fun text(name: String) = name.toByteArray()
    private fun Listed.names() = rows.map { it.name }
    private fun Listed.unreadIds() = unread.map { it.id }

    /* Plans: three files, the middle one damaged, as the server pages them one at a time. */
    private fun plans(parent: String = server.root): List<String> {
        val folder = server.folder(parent, "Plans")
        val first = server.file(folder, "a.txt", text("first"))
        val damaged = server.file(folder, "b.txt", text("damaged"))
        val last = server.file(folder, "c.txt", text("last"))
        server.damage(damaged)
        return listOf(folder, first, damaged, last)
    }

    // Listing.

    /*
     * Fails if the damaged row fails the listing, stops the pages after it, or is left out without a word; or if it can be
     * opened, renamed or trashed by its id as if it had been.
     */
    @Test
    fun aDamagedRowIsShownByItselfAndTheRestOfTheFolderOpens() {
        val (folder, first, damaged, last) = plans()
        server.childrenPage = 1
        vault.listChildren(server.root)
        val listed = vault.list(folder)
        assertEquals(listOf("a.txt", "c.txt"), listed.names())
        assertEquals(listOf(damaged), listed.unreadIds())
        for (id in listOf(first, last)) vault.download(id, File(app.cacheDir, "read/$id"))
        assertEquals("last", File(app.cacheDir, "read/$last").readText())

        val sent = server.requests.size
        assertThrows(ItemUnreadable::class.java) { vault.rename(damaged, "mine.txt") }
        assertThrows(ItemUnreadable::class.java) { vault.trash(damaged) }
        assertTrue("something was written for a row that never opened", server.requests.drop(sent).none { it.startsWith("POST") })
    }

    /*
     * The same from the catalogue, which answers My files without asking; the row opens once its owner's device seals it again,
     * with what is inside a folder that was damaged. Fails if the catalogue hides it, or keeps it shut after it was repaired.
     */
    @Test
    fun theCatalogueListsADamagedRowAndOpensItOnceItIsSealedAgain() {
        val (folder, _, damaged, _) = plans()
        val sub = server.folder(folder, "Sub")
        val deep = server.file(sub, "deep.txt", text("deep"))
        server.damage(sub)
        vault.buildCatalogue()
        val sent = server.requests.size
        val listed = vault.list(folder)
        assertEquals("the catalogue answers", sent, server.requests.size)
        assertEquals(listOf("a.txt", "c.txt"), listed.names())
        assertEquals(setOf(damaged, sub), listed.unreadIds().toSet())

        server.renameAs(damaged, "b again.txt")
        server.renameAs(sub, "Sub again")
        vault.sync()
        assertEquals(listOf("Sub again", "a.txt", "b again.txt", "c.txt"), vault.list(folder).names())
        assertEquals(emptyList<String>(), vault.list(folder).unreadIds())
        assertEquals(listOf(deep), vault.list(sub).rows.map { it.id })

        // And gone from it once deleted, damaged or not.
        server.damage(damaged)
        vault.sync()
        assertEquals(listOf(damaged), vault.list(folder).unreadIds())
        assertEquals("its older copy doesn't stand in for it", null, vault.item(damaged))
        server.bury(damaged)
        vault.sync()
        assertEquals(emptyList<String>(), vault.list(folder).unreadIds())
    }

    /* A share's folder, and a family's through its ledger. Fails if one damaged row keeps either from listing. */
    @Test
    fun aShareAndAFamilyFolderListBesideADamagedRow() {
        val (folder, _, damaged, _) = plans(server.graceRoot)
        server.shareWithMe(folder)
        server.pinGrace()
        assertEquals(folder, vault.mountShares().single().root!!.id)
        server.childrenPage = 2
        val shared = vault.list(folder, server.graceWorkspace)
        assertEquals(listOf("a.txt", "c.txt") to listOf(damaged), shared.names() to shared.unreadIds())

        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val planted = server.file(family.rootId, "Planted.txt", text("planted"))
        server.damage(planted)
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        val listed = phone.vault.list(family.rootId, family.workspaceId)
        assertEquals(listOf("Recipes.txt") to listOf(planted), listed.names() to listed.unreadIds())
        // The folder let go of is still its own answer, never a folder of unreadable rows.
        phone.vault.close()
        assertThrows(Exception::class.java) { phone.vault.list(family.rootId, family.workspaceId) }
    }

    // Kept copies.

    private fun onMirror(sql: String) =
        android.database.sqlite.SQLiteDatabase.openDatabase(app.getDatabasePath("mirror.db").path, null, android.database.sqlite.SQLiteDatabase.OPEN_READWRITE).use { it.execSQL(sql) }
    private fun kept() = Offline.entries(app).map { it.id }.toSet()

    /*
     * A kept file whose row stops opening keeps its copy; trashed, deleted with a tombstone, or a 404 takes it. Fails if a row
     * that doesn't open is taken for a deleted one, or if a deleted file stays readable here.
     */
    @Test
    fun aKeptFileStaysWhileItsRowDoesntOpenAndGoesOnlyWhenItIsGone() {
        val files = listOf("stays", "trashed", "buried", "unnamed").associateWith { server.file(server.root, "$it.txt", text(it)) }
        vault.buildCatalogue()
        for (id in files.values) vault.keepDownloaded(vault.resolve(id))
        for (id in files.values) server.damage(id)
        vault.sync()
        vault.refreshOffline(files.values)
        assertEquals("a damaged row cost its kept copy", files.values.toSet(), kept())
        assertEquals("stays", Offline.bytes(app, Offline.entries(app).first { it.id == files["stays"] })?.decodeToString())

        server.trash(files.getValue("trashed"))
        server.bury(files.getValue("buried"))
        vault.sync()
        vault.refreshOffline(files.values)
        assertEquals(setOf(files["stays"], files["unnamed"]), kept())

        // Deleted so long ago that nothing names it: a phone opened afresh, the feed without it, the server's 404.
        server.purgeAs(files.getValue("unnamed"))
        freshMirror()
        val fresh = vault().also { it.buildCatalogue() }
        // A request that got no answer says nothing.
        server.beforeAnswer = { _, path -> if (path.endsWith("/versions")) throw java.io.IOException("no answer") }
        fresh.refreshOffline(files.values)
        assertEquals(setOf(files["stays"], files["unnamed"]), kept())
        server.beforeAnswer = null
        fresh.refreshOffline(files.values)
        assertEquals(setOf(files["stays"]), kept())
    }

    /*
     * After a start, with where the file is remembered and nothing shared with this account. Fails if a file of its own is taken
     * for someone's because its workspace wasn't read yet.
     */
    @Test
    fun aFileOfThisDriveIsFetchedBeforeAnythingElseWasRead() {
        val file = server.file(server.folder(server.root, "A"), "mine.txt", text("mine"))
        vault.buildCatalogue()
        val out = File(app.cacheDir, "read/$file")
        vault().download(file, out, workspaceId = server.workspace)
        assertEquals("mine", out.readText())
    }

    /*
     * A file shared by itself, and one in a shared folder, whose share stops opening while no row of it is held: they are there, so
     * a download, a kept folder (as it is asked for, and its job) and a file on its way into the folder say why the share stays shut. Fails if any calls them
     * gone, or a file nobody knows the place of; or if one whose share ended is not.
     */
    @Test
    fun whatIsInAShareThatDoesntOpenIsNeverCalledGone() {
        server.pinGrace()
        val folder = server.folder(server.graceRoot, "Shared")
        val below = server.folder(folder, "Below")
        val inside = server.file(folder, "inside.txt", text("inside"))
        val alone = server.file(server.graceRoot, "alone.txt", text("alone"))
        server.shareWithMe(folder)
        server.shareWithMe(alone)
        vault.mountShares()
        vault.listChildren(folder, server.graceWorkspace)
        val kept = vault.nodes.row(server.graceWorkspace, below)!!
        fun read(id: String) = File(app.cacheDir, "read/$id").also { vault.download(id, it, workspaceId = server.graceWorkspace) }.readText()
        fun refused(ask: () -> Unit): String { vault.nodes.forgetRows(); return assertThrows(Refused::class.java) { ask() }.message!! }
        val asks = listOf<() -> Unit>({ read(alone) }, { read(inside) }, { vault.openKeptFolder(below, folder) }, { vault.shareTop(kept, null) },
            { vault.uploadKept(File(app.cacheDir, "read/$inside"), "New.txt", "text/plain", folder, server.graceWorkspace, null, null, "job") })
        assertEquals("alone" to "inside", read(alone) to read(inside))

        vault.remove(server.grace.id)
        assertEquals(List(asks.size) { "You removed Grace. Open this to add them again." }, asks.map(::refused))
        vault.openWaiting(vault.api.sharedWithMe().first())
        for (id in listOf(folder, alone)) server.damage(id)
        assertEquals(List(asks.size) { ItemUnreadable().message }, asks.map(::refused))
        for (id in listOf(folder, alone)) server.renameAs(id, "Again")
        vault.nodes.forgetRows()
        assertEquals("alone" to "inside", read(alone) to read(inside))
        assertEquals(folder, vault.shareTop(kept, null))

        // In a share that opens, where it lies not remembered: not looked for, so not gone.
        vault.nodes.forgetRows()
        vault.parents.remove(inside)
        assertEquals(ItemUnreadable().message, refused { read(inside) })
        server.stopSharingWithMe(alone)
        server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("drive", "nodes", alone, "versions")) 404 to JSONObject().put("code", "not-found").put("message", "Not here.") else null }
        vault.nodes.forgetRows()
        assertThrows(NotFound::class.java) { read(alone) }
    }

    /*
     * A kept folder, of this drive and of a share: what doesn't open keeps the copy it had, or is said as a file that couldn't
     * be kept; the rest comes down, and what really left the folder leaves the phone. Fails if a damaged row stops the folder
     * from being kept, takes copies with it, is never said, or sends the folder's job round for ever.
     */
    @Test
    fun aKeptFolderKeepsTheRestAndSaysWhatItCouldnt() {
        server.pinGrace()
        for ((parent, shared) in listOf(server.root to false, server.graceRoot to true)) {
            val folder = server.folder(parent, "Kept")
            val had = server.file(folder, "had.txt", text("had"))
            val moves = server.file(folder, "moves.txt", text("moves"))
            val sub = server.folder(folder, "Sub")
            val deep = server.file(sub, "deep.txt", text("deep"))
            if (shared) server.shareWithMe(folder)
            fun phone() = vault().also { if (shared) it.mountShares() else it.buildCatalogue() }
            val root = folder.takeIf { shared }
            phone().let { it.keepFolder(it.openKeptFolder(folder, root)!!, root) }
            assertTrue(kept().containsAll(listOf(had, moves, deep)))

            val never = server.file(folder, "never.txt", text("never"))
            val added = server.file(folder, "added.txt", text("added"))
            for (id in listOf(had, never, sub)) server.damage(id)
            phone().let { later ->
                assertTrue("a new file is fetched", later.keptFolderStale(folder, root))
                later.keepFolder(later.openKeptFolder(folder, root)!!, root)
                assertTrue("the kept copies", kept().containsAll(listOf(had, moves, deep, added)))
                assertFalse(never in kept())
                assertEquals(setOf(never, sub), Offline.failures(app).filter { it.folderId == folder }.map { it.fileId }.toSet())
                assertFalse("nothing more to fetch", later.keptFolderStale(folder, root))
            }
            // Out of the folder while a folder in it doesn't open (it may be in there): stays. Readable again: it goes.
            server.moveAs(moves, parent)
            phone().let { it.keepFolder(it.openKeptFolder(folder, root)!!, root) }
            assertTrue(moves in kept())
            server.renameAs(never, "never.txt")
            server.renameAs(sub, "Sub")
            phone().let { later ->
                assertTrue(later.keptFolderStale(folder, root))
                later.keepFolder(later.openKeptFolder(folder, root)!!, root)
            }
            assertEquals(setOf(had, deep, added, never), kept().intersect(setOf(had, deep, added, never, moves)))
            assertEquals(emptyList<String>(), Offline.failures(app).filter { it.folderId == folder }.map { it.fileId })
        }
    }

    /*
     * A sync files a file's move while a kept folder is walked, from a folder in it that is still to be walked to one that was
     * already: the walk finds it nowhere. It is still in the kept folder, and so is its copy. Moved out, it goes. Fails if a copy is
     * deleted because a walk missed the file.
     */
    @Test
    fun aFileMovedWithinAKeptFolderWhileItIsWalkedStays() {
        val folder = server.folder(server.root, "Kept")
        val first = server.folder(folder, "A")
        val last = server.folder(folder, "B")
        val file = server.file(last, "file.txt", text("file"))
        vault.buildCatalogue()
        vault.keepFolder(vault.resolve(folder))
        assertEquals(setOf(file), kept())
        var moved = false
        vault.beforeListed = { id -> if (id == last) { moved = true; server.moveAs(file, first); vault.sync() } }
        vault.keepFolder(vault.resolve(folder))
        assertTrue(moved)
        assertEquals(setOf(file), kept())
        vault.beforeListed = null
        assertFalse(vault.keptFolderStale(folder))
        // The folder above it out of the kept one, not the file itself.
        server.moveAs(first, server.root)
        vault.sync()
        assertTrue(vault.keptFolderStale(folder))
        vault.keepFolder(vault.resolve(folder))
        assertEquals(emptySet<String>(), kept())
    }

    /*
     * A new version of a kept file couldn't be read back by the app, and still can't: the job that keeps it, started while the app
     * is open, doesn't say the version from before is what there is. Fails if a job goes by the app's tree while a row of it is still
     * to be read.
     */
    @Test
    fun aKeepNeverTakesAVersionTheAppKnowsIsReplaced() {
        androidx.work.testing.WorkManagerTestInitHelper.initializeTestWorkManager(app)
        val file = server.file(server.root, "file.txt", text("one"))
        vault.buildCatalogue()
        vault.keepDownloaded(vault.resolve(file))
        fun job(): ListenableWorker.Result = runBlocking {
            val id = UUID.randomUUID()
            val request = TransferQueue.keepRequest(file, folder = false, shareRoot = null, session = TransferQueue.accountTag(Shared.session(app)!!), family = null)
            JobNames.of(app).put(id.toString(), "file.txt")
            TestListenableWorkerBuilder<KeepWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build().doWork()
        }
        com.hushos.app.data.LiveVaults.app = vault
        try {
            vault.syncInFull = 0
            onMirror("CREATE TRIGGER broken AFTER INSERT ON nodes BEGIN UPDATE nodes SET json = '{' WHERE id = NEW.id; END")
            server.newVersion(file, text("two"))
            vault.sync()
            assertEquals(setOf(file), vault.rowsMissed.keys.toSet())
            assertFalse("said as kept", job() is ListenableWorker.Result.Success)
            onMirror("DROP TRIGGER broken")
            assertTrue(job() is ListenableWorker.Result.Success)
            assertEquals("two", Offline.bytes(app, Offline.entries(app).single())?.decodeToString())
        } finally {
            com.hushos.app.data.LiveVaults.app = null
        }
    }

    /* The folder's own row stops opening: its job keeps what is here, and only a deletion takes it. Fails if it is taken for deleted,
     * or if a deletion that can't be confirmed for now ends the job for good. */
    @Test
    fun aKeptFoldersJobNeverTakesADamagedFolderForADeletedOne() {
        androidx.work.testing.WorkManagerTestInitHelper.initializeTestWorkManager(app)
        val folder = server.folder(server.root, "Kept")
        val file = server.file(folder, "file.txt", text("file"))
        vault.buildCatalogue()
        vault.keepFolder(vault.resolve(folder))
        fun job(kept: String = folder, share: String? = null): ListenableWorker.Result = runBlocking {
            val id = UUID.randomUUID()
            val request = TransferQueue.keepRequest(kept, folder = true, shareRoot = share, session = TransferQueue.accountTag(Shared.session(app)!!), family = null)
            JobNames.of(app).put(id.toString(), "Kept")
            TestListenableWorkerBuilder<KeepWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build().doWork()
        }
        server.damage(folder)
        job()
        assertEquals(setOf(file), kept())
        assertEquals(listOf(folder), Offline.folders(app).map { it.id })
        assertFalse("asked for again at every look", vault().also { it.buildCatalogue() }.keptFolderStale(folder))
        server.bury(folder)
        server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("drive", "workspace")) 404 to JSONObject().put("message", "Not found.") else null }
        assertEquals("a proxy's 404 for the drive", ListenableWorker.Result.retry(), job())
        assertEquals(setOf(file), kept())
        server.extraRoutes = null
        assertEquals(ListenableWorker.Result.success(), job())
        assertEquals(emptySet<String>() to emptyList<String>(), kept() to Offline.folders(app).map { it.id })

        // In a share, under a folder that doesn't open: not where it is looked for, and not gone.
        server.pinGrace()
        val share = server.folder(server.graceRoot, "Shared")
        val shut = server.folder(share, "Shut")
        val below = server.folder(shut, "Below")
        val deep = server.file(below, "deep.txt", text("deep"))
        server.shareWithMe(share)
        vault().let { it.keepFolder(it.openKeptFolder(below, share)!!, share) }
        server.damage(shut)
        job(below, share)
        assertEquals(setOf(deep), kept())
        server.trash(below)
        assertEquals(ListenableWorker.Result.success(), job(below, share))
        assertEquals(emptySet<String>(), kept())
    }

    /*
     * A kept folder or file, of this drive or of a share, that the server answers 404 for. While it refuses the drive or the
     * shares, or any of the questions gets no answer (offline half-way), nothing says it is gone; nor when it is back by the
     * second look. Its own 404, with what it is in served, does; so does a share the server lists no more. Fails if a refusal of
     * the whole, a proxy's 404, an answer that isn't the drive's, or silence deletes what is kept on the phone, or if access
     * that ended leaves it there; or if a question without an answer (`null`) is taken for one, and so never asked again.
     */
    @Test
    fun whatIsKeptIsGoneOnlyByItsOwnAnswer() {
        server.pinGrace()
        for (shared in listOf(false, true)) for (folder in listOf(true, false)) {
            val workspace = if (shared) server.graceWorkspace else server.workspace
            val parent = if (shared) server.graceRoot else server.root
            val at = server.folder(parent, "Holds it")
            val id = if (folder) server.folder(at, "Kept") else server.file(at, "kept.txt", text("kept"))
            if (shared) server.shareWithMe(at)
            val item = listOf("drive", "nodes", id, if (folder) "children" else "versions")
            val refusal = 404 to JSONObject().put("code", "not-found").put("message", "Not here.")
            val foreign = 404 to JSONObject().put("message", "Not found.")
            val silence = 0 to JSONObject()
            /* `answers`: by path, and by how many times it was asked; null is the server's own, `silence` a connection lost. */
            fun gone(why: String, expected: Boolean?, answers: (path: List<String>, time: Int) -> Pair<Int, JSONObject>?) {
                val phone = vault().also { it.loadWorkspace() }
                val other = vault().also { it.loadWorkspace() }
                val asked = HashMap<List<String>, Int>()
                var answer: Pair<Int, JSONObject>? = null
                server.beforeAnswer = { _, path ->
                    val segments = path.split("/")
                    answer = answers(segments, asked.merge(segments, 1, Int::plus)!!)
                    if (answer === silence) throw java.io.IOException("no answer")
                }
                server.extraRoutes = { _, _, _, _ -> answer }
                assertEquals("$why (shared $shared, folder $folder)", expected,
                    try { phone.keptGone(workspace, id, folder) } catch (_: Unreachable) { null } catch (_: NotFound) { false })
                // A file kept on its own out of a share goes by the same answers, and no answer takes nothing.
                if (shared && !folder) {
                    asked.clear()
                    assertEquals("$why, for a file kept on its own", expected == true,
                        other.sharedItemEnd(workspace, id, folder = false, trash = false) == Vault.SharedEnd.GONE)
                }
                server.beforeAnswer = null
                server.extraRoutes = null
            }
            val drive = listOf("drive", "workspace")
            // What is shared with this account, in whichever of its two lists.
            fun shares(path: List<String>) = path == listOf("drive", "shares") || path == listOf("drive", "shares", "received")
            gone("the drive refused", false) { path, _ -> refusal.takeIf { path == item || path == drive } }
            gone("no answer for the drive", null) { path, _ -> if (path == drive) silence else refusal.takeIf { path == item } }
            gone("back at the second look", false) { path, time -> refusal.takeIf { path == item && time == 1 } }
            // From the second on: a request on a connection that was dropped is sent once more by itself.
            gone("no answer the second time", null) { path, time -> if (path == item && time >= 2) silence else refusal.takeIf { path == item } }
            gone("a proxy's 404", null) { path, _ -> foreign.takeIf { path == item } }
            gone("a proxy's 404 the second time", null) { path, time -> if (path != item) null else if (time == 1) refusal else foreign }
            gone("a drive with no key for this account", false) { path, _ ->
                if (path == drive) 200 to JSONObject().put("workspaceId", server.workspace).put("changeSeq", 1).put("grant", JSONObject.NULL) else refusal.takeIf { path == item }
            }
            gone("an answer that isn't the drive's", null) { path, _ -> if (path == drive) 200 to JSONObject().put("ok", true) else refusal.takeIf { path == item } }
            gone("a proxy's 404 for the drive", null) { path, _ -> if (path == drive) foreign else refusal.takeIf { path == item } }
            gone("a key that doesn't read", null) { path, _ ->
                if (path == drive) 200 to JSONObject().put("workspaceId", server.workspace).put("changeSeq", 1).put("grant", JSONObject()) else refusal.takeIf { path == item }
            }
            gone("another drive than the one opened, and no shares", false) { path, _ ->
                when {
                    path == drive -> 200 to JSONObject().put("workspaceId", UUID.randomUUID().toString()).put("changeSeq", 1).put("grant", WebFixture.json.getJSONObject("workspace").getJSONObject("grant"))
                    shares(path) -> 200 to JSONObject().put("people", org.json.JSONArray()).put("shares", org.json.JSONArray())
                    else -> refusal.takeIf { path == item }
                }
            }
            gone("its own 404", true) { path, _ -> refusal.takeIf { path == item } }
            if (!shared) continue
            gone("the shares refused", false) { path, _ -> refusal.takeIf { path == item || shares(path) } }
            gone("a proxy's 404 for the shares", null) { path, _ -> if (shares(path)) foreign else refusal.takeIf { path == item } }
            gone("no answer for the shares", null) { path, _ -> if (shares(path)) silence else refusal.takeIf { path == item } }
            gone("the share ended", true) { path, _ -> if (shares(path)) 200 to JSONObject().put("people", org.json.JSONArray()).put("shares", org.json.JSONArray()) else refusal.takeIf { path == item } }
        }
    }

    /*
     * A copy kept before its workspace was recorded, out of a share not opened in this run: this drive's 404 says nothing of
     * it, nor does one for a share's recorded file. One this drive holds is judged by what it holds. Fails if a share's copy is deleted on this drive's word.
     */
    @Test
    fun aKeptShareIsNeverJudgedByThisDrivesAnswer() = keptShareIsNeverJudgedByThisDrivesAnswer(early = false)

    /* The same of what an early version kept, readable and without saying from which drive. */
    @Test
    fun aShareKeptEarlyIsNeverJudgedByThisDrivesAnswer() = keptShareIsNeverJudgedByThisDrivesAnswer(early = true)

    private fun keptShareIsNeverJudgedByThisDrivesAnswer(early: Boolean) {
        server.pinGrace()
        val theirs = server.file(server.graceRoot, "theirs.txt", text("theirs"))
        server.shareWithMe(theirs)
        val mine = server.file(server.root, "mine.txt", text("mine"))
        vault.buildCatalogue()
        val shared = vault.mountShares().single().root!!
        if (early) {
            keepReadable(app, shared, text("theirs"))
            keepReadable(app, vault.resolve(mine), text("mine"))
            KeptLists.change(app) { list -> list.copy(entries = list.entries.map { it.copy(workspaceId = null) }) }
            assertEquals(listOf(null, null), Offline.entries(app).map { it.workspaceId })
        } else {
            vault.keepDownloaded(shared)
            vault.keepDownloaded(vault.resolve(mine))
        }

        server.damage(theirs)
        // As this drive's route answers for another workspace's node.
        server.extraRoutes = { method, segments, query, _ ->
            if (method == "GET" && segments == listOf("drive", "nodes", theirs, "versions") && query["workspaceId"] != server.graceWorkspace) 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.") else null
        }
        val cold = vault().also { it.buildCatalogue() }
        cold.refreshOffline(listOf(theirs, mine))
        assertEquals(setOf(theirs, mine), kept())
        server.trash(mine)
        cold.sync()
        cold.refreshOffline(listOf(theirs, mine))
        assertEquals(setOf(theirs), kept())
    }

    /* A kept folder whose only news is a damaged file is looked at again once, and then says so; a family's too. */
    @Test
    fun aKeptFolderWhoseOnlyNewsIsDamagedSaysSoOnce() {
        val folder = server.folder(server.root, "Kept")
        server.file(folder, "a.txt", text("a"))
        vault.buildCatalogue()
        vault.keepFolder(vault.resolve(folder))
        assertFalse(vault.keptFolderStale(folder))
        val damaged = server.file(folder, "b.txt", text("b"))
        server.damage(damaged)
        vault.sync()
        assertTrue("shown as whole", vault.keptFolderStale(folder))
        vault.keepFolder(vault.resolve(folder))
        assertEquals(listOf(damaged), Offline.failures(app).map { it.fileId })
        assertFalse(vault.keptFolderStale(folder))

        val (family, phone) = withFamily()
        val areas = mapOf(family.workspaceId to family.groupId)
        phone.indexAreas(areas)
        phone.keepFolder(phone.item(family.workspaceId, family.rootId)!!)
        val planted = server.file(family.rootId, "planted.txt", text("planted"))
        server.damage(planted)
        phone.indexAreas(areas)
        fun record() = Offline.folders(app).single { it.id == family.rootId }
        assertTrue(phone.familyFolderStale(record()))
        phone.keepFolder(phone.item(family.workspaceId, family.rootId)!!)
        assertTrue(Offline.failures(app).any { it.fileId == planted })
        assertFalse(phone.familyFolderStale(record()))
    }

    // A key change after a share ended.

    /*
     * A file's keys change though its folder gained a damaged row since. Fails if the change reads what is beside the file:
     * the share it follows has ended, and the old keys would go on opening the file.
     */
    @Test
    fun aDamagedSiblingNeverStopsAFilesKeyChange() {
        val folder = server.folder(server.root, "Plans")
        val file = server.file(folder, "plan.txt", text("plan"))
        vault.listChildren(server.root)
        val item = vault.listChildren(folder).single()
        val before = server.node(file).keyEpoch
        val sibling = server.file(folder, "planted.txt", text("planted"))
        server.damage(sibling)
        val siblingEpoch = server.node(sibling).keyEpoch
        assertEquals(1, vault.rotate(item).done)
        assertTrue(server.node(file).keyEpoch > before)
        assertEquals("plan.txt", server.record(file).name)
        assertEquals(siblingEpoch, server.node(sibling).keyEpoch)
        assertEquals(emptyList<Pair<String, String>>(), PendingRotations.of(app).all())
    }

    /*
     * Damaged rows below the folder, more than fill a page of the work: everything else gets its new keys, and the change says
     * it didn't finish and stays owed. Fails if one stops the rest, or if a change that left items at the old keys is done.
     */
    @Test
    fun aDamagedRowBelowNeverKeepsTheOthersFromTheirNewKeys() {
        val folder = server.folder(server.root, "Plans")
        val damaged = (1..3).map { server.file(folder, "damaged $it.txt", text("x")) }
        val shut = server.folder(folder, "Shut")
        val inside = server.file(shut, "inside.txt", text("inside"))
        val version = server.file(folder, "version.txt", text("version"))
        val sub = server.folder(folder, "Sub")
        val good = listOf(server.file(folder, "good.txt", text("good")), sub, server.file(sub, "deep.txt", text("deep")))
        vault.listChildren(server.root)
        val item = vault.resolve(folder)
        val old = (good + damaged + shut + inside + version).associateWith { server.node(it).keyEpoch }
        for (id in damaged + shut) server.damage(id)
        server.node(version).version!!.contentKeyEnvelope = server.node(damaged[0]).metadataEnvelope
        server.rotationBatch = 2

        assertThrows(RotationStuck::class.java) { vault.rotate(item) }
        val target = server.node(folder).keyEpoch
        assertEquals("the others are at the new keys", listOf(target, target, target), good.map { server.node(it).keyEpoch })
        assertEquals(listOf("good.txt", "Sub", "deep.txt"), good.map { server.record(it).name })
        for (id in damaged + shut + inside + version) assertEquals(old[id], server.node(id).keyEpoch)
        assertEquals("still owed", listOf(server.workspace to folder), PendingRotations.of(app).all())
        // What has the new keys opens here, beside what doesn't.
        assertEquals(setOf("Sub", "good.txt"), vault.listChildren(folder).map { it.name }.toSet() - "version.txt")
    }

    /*
     * A folder made while the change runs, at keys newer than it gives, with old files moved into it: they get the change's keys,
     * wrapped under the folder's own. Fails if they are wrapped as under the change's, which the server refuses: they would keep the
     * keys someone was just stopped from using, and the change would stay open.
     */
    @Test
    fun oldFilesInAFolderMadeMeanwhileGetTheirNewKeys() {
        val folder = server.folder(server.root, "Plans")
        val old = (1..5).map { server.file(folder, "old $it.txt", text("old")) }
        val sub = server.folder(folder, "Sub")
        val deeper = server.folder(sub, "Deeper")
        val good = listOf(sub, deeper, server.file(deeper, "deep.txt", text("deep")))
        vault.listChildren(server.root)
        val item = vault.resolve(folder)
        server.rotationBatch = 2
        var made: String? = null
        server.beforeRotationSend = {
            if (made == null) made = server.folder(folder, "New").also { new -> old.forEach { server.moveAs(it, new) } }
        }

        vault.rotate(item)
        val target = server.node(folder).keyEpoch
        val newer = server.node(made!!).keyEpoch
        assertTrue("the new folder is past the change", newer > target)
        assertEquals((good + old).map { target }, (good + old).map { server.node(it).keyEpoch })
        assertEquals(old.map { newer }, old.map { server.node(it).parentKeyEpoch })
        assertEquals(listOf("Sub", "Deeper", "deep.txt") + (1..5).map { "old $it.txt" }, (good + old).map { server.record(it).name })
        assertEquals("owed no more", emptyList<Pair<String, String>>(), PendingRotations.of(app).all())
    }

    /*
     * The server takes no key change from this version, and the first item owed doesn't open here. Fails if the refusal is lost
     * with its name, or if what is owed after it is never asked about: nobody would be told that only an update helps.
     */
    @Test
    fun aRefusalOfThisVersionIsToldWithoutTheItemsName() {
        val first = server.folder(server.root, "First")
        val second = server.folder(server.root, "Second")
        server.damage(first)
        val pending = PendingRotations.of(app)
        pending.add(server.workspace, first)
        Thread.sleep(2)
        pending.add(server.workspace, second)
        vault.buildCatalogue()
        server.extraRoutes = { _, segments, _, _ ->
            if ("rotation" in segments) 426 to org.json.JSONObject().put("code", "unsupported").put("message", "Update HushOS to finish this.") else null
        }
        val told = try { org.junit.Assert.assertThrows(KeysNeedUpdate::class.java) { vault.finishRotations() } } finally { server.extraRoutes = null }
        assertEquals(listOf(null, "Second"), told.names)
        assertEquals(listOf(first, second), pending.all().map { it.second })
        assertEquals("Some keys haven’t changed yet. Update HushOS to finish it.", com.hushos.app.ui.drive.StopWords.tooOld(listOf(null)))
    }

    /* Two changes owed, the first's item damaged: the second finishes, and the first stays owed. Fails if it waits, or is dropped as deleted. */
    @Test
    fun anOwedKeyChangeThatCantFinishHoldsUpNoOther() {
        val first = server.folder(server.root, "First")
        val second = server.folder(server.root, "Second")
        server.damage(first)
        val epoch = server.node(second).keyEpoch
        val pending = PendingRotations.of(app)
        pending.add(server.workspace, first)
        Thread.sleep(2)
        pending.add(server.workspace, second)
        vault.buildCatalogue()
        assertEquals(1, vault.finishRotations())
        assertTrue(server.node(second).keyEpoch > epoch)
        assertEquals(listOf(server.workspace to first), pending.all())
    }

    /*
     * The app stops once the folder has its new key and before what is in it: a new process opens those under the folder's key
     * from before, as the server still serves it. Fails if they are passed over on every try, the change never finished.
     */
    @Test
    fun aKeyChangeCutShortFinishesInANewProcess() {
        val folder = server.folder(server.root, "Plans")
        val file = server.file(folder, "plan.txt", text("plan"))
        vault.listChildren(server.root)
        server.failRotationSends = setOf(2)
        assertThrows(Exception::class.java) { vault.rotate(vault.item(folder)!!) }
        val target = server.node(folder).keyEpoch
        assertTrue(server.node(file).keyEpoch < target)
        freshMirror()
        assertEquals(1, vault().also { it.buildCatalogue() }.finishRotations())
        assertEquals(target, server.node(file).keyEpoch)
        assertEquals("plan.txt", server.record(file).name)
        assertEquals(emptyList<Pair<String, String>>(), PendingRotations.of(app).all())
    }

    /* Owed for a file under a folder that doesn't open, in a process that never saw it: the other owed change still finishes. */
    @Test
    fun anOwedKeyChangeUnderADamagedFolderHoldsUpNoOther() {
        val shut = server.folder(server.root, "Shut")
        val first = server.file(shut, "first.txt", text("first"))
        val second = server.folder(server.root, "Second")
        vault.listChildren(server.root)
        vault.listChildren(shut)
        server.damage(shut)
        val pending = PendingRotations.of(app)
        pending.add(server.workspace, first)
        Thread.sleep(2)
        pending.add(server.workspace, second)
        assertEquals(1, vault().finishRotations())
        assertEquals(listOf(server.workspace to first), pending.all())
    }

    /*
     * A folder the server takes only from a newer version of the app, among more than fill a page: everything else gets its new
     * keys, and nothing in it goes out before it. It stays owed, and once it is taken the change ends. Fails if it is said not to
     * open here, also where the work brings what is inside it on a page of its own.
     */
    @Test
    fun aFolderOnlyANewerAppCanSendWaitsForTheUpdate() = waitsForTheUpdate(batch = 2)

    @Test
    fun aFolderOnlyANewerAppCanSendWaitsForTheUpdateOneByOne() = waitsForTheUpdate(batch = 1)

    private fun waitsForTheUpdate(batch: Int) {
        val folder = server.folder(server.root, "Plans")
        val refused = server.folder(folder, "Refused")
        val inside = server.file(refused, "inside.txt", text("inside"))
        val good = (1..4).map { server.file(folder, "good $it.txt", text("good")) }
        vault.listChildren(server.root)
        val old = listOf(refused, inside).associateWith { server.node(it).keyEpoch }
        server.untaken[refused] = Int.MAX_VALUE
        server.rotationBatch = batch

        assertThrows(RotationOutdated::class.java) { vault.rotate(vault.resolve(folder)) }
        val target = server.node(folder).keyEpoch
        for (id in good) assertEquals(target, server.node(id).keyEpoch)
        for ((id, epoch) in old) assertEquals(epoch, server.node(id).keyEpoch)
        assertFalse(server.rotationBatches.any { inside in it })
        assertTrue(server.freezes.isEmpty())
        assertEquals(listOf(server.workspace to folder), PendingRotations.of(app).all())
        assertEquals(listOf("inside.txt"), vault.listChildren(refused).map { it.name })

        // The next opening asks for the update too, and doesn't say of the whole folder that its keys are the old ones. No sync
        // after it tries again, however long the app runs: only an update helps.
        var now = 0L
        vault.owedClock = { now }
        assertEquals(listOf(null), assertThrows(KeysNeedUpdate::class.java) { vault.finishRotations() }.names)
        now = 24 * 3_600_000L
        assertFalse(vault.rotationsDue())

        server.untaken[refused] = 1
        assertEquals(1, vault.finishRotations())
        for (id in listOf(refused, inside)) assertEquals(target, server.node(id).keyEpoch)
        assertTrue(PendingRotations.of(app).all().isEmpty())
    }

    /* Beside an item that waits for another reason, an update alone doesn't finish it. Fails if it is said to. */
    @Test
    fun besideWhatWaitsForAnotherReasonNoUpdateIsAskedFor() {
        val folder = server.folder(server.root, "Plans")
        val outdated = server.folder(folder, "Refused")
        val busy = server.file(folder, "busy.txt", text("busy"))
        vault.listChildren(server.root)
        server.untaken[outdated] = Int.MAX_VALUE
        server.refuses = setOf(busy)
        assertThrows(RotationStuck::class.java) { vault.rotate(vault.resolve(folder)) }
    }

    /*
     * The same in a family's folder, which this version then leaves alone until something in the folder changed. Fails if every check
     * walks it again, or if nothing ever does.
     */
    @Test
    fun aFamilysWalkGoesPastWhatOnlyANewerAppCanSend() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val refused = server.folder(family.rootId, "Trips")
        val inside = server.file(refused, "Packing.txt", text("packing"))
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        family.replaceKeys()
        val target = (phone.sync.sync(family.summary) as FamilyState.Accepted).view.areas.single().walkTarget()!!
        server.untaken[refused] = Int.MAX_VALUE
        server.rotationBatch = 1
        assertThrows(WalkOutdated::class.java) { phone.sync.walk(family.groupId, target) }
        val epoch = server.node(family.rootId).keyEpoch
        assertEquals(epoch, server.node(family.fileId).keyEpoch)
        for (id in listOf(refused, inside)) assertTrue(server.node(id).keyEpoch < epoch)
        assertFalse(server.rotationBatches.any { inside in it })
        assertTrue(server.freezes.isEmpty())
        assertTrue(server.running(family.rootId))

        val sent = server.rotationBatches.size
        assertThrows(WalkOutdated::class.java) { phone.sync.walk(family.groupId, target, byItself = true) }
        assertEquals(sent, server.rotationBatches.size)

        server.untaken.clear()
        phone.sync.walk(family.groupId, target.copy(changeSeq = target.changeSeq!! + 1), byItself = true)
        for (id in listOf(refused, inside)) assertEquals(epoch, server.node(id).keyEpoch)
    }

    /* A family folder's walk likewise: the damaged row waits, every other node is at the new keys, and the walk says it stopped. */
    @Test
    fun aFamilysWalkGoesPastADamagedRow() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val sub = server.folder(family.rootId, "Trips")
        val deep = server.file(sub, "Packing.txt", text("packing"))
        val damaged = (1..3).map { server.file(family.rootId, "damaged $it.txt", text("x")) }
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        for (id in damaged) server.damage(id)
        family.replaceKeys()
        val view = (phone.sync.sync(family.summary) as FamilyState.Accepted).view
        server.rotationBatch = 2
        assertThrows(WalkStopped::class.java) { phone.sync.walk(family.groupId, view.areas.single().walkTarget()!!) }
        val target = server.node(family.rootId).keyEpoch
        for (id in listOf(family.fileId, sub, deep)) assertEquals(target, server.node(id).keyEpoch)
        for (id in damaged) assertTrue(server.node(id).keyEpoch < target)
    }

    // Copies and moves.

    /*
     * A folder moved into a family folder: what opens moves, the folder stays with what doesn't, and the move says so. Fails if
     * the damaged row leaves an empty folder at the destination, or the source goes to the Trash with it.
     */
    @Test
    fun aFolderMoveTakesWhatItCanAndStaysWithTheRest() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val (folder, first, damaged, last) = plans()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        phone.vault.listChildren(server.root)
        val refused = assertThrows(Refused::class.java) { phone.vault.moveAcross(folder, family.rootId) }
        assertEquals(folderStayed("Plans", 1), refused.message)
        val made = phone.vault.listChildren(family.rootId, family.workspaceId).first { it.isFolder }
        assertEquals(listOf("a.txt", "c.txt"), phone.vault.listChildren(made.id, family.workspaceId).map { it.name })
        assertNull(runCatching { server.node(first) }.getOrNull())
        assertNull(runCatching { server.node(last) }.getOrNull())
        assertEquals(folder, server.node(damaged).parentId)
        assertNull(server.node(folder).trashedAt)

        // A damaged folder may hold anything: nothing else left is no reason to take it to the Trash with its folder.
        val holds = server.folder(server.root, "Holds")
        server.damage(server.folder(holds, "Shut"))
        phone.vault.listChildren(server.root)
        assertEquals(folderStayed("Holds", 1), assertThrows(Refused::class.java) { phone.vault.moveAcross(holds, family.rootId) }.message)
        assertNull(server.node(holds).trashedAt)
    }

    /* A copy here, out of a share and from a link: the rest is copied and what isn't is said. Fails if it stops halfway, or says it is done. */
    @Test
    fun aFolderCopyTakesWhatItCanAndNeverSaysItIsWhole() {
        server.pinGrace()
        val (own) = plans()
        val sub = server.folder(own, "Sub")
        server.damage(server.file(sub, "deeper.txt", text("deeper")))
        val (theirs) = plans(server.graceRoot)
        server.shareWithMe(theirs)
        vault.listChildren(server.root)
        vault.mountShares()
        fun made(name: String) = server.children(server.root).single { it.version == null && it.id !in setOf(own, theirs) && runCatching { server.record(it.id).name }.getOrNull() == name }.id
        fun inside(id: String) = server.children(id).filter { it.kind == "file" }.map { server.record(it.id).name }.sorted()

        val inPart = assertThrows(CopiedInPart::class.java) { vault.copy(own, server.root, "Copy") }
        assertEquals("2 items in “Copy” couldn’t be copied. Everything else was.", Problems.say(inPart, ""))
        assertEquals(listOf("a.txt", "c.txt"), inside(made("Copy")))

        assertThrows(CopiedInPart::class.java) { vault.copyAcross(theirs, server.root, "Across") }
        assertEquals(listOf("a.txt", "c.txt"), inside(made("Across")))

        val link = LinkVault(server.origin, server.link(theirs))
        val top = link.open(null)
        assertThrows(CopiedInPart::class.java) { vault.saveFromLink(link, top, server.root, "Saved") }
        assertEquals(listOf("a.txt", "c.txt"), inside(made("Saved")))
    }

    /* This account's own files and a family folder, both open on a phone. */
    private fun withFamily(): Pair<FamilyFixture, Vault> {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        phone.vault.listChildren(server.root)
        return family to phone.vault
    }

    /*
     * A file whose record changed to one that doesn't open, its content the same version, while this phone holds it as it was:
     * moved alone or with its folder, it stays, or the server would delete it, history and all, for a copy of the old record.
     * One renamed meanwhile moves under the name it has now. Fails if the row held here stands in for the one served.
     */
    @Test
    fun aMoveNeverTakesTheRowHeldHereForTheOneServed() {
        val (family, phone) = withFamily()
        val folder = server.folder(server.root, "Plans")
        val inside = server.file(folder, "inside.txt", text("inside"))
        val alone = server.file(server.root, "alone.txt", text("alone"))
        val renamed = server.file(server.root, "old.txt", text("renamed"))
        phone.listChildren(server.root)
        phone.listChildren(folder)
        for (id in listOf(inside, alone)) server.damage(id)
        server.renameAs(renamed, "new.txt")

        assertEquals(folderStayed("Plans", 1), assertThrows(Refused::class.java) { phone.moveAcross(folder, family.rootId) }.message)
        assertThrows(ItemUnreadable::class.java) { phone.moveAcross(alone, family.rootId) }
        assertEquals("nothing named them as a move's source", emptyList<JSONObject>(), server.begins.toList())
        assertEquals(folder to server.root, server.node(inside).parentId to server.node(alone).parentId)
        assertNull(server.node(folder).trashedAt)

        assertEquals("new.txt", phone.moveAcross(renamed, family.rootId)!!.name)
    }

    /* A folder another device adds while the move runs was never made at the destination. Fails if it goes to the Trash as moved. */
    @Test
    fun aFolderAddedDuringAMoveKeepsItsFolder() {
        val (family, phone) = withFamily()
        val folder = server.folder(server.root, "Plans")
        val sub = server.folder(folder, "Sub")
        server.file(sub, "file.txt", text("file"))
        phone.listChildren(server.root)
        var added: String? = null
        server.beforeAnswer = { method, path -> if (added == null && method == "POST" && path == "drive/uploads") added = server.folder(folder, "Added") }
        assertEquals(folderStayed("Plans", 1), assertThrows(Refused::class.java) { phone.moveAcross(folder, family.rootId) }.message)
        assertEquals(folder, server.node(added!!).parentId)
        assertNull(server.node(folder).trashedAt)
        // What did move went as before: its emptied folder to the Trash.
        assertTrue(server.node(sub).trashedAt != null)
    }

    /* A file whose name opens and whose content key doesn't: the copies go past it and say so. Fails if it ends them halfway. */
    @Test
    fun aDamagedContentKeyCostsACopyThatFileAlone() {
        server.pinGrace()
        fun folder(parent: String): String = server.folder(parent, "Plans").also { made ->
            server.file(made, "a.txt", text("a"))
            server.node(server.file(made, "b.txt", text("b"))).version!!.contentKeyEnvelope = server.node(made).metadataEnvelope
            server.file(made, "c.txt", text("c"))
        }
        val own = folder(server.root)
        val theirs = folder(server.graceRoot)
        server.shareWithMe(theirs)
        vault.listChildren(server.root)
        vault.mountShares()
        val link = LinkVault(server.origin, server.link(theirs))
        val top = link.open(null)
        for ((name, copy) in listOf<Pair<String, () -> Unit>>("Copy" to { vault.copy(own, server.root, "Copy") }, "Across" to { vault.copyAcross(theirs, server.root, "Across") },
            "Saved" to { vault.saveFromLink(link, top, server.root, "Saved") })) {
            assertThrows(CopiedInPart::class.java) { copy() }
            val made = server.children(server.root).single { server.record(it.id).name == name }.id
            assertEquals(name, listOf("a.txt", "c.txt"), server.children(made).map { server.record(it.id).name }.sorted())
        }
    }

    // Move to Trash, the one thing a row that doesn't open takes.

    /*
     * In this account's own files, an editor's share and a family folder: by its id, in the workspace it was listed in, with
     * nothing read or sealed; its folder stops listing it and its kept copy goes. Fails if it is sent to another workspace, or
     * for a row that opens by now, or anything else is sent for it.
     */
    @Test
    fun aDamagedRowGoesToTheTrashWhereItWasListed() {
        server.pinGrace()
        val (family, phone) = withFamily()
        val (shared) = plans(server.graceRoot)
        server.shareWithMe(shared)
        phone.mountShares()
        val kept = server.file(server.root, "kept.txt", text("kept"))
        phone.buildCatalogue()
        phone.keepDownloaded(phone.resolve(kept))
        server.damage(kept)
        phone.sync()
        server.damage(server.file(family.rootId, "planted.txt", text("planted")))
        for ((folder, ws) in listOf(server.root to server.workspace, shared to server.graceWorkspace, family.rootId to family.workspaceId)) {
            val row = phone.list(folder, ws).unread.single()
            assertEquals(ws, row.workspaceId)
            val sent = server.requests.size
            phone.trashUnread(row)
            assertEquals(listOf("POST /drive/nodes/${row.id}/trash"), server.requests.drop(sent).map { it.replace("/api", "") })
            assertTrue(server.node(row.id).trashedAt != null)
            assertEquals(emptyList<String>(), phone.list(folder, ws).unreadIds())
            // Undo: back in its folder by its id, as it was.
            phone.restoreUnread(row)
            assertNull(server.node(row.id).trashedAt)
            phone.sync()
            assertEquals(listOf(row.id), phone.list(folder, ws).unreadIds())
            phone.trashUnread(phone.list(folder, ws).unread.single())
        }
        phone.sync()
        phone.refreshOffline(listOf(kept))
        assertEquals(emptySet<String>(), kept())
        // It is in My files' Trash, said as missing there, so the Trash can be emptied of it: from the catalogue and without one.
        for (list in listOf(phone.ownTrash(), vault().ownTrash())) {
            assertEquals(emptyList<String>() to listOf(kept), list.rows.map { it.item.id } to list.unread.map { it.id })
            assertTrue(TrashWords.empties(EmptyTrashPlan.of(list) { null }, TrashPlace.Mine))
        }

        val again = server.file(server.root, "again.txt", text("again"))
        server.damage(again)
        phone.sync()
        val row = phone.list(server.root).unread.single()
        server.renameAs(again, "again.txt")
        phone.sync()
        val sent = server.requests.size
        assertThrows(Refused::class.java) { phone.trashUnread(row) }
        assertEquals(sent, server.requests.size)
    }

    /* Damaged and then trashed, a folder hides what is in it from Recent and search though this phone still opens that. */
    @Test
    fun aTrashedDamagedFolderHidesWhatIsInIt() {
        val folder = server.folder(server.root, "Plans")
        val file = server.file(folder, "plan.txt", text("plan"))
        vault.buildCatalogue()
        server.damage(folder)
        vault.sync()
        assertTrue("not in the Trash yet", file in vault.catalogueAll().map { it.id } && vault.liveItem(file) != null)
        server.trash(folder)
        vault.sync()
        assertFalse(file in vault.catalogueAll().map { it.id })
        assertNull(vault.liveItem(file))
    }

    /*
     * A folder repaired and moved, then the one it was in moved into it: the sync that hears of both ends. Fails if it walks
     * what is below the changed folders round and round, still filing the first where it was.
     */
    @Test
    fun foldersThatLeadRoundAreWalkedOnce() {
        val (a, b) = server.folder(server.root, "A") to server.folder(server.root, "B")
        val x = server.folder(a, "X")
        server.damage(x)
        vault.buildCatalogue()
        server.renameAs(x, "X again")
        server.moveAs(x, b)
        server.moveAs(a, x)
        // Listed fresh before the sync: the row held names its new place, while the catalogue has it where it was.
        vault.list(b, fresh = true)
        fun syncs() {
            val done = Thread { vault.sync() }.apply { isDaemon = true; start() }
            done.join(20_000)
            assertFalse("the sync never ended", done.isAlive)
        }
        syncs()
        server.touch(b)
        syncs()
        assertEquals(listOf("X again"), vault.list(b).names())
        assertEquals(listOf("A"), vault.list(x).names())
    }

    // Links.

    /* A link's folder lists beside a damaged row, on every page. Fails if it hides the rest, or the link stops there. */
    @Test
    fun aLinksFolderListsBesideADamagedRow() {
        val (folder, _, damaged, _) = plans()
        server.childrenPage = 1
        val link = LinkVault(server.origin, server.link(folder))
        link.open(null)
        val listed = link.list(folder)
        assertEquals(listOf("a.txt", "c.txt") to listOf(damaged), listed.names() to listed.unreadIds())
    }

    /*
     * A password link whose item is damaged: the right password is never called wrong, and a wrong one still is. Fails if the
     * item's failure is put on the password, which then can't be got right.
     */
    @Test
    fun aRightPasswordIsNeverCalledWrongForADamagedItem() {
        val (folder) = plans()
        val url = server.link(folder, "correct horse")
        server.damage(folder)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val session = LinkSession(url, server.origin, scope)
            fun until(what: String, done: () -> Boolean) {
                val end = System.currentTimeMillis() + 30_000
                while (!done()) { assertTrue("$what never came", System.currentTimeMillis() < end); Thread.sleep(10) }
            }
            session.start()
            until("the password gate") { session.needsPassword }
            session.password = "wrong horse"
            session.unlock()
            until("the wrong password") { session.wrong }
            assertNull(session.trouble)
            session.wrong = false
            session.password = "correct horse"
            session.unlock()
            until("the damaged item") { session.trouble != null || session.wrong }
            assertFalse(session.wrong)
            assertEquals(LinkTrouble.DAMAGED, session.trouble)
        } finally {
            scope.cancel()
        }
    }

    // Room in someone's shared folder.

    /*
     * An upload refused for room in a folder Grace shared says it is that folder's, and Make room (this person's own storage) is
     * never offered for it; in this person's own files it is as before. Fails if the two are told alike.
     */
    @Test
    fun anUploadASharedFolderHasNoRoomForIsNeverThisPersonsStorage() {
        server.pinGrace()
        val folder = server.folder(server.graceRoot, "Shared")
        server.shareWithMe(folder)
        vault.mountShares()
        vault.listChildren(server.root)
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "uploads")) 402 to JSONObject().put("code", "over-quota").put("message", "There isn’t enough room. 12 MB free.") else null
        }
        val file = File(app.cacheDir, "big.txt").also { it.writeText("big") }
        val theirs = assertThrows(SharedFolderFull::class.java) { vault.upload(file, "big.txt", "text/plain", folder, null) }
        val said = Problems.say(theirs, "")
        assertEquals("There isn’t enough room in this shared folder.", said)
        assertEquals(said, TransferQueue.reasonWords(said))
        assertFalse(TransferQueue.isNoRoom(said))
        val own = assertThrows(ApiError::class.java) { vault.upload(file, "big.txt", "text/plain", server.root, null) }
        assertEquals(402, own.status)
    }
}
