package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.editor.DraftStore
import com.hushos.app.data.editor.readDraft
import com.hushos.app.data.editor.writeDraft
import com.hushos.app.data.vault.Vault
import com.hushos.core.Draft
import com.hushos.core.DraftFrame
import com.hushos.core.DraftSelection
import com.hushos.core.LineEnding
import com.hushos.core.TextEncoding
import com.hushos.core.TextFormat
import com.hushos.core.deviceRemember
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

/*
 * The drive opened from the device's own copy before the feed is pulled (docs/fast-open-design.md, rules 1, 2 and 8): a
 * first process fills the mirror and saves the workspace, the server changes, and a second Vault (the next start) draws
 * from what the phone holds without asking the server, then pulls the feed and takes what it says. The real Vault and
 * DriveApi against FakeDrive on loopback.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DeviceFirstTest {
    private val server = FakeDrive()
    private lateinit var context: Context

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("device-first-test", Context.MODE_PRIVATE))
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

    private fun freshMirror() {
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        context.deleteDatabase("mirror.db")
    }

    private fun vault() = Vault(context, DriveApi(Shared.session(context)!!))

    /* A start before this one: the whole tree pulled into the mirror, the workspace saved beside it. */
    private fun lastStart() { vault().buildCatalogue() }

    private fun names(vault: Vault, folder: String): List<String>? = vault.listFromDevice(folder)?.rows?.map { it.name }

    /*
     * What the phone holds lists with no request, and only for a folder whose chain and children opened: a folder one of
     * whose children opened for Recent still doesn't answer with that child alone. Then the feed lands, and what it
     * deleted or moved elsewhere goes and moves. Fails if a start asks the server before drawing, if a half-opened folder
     * answers, or if a row the feed deleted outlives the pull.
     */
    @Test
    fun theDeviceDrawsFirstAndTheFeedHasTheLastWord() {
        val a = server.folder(server.root, "A")
        val gone = server.file(a, "gone.txt", "1".toByteArray())
        server.file(a, "stays.txt", "2".toByteArray())
        val b = server.folder(server.root, "B")
        val newest = server.file(b, "newest.txt", "3".toByteArray())
        val older = server.file(b, "older.txt", "4".toByteArray())
        // Each changed at its own time, so Recent's one row takes only the newest and the next one in.
        listOf(newest, a, b, gone, older).forEachIndexed { i, id -> server.changedAt(id, "2026-11-30T00:00:${50 - i * 10}Z") }
        lastStart()
        // Meanwhile, on another device: one of A's files deleted for good, B's newest moved into A.
        server.bury(gone)
        server.moveAs(newest, a)

        val vault = vault()
        val asked = server.requests.size
        assertNotNull("the saved workspace opens", vault.loadSavedWorkspace())
        // Recent wants only the newest candidate (and the folders above it): B's newest opens, its sibling doesn't.
        assertTrue(vault.openFromDevice(server.root))
        assertTrue(vault.openRecentFromDevice(limit = 1))
        assertEquals(listOf("A", "B"), names(vault, server.root))
        assertEquals("B's newest opened for Recent", "newest.txt", vault.catalogueRecents(1)?.rows?.single()?.name)
        assertNull("a folder whose children didn't all open doesn't answer", vault.catalogueChildren(b))
        assertEquals("as the phone held it", listOf("gone.txt", "stays.txt"), names(vault, a))
        assertEquals("opened on asking, all of it", listOf("newest.txt", "older.txt"), names(vault, b))
        assertEquals("nothing asked of the server to draw", emptyList<String>(), server.requests.drop(asked))

        vault.buildCatalogue()
        assertEquals(listOf("newest.txt", "stays.txt"), names(vault, a))
        assertEquals(listOf("older.txt"), names(vault, b))
        assertNull("the deleted file is gone, not only unlisted", vault.item(gone))
    }

    /*
     * The Trash as this phone last had it is there to look at with nothing asked, each row with the folder it was in, and it
     * answers for good only once the feed was read: another device trashed a file meanwhile, and the start's own pull doesn't
     * get through. Fails if the copy waits for the server, or if Empty Trash could be offered over a list without that file.
     */
    @Test
    fun theTrashShowsFromThePhoneAndWaitsForTheFeedToAnswer() {
        val a = server.folder(server.root, "A")
        val kept = server.file(a, "kept.txt", "1".toByteArray())
        val since = server.file(a, "since.txt", "2".toByteArray())
        server.trash(kept)
        lastStart()
        server.trash(since)

        val vault = vault()
        assertNull("nothing opened yet", vault.trashFromDevice())
        assertNotNull(vault.loadSavedWorkspace())
        assertTrue(vault.openFromDevice(server.root))
        val asked = server.requests.size
        val shown = vault.trashFromDevice()
        assertEquals(listOf("kept.txt" to "A"), shown?.rows?.map { it.item.name to it.wasIn })
        assertEquals("nothing asked of the server to show it", emptyList<String>(), server.requests.drop(asked))

        // The start's pull is cut off: the tree opens from the copy alone.
        answering("changes", null)
        runCatching { vault.buildCatalogue() }
        answeringAgain()
        assertEquals(listOf("kept.txt"), vault.trashFromDevice()?.rows?.map { it.item.name })
        assertEquals("the server's own list", setOf("kept.txt", "since.txt"), vault.ownTrash().rows.map { it.item.name }.toSet())
    }

    /*
     * Another device trashes a second file, and the Trash is listed while this phone is still filing what the feed said of it.
     * Fails if the catalogue answers without that file: Empty Trash would ask about one item and delete two.
     */
    @Test
    fun aTrashListedWhileAChangeIsFiledMissesNothing() {
        val kept = server.file(server.root, "kept.txt", "1".toByteArray())
        val since = server.file(server.root, "since.txt", "2".toByteArray())
        server.trash(kept)
        val vault = vault()
        vault.buildCatalogue()
        assertEquals(listOf("kept.txt"), vault.ownTrash().rows.map { it.item.name })
        server.trash(since)
        var listed: List<String>? = null
        vault.whileBatchOpens = { vault.whileBatchOpens = null; listed = vault.ownTrash().rows.map { it.item.name } }
        vault.sync()
        assertEquals(setOf("kept.txt", "since.txt"), listed?.toSet())
        // Filed: the catalogue answers again, with nothing asked.
        val asked = server.requests.size
        assertEquals(setOf("kept.txt", "since.txt"), vault.ownTrash().rows.map { it.item.name }.toSet())
        assertEquals(emptyList<String>(), server.requests.drop(asked))
    }

    /*
     * A file is put back while the server's list of the Trash is being read, and its folder is listed since. Fails if the older answer
     * puts it in the Trash again, to be counted and deleted.
     */
    @Test
    fun aFilePutBackWhileTheTrashIsReadIsNotInIt() {
        val (first, second) = List(2) { server.file(server.root, "$it.txt", "$it".toByteArray()) }
        val vault = vault()
        vault.listChildren(server.root)
        server.trash(first)
        server.trash(second)
        vault.beforeKept = {
            vault.beforeKept = null
            server.putBack(second)
            vault.list(server.root, fresh = true)
        }
        val list = vault.ownTrash()
        assertNull("the list was read before", vault.beforeKept)
        assertEquals(listOf(first), list.rows.map { it.item.id })
        assertEquals(0, list.unread.size)
        assertEquals(null, vault.item(second)!!.node.trashedAt)
    }

    /*
     * The server emptied the Trash, and the feed that says so hasn't come: a pull asked for before the emptying ends after it.
     * Fails if what went is listed again, to be restored or counted.
     */
    @Test
    fun whatWasEmptiedIsNotListedFromTheCatalogue() {
        val gone = server.file(server.root, "gone.txt", "1".toByteArray())
        server.trash(gone)
        val vault = vault()
        vault.buildCatalogue()
        assertEquals(1, vault.ownTrash().rows.size)
        server.extraRoutes = { method, parts, _, _ ->
            if (method == "POST" && parts.takeLast(2) == listOf("trash", "empty")) 200 to org.json.JSONObject().put("purged", 1).put("remaining", 0) else null
        }
        // Emptied while the pull's page is on its way; the page says nothing of it.
        server.beforeAnswer = { _, path ->
            if (path.endsWith("/changes")) {
                server.beforeAnswer = null
                vault.emptyTrash(TrashShown.EVERYTHING, com.hushos.app.data.vault.TrashGate(null) { true })
            }
        }
        vault.sync()
        server.bury(gone)
        assertEquals(emptyList<String>(), vault.ownTrash().rows.map { it.item.name })
        vault.sync()
        val asked = server.requests.size
        assertEquals(emptyList<String>(), vault.ownTrash().rows.map { it.item.name })
        assertEquals("filed by now", emptyList<String>(), server.requests.drop(asked))
        server.extraRoutes = null
    }

    /*
     * The tag list kept sealed on this phone, with nothing asked, and never another account's: it opens under this drive's key
     * alone. Fails if it waits for the server.
     */
    @Test
    fun theTagsKeptOnThePhoneShowWithNothingAsked() {
        var stored: org.json.JSONObject? = null
        server.extraRoutes = { method, parts, _, body ->
            if (parts.takeLast(2) != listOf("documents", "tags")) null else {
                if (method == "PUT") stored = org.json.JSONObject().put("kind", "tags").put("version", 1).put("envelope", body.getString("envelope")).put("updatedAt", "")
                200 to org.json.JSONObject().put("document", stored ?: org.json.JSONObject.NULL)
            }
        }
        lastStart()
        vault().let { first -> first.tags(); assertNull("the server had none", first.tagsFromDevice()); first.saveTags { it.add("Recipes") }; first.tags() }

        val vault = vault()
        val asked = server.requests.size
        assertEquals(listOf("Recipes"), vault.tagsFromDevice()?.tags?.map { it.name })
        assertEquals(emptyList<String>(), server.requests.drop(asked))
        server.extraRoutes = null
    }

    /*
     * Recent before the catalogue is built: five items changed, in two folders. Fails if a folder is listed again for each
     * item in it (a folder of 10,000 is many pages, once for every one of its files that changed), or if the index of where
     * rows sit, written whole, is written for each. The index on disk names them all: a job or the Files app starts from it.
     */
    @Test
    fun recentOnAFirstLoadListsEachFolderOnce() {
        val folder = server.folder(server.root, "Folder")
        val files = listOf("a.txt", "b.txt", "c.txt", "d.txt").map { server.file(folder, it, it.toByteArray()) }
        val vault = vault()
        var writes = 0
        vault.indexWritten = { writes++ }
        val recents = vault.recents()
        assertEquals((files + folder).toSet(), recents.latest.map { it.id }.toSet())
        val listings = server.requests.count { it.startsWith("GET ") && it.endsWith("/children") }
        assertTrue("$listings listings of two folders", listings <= 2)
        assertTrue("$writes writes for two folders", writes <= 3)
        vault.familyState.forgetPlaces()
        val next = vault()
        assertEquals(files.associateWith { folder }, files.associateWith { next.parents[it] })
    }

    /*
     * The index of where rows sit is written again and again while others begin with it (the Files app, a job). Fails if one of
     * them finds a part of it: it would go by that, and write it back in place of the whole.
     */
    @Test
    fun theIndexIsWholeWheneverItIsRead() {
        val vault = vault()
        vault.parents.putAll((0 until 5_000).associate { "file-$it" to "folder" })
        vault.forgetParents(listOf("none"))
        val index = java.io.File(context.filesDir, "files-parents.json")
        var writing = true
        val writer = kotlin.concurrent.thread { while (writing) vault.forgetParents(listOf("none")) }
        try {
            repeat(200) { assertEquals("read $it", 5_000, org.json.JSONObject(index.readText()).length()) }
        } finally {
            writing = false
            writer.join()
        }
        vault.familyState.forgetPlaces()
        assertEquals(5_000, vault().parents.size)
        // Cut short by a full disk or a phone that went off, as one an earlier version wrote in place can be.
        index.writeText(index.readText().dropLast(1_000))
        vault.familyState.forgetPlaces()
        assertEquals(0, vault().parents.size)
    }

    /*
     * Two vaults of the session, as the app's and the Files app's for families, each learn where something is. Fails if the later
     * write leaves out what the other one learned: after a restart without a network that file couldn't be opened by its id.
     */
    @Test
    fun whatOneVaultLearnsStaysWhenAnotherWritesTheIndex() {
        val one = vault()
        val other = vault()
        one.rememberParent("file", "folder")
        other.rememberParent("another", "folder")
        one.familyState.forgetPlaces()
        assertEquals(setOf("file", "another"), vault().parents.keys.toSet())
    }

    /*
     * A file held from an earlier listing is renamed on another device. Fails if Recent answers with the row held because
     * there is one: its old name.
     */
    @Test
    fun recentReadsARowAgainThatChangedSinceItWasHeld() {
        val file = server.file(server.root, "old.txt", "1".toByteArray())
        val vault = vault()
        assertEquals(listOf("old.txt"), vault.list(server.root).rows.map { it.name })
        server.renameAs(file, "new.txt")
        assertEquals(listOf("new.txt"), vault.recents().latest.map { it.name })
    }

    /*
     * Recent picked from the device's copy by the server's plain updated time, before anything else opens, is the very list
     * the whole catalogue gives: a folder standing in for what changed inside it, and a tie at the cut decided by name, as
     * collapseRecents decides it. Fails if the cut leaves out a row tied with the last one taken, or the walk stops short.
     */
    @Test
    fun recentFromTheDeviceIsTheWholeCataloguesRecent() {
        val folder = server.folder(server.root, "Folder")
        val inside = server.file(folder, "inside.txt", "1".toByteArray())
        val later = server.file(folder, "later.txt", "2".toByteArray())
        server.changedAt(inside, "2026-11-30T00:00:10Z")
        server.changedAt(folder, "2026-11-30T00:00:09Z")
        server.changedAt(later, "2026-11-30T00:00:08Z")
        // Five changed in the same second, after the folder: the first of them by name is Recent's second row.
        val tied = listOf("e.txt", "c.txt", "a.txt", "d.txt", "b.txt").map { name ->
            server.file(server.root, name, name.toByteArray()).also { server.changedAt(it, "2026-11-30T00:00:07Z") }
        }
        // Older than the cut, in a folder of its own (Files' top folder opens its own children whatever Recent takes).
        val archive = server.folder(server.root, "Archive")
        val old = server.file(archive, "old.txt", "3".toByteArray())
        server.changedAt(archive, "2026-11-30T00:00:02Z")
        server.changedAt(old, "2026-11-30T00:00:01Z")
        lastStart()

        val early = vault()
        early.loadSavedWorkspace()
        early.openFromDevice(server.root)
        assertTrue(early.openRecentFromDevice(limit = 2))
        val fromDevice = early.catalogueRecents(2)?.rows?.map { it.name }
        assertEquals(listOf("Folder", "a.txt"), fromDevice)
        assertNull("what Recent doesn't reach stays shut", early.nodes.row(early.workspaceId, old))
        assertTrue("every tie at the cut opened", tied.all { early.nodes.row(early.workspaceId, it) != null })

        val whole = vault()
        whole.buildCatalogue()
        assertEquals(whole.catalogueRecents(2)?.rows?.map { it.name }, fromDevice)
    }

    /*
     * The tree's shape as SQLite reads it from the rows (parent, kind, the Trash, the updated time, a version) is the shape
     * of the rows as this app parses them. Fails if a path SQLite is asked for is wrong: Recent would pick by the wrong
     * time, or a folder list rows it doesn't hold.
     */
    @Test
    fun theShapeSqliteReadsIsTheRowsOwn() {
        val folder = server.folder(server.root, "Folder")
        val file = server.file(folder, "f.txt", "1".toByteArray())
        server.changedAt(file, "2026-11-30T00:00:10Z")
        server.trash(server.file(server.root, "binned.txt", "2".toByteArray()))
        lastStart()
        val mirror = Mirror.shared(context)
        val shapes = mirror.shapes(server.workspace)
        assertNotNull("SQLite reads JSON here", shapes)
        assertEquals(mirror.rows(server.workspace).map(Mirror.Shape::of).sortedBy { it.id }, shapes!!.sortedBy { it.id })
        assertTrue(shapes.any { it.trashed } && shapes.any { it.versioned } && shapes.any { it.isFolder && it.parentId != null })
    }

    /*
     * A first fill of the mirror cut off after its first page is not a whole tree: the next start doesn't draw from it, as
     * it would show a folder without the children the later pages held. Fails if a cursor past 0 alone is taken for a
     * finished fill.
     */
    @Test
    fun aFirstFillCutOffIsNotDrawnFrom() {
        val folder = server.folder(server.root, "Folder")
        repeat(3) { server.file(folder, "f$it.txt", "$it".toByteArray()) }
        server.changesPage = 2
        server.changePagesLeft = 1
        runCatching { vault().buildCatalogue() }
        server.changesPage = null
        server.changePagesLeft = null
        assertTrue("the first page was kept", Mirror.shared(context).cursor(server.workspace) > 0)
        val next = vault()
        assertNotNull(next.loadSavedWorkspace())
        assertEquals(false, next.openFromDevice(server.root))
        assertNull(next.listFromDevice(folder))
    }

    /*
     * The account signs out while the server's workspace is on its way to a start that drew from the saved one: the wipe
     * clears the mirror, and the answer that lands after it keeps nothing. Fails if the workspace is written back after the
     * wipe, which leaves the account's sealed workspace on a phone it signed out of.
     */
    @Test
    fun aWorkspaceAnsweredAfterASignOutIsNotKept() {
        lastStart()
        val mirror = Mirror.shared(context)
        val key = "workspace:${server.userId}"
        assertNotNull("the last start saved it", mirror.document(key))
        val vault = vault().also { it.savedWorkspaceFirst = true }
        assertNotNull(vault.loadSavedWorkspace())
        server.beforeAnswer = { _, path ->
            if (path == "drive/workspace") {
                server.beforeAnswer = null
                AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir) { mirror.clear() }.wipe()
            }
        }
        vault.refreshWorkspace()
        assertNull("nothing of the account is back on the phone", mirror.document(key))
    }

    /*
     * A request read the session, then waited (the Files app's, for its vault's lock) while the account signed out, and
     * builds its vault after the wipe. That vault is refused, and nothing of the ended account is written. Fails if a vault
     * takes its write allowance from when it is built rather than from its session, which lets a late request put the
     * account's workspace back after the wipe.
     */
    @Test
    fun aSessionReadBeforeAWipeOpensNoVault() {
        lastStart()
        val read = Shared.session(context)!!
        AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir) { Mirror.shared(context).clear() }.wipe()
        val late = runCatching { Vault(context, DriveApi(read)).also { it.refreshWorkspace() } }
        assertTrue("refused: ${late.exceptionOrNull()}", late.exceptionOrNull() is NotAuthenticated)
        assertNull(Vault.of(context, read))
        assertNull("nothing of the account written back", Mirror.shared(context).document("workspace:${server.userId}"))
    }

    /* Fails if a picture that was damaged on the phone is never shown again, however good the network is. */
    @Test
    fun aPictureDamagedOnThePhoneIsFetchedAgain() {
        val small = ByteArray(600) { (it % 199).toByte() }
        val photo = server.file(server.root, "Dunes.jpg", ByteArray(2000) { it.toByte() }, mime = "image/jpeg", thumbnail = small)
        val vault = vault()
        val node = vault.listChildren(server.root).single { it.id == photo }.node
        val kept = ThumbnailStore.shared(context)
        kept.keep(node.currentVersion!!.id, node.workspaceId, ByteArray(616) { 3 })
        assertArrayEquals(small, vault.thumbnail(photo))
        assertArrayEquals(small, vault.thumbnail(photo))
        server.beforeAnswer = { _, path -> if (path.startsWith("/store/objects/")) throw AssertionError("asked for again: $path") }
        assertArrayEquals("kept as it came", small, vault.thumbnail(photo))
    }

    /*
     * The account signs out (its session cleared, then the wipe) just as the session is read: the credentials were read
     * before the wipe. The snapshot never carries the generation after it with them: the read goes again and finds no
     * session, so nothing opens a vault for the ended account. Fails if the generation is taken after the read, which gives
     * the old credentials the new generation and lets their vault write after the wipe.
     */
    @Test
    fun aSessionReadAcrossAWipeIsReadAgain() {
        lastStart()
        var wiped = false
        Shared.whileSessionReads = {
            if (!wiped) {
                wiped = true
                Shared.clearSession(context)
                AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir) { Mirror.shared(context).clear() }.wipe()
            }
        }
        val read = try { Shared.session(context) } finally { Shared.whileSessionReads = null }
        assertTrue("the wipe ran during the read", wiped)
        assertTrue("no snapshot opens a vault for the ended account: $read", read == null || Vault.of(context, read) == null)
    }

    /*
     * Another account signs in on this phone while a picture of the last one's is on its way from the store: nothing of it
     * is kept for the next account. Fails if a thumbnail is written whatever happened since it was asked for.
     */
    @Test
    fun aPictureStillOnItsWayWhenAnotherAccountSignsInIsNotKept() {
        val photo = server.file(server.root, "Dunes.jpg", ByteArray(2000) { it.toByte() }, mime = "image/jpeg", thumbnail = ByteArray(600) { (it % 199).toByte() })
        val vault = vault()
        val versionId = vault.listChildren(server.root).single { it.id == photo }.node.currentVersion!!.id
        val store = AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir) { ThumbnailStore.shared(context).clear() }
        store.adopt(server.userId)
        server.beforeAnswer = { _, path ->
            if (path.startsWith("/store/objects/")) {
                server.beforeAnswer = null
                store.claim(UUID.randomUUID().toString())
            }
        }
        val late = runCatching { vault.thumbnail(photo) }
        assertTrue("refused: $late", late.exceptionOrNull() is NotAuthenticated)
        assertNull("the last account's thumbnail is on the next one's phone", ThumbnailStore.shared(context).sealed(versionId))
    }

    /*
     * The account signs out while a build's feed page is on its way: the page lands after the wipe, and nothing of it is
     * written, nor anything the vault goes on to do (a listing, whose rows it would index). The phone then holds no row of
     * the mirror and no file of the account. Fails if any write to the device store lands after the wipe, or if the wipe
     * leaves rows that name the account's workspace.
     */
    @Test
    fun aBuildAcrossASignOutLeavesNothingOfTheAccount() {
        val folder = server.folder(server.root, "Folder")
        repeat(3) { server.file(folder, "f$it.txt", "$it".toByteArray()) }
        val vault = vault()
        server.changesPage = 2
        var pages = 0
        server.beforeAnswer = { _, path ->
            if (path.contains("changes") && ++pages == 2) {
                AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir) { Mirror.shared(context).clear() }.wipe()
            }
        }
        val built = runCatching { vault.buildCatalogue() }
        server.beforeAnswer = null
        server.changesPage = null
        assertTrue("the first page was answered before the wipe, the second after", pages >= 2)
        assertTrue("the build ends with the account: ${built.exceptionOrNull()}", built.exceptionOrNull() is NotAuthenticated)
        runCatching { vault.list(folder, fresh = true) }
        val mirror = android.database.sqlite.SQLiteDatabase.openDatabase(context.getDatabasePath("mirror.db").path, null, android.database.sqlite.SQLiteDatabase.OPEN_READONLY)
        val left = mirror.use { db ->
            listOf("nodes", "cursors", "documents", "purged", "resets").associateWith { table ->
                db.rawQuery("SELECT COUNT(*) FROM $table", null).use { it.moveToFirst(); it.getInt(0) }
            }.filterValues { it > 0 }
        }
        assertEquals("rows of the account left in the mirror", emptyMap<String, Int>(), left)
        assertTrue("the index of where rows sit is still here", !java.io.File(context.filesDir, "files-parents.json").exists())
    }

    /*
     * A row opened from the device that the feed then deleted, the pull cut off after that page: the build files from the
     * mirror as far as it got, and the row is not kept either. Fails if Recent or search still find a file deleted for
     * good once the build is ready.
     */
    @Test
    fun aRowDeletedOnAPageBeforeTheConnectionDroppedGoes() {
        val folder = server.folder(server.root, "Folder")
        val gone = server.file(folder, "gone.txt", "1".toByteArray())
        val other = server.file(folder, "other.txt", "2".toByteArray())
        lastStart()
        server.bury(gone)
        server.touch(other)
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        assertEquals(listOf("gone.txt", "other.txt"), names(vault, folder))
        // The tombstone's page lands, the next one's answer never does.
        server.changesPage = 1
        var pages = 0
        server.dropReply = { _, path -> path.contains("changes") && ++pages == 2 }
        vault.buildCatalogue()
        server.dropReply = null
        assertEquals(CatalogueState.READY, vault.catalogueState)
        assertNull("the deleted file isn't held", vault.item(gone))
        assertTrue(vault.catalogueAll().none { it.id == gone })
    }

    /*
     * The pull behind the first rows finds the phone too far behind and starts the mirror over, and the person opens a folder
     * (Recent loads too) before the tree is whole again. Neither answers from the emptied mirror: both wait for the tree or the
     * server, and the folder then lists whole. Fails if a full folder is drawn empty, or Recent as having nothing.
     */
    @Test
    fun aFolderOpenedAfterTheMirrorStartedOverIsNotDrawnEmpty() {
        val folder = server.folder(server.root, "Folder")
        server.file(folder, "a.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        assertTrue(vault.openFromDevice(server.root))
        server.tombstonesDroppedThrough = Int.MAX_VALUE
        // The feed's first answer says to start over; the next, the refill's, never comes.
        var pages = 0
        server.dropReply = { _, path -> path.contains("changes") && ++pages > 1 }
        assertThrows(Exception::class.java) { vault.buildCatalogue() }
        assertNull("not answered from what is left", names(vault, folder))
        assertEquals("nor is Recent", false, vault.openRecentFromDevice())
        server.dropReply = null
        vault.buildCatalogue()
        assertEquals(listOf("a.txt"), names(vault, folder))
    }

    /*
     * Another device moved a folder out of one it then deleted for good, into a new folder this phone hasn't been sent yet.
     * The moved folder can't be placed here, but it isn't gone: what is drawn of it stays, offline too. Fails if it is judged
     * by the deleted folder it left.
     */
    @Test
    fun aFolderMovedOutOfADeletedOneIsNotGoneWhileItsNewPlaceIsUnknown() {
        val outer = server.folder(server.root, "Outer")
        val moved = server.folder(outer, "Moved")
        val vault = vault()
        vault.buildCatalogue()
        val home = server.folder(server.root, "New home")
        server.missedByFeed.add(home)
        server.moveAs(moved, home)
        server.bury(outer)
        vault.sync()
        assertEquals("the deleted one is, the moved one isn't", true to false, vault.confirmedGone(outer) to vault.confirmedGone(moved))
    }

    /*
     * The same, with the move heard of last: the phone first takes the folder for deleted with the one it was in. Fails if it
     * is still taken for that once the feed says where it went.
     */
    @Test
    fun aFolderTakenForDeletedIsNotOnceTheFeedSaysWhereItWent() {
        val outer = server.folder(server.root, "Outer")
        val moved = server.folder(outer, "Moved")
        lastStart()
        val home = server.folder(server.root, "New home")
        server.missedByFeed.addAll(listOf(home, moved))
        server.moveAs(moved, home)
        server.bury(outer)
        val vault = vault()
        vault.buildCatalogue()
        assertTrue("as far as the feed has said, it went with its folder", vault.confirmedGone(moved))
        server.missedByFeed.remove(moved)
        server.touch(moved)
        vault.sync()
        assertEquals(false, vault.confirmedGone(moved))
    }

    /*
     * While the phone pulls the feed a page at a time, another device changes files whose first change an earlier page already
     * carried: one is moved on to a third folder, where it no longer opens here, and one is deleted for good. The later page
     * has the last word: the moved one is listed, as an item that doesn't open, only where it is now, and the deleted one
     * nowhere. Fails if the earlier copy is filed beside the later one: a file shown in the folder it left, or back from the dead.
     */
    @Test
    fun aRowChangedAgainBetweenTwoPagesIsFiledOnceAsItIsLast() {
        val (from, between, to) = listOf("From", "Between", "To").map { server.folder(server.root, it) }
        val moved = server.file(from, "moved.txt", "1".toByteArray())
        val deleted = server.file(from, "deleted.txt", "2".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        server.moveAs(moved, between)
        server.touch(deleted)
        server.touch(to)
        server.changesPage = 2
        var pages = 0
        // The first page is written when the other device acts.
        server.dropReply = { _, path ->
            if (path.contains("changes") && ++pages == 1) { server.moveAs(moved, to); server.damage(moved); server.bury(deleted) }
            false
        }
        val touched = try { vault.sync()!! } finally { server.dropReply = null; server.changesPage = null }
        assertTrue("both pages read", pages >= 2)
        fun listed(folder: String) = vault.list(folder).let { (rows, unread) -> rows.map { it.id } to unread.map { it.id } }
        assertEquals(emptyList<String>() to emptyList<String>(), listed(from))
        assertEquals("not in the folder it passed through", emptyList<String>() to emptyList<String>(), listed(between))
        assertEquals("listed where it is", emptyList<String>() to listOf(moved), listed(to))
        assertNull("the deleted file isn't held", vault.item(deleted))
        assertTrue("every folder it was in or is in is redrawn", touched.containsAll(listOf(from, between, to)))
    }

    /*
     * A folder changed lately that holds a great many files changed just before it: Recent collapses them into the folder,
     * so its list never fills from the device's newest rows. It gives up after `most` instead of opening the whole drive,
     * and Recent waits for the build. Fails if the device's Recent opens past its bound.
     */
    @Test
    fun recentFromTheDeviceStopsAtItsBound() {
        val folder = server.folder(server.root, "Renamed")
        val inside = (0 until 8).map { server.file(folder, "f$it.txt", "$it".toByteArray()) }
        server.changedAt(folder, "2026-11-30T00:01:00Z")
        inside.forEachIndexed { i, id -> server.changedAt(id, "2026-11-30T00:00:${10 + i}Z") }
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        assertEquals(false, vault.openRecentFromDevice(limit = 2, most = 4))
        assertNull("Recent waits for the build", vault.catalogueRecents(2))
        assertTrue("no more than the bound opened", inside.count { vault.nodes.row(vault.workspaceId, it) != null } <= 4)
        assertEquals("Files still lists from the device", listOf("Renamed"), names(vault, server.root))
    }

    /*
     * Recent's rows open from the device's copy, many of them, and the person opens another folder meanwhile: it opens
     * between two parts of Recent's, never after all of them. Fails if a folder on screen waits for Recent to finish opening.
     */
    @Test
    fun aFolderOpenedWhileRecentOpensDoesNotWaitForIt() {
        val photos = server.folder(server.root, "Photos")
        (0 until 150).forEach { i ->
            server.file(photos, "p$i.txt", "$i".toByteArray()).also { server.changedAt(it, "2026-11-30T00:%02d:%02dZ".format(i / 60, i % 60)) }
        }
        val other = server.folder(server.root, "Other")
        server.file(other, "inside.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        val recentParts = java.util.concurrent.atomic.AtomicInteger()
        var partsBeforeFolder = -1
        var folder: Thread? = null
        vault.whileBatchOpens = {
            if (Thread.currentThread() === folder) partsBeforeFolder = recentParts.get()
            else if (recentParts.incrementAndGet() == 1) {
                // The person opens Other while Recent's first part is opening.
                folder = Thread { vault.wantFolder(other) }.also { it.start() }
                Thread.sleep(300)
            }
        }
        assertTrue(vault.openRecentFromDevice())
        folder!!.join(10_000)
        vault.whileBatchOpens = null
        assertTrue("the folder opened after part $partsBeforeFolder of ${recentParts.get()}", partsBeforeFolder in 1 until recentParts.get())
        assertEquals(listOf("inside.txt"), names(vault, other))
    }

    /*
     * Another device re-keyed a folder while this phone was away; the next start shows it from the device, under the key it
     * had. Moving it then must not wrap that old key under its new place (the server checks only where a move lands): the
     * write waits for the feed, and moves the folder under the key it has now. Fails if a write takes a key from a row
     * drawn from the device before the feed was read, which leaves the folder and all inside it unreadable for good.
     */
    @Test
    fun aWriteTakesNoKeyFromTheDeviceBeforeTheFeed() {
        val a = server.folder(server.root, "A")
        server.file(a, "inner.txt", "1".toByteArray())
        val b = server.folder(server.root, "B")
        lastStart()
        server.rekeyFolderAs(a)
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        assertEquals(listOf("inner.txt"), names(vault, a))
        vault.move(a, b)
        val fresh = vault()
        fresh.buildCatalogue()
        assertEquals("the moved folder still opens, and what is in it", listOf("inner.txt"), fresh.listChildren(a).map { it.name })
    }

    /*
     * Another device gives folder A a new key while this phone's batch of A's file opens outside the vault's lock, and a
     * listing of the top folder from the server lands meanwhile and takes A's new key in. The device's row of the file was
     * opened under the key A had when the batch began; it is filed only as the keys the vault holds now open it (here not at
     * all: that row is wrapped under A's key before, which nothing here keeps), never under the key the listing replaced.
     * Fails if a batch is filed without being planned again under the lock once it opened.
     */
    @Test
    fun aBatchIsNotFiledUnderAKeyReplacedWhileItOpened() {
        val a = server.folder(server.root, "A")
        val inner = server.file(a, "inner.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        var landed = 0
        vault.whileBatchOpens = {
            if (landed++ == 0) {
                server.rekeyFolderAs(a)
                vault.list(server.root, fresh = true)
            }
        }
        val listed = vault.listFromDevice(a)
        assertEquals("the listing landed while A's rows opened", 1, landed)
        assertEquals("the listing took A's new key in", server.node(a).keyEpoch.toULong(), vault.nodes.row(vault.workspaceId, a)?.node?.keyEpoch)
        assertEquals("filed under the key A had before the listing", emptyList<String>(), listed?.rows?.map { it.name })
        assertEquals(listOf(inner), listed?.unread?.map { it.id })
    }

    /*
     * The build's batch holds folder A and its file. Another device gives A a new key while the batch opens outside the lock,
     * and a listing of the top folder from the server lands meanwhile and opens A's newer row under its new key. The batch
     * must not file the feed's older copy of A over it (a later move would wrap the key A no longer has, and Android sends no
     * key epoch with a move): A keeps the listing's row and key, and its file opens under that key or not at all. The next sync
     * brings the file as it is now. Fails if a batch files a row over a newer one that landed while it opened.
     */
    @Test
    fun aNewerRowListedWhileABuildBatchOpensIsKept() {
        val a = server.folder(server.root, "A")
        server.file(a, "inner.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        var landed = 0
        vault.whileBatchOpens = {
            if (landed++ == 0) {
                server.rekeyFolderAs(a)
                vault.list(server.root, fresh = true)
            }
        }
        vault.buildCatalogue()
        assertEquals("the listing landed while the build's batch opened", true, landed > 0)
        assertEquals("A kept the listing's row and key", server.node(a).keyEpoch.toULong(), vault.nodes.row(vault.workspaceId, a)?.node?.keyEpoch)
        assertEquals("the file isn't filed under A's key before", emptyList<String>(), vault.listFromDevice(a)?.rows?.map { it.name })
        vault.whileBatchOpens = null
        vault.sync()
        assertEquals(listOf("inner.txt"), vault.listChildren(a).map { it.name })
    }

    /*
     * Folder A opened early from the device's copy. Another device gives A a new key after the build pulled the feed, and a
     * listing of the top folder from the server lands before the build hands its tree over, opening A's newer row under its
     * new key. The handoff must not take that for an older early copy and open the build's older row of A over it: what is
     * under A was opened against the key A keeps. Fails if the handoff replaces a newer held row with the build's copy.
     */
    @Test
    fun theHandoffKeepsARowNewerThanTheBuilds() {
        val a = server.folder(server.root, "A")
        server.file(a, "inner.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        var landed = 0
        vault.beforeHandoff = {
            if (landed++ == 0) {
                server.rekeyFolderAs(a)
                vault.list(server.root, fresh = true)
            }
        }
        vault.buildCatalogue()
        assertEquals("the listing landed before the handoff", 1, landed)
        assertEquals("A kept the listing's row and key", server.node(a).keyEpoch.toULong(), vault.nodes.row(vault.workspaceId, a)?.node?.keyEpoch)
        vault.beforeHandoff = null
        vault.sync()
        assertEquals(listOf("inner.txt"), vault.listChildren(a).map { it.name })
    }

    /*
     * Another device moves a file from A into B after the build filed it, and a listing of B from the server lands before
     * the build hands its tree over, so the row held is the listing's, in B. The handoff indexes it there: B lists it, and A
     * doesn't. Fails if the handoff files a row by where its batch found it, when the row held has moved since (it would
     * then be listed nowhere until the next sync).
     */
    @Test
    fun theHandoffIndexesARowMovedDuringTheBuildWhereItIsNow() {
        val a = server.folder(server.root, "A")
        val b = server.folder(server.root, "B")
        val file = server.file(a, "moved.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.beforeHandoff = {
            vault.beforeHandoff = null
            server.moveAs(file, b)
            vault.list(b, fresh = true)
        }
        vault.buildCatalogue()
        assertEquals("the row held is the listing's", b, vault.nodes.row(vault.workspaceId, file)?.node?.parentId)
        assertEquals(listOf("moved.txt"), names(vault, b))
        assertEquals(emptyList<String>(), names(vault, a))
    }

    /*
     * A move of a file from A into B lands while the build hands its tree over, after each row's parent was read for the
     * index. It waits for the index to be in place, then files itself there: B lists it, A doesn't. Fails if a row's change
     * can commit between the handoff's reading of parents and its putting the index in place.
     */
    @Test
    fun aMoveLandingDuringTheHandoffIsIndexedWhereItLands() {
        val a = server.folder(server.root, "A")
        val b = server.folder(server.root, "B")
        val file = server.file(a, "moved.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        var mover: Thread? = null
        vault.whileHandingOff = {
            vault.whileHandingOff = null
            mover = Thread { vault.move(file, b) }.also { it.start() }
            Thread.sleep(1_500)
        }
        vault.buildCatalogue()
        mover!!.join(10_000)
        assertEquals("the move went through", b, server.node(file).parentId)
        assertEquals(listOf("moved.txt"), names(vault, b))
        assertEquals(emptyList<String>(), names(vault, a))
    }

    /*
     * A rotation of folder A (a share revoked on this phone) is asked for, on another thread, while the build's batch holding
     * A and its file opens outside the vault's lock. The rotation gives A a fresh key and drops A's row, so nothing newer is
     * held in its place: were it to run then, the batch would open the feed's older row of A and file its key over the
     * rotation's. It waits for the batch (and the build) instead, and A ends with the key the server holds. Fails if a
     * rotation stages or commits keys while a batch is opening.
     */
    @Test
    fun aRotationWhileABatchOpensKeepsItsKey() {
        val a = server.folder(server.root, "A")
        server.file(a, "inner.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        val item = vault.resolve(a)
        var rotation: Thread? = null
        vault.whileBatchOpens = {
            if (rotation == null) {
                rotation = kotlin.concurrent.thread { vault.rotate(item) }
                // As long as a rotation that doesn't wait would take to land.
                rotation!!.join(2_000)
            }
        }
        vault.buildCatalogue()
        vault.whileBatchOpens = null
        rotation!!.join()
        assertTrue("A keeps the key the rotation gave it", server.keyOf(a).contentEquals(vault.nodes.key(vault.workspaceId, a)!!))
        vault.sync()
        assertEquals(listOf("inner.txt"), vault.listChildren(a).map { it.name })
    }

    /*
     * A listing asked for before the file changed elsewhere lands while the build's batch opens the file's newer row: it opens
     * the older row (and its key) where the vault held nothing. The batch must still file the newer row: an older one arriving
     * meanwhile is never a reason to leave it, or the feed moves past a change that was never filed. Fails if a batch keeps a
     * row older than its own because it arrived while the batch opened.
     */
    @Test
    fun anOlderRowListedWhileABatchOpensGivesWayToTheBatchs() {
        val a = server.folder(server.root, "A")
        val file = server.file(a, "old.txt", "1".toByteArray())
        val before = vault().also { it.buildCatalogue() }
        val older = before.nodes.row(before.workspaceId, file)!!.node.whole()
        server.renameAs(file, "new.txt")
        lastStart()
        val vault = vault()
        var landed = 0
        vault.whileBatchOpens = {
            if (landed++ == 0) {
                // The folder as the server has it, then the file as an answer asked for before the rename gave it.
                vault.list(server.root, fresh = true)
                vault.open(older, replace = true)
            }
        }
        vault.buildCatalogue()
        vault.whileBatchOpens = null
        assertEquals("the older row landed while the build's batch opened", 1, landed)
        assertEquals(listOf("new.txt"), vault.listChildren(a).map { it.name })
    }

    /*
     * An early open lands as the build hands the whole tree over: a folder asked for then, from a device's copy read before
     * the pull (an SQLite without JSON functions keeps the rows it read), opens a file the feed has just deleted. It must
     * not outlive the handoff. Fails if the eviction of deleted early rows runs outside the lock early opens take.
     */
    @Test
    fun aRowOpenedEarlyAsTheBuildHandsOverIsStillEvicted() {
        val folder = server.folder(server.root, "Folder")
        val gone = server.file(folder, "gone.txt", "1".toByteArray())
        server.file(folder, "other.txt", "2".toByteArray())
        lastStart()
        server.bury(gone)
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        val before = Mirror.shared(context).rows(server.workspace).associateBy { it.id }
        vault.catalogueDevice = DeviceTree(before.values.map(Mirror.Shape::of)) { ids -> ids.mapNotNull(before::get) }
        vault.beforeHandoff = { vault.beforeHandoff = null; vault.wantFolder(folder) }
        vault.buildCatalogue()
        assertNull("the deleted file isn't held", vault.item(gone))
        assertTrue(vault.catalogueAll().none { it.id == gone })
    }

    /*
     * Move to Trash and its Undo go as batches: from rows drawn from the device, with the feed out of reach, nothing is
     * sent, and each item fails as refused before sending. Fails if a batch acts on the device's rows before the feed.
     */
    @Test
    fun aBatchFromDeviceRowsWaitsForTheFeed() {
        val folder = server.folder(server.root, "Folder")
        val file = server.file(folder, "f.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.workspaceConfirmed = true
        vault.openFromDevice(server.root)
        names(vault, folder)
        server.dropReply = { _, path -> path.contains("changes") }
        val asked = server.requests.size
        val outcomes = kotlinx.coroutines.runBlocking { vault.trashMany(listOf(file)) }
        server.dropReply = null
        assertTrue(outcomes.single().exceptionOrNull() is NotCaughtUp)
        assertTrue("nothing trashed", server.requests.drop(asked).none { it.startsWith("POST") || it.startsWith("DELETE") })
        assertNull(server.node(file).trashedAt)
    }

    /*
     * The drive opened from the device with the feed out of reach, and another device renamed a file meanwhile. The first
     * write catches up first and files the rename; the next sync still names it, so the screens drawing the old name redraw.
     * Fails if the changes a write's preflight read are swallowed, which leaves the device's old rows on screen.
     */
    @Test
    fun aWritesPreflightLeavesItsChangesForTheNextSync() {
        val folder = server.folder(server.root, "Folder")
        val file = server.file(folder, "old.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.workspaceConfirmed = true
        vault.openFromDevice(server.root)
        server.dropReply = { _, path -> path.contains("changes") }
        assertEquals("built from the device alone", false, vault.buildCatalogue())
        server.dropReply = null
        server.renameAs(file, "new.txt")
        vault.createFolder(server.root, "New")
        val touched = vault.sync()
        assertTrue("the rename is named: $touched", touched != null && file in touched && folder in touched)
        assertEquals(listOf("new.txt"), names(vault, folder))
    }

    /*
     * A write's answer that comes after the app read what happened to the file since: moved and renamed by another device, it stays
     * as it is now; deleted for good, it stays gone. Fails if the late answer is filed over either: the feed is past them, and the
     * file would stand where it was until it changed again.
     */
    @Test
    fun aWritesLateAnswerNeverPutsTheFileBack() {
        val folder = server.folder(server.root, "Folder")
        val other = server.folder(server.root, "Other")
        val file = server.file(folder, "old.txt", "1".toByteArray())
        val vault = vault()
        vault.buildCatalogue()
        val then = vault.item(file)!!
        val answer = then.node.whole()
        val key = vault.nodes.key(then)!!
        fun late() = vault.adoptWritten(answer, key, then.metadata, vault.workspaceId, file)
        server.moveAs(file, other)
        server.renameAs(file, "new.txt")
        vault.sync()
        assertEquals("new.txt", late().name)
        assertEquals(emptyList<String>() to listOf("new.txt"), names(vault, folder) to names(vault, other))
        server.bury(file)
        vault.sync()
        late()
        assertNull(vault.item(file))
        assertEquals(emptyList<String>() to emptyList<String>(), names(vault, folder) to names(vault, other))
    }

    /*
     * As above, but the screen that asked goes away before it redraws (the app sent to the back mid-sync): the next sync
     * names the rename again, and only one whose redraw finished takes it off what is owed. Fails if owed changes are let go
     * of as a sync hands them out, before anything has drawn them.
     */
    @Test
    fun aPreflightsChangesStayOwedUntilRedrawn() {
        val folder = server.folder(server.root, "Folder")
        val file = server.file(folder, "old.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.workspaceConfirmed = true
        vault.openFromDevice(server.root)
        server.dropReply = { _, path -> path.contains("changes") }
        vault.buildCatalogue()
        server.dropReply = null
        server.renameAs(file, "new.txt")
        vault.createFolder(server.root, "New")
        val owed = vault.owedNow()
        assertTrue("named, its redraw then cancelled", file in vault.sync().orEmpty())
        assertTrue("named again", file in vault.sync().orEmpty())
        vault.redrawn(owed)
        assertTrue("redrawn, owed no more", file !in vault.sync().orEmpty())
    }

    /*
     * The session ends as a write asks for the server's workspace, and as it asks for the feed: the write ends as that, with
     * nothing sent. Fails if it is said as a write refused for now, which puts words over the sign-in screen.
     */
    @Test
    fun aWriteTheSessionEndsUnderEndsAsThat() {
        val folder = server.folder(server.root, "Folder")
        lastStart()
        for (asks in listOf("drive/workspace", "changes")) {
            val vault = vault().also { it.savedWorkspaceFirst = true }
            assertNotNull(vault.loadSavedWorkspace())
            if (asks == "changes") { vault.workspaceConfirmed = true; vault.openFromDevice(server.root) }
            val sent = server.requests.size
            var closed = false
            server.beforeAnswer = { _, path -> if (path.endsWith(asks)) { closed = true; vault.close() } }
            val ended = runCatching { vault.createFolder(folder, "New") }.exceptionOrNull()
            server.beforeAnswer = null
            assertTrue("the session never ended at $asks", closed)
            assertTrue("$asks: $ended", ended is com.hushos.app.data.vault.SessionEnded)
            assertTrue("$asks: something was sent", server.requests.drop(sent).none { it.startsWith("POST") })
        }
    }

    /*
     * The workspace saved on the phone draws the drive, but a write needs the server's: its grant may be one a key change
     * replaced. With the server out of reach, a new folder is refused before anything is sent, as refused, not as a
     * request that may have landed. Fails if a write goes out under the saved workspace alone.
     */
    @Test
    fun aWriteNeedsTheServersWorkspaceNotTheSavedOne() {
        lastStart()
        val vault = vault().also { it.savedWorkspaceFirst = true }
        assertNotNull(vault.loadSavedWorkspace())
        vault.earlyAtHead = true
        server.dropReply = { _, path -> path == "drive/workspace" }
        val asked = server.requests.size
        val refused = runCatching { vault.createFolder(server.root, "New") }.exceptionOrNull()
        server.dropReply = null
        assertTrue("refused before sending: $refused", refused is NotCaughtUp)
        // Only the workspace asked for (the connection retries a dropped GET once), and nothing written.
        val sent = server.requests.drop(asked)
        assertTrue("$sent", sent.isNotEmpty() && sent.all { it == "GET /api/drive/workspace" })
        vault.createFolder(server.root, "New")
        assertTrue(server.children(server.root).any { server.record(it.id).name == "New" })
    }

    /*
     * As the handoff test above, but the feed's newer row doesn't open here (damaged): the build files it as unread, and an
     * early open landing late opens the device's older, readable copy. The handoff puts back the build's word. Fails if
     * a late early open revives an older row over one the build found unreadable.
     */
    @Test
    fun aLateEarlyOpenDoesNotReviveARowTheBuildCouldNotRead() {
        val folder = server.folder(server.root, "Folder")
        val damaged = server.file(folder, "damaged.txt", "1".toByteArray())
        lastStart()
        server.damage(damaged)
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.openFromDevice(server.root)
        val before = Mirror.shared(context).rows(server.workspace).associateBy { it.id }
        vault.catalogueDevice = DeviceTree(before.values.map(Mirror.Shape::of)) { ids -> ids.mapNotNull(before::get) }
        vault.beforeHandoff = { vault.beforeHandoff = null; vault.wantFolder(folder) }
        vault.buildCatalogue()
        assertNull("the row the build couldn't open isn't answered by the older copy", vault.item(damaged))
        assertEquals(listOf(damaged), vault.catalogueUnread(folder).map { it.id })
    }

    /*
     * The session ends while a Move to Trash from device rows checks the feed first: the batch says so per item, as any
     * batch's 401, and throws nothing (thrown, it would end the app). Fails if the preflight's 401 escapes the batch.
     */
    @Test
    fun aBatchWhosePreflightMeetsA401SaysSoPerItem() {
        val folder = server.folder(server.root, "Folder")
        val file = server.file(folder, "f.txt", "1".toByteArray())
        lastStart()
        val vault = vault()
        vault.loadSavedWorkspace()
        vault.workspaceConfirmed = true
        vault.openFromDevice(server.root)
        server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == "changes") 401 to org.json.JSONObject().put("message", "Sign in") else null }
        val outcomes = try {
            kotlinx.coroutines.runBlocking { vault.trashMany(listOf(file)) }
        } finally {
            server.extraRoutes = null
        }
        assertTrue(outcomes.single().exceptionOrNull() is NotAuthenticated)
        assertNull(server.node(file).trashedAt)
    }

    private fun said(status: Int, code: String? = null, message: String = "No") =
        status to org.json.JSONObject().put("message", message).apply { if (code != null) put("code", code) }

    /* `ask`'s requests ("workspace" or "changes", the feed's) answered with `answer`; null is no answer at all. */
    private fun answering(ask: String, answer: Pair<Int, org.json.JSONObject>?) {
        if (answer == null) server.beforeAnswer = { _, path -> if (path.endsWith("/$ask")) throw java.io.IOException("cut off") }
        else server.extraRoutes = { _, segments, _, _ -> if (segments.lastOrNull() == ask) answer else null }
    }

    private fun answeringAgain() { server.beforeAnswer = null; server.extraRoutes = null }

    private fun document() = Mirror.shared(context).document("workspace:${server.userId}")

    private fun oneFolder() { server.file(server.folder(server.root, "Folder"), "inside.txt", "1".toByteArray()) }

    /* A start drawn from the device's copy; what the server says of the drive comes next. */
    private fun drawn(): Vault {
        freshMirror()
        lastStart()
        val vault = vault()
        vault.savedWorkspaceFirst = true
        assertNotNull(vault.loadSavedWorkspace())
        assertTrue(vault.openFromDevice(server.root))
        assertEquals(listOf("Folder"), names(vault, server.root))
        return vault
    }

    /* Asks the server for what `ask` names, as a start does: the workspace after the saved one, or the feed. */
    private fun asking(vault: Vault, ask: String): Throwable? =
        runCatching { if (ask == "workspace") vault.refreshWorkspace() else vault.buildCatalogue() }.exceptionOrNull()

    /*
     * The server refuses the drive after the device drew it: the workspace, a workspace without this account's key, or the
     * feed. The copy is off the disk by the time the screens are told, nothing of it is left in the vault, and a next start
     * without a network has nothing to draw. Fails if the disk keeps the copy, or if the vault still answers from its rows.
     */
    @Test
    fun aDriveTheServerRefusesTakesTheCopyAway() {
        oneFolder()
        val keyless = 200 to org.json.JSONObject().put("workspaceId", server.workspace).put("changeSeq", 1).put("grant", org.json.JSONObject.NULL)
        for ((ask, answer) in listOf("workspace" to said(404, "not-found"), "workspace" to keyless, "changes" to said(404, "not-found"))) {
            val which = "$ask ${answer.first}"
            val vault = drawn()
            val told = ArrayList<String>()
            vault.onDriveRefused = { id, items ->
                told.add(id)
                assertNull("$which: on disk when the screens were told", document())
                assertTrue("$which: its items named", server.root in items)
            }
            answering(ask, answer)
            assertTrue("$which: refused", asking(vault, ask)?.let(::refusesDrive) == true)
            assertEquals("$which: told once", listOf(server.workspace), told)
            assertEquals("$which: rows on disk", 0 to 0, Mirror.shared(context).rows(server.workspace).size to Mirror.shared(context).cursor(server.workspace))
            assertEquals("$which: rows in the vault", 0, vault.nodes.rowsIn(server.workspace).size)
            assertNull("$which: still answers", vault.listFromDevice(server.root))
            answeringAgain()

            answering("workspace", null)
            val next = vault()
            next.savedWorkspaceFirst = true
            assertNull("$which: the next start, offline", next.loadSavedWorkspace())
            assertTrue(runCatching { next.buildCatalogue() }.exceptionOrNull() is Unreachable)
            answeringAgain()

            // The server has it again: the same vault opens it, whole.
            vault.onDriveRefused = null
            assertTrue(vault.buildCatalogue())
            assertTrue("$which: open again", "Folder" in names(vault, server.root).orEmpty())
        }
    }

    /*
     * Anything but the server's own refusal takes nothing: no answer, the server's errors, an ended session, a second step
     * that is due (`forbidden`, as every 403 of a Drive route), an app too old, a proxy's page, a manager's pause. The copy
     * stays on the disk and the device goes on answering from it. Fails if any of these is taken for a refusal.
     */
    @Test
    fun anAnswerThatIsNoRefusalLeavesTheCopy() {
        oneFolder()
        val answers = listOf(null, said(500), said(503), said(401, "signed-out"), said(426, "outdated"), said(404), said(403), said(410), said(403, "held"),
            said(403, "forbidden", "This needs your second step."))
        for (ask in listOf("workspace", "changes")) for (answer in answers) {
            val which = "$ask ${answer?.first} ${answer?.second?.optString("code")}"
            val vault = drawn()
            val rows = Mirror.shared(context).rows(server.workspace).size
            vault.onDriveRefused = { _, _ -> throw AssertionError("$which: taken for a refusal") }
            answering(ask, answer)
            asking(vault, ask)
            assertNotNull("$which: the workspace on disk", document())
            assertEquals("$which: the rows on disk", rows, Mirror.shared(context).rows(server.workspace).size)
            assertEquals("$which: on screen", listOf("Folder"), names(vault, server.root))
            answeringAgain()
        }
    }

    /*
     * A page of the feed is on its way when another of the phone's vaults (Files', an upload's) hears the refusal: the page
     * isn't written over the copy that has just gone, and the build ends with that refusal. Fails if the page lands.
     */
    @Test
    fun aPageOutWhenTheDriveIsRefusedIsNotWrittenBack() {
        oneFolder()
        val vault = drawn()
        val other = vault()
        other.loadWorkspace()
        server.beforeAnswer = { _, path ->
            if (path.endsWith("/changes")) {
                server.beforeAnswer = null
                answering("workspace", said(404, "not-found"))
                runCatching { other.refreshWorkspace() }
            }
        }
        assertTrue(refusesDrive(runCatching { vault.buildCatalogue() }.exceptionOrNull()!!))
        assertEquals(emptyList<String>(), Mirror.shared(context).workspaces())
        assertNull(document())
        assertEquals(0, vault.nodes.rowsIn(server.workspace).size)
        answeringAgain()
    }

    /*
     * The workspace is on its way when another vault hears the refusal: its answer, from before, isn't saved over the copy
     * that has just gone, whether a screen's vault asked again, a vault opened on it, or it was asked once the top folder was
     * made. Fails if a next start without a network opens the drive from it.
     */
    @Test
    fun aWorkspaceAnsweredBeforeTheRefusalIsNotSavedAfterIt() {
        oneFolder()
        for (which in listOf("asked again", "opening", "top folder made")) {
            val drawn = drawn()
            val other = vault()
            other.loadWorkspace()
            val vault = if (which == "asked again") drawn else vault()
            val whole = drawn.api.workspaceJson()
            // Before its top folder is made the drive has none; the requests that make it are answered here.
            val making = which == "top folder made"
            var asks = 0
            server.extraRoutes = { method, segments, _, _ ->
                when {
                    !making -> null
                    segments.lastOrNull() == "workspace" && asks == 1 -> 200 to org.json.JSONObject(whole.toString()).put("root", org.json.JSONObject.NULL)
                    segments.lastOrNull() == "epochs" -> 200 to org.json.JSONObject().put("from", 1)
                    method == "POST" -> 200 to org.json.JSONObject().put("root", whole.getJSONObject("root"))
                    else -> null
                }
            }
            val routes = server.extraRoutes
            server.beforeAnswer = { _, path ->
                if (path.endsWith("/workspace") && ++asks == (if (making) 2 else 1)) {
                    server.beforeAnswer = null
                    answering("changes", said(404, "not-found"))
                    assertTrue(refusesDrive(asking(other, "changes")!!))
                    server.extraRoutes = routes
                }
            }
            val error = runCatching { if (which == "asked again") vault.refreshWorkspace() else vault.loadWorkspace() }.exceptionOrNull()
            assertTrue("$which: $error", error != null && refusesDrive(error))
            assertNull("$which: saved after the refusal", document())
            answeringAgain()
        }
    }

    /*
     * The top folder is first made as the server stops serving this account a key: that workspace isn't saved either. Fails if
     * the read after the folder was made is kept unlooked at.
     */
    @Test
    fun aWorkspaceWithoutAKeyIsNotSavedOnceTheTopFolderIsMade() {
        freshMirror()
        val whole = vault().api.workspaceJson()
        var asks = 0
        server.extraRoutes = { method, segments, _, _ ->
            when {
                segments.lastOrNull() == "workspace" -> 200 to org.json.JSONObject(whole.toString()).put(if (asks++ == 0) "root" else "grant", org.json.JSONObject.NULL)
                segments.lastOrNull() == "epochs" -> 200 to org.json.JSONObject().put("from", 1)
                method == "POST" -> 200 to org.json.JSONObject().put("root", whole.getJSONObject("root"))
                else -> null
            }
        }
        val error = runCatching { vault().loadWorkspace() }.exceptionOrNull()
        assertTrue("$error", error != null && refusesDrive(error))
        assertEquals("the folder was made, then the workspace read", 2, asks)
        assertNull(document())
        answeringAgain()
    }

    /*
     * Recent asks for the feed itself while no catalogue is built (the Files app's vault): a refusal it hears takes the copy
     * too. Fails if only the workspace's read and a sync do.
     */
    @Test
    fun aRefusalRecentHearsTakesTheCopy() {
        oneFolder()
        drawn()
        val vault = vault()
        vault.loadWorkspace()
        answering("changes", said(404, "not-found"))
        assertTrue(refusesDrive(runCatching { vault.recents() }.exceptionOrNull()!!))
        assertNull(document())
        assertEquals(0, Mirror.shared(context).rows(server.workspace).size)
        answeringAgain()
    }

    /*
     * Recent is listing its folders when another vault hears the refusal: it ends with that refusal. Fails if it answers, which
     * Home then shows as a drive with nothing recent in it.
     */
    @Test
    fun aRecentOutWhenTheDriveIsRefusedAnswersNothing() {
        oneFolder()
        drawn()
        val vault = vault()
        assertTrue(vault.recents().rows.isNotEmpty())
        val other = vault()
        other.loadWorkspace()
        server.beforeAnswer = { _, path ->
            if (path.endsWith("/children")) {
                server.beforeAnswer = null
                answering("workspace", said(404, "not-found"))
                runCatching { other.refreshWorkspace() }
            }
        }
        val error = runCatching { vault.recents() }.exceptionOrNull()
        assertTrue("$error", error != null && refusesDrive(error))
        answeringAgain()
    }

    /*
     * An editor is open when the drive is refused: what is typed after it is still kept as a draft, and read back by the next
     * start, which has no key of the drive. Fails if a draft needs anything the refusal took.
     */
    @Test
    fun anOpenEditorsTextIsKeptAfterTheRefusal() {
        val file = server.file(server.root, "note.txt", "1".toByteArray())
        freshMirror()
        lastStart()
        val vault = vault()
        vault.buildCatalogue()
        val opened = vault.item(file)!!
        val drafts = DraftStore(java.io.File(context.noBackupFilesDir, "refused-drafts"))
        answering("workspace", said(404, "not-found"))
        assertTrue(refusesDrive(asking(vault, "workspace")!!))
        assertNull(vault.item(file))
        val typed = Draft(
            DraftFrame(opened.node.currentVersion!!.id, TextFormat(TextEncoding.UTF8, LineEnding.LF, false), System.currentTimeMillis().toULong()),
            "typed after", DraftSelection(0u, 0u), opened.node.currentVersion!!.id,
        )
        assertTrue(vault.writeDraft(drafts, typed, opened))
        assertEquals("typed after", vault().readDraft(drafts, opened).draft?.text)
        answeringAgain()
    }

    /*
     * The refusal comes while a build has opened the whole tree and is about to put it in place: it doesn't become ready with
     * the drive's rows, and nothing it opened stays. Fails if the build answers after the refusal.
     */
    @Test
    fun aBuildUnderWayWhenTheDriveIsRefusedIsNotPutInPlace() {
        oneFolder()
        val vault = drawn()
        vault.beforeHandoff = {
            answering("workspace", said(404, "not-found"))
            assertTrue(refusesDrive(runCatching { vault.refreshWorkspace() }.exceptionOrNull()!!))
        }
        assertTrue(refusesDrive(runCatching { vault.buildCatalogue() }.exceptionOrNull()!!))
        assertEquals(CatalogueState.FAILED, vault.catalogueState)
        assertEquals(0, vault.nodes.rowsIn(server.workspace).size)
        assertNull("the rows it opened are named by no folder", vault.catalogueChildren[server.root])
        answeringAgain()
    }

    /*
     * The disk fails as the refused copy is taken off it: this run draws nothing from it, and it goes as soon as the disk
     * lets it. Fails if a copy the server refused is read again because the first try failed.
     */
    @Test
    fun aCopyTheDiskHeldOnToGoesBeforeItIsReadAgain() {
        oneFolder()
        val vault = drawn()
        fun disk(sql: String) = android.database.sqlite.SQLiteDatabase.openDatabase(context.getDatabasePath("mirror.db").path, null, android.database.sqlite.SQLiteDatabase.OPEN_READWRITE).use { it.execSQL(sql) }
        disk("CREATE TRIGGER held BEFORE DELETE ON nodes BEGIN SELECT RAISE(ABORT, 'held'); END")
        answering("workspace", said(404, "not-found"))
        assertTrue(refusesDrive(asking(vault, "workspace")!!))
        assertNotNull("all of it or none", document())
        assertNull("not read again", vault.loadSavedWorkspace())
        disk("DROP TRIGGER held")
        assertNull(vault.loadSavedWorkspace())
        assertNull(document())
        assertEquals(0, Mirror.shared(context).rows(server.workspace).size)
        answeringAgain()
    }

    /*
     * The thumbnails and the tags kept of a refused drive go with its rows; what is kept of a family's folder stays, and an
     * answer asked for before the refusal isn't kept after it. Fails if either is left behind, or the family's goes too.
     */
    @Test
    fun thumbnailsAndTagsGoWithARefusedDrive() {
        oneFolder()
        drawn()
        val mirror = Mirror.shared(context)
        val pictures = ThumbnailStore.shared(context)
        val since = mirror.refusals
        pictures.keep("own", server.workspace, byteArrayOf(1))
        pictures.keep("family", "a family's", byteArrayOf(2))
        mirror.putDocument(Mirror.tagsKey(server.workspace), "own")
        mirror.putDocument(Mirror.tagsKey("a family's"), "family")
        mirror.forgetDrive(server.workspace, "workspace:${server.userId}", NotFound("refused", said = true), pictures)
        assertNull(pictures.sealed("own"))
        assertNull(mirror.document(Mirror.tagsKey(server.workspace)))
        assertNotNull(pictures.sealed("family"))
        assertNotNull(mirror.document(Mirror.tagsKey("a family's")))
        assertTrue(runCatching { mirror.putDocument(Mirror.tagsKey(server.workspace), "late", since) }.isFailure)
        assertNull(mirror.document(Mirror.tagsKey(server.workspace)))
    }

    /*
     * The drive is refused while a picture of it is on its way, and the pictures' file doesn't let go of the others. Fails if
     * the one on its way is kept or shown, if the rows go though the pictures stayed, or if they stay once it is tried again.
     */
    @Test
    fun aPictureStillOnItsWayWhenTheDriveIsRefusedIsNeitherKeptNorShown() {
        val photo = server.file(server.root, "Dunes.jpg", ByteArray(2000) { it.toByte() }, mime = "image/jpeg", thumbnail = ByteArray(600) { (it % 199).toByte() })
        oneFolder()
        // An earlier test's is still open, on a file of its own.
        ThumbnailStore.reopen(context)
        val vault = vault()
        val versionId = vault.listChildren(server.root).single { it.id == photo }.node.currentVersion!!.id
        val mirror = Mirror.shared(context)
        val pictures = ThumbnailStore.shared(context)
        pictures.keep("other", server.workspace, byteArrayOf(1))
        val key = "workspace:${server.userId}"
        assertNotNull(mirror.document(key))
        fun aside(sql: String) = android.database.sqlite.SQLiteDatabase.openDatabase(context.getDatabasePath(ThumbnailStore.NAME).path, null, android.database.sqlite.SQLiteDatabase.OPEN_READWRITE).use { it.execSQL(sql) }
        aside("CREATE TRIGGER stuck BEFORE DELETE ON sealed BEGIN SELECT RAISE(ABORT, 'stuck'); END")
        fun refuse() = runCatching { mirror.forgetDrive(null, key, NotFound("refused", said = true), pictures) }
        server.beforeAnswer = { _, path -> if (path.startsWith("/store/objects/")) assertTrue(refuse().isFailure) }
        val late = runCatching { vault.thumbnail(photo) }
        assertEquals("refused: $late", "refused", late.exceptionOrNull()?.message)
        assertNull(pictures.sealed(versionId))
        assertNotNull("whose the pictures are, for the next try", mirror.document(key))
        assertNotNull(pictures.sealed("other"))
        aside("DROP TRIGGER stuck")
        assertTrue(refuse().isSuccess)
        assertNull(pictures.sealed("other"))
        assertNull(mirror.document(key))
    }

    /*
     * The app's vault and the one Files uses, of one session in one process: a drive of thousands of files fits in the phone's
     * memory once, not twice. So both hold the same object for a row, after both opened it, and build one after the other.
     * Fails if the second keeps its own, or if it goes by the first one's row where the server's has changed or doesn't open.
     */
    @Test
    fun theVaultsOfASessionHoldARowOnce() {
        val folder = server.folder(server.root, "Trips")
        val same = server.file(folder, "same.txt", "1".toByteArray())
        val renamed = server.file(folder, "before.txt", "2".toByteArray())
        val damaged = server.file(folder, "damaged.txt", "3".toByteArray())
        val (app, files) = vault() to vault()
        app.whileBatchOpens = {
            app.whileBatchOpens = null
            val second = Thread { files.buildCatalogue() }.apply { start() }
            second.join(500)
            assertEquals("waits for the first one's build", CatalogueState.IDLE, files.catalogueState)
        }
        app.buildCatalogue()
        files.buildCatalogue()
        for (id in listOf(folder, same, renamed, damaged)) {
            assertNotNull(app.item(id))
            assertSame(app.item(id), files.item(id))
        }

        server.renameAs(renamed, "after.txt")
        server.damage(damaged)
        files.sync()
        assertEquals(listOf("after.txt", "same.txt"), names(files, folder))
        assertEquals(listOf("before.txt", "damaged.txt", "same.txt"), app.catalogueChildren(folder)?.map { it.name })
        val job = vault()
        job.buildCatalogue()
        assertEquals("what the app holds of it is no answer", listOf("after.txt", "same.txt"), names(job, folder))
        assertSame(files.item(renamed), job.item(renamed))
        app.sync()
        assertSame(files.item(renamed), app.item(renamed))
    }
}
