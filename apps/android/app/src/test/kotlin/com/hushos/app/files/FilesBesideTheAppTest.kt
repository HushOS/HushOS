package com.hushos.app.files

import android.content.pm.ProviderInfo
import android.provider.DocumentsContract.Document
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.openFromDevice
import com.hushos.app.data.drive.sync
import com.hushos.app.data.vault.Vault
import org.junit.After
import org.junit.Assert.assertEquals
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
import java.io.FileNotFoundException
import java.lang.ref.WeakReference

/*
 * Files beside the open app: it goes by the app's drive (LiveVaults), so a phone holds a large drive once. The real provider,
 * Vault, Mirror and DriveApi against FakeDrive.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FilesBesideTheAppTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val authority get() = "${app.packageName}.documents"

    @Before
    fun signIn() {
        LiveVaults.app = null
        com.hushos.app.data.drive.Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        app.deleteDatabase("mirror.db")
        FamilyFixture.signIn(server, "files-beside-the-app-test")
    }

    @After
    fun close() {
        LiveVaults.app = null
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun provider(): HushOSDocumentsProvider {
        val info = ProviderInfo().apply {
            authority = this@FilesBesideTheAppTest.authority
            exported = true
            grantUriPermissions = true
            readPermission = android.Manifest.permission.MANAGE_DOCUMENTS
            writePermission = android.Manifest.permission.MANAGE_DOCUMENTS
        }
        return Robolectric.buildContentProvider(HushOSDocumentsProvider::class.java).create(info).get()
    }

    private fun vault() = Vault(app, DriveApi(Shared.session(app)!!)).also { it.buildCatalogue() }

    private fun HushOSDocumentsProvider.own() = HushOSDocumentsProvider::class.java.getDeclaredField("vault").apply { isAccessible = true }.get(this) as Vault?

    private fun HushOSDocumentsProvider.names(folder: String = "root") = queryChildDocuments(folder, null, null as String?).use { c ->
        generateSequence { if (c.moveToNext()) c.getString(c.getColumnIndexOrThrow(Document.COLUMN_DISPLAY_NAME)) else null }.toList()
    }

    /* Everything handed to this thread of the provider's until now is through. */
    private fun HushOSDocumentsProvider.settled(thread: String) {
        val executor = HushOSDocumentsProvider::class.java.getDeclaredField(thread).apply { isAccessible = true }.get(this) as java.util.concurrent.ExecutorService
        executor.submit {}.get(30, java.util.concurrent.TimeUnit.SECONDS)
    }

    private fun eventually(what: String, done: () -> Boolean) {
        val until = System.currentTimeMillis() + 10_000
        while (!done() && System.currentTimeMillis() < until) { System.gc(); Thread.sleep(20) }
        assertTrue(what, done())
    }

    /*
     * Files' own drive goes as the app opens, and none is made while the app has one. Closed and opened again in the same process
     * the app has another drive, and Files goes by that one, with nothing left holding the first. Fails if the phone keeps a
     * large drive twice, or Files answers from the one the app let go of.
     */
    @Test
    fun aDriveIsHeldOnceWhileTheAppIsOpen() {
        server.file(server.root, "Notes.txt", "1".toByteArray())
        val provider = provider()
        assertEquals(listOf("Notes.txt"), provider.names())
        assertNotNull("the app isn't open", provider.own())
        LiveVaults.app = vault()
        eventually("Files keeps its own beside the app's") { provider.own() == null }
        assertEquals(listOf("Notes.txt"), provider.names())
        assertNull(provider.own())
        val first = WeakReference(LiveVaults.app)
        server.file(server.root, "Later.txt", "2".toByteArray())
        LiveVaults.app = vault()
        assertEquals(setOf("Later.txt", "Notes.txt"), provider.names().toSet())
        eventually("the app's first drive is still held") { first.get() == null }
    }

    /* Another app keeps a file of the drive open to write while the app is opened again: what it wrote is saved, and the first drive goes all the same. */
    @Test
    fun aFileKeptOpenDoesntKeepTheDrive() {
        val notes = server.file(server.root, "Notes.txt", "1".toByteArray())
        val provider = provider()
        LiveVaults.app = vault()
        val first = WeakReference(LiveVaults.app)
        val open = provider.openDocument(notes, "w", null)
        LiveVaults.app = vault()
        eventually("the open file holds the drive") { first.get() == null }
        open.close()
    }

    /*
     * A folder changes elsewhere, and the app reads that as it opens, before Files looked again. Fails if Files goes on showing
     * the folder as it was: the app's vault tells nobody what it opened with, and the feed has nothing more to say.
     */
    @Test
    fun aFolderFilesShowsIsAskedForAgainOnceTheAppOpens() {
        val trips = server.folder(server.root, "Trips")
        val provider = provider()
        assertEquals(emptyList<String>(), provider.names(trips))
        provider.pollOnce()
        server.file(trips, "Notes.txt", "1".toByteArray())
        val open = vault()
        val shown = android.provider.DocumentsContract.buildChildDocumentsUri(authority, trips)
        // The shadow's own list, which other threads add to meanwhile.
        fun count(): Int { while (true) try { return shadowOf(app.contentResolver).notifiedUris.count { it.uri == shown } } catch (_: ConcurrentModificationException) {} }
        val told = count()
        LiveVaults.app = open
        eventually("Files isn't told") { count() > told }
        assertEquals(listOf("Notes.txt"), provider.names(trips))
    }

    /*
     * App lock on, with the drive open in the app, where Files would answer from the app's own. Fails if a folder is listed or a file
     * read, if Files goes on asking the server, or if it is told of the folders it listed before as the app opens its drive again.
     */
    @Test
    fun withAppLockOnTheOpenAppsDriveIsShutToFiles() {
        val trips = server.folder(server.root, "Trips")
        val notes = server.file(trips, "Notes.txt", "1".toByteArray())
        val provider = provider()
        LiveVaults.app = vault()
        assertEquals(listOf("Notes.txt"), provider.names(trips))
        val shown = android.provider.DocumentsContract.buildChildDocumentsUri(authority, trips)
        fun told() = shadowOf(app.contentResolver).notifiedUris.count { it.uri == shown }
        val lock = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val key = com.hushos.core.randomBytes(32u)
        try {
            // Turned on in the middle of a read: what was fetched for it isn't handed over.
            provider.afterResolve = { provider.afterResolve = null; assertTrue(com.hushos.app.data.account.AppLock.turnOn(app, Shared.session(app)!!, lock, key)) }
            assertThrows(FileNotFoundException::class.java) { provider.openDocument(notes, "r", null) }
            assertTrue("the app's drive is open all the same", LiveVaults.of(Shared.session(app)!!) != null)
            for (ask in listOf({ provider.names() }, { provider.names(trips) }, { provider.queryDocument(notes, null) }, { provider.queryRecentDocuments("hushos", null) },
                { provider.openDocument(notes, "r", null) }, { provider.openDocument(notes, "w", null) }, { provider.isChildDocument("root", notes) }, { provider.deleteDocument(notes) }))
                assertThrows(FileNotFoundException::class.java) { ask() }
            assertTrue("Files goes on asking", !provider.pollOnce() && !provider.refresh(shown, null, null))
            val before = told()
            val leaving = HushOSDocumentsProvider::class.java.getDeclaredField("leaving").apply { isAccessible = true }.get(provider) as java.util.concurrent.ExecutorService
            LiveVaults.app = vault()
            leaving.submit {}.get()
            assertEquals("told of a folder", before, told())
        } finally { com.hushos.app.data.account.AppLock.forget() }
    }

    /* The session ends under both: Files answers from neither. Fails if it goes on with the app's, or shows an empty drive. */
    @Test
    fun aSessionThatEndedAnswersNothingMore() {
        val notes = server.file(server.root, "Notes.txt", "1".toByteArray())
        val provider = provider()
        val open = vault()
        LiveVaults.app = open
        assertEquals(listOf("Notes.txt"), provider.names())
        open.close()
        // Its session is still the one stored: opened afresh, in a vault of Files' own.
        assertEquals(listOf("Notes.txt"), provider.names())
        assertTrue(provider.own() != null && provider.own() !== open)
        Shared.clearSession(app)
        assertThrows(android.app.AuthenticationRequiredException::class.java) { provider.names() }
        assertThrows(android.app.AuthenticationRequiredException::class.java) { provider.openDocument(notes, "r", null) }
    }

    /*
     * What Files' own look at the server brings into the app's drive, the app's screens hear of with their next sync, though the
     * feed has nothing more to say by then. Fails if a file added elsewhere stays off a screen because Files saw it first.
     */
    @Test
    fun whatFilesFetchedIsStillToldToTheApp() {
        val trips = server.folder(server.root, "Trips")
        val provider = provider()
        val open = vault()
        LiveVaults.app = open
        assertEquals(emptyList<String>(), provider.names(trips))
        assertTrue(provider.pollOnce())
        server.file(trips, "Notes.txt", "1".toByteArray())
        assertTrue(provider.pollOnce())
        assertEquals(listOf("Notes.txt"), provider.names(trips))
        assertTrue("the screens never hear of it", trips in open.sync()!!)
    }

    /*
     * Files made a file with its own drive just as the app read its tree, which doesn't have it. Fails if the other app can't write
     * into it: it would stay empty.
     */
    @Test
    fun aFileMadeAsTheAppOpensCanBeWritten() {
        val provider = provider()
        provider.names()
        val open = vault().also { it.buildCatalogue() }
        val made = provider.createDocument("root", "text/plain", "Notes.txt")
        LiveVaults.app = open
        assertTrue("not in the folder it was made in", provider.isChildDocument("root", made))
        provider.openDocument(made, "w", null).close()
        assertEquals(listOf("Notes.txt"), provider.names())
    }

    /*
     * The app opens, and the server has no answer to what changed: Files lists the folder as the phone has it. Fails if Files isn't told
     * once the app has read the drive after all: it would go on showing the folder as it was.
     */
    @Test
    fun aFolderIsAskedForAgainOnceTheDriveCouldBeRead() {
        server.file(server.root, "Notes.txt", "1".toByteArray())
        vault()
        server.file(server.root, "Later.txt", "2".toByteArray())
        val provider = provider()
        server.extraRoutes = { _, segments, _, _ -> if ("changes" in segments) 503 to org.json.JSONObject() else null }
        val open = Vault(app, DriveApi(Shared.session(app)!!))
        open.openFromDevice(open.rootId)
        assertThrows(Exception::class.java) { open.buildCatalogue() }
        LiveVaults.app = open
        // What the app's opening tells Files is told before the listing, never taken for what comes later.
        provider.settled("leaving")
        val told = java.util.concurrent.atomic.AtomicInteger()
        val listing = provider.queryChildDocuments("root", null, null as String?)
        assertEquals(1, listing.count)
        // What the listing itself asked for has had its turn, without an answer.
        provider.refresh(android.provider.DocumentsContract.buildDocumentUri(authority, "root"), null, null)
        listing.registerContentObserver(object : android.database.ContentObserver(null) {
            override fun onChange(self: Boolean) { told.incrementAndGet() }
        })
        server.extraRoutes = null
        open.buildCatalogue()
        eventually("Files isn't told") { told.get() > 0 }
        assertEquals(setOf("Later.txt", "Notes.txt"), provider.names().toSet())
        listing.close()
    }

    /*
     * Files listed the folder from the server while the app's drive couldn't be read. Then the app opens the tree on the phone, without an
     * answer. Fails if Files is told then, for that tree may lack what Files shows, or isn't told once the server says that nothing more
     * changed.
     */
    @Test
    fun aFolderIsNotAskedForAgainWhileOnlyThePhonesTreeIsThere() {
        server.file(server.root, "Notes.txt", "1".toByteArray())
        vault()
        val provider = provider()
        server.extraRoutes = { _, segments, _, _ -> if ("changes" in segments) 503 to org.json.JSONObject() else null }
        val open = Vault(app, DriveApi(Shared.session(app)!!))
        assertThrows(Exception::class.java) { open.buildCatalogue() }
        LiveVaults.app = open
        provider.settled("leaving")
        val told = java.util.concurrent.atomic.AtomicInteger()
        val listing = provider.queryChildDocuments("root", null, null as String?)
        provider.settled("background")
        listing.registerContentObserver(object : android.database.ContentObserver(null) {
            override fun onChange(self: Boolean) { told.incrementAndGet() }
        })
        server.extraRoutes = null
        // The phone's copy is at the head by another vault of the app: the sync below has no changes to report.
        vault()
        server.beforeAnswer = { _, path -> if (path.contains("changes")) throw java.io.IOException("dropped") }
        assertEquals(false, open.buildCatalogue())
        provider.settled("leaving")
        assertEquals("told of the phone's tree", 0, told.get())
        server.beforeAnswer = null
        assertEquals(emptySet<String>(), open.sync())
        eventually("Files isn't told") { told.get() > 0 }
        listing.close()
    }

    /* The same without the app: Files' own drive couldn't be read as the folder was listed. Fails if Files isn't told once it was. */
    @Test
    fun aFolderIsAskedForAgainOnceFilesCouldReadTheDrive() {
        server.file(server.root, "Notes.txt", "1".toByteArray())
        val provider = provider()
        server.extraRoutes = { _, segments, _, _ -> if ("changes" in segments) 503 to org.json.JSONObject() else null }
        val told = java.util.concurrent.atomic.AtomicInteger()
        val listing = provider.queryChildDocuments("root", null, null as String?)
        assertEquals(1, listing.count)
        // What the listing itself asked for has had its turn, without an answer.
        provider.refresh(android.provider.DocumentsContract.buildDocumentUri(authority, "root"), null, null)
        listing.registerContentObserver(object : android.database.ContentObserver(null) {
            override fun onChange(self: Boolean) { told.incrementAndGet() }
        })
        server.file(server.root, "Later.txt", "2".toByteArray())
        server.extraRoutes = null
        provider.pollOnce()
        eventually("Files isn't told") { told.get() > 0 }
        listing.close()
    }

    /*
     * The server takes long to say what changed, and files are read one after another. Fails if each read puts a question of its own
     * behind the one that waits: they would run one by one long after.
     */
    @Test
    fun readsShareOneQuestion() {
        server.file(server.root, "Notes.txt", "1".toByteArray())
        val provider = provider()
        LiveVaults.app = vault()
        val asked = java.util.concurrent.atomic.AtomicInteger()
        val answer = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.contains("changes")) { asked.incrementAndGet(); answer.await(30, java.util.concurrent.TimeUnit.SECONDS) } }
        try {
            repeat(2) {
                provider.queryRecentDocuments("hushos", null)?.close()
                org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofMinutes(1))
            }
        } finally {
            answer.countDown()
        }
        provider.settled("background")
        assertEquals(1, asked.get())
        server.beforeAnswer = null
    }

    /*
     * The app opens in the middle of a read, with a version Files' own drive hasn't heard of. Fails if the read answers with the
     * one before: an app that reads and then saves would write that over the newer one.
     */
    @Test
    fun aReadTheAppOpensInTheMiddleOfGoesByTheAppsDrive() {
        val notes = server.file(server.root, "Notes.txt", "1".toByteArray())
        val provider = provider()
        provider.names()
        provider.afterResolve = {
            provider.afterResolve = null
            server.newVersion(notes, "2".toByteArray())
            LiveVaults.app = vault().also { it.buildCatalogue() }
        }
        val read = android.os.ParcelFileDescriptor.AutoCloseInputStream(provider.openDocument(notes, "r", null)).use { it.readBytes().decodeToString() }
        assertEquals("2", read)
    }

    /*
     * A save landed that no vault here has read yet, and the app opens in the middle of a read of it. Fails if that read says the
     * landing is dealt with: the app's vault still has the version before, and offline the next read would answer with it.
     */
    @Test
    fun aLandingIsLookedAtUntilTheAppsDriveHasIt() {
        fun HushOSDocumentsProvider.read(id: String) =
            android.os.ParcelFileDescriptor.AutoCloseInputStream(openDocument(id, "r", null)).use { it.readBytes().decodeToString() }
        val notes = server.file(server.root, "Notes.txt", "1".toByteArray())
        val provider = provider()
        assertEquals("1", provider.read(notes))
        val open = vault().also { it.buildCatalogue() }
        server.newVersion(notes, "2".toByteArray())
        val writes = com.hushos.app.data.transfers.WriteBacks
        writes.noteLanding(app, writes.slotOf(open.workspaceId, notes), server.node(notes).version!!.id)
        provider.afterResolve = { provider.afterResolve = null; LiveVaults.app = open }
        assertEquals("2", provider.read(notes))
        server.beforeAnswer = { _, _ -> throw java.io.IOException("dropped") }
        assertEquals("2", provider.read(notes))
        server.beforeAnswer = null
    }

    /*
     * The server ended the session, as from another device, and the app hasn't asked it anything since. Fails if Files goes on
     * handing out the drive from the app's vault once it was told.
     */
    @Test
    fun aRefusedSessionShowsNothingMoreFromTheOpenApp() {
        val notes = server.file(server.root, "Notes.txt", "1".toByteArray())
        val provider = provider()
        LiveVaults.app = vault().also { it.buildCatalogue() }
        assertEquals(listOf("Notes.txt"), provider.names())
        server.extraRoutes = { _, _, _, _ -> 401 to org.json.JSONObject().put("message", "Sign in to open Drive.") }
        assertThrows(android.app.AuthenticationRequiredException::class.java) { provider.renameDocument(notes, "Mine.txt") }
        assertThrows(android.app.AuthenticationRequiredException::class.java) { provider.names() }
        server.extraRoutes = null
        assertEquals(listOf("Notes.txt"), provider.names())
    }

    /*
     * What is in a share is only known by the folder it was last seen in, as after a start: Files doesn't look there either.
     * Fails if a file somebody shares is read, renamed or deleted as one of the drive's own.
     */
    @Test
    fun whatIsInAShareIsNotLookedForThere() {
        val theirs = server.folder(server.graceRoot, "Theirs")
        val plan = server.file(theirs, "Plan.txt", "1".toByteArray())
        server.shareWithMe(theirs)
        server.pinGrace()
        val provider = provider()
        val open = vault()
        LiveVaults.app = open
        open.mountShares()
        open.listChildren(theirs, server.graceWorkspace)
        open.nodes.forget(server.graceWorkspace, plan)
        assertThrows(FileNotFoundException::class.java) { provider.openDocument(plan, "r", null) }
        open.nodes.forget(server.graceWorkspace, plan)
        assertThrows(FileNotFoundException::class.java) { provider.renameDocument(plan, "Mine") }
        open.nodes.forget(server.graceWorkspace, plan)
        assertThrows(FileNotFoundException::class.java) { provider.deleteDocument(plan) }
        assertEquals("Plan.txt", server.record(plan).name)
    }

    /*
     * The app's vault holds what others share too. Files shows this account's own drive alone, so there is nothing under such an
     * id: not to list, read, rename or delete. Fails if somebody else's folder opens as part of the drive.
     */
    @Test
    fun whatIsSharedWithTheAccountIsNotInFiles() {
        val theirs = server.folder(server.graceRoot, "Theirs")
        val plan = server.file(theirs, "Plan.txt", "1".toByteArray())
        server.shareWithMe(theirs)
        server.pinGrace()
        val provider = provider()
        val open = vault()
        LiveVaults.app = open
        open.mountShares()
        open.listChildren(theirs, server.graceWorkspace)
        assertNotNull("the app has it", open.item(server.graceWorkspace, plan))
        provider.names()
        for (id in listOf(theirs, plan)) {
            assertThrows(FileNotFoundException::class.java) { provider.queryDocument(id, null).close() }
            assertThrows(FileNotFoundException::class.java) { provider.queryChildDocuments(id, null, null as String?).close() }
            assertThrows(FileNotFoundException::class.java) { provider.openDocument(id, "r", null) }
            assertThrows(FileNotFoundException::class.java) { provider.renameDocument(id, "Mine") }
            assertThrows(FileNotFoundException::class.java) { provider.deleteDocument(id) }
        }
    }
}
