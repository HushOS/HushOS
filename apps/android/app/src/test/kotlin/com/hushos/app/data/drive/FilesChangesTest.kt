package com.hushos.app.data.drive

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.vault.TrashGate
import com.hushos.app.data.vault.Vault
import com.hushos.core.deviceRemember
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID

/*
 * The system Files app keeps a folder's listing until that folder's children URI is notified. Every write the phone
 * makes (from the app, a transfer job, or Files itself through the provider) and every sync that changes a folder must
 * notify it, by the document id Files holds ("root" for the top folder). And the provider's Vault must see changes
 * another Vault in the same process (the app's) already pulled into the shared mirror, or Files is told and still
 * shows the old listing. The real Vault and DriveApi against FakeDrive on loopback; notifications as Robolectric's
 * ContentResolver records them.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FilesChangesTest {
    private val server = FakeDrive()
    private lateinit var context: Context

    // Drive { A { f.txt }, B { g.txt } }
    private val a = server.folder(server.root, "A")
    private val f = server.file(a, "f.txt", ByteArray(64) { it.toByte() })
    private val b = server.folder(server.root, "B")
    private val g = server.file(b, "g.txt", ByteArray(32) { it.toByte() })

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("files-changes-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        freshMirror()
    }

    @After
    fun close() {
        freshMirror()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /* The mirror is one per process, and Robolectric keeps statics between tests: each test starts from an empty one. */
    private fun freshMirror() {
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        context.deleteDatabase("mirror.db")
    }

    private fun vault() = Vault(context, DriveApi(Shared.session(context)!!))

    private fun children(documentId: String): Uri = DocumentsContract.buildChildDocumentsUri(FilesRoots.authority(context), documentId)

    /* What `block` notified, in order. */
    private fun notified(block: () -> Unit): List<Uri> {
        val shadow = shadowOf(context.contentResolver)
        val before = shadow.notifiedUris.size
        block()
        return shadow.notifiedUris.drop(before).map { it.uri }
    }

    private fun file(name: String) = File(File(context.cacheDir, "files-changes-" + UUID.randomUUID()).also { it.mkdirs() }, name)
        .also { it.writeBytes(ByteArray(100) { i -> (i * 7).toByte() }) }

    @Test
    fun everyWriteTellsTheFoldersWhoseChildrenItChanged() {
        val vault = vault()
        vault.buildCatalogue()
        val root = server.root

        // An upload landing (the app's, a transfer job's): its folder, and the top folder by both names Files may hold.
        assertTrue(children(a) in notified { vault.upload(file("new.txt"), "new.txt", "text/plain", a, null) })
        val atTop = notified { vault.upload(file("top.txt"), "top.txt", "text/plain", root, null) }
        assertTrue("the top folder as Files names it", children(FilesRoots.ROOT_DOCUMENT) in atTop)
        assertTrue("the top folder by its node id", children(root) in atTop)

        assertTrue(children(a) in notified { vault.createFolder(a, "Inside") })
        assertTrue(children(b) in notified { vault.rename(g, "g renamed.txt") })

        // A move changes two listings: the folder it left and the one it entered.
        val moved = notified { vault.move(f, b) }
        assertTrue("the folder it left", children(a) in moved)
        assertTrue("the folder it entered", children(b) in moved)

        assertTrue(children(b) in notified { vault.trash(g) })
    }

    @Test
    fun theProviderSeesWhatTheAppAlreadyPulledAndFilesIsToldOfIt() {
        // The app's Vault and the provider's, one process, one mirror.
        val app = vault()
        val provider = vault()
        app.buildCatalogue()
        provider.buildCatalogue()

        // Added elsewhere (the web): the app's live sync pulls it first and moves the mirror's cursor past it.
        val added = server.file(a, "from the web.txt", ByteArray(10))
        assertTrue(added in app.sync()!!)

        val told = notified { assertTrue("the provider's sync still brings it", added in provider.sync()!!) }
        assertTrue("its folder is told", children(a) in told)
        assertTrue("the provider's listing has it", provider.listChildren(a).any { it.id == added })
    }

    /*
     * Files has A › Sub › Deep open when A is deleted for good elsewhere: the feed names A alone until the server's purge job
     * names the rest, so the sync tells the folders inside it too. Fails if only A and the folder it was in are told, and Files
     * goes on showing what was in Sub.
     */
    @Test
    fun aFolderDeletedForGoodTellsTheFoldersInsideIt() {
        val sub = server.folder(a, "Sub")
        val deep = server.folder(sub, "Deep")
        server.file(deep, "d.txt", ByteArray(8))
        val provider = vault()
        provider.buildCatalogue()
        server.bury(a)
        val told = notified { provider.sync() }
        assertTrue("the folder it was in", children(FilesRoots.ROOT_DOCUMENT) in told)
        assertTrue("a folder in it", children(sub) in told)
        assertTrue("a folder further in", children(deep) in told)
        assertFalse("a folder elsewhere", children(b) in told)
    }

    /*
     * The provider fell behind and the server has dropped tombstones since: its pull starts over, clearing the shared
     * mirror, and the connection drops after the first page. The app was current; its next sync must not move the
     * mirror's cursor past rows the refill never restored, or every later cold build leaves those files out for good.
     */
    @Test
    fun aRefillThatFailsPartwayIsFinishedBeforeAnyoneMovesTheMirrorPastIt() {
        val app = vault()
        val provider = vault()
        app.buildCatalogue()
        provider.buildCatalogue()
        val later = (1..4).map { server.file(b, "later-$it.txt", ByteArray(8)) }
        app.sync()
        server.tombstonesDroppedThrough = app.catalogueCursor
        server.changesPage = 2
        server.changePagesLeft = 1
        assertTrue("the provider's refill fails partway", runCatching { provider.sync() }.isFailure)
        server.changePagesLeft = null

        app.sync()

        // The next process: a vault built cold from what the mirror holds.
        val cold = vault()
        cold.buildCatalogue()
        val listed = cold.catalogueAll().map { it.id }.toSet()
        for (id in listOf(a, f, b, g) + later) assertTrue("$id is in the cold catalogue", id in listed)
        assertEquals(setOf(g) + later, cold.catalogueChildren(b)!!.map { it.id }.toSet())
    }

    /*
     * The app reset the mirror (its cursor predated dropped tombstones), so the provider's next poll rebuilds its
     * catalogue, and that rebuild fails (the server answers 500). The poll after it succeeds: the folder that changed
     * while the provider was behind must still be told, or Files keeps the old listing for good (the provider's cursor
     * is current by then, and no later poll brings that change again).
     */
    @Test
    fun aRebuildThatFailsStillTellsTheFoldersOnceALaterPollSucceeds() {
        val app = vault()
        val provider = vault()
        app.buildCatalogue()
        provider.buildCatalogue()
        val added = server.file(b, "while behind.txt", ByteArray(8))
        server.tombstonesDroppedThrough = app.catalogueCursor + 1
        app.sync()

        server.changePagesLeft = 0
        assertTrue("the provider's rebuild fails", runCatching { provider.sync() }.isFailure)
        server.changePagesLeft = null

        val told = notified { provider.sync() }
        assertTrue("the folder that changed is told", children(b) in told)
        assertTrue("and lists the file", provider.listChildren(b).any { it.id == added })
    }

    /*
     * Deleted for good on the server while the provider was behind (f from A; g, already in the Trash, from B), and the
     * tombstones dropped since: the provider's pull starts over and the refill simply omits them. The rebuilt catalogue
     * must let go of them as a tombstone would (gone from resolve, from everything live, from the Trash), and tell
     * their folders, rather than keep serving the rows it had cached.
     */
    @Test
    fun aRefillThatOmitsPurgedNodesEvictsThemAsTombstonesWould() {
        val provider = vault()
        provider.buildCatalogue()
        server.trash(g)
        provider.sync()
        assertTrue("in the Trash before", provider.catalogueTrash()!!.any { it.item.id == g })
        assertTrue("live before", provider.catalogueAll().any { it.id == f })

        server.drop(f)
        server.drop(g)
        server.tombstonesDroppedThrough = provider.catalogueCursor + 1
        val told = notified { provider.sync() }

        for (id in listOf(f, g)) {
            assertTrue("$id no longer resolves", runCatching { provider.resolve(id) }.isFailure)
            assertTrue("$id is marked gone", provider.removed(server.workspace, id))
        }
        assertFalse("f left everything live", provider.catalogueAll().any { it.id == f })
        assertFalse("g left the Trash", provider.catalogueTrash()!!.any { it.item.id == g })
        assertTrue("A is told", children(a) in told)
        assertTrue("B is told", children(b) in told)
    }

    /*
     * A trashed folder deleted for good on another device: the server purges what was inside minutes later, and the feed
     * names only the folder until then. What was inside is in no list meanwhile, the Trash included, for every vault over
     * the mirror, and a launch doesn't take it for a missed page. Fails if an item whose folder is gone counts as live:
     * the files came back to Recent and search.
     */
    @Test
    fun whatWasInsideAFolderDeletedForGoodIsInNoList() {
        val app = vault()
        val provider = vault()
        app.buildCatalogue()
        provider.buildCatalogue()
        // g goes to the Trash by itself, then its folder B does, and A with f in it.
        for (id in listOf(g, b, a)) server.trash(id)
        app.sync()
        provider.sync()
        assertEquals(listOf(server.root), app.catalogueAll().map { it.id })
        assertEquals(setOf(a, b, g), app.catalogueTrash()!!.map { it.item.id }.toSet())

        server.bury(a)
        server.bury(b)
        for (vault in listOf(app, provider)) {
            vault.sync()
            assertEquals(CatalogueState.READY, vault.catalogueState)
            assertEquals(listOf(server.root), vault.catalogueAll().map { it.id })
            assertEquals(emptyList<TrashItem>(), vault.catalogueTrash())
            assertNull("Info on what was inside closes", vault.liveItem(f, server.workspace))
        }

        // The next launch, before the server purged what was inside: the mirror is whole, so it isn't started over.
        val generation = mirror().state(server.workspace).generation
        val cold = vault()
        cold.buildCatalogue()
        assertEquals(generation, mirror().state(server.workspace).generation)
        assertEquals(listOf(server.root), cold.catalogueAll().map { it.id })
        assertEquals(emptyList<TrashItem>(), cold.catalogueTrash())

        // Then the server does, and nothing of it stays on this phone.
        server.bury(f)
        server.bury(g)
        cold.sync()
        assertEquals(listOf(server.root), mirror().rows(server.workspace).map { it.id })
        // Nor the folders' ids, once nothing here is in them.
        vault().buildCatalogue()
        assertEquals(emptySet<String>(), mirror().purged(server.workspace))
    }

    /*
     * A file this device lists is moved into a folder on another device, and that folder is deleted for good, both before
     * this one asks: it leaves with the folder. Fails if its older row, still under the folder it was moved from, answers.
     */
    @Test
    fun aFileMovedIntoAFolderDeletedForGoodLeaves() {
        val app = vault()
        val other = vault()
        app.buildCatalogue()
        other.buildCatalogue()
        other.move(f, b)
        server.bury(b)
        app.sync()
        assertEquals(setOf(server.root, a), app.catalogueAll().map { it.id }.toSet())
        assertNull(app.liveItem(f, server.workspace))
        assertTrue("Info on it closes", app.removed(server.workspace, f))
    }

    /*
     * A pull breaks off between a file and its folder, which changed later and comes on the next page, and a vault opens
     * then with no network. Fails if the sync that brings the folder leaves out the file, which no pull brings again.
     */
    @Test
    fun aFileWhoseFolderComesOnALaterPageIsListedOnceItDoes() {
        val app = vault()
        app.buildCatalogue()
        val added = server.folder(server.root, "Added")
        val inside = server.file(added, "inside.txt", ByteArray(8))
        server.touch(added)
        server.changesPage = 1
        breakOffAfter(1) { app.sync() }
        server.dropReply = { _, path -> path.endsWith("/changes") }
        val cold = vault()
        assertFalse("opened from the phone alone", cold.buildCatalogue())
        server.dropReply = null

        assertTrue(added in cold.sync()!!)
        assertEquals(listOf(inside), cold.catalogueChildren(added)!!.map { it.id })
        assertTrue(cold.catalogueAll().any { it.id == inside })
    }

    /* The provider moves the mirror on past a purge the app hasn't heard of yet: the app's Trash still leaves out what was inside. */
    @Test
    fun theTrashKeepsToWhatThisVaultHasFiled() {
        server.trash(f)
        server.trash(a)
        val app = vault()
        app.buildCatalogue()
        server.bury(a)
        app.sync()
        assertEquals(emptyList<TrashItem>(), app.catalogueTrash())

        server.bury(f)
        vault().buildCatalogue()
        assertEquals("the mirror has let go of the folder", emptySet<String>(), mirror().purged(server.workspace))
        assertEquals(emptyList<TrashItem>(), app.catalogueTrash())
    }

    /* A file in the Trash by itself can be restored after its folder is trashed here too, so it stays listed before the next sync. */
    @Test
    fun aTrashedFileStaysInTheTrashWhenItsFolderIsTrashedHere() {
        server.trash(f)
        val app = vault()
        app.buildCatalogue()
        app.trash(a)
        assertEquals(listOf(f), app.catalogueTrash()!!.map { it.item.id })
    }

    private fun mirror() = Mirror.shared(context)

    /* Feed pages one change long, and the connection lost after `pages` of them. */
    private fun breakOffAfter(pages: Int, sync: () -> Unit) {
        server.changePagesLeft = pages
        assertTrue("the pull breaks off", runCatching(sync).isFailure)
        server.changePagesLeft = null
    }

    /*
     * A folder this device never saw, made and deleted for good since it last asked: what was inside arrives as a live
     * row, the folder only as its tombstone, on a later page or after a pull that broke off. None of it is listed, and
     * nothing is pulled from the start for it.
     */
    @Test
    fun whatWasInsideAFolderNeverSeenIsInNoList() {
        val app = vault()
        app.buildCatalogue()
        val before = app.catalogueAll().map { it.id }.toSet()
        val unseen = server.folder(server.root, "Unseen")
        server.file(unseen, "inside.txt", ByteArray(8))
        server.bury(unseen)
        server.changesPage = 1
        val generation = mirror().state(server.workspace).generation

        breakOffAfter(1) { app.sync() }
        val cold = vault()
        cold.buildCatalogue()
        app.sync()
        for (vault in listOf(app, cold)) {
            assertEquals(CatalogueState.READY, vault.catalogueState)
            assertEquals(before, vault.catalogueAll().map { it.id }.toSet())
        }
        assertEquals(generation, mirror().state(server.workspace).generation)
    }

    /*
     * B, with g in it, is moved out of A on another device, A is deleted for good, and B changes again: the feed has B
     * after A's tombstone, on another page, and g not at all, since it never changed. Both are listed, by the vault that
     * synced, by one opened between the two pages, and by the next launch. Fails if A's tombstone takes what this device
     * last saw inside it.
     */
    @Test
    fun aFolderMovedOutOfOneDeletedForGoodKeepsWhatIsInside() {
        val beside = server.file(server.root, "beside.txt", ByteArray(8))
        val other = vault()
        other.buildCatalogue()
        other.move(b, a)
        val app = vault()
        app.buildCatalogue()

        other.move(b, server.root)
        server.bury(a)
        server.touch(b)
        server.changesPage = 1
        // The tombstone's page lands, B's never comes; another vault opens on what the mirror has then, with no network.
        breakOffAfter(1) { app.sync() }
        server.dropReply = { _, path -> path.endsWith("/changes") }
        val between = vault()
        assertFalse("opened from the phone alone", between.buildCatalogue())
        assertEquals(setOf(server.root, beside), between.catalogueAll().map { it.id }.toSet())
        server.dropReply = null

        // The sync that finds B files it again from the mirror, asking nothing more: what else it brought must still be told.
        server.touch(beside)
        server.changePagesLeft = 2
        assertTrue(between.sync()!!.containsAll(listOf(b, beside)))
        server.changePagesLeft = null
        for (vault in listOf(app, between, vault())) {
            if (vault.catalogueState == CatalogueState.IDLE) vault.buildCatalogue() else vault.sync()
            assertEquals(setOf(server.root, b, g, beside), vault.catalogueAll().map { it.id }.toSet())
            assertEquals(listOf(g), vault.catalogueChildren(b)!!.map { it.id })
        }
    }

    /* A folder dropped to be read again (a listing that failed) still hides what is inside it once the one above is deleted for good. */
    @Test
    fun aFolderBeingReadAgainDoesNotShowWhatIsInsideOneDeletedForGood() {
        val app = vault()
        app.buildCatalogue()
        app.move(b, a)
        app.sync()
        app.forget(server.workspace, b)
        assertTrue(app.catalogueAll().any { it.id == g })

        server.bury(a)
        app.sync()
        assertEquals(listOf(server.root), app.catalogueAll().map { it.id })
        assertNull("Info on it closes", app.liveItem(g, server.workspace))
    }

    /* Files keeps the document of a folder it listed: one inside a folder deleted for good answers nothing from here. */
    @Test
    fun aFolderInsideOneDeletedForGoodListsNothing() {
        val app = vault()
        app.buildCatalogue()
        app.move(b, a)
        app.sync()
        assertEquals(listOf(g), app.catalogueChildren(b)!!.map { it.id })
        server.bury(a)
        app.sync()
        assertNull(app.catalogueChildren(b))
    }

    /* Where a folder being read again was last seen can be old, and lead round to the same one: the walk ends. */
    @Test
    fun aStalePlaceThatLeadsRoundEnds() {
        val app = vault()
        app.buildCatalogue()
        app.move(a, b)
        app.catalogueParents[b] = a
        app.forget(server.workspace, b)
        assertTrue(app.catalogueAll().any { it.id == f })
    }

    /* From this phone, what is inside leaves the lists as the folder does, before any sync: trashed, then deleted for good. */
    @Test
    fun trashingAndDeletingAFolderHereHidesWhatIsInsideBeforeTheNextSync() {
        val app = vault()
        app.buildCatalogue()
        app.trash(a)
        assertFalse(app.catalogueAll().any { it.id == f })

        app.sync()
        app.purge(app.trash().single { it.item.id == a }.item, TrashGate(null) { true })
        assertFalse(app.catalogueAll().any { it.id == f })
    }

    /*
     * A sync finds a file under a folder this device never saw (the feed page with the folder was missed): it files
     * what it can and leaves the catalogue to be built again. The build that follows, once the folder arrives, must tell
     * the top folder it appeared in, as a sync would have; a plain build tells nobody.
     */
    @Test
    fun theBuildAfterRowsUnderAnUnseenFolderTellsWhereTheFolderAppeared() {
        val provider = vault()
        provider.buildCatalogue()
        val unseen = server.folder(server.root, "Unseen")
        server.missedByFeed.add(unseen)
        server.file(unseen, "inside.txt", ByteArray(8))
        provider.sync()

        server.missedByFeed.clear()
        server.touch(unseen)
        val told = notified { provider.sync() }
        assertTrue("the top folder is told", children(FilesRoots.ROOT_DOCUMENT) in told)
        assertTrue("and lists the folder", provider.listChildren(server.root).any { it.id == unseen })
    }

    @Test
    fun aSyncTellsTheFolderAMoveLeftAsWellAsTheOneItEntered() {
        val app = vault()
        val provider = vault()
        app.buildCatalogue()
        provider.buildCatalogue()
        assertTrue(provider.listChildren(a).any { it.id == f })

        app.move(f, b)
        lateinit var touched: Set<String>
        val told = notified { touched = provider.sync()!! }
        assertTrue("the folder it left is among what the sync touched", a in touched)
        assertTrue("the folder it left is told", children(a) in told)
        assertTrue("the folder it entered is told", children(b) in told)
        assertFalse("gone from the folder it left", provider.listChildren(a).any { it.id == f })
        assertTrue("in the folder it entered", provider.listChildren(b).any { it.id == f })
    }
}
