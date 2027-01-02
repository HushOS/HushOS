package com.hushos.app.files

import android.content.pm.ProviderInfo
import android.database.Cursor
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.indexAreas
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyWordsSince
import com.hushos.app.data.vault.familyGuardKept
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.forgetFamilyCopies
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.transfers.WriteBacks
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.testing.TestListenableWorkerBuilder
import com.hushos.app.data.UploadWorker
import kotlinx.coroutines.runBlocking
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.UUID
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
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.io.FileNotFoundException

/*
 * Families in the Files app (Android 6): the real HushOSDocumentsProvider and its own vault, ledger and family sync,
 * against FakeDrive serving rosters the core signs (FamilyFixture). A root is a family the provider's own ledger accepted,
 * holding the folders route 25 proved; it goes, its copies with it, when the family is left or the account removed; and
 * every write from Files goes through the family write path, refused before anything is sent while the guard is owed,
 * once the family went elsewhere, when it goes while the write is on its way, and once the session ended.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ProviderFamiliesTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val app get() = RuntimeEnvironment.getApplication()
    private val authority get() = "${app.packageName}.documents"

    @Before
    fun signIn() {
        // A completion whose answer is lost is asked for again at once here: how long it waits is UploadFinishTest's.
        Resumable.pause = {}
        // The mirror is this test's own, on its own disk.
        com.hushos.app.data.drive.Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        FamilyFixture.signIn(server, "provider-families-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        WorkManagerTestInitHelper.initializeTestWorkManager(app, Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build())
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        WriteBacks.afterContent = null
        WriteBacks.beforeSlotId = null
        WriteBacks.fault = null
        WriteBacks.afterNewestChosen = null
        WriteBacks.afterStaged = null
        TransferQueue.beforeSlotEnqueued = null
        com.hushos.app.data.transfers.FailedTransfers.beforeWrite = null
        Reservations.forgetHeld()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /* The provider as the system makes it, with family loads run on the calling thread. */
    private fun provider(): HushOSDocumentsProvider {
        val info = ProviderInfo().apply {
            authority = this@ProviderFamiliesTest.authority
            exported = true
            grantUriPermissions = true
            readPermission = android.Manifest.permission.MANAGE_DOCUMENTS
            writePermission = android.Manifest.permission.MANAGE_DOCUMENTS
        }
        return Robolectric.buildContentProvider(HushOSDocumentsProvider::class.java).create(info).get().also { it.runFamilyLoad = { load -> load.run() } }
    }

    private fun rows(cursor: Cursor, column: String): List<String?> = cursor.use { c ->
        val index = c.getColumnIndexOrThrow(column)
        generateSequence { if (c.moveToNext()) c.getString(index) else null }.toList()
    }

    private fun familyRoots(provider: HushOSDocumentsProvider) = rows(provider.queryRoots(null), Root.COLUMN_ROOT_ID).filter { it != "hushos" }

    private val top get() = FamilyDoc.Top(family.groupId).id
    private val folder get() = FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId).id
    private val file get() = FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId).id

    private val slot get() = WriteBacks.slotOf(family.workspaceId, family.fileId)

    /*
     * What another app wrote, kept as the file's pending save as the close callback keeps it (ProviderFamilies.save), the
     * file as the app opened it being the row this vault holds. The file's slot.
     */
    private fun writeBack(families: ProviderFamilies, doc: FamilyDoc.Node, edit: File,
                          opened: com.hushos.app.data.vault.Opened = families.vault.item(doc.workspaceId, doc.nodeId)!!): String {
        assertTrue("the save wasn't kept", families.save(doc, edit, opened))
        return WriteBacks.slotOf(doc.workspaceId, doc.nodeId)
    }

    private fun jobs(slot: String) = WorkManager.getInstance(app).getWorkInfosByTag(WriteBacks.SLOT + slot).get()

    /*
     * A run of the slot's job as WorkManager starts it: the worker with the slot request's input and tags (WorkManager holds
     * a job with those tags), its doWork called directly as UploadWorkerTest does (a worker run through the synchronous test
     * executor can't ask WorkManager anything). The run is the waiting job's own (its id), so what the job tells apart by
     * id (its own from the family's other uploads) is told apart here as on a phone; with none waiting, an id of its own.
     */
    private fun runJob(slot: String): ListenableWorker.Result {
        val session = TransferQueue.accountTag(Shared.session(app)!!)
        val queued = jobs(slot)
        assertTrue("no job was queued for the slot", queued.isNotEmpty())
        // The job as it was queued: naming the save the slot held then, however many replaced it since.
        val job = queued.firstOrNull { it.state == androidx.work.WorkInfo.State.ENQUEUED } ?: queued.last()
        val file = File(job.tags.first { it.startsWith("file:") }.removePrefix("file:"))
        assertEquals(TransferQueue.slotRequest(job.id, slot, file, family.groupId.lowercase(), session).tags, job.tags)
        val id = if (job.state == androidx.work.WorkInfo.State.ENQUEUED) job.id else UUID.randomUUID()
        val request = TransferQueue.slotRequest(id, slot, file, family.groupId.lowercase(), session)
        val worker = TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
        return runBlocking { worker.doWork() }
    }

    private fun begins() = server.requests.count { it == "POST /api/drive/uploads" }

    /* The file's bytes as another phone of the account reads them from the server. */
    private fun serverText(): String {
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        other.vault.listChildren(family.rootId, family.workspaceId)
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        other.vault.download(family.fileId, out, workspaceId = family.workspaceId)
        return out.readText()
    }

    private fun queued() = WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get()

    private fun read(provider: HushOSDocumentsProvider, documentId: String): String =
        ParcelFileDescriptor.AutoCloseInputStream(provider.openDocument(documentId, "r", null)).use { it.readBytes().decodeToString() }

    private fun driveWritesSince(count: Int) = server.requests.drop(count).filter { !it.startsWith("GET") && "/drive/" in it }

    private val rootsUri get() = DocumentsContract.buildRootsUri(authority)
    private fun rootsTold() = shadowOf(app.contentResolver).notifiedUris.count { it.uri == rootsUri }

    /*
     * App lock on. Fails if HushOS stays in the file pickers, if an app let in before still reads, lists or writes, with HushOS open or
     * locked, or if what an app had opened before is lost when it closes it.
     */
    @Test
    fun withAppLockOnNothingOpensAndNoSaveIsLost() {
        val provider = provider()
        assertEquals(listOf("family:${family.groupId}"), familyRoots(provider))
        assertEquals("marker-family", read(provider, file))
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val opened = families.vault.item(doc.workspaceId, doc.nodeId)!!
        val epoch = families.epochOf(doc)
        val edit = families.editCopy(doc, keepContents = false, epoch).apply { writeText("written before") }
        val key = com.hushos.core.randomBytes(32u)
        val lock = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        try {
            assertTrue(com.hushos.app.data.account.AppLock.turnOn(app, Shared.session(app)!!, lock, key))
            for (locked in listOf(false, true)) {
                // A refusal the disk hadn't taken yet, which the next open has to try again.
                if (locked) { families.vault.familyState.refusalsOwed.add("a-folder"); com.hushos.app.data.account.AppLock.lock(app) }
                assertEquals(emptyList<String?>(), rows(provider.queryRoots(null), Root.COLUMN_ROOT_ID))
                for (ask in listOf({ provider.queryChildDocuments("root", null, null as String?) }, { provider.queryDocument(file, null) }, { provider.openDocument(file, "r", null) },
                    { provider.openDocument(file, "w", null) }, { provider.createDocument(folder, "text/plain", "New.txt") }))
                    assertThrows(FileNotFoundException::class.java) { ask() }
            }
            provider.onFamilyEditClosed(null, families, doc, edit, opened)
            assertEquals("written before", File(WriteBacks.dir(app, slot), WriteBacks.pending(app, slot)!!.id + ".bin").readText())

            // Unlocked, and then removed from the family: what was opened before the lock is let go of with the rest.
            assertTrue(com.hushos.app.data.account.AppLock.unlock(app, lock, key))
            assertTrue("a-folder" in com.hushos.app.data.families.FamilySessions.of(Shared.session(app)!!).refusalsOwed)
            assertNull(families.vault.familyWordsSince(doc.workspaceId, epoch))
            family.notMember = true
            family.listed = false
            val after = Vault(app, DriveApi(Shared.session(app)!!))
            ProviderFamilies(after, FamilySync(after, sweeps = false, tellsFiles = false)) { 0L }.load()
            assertNotNull(families.vault.familyWordsSince(doc.workspaceId, epoch))
        } finally { com.hushos.app.data.account.AppLock.forget() }
    }

    /*
     * The family's root: `family:<groupId>`, titled the family's name, its one folder the family's top folder opened
     * through the provider's ledger, Sam's file listed and read byte for byte into the family folder's copies. Fails if
     * the provider shows no family, names it otherwise, lists the folder or file under any other id, or reads them other
     * than through its own ledger.
     */
    @Test
    fun aFamilyItsLedgerAcceptedIsARootWithItsFolder() {
        val provider = provider()
        assertEquals(listOf("family:${family.groupId}"), familyRoots(provider))
        val titles = provider.queryRoots(null).use { c ->
            generateSequence { if (c.moveToNext()) c.getString(c.getColumnIndexOrThrow(Root.COLUMN_ROOT_ID)) to c.getString(c.getColumnIndexOrThrow(Root.COLUMN_TITLE)) else null }.toMap()
        }
        assertEquals("Lindqvist family", titles["family:${family.groupId}"])
        assertEquals(listOf(folder), rows(provider.queryChildDocuments(top, null, null as String?), Document.COLUMN_DOCUMENT_ID))
        assertEquals(listOf("Photos"), rows(provider.queryChildDocuments(top, null, null as String?), Document.COLUMN_DISPLAY_NAME))
        assertEquals(listOf(file), rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID))
        assertEquals("marker-family", read(provider, file))
        assertTrue(FamilyCopies.folder(app.cacheDir, family.workspaceId)!!.walkTopDown().any { it.isFile })
        assertTrue(provider.isChildDocument(top, file))
        assertFalse(provider.isChildDocument("root", file))
    }

    /*
     * The app's session ends while Files has a family's folder open. Fails if Files' vault, with the family's keys and names, stays
     * in memory until Files asks for something, or if Files then gets an empty folder rather than being told to sign in.
     */
    @Test
    fun theSessionsEndLetsGoOfFilesVault() {
        val provider = provider()
        fun held(field: String) = HushOSDocumentsProvider::class.java.getDeclaredField(field).apply { isAccessible = true }.get(provider)
        // On a thread of its own, as Files loads the families: one that stays when the session doesn't.
        val keeps = ArrayList<Any?>()
        provider.runFamilyLoad = { load -> Thread { load.run(); keeps += (held("served") as ThreadLocal<*>).get() }.apply { start(); join() } }
        familyRoots(provider)
        assertEquals("the loading thread keeps the vault", listOf<Any?>(null), keeps.distinct())
        // A family is answered for without the drive, which is asked for here.
        fun shown(): List<String?> {
            provider.queryChildDocuments("root", null, null as String?)
            return rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        }
        assertEquals(listOf(file), shown())
        val first = held("vault") as Vault
        Vault.fromShared(app)!!.close()
        assertTrue("one session, whoever made the vault", first.closed)
        val until = System.currentTimeMillis() + 5_000
        while (held("vault") != null && System.currentTimeMillis() < until) Thread.sleep(10)
        assertEquals(null to null, held("vault") to held("families"))
        // The same session still stored: opened afresh.
        assertEquals(listOf(file), shown())
        // A request of the ended session's that comes back only now, refused: the vault in use since stays, with what it loaded.
        val second = held("vault")
        HushOSDocumentsProvider::class.java.getDeclaredMethod("dropVault", Vault::class.java).apply { isAccessible = true }.invoke(provider, first)
        assertTrue("the next session's vault went with the ended one's", second != null && held("vault") === second)
        (second as Vault).close()
        Shared.clearSession(app)
        assertThrows(android.app.AuthenticationRequiredException::class.java) { shown() }
    }

    /*
     * A family not let in yet (accepted the invitation, waiting) and one whose member list was shown differently have no
     * root, and nothing of them opens through the provider. Fails if a family route 2 lists but the ledger didn't accept
     * is shown.
     */
    @Test
    fun aFamilyWaitingOrShownDifferentlyHasNoRoot() {
        family.groupState = "accepted"
        val waiting = provider()
        assertEquals(emptyList<String>(), familyRoots(waiting))
        assertThrows(FileNotFoundException::class.java) { waiting.queryChildDocuments(top, null, null as String?) }
        // Let in, but the server shows another roster 2 than the one this account's pin holds: a fork.
        family.groupState = "active"
        family.chain = listOf(family.r1, family.r2Other)
        val forked = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(forked)
        assertEquals(emptyList<FamilyRoot>(), families.load())
        assertTrue(families.sync.sync(family.summary) is FamilyState.Fork)
        assertThrows(FileNotFoundException::class.java) { families.children(FamilyDoc.Top(family.groupId)) }
    }

    /*
     * Left on the app (another vault of the session): Files is told at once, and the provider's next answer checks the
     * family again: its root is gone, its own ledger let go of the folder, and the copies it read and the edit it was
     * writing are deleted. Fails if the app's leave doesn't tell Files, if the provider answers from the roots it loaded
     * before, or keeps the family's keys, copies or edits.
     */
    @Test
    fun aFamilyLeftOnTheAppLeavesFilesWithItsCopies() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        assertEquals("marker-family", read(provider, file))
        val copies = FamilyCopies.folder(app.cacheDir, family.workspaceId)!!
        assertTrue(copies.exists())
        val edit = familiesOf(provider).editCopy(FamilyDoc.of(file) as FamilyDoc.Node, keepContents = true)
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        // The app's acceptance told Files too; the provider looked since, and still shows the family.
        assertEquals(listOf("family:${family.groupId}"), familyRoots(provider))
        val told = rootsTold()
        assertTrue(phone.sync.leave(family.groupId) is FamilySync.Leaving.Left)
        assertTrue("Files wasn't told", rootsTold() > told)
        assertEquals(emptyList<String>(), familyRoots(provider))
        assertThrows(FileNotFoundException::class.java) { provider.queryChildDocuments(folder, null, null as String?) }
        assertFalse(copies.exists())
        assertFalse(edit.exists())
    }

    /*
     * A family file kept on this phone is read from that copy: while the family opens (the server is asked for that version, and
     * nothing of it is downloaded again), and by a provider started without a network, whose family has no root yet. Once Files
     * finds the removal itself, the kept copy is gone and the document opens nothing. Fails if Files reads past a kept copy or
     * without asking, or a removal it finds leaves one.
     */
    @Test
    fun aFileKeptOnThisPhoneOpensFromItsCopyUntilTheFamilyIsLeft() {
        com.hushos.app.data.account.AccountStore.of(app).adopt(Shared.session(app)!!.userId)
        com.hushos.app.data.drive.FamilyKeeps.run(Vault.fromShared(app)!!, TransferQueue.Family(family.groupId, family.workspaceId), family.fileId, folder = false) { _, _, _ -> }
        val provider = provider()
        familyRoots(provider)
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val before = server.requests.size
        assertEquals("marker-family", read(provider, file))
        assertEquals("a kept file was fetched again", 0, server.requests.drop(before).count { it.contains("/store/") })
        assertEquals("the server wasn't asked for it", 1, server.requests.drop(before).count { it.endsWith("/versions/${server.node(family.fileId).version!!.id}/url") })

        Vault.fromShared(app)!!.close()
        server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") }
        val offline = provider()
        assertEquals("marker-family", read(offline, file))
        server.beforeAnswer = null

        Vault.fromShared(app)!!.close()
        family.notMember = true
        family.listed = false
        val after = provider()
        familyRoots(after)
        assertEquals(emptyList<com.hushos.app.data.drive.Offline.Entry>(), com.hushos.app.data.drive.Offline.entries(app))
        assertThrows(FileNotFoundException::class.java) { read(after, file) }
    }

    /*
     * Version 1 is kept; a save of version 2 from Files landed since, and the family can't be opened now (no network): the kept
     * copy is refused, since the app would write version 1's changes over version 2; still refused once the landing was read
     * and forgotten, until version 2 is the one kept. Fails if a read falls back to a copy older than what this phone knows.
     */
    @Test
    fun aKeptCopyOlderThanALandedSaveIsNeverReadInItsPlace() {
        com.hushos.app.data.account.AccountStore.of(app).adopt(Shared.session(app)!!.userId)
        fun keep() = com.hushos.app.data.drive.FamilyKeeps.run(Vault.fromShared(app)!!, TransferQueue.Family(family.groupId, family.workspaceId), family.fileId, folder = false) { _, _, _ -> }
        fun offlineStart(): HushOSDocumentsProvider {
            Vault.fromShared(app)!!.close()
            server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") }
            return provider()
        }
        keep()
        server.newVersion(family.fileId, "version 2".toByteArray())
        WriteBacks.noteLanding(app, slot, server.node(family.fileId).version!!.id)
        assertThrows(FileNotFoundException::class.java) { read(offlineStart(), file) }
        // Online again: the read catches up with the landing, and forgets it.
        server.beforeAnswer = null
        val online = provider()
        familyRoots(online)
        rows(online.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        assertEquals("version 2", read(online, file))
        assertEquals(null, WriteBacks.landing(app, slot))
        // What that read fetched is version 2; once it is gone from the cache, the kept copy doesn't stand in for it.
        com.hushos.app.data.drive.DecryptedCopies.dropOpened(app.cacheDir, Long.MAX_VALUE)
        assertThrows(FileNotFoundException::class.java) { read(offlineStart(), file) }
        server.beforeAnswer = null
        keep()
        assertEquals("version 2", read(offlineStart(), file))
        server.beforeAnswer = null
    }

    // A family file whose bytes are here, kept or read by another app before (FilesKeptTest has this account's own)

    private val both = listOf(true, false)
    /* The file is on this phone, kept or only read before, and nothing of the family is in memory (`restart`). */
    private fun fileHere(kept: Boolean): HushOSDocumentsProvider {
        com.hushos.app.data.account.AccountStore.of(app).adopt(Shared.session(app)!!.userId)
        val vault = Vault.fromShared(app)!!
        // Neither copy from a round before.
        val key = com.hushos.app.data.drive.Offline.Key(family.fileId, family.workspaceId, family.groupId)
        com.hushos.app.data.drive.Offline.forget(app, key)
        FamilyCopies.folder(app.cacheDir, family.workspaceId)!!.deleteRecursively()
        if (kept) com.hushos.app.data.drive.FamilyKeeps.run(vault, TransferQueue.Family(family.groupId, family.workspaceId), family.fileId, folder = false) { _, _, _ -> }
        else {
            // The app reads the folder's feed once the family is accepted there; Files' own vault never does. First, since its
            // first check clears what was read of a family before.
            appLooks()
            assertEquals("marker-family", read(provider(), file))
        }
        assertEquals("the copies here", kept to !kept, com.hushos.app.data.drive.Offline.isKept(app, key) to copies.any { it.isFile })
        return restart()
    }
    /* The app accepts the family and reads its folder's feed to the end. */
    private fun appLooks() {
        val phone = family.phone(File(app.noBackupFilesDir, com.hushos.app.data.families.FamilyRecords.FOLDER))
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.indexAreas(mapOf(family.workspaceId to family.groupId))
    }
    private val copies get() = FamilyCopies.folder(app.cacheDir, family.workspaceId)!!.walkTopDown()

    /* The next process: nothing in memory, all of the disk. */
    private fun restart(): HushOSDocumentsProvider {
        com.hushos.app.data.LiveVaults.app = null
        com.hushos.app.data.drive.Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        com.hushos.app.data.drive.KeptRemovals.clear()
        com.hushos.app.data.drive.KeptLists.clear()
        com.hushos.app.data.drive.Silence.over()
        com.hushos.app.data.drive.StandingNoes.clear()
        return provider()
    }
    private fun offline() { server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") } }
    private fun online() { server.beforeAnswer = null; server.falseReply = null; com.hushos.app.data.drive.Silence.over() }
    private fun words(code: String) = org.json.JSONObject().put("code", code).put("message", "No.")
    private fun shut(what: String, provider: HushOSDocumentsProvider) { assertThrows("$what: it opened", Exception::class.java) { read(provider, file) } }

    /* Whichever request gets no answer, of the family, its folder or the version, the copy opens; whichever gets a no, it doesn't. */
    @Test
    fun aFamilyFileHereOpensOnNoAnswerAlone() {
        for (kept in both) {
            fileHere(kept)
            // The list of families, this one, its folder, the version.
            val one = "groups/${family.groupId}"
            for (route in listOf("groups", one, "/children", "/url")) {
                fun says(status: Int, code: String): HushOSDocumentsProvider {
                    online()
                    return restart().also { server.falseReply = { _, path -> if (path.contains(route, ignoreCase = true) && (route == "groups" || route == one || path.endsWith(route))) status to words(code) else null } }
                }
                for (status in listOf(408, 429, 500, 503)) assertEquals("$route $status, kept $kept", "marker-family", read(says(status, "busy"), file))
                for ((status, code) in if (route == "groups") listOf(501 to "unsupported") else if (route == one) emptyList() else listOf(403 to "forbidden", 404 to "not-found", 423 to "locked", 426 to "upgrade", 501 to "unsupported", 418 to "new-to-this-app")) {
                    shut("$route $status", says(status, code))
                    // What a no is noted of opens again once the app read the feed: none of these stands for the next one.
                    online()
                    appLooks()
                    if (!kept) assertEquals("marker-family", read(restart(), file))
                }
                online()
                assertEquals("asked again after $route, kept $kept", "marker-family", read(restart(), file))
            }
            offline()
            assertEquals("no connection, kept $kept", "marker-family", read(restart(), file))
            online()
        }
    }

    /* What the server said no to stays shut without an answer, in the next process too, until it gives it again. */
    @Test
    fun aFamilyFileRefusedStaysShut() {
        for (kept in both) {
            for ((route, status, code) in listOf(Triple("/url", 403, "forbidden"), Triple("/children", 404, "not-found"), Triple("/url", 410, "gone"))) {
                val provider = fileHere(kept)
                server.falseReply = { _, path -> if (path.endsWith(route)) status to words(code) else null }
                shut("$route $status", provider)
                offline()
                shut("offline after $route $status", provider)
                shut("offline after $route $status, in the next process", restart())
                online()
                assertEquals("kept $kept", "marker-family", read(restart(), file))
                // The file given again says nothing of the folders above it: the app reads the folder's changes first.
                offline()
                shut("offline, before the app looked", restart())
                online()
                appLooks()
                if (!kept) assertEquals("marker-family", read(restart(), file))
                offline()
                assertEquals("offline once the app looked, kept $kept", "marker-family", read(restart(), file))
                online()
            }
        }
    }

    @Test
    fun aFamilyFileInTheTrashIsNotOpened() {
        for (kept in both) {
            val provider = fileHere(kept)
            server.trash(family.fileId)
            shut("in the Trash", provider)
            offline()
            shut("in the Trash, offline", provider)
            shut("in the Trash, in the next process", restart())
            online()
            server.putBack(family.fileId)
            assertEquals("put back, kept $kept", "marker-family", read(restart(), file))
        }
    }

    /*
     * This account isn't in the family any more, and Files finds it out itself after a restart: nothing opens, and what was
     * decrypted for other apps goes with the family as a kept copy does. Fails if a copy of either kind is still there.
     */
    @Test
    fun aFamilysEndTakesItsCopiesAfterARestartToo() {
        for (kept in both) {
            offline()
            online()
            val provider = fileHere(kept)
            family.notMember = true
            family.listed = false
            shut("not in the family", provider)
            assertEquals("a decrypted copy stayed", emptyList<File>(), copies.filter { it.isFile }.toList())
            assertEquals(emptyList<com.hushos.app.data.drive.Offline.Entry>(), com.hushos.app.data.drive.Offline.entries(app))
            offline()
            shut("offline since", provider)
            shut("offline since, in the next process", restart())
            online()
            family.notMember = false
            family.listed = true
            FamilyFixture.signIn(server, "provider-families-test-$kept")
            family.storePin(family.pin(listOf(family.r1, family.r2)))
        }
    }

    /* The app was refused the list of its families, or this one's: a copy doesn't open where nobody answers since, until that is answered. */
    @Test
    fun aNoToAllFamilyFilesStandsUntilItsAnswer() {
        val api = com.hushos.app.data.families.GroupsApi(Shared.session(app)!!)
        for (kept in both) for (ask in listOf<() -> Unit>({ api.listGroups() }, { api.identities(family.groupId, null) })) {
            val provider = fileHere(kept)
            server.falseReply = { _, path -> if ("groups" in path) 423 to words("locked") else null }
            assertTrue(runCatching(ask).isFailure)
            offline()
            shut("refused", provider)
            online()
            api.group(family.groupId)
            offline()
            shut("refused, and another question answered", provider)
            online()
            ask()
            offline()
            assertEquals("answered, kept $kept", "marker-family", read(provider, file))
            online()
        }
    }

    /*
     * The app let go of the family: Files asks about it at the next file, not once its list is old. Fails if a file kept of it opens
     * while nobody answers or the list is refused, or stays shut once the server lists the family again.
     */
    @Test
    fun aFamilyLetGoOfOpensByTheListsNextAnswerAlone() {
        val provider = fileHere(kept = true)
        assertEquals("marker-family", read(provider, file))
        Vault.fromShared(app)!!.forgetFamilyCopies(listOf(family.workspaceId))
        offline()
        shut("nobody answers", provider)
        shut("nobody answers, asked again", provider)
        online()
        server.falseReply = { _, path -> if (path == "groups") 403 to words("forbidden") else null }
        shut("the list is refused", provider)
        online()
        assertEquals("marker-family", read(provider, file))
    }

    /* The server won't take a family's change from this version of the app: no copy opens where nobody answers since, until it answers a question of all files. */
    @Test
    fun aFamilyChangeRefusedAsTooOldShutsItsCopies() {
        val api = com.hushos.app.data.families.GroupsApi(Shared.session(app)!!)
        for (kept in both) {
            val provider = fileHere(kept)
            server.falseReply = { method, path -> if (method == "POST" && "groups" in path) 426 to words("unsupported") else null }
            assertEquals(426, api.postGrants(family.groupId, family.workspaceId, "{}").status)
            offline()
            shut("too old", provider)
            online()
            api.listGroups()
            offline()
            assertEquals("answered, kept $kept", "marker-family", read(provider, file))
            online()
        }
    }

    /* An end of the family this phone hasn't finished, or a folder it no longer has by this phone's own record: nothing opens without an answer. */
    @Test
    fun whatIsLeftToFinishOfAFamilyShutsItsCopies() {
        val user = Shared.session(app)!!.userId
        val records = com.hushos.app.data.families.FamilyRecords.of(app)
        for (kept in both) {
            fileHere(kept)
            offline()
            assertEquals("kept $kept", "marker-family", read(restart(), file))
            records.putEnd(user, family.groupId, listOf(family.workspaceId))
            shut("an end not finished", restart())
            records.deleteEnd(user, family.groupId)
            assertEquals("kept $kept", "marker-family", read(restart(), file))
            // The mirror didn't take a refusal of the folder yet.
            val provider = restart()
            assertEquals("kept $kept", "marker-family", read(provider, file))
            val owed = familiesOf(provider).vault.familyState.refusalsOwed
            owed.add(family.workspaceId.lowercase())
            shut("a refusal not written down", provider)
            owed.clear()
            // Nor its rows, by this process's families alone.
            val rows = familiesOf(provider).vault.rowsOwed
            rows.add(family.workspaceId.lowercase())
            shut("rows still to go", provider)
            rows.clear()
            // A removal whose files are still being taken away.
            val note = com.hushos.app.data.drive.KeptRemovals.note(app, user, Reservations.generation, family.groupId, family.workspaceId, null, tell = false)!!
            shut("a removal under way", provider)
            com.hushos.app.data.drive.KeptRemovals.drop(app, note)
            assertEquals("kept $kept", "marker-family", read(provider, file))
            val record = records.read(user, family.groupId)!!
            records.put(user, family.groupId, record.copy(areas = emptyList()))
            shut("a folder the family no longer has", restart())
            records.put(user, family.groupId, record)
            assertEquals("kept $kept", "marker-family", read(restart(), file))
            online()
        }
    }

    /* The app heard that this account isn't in the family, and the phone couldn't finish letting go of it: Files opens nothing of it meanwhile. */
    @Test
    fun aRemovalThePhoneCouldntFinishShutsTheCopies() {
        fileHere(kept = true)
        val phone = family.phone(File(app.noBackupFilesDir, com.hushos.app.data.families.FamilyRecords.FOLDER))
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        family.notMember = true
        family.listed = false
        phone.sync.beforeForget = { throw java.io.IOException("no room") }
        assertFalse(phone.sync.sync(family.summary) is FamilyState.Wiped)
        offline()
        shut("a removal not finished", restart())
        online()
        shut("and with an answer", restart())
    }

    /* The family is shown differently than this phone accepted it (a fork), as the app found out: Files opens nothing of it. */
    @Test
    fun aForkTheAppFoundShutsTheFamilysCopies() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        for (kept in both) {
            fileHere(kept)
            family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
            val phone = family.phone(com.hushos.app.data.families.FamilyRecords.of(app).let { File(app.noBackupFilesDir, com.hushos.app.data.families.FamilyRecords.FOLDER) })
            assertFalse(phone.sync.sync(family.summary) is FamilyState.Accepted)
            offline()
            shut("the app found a fork", restart())
            online()
            shut("the server shows the fork", restart())
            family.chain = listOf(family.r1, family.r2, family.r3)
            FamilyFixture.signIn(server, "provider-families-fork-$kept")
            family.storePin(family.pin(listOf(family.r1, family.r2)))
        }
    }

    @Test
    fun aNewerVersionOfAFamilyFileIsNeverPassedOver() {
        for (kept in both) {
            val provider = fileHere(kept)
            server.newVersion(family.fileId, "newer".toByteArray())
            offline()
            assertEquals("nobody told this phone, kept $kept", "marker-family", read(provider, file))
            online()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            offline()
            shut("a version this phone heard of and doesn't have", provider)
            shut("in the next process", restart())
            online()
            assertEquals("newer", read(provider, file))
            server.newVersion(family.fileId, "marker-family".toByteArray())
        }
    }

    /* The file changed right after its folder was listed: the answer that gives the address says so. */
    @Test
    fun theAddressSaysWhatAFamilyFileIsByNow() {
        for (kept in both) {
            val provider = fileHere(kept)
            fun meanwhile(change: () -> Unit) {
                val once = java.util.concurrent.atomic.AtomicBoolean()
                server.beforeAnswer = { _, path -> if (path.endsWith("/url") && once.compareAndSet(false, true)) change() }
            }
            meanwhile { server.trash(family.fileId) }
            shut("put in the Trash", provider)
            online()
            server.putBack(family.fileId)
            assertEquals("put back, kept $kept", "marker-family", read(provider, file))
            meanwhile { server.newVersion(family.fileId, "newer".toByteArray()) }
            assertEquals("a newer version, kept $kept", "newer", read(provider, file))
            online()
            server.newVersion(family.fileId, "marker-family".toByteArray())
            assertEquals("marker-family", read(provider, file))
            val later = server.folder(family.rootId, "Later $kept")
            meanwhile { server.moveAs(family.fileId, later) }
            assertEquals("moved, kept $kept", "marker-family", read(provider, file))
            val times = java.util.concurrent.atomic.AtomicInteger()
            server.beforeAnswer = { _, path -> if (path.endsWith("/url")) server.moveAs(family.fileId, if (times.getAndIncrement() % 2 == 0) family.rootId else later) }
            shut("moved each time it is asked about", provider)
            online()
            server.moveAs(family.fileId, family.rootId)
        }
    }

    /* The same of one that isn't on this phone: read anew once, and what is over by then goes to no other app. */
    @Test
    fun theAddressSaysWhatAFamilyFileToDownloadIsByNow() {
        val provider = fileHere(kept = false)
        val later = server.folder(family.rootId, "Later")
        fun meanwhile(change: () -> Unit) {
            // A version that isn't here.
            server.newVersion(family.fileId, "not here".toByteArray())
            val once = java.util.concurrent.atomic.AtomicBoolean()
            server.beforeAnswer = { _, path -> if (path.endsWith("/url") && once.compareAndSet(false, true)) change() }
        }
        meanwhile { server.moveAs(family.fileId, later) }
        assertEquals("moved elsewhere", "not here", read(provider, file))
        meanwhile { server.newVersion(family.fileId, "newer".toByteArray()) }
        assertEquals("a newer version", "newer", read(provider, file))
        val times = java.util.concurrent.atomic.AtomicInteger()
        server.newVersion(family.fileId, "not here".toByteArray())
        server.beforeAnswer = { _, path -> if (path.endsWith("/url")) { times.incrementAndGet(); server.newVersion(family.fileId, "again".toByteArray()) } }
        shut("another each time it is asked about", provider)
        assertEquals("asked for ever", 2, times.get())
        meanwhile { server.trash(family.fileId) }
        shut("put in the Trash", provider)
        online()
    }

    /* The app was refused the changes of the family's folder: a copy doesn't open where nobody answers since, until they are read. */
    @Test
    fun aNoToAFamilysFeedStandsUntilItIsRead() {
        for (kept in both) {
            val provider = fileHere(kept)
            fun says(status: Int, reply: org.json.JSONObject) {
                server.falseReply = { _, path -> if (path.endsWith("/${family.workspaceId}/changes", ignoreCase = true)) status to reply else null }
                runCatching { appLooks() }
                online()
                offline()
            }
            fun opens(what: String) {
                online()
                appLooks()
                // The app's first check of a family clears what Files read of it before.
                if (!kept) assertEquals("marker-family", read(provider, file))
                offline()
                assertEquals("$what, kept $kept", "marker-family", read(provider, file))
                online()
            }
            says(423, words("locked"))
            shut("refused", provider)
            opens("read after the refusal")
            says(423, words("locked"))
            says(200, org.json.JSONObject())
            shut("refused, and an answer nothing can be made of", provider)
            opens("read after both")
        }
    }

    /* A page of the folder's feed that this phone couldn't take in: what it said isn't known here, until the feed is read again. */
    @Test
    fun aPageOfAFamilysFeedThatIsntWrittenShutsItsCopies() {
        for (kept in both) {
            val provider = fileHere(kept)
            offline()
            assertEquals("kept $kept", "marker-family", read(provider, file))
            online()
            server.touch(family.fileId)
            val mirror = com.hushos.app.data.drive.Mirror.shared(app)
            mirror.write { it.execSQL("CREATE TRIGGER full BEFORE INSERT ON feed_rows BEGIN SELECT RAISE(ABORT, 'full'); END") }
            runCatching { appLooks() }
            mirror.write { it.execSQL("DROP TRIGGER full") }
            offline()
            shut("a page came and isn't here", provider)
            online()
            appLooks()
            if (!kept) assertEquals("marker-family", read(provider, file))
            offline()
            assertEquals("the feed was read since, kept $kept", "marker-family", read(provider, file))
            online()
        }
    }

    /* App lock on: nothing of a family is read or asked. */
    @Test
    fun withAppLockOnNoFamilyCopyOpens() {
        val provider = fileHere(kept = true)
        try {
            assertTrue(com.hushos.app.data.account.AppLock.turnOn(app, Shared.session(app)!!,
                com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"), com.hushos.core.randomBytes(32u)))
            val before = server.requests.size
            shut("locked", provider)
            assertEquals("asked the server", before, server.requests.size)
            offline()
            shut("locked, offline", provider)
        } finally { com.hushos.app.data.account.AppLock.forget(); online() }
    }

    /*
     * The list refused to another vault of the session (the app's) right after the provider loaded: its roots are loaded again, and once
     * more when the server answers. Fails if Files offers folders for minutes that nothing can be written into.
     */
    @Test
    fun aListRefusedElsewhereHasTheRootsLoadedAgain() {
        var now = 0L
        fun vault() = Vault(app, DriveApi(Shared.session(app)!!))
        val (here, elsewhere) = vault() to vault()
        val families = ProviderFamilies(here, FamilySync(here, sweeps = false, tellsFiles = false)) { now }
        assertEquals(listOf(family.groupId), families.load().map { it.groupId })
        assertFalse(families.due())
        server.falseReply = { _, path -> if (path == "groups") 403 to org.json.JSONObject().put("code", "forbidden").put("message", "Not now.") else null }
        assertTrue(runCatching { elsewhere.families.list() }.isFailure)
        assertTrue(families.due())
        assertEquals(emptyList<FamilyRoot>(), families.load())
        // Its own refusal is no news to it: asked again after the pause, as after any load that failed.
        assertFalse(families.due())
        server.falseReply = null
        now += 31_000
        assertEquals(listOf(family.groupId), families.load().map { it.groupId })
        assertFalse(families.due())
    }

    /*
     * Removed by the server while nothing else on the phone looked (the app closed): the provider's own load, once its
     * roots are old, asks about the family route 2 stopped listing, wipes it in its own ledger, deletes its copies and
     * tells Files. Fails if the provider keeps a root, a key or a copy of a family the server said it isn't in.
     */
    @Test
    fun aRemovalTheProviderFindsItselfTakesTheRootKeysAndCopies() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        assertEquals(listOf(family.groupId), families.load().map { it.groupId })
        val doc = FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId)
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        val copy = families.readCopy(doc)
        assertEquals("marker-family", copy.readText())
        family.notMember = true
        family.listed = false
        // Not due yet: what it showed stands until its roots are old.
        assertFalse(families.due())
        now += 6 * 60_000L
        assertTrue(families.due())
        val told = rootsTold()
        assertEquals(emptyList<FamilyRoot>(), families.load())
        assertTrue(rootsTold() > told)
        assertFalse(vault.areaLedger.isArea(family.workspaceId))
        assertFalse(copy.exists())
        assertThrows(FileNotFoundException::class.java) { families.readCopy(doc) }
    }

    /*
     * Removed by the server while only the Files app looked, with a family file's save failed for good (its row kept for
     * Retry) and another left without a job: the provider's load that confirms the removal ends the family's transfers,
     * as the app's sync does. No save's plaintext is left in the queue, and the row says why, with nothing to retry.
     * Fails if a confirmed removal leaves a pending save's contents or a Retry behind.
     */
    @Test
    fun aRemovalTheProviderConfirmsEndsTheFamilysSaves() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        families.load()
        val doc = FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId)
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        val slot = writeBack(families, doc, families.editFor(doc, "w").apply { writeText("failed save") })
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments == listOf("drive", "uploads")) 400 to org.json.JSONObject().put("code", "invalid").put("message", "Refused.") else inner(method, segments, query, body)
        }
        assertEquals(ListenableWorker.Result.failure()::class, runJob(slot)::class)
        server.extraRoutes = inner
        val stray = WriteBacks.save(app, Reservations.generation, WriteBacks.Target(family.workspaceId, UUID.randomUUID().toString(), "Other.txt", "text/plain",
            family.rootId, family.groupId.lowercase(), family.workspaceId.lowercase()), File(app.cacheDir, "stray").apply { writeText("left without a job") })!!.slot
        family.notMember = true
        family.listed = false
        now += 6 * 60_000L
        assertEquals(emptyList<FamilyRoot>(), families.load())
        assertFalse("a failed save's plaintext outlived the removal", WriteBacks.dir(app, slot).exists())
        assertFalse("a save without a job outlived the removal", WriteBacks.dir(app, stray).exists())
        val rows = com.hushos.app.data.transfers.FailedTransfers.of(app).all()
        assertTrue(rows.isNotEmpty() && rows.all { it.reason == com.hushos.app.data.families.FamilyWords.NOT_IN_FAMILY && it.sourceGone() })
    }

    /*
     * A family Files showed whose member list the server now shows differently (a fork), or that the server says this
     * account isn't in while route 2 still lists it: its root goes at the provider's next load, its ledger refuses it and
     * its copies go. Fails if a root outlives its family's acceptance.
     */
    @Test
    fun aRootGoesWhenItsFamilyIsShownDifferentlyOrNotThisAccountsAnyMore() {
        var now = 0L
        family.chain = listOf(family.r1, family.r2, family.r3)
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        assertEquals(listOf(family.groupId), families.load().map { it.groupId })
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        val copy = families.readCopy(FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId))
        // Another history from roster 3 than the one accepted.
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        now += 6 * 60_000L
        assertEquals(emptyList<FamilyRoot>(), families.load())
        assertFalse(copy.exists())
        assertThrows(FileNotFoundException::class.java) { families.children(FamilyDoc.Top(family.groupId)) }
        // A fresh session's provider on a family shown as it was, then the server says this account isn't in it while
        // route 2 still lists it.
        vault.close()
        family.chain = listOf(family.r1, family.r2, family.r3)
        FamilyFixture.signIn(server, "provider-families-test-2")
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val again = Vault(app, DriveApi(Shared.session(app)!!))
        val other = ProviderFamilies(again, FamilySync(again, sweeps = false, tellsFiles = false)) { now }
        assertEquals(listOf(family.groupId), other.load().map { it.groupId })
        family.notMember = true
        now += 6 * 60_000L
        assertEquals(emptyList<FamilyRoot>(), other.load())
        assertFalse(again.areaLedger.isArea(family.workspaceId))
    }

    /*
     * Files writes in a family folder: a new folder, a file written back as a new version, a rename and Move to Trash, all
     * through the provider's ledger, and another phone of the account reads the new bytes. Fails if any of them goes
     * another way than the family write path (keys the ledger made or holds), or lands anything but what Files wrote.
     */
    @Test
    fun filesWritesLandThroughTheFamilyWritePath() {
        val provider = provider()
        val made = provider.createDocument(folder, Document.MIME_TYPE_DIR, "Trips")
        val trips = FamilyDoc.of(made) as FamilyDoc.Node
        assertEquals(family.workspaceId, trips.workspaceId)
        assertEquals("Trips", server.record(trips.nodeId).name)
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val edit = families.editCopy(FamilyDoc.of(file) as FamilyDoc.Node, keepContents = true)
        assertTrue(edit.path.startsWith(FamilyCopies.edits(app.filesDir, family.workspaceId)!!.path))
        assertEquals("marker-family", edit.readText())
        edit.writeText("edited in another app")
        assertEquals(ListenableWorker.Result.success(), runJob(writeBack(families, FamilyDoc.of(file) as FamilyDoc.Node, edit)))
        provider.renameDocument(made, "Trips 2026")
        assertEquals("Trips 2026", server.record(trips.nodeId).name)
        provider.deleteDocument(made)
        assertTrue(server.node(trips.nodeId).trashedAt != null)
        // Another phone of the account, its own ledger: the bytes Files wrote.
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        val recipes = other.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        other.vault.download(recipes.id, out, workspaceId = family.workspaceId)
        assertEquals("edited in another app", out.readText())
        // Never out of the family folder, into another, or into the drive.
        assertThrows(FileNotFoundException::class.java) { provider.moveDocument(file, folder, "root") }
    }

    /*
     * The write barrier: while the family's guard is owed, Files writes nothing into its folders. A direct write is
     * refused; an edit another app already wrote is not dropped but queued, and its job sends nothing until the guard is
     * kept, then lands. Fails if a write passes without the guard kept, or an edit is lost to a barrier that only holds
     * for now.
     */
    @Test
    fun filesWritesNothingWhileTheGuardIsOwed() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val edit = families.editCopy(doc, keepContents = false).apply { writeText("held behind the guard") }
        val sent = server.requests.size
        val debt = family.leaveGuardOwed(families.vault)
        assertThrows(FileNotFoundException::class.java) { provider.createDocument(folder, Document.MIME_TYPE_DIR, "Trips") }
        val job = writeBack(families, doc, edit)
        assertTrue("the edit wasn't kept for its job", WriteBacks.contentOf(app, job).exists())
        assertTrue(runJob(job) != ListenableWorker.Result.success())
        assertEquals("a write went out under an owed guard", emptyList<String>(), driveWritesSince(sent))
        families.vault.familyGuardKept(debt)
        assertEquals(ListenableWorker.Result.success(), runJob(job))
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        assertEquals("held behind the guard", families.readCopy(doc).readText())
    }

    /*
     * Left elsewhere after Files opened the file and before it wrote it back: the close keeps nothing (the leave took the edit),
     * so no plaintext reaches the queue and nothing is sent. Fails if a save is kept for a family that ended after its open, on
     * the strength of roots or rows loaded before the leave.
     */
    @Test
    fun aWriteBackAfterTheFamilyWentElsewhereKeepsNothing() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val opened = families.vault.item(doc.workspaceId, doc.nodeId)!!
        val epoch = families.epochOf(doc)
        val edit = families.editCopy(doc, keepContents = false, epoch).apply { writeText("not sent") }
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        assertEquals(listOf("family:${family.groupId}"), familyRoots(provider))
        assertTrue(phone.sync.leave(family.groupId) is FamilySync.Leaving.Left)
        val sent = server.requests.size
        assertFalse(families.save(doc, edit, opened))
        assertFalse("a save of a family let go of reached the queue", WriteBacks.dir(app, slot).exists())
        assertTrue(jobs(slot).isEmpty())
        assertEquals(emptyList<String>(), driveWritesSince(sent))
    }

    /*
     * Left elsewhere while a rename from Files is on its way (between its entry and its send): the final gate refuses it in
     * the family's words. Fails if the final gate doesn't check whether the folder was let go of since the write began.
     */
    @Test
    fun aRenameTheFamilyLeavesMidwayIsNotSent() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        val version = server.node(family.fileId).metadataVersion
        var sent = 0
        families.vault.beforeWriteGate = {
            families.vault.beforeWriteGate = null
            assertTrue(phone.sync.leave(family.groupId) is FamilySync.Leaving.Left)
            sent = server.requests.size
        }
        assertThrows(FamilyFailure::class.java) { families.rename(FamilyDoc.of(file) as FamilyDoc.Node, "Renamed.txt") }
        assertEquals(emptyList<String>(), driveWritesSince(sent))
        assertEquals(version, server.node(family.fileId).metadataVersion)
    }

    /*
     * The session ended (a sign-out) while a rename from Files was on its way: nothing goes. Fails if the final gate lets a
     * closed session's write through while the provider's ledger still holds the family.
     */
    @Test
    fun aRenameFromASessionThatEndedSendsNothing() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val version = server.node(family.fileId).metadataVersion
        var sent = 0
        families.vault.beforeWriteGate = {
            families.vault.beforeWriteGate = null
            families.vault.close()
            sent = server.requests.size
        }
        assertThrows(SessionEnded::class.java) { families.rename(FamilyDoc.of(file) as FamilyDoc.Node, "Renamed.txt") }
        assertEquals(emptyList<String>(), driveWritesSince(sent))
        assertEquals(version, server.node(family.fileId).metadataVersion)
    }

    /*
     * A write-back whose first run gets no answer (every begin dropped): the job is retried, not dropped, and its next run
     * lands the new version with nothing left on the reservation ledger. Fails if a failed write-back is lost.
     */
    @Test
    fun aFailedWriteBackIsRetriedUntilItLands() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val edit = families.editFor(doc, "w").apply { writeText("written while offline") }
        val job = writeBack(families, doc, edit)
        server.beforeAnswer = { method, path -> if (method == "POST" && path == "drive/uploads") throw java.io.IOException("dropped") }
        assertEquals(ListenableWorker.Result.retry(), runJob(job))
        assertEquals("marker-family", families.readCopy(doc).readText())
        server.beforeAnswer = null
        assertEquals(ListenableWorker.Result.success(), runJob(job))
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        other.vault.download(family.fileId, out, workspaceId = family.workspaceId)
        assertEquals("written while offline", out.readText())
    }

    /* The process killed mid-upload, as a test can: nothing after it runs. */
    private class Killed : Error()

    /*
     * A write-back's run that died with its upload reserved (the process killed between its begin and its end): the job's
     * next run first settles that reservation through the ledger (aborted on the server, off the ledger), then sends the
     * new version afresh. Fails if an interrupted write-back is dropped or leaves its room reserved.
     */
    @Test
    fun anInterruptedWriteBackIsSettledThenSentAgain() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val edit = families.editFor(doc, "w").apply { writeText("written before the crash") }
        val job = writeBack(families, doc, edit)
        val ledger = WriteBacks.pending(app, job)!!.ledger
        // The job's first run, as the worker runs it, killed after its begin.
        assertThrows(Killed::class.java) {
            FamilyUploads.upload(Vault.fromShared(app)!!, family.groupId, family.workspaceId, File(app.cacheDir, "killed").apply { writeText("written before the crash") },
                "Recipes.txt", "text/plain", family.rootId, family.fileId, ledger) { throw Killed() }
        }
        assertEquals(1, Reservations.all(app).count { it.job == ledger })
        val aborts = server.requests.count { it.startsWith("POST ") && it.endsWith("/abort") }
        assertEquals(ListenableWorker.Result.success(), runJob(job))
        assertEquals(aborts + 1, server.requests.count { it.startsWith("POST ") && it.endsWith("/abort") })
        assertEquals(emptyList<Reservations.Record>(), Reservations.all(app))
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        assertEquals("written before the crash", families.readCopy(doc).readText())
    }

    /*
     * Another app writing a family file in each mode: "wa" appends to what the file held and "rw" writes over it in place,
     * so both keep it; "w", "wt" and "rwt" truncate. The writer is played with the platform's own reading of the mode
     * (ParcelFileDescriptor.parseMode), and the new version is read back from the server. Fails if a mode that keeps the
     * contents starts the edit empty (the new version would hold only the appended bytes) or one that truncates doesn't.
     */
    @Test
    fun eachWriteModeKeepsOrDropsWhatTheFileHeld() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        for (mode in listOf("wa", "rw", "rwt", "wt", "w")) {
            val before = families.readCopy(doc).readText()
            val wrote = "[$mode]"
            val edit = families.editFor(doc, mode)
            writeAs(mode, edit, wrote)
            assertEquals(ListenableWorker.Result.success(), runJob(writeBack(families, doc, edit)))
            // The job landed it in its own vault: Files lists the folder again, as it does once told.
            families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
            val expected = when (mode) {
                "wa" -> before + wrote
                "rw" -> wrote + before.drop(wrote.length)
                else -> wrote
            }
            assertEquals("mode $mode", expected, families.readCopy(doc).readText())
        }
        // Another phone reads what the last write left.
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        val recipes = other.vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        other.vault.download(recipes.id, out, workspaceId = family.workspaceId)
        assertEquals("[w]", out.readText())
    }

    /*
     * The drive's own files take the same rule: an edit for "wa" or "rw" starts from the current version, one for "w",
     * "wt" or "rwt" starts empty. Fails if the personal path seeds by "r" alone (an append would replace the file).
     */
    @Test
    fun aPersonalFileOpenedToAppendKeepsWhatItHeld() {
        val notes = server.file(server.root, "Notes.txt", "personal notes".toByteArray())
        val provider = provider()
        rows(provider.queryChildDocuments("root", null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val vault = HushOSDocumentsProvider::class.java.getDeclaredField("vault").apply { isAccessible = true }.get(provider) as Vault
        for (mode in listOf("wa", "rw")) assertEquals(mode, "personal notes", provider.personalEdit(vault, notes, mode).readText())
        // The platform makes the file when it opens it for a truncating mode: nothing of the old version is in it.
        for (mode in listOf("w", "wt", "rwt")) assertEquals(mode, "", provider.personalEdit(vault, notes, mode).let { if (it.exists()) it.readText() else "" })
    }

    /* Plays another app writing `text` into a file it opened in `mode`, as the platform opens it. */
    private fun writeAs(mode: String, file: File, text: String) {
        val flags = ParcelFileDescriptor.parseMode(mode)
        java.io.RandomAccessFile(file, "rw").use { out ->
            if (flags and ParcelFileDescriptor.MODE_TRUNCATE != 0) out.setLength(0)
            out.seek(if (flags and ParcelFileDescriptor.MODE_APPEND != 0) out.length() else 0)
            out.write(text.toByteArray())
        }
    }

    /*
     * A tree Files kept (a family folder granted to an app) reopened by a fresh provider after a restart, its index of
     * parents gone: a document two levels down still opens, its parents found through the ledger by listing where the
     * folder's change feed puts them. A document outside the tree is still refused. Fails if tree membership is judged
     * from the rows this process happens to hold.
     */
    @Test
    fun aTreeKeptAcrossARestartOpensItsChildrenAndNothingOutside() {
        val first = provider()
        val trips = first.createDocument(folder, Document.MIME_TYPE_DIR, "Trips")
        val notes = first.createDocument(trips, "text/plain", "Notes.txt")
        // The process restarts: a fresh provider and vault, and no index of where nodes sit.
        File(app.filesDir, "files-parents.json").delete()
        com.hushos.app.data.families.FamilySessions.of(Shared.session(app)!!).forgetPlaces()
        val fresh = provider()
        val tree = DocumentsContract.buildTreeDocumentUri(authority, folder)
        ParcelFileDescriptor.AutoCloseInputStream(fresh.openFile(DocumentsContract.buildDocumentUriUsingTree(tree, notes), "r")).use { assertEquals(0, it.readBytes().size) }
        assertTrue(fresh.isChildDocument(folder, notes))
        // A tree at Trips holds Notes.txt but not Sam's file beside Trips.
        val tripsTree = DocumentsContract.buildTreeDocumentUri(authority, trips)
        assertFalse(fresh.isChildDocument(trips, file))
        assertThrows(SecurityException::class.java) { fresh.openFile(DocumentsContract.buildDocumentUriUsingTree(tripsTree, file), "r") }
    }

    /*
     * The last sync got no answer: the root stays, readable, but writes nothing, neither offered (no create on its folders)
     * nor taken, until the family is accepted again. Fails if a root kept on no answer still writes.
     */
    @Test
    fun aRootKeptWithoutAnAnswerIsReadOnlyUntilAcceptedAgain() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        val top = FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId)
        assertTrue(families.load().single().folders.single().writable)
        fun answering(route: (String) -> Boolean, status: Int) {
            server.falseReply = { _, path -> if (route(path)) status to org.json.JSONObject().put("code", "unsupported").put("message", "Not now.") else null }
            now += 6 * 60_000L
        }
        // A busy server says as little as none; what the server refuses, the list or the family, Files doesn't show.
        for (route in listOf({ path: String -> path == "groups" }, { path: String -> path.startsWith("groups/") && path.endsWith("/rosters") })) {
            answering(route, 503)
            assertTrue(families.load().single().unanswered)
            answering(route, 501)
            assertEquals(emptyList<FamilyRoot>(), families.load())
            server.falseReply = null
            now += 6 * 60_000L
            assertTrue(families.load().single().folders.single().writable)
        }
        // Route 5 drops every request: no answer.
        server.beforeAnswer = { _, path -> if (path.startsWith("groups/") && path.endsWith("/rosters")) throw java.io.IOException("dropped") }
        now += 6 * 60_000L
        val kept = families.load().single()
        assertFalse(kept.folders.single().writable)
        assertTrue(kept.unanswered)
        assertEquals(0, families.document(top).flags and Document.FLAG_DIR_SUPPORTS_CREATE)
        assertEquals(listOf("Recipes.txt"), families.children(top).map { it.name })
        val sent = server.requests.size
        assertThrows(FileNotFoundException::class.java) { families.create(top, Document.MIME_TYPE_DIR, "Trips") }
        assertThrows(FileNotFoundException::class.java) { families.editCopy(FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId), keepContents = false) }
        assertEquals(emptyList<String>(), driveWritesSince(sent))
        // Answered again: writable again.
        server.beforeAnswer = null
        now += 60_000L
        assertTrue(families.load().single().folders.single().writable)
        families.create(top, Document.MIME_TYPE_DIR, "Trips")
    }

    /*
     * A family folder Files shows, changed on another device (a new file): the next poll lists it again and tells Files,
     * and a poll that finds nothing new tells nothing. Fails if polling refreshes only the personal drive.
     */
    @Test
    fun aPollTellsFilesOfAFamilyFolderChangedElsewhere() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val listing = DocumentsContract.buildChildDocumentsUri(authority, family.rootId)
        fun told() = shadowOf(app.contentResolver).notifiedUris.count { it.uri == listing }
        assertTrue(provider.pollOnce())
        val before = told()
        server.file(family.rootId, "Budget.txt", "from the web".toByteArray())
        assertTrue(provider.pollOnce())
        assertEquals(before + 1, told())
        assertTrue(provider.pollOnce())
        assertEquals(before + 1, told())
        assertTrue("Budget.txt" in rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DISPLAY_NAME))
    }

    /*
     * A family folder Files shows doesn't answer the next poll: Files is told that it is gone only for the server's own word,
     * from a family folder it serves, and is told of nothing for any other answer. Fails if a refused family folder, one
     * refused for a moment or from the second question on, this account's own drive refused, a 404 from something in between,
     * an error or no answer closes the folder in Files; if one let go of or signed out of meanwhile does, or asks anything more;
     * or if Files isn't told of what changed in a folder that answers the second time.
     */
    @Test
    fun aPollTakesAFamilyFolderForGoneOnlyByTheServersWord() {
        val answers = listOf("refused", "in between", "own drive refused", "no words", "other words", "busy", "no answer", "let go at first", "let go", "let go at last",
            "session lost", "a moment", "a moment, changed", "signed out", "gone")
        for (answer in answers) {
            val vault = Vault(app, DriveApi(Shared.session(app)!!))
            val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { 0L }
            val top = FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId)
            families.children(top)
            assertEquals(emptyList<FamilyDoc.Node>(), families.refreshShown(60_000L))
            if (answer == "own drive refused") vault.dropDrive()
            val inner = server.extraRoutes!!
            fun said(status: Int, code: String?, message: String) = status to org.json.JSONObject().put("message", message).apply { code?.let { put("code", it) } }
            val gone = said(404, "not-found", "This item no longer exists.")
            val asked = java.util.Collections.synchronizedList(ArrayList<String>())
            server.extraRoutes = { method, segments, query, body ->
                val ours = segments == listOf("drive", "nodes", family.rootId, "children")
                if (ours || segments.last() == "changes") asked.add(segments.last())
                val time = asked.count { it == "children" }
                if (answer == "let go at first" && ours || segments.last() == "changes" && (answer == "let go" || (answer == "let go at last" && time == 2)))
                    vault.familyEpochs.compute(family.workspaceId.lowercase()) { _, old -> ((old?.first ?: 0L) + 1) to "Let go." }
                when {
                    segments == listOf("drive", "workspace") && answer == "own drive refused" -> gone
                    segments.last() == "changes" -> {
                        if (answer == "signed out") vault.close()
                        if (answer == "refused" || (answer == "in between" && time == 2)) gone
                        else if (answer == "session lost") said(401, null, "Sign in.")
                        else inner(method, segments, query, body)
                    }
                    !ours -> inner(method, segments, query, body)
                    answer == "a moment" && time == 2 -> inner(method, segments, query, body)
                    answer == "a moment, changed" && time == 2 -> { server.trash(family.fileId); inner(method, segments, query, body) }
                    answer == "no words" -> 404 to org.json.JSONObject()
                    answer == "other words" -> said(404, null, "Not found.")
                    answer == "busy" -> said(503, null, "Try again.")
                    answer == "no answer" -> throw java.io.IOException("dropped")
                    else -> gone
                }
            }
            val told = try { runCatching { families.refreshShown(60_000L) } } finally { server.extraRoutes = inner }
            if (answer == "a moment, changed") server.putBack(family.fileId)
            if (answer == "session lost") assertTrue(answer, told.exceptionOrNull() is com.hushos.app.data.drive.NotAuthenticated)
            else assertEquals(answer, if (answer == "gone" || answer == "a moment, changed") listOf(top) else emptyList(), told.getOrThrow())
            if (answer != "signed out") assertEquals(answer, answer != "gone", vault.item(family.workspaceId, family.rootId) != null)
            if (answer == "let go at first") assertEquals(answer, listOf("children"), asked.toList())
            if (answer == "let go" || answer == "signed out") assertEquals(answer, listOf("children", "changes"), asked.toList())
        }
    }

    /*
     * An editor holds a family file open when the family's check gets no answer (the root goes read only): what it wrote is
     * queued, not deleted, its job waits while the family can't be checked, and it lands once the family is accepted
     * again. Fails if a transient refusal drops the only edited copy.
     */
    @Test
    fun anEditOpenWhenTheFamilyGetsNoAnswerLandsOnceAcceptedAgain() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        families.load()
        val top = FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId)
        val doc = FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId)
        families.children(top)
        val edit = families.editFor(doc, "w").apply { writeText("saved while offline") }
        server.beforeAnswer = { _, path -> if (path.startsWith("groups/") && path.endsWith("/rosters")) throw java.io.IOException("dropped") }
        now += 6 * 60_000L
        families.load()
        assertTrue(families.roots.single().unanswered)
        val job = writeBack(families, doc, edit)
        assertEquals("saved while offline", WriteBacks.contentOf(app, job).readText())
        assertEquals(ListenableWorker.Result.retry(), runJob(job))
        server.beforeAnswer = null
        assertEquals(ListenableWorker.Result.success(), runJob(job))
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        other.vault.listChildren(family.rootId, family.workspaceId)
        other.vault.download(family.fileId, out, workspaceId = family.workspaceId)
        assertEquals("saved while offline", out.readText())
    }

    /*
     * A write-back the queue landed (in its job's own vault), then the editor opens the file again: it reads the new bytes,
     * and an append builds on them, never on the version this vault opened before. Fails if a reopen answers from the
     * provider's stale row (old bytes read, and an append that drops the save).
     */
    @Test
    fun aReopenAfterAQueuedWriteBackReadsAndBuildsOnTheNewVersion() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val first = families.editFor(doc, "w").apply { writeText("saved") }
        assertEquals(ListenableWorker.Result.success(), runJob(writeBack(families, doc, first)))
        assertEquals("saved", ParcelFileDescriptor.AutoCloseInputStream(provider.openDocument(file, "r", null)).use { it.readBytes().decodeToString() })
        val append = families.editFor(doc, "wa")
        assertEquals("saved", append.readText())
        writeAs("wa", append, " and more")
        assertEquals(ListenableWorker.Result.success(), runJob(writeBack(families, doc, append)))
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        other.vault.listChildren(family.rootId, family.workspaceId)
        other.vault.download(family.fileId, out, workspaceId = family.workspaceId)
        assertEquals("saved and more", out.readText())
    }

    /*
     * A document Files remembered, opened directly (no roots or listing asked first) after the roots went old: the family
     * is checked again before the answer, so a root kept read only after no answer is writable again once the family
     * answers. Fails if a direct request answers from roots past their expiry.
     */
    @Test
    fun aDirectRequestChecksRootsThatWentOld() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        families.load()
        val top = FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId)
        server.beforeAnswer = { _, path -> if (path.startsWith("groups/") && path.endsWith("/rosters")) throw java.io.IOException("dropped") }
        now += 6 * 60_000L
        families.load()
        assertThrows(FileNotFoundException::class.java) { families.create(top, Document.MIME_TYPE_DIR, "Trips") }
        server.beforeAnswer = null
        now += 60_000L
        // No load asked for: the direct request itself checks the family again.
        val made = FamilyDoc.of(families.create(top, Document.MIME_TYPE_DIR, "Trips")) as FamilyDoc.Node
        assertEquals("Trips", server.record(made.nodeId).name)
    }

    /*
     * Another device moves a file out of a folder granted to an app as a tree: the provider never grants it through the old
     * tree from where it used to be, whether asked at once or after a poll listed the folder again. It is still inside the
     * family's own top. Fails if tree access is judged from a cached row, or a relisting keeps rows the folder no longer has.
     */
    @Test
    fun aFileMovedOutOfATreeElsewhereIsOutsideItAtOnce() {
        val provider = provider()
        val trips = provider.createDocument(folder, Document.MIME_TYPE_DIR, "Trips")
        val notes = provider.createDocument(trips, "text/plain", "Notes.txt")
        rows(provider.queryChildDocuments(trips, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        assertTrue(provider.isChildDocument(trips, notes))
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        other.vault.listChildren(family.rootId, family.workspaceId)
        other.vault.listChildren((FamilyDoc.of(trips) as FamilyDoc.Node).nodeId, family.workspaceId)
        other.vault.move((FamilyDoc.of(notes) as FamilyDoc.Node).nodeId, family.rootId)
        assertFalse(provider.isChildDocument(trips, notes))
        assertTrue(provider.pollOnce())
        val tree = DocumentsContract.buildTreeDocumentUri(authority, trips)
        assertThrows(SecurityException::class.java) { provider.openFile(DocumentsContract.buildDocumentUriUsingTree(tree, notes), "r") }
        assertFalse(provider.isChildDocument(trips, notes))
        assertTrue(provider.isChildDocument(folder, notes))
    }

    /*
     * Route 2 leaves the family out while the server still serves it (a list caught between two states): its root stays,
     * read only, and an edit open in it reaches the queue; only the server's not-member takes the root. Fails if a family
     * merely unlisted loses its root, and with it the edit.
     */
    @Test
    fun aFamilyRouteTwoLeavesOutKeepsItsRootUntilTheRemovalIsConfirmed() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        families.load()
        val doc = FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId)
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        val edit = families.editFor(doc, "w").apply { writeText("kept while unlisted") }
        family.listed = false
        now += 6 * 60_000L
        families.load()
        assertFalse(families.roots.single().folders.single().writable)
        val job = writeBack(families, doc, edit)
        assertEquals("kept while unlisted", WriteBacks.contentOf(app, job).readText())
        family.notMember = true
        now += 60_000L
        assertEquals(emptyList<FamilyRoot>(), families.load())
    }

    /*
     * A root that stops taking new items (kept read only on no answer) is told to Files, as is one that takes them again:
     * DocumentsUI keeps each root's flags until told. Fails if only a change of title tells it.
     */
    @Test
    fun aRootsCreateCapabilityChangingTellsFiles() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        families.load()
        var told = rootsTold()
        server.beforeAnswer = { _, path -> if (path.startsWith("groups/") && path.endsWith("/rosters")) throw java.io.IOException("dropped") }
        now += 6 * 60_000L
        assertFalse(families.load().single().folders.single().writable)
        assertEquals(told + 1, rootsTold())
        told = rootsTold()
        server.beforeAnswer = null
        now += 60_000L
        assertTrue(families.load().single().folders.single().writable)
        assertEquals(told + 1, rootsTold())
    }

    /*
     * An editor saves twice before the job runs, the job's first run getting no answer: the slot holds only the second,
     * the next run sends it and lands it, and the first is never sent. Fails if a save is sent other than from the slot,
     * or an older save is sent at all once a newer one is kept.
     */
    @Test
    fun twoSavesOfAFamilyFileLeaveOnlyTheNewestToSend() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("first save") })
        val slot = writeBack(families, doc, families.editFor(doc, "w").apply { writeText("second save") })
        server.beforeAnswer = { method, path -> if (method == "POST" && path == "drive/uploads") throw java.io.IOException("dropped") }
        assertEquals(ListenableWorker.Result.retry(), runJob(slot))
        server.beforeAnswer = null
        val sent = begins()
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("the first save was sent too", sent + 1, begins())
        assertNull(WriteBacks.pending(app, slot))
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        assertEquals("second save", families.readCopy(doc).readText())
    }

    /*
     * The first save is cancelled from the transfers panel (its slot dropped); the next save gets its own job and fails
     * for good; a later save still lands; the failed row's Retry then sends what the slot holds (nothing: it landed), so
     * nothing older lands over it. Fails if a cancelled or failed save keeps a later one from landing, or a Retry sends an
     * older save.
     */
    @Test
    fun aCancelledOrFailedFamilySaveNeverStopsTheNextAndItsRetryNeverLandsOverIt() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val slot = writeBack(families, doc, families.editFor(doc, "w").apply { writeText("cancelled save") })
        TransferQueue.cancel(app, jobs(slot).single().id, WriteBacks.contentOf(app, slot).path).get()
        assertNull(WriteBacks.pending(app, slot))
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("failed save") })
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments == listOf("drive", "uploads")) 400 to org.json.JSONObject().put("code", "invalid").put("message", "Refused.") else inner(method, segments, query, body)
        }
        assertEquals(ListenableWorker.Result.failure()::class, runJob(slot)::class)
        server.extraRoutes = inner
        val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single()
        assertEquals(slot, row.slot)
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("last save") })
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        val sent = begins()
        if (TransferQueue.retry(app, row)) assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals(sent, begins())
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        assertEquals("the retried older save landed over the newer one", "last save", families.readCopy(doc).readText())
    }

    /*
     * Two closes back to back through the provider's real close callback: each save is kept in the callback itself, so
     * the slot holds the second, and one job sends only it. Fails if a save is kept anywhere but its close callback, or
     * out of the order the app closed them in.
     */
    @Test
    fun twoClosesOfAFamilyFileBackToBackLandInTheirOrder() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        for (text in listOf("first save", "second save")) {
            ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write(text.toByteArray()) }
            org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        }
        assertEquals("second save", WriteBacks.contentOf(app, slot).readText())
        val sent = begins()
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals(sent + 1, begins())
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        assertEquals("second save", families.readCopy(FamilyDoc.of(file) as FamilyDoc.Node).readText())
    }

    /*
     * An editor holds the file open while another member's device moves it into a folder of its own, and a poll's listing
     * forgets it where it was: the close keeps the save (it looks nothing up), and the job finds the file where it is now
     * (the feed) and lands it there. Closed again while nothing answers, the save is still kept. Fails if a close that
     * can't find the file in the cache drops the only edited copy, or the job looks for it only where it was.
     */
    @Test
    fun aSaveOfAFileMovedAndForgottenWhileOpenIsKept() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val pfd = provider.openDocument(file, "w", null)
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        other.vault.listChildren(family.rootId, family.workspaceId)
        val trips = other.vault.createFolder(family.rootId, "Trips")
        other.vault.move(family.fileId, trips.id)
        assertTrue(provider.pollOnce())
        assertNull("the poll kept the moved file where it was", families.vault.item(family.workspaceId, family.fileId)?.takeIf { it.node.parentId == family.rootId })
        ParcelFileDescriptor.AutoCloseOutputStream(pfd).use { it.write("saved after the move".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        other.vault.listChildren(trips.id, family.workspaceId)
        other.vault.download(family.fileId, out, workspaceId = family.workspaceId)
        assertEquals("saved after the move", out.readText())
        // Moved and forgotten again, and nothing answers: the save is kept all the same.
        val again = provider.openDocument(file, "w", null)
        families.vault.forget(family.workspaceId, family.fileId)
        families.vault.parents.remove(family.fileId)
        server.beforeAnswer = { _, path -> if (path.endsWith("/children") || path.endsWith("/changes")) throw java.io.IOException("dropped") }
        ParcelFileDescriptor.AutoCloseOutputStream(again).use { it.write("saved offline".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        server.beforeAnswer = null
        assertEquals("saved offline", WriteBacks.contentOf(app, slot).readText())
    }

    /*
     * The file sits in a folder; another member moves it to a second folder and puts the first in the trash before the
     * save's job runs: the job finds the file by its node where it is now and lands the save there. Fails if the job
     * lists, or looks for the file through, the folder it was queued from.
     */
    @Test
    fun aSaveOfAFileWhoseFolderWentToTheTrashLandsWhereTheFileIsNow() {
        val provider = provider()
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        other.vault.listChildren(family.rootId, family.workspaceId)
        val first = other.vault.createFolder(family.rootId, "First")
        other.vault.move(family.fileId, first.id)
        val inFirst = FamilyDoc.Node(family.groupId, family.workspaceId, first.id).id
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        rows(provider.queryChildDocuments(inFirst, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        assertEquals(first.id, families.vault.item(family.workspaceId, family.fileId)!!.node.parentId)
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("saved before the move") })
        val second = other.vault.createFolder(family.rootId, "Second")
        other.vault.listChildren(first.id, family.workspaceId)
        other.vault.move(family.fileId, second.id)
        server.trash(first.id)
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        val out = File(app.cacheDir, "read-${System.nanoTime()}")
        other.vault.listChildren(second.id, family.workspaceId)
        other.vault.download(family.fileId, out, workspaceId = family.workspaceId)
        assertEquals("saved before the move", out.readText())
    }

    /*
     * An editor saves, then opens the file again to append before the save's job ran: the append starts from that save,
     * not from the server's older version, and the version left holds both edits. Fails if a contents-keeping edit is
     * seeded from the server while a save of the file is pending.
     */
    @Test
    fun anAppendBeforeAQueuedFamilySaveLandsBuildsOnTheSave() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("first save") })
        val append = families.editFor(doc, "wa")
        assertEquals("first save", append.readText())
        writeAs("wa", append, " then more")
        val slot = writeBack(families, doc, append)
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        assertEquals("first save then more", families.readCopy(doc).readText())
    }

    /*
     * While a family file's save is pending (its job waiting, then failed for good and pruned from WorkManager), an app
     * opening it to read (`r`) or to read and write gets that save, never the server's older version. Fails if any open
     * reads past the pending save, or a failed one stops counting once WorkManager forgets its job.
     */
    @Test
    fun everyOpenOfAFamilyFileReadsItsPendingSave() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("pending save") })
        assertEquals("pending save", read(provider, file))
        assertEquals("pending save", families.editFor(doc, "rw").readText())
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments == listOf("drive", "uploads")) 400 to org.json.JSONObject().put("code", "invalid").put("message", "Refused.") else inner(method, segments, query, body)
        }
        assertEquals(ListenableWorker.Result.failure()::class, runJob(slot)::class)
        server.extraRoutes = inner
        WorkManager.getInstance(app).pruneWork().result.get()
        assertEquals("pending save", read(provider, file))
        assertEquals("pending save", families.editFor(doc, "rw").readText())
    }

    /*
     * The network drops as a family save's completion lands: its answer, and everything after it in that run, lost. A newer
     * save arrives; the next run settles the lost upload first (found completed), sends only the newer one, and leaves
     * no landed row behind. Fails if an uncertain completion is sent again or an older save lands after a newer one.
     */
    @Test
    fun anUncertainFamilyCompletionIsSettledNeverSentAgain() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("first save") })
        var dropping = false
        server.dropReply = { method, path -> (dropping || (method == "POST" && path.endsWith("/complete"))).also { if (it) dropping = true } }
        assertEquals(ListenableWorker.Result.retry(), runJob(slot))
        server.dropReply = null
        val sent = begins()
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("second save") })
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("the first save was sent again", sent + 1, begins())
        assertEquals("second save", serverText())
        assertNull(WriteBacks.pending(app, slot))
        assertTrue(Reservations.all(app).none { WriteBacks.ledgerOf(slot, it.job) })
    }

    /*
     * Another member's device moves the file into a folder of its own: reopening it finds it where it is now (the feed)
     * rather than calling it missing because the folder it was in no longer lists it. Fails if a reopen gives up after
     * relisting the old folder.
     */
    @Test
    fun aFileMovedElsewhereInTheFamilyStillReopens() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        other.vault.listChildren(family.rootId, family.workspaceId)
        val trips = other.vault.createFolder(family.rootId, "Trips")
        other.vault.move(family.fileId, trips.id)
        assertEquals("marker-family", families.readCopy(doc).readText())
        assertEquals("marker-family", families.editFor(doc, "rw").readText())
    }

    /*
     * The folder this phone last saw a family file in went to the trash after another member moved the file out of it:
     * an edit that keeps the contents, a read and a tree check all find the file where the feed puts it now. Fails if a
     * folder the server says is gone or in the trash is taken for no answer (the edit refused, the tree check failing).
     */
    @Test
    fun aFileWhoseFolderWentToTheTrashIsFoundWhereItIsNow() {
        val provider = provider()
        val other = family.phone()
        assertTrue(other.sync.sync(family.summary) is FamilyState.Accepted)
        other.vault.listChildren(family.rootId, family.workspaceId)
        val first = other.vault.createFolder(family.rootId, "First")
        other.vault.move(family.fileId, first.id)
        val inFirst = FamilyDoc.Node(family.groupId, family.workspaceId, first.id).id
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        rows(provider.queryChildDocuments(inFirst, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        assertEquals(first.id, families.vault.item(family.workspaceId, family.fileId)!!.node.parentId)
        val second = other.vault.createFolder(family.rootId, "Second")
        other.vault.listChildren(first.id, family.workspaceId)
        other.vault.move(family.fileId, second.id)
        server.trash(first.id)
        assertEquals("marker-family", families.editFor(doc, "rw").readText())
        assertEquals(second.id, families.vault.item(family.workspaceId, family.fileId)!!.node.parentId)
        families.vault.forget(family.workspaceId, family.fileId)
        families.vault.parents[family.fileId] = first.id
        assertTrue(provider.isChildDocument(folder, file))
        assertEquals("marker-family", read(provider, file))
    }

    /*
     * A family file's earlier save's job finished (WorkManager still lists it), and a new save landed in the slot without
     * its job (the process died first): the next sweep queues one, since a finished job owns nothing, and it lands. Fails
     * if a finished job's folder counts as owning the slot.
     */
    @Test
    fun aFamilySaveWhoseOnlyJobHadFinishedGetsOneAtTheNextSweep() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("first save") })
        val finished = jobs(slot).single()
        WorkManager.getInstance(app).cancelWorkById(finished.id).result.get()
        WriteBacks.save(app, Reservations.generation, WriteBacks.pending(app, slot)!!.target, File(app.cacheDir, "unqueued").apply { writeText("second save") })
        TransferQueue.sweep(app, WorkManager.getInstance(app).getWorkInfosByTag(TransferQueue.TAG).get())
        assertEquals(androidx.work.WorkInfo.State.ENQUEUED, jobs(slot).single { it.id != finished.id }.state)
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        assertEquals("second save", families.readCopy(doc).readText())
    }

    /*
     * A family save's completion answer is lost, and the next run can't settle it (its abort unanswered): the newer save
     * waits rather than starting while the earlier one could still land under it, then goes once it settles. Fails if a
     * save starts while an earlier save of the file has a reservation unsettled.
     */
    @Test
    fun aNewerFamilySaveWaitsWhileAnEarlierOnesReservationIsUnsettled() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("first save") })
        var dropping = false
        server.dropReply = { method, path -> (dropping || (method == "POST" && path.endsWith("/complete"))).also { if (it) dropping = true } }
        assertEquals(ListenableWorker.Result.retry(), runJob(slot))
        // Answered again for the open (a family list with no answer leaves its roots read only), not yet for the abort.
        server.dropReply = { _, path -> path.endsWith("/abort") }
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("second save") })
        val sent = begins()
        assertEquals(ListenableWorker.Result.retry(), runJob(slot))
        assertEquals("a newer save started over an unsettled one", sent, begins())
        server.dropReply = null
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("second save", serverText())
    }

    /* Every answer from a family save's completion on lost (its upload landed on the server, nothing here heard). */
    private fun dropFromTheCompletion() {
        var dropping = false
        server.dropReply = { method, path -> (dropping || (method == "POST" && path.endsWith("/complete"))).also { if (it) dropping = true } }
    }

    /*
     * The account was removed from the family while an earlier save's reservation is still unsettled (its completion
     * answer lost), and the abort is answered as the server answers once the account can't reach the folder (403: settled
     * only after its expiry). The save's job asks about the family before waiting on that reservation: it ends the
     * family's uploads now, its plaintext and Retry with them, rather than retrying for a day. Fails if a removed family's
     * pending save waits out an unsettled reservation.
     */
    @Test
    fun aRemovedFamilysSaveEndsEvenWhileAnEarlierReservationIsUnsettled() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("first save") })
        dropFromTheCompletion()
        assertEquals(ListenableWorker.Result.retry(), runJob(slot))
        server.dropReply = null
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("second save") })
        family.notMember = true
        family.listed = false
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.size == 4 && segments[1] == "uploads" && segments[3] == "abort") 403 to org.json.JSONObject().put("code", "forbidden").put("message", "Not a member.")
            else inner(method, segments, query, body)
        }
        assertEquals(ListenableWorker.Result.failure()::class, runJob(slot)::class)
        server.extraRoutes = inner
        assertFalse("a removed family's save outlived it", WriteBacks.dir(app, slot).exists())
        assertTrue(com.hushos.app.data.transfers.FailedTransfers.of(app).all().all { it.reason == com.hushos.app.data.families.FamilyWords.NOT_IN_FAMILY && it.sourceGone() })
    }

    /*
     * A family save's completion landed with its answer lost (its reservation still on the ledger under the save's own
     * key), then the provider confirms the family's removal: the cleanup settles that key, finds the save landed, and
     * says it uploaded, with no reservation left. Fails if the cleanup settles the job's id instead of the slot's keys
     * (the reservation stays, and a landed save reads as not sent).
     */
    @Test
    fun aRemovalSettlesTheSlotsOwnReservations() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        families.load()
        val doc = FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId)
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("landed save") })
        dropFromTheCompletion()
        assertEquals(ListenableWorker.Result.retry(), runJob(slot))
        server.dropReply = null
        assertTrue(Reservations.all(app).any { WriteBacks.ledgerOf(slot, it.job) && !it.landed })
        family.notMember = true
        family.listed = false
        now += 6 * 60_000L
        assertEquals(emptyList<FamilyRoot>(), families.load())
        assertTrue("the slot's reservation was left", Reservations.all(app).none { WriteBacks.ledgerOf(slot, it.job) })
        assertTrue("a landed save reads as not sent", com.hushos.app.data.transfers.FailedTransfers.of(app).all().isEmpty())
        assertFalse(WriteBacks.dir(app, slot).exists())
    }

    /*
     * A read of a family file with a pending save: another vault lets the family go after the read checked the folder and
     * before it copies the save. The read gets nothing and no plaintext copy is made. Fails if the copy is made on the
     * strength of the check before (the cleanup has already run, and the copy would outlive the family).
     */
    @Test
    fun aPendingReadTheFamilyLetGoOfMeanwhileCopiesNothing() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("pending save") })
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        families.afterAccessChecked = {
            families.afterAccessChecked = null
            assertTrue(phone.sync.leave(family.groupId) is FamilySync.Leaving.Left)
        }
        assertThrows(FileNotFoundException::class.java) { read(provider, file) }
        val copies = FamilyCopies.folder(app.cacheDir, family.workspaceId)
        assertTrue("a pending read's plaintext was copied after the family let go", copies == null || !File(copies, "pending").walkTopDown().any { it.isFile })
    }

    /*
     * Cancelling a family file's save while the other app saves it again (the new save holding the slot's lock, not yet
     * published): the cancelled save goes, the save made after the cancel was pressed stays, gets a job of its own and
     * lands. Fails if a cancel's cleanup deletes whatever the slot holds when it runs.
     */
    @Test
    fun aFamilySaveMadeAfterACancelSurvivesIt() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("cancelled save") })
        val job = jobs(slot).single()
        val target = WriteBacks.pending(app, slot)!!.target
        val holding = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        WriteBacks.afterContent = { WriteBacks.afterContent = null; holding.countDown(); release.await(60, java.util.concurrent.TimeUnit.SECONDS) }
        val saving = Thread { WriteBacks.save(app, Reservations.generation, target, File(app.cacheDir, "after").apply { writeText("save after the cancel") }) }.apply { start() }
        assertTrue(holding.await(5, java.util.concurrent.TimeUnit.SECONDS))
        val cleanup = try { TransferQueue.cancel(app, job.id, job.tags.first { it.startsWith("file:") }.removePrefix("file:")) } finally { release.countDown() }
        saving.join(30_000)
        cleanup.get(30, java.util.concurrent.TimeUnit.SECONDS)
        assertEquals("save after the cancel", WriteBacks.contentOf(app, slot).readText())
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("save after the cancel", serverText())
    }

    /*
     * A family's cleanup settling a slot's reservation blocks on its abort while the account signs out and the next one
     * saves the same family file (the same slot): the cleanup, finishing for the account that left, deletes nothing of
     * the next account's. Fails if a slot is dropped without checking the account it began for is still the one here.
     */
    @Test
    fun aFamilyCleanupNeverDropsTheNextAccountsSave() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("first account's save") })
        val target = WriteBacks.pending(app, slot)!!.target
        // A reservation a dead run of the slot left (no upload of this process holds it).
        val leftover = UUID.randomUUID().toString()
        Reservations.reserved(app, leftover, family.workspaceId, "$slot#leftover", System.currentTimeMillis(), null)
        Reservations.idle(leftover)
        val began = Reservations.generation
        TransferQueue.dropSlot(app, slot, null, { body -> Reservations.whileAccount(began) { body() } }) { _, _ ->
            // The abort blocks across a sign-out; the next account saves the same file.
            com.hushos.app.data.account.AccountStore.of(app).wipe()
            WriteBacks.save(app, Reservations.generation, target, File(app.cacheDir, "next").apply { writeText("next account's save") })
            Reservations.Abort.PENDING
        }
        assertEquals("next account's save", WriteBacks.contentOf(app, slot).readText())
    }

    /*
     * A family file with a save waiting is listed with that save's size and date, the bytes a read returns. Fails if a
     * family listing describes the server's version while reads return the pending save.
     */
    @Test
    fun aFamilyListingShowsThePendingSavesSize() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val text = "a pending family save, longer than the marker"
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText(text) })
        val kept = File(WriteBacks.dir(app, slot), WriteBacks.pending(app, slot)!!.id + ".bin")
        provider.queryChildDocuments(folder, null, null as String?).use { cursor ->
            val id = cursor.getColumnIndexOrThrow(Document.COLUMN_DOCUMENT_ID)
            var found = false
            while (cursor.moveToNext()) if (cursor.getString(id) == file) {
                found = true
                assertEquals(text.length.toLong(), cursor.getLong(cursor.getColumnIndexOrThrow(Document.COLUMN_SIZE)))
                assertEquals(kept.lastModified(), cursor.getLong(cursor.getColumnIndexOrThrow(Document.COLUMN_LAST_MODIFIED)))
            }
            assertTrue(found)
        }
    }

    /*
     * Files refreshes a family's own listing (its folders) after the family changed on the server (here: this account was
     * removed): the refresh loads the families again, so the listing after it isn't the one loaded minutes before. Fails
     * if a family's listing answers from roots loaded before the refresh until they expire.
     */
    @Test
    fun aRefreshOfAFamilysListingLoadsItAgain() {
        val provider = provider()
        assertEquals(listOf(family.rootId), rows(provider.queryChildDocuments(top, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            .map { (FamilyDoc.of(it!!) as FamilyDoc.Node).nodeId })
        family.notMember = true
        family.listed = false
        provider.refresh(DocumentsContract.buildChildDocumentsUri(authority, top), null, null)
        assertThrows(FileNotFoundException::class.java) { provider.queryChildDocuments(top, null, null as String?).close() }
    }

    /*
     * Another app opens a family file to read and write (keeping its contents) while a save of it is pending, and another
     * vault lets the family go after the open checked the folder's access: no edit is made, so the pending save's plaintext
     * is never copied back into the family's edits after their cleanup. Fails if the edit's invalidation count is read
     * after the access check (it then reads the count after the removal and accepts it).
     */
    @Test
    fun anEditTheFamilyLetGoOfMeanwhileCopiesNothing() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("pending save") })
        // A cleanup of the family's copies (a refusal's or a removal's) lands just after the access check; the slot it
        // leaves for the family's transfers to end.
        families.afterAccessChecked = {
            families.afterAccessChecked = null
            families.vault.forgetFamilyCopies(listOf(family.workspaceId))
        }
        assertThrows(FileNotFoundException::class.java) { provider.openDocument(file, "rw", null).close() }
        val edits = FamilyCopies.edits(app.filesDir, family.workspaceId)
        assertTrue("a pending save's plaintext was copied into the edits after the family let go", edits == null || !edits.walkTopDown().any { it.isFile })
    }

    /*
     * A read of a family file (no save pending) whose copies are cleaned (a refusal's or a removal's cleanup) after the read
     * checked the folder: nothing is downloaded into the family's copies. Fails if the download's invalidation count is
     * read after the check.
     */
    @Test
    fun aReadTheFamilyLetGoOfMeanwhileKeepsNoCopy() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        // A cleanup of the family's copies (a refusal's or a removal's) lands just after the access check; the slot it
        // leaves for the family's transfers to end.
        families.afterAccessChecked = {
            families.afterAccessChecked = null
            families.vault.forgetFamilyCopies(listOf(family.workspaceId))
        }
        assertTrue(runCatching { families.readCopy(FamilyDoc.of(file) as FamilyDoc.Node) }.isFailure)
        val copies = FamilyCopies.folder(app.cacheDir, family.workspaceId)
        assertTrue("a read's plaintext was kept after the family let go", copies == null || !copies.walkTopDown().any { it.isFile })
    }

    /*
     * A family file's save kept tells Files its folder changed (its listing now shows the save's size and date). Fails if
     * a save changes what a family listing shows without telling the observers.
     */
    @Test
    fun aFamilySaveTellsFilesItsFolderChanged() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val edit = families.editFor(doc, "w").apply { writeText("pending save") }
        // The URI Files' listing of the folder watches, as the provider registered it.
        val watched = provider.queryChildDocuments(folder, null, null as String?).use { it.notificationUri }
        shadowOf(app.contentResolver).notifiedUris.clear()
        writeBack(families, doc, edit)
        assertTrue(shadowOf(app.contentResolver).notifiedUris.any { it.uri == watched })
    }

    /*
     * A family folder Files is showing, and a save of one of its files kept without telling it (as a save another vault
     * kept would be): the next poll sees the listing changed (the pending save's size and date) and tells Files at the URI
     * its listing watches. Fails if the poll compares only the server's rows.
     */
    @Test
    fun aPollTellsFilesOfAPendingSave() {
        val provider = provider()
        val watched = provider.queryChildDocuments(folder, null, null as String?).use { it.notificationUri }
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val opened = families.vault.item(doc.workspaceId, doc.nodeId)!!
        WriteBacks.save(app, Reservations.generation, WriteBacks.Target(opened.node.workspaceId, opened.id, opened.name, opened.metadata.mime,
            opened.node.parentId!!, family.groupId.lowercase(), family.workspaceId.lowercase()), File(app.cacheDir, "kept").apply { writeText("kept elsewhere") })
        shadowOf(app.contentResolver).notifiedUris.clear()
        assertTrue(provider.pollOnce())
        assertTrue("the poll didn't see the pending save", shadowOf(app.contentResolver).notifiedUris.any { it.uri == watched })
    }

    /*
     * Another app has a family file open to read and write when HushOS starts: the app's first family sync sweeps the
     * family's read copies (nothing accepted yet in this process), which revokes nothing. The editor's save is kept and
     * sent. Fails if a cache sweep counts as letting the folder go (the save is then refused and the edit deleted).
     */
    @Test
    fun anEditOpenAcrossTheAppsFirstSweepIsKeptAndSent() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        assertEquals("marker-family", read(provider, file))
        val copies = FamilyCopies.folder(app.cacheDir, family.workspaceId)!!
        assertTrue(copies.walkTopDown().any { it.isFile })
        val pfd = provider.openDocument(file, "rw", null)
        // HushOS starts: its own vault and family sync, whose first act is the allowlist sweep.
        FamilySync(Vault(app, DriveApi(Shared.session(app)!!)))
        assertFalse("the app's first sweep didn't run", copies.walkTopDown().any { it.isFile })
        ParcelFileDescriptor.AutoCloseOutputStream(pfd).use { it.write("edited across the start".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        assertTrue("the save was refused", WriteBacks.pending(app, slot) != null)
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("edited across the start" + "marker-family".drop("edited across the start".length), serverText())
    }

    /*
     * Files refreshes a family's own listing while the server is slow to answer: the refresh gives the binder back within
     * its wait, and tells Files the listing changed once the families were loaded again. Fails if the refresh loads the
     * families on the binder thread (a slow server then holds it past the binder's limit).
     */
    @Test
    fun aFamilyRootRefreshNeverHoldsTheBinder() {
        val provider = provider()
        rows(provider.queryChildDocuments(top, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val release = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.startsWith("groups")) release.await(15, java.util.concurrent.TimeUnit.SECONDS) }
        val listing = DocumentsContract.buildChildDocumentsUri(authority, top)
        shadowOf(app.contentResolver).notifiedUris.clear()
        val began = System.nanoTime()
        provider.refresh(listing, null, null)
        val tookMs = (System.nanoTime() - began) / 1_000_000
        release.countDown()
        server.beforeAnswer = null
        assertTrue("the refresh held the binder ${tookMs}ms", tookMs < 7_000)
        val until = System.currentTimeMillis() + 15_000
        while (shadowOf(app.contentResolver).notifiedUris.none { it.uri == listing } && System.currentTimeMillis() < until) Thread.sleep(50)
        assertTrue("Files wasn't told once the families loaded", shadowOf(app.contentResolver).notifiedUris.any { it.uri == listing })
    }

    /*
     * A family file read (its version cached here), saved, and the save lands from its job's own vault; then the folder
     * can't be asked. A read fails rather than serve the cached version before the landing, which an editor that reads
     * then saves would write over the landed save; once the folder answers, the landed version is read.
     */
    @Test
    fun aFamilyReadAfterALandingWithNoAnswerNeverServesTheVersionBefore() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        assertEquals("marker-family", families.readCopy(doc).readText())
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("landed save") })
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        server.beforeAnswer = { _, path -> if (path.endsWith("/children") || path.endsWith("/changes")) throw java.io.IOException("dropped") }
        assertTrue("a read served the version before the landing", runCatching { families.readCopy(doc) }.isFailure)
        server.beforeAnswer = null
        assertEquals("landed save", families.readCopy(doc).readText())
        assertNull(WriteBacks.landing(app, slot))
    }

    /*
     * Another vault of the session revokes the family's folder (a refusal or a fork the app found), and the provider's next
     * load gets no answer: the revoked root isn't kept from cache, and a pending save of its file is never copied back into
     * its read copies. Once a load accepts the family again, it is back. Fails if a load that got no answer keeps a root
     * revoked since it was accepted.
     */
    @Test
    fun aRootRevokedElsewhereStaysRevokedWhenTheNextLoadGetsNoAnswer() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        families.load()
        val doc = FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId)
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("pending save") })
        Vault(app, DriveApi(Shared.session(app)!!)).forgetFamilyCopies(listOf(family.workspaceId))
        // Asked about at once, however new the roots are.
        assertTrue(families.due())
        server.beforeAnswer = { _, path -> if (path.startsWith("groups")) throw java.io.IOException("dropped") }
        assertTrue("a root revoked since it was accepted was used", runCatching { families.pendingRead(doc) }.isFailure)
        now += 6 * 60_000L
        assertEquals("a revoked root was kept", emptyList<FamilyRoot>(), families.load())
        assertTrue(runCatching { families.pendingRead(doc) }.isFailure)
        val copies = FamilyCopies.folder(app.cacheDir, family.workspaceId)
        assertTrue("a pending save's plaintext was copied back", copies == null || !copies.walkTopDown().any { it.isFile })
        server.beforeAnswer = null
        now += 60_000L
        assertEquals(listOf(family.groupId), families.load().map { it.groupId })
        assertEquals("pending save", families.pendingRead(doc)!!.readText())
    }

    /*
     * Another app closes a family file and its save can't be kept in the slot (the disk refuses the slot's first write): its
     * edit stays, with a row whose Retry keeps it and sends it. Fails if a family save that couldn't be kept deletes the edit.
     */
    @Test
    fun aFamilySaveThatCantBeKeptKeepsItsEditAndRetriesIt() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        WriteBacks.beforeSlotId = { WriteBacks.beforeSlotId = null; throw java.io.IOException("No space left on device") }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("save the disk refused".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        assertNull(WriteBacks.pending(app, slot))
        val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single()
        assertEquals("save the disk refused", File(row.file!!).readText())
        assertTrue(TransferQueue.retry(app, row))
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("save the disk refused", serverText())
    }

    /* Everything other apps wrote to the family's files that isn't in the queue yet. */
    private fun unsentEdits() = FamilyCopies.edits(app.filesDir, family.workspaceId)!!.walkTopDown().filter { it.isFile && !it.name.endsWith(".json") }.toList()

    /* A save of the family's file its slot refuses (a full disk): its edit kept, and the row that Retries it. */
    private fun refusedByTheDisk(provider: HushOSDocumentsProvider, text: String): com.hushos.app.data.transfers.FailedTransfer {
        WriteBacks.fault = { at -> if (at == "copy") { WriteBacks.fault = null; throw java.io.IOException("No space left on device") } }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write(text.toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        return com.hushos.app.data.transfers.FailedTransfers.of(app).all().single { it.stage != null }
    }

    /*
     * Another app has a family file open, or its save waits for a Retry, while a check of the family is refused, its list leaves the
     * folder out, this phone's record of it can't be read, or its screen is cleared. None of that ends the family: the save is kept,
     * waits while the server won't let it up, and is sent once the family is accepted. Fails if anything but the end of the family ends a save.
     */
    @Test
    fun aFamilySaveIsKeptUntilTheFamilyIsAcceptedAgain() {
        for (way in listOf("refused", "folder not listed", "record unreadable", "screen cleared")) for (open in listOf(true, false)) {
            val case = "$way, ${if (open) "still open" else "waiting for a Retry"}"
            val provider = provider()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            val phone = family.phone()
            assertTrue(case, phone.sync.sync(family.summary) is FamilyState.Accepted)
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            val pfd = if (open) provider.openDocument(file, "w", null) else null
            val row = if (open) null else refusedByTheDisk(provider, case)
            val epoch = phone.vault.familyEpoch(family.workspaceId)
            when (way) {
                "refused" -> server.falseReply = { _, path -> if (path.endsWith("/rosters")) 403 to org.json.JSONObject().put("code", "not-today").put("message", "Not now.") else null }
                "folder not listed" -> family.areaListed = false
                "record unreadable" -> phone.sync.dropRecord(family.groupId)
                else -> phone.vault.forgetFamilyCopies(listOf(family.workspaceId))
            }
            if (way == "refused" || way == "folder not listed") phone.sync.sync(family.summary)
            assertTrue("$case: the folder still stood", phone.vault.familyEpoch(family.workspaceId) > epoch)
            assertEquals(case, 1, unsentEdits().size)
            if (pfd != null) {
                ParcelFileDescriptor.AutoCloseOutputStream(pfd).use { it.write(case.toByteArray()) }
                org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
            } else assertTrue(case, TransferQueue.retry(app, row!!))
            assertNotNull("$case: not in the queue", WriteBacks.pending(app, slot))
            if (way == "refused" || way == "folder not listed") {
                assertFalse(case, runJob(slot) == ListenableWorker.Result.success())
                assertNotNull("$case: gone with a job the server refused", WriteBacks.pending(app, slot))
                server.falseReply = null
                family.areaListed = true
                val waiting = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single { it.slot == slot }
                assertTrue(case, TransferQueue.retry(app, waiting))
            }
            assertEquals(case, ListenableWorker.Result.success(), runJob(slot))
            assertEquals(case, serverText())
        }
    }

    /*
     * The family ends while another app has one of its files open and an earlier save waits for a Retry: this account left it, the
     * server says it isn't in it (to a phone that knows nothing of its folders any more), or its member list forked. Both go, and
     * neither the close nor the Retry puts anything in the queue; the edits of the own drive stay. Fails if what was never sent
     * outlives the family, or an end takes more than the family's.
     */
    @Test
    fun whatWasNeverSentGoesWithTheFamily() {
        val own = WriteBacks.personalEdit(app, WriteBacks.Target(server.workspace, UUID.randomUUID().toString(), "own.txt", null, server.root), Shared.session(app)!!.userId).apply { writeText("own") }
        for (way in listOf("not a member", "left", "forked")) {
            family.notMember = false
            family.listed = true
            val provider = provider()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            val phone = family.phone()
            if (way != "not a member") assertTrue(way, phone.sync.sync(family.summary) is FamilyState.Accepted)
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            val row = refusedByTheDisk(provider, way)
            val pfd = provider.openDocument(file, "w", null)
            assertEquals(way, 2, unsentEdits().size)
            when (way) {
                "left" -> assertTrue(phone.sync.leave(family.groupId) is FamilySync.Leaving.Left)
                "forked" -> phone.sync.refuse(family.groupId, fork = true)
                else -> { family.notMember = true; assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary)) }
            }
            assertEquals(way, emptyList<File>(), unsentEdits())
            ParcelFileDescriptor.AutoCloseOutputStream(pfd).use { it.write("late".toByteArray()) }
            org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
            assertFalse(way, TransferQueue.retry(app, row))
            assertNull(way, WriteBacks.pending(app, slot))
            assertEquals(way, emptyList<File>(), unsentEdits())
            assertEquals(way, "own", own.readText())
            com.hushos.app.data.transfers.FailedTransfers.of(app).forget(row.id)
            family.leftUnmarked = emptySet()
        }
    }

    /* HushOS stopped there. */
    private class Stopped : Error()

    /* This phone's families as the app itself finds them, over the disk the provider uses: another one after a restart. */
    /* HushOS started again: nothing of this process says any more whose a folder is. */
    private fun restarted() = com.hushos.app.data.families.FamilySessions.of(Shared.session(app)!!).areas.clear()

    private fun appsPhone() = family.phone(File(app.noBackupFilesDir, FamilyRecords.FOLDER))

    /*
     * Another app closes a file of a family just as the family's end deletes what was never sent. Fails if the save is kept, or if
     * its rename, which may have to wait for another file's copy, waits for the end or the end for it.
     */
    @Test
    fun aCloseInTheMiddleOfItsFamilysEndKeepsNothing() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        val opened = families.vault.item(doc.workspaceId, doc.nodeId)!!
        val edit = families.editFor(doc, "w").apply { writeText("late") }
        val phone = appsPhone()
        var saved: Result<Boolean>? = null
        val closing = Thread { saved = runCatching { families.save(doc, edit, opened) } }
        var asked = false
        phone.sync.step = { at ->
            if (at == "drafts" && !asked) {
                asked = true
                closing.start()
                closing.join(1_000)
                assertTrue("the rename waited", unsentEdits().single().name.endsWith(".closed"))
            }
        }
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
        closing.join(10_000)
        assertTrue(asked)
        assertEquals(false, saved!!.getOrThrow())
        assertEquals(emptyList<File>(), unsentEdits())
        assertNull(WriteBacks.pending(app, slot))
    }

    /*
     * The family ended, and the disk wouldn't delete what was never sent. Fails unless a close and a Retry leave it where it is, the next
     * check finishes the end, and what is written once the family let them in again is sent.
     */
    @Test
    fun whatAnEndCouldntDeleteGoesNowhere() {
        for (letInAgain in listOf(false, true)) {
            family.notMember = false
            val provider = provider()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            val families = familiesOf(provider)
            val doc = FamilyDoc.of(file) as FamilyDoc.Node
            val opened = families.vault.item(doc.workspaceId, doc.nodeId)!!
            val row = refusedByTheDisk(provider, "waiting for a Retry")
            val edit = families.editFor(doc, "w").apply { writeText("still open") }
            family.notMember = true
            assertTrue(edit.parentFile!!.setWritable(false))
            val phone = appsPhone()
            assertTrue(phone.sync.sync(family.summary).let { it is FamilyState.Failed && it.removal })
            assertEquals(2, unsentEdits().size)
            assertFalse(families.save(doc, edit, opened))
            assertEquals(TransferQueue.Retry.NOT_KEPT, TransferQueue.retryOutcome(app, row))
            assertNull(WriteBacks.pending(app, slot))
            assertTrue(edit.parentFile!!.setWritable(true))
            family.notMember = !letInAgain
            val next = appsPhone().sync.sync(family.summary)
            assertTrue("$next", if (letInAgain) next is FamilyState.Accepted else next == FamilyState.Wiped)
            assertEquals(emptyList<File>(), unsentEdits())
            com.hushos.app.data.transfers.FailedTransfers.of(app).forget(row.id)
            if (!letInAgain) continue
            rows(provider().queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            val again = refusedByTheDisk(provider(), "after it")
            assertEquals(TransferQueue.Retry.SENT, TransferQueue.retryOutcome(app, again))
        }
    }

    /*
     * Only what was never sent still names the family here: its device record went unreadable and HushOS started again. The server's
     * list leaves the family out, and says when asked whether this account is still in it. Fails unless it is asked, and goes by the answer.
     */
    @Test
    fun aFamilyOnlyWhatWasNeverSentNamesIsAskedAbout() {
        val own = WriteBacks.personalEdit(app, WriteBacks.Target(server.workspace, UUID.randomUUID().toString(), "own.txt", null, server.root), Shared.session(app)!!.userId).apply { writeText("own") }
        val failed = com.hushos.app.data.transfers.FailedTransfers.of(app)
        for (left in listOf("edit", "save in its slot", "failed upload")) {
            family.notMember = false
            family.listed = true
            val provider = provider()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            when (left) {
                "edit" -> failed.forget(refusedByTheDisk(provider, left).id)
                "save in its slot" -> { val doc = FamilyDoc.of(file) as FamilyDoc.Node; familiesOf(provider).let { writeBack(it, doc, it.editFor(doc, "w").apply { writeText(left) }) } }
                else -> {
                    val copy = File(app.filesDir, "queue/${UUID.randomUUID()}/content").apply { parentFile!!.mkdirs(); writeText(left) }
                    failed.record(com.hushos.app.data.transfers.FailedTransfer(UUID.randomUUID().toString(), TransferQueue.UPLOAD, "Photo.jpg", "Refused.", 1L, file = copy.path,
                        folder = family.rootId, family = family.groupId, familyWorkspace = family.workspaceId))
                }
            }
            File(app.noBackupFilesDir, FamilyRecords.FOLDER).deleteRecursively()
            family.listed = false
            val phone = appsPhone()
            assertEquals(left, listOf(family.groupId), phone.sync.unsettled(emptyList()))
            assertEquals(left, emptyList<FamilySync.Revised>(), phone.sync.listReconciling().second)
            assertEquals(left, listOf(family.groupId), phone.sync.unsettled(emptyList()))
            family.notMember = true
            val found = phone.sync.listReconciling().second
            assertEquals(left, listOf(family.groupId to FamilyState.Wiped), found.map { it.groupId to it.state })
            assertEquals(left, emptyList<File>(), unsentEdits())
            // What the app does with every end it is told of (DriveViewModel).
            TransferQueue.endFamily(app, family.groupId, Shared.session(app)!!) { _, _ -> Reservations.Abort.RELEASED }
            assertEquals(left, emptyList<String>(), appsPhone().sync.unsettled(emptyList()))
            assertEquals(left, "own", own.readText())
            failed.forgetWhere { true }
        }
    }

    /*
     * HushOS is stopped while it deletes what was never sent of a family no record names any more, the edits' own targets gone first;
     * or it can't look into the folder, known as the family's here or not. Fails unless the next check finishes the end, and unless an
     * end is over only where nothing of the family's is known to be left.
     */
    @Test
    fun anEndOnlyTheEditsNameIsFinishedAfterAStop() {
        for (way in listOf("stopped", "unreadable", "unreadable, known here")) {
            family.notMember = false
            val provider = provider()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            com.hushos.app.data.transfers.FailedTransfers.of(app).forget(refusedByTheDisk(provider, way).id)
            val at = unsentEdits().single().parentFile!!
            File(app.noBackupFilesDir, FamilyRecords.FOLDER).deleteRecursively()
            family.notMember = true
            if (way != "unreadable, known here") restarted()
            val phone = appsPhone()
            if (way == "stopped") {
                phone.sync.step = { if (it == "drafts") throw Stopped() }
                assertThrows(Stopped::class.java) { phone.sync.sync(family.summary) }
                at.listFiles()!!.filter { it.name.endsWith(".json") }.forEach { assertTrue(it.delete()) }
            } else {
                assertTrue(at.setReadable(false))
                val state = phone.sync.sync(family.summary)
                assertTrue("$way: $state", if (way == "unreadable") state == FamilyState.Wiped else state is FamilyState.Failed && state.removal)
                assertTrue(at.setReadable(true))
            }
            assertEquals(way, 1, unsentEdits().size)
            assertEquals(way, FamilyState.Wiped, appsPhone().sync.sync(family.summary))
            assertEquals(way, emptyList<File>(), unsentEdits())
            assertEquals(way, emptyList<File>(), aside())
        }
    }

    private fun aside() = File(app.filesDir, FamilyCopies.UNKNOWN).listFiles().orEmpty().toList()

    /*
     * The family ends with its record gone, and what is written beside an edit says nothing. Fails unless the edit goes where its failed
     * save's row says that it is this family's; or if it goes, or holds up the end or the family's return, where nothing says it.
     */
    @Test
    fun anEditThatSaysNothingIsNoFamilysToDelete() {
        for (row in listOf(true, false)) {
            family.notMember = false
            val provider = provider()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            val failed = com.hushos.app.data.transfers.FailedTransfers.of(app)
            refusedByTheDisk(provider, "$row").let { if (!row) failed.forget(it.id) }
            unsentEdits().single().parentFile!!.listFiles()!!.single { it.name.endsWith(".json") }.writeText("{")
            File(app.noBackupFilesDir, FamilyRecords.FOLDER).deleteRecursively()
            restarted()
            family.notMember = true
            assertEquals("$row", FamilyState.Wiped, appsPhone().sync.sync(family.summary))
            assertEquals("$row", if (row) 0 else 1, unsentEdits().size)
            family.notMember = false
            assertTrue("$row", appsPhone().sync.sync(family.summary) is FamilyState.Accepted)
            assertEquals("$row", if (row) 0 else 1, unsentEdits().size)
            failed.forgetWhere { true }
        }
    }

    /*
     * HushOS starts with an edit nothing says whose it is, a closed one: what is written beside it is gone or says nothing. Fails unless
     * it is put aside, and kept there for thirty days from then; or if one is touched that was written to within a day, that a family
     * here names the folder of or may, or whose target just can't be read.
     */
    @Test
    fun anEditNobodyNamesIsPutAsideAsHushOSStarts() {
        val another = UUID.randomUUID().toString()
        val user = Shared.session(app)!!.userId
        val records = File(app.noBackupFilesDir, FamilyRecords.FOLDER)
        for (says in listOf("its target gone", "nothing in its target", "written today", "a target that can't be read", "a family's note", "a note that can't be read")) {
            val provider = provider()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            com.hushos.app.data.transfers.FailedTransfers.of(app).forget(refusedByTheDisk(provider, says).id)
            val edit = unsentEdits().single()
            val target = WriteBacks.sidecarOf(edit)
            when (says) { "its target gone" -> assertTrue(target.delete()); "a target that can't be read" -> assertTrue(target.setReadable(false)); else -> target.writeText("{") }
            records.deleteRecursively()
            restarted()
            if (says.contains("note")) appsPhone().records.noteAreas(user, another, listOf(if (says == "a family's note") family.workspaceId else another))
            val note = records.listFiles().orEmpty().singleOrNull()
            if (says == "a note that can't be read") assertTrue(note!!.setReadable(false))
            if (says != "written today") assertTrue(edit.setLastModified(System.currentTimeMillis() - 2 * 86_400_000L))
            TransferQueue.reconcileEdits(app, startup = true)
            val moved = says in listOf("its target gone", "nothing in its target")
            assertEquals(says, if (moved) emptyList() else listOf(edit), unsentEdits())
            assertEquals(says, if (moved) listOf(says) else emptyList(), aside().flatMap { it.walkTopDown() }.filter { it.isFile }.map { it.readText() })
            TransferQueue.reconcileEdits(app, startup = true)
            assertEquals(says, if (moved) 1 else 0, aside().size)
            aside().forEach { assertTrue(it.renameTo(File(it.parentFile, "${System.currentTimeMillis() - 31 * 86_400_000L}"))) }
            TransferQueue.reconcileEdits(app, startup = true)
            assertEquals(says, emptyList<File>(), aside())
            FamilyCopies.edits(app.filesDir, family.workspaceId)!!.deleteRecursively()
            records.deleteRecursively()
        }
    }

    /*
     * The family's folder was let go of once and accepted again before a save of its file couldn't be kept: that save's
     * Retry keeps it and sends it (the folder hasn't been let go of since the row was made). Fails if a Retry measures a
     * revocation from before its row was made.
     */
    @Test
    fun aRetryOfAFamilySaveMadeAfterAnEarlierRevocationKeepsIt() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        Vault(app, DriveApi(Shared.session(app)!!)).forgetFamilyCopies(listOf(family.workspaceId))
        families.reload()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        WriteBacks.beforeSlotId = { WriteBacks.beforeSlotId = null; throw java.io.IOException("No space left on device") }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("save after a revocation".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single()
        assertTrue(TransferQueue.retry(app, row))
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("save after a revocation", serverText())
    }

    /*
     * A family file's save couldn't be kept in its slot (its edit kept for a Retry); the other app then opens the file to
     * read and to append: both start from that edit, not the server's older version. Fails if an open that keeps the
     * contents skips an edit whose save couldn't be kept.
     */
    @Test
    fun aFamilyOpenAfterASaveCouldntBeKeptStartsFromIt() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        WriteBacks.fault = { at -> if (at == "json") { WriteBacks.fault = null; throw java.io.IOException("No space left on device") } }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("kept for a retry".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        assertEquals(1, com.hushos.app.data.transfers.FailedTransfers.of(app).all().size)
        assertEquals("kept for a retry", read(provider, file))
        assertEquals("kept for a retry", families.editFor(doc, "wa").readText())
    }

    /*
     * A family save can't be kept and its row can't be written either (the same full disk): the closed edit stays (under
     * filesDir, where the family's end alone deletes it), and the next start gives it its row, whose Retry sends it.
     * Fails if a family save whose row couldn't be written loses its edit.
     */
    @Test
    fun aFamilySaveWhoseRowCantBeWrittenIsRecoveredAtTheNextStart() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        WriteBacks.fault = { at -> if (at == "copy") throw java.io.IOException("No space left on device") }
        com.hushos.app.data.transfers.FailedTransfers.beforeWrite = { throw java.io.IOException("No space left on device") }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("family save on a full disk".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        WriteBacks.fault = null
        com.hushos.app.data.transfers.FailedTransfers.beforeWrite = null
        assertTrue(com.hushos.app.data.transfers.FailedTransfers.of(app).all().isEmpty())
        val closed = FamilyCopies.edits(app.filesDir, family.workspaceId)!!.walkTopDown().single { it.isFile && it.name.endsWith(".closed") }
        assertEquals("family save on a full disk", closed.readText())
        TransferQueue.reconcileEdits(app, startup = true)
        val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single()
        assertTrue(TransferQueue.retry(app, row))
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("family save on a full disk", serverText())
    }

    /*
     * A family save that couldn't be kept waits more than a day for its Retry, and the process starts again (the cache
     * swept of copies over a day old): its edit is still there and the Retry sends it; an edit opened and never closed, as
     * old, can't be told from a save whose close failed at every step, so it gets a row of its own to dismiss and is never
     * read in place of the retained save. Fails if a retained family edit is swept with the cache, or an edit never closed
     * is deleted unasked.
     */
    @Test
    fun aRetainedFamilyEditOutlivesADayAndARestart() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        WriteBacks.fault = { at -> if (at == "copy") { WriteBacks.fault = null; throw java.io.IOException("No space left on device") } }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("kept over a day".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single()
        val abandoned = families.editFor(doc, "w").apply { writeText("never closed") }
        val twoDaysAgo = System.currentTimeMillis() - 2 * 86_400_000L
        File(app.filesDir, WriteBacks.EDITS).walkTopDown().forEach { it.setLastModified(twoDaysAgo) }
        com.hushos.app.data.drive.DecryptedCopies.sweep(app.cacheDir)
        TransferQueue.reconcileEdits(app, startup = true)
        val left = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single { it.file == abandoned.path }
        assertEquals("kept over a day", File(row.file!!).readText())
        assertEquals("kept over a day", read(provider, file))
        assertTrue(TransferQueue.retry(app, row))
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("kept over a day", serverText())
        TransferQueue.dismiss(app, left)
        assertFalse("a dismissed open was kept", abandoned.exists())
    }

    /*
     * The app is locked while a retained family save is copied for its Retry: the save is kept and sent. Removed from the family
     * after the unlock, it is let go of as ever. Fails if a lock is taken for the family's folder being let go of, or the other way.
     */
    @Test
    fun aLockDuringARetryLosesNoFamilySave() {
        for (removed in listOf(false, true)) {
            val provider = provider()
            rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
            familiesOf(provider)
            WriteBacks.fault = { at -> if (at == "copy") { WriteBacks.fault = null; throw java.io.IOException("No space left on device") } }
            ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("kept over a lock".toByteArray()) }
            org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
            val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single()
            WriteBacks.fault = { at ->
                if (at == "copy") {
                    WriteBacks.fault = null
                    com.hushos.app.data.families.FamilySessions.lock()
                    if (removed) {
                        family.notMember = true
                        family.listed = false
                        val after = Vault(app, DriveApi(Shared.session(app)!!))
                        ProviderFamilies(after, FamilySync(after, sweeps = false, tellsFiles = false)) { 0L }.load()
                    }
                }
            }
            assertEquals(if (removed) TransferQueue.Retry.GONE else TransferQueue.Retry.SENT, TransferQueue.retryOutcome(app, row))
            assertEquals(!removed, WriteBacks.pending(app, slot) != null)
            if (removed) { assertFalse(File(row.file!!).exists()); continue }
            assertEquals(ListenableWorker.Result.success(), runJob(slot))
            assertEquals("kept over a lock", serverText())
        }
    }

    /*
     * On a full disk, a family save can't be kept and its row can't be written: only its closed edit holds it. The next
     * read of the file and the next open that keeps its contents start from that edit. Fails if a reopen looks only at
     * rows and the slot.
     */
    @Test
    fun aFamilyReopenStartsFromAClosedEditNoRowNames() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        WriteBacks.fault = { at -> if (at == "copy") throw java.io.IOException("No space left on device") }
        com.hushos.app.data.transfers.FailedTransfers.beforeWrite = { throw java.io.IOException("No space left on device") }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("only in its closed edit".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        WriteBacks.fault = null
        com.hushos.app.data.transfers.FailedTransfers.beforeWrite = null
        assertTrue(com.hushos.app.data.transfers.FailedTransfers.of(app).all().isEmpty())
        assertEquals("only in its closed edit", read(provider, file))
        assertEquals("only in its closed edit", families.editFor(doc, "rw").readText())
    }

    /*
     * #266 P1 (account): a family save is kept, and before its job is queued (WorkManager's lookup blocking, say) the account
     * signs out and another signs in: nothing of the save is published, no job and no file name the new account would see.
     * Fails if the enqueue tags a job with the account signed in now, or writes the old file's name, instead of checking
     * the account the save was kept under.
     */
    @Test
    fun aFamilySaveQueuedAfterItsAccountLeftPublishesNothing() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        TransferQueue.beforeSlotEnqueued = {
            TransferQueue.beforeSlotEnqueued = null
            Shared.clearSession(app)
            com.hushos.app.data.account.AccountStore(app.filesDir, app.cacheDir, app.noBackupFilesDir).wipe()
            Shared.writeSession(app, Shared.Session(server.origin, "another-token", UUID.randomUUID().toString(), "sam@example.org"))
        }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("saved before the sign-out".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        assertEquals("a job was queued for the account signed in now", emptyList<androidx.work.WorkInfo>(), jobs(slot))
        assertEquals("the old account's file name was published", emptyMap<String, String>(), com.hushos.app.data.transfers.JobNames.of(app).all())
    }

    /*
     * #266 P2: a read of a family file chooses what to start from (a closed edit a failed save left, or the slot's newer
     * pending save) while that pending save lands: the landing waits for the choice, and the read gets the newest save.
     * Fails if the choice is made outside the slot's lock, where the landing deletes the chosen edit (and the slot) before
     * it is copied and the read fails.
     */
    @Test
    fun aFamilyReadChoosingKeptContentsDuringALandingReadsTheNewest() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        WriteBacks.fault = { at -> if (at == "copy") throw java.io.IOException("No space left on device") }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("never kept".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        WriteBacks.fault = null
        assertEquals(1, com.hushos.app.data.transfers.FailedTransfers.of(app).all().count { it.slot == slot && it.stage != null })
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("newest".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        val pending = WriteBacks.pending(app, slot)!!
        var landing: Thread? = null
        WriteBacks.afterNewestChosen = {
            WriteBacks.afterNewestChosen = null
            landing = Thread { WriteBacks.landed(app, slot, pending.id, null, null, pending.generation) }.apply { start(); join(500) }
        }
        assertEquals("newest", read(provider, file))
        assertNotNull("the read never chose", landing)
        landing!!.join(10_000)
    }

    /*
     * #266 P2: a file moved by Files into another folder of the same family folder: the provider answers with the moved
     * document's id, as DocumentsContract.moveDocument needs to report the move done, and the server holds it there.
     * Fails if the family move answers null (Files then says the move failed, though the file moved).
     */
    @Test
    fun aFamilyMoveAnswersWithTheMovedDocument() {
        val provider = provider()
        val made = provider.createDocument(folder, Document.MIME_TYPE_DIR, "Trips")
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        assertEquals(file, provider.moveDocument(file, folder, made))
        assertEquals((FamilyDoc.of(made) as FamilyDoc.Node).nodeId, server.node(family.fileId).parentId)
    }

    /*
     * #266 P1: on a full disk a family save closes with every step failing: the close's rename, the save into the slot and
     * its row. The edit is left under its own name, like an open abandoned partway. A start more than a day later gives it
     * a row instead of deleting it, and the row's Retry sends it. Fails if a start deletes an edit never closed that its
     * target is kept beside.
     */
    @Test
    fun aFamilySaveWhoseCloseFailedAtEveryStepIsKeptPastADayAndARestart() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        WriteBacks.fault = { at -> if (at == "close" || at == "copy") throw java.io.IOException("No space left on device") }
        com.hushos.app.data.transfers.FailedTransfers.beforeWrite = { throw java.io.IOException("No space left on device") }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("family save on a full disk".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        WriteBacks.fault = null
        com.hushos.app.data.transfers.FailedTransfers.beforeWrite = null
        assertTrue(com.hushos.app.data.transfers.FailedTransfers.of(app).all().isEmpty())
        val edit = File(app.filesDir, WriteBacks.EDITS).walkTopDown().single { it.isFile && !it.name.contains('.') }
        assertEquals("family save on a full disk", edit.readText())
        val twoDaysAgo = System.currentTimeMillis() - 2 * 86_400_000L
        File(app.filesDir, WriteBacks.EDITS).walkTopDown().forEach { it.setLastModified(twoDaysAgo) }
        WriteBacks.forgetReservedHere()
        TransferQueue.reconcileEdits(app, startup = true)
        val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single { it.slot == slot }
        assertEquals(edit.path, row.file)
        assertTrue(TransferQueue.retry(app, row))
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("family save on a full disk", serverText())
    }

    /*
     * #266 P2: a family save that couldn't be kept in its slot keeps its closed edit, which is what a read returns; the
     * listing shows that edit's size and date too (and the poll's signature with them). Fails if a listing describes the
     * pending save, or the server's version, while a read returns a retained closed edit.
     */
    @Test
    fun aFamilyListingShowsTheRetainedEditsSize() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val text = "a family save kept only as its closed edit"
        WriteBacks.fault = { at -> if (at == "copy") throw java.io.IOException("No space left on device") }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write(text.toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        WriteBacks.fault = null
        val closed = File(app.filesDir, WriteBacks.EDITS).walkTopDown().single { it.isFile && it.name.endsWith(".closed") }
        assertEquals(text, read(provider, file))
        provider.queryChildDocuments(folder, null, null as String?).use { cursor ->
            val id = cursor.getColumnIndexOrThrow(Document.COLUMN_DOCUMENT_ID)
            var found = false
            while (cursor.moveToNext()) if (cursor.getString(id) == file) {
                found = true
                assertEquals(text.length.toLong(), cursor.getLong(cursor.getColumnIndexOrThrow(Document.COLUMN_SIZE)))
                assertEquals(closed.lastModified(), cursor.getLong(cursor.getColumnIndexOrThrow(Document.COLUMN_LAST_MODIFIED)))
            }
            assertTrue(found)
        }
    }

    /*
     * #266 P2: a cancel's cleanup died after its bound, leaving a family save's cancelled generation on disk, and then the
     * slot's numbers file can't be read. Nothing is pending or sent while the bounds can't be rebuilt, and once a start
     * rebuilds them the old save is never published or sent. Fails if an unreadable numbers file reads as no bounds.
     */
    @Test
    fun aFamilySlotWhoseNumbersCantBeReadNeverRepublishesAnOldSave() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("cancelled family save".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        WriteBacks.fault = { at -> if (at == "cancel") throw IllegalStateException("died after the bound") }
        assertThrows(IllegalStateException::class.java) { WriteBacks.cancelThrough(app, slot, WriteBacks.publishedSave(app, slot), Reservations.generation) }
        WriteBacks.fault = null
        File(app.filesDir, "${WriteBacks.NUMBERS}/$slot").writeText("not the numbers")
        WriteBacks.fault = { at -> if (at == "numbers") throw java.io.IOException("No space left on device") }
        assertNull("an unreadable slot republished its cancelled save", WriteBacks.pending(app, slot))
        val sent = begins()
        assertEquals(ListenableWorker.Result.retry(), runJob(slot))
        WriteBacks.fault = null
        TransferQueue.reconcileEdits(app, startup = true)
        assertNull(WriteBacks.pending(app, slot))
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals(sent, begins())
        assertEquals("marker-family", serverText())
    }

    /*
     * #266 P2: a family save's copy into the queue is made outside the copies lock, so the family's end (and a sign-out's close,
     * which waits for that lock on the main thread) never waits for a whole file's copy; and an end landing during the copy keeps
     * nothing: the copy is never published and goes. Fails if the copy holds the copies lock, or if a save whose family ended
     * during its copy is published.
     */
    @Test
    fun aFamilySavesCopyHoldsNoCopiesLockAndKeepsNothingEndedMeanwhile() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        var ending: Thread? = null
        WriteBacks.fault = { at ->
            if (at == "fsync" && ending == null) ending = Thread { phone.sync.refuse(family.groupId, fork = true) }.apply { start(); join(5_000) }
        }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("ended during its copy".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        WriteBacks.fault = null
        ending!!.join(10_000)
        assertNull("a save whose family ended during its copy was published", WriteBacks.pending(app, slot))
        assertEquals("an ended family's copy was left", emptyList<String>(), WriteBacks.dir(app, slot).listFiles().orEmpty().map { it.name }.filter { it.contains(".bin") })
        assertTrue(com.hushos.app.data.transfers.FailedTransfers.of(app).all().isEmpty())
    }

    /*
     * #266 P2: the family list (route 2) gets no answer: the roots Files had stay, read only, until a load is answered
     * again (no create flag, every write refused), as a family whose own sync gets no answer is. Fails if a failed list
     * keeps cached roots writable.
     */
    @Test
    fun aFailedFamilyListKeepsTheRootsReadOnlyUntilAnswered() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        val top = FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId)
        assertTrue(families.load().single().folders.single().writable)
        server.beforeAnswer = { method, path -> if (method == "GET" && path == "groups") throw java.io.IOException("dropped") }
        now += 6 * 60_000L
        val kept = families.load().single()
        assertFalse(kept.folders.single().writable)
        assertTrue(kept.unanswered)
        assertEquals(0, families.document(top).flags and Document.FLAG_DIR_SUPPORTS_CREATE)
        val sent = server.requests.size
        assertThrows(FileNotFoundException::class.java) { families.create(top, Document.MIME_TYPE_DIR, "Trips") }
        assertEquals(emptyList<String>(), driveWritesSince(sent))
        server.beforeAnswer = null
        now += 60_000L
        assertTrue(families.load().single().folders.single().writable)
    }

    /*
     * #266 P2: a family save's contents are staged and then its description can't be written (a full disk): nothing of the
     * staged copy is left in the slot, and its edit stays with a row. A staged copy a dead process left goes at the next
     * start. Fails if a failed staging leaves a whole plaintext copy no look would ever take or remove.
     */
    @Test
    fun aFamilySaveWhoseStagingFailsLeavesNoStagedCopy() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        WriteBacks.fault = { at -> if (at == "json") throw java.io.IOException("No space left on device") }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("a family save the disk refused".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        WriteBacks.fault = null
        val dir = WriteBacks.dir(app, slot)
        assertEquals("a staged copy outlived its failed write", emptyList<String>(), dir.listFiles().orEmpty().map { it.name }.filter { ".bin" in it || it.endsWith(".staged") })
        val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single { it.slot == slot }
        assertEquals("a family save the disk refused", File(row.file!!).readText())
        // (The failed staging took its now empty slot folder with it: a dead process's copy is planted in one again.)
        val left = File(dir.apply { mkdirs() }, "n9-left.bin.staged").apply { writeText("plaintext a dead process left"); setLastModified(System.currentTimeMillis() - 60 * 60 * 1000L) }
        TransferQueue.reconcileEdits(app, startup = true)
        assertFalse("a staged copy a dead process left was kept", left.exists())
    }

    /*
     * #266 P1: a family save's completion landed with its answer lost, then a newer save of the file is pending (not sent),
     * and the provider confirms the family's removal. The older save's landing is no upload of the newer one: the newer
     * ends as not in the family, not as uploaded. Fails if the removal reads any landed reservation of the slot as the
     * pending save's.
     */
    @Test
    fun aRemovalNeverCountsAnOlderSavesLandingForTheNewerOne() {
        var now = 0L
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val families = ProviderFamilies(vault, FamilySync(vault, sweeps = false, tellsFiles = false)) { now }
        families.load()
        val doc = FamilyDoc.Node(family.groupId, family.workspaceId, family.fileId)
        families.children(FamilyDoc.Node(family.groupId, family.workspaceId, family.rootId))
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("landed save") })
        dropFromTheCompletion()
        assertEquals(ListenableWorker.Result.retry(), runJob(slot))
        server.dropReply = null
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("newer save, never sent") })
        family.notMember = true
        family.listed = false
        now += 6 * 60_000L
        assertEquals(emptyList<FamilyRoot>(), families.load())
        val rows = com.hushos.app.data.transfers.FailedTransfers.of(app).all()
        assertEquals("the newer save was said to have uploaded", listOf(com.hushos.app.data.families.FamilyWords.NOT_IN_FAMILY), rows.map { it.reason })
        assertFalse(WriteBacks.dir(app, slot).exists())
    }

    /*
     * #266 P2: two apps open the same family file at once, its version not cached yet: each read gets the file's bytes
     * (each download its own, one kept as the version's copy). Fails if two downloads of one version share a partial and
     * one deletes the other's result.
     */
    @Test
    fun twoReadsOfAnUncachedFamilyVersionBothGetIt() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val both = java.util.concurrent.CountDownLatch(2)
        server.beforeAnswer = { method, path -> if (method == "GET" && path.startsWith("/store/")) { both.countDown(); both.await(5, java.util.concurrent.TimeUnit.SECONDS) } }
        val results = arrayOfNulls<String>(2)
        val reads = (0..1).map { i -> Thread { results[i] = runCatching { read(provider, file) }.getOrElse { "failed: $it" } }.apply { start() } }
        reads.forEach { it.join(30_000) }
        server.beforeAnswer = null
        assertEquals(listOf("marker-family", "marker-family"), results.toList())
    }

    /*
     * #266 P2: the file's earlier save lands while a newer family save is staged (copied, its publication still to come):
     * the newer save stays and is published, nothing to Retry. Fails if clearing the landed slot deletes a newer save's
     * staged copy.
     */
    @Test
    fun aLandingDuringANewerFamilySavesStagingKeepsIt() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("first save") })
        val first = WriteBacks.pending(app, slot)!!
        WriteBacks.afterStaged = {
            WriteBacks.afterStaged = null
            WriteBacks.landed(app, slot, first.id, null, null, first.generation)
        }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("newer save".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        assertTrue("the newer save was left for a Retry", com.hushos.app.data.transfers.FailedTransfers.of(app).all().isEmpty())
        assertEquals("newer save", WriteBacks.contentOf(app, slot).readText())
    }

    /*
     * #266 P2: the old-slot sweep runs while a family save is staged into a slot that holds nothing else yet (its copy made,
     * its publication still to come): the slot stays, and the save is published with nothing to Retry. Fails if the
     * sweep's recheck takes a slot with only a staged save in it for empty.
     */
    @Test
    fun aSweepLeavesASlotAFamilySaveIsStagedInto() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        WriteBacks.afterStaged = {
            WriteBacks.afterStaged = null
            WriteBacks.dir(app, slot).setLastModified(System.currentTimeMillis() - 60 * 60 * 1000L)
            TransferQueue.sweep(app, emptySet())
        }
        ParcelFileDescriptor.AutoCloseOutputStream(provider.openDocument(file, "w", null)).use { it.write("staged during the sweep".toByteArray()) }
        org.robolectric.Shadows.shadowOf(WriteBacks.closes.looper).idle()
        assertTrue("the staged save was left for a Retry", com.hushos.app.data.transfers.FailedTransfers.of(app).all().isEmpty())
        assertEquals("staged during the sweep", WriteBacks.contentOf(app, slot).readText())
    }

    /*
     * #266 P2: a family folder Files is showing is deleted on another device. The next poll tells Files, the folder's own
     * listing and the one above it; a poll that only gets no answer tells nothing. Fails if a folder the server says is
     * gone is taken for a network failure and Files keeps its children.
     */
    @Test
    fun aPollTellsFilesOfAFamilyFolderGoneElsewhere() {
        val provider = provider()
        val made = provider.createDocument(folder, Document.MIME_TYPE_DIR, "Trips")
        val trips = (FamilyDoc.of(made) as FamilyDoc.Node).nodeId
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        rows(provider.queryChildDocuments(made, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val itself = DocumentsContract.buildChildDocumentsUri(authority, trips)
        val above = DocumentsContract.buildChildDocumentsUri(authority, family.rootId)
        fun told(uri: android.net.Uri) = shadowOf(app.contentResolver).notifiedUris.count { it.uri == uri }
        assertTrue(provider.pollOnce())
        val before = told(itself)
        server.beforeAnswer = { _, path -> if (path.endsWith("/children")) throw java.io.IOException("dropped") }
        provider.pollOnce()
        server.beforeAnswer = null
        assertEquals("a poll with no answer told Files", before, told(itself))
        val aboveBefore = told(above)
        server.drop(trips)
        assertTrue(provider.pollOnce())
        assertEquals("a folder gone elsewhere was never told", before + 1, told(itself))
        assertTrue("the folder above wasn't told", told(above) > aboveBefore)
    }

    /*
     * #266 P2 (shared): a save's generation is complete but its record couldn't be written, and its job then fails for
     * good: the row offers its Retry (the slot holds the save), and the Retry sends it. Fails if a failed save's
     * availability is judged by its record alone.
     */
    @Test
    fun aFailedSaveWithoutItsRecordStillOffersItsRetry() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("its record never written") })
        File(WriteBacks.dir(app, slot), "record.json").delete()
        WriteBacks.fault = { at -> if (at == "record") throw java.io.IOException("No space left on device") }
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.size == 2 && segments[0] == "drive" && segments[1] == "uploads") 400 to org.json.JSONObject().put("code", "invalid").put("message", "Refused.")
            else inner(method, segments, query, body)
        }
        assertEquals(ListenableWorker.Result.failure()::class, runJob(slot)::class)
        server.extraRoutes = inner
        WriteBacks.fault = null
        val row = com.hushos.app.data.transfers.FailedTransfers.of(app).all().single { it.slot == slot }
        assertFalse("a failed save its slot still holds was offered no Retry", row.sourceGone())
        assertEquals(TransferQueue.Retry.SENT, TransferQueue.retryOutcome(app, row))
        assertEquals(ListenableWorker.Result.success(), runJob(slot))
        assertEquals("its record never written", serverText())
    }

    /*
     * #266 P2: a family save's generation is complete but its record is missing (a death before its rename), so reads find
     * the save; Cancel is pressed. That save is what is cancelled: nothing is pending after, no job is queued again, and
     * nothing is sent. Fails if a cancel captures only a save the record names, then queues the unpublished one again.
     */
    @Test
    fun aCancelTakesASaveWhoseRecordIsMissing() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("cancelled, its record missing") })
        File(WriteBacks.dir(app, slot), "record.json").delete()
        assertNotNull(WriteBacks.pending(app, slot))
        val job = jobs(slot).single()
        val sent = begins()
        TransferQueue.cancel(app, job.id, WriteBacks.contentOf(app, slot).path).get()
        assertNull("a cancelled save is still pending", WriteBacks.pending(app, slot))
        assertEquals("a cancelled save was queued again", emptyList<String>(), jobs(slot).filter { !it.state.isFinished }.map { it.id.toString() })
        assertEquals(sent, begins())
        assertEquals("marker-family", serverText())
    }

    /*
     * #266 P2: the account's wipe has begun (its lock moved: a deletion, the device removed) while the vault is still open.
     * A pending read of a family file returns nothing and copies nothing; a download of a file writes nothing either.
     * Fails if a family copy, or any download, is written on the strength of the vault still being open.
     */
    @Test
    fun aWipeBeforeTheVaultClosesStopsEveryFamilyCopy() {
        val provider = provider()
        rows(provider.queryChildDocuments(folder, null, null as String?), Document.COLUMN_DOCUMENT_ID)
        val families = familiesOf(provider)
        val doc = FamilyDoc.of(file) as FamilyDoc.Node
        writeBack(families, doc, families.editFor(doc, "w").apply { writeText("pending as the account is wiped") })
        Reservations.wipe(app.filesDir)
        assertFalse(families.vault.closed)
        assertThrows(Exception::class.java) { families.pendingRead(doc) }
        val copies = FamilyCopies.folder(app.cacheDir, family.workspaceId)!!
        assertEquals("a pending read copied after the wipe began", emptyList<String>(), copies.walkTopDown().filter { it.isFile }.map { it.name }.toList())
        val dest = File(app.cacheDir, "opened/after-the-wipe")
        assertThrows(Exception::class.java) { families.vault.download(family.fileId, dest, workspaceId = family.workspaceId) }
        assertFalse("a download wrote after the wipe began", dest.exists() || File(dest.path + ".part").exists())
    }

    private fun familiesOf(provider: HushOSDocumentsProvider): ProviderFamilies =
        HushOSDocumentsProvider::class.java.getDeclaredField("families").apply { isAccessible = true }.get(provider) as ProviderFamilies
}
