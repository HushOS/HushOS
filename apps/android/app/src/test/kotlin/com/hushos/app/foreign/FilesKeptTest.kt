package com.hushos.app.foreign

import android.content.pm.ProviderInfo
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract.Document
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.KeptLists
import com.hushos.app.data.drive.KeptRemovals
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Silence
import com.hushos.app.data.drive.StandingNoes
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.keepReadable
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.WriteBacks
import com.hushos.app.data.vault.Vault
import com.hushos.app.files.HushOSDocumentsProvider
import com.hushos.app.files.WithoutAnswer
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
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.io.FileNotFoundException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/*
 * A file of this account's drive whose bytes are on this phone, kept or read before, as another app opens it: the server is asked
 * first, its no decides, and without an answer it opens only as the server last said it is. A family's are in ProviderFamiliesTest,
 * what is noted in ItemsSaidTest; the iPhone's cases are the same (FilesKeptTests).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FilesKeptTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private lateinit var folder: String
    private lateinit var kept: String
    /* Read by another app before, and not kept. */
    private lateinit var read: String
    private lateinit var provider: HushOSDocumentsProvider

    @Before
    fun signIn() {
        freshMirror()
        LiveVaults.app = null
        KeptRemovals.clear()
        KeptLists.clear()
        Silence.over()
        StandingNoes.clear()
        FamilyFixture.signIn(server, "files-kept-test")
        assertTrue(AccountStore.of(app).adopt(Shared.session(app)!!.userId))
        folder = server.folder(server.root, "Trips")
        kept = server.file(folder, "Kept.txt", "kept".toByteArray())
        read = server.file(folder, "Read.txt", "read".toByteArray())
        val phone = vault()
        keepReadable(app, phone.resolve(kept), "kept".toByteArray())
        phone.sealKept()
        assertTrue(Offline.entries(app).single().sealed)
        provider = provider()
        assertEquals("read", open(read))
    }

    @After
    fun close() {
        LiveVaults.app = null
        KeptRemovals.clear()
        KeptLists.clear()
        Silence.over()
        StandingNoes.clear()
        Reservations.forgetHeld()
        File(app.cacheDir, "files").deleteRecursively()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun vault() = Vault(app, DriveApi(Shared.session(app)!!)).also { it.buildCatalogue() }

    private fun provider(): HushOSDocumentsProvider {
        val info = ProviderInfo().apply {
            authority = "${app.packageName}.documents"
            exported = true
            grantUriPermissions = true
            readPermission = android.Manifest.permission.MANAGE_DOCUMENTS
            writePermission = android.Manifest.permission.MANAGE_DOCUMENTS
        }
        return Robolectric.buildContentProvider(HushOSDocumentsProvider::class.java).create(info).get()
    }

    /* The next process: nothing in memory, all of the disk. */
    private fun restart() {
        LiveVaults.app = null
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        KeptRemovals.clear()
        KeptLists.clear()
        Silence.over()
        StandingNoes.clear()
        provider = provider()
    }

    private fun open(id: String, mode: String = "r"): String =
        ParcelFileDescriptor.AutoCloseInputStream(provider.openDocument(id, mode, null)).use { it.readBytes().decodeToString() }

    private fun shut(what: String, id: String) { assertThrows("$what: it opened", Exception::class.java) { open(id) } }
    private fun offline() { server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") } }
    private fun online() { server.beforeAnswer = null; server.falseReply = null; Silence.over() }
    private fun words(code: String?) = JSONObject().put("message", "No.").apply { code?.let { put("code", it) } }
    private val both get() = listOf(kept to "kept", read to "read")
    private fun version(id: String) = server.node(id).version!!.id

    /* The server is asked for the very version, and only the bytes come from this phone. Fails if a copy here opens on the look at the drive alone. */
    @Test
    fun theServerIsAskedForAFileThatIsHere() {
        for ((id, text) in both) {
            val before = server.requests.size
            assertEquals(text, open(id))
            val asked = server.requests.drop(before)
            assertEquals("asked for the version", 1, asked.count { it.endsWith("/versions/${version(id)}/url") })
            assertTrue("asked what changed", asked.any { it.endsWith("/changes") })
            assertFalse("downloaded again", asked.any { "/store/" in it })
        }
    }

    /* Every answer but a yes is a no, whichever request it comes to, whatever its number; and every silence is one. */
    @Test
    fun onlyNoAnswerOpensACopy() {
        for (route in listOf("/url", "/changes")) for ((id, text) in both) {
            fun says(status: Int, reply: JSONObject) { online(); server.falseReply = { _, path -> if (path.endsWith(route)) status to reply else null } }
            for (status in listOf(408, 429, 500, 502, 503, 504)) {
                says(status, words("busy"))
                assertEquals("$route $status", text, open(id))
            }
            says(404, JSONObject())
            assertEquals("$route: a page of something in between", text, open(id))
            for ((status, code) in listOf(403 to "forbidden", 404 to "not-found", 409 to "conflict", 410 to "gone", 418 to "new-to-this-app", 423 to "locked", 426 to "upgrade", 501 to "unsupported")) {
                says(status, words(code))
                shut("$route $status", id)
                online()
                assertEquals("asked again: $route $status", text, open(id))
            }
        }
        for ((id, text) in both) {
            offline()
            assertEquals("no connection", text, open(id))
            restart()
            assertEquals("no connection, in the next process", text, open(id))
            online()
        }
    }

    /* A no is remembered: later, without an answer, the copy stays shut, until the server says it is there again. */
    @Test
    fun aNoStandsUntilTheServerSaysOtherwise() {
        for ((id, text) in both) for ((status, code) in listOf(403 to "forbidden", 404 to "not-found", 410 to "gone")) {
            server.falseReply = { _, path -> if (path.endsWith("/url")) status to words(code) else null }
            shut("$status", id)
            offline()
            shut("offline after $status", id)
            restart()
            shut("offline after $status, in the next process", id)
            online()
            assertEquals(text, open(id))
            offline()
            assertEquals("offline once it was given again", text, open(id))
            online()
        }
    }

    /* In the Trash, itself or with a folder above it: nothing opens, with an answer and without one since. Put back, it does. */
    @Test
    fun aFileInTheTrashIsNotOpened() {
        for ((id, text) in both) for (gone in listOf(id, folder)) {
            server.trash(gone)
            shut("in the Trash", id)
            offline()
            shut("in the Trash, offline", id)
            restart()
            shut("in the Trash, in the next process", id)
            online()
            server.putBack(gone)
            assertEquals(text, open(id))
            offline()
            assertEquals("put back, offline", text, open(id))
            online()
        }
        server.bury(kept)
        shut("deleted", kept)
        offline()
        shut("deleted, offline", kept)
    }

    /*
     * The app was refused what all files of the drive wait for: a copy doesn't open where nobody answers since, until that very
     * question has its answer. In the next process it isn't known any more.
     */
    @Test
    fun aNoToAllFilesStandsUntilItsAnswer() {
        val phone = vault()
        val feed: () -> Unit = { phone.api.changes(server.workspace, 0, 500) }
        val drive: () -> Unit = { phone.api.workspaceJson() }
        for ((route, ask) in listOf("/changes" to feed, "drive/workspace" to drive)) for ((status, code) in listOf(423 to "locked", 501 to "unsupported", 426 to "unsupported")) {
            fun refuse() {
                server.falseReply = { _, path -> if (path.endsWith(route)) status to words(code) else null }
                assertTrue(runCatching(ask).isFailure)
                server.falseReply = null
            }
            refuse()
            offline()
            for ((id, _) in both) shut("$route $status", id)
            online()
            phone.api.versionUrl(version(kept), server.workspace)
            offline()
            for ((id, _) in both) shut("$route $status, and another question answered", id)
            online()
            // An answer that isn't what was asked for, whatever fields it has.
            server.falseReply = { _, path -> if (path.endsWith(route)) 200 to JSONObject().put("workspaceId", server.workspace).put("grant", JSONObject()).put("changes", org.json.JSONArray().put(JSONObject()))
                .put("nextCursor", 1).put("hasMore", false).put("resync", false) else null }
            runCatching(ask)
            offline()
            for ((id, _) in both) shut("$route $status, and an answer nothing can be made of", id)
            online()
            ask()
            offline()
            for ((id, text) in both) assertEquals("$route answered", text, open(id))
            online()
            refuse()
            offline()
            restart()
            for ((id, text) in both) assertEquals("$route $status, in the next process", text, open(id))
            online()
        }
    }

    /* A 426 to one thing shuts every copy at once, for as long as the server hasn't said that it serves this version. */
    @Test
    fun aRefusedVersionOfTheAppShutsEveryCopy() {
        val phone = vault()
        fun refuse() {
            server.falseReply = { _, path -> if (path.endsWith("/url")) 426 to words("unsupported") else null }
            assertThrows(Exception::class.java) { phone.api.versionUrl(java.util.UUID.randomUUID().toString(), server.workspace) }
            server.falseReply = null
        }
        server.beforeAnswer = { _, path -> if (path.endsWith("/workspace")) throw java.io.IOException("no answer") }
        refuse()
        offline()
        for ((id, _) in both) shut("not looked into", id)
        online()
        refuse()
        offline()
        for ((id, text) in both) assertEquals("the server serves this version", text, open(id))
        online()
    }

    /* Refused while the copy was being got ready: it isn't handed over. */
    @Test
    fun aCopyReadyByThenIsJudgedAgain() {
        val phone = vault()
        for ((id, _) in both) {
            val ready = WithoutAnswer.copy(phone, server.workspace, id, null)!!
            assertNotNull(WithoutAnswer.file(phone, ready))
            server.falseReply = { _, path -> if (path.endsWith("/url")) 403 to words("forbidden") else null }
            assertThrows(Exception::class.java) { phone.api.versionUrl(version(id), server.workspace) }
            server.falseReply = null
            assertNull(id, WithoutAnswer.file(phone, ready))
        }
    }

    /* What the app itself was told is known to Files, in the next process too: a folder listed without the file, and the feed that has it elsewhere. */
    @Test
    fun whatTheAppWasToldCountsInFiles() {
        // The app's vault, still opening: it asks for the folder itself.
        fun listed() = Vault(app, DriveApi(Shared.session(app)!!)).listChildren(folder)
        server.trash(kept)
        listed()
        offline()
        shut("missing from its folder", kept)
        assertEquals("read", open(read))
        restart()
        shut("missing from its folder, in the next process", kept)
        online()
        server.putBack(kept)
        assertEquals("kept", open(kept))
        // Moved: it isn't where it was, and it is where the feed puts it.
        server.moveAs(kept, server.root)
        vault()
        listed()
        offline()
        assertEquals("moved elsewhere", "kept", open(kept))
        online()
    }

    /* A newer version there: with an answer it is that one, and without one none, once this phone has heard of it. */
    @Test
    fun aNewerVersionIsNeverPassedOverForTheOneHere() {
        for ((id, text) in both) {
            server.newVersion(id, "newer".toByteArray())
            offline()
            assertEquals("nobody told this phone", text, open(id))
            online()
            assertEquals("newer", open(id))
            offline()
            assertEquals("what was fetched just now is the current one", "newer", open(id))
            online()
            server.newVersion(id, "newest".toByteArray())
            vault()
            offline()
            shut("a version this phone heard of and doesn't have", id)
            online()
            assertEquals("newest", open(id))
        }
    }

    /* The server doesn't answer: one file waits for it, the next ones don't, and once it answers it is asked again. */
    @Test
    fun aServerThatDoesNotAnswerIsNotWaitedForLong() {
        val hang = CountDownLatch(1)
        provider.answerWaitMs = 1_000
        server.beforeAnswer = { _, _ -> hang.await(60, TimeUnit.SECONDS) }
        try {
            fun took(id: String, text: String): Long = System.nanoTime().let { from -> assertEquals(text, open(id)); (System.nanoTime() - from) / 1_000_000 }
            val first = took(kept, "kept")
            assertTrue("waited $first ms", first in 900..8_000)
            val next = took(read, "read")
            assertTrue("waited again, $next ms", next < 900)
        } finally { hang.countDown() }
        online()
        val before = server.requests.size
        assertEquals("kept", open(kept))
        assertTrue(server.requests.drop(before).any { it.endsWith("/url") })
    }

    /* A file nothing opens without the server isn't cut short: it takes as long as it takes. */
    @Test
    fun aFileThatIsntHereIsWaitedFor() {
        val other = server.file(folder, "Other.txt", "other".toByteArray())
        provider.answerWaitMs = 50
        server.beforeAnswer = { _, path -> if ("/store/" !in path) Thread.sleep(300) }
        assertEquals("other", open(other))
        assertEquals("one that is here opens by what the phone was told", "kept", open(kept))
        online()
    }

    /*
     * The file changed right after this phone read what changed: the server still gives the address of the version that is here, and
     * says with it what the file is by now. Then it is read anew, or not at all.
     */
    @Test
    fun theAddressSaysWhatTheFileIsByNow() {
        fun meanwhile(change: () -> Unit) {
            val once = java.util.concurrent.atomic.AtomicBoolean()
            server.beforeAnswer = { _, path -> if (path.endsWith("/url") && once.compareAndSet(false, true)) change() }
        }
        val old = server.folder(server.root, "Old")
        server.trash(old)
        for ((id, text) in both) {
            assertEquals(text, open(id))
            meanwhile { server.trash(id) }
            shut("put in the Trash", id)
            server.putBack(id)
            meanwhile { server.moveAs(id, old) }
            shut("moved into a folder in the Trash", id)
            server.moveAs(id, folder)
            meanwhile { server.moveAs(id, server.root) }
            assertEquals("moved elsewhere", text, open(id))
            val times = java.util.concurrent.atomic.AtomicInteger()
            server.beforeAnswer = { _, path -> if (path.endsWith("/url")) server.moveAs(id, if (times.getAndIncrement() % 2 == 0) folder else server.root) }
            shut("moved each time it is asked about", id)
            assertEquals("asked for ever", 2, times.get())
            server.moveAs(id, folder)
            meanwhile { server.newVersion(id, "newer".toByteArray()) }
            assertEquals("a newer version", "newer", open(id))
            online()
        }
        // An app that goes on writing starts from what the file is by now as well.
        meanwhile { server.newVersion(kept, "newest".toByteArray()) }
        assertEquals("newest", provider.personalEdit(vault(), kept, "rw").readText())
        online()
    }

    /* The answer with the address is an answer whatever is missing in it: what it says of the file counts, and one nobody can read opens nothing. */
    @Test
    fun anAnswerWithoutTheAddressIsNoSilence() {
        for ((id, text) in both) {
            val node = server.node(id).json()
            for (said in listOf(JSONObject(), JSONObject().put("url", "https://store.test/x"), JSONObject().put("node", node.put("trashedAt", "2026-12-30T00:00:00.000Z")))) {
                server.falseReply = { _, path -> if (path.endsWith("/url")) 200 to said else null }
                shut("$said", id)
                online()
                assertEquals("asked again", text, open(id))
            }
        }
    }

    /* The same of a file that isn't on this phone, right after its drive was looked at: read anew once, and what is over by then goes to no other app. */
    @Test
    fun theAddressSaysWhatAFileToDownloadIsByNow() {
        fun file(name: String) = server.file(folder, name, name.toByteArray())
        val (trashed, moved, newer, edited, restless) = listOf("trashed", "moved", "newer", "edited", "restless").map(::file)
        assertEquals("trashed", open(trashed))
        server.newVersion(trashed, "not here".toByteArray())
        fun meanwhile(change: () -> Unit) {
            val once = java.util.concurrent.atomic.AtomicBoolean()
            server.beforeAnswer = { _, path -> if (path.endsWith("/url") && once.compareAndSet(false, true)) change() }
        }
        meanwhile { server.moveAs(moved, server.root) }
        assertEquals("moved elsewhere", "moved", open(moved))
        meanwhile { server.newVersion(newer, "newer still".toByteArray()) }
        assertEquals("a newer version", "newer still", open(newer))
        // Known to the server alone, within the time a look at the drive stands for.
        online()
        server.newVersion(newer, "newest".toByteArray())
        assertEquals("newest", open(newer))
        val times = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { _, path -> if (path.endsWith("/url")) { times.incrementAndGet(); server.newVersion(restless, "again".toByteArray()) } }
        shut("another each time it is asked about", restless)
        assertEquals("asked for ever", 2, times.get())
        meanwhile { server.trash(edited) }
        assertThrows(Exception::class.java) { provider.personalEdit(vault(), edited, "rw") }
        meanwhile { server.trash(trashed) }
        shut("put in the Trash", trashed)
        online()
    }

    /* A folder above it is in the Trash, and this phone can't open that folder's row any more: the file is in the Trash all the same. */
    @Test
    fun aFolderAboveThatDoesntOpenStillSaysItIsInTheTrash() {
        val above = server.folder(server.root, "Above")
        server.moveAs(folder, above)
        for ((id, text) in both) assertEquals(text, open(id))
        server.damage(folder)
        server.trash(above)
        for ((id, _) in both) shut("above a folder that doesn't open", id)
        server.putBack(above)
        server.trash(folder)
        for ((id, _) in both) shut("in a folder that doesn't open", id)
    }

    /* App lock on: nothing is read and nothing asked, whether there is an answer or not. */
    @Test
    fun withAppLockOnNoCopyOpens() {
        try {
            val phone = vault()
            for ((id, _) in both) assertNotNull(WithoutAnswer.copy(phone, server.workspace, id, null))
            assertTrue(lock())
            for ((id, _) in both) assertNull("the rule itself, whoever asks", WithoutAnswer.copy(phone, server.workspace, id, null))
            val before = server.requests.size
            for ((id, _) in both) shut("locked", id)
            assertEquals("asked the server", before, server.requests.size)
            offline()
            for ((id, _) in both) shut("locked, offline", id)
        } finally { AppLock.forget(); online() }
    }

    /* The lock turned on while the server is waited for: the copy that would open then doesn't. */
    @Test
    fun aLockTurnedOnMeanwhileShutsTheCopy() {
        try {
            server.beforeAnswer = { _, _ -> synchronized(server) { if (!AppLock.isOn(app)) assertTrue(lock()) }; throw java.io.IOException("offline") }
            shut("locked meanwhile", kept)
        } finally { AppLock.forget(); online() }
    }

    private fun lock() = AppLock.turnOn(app, Shared.session(app)!!,
        com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"), com.hushos.core.randomBytes(32u))

    /* The session ended by the server: its no, and what the next process knows without asking. */
    @Test
    fun anEndedSessionOpensNothing() {
        server.falseReply = { _, _ -> 401 to words("unauthorized") }
        for ((id, _) in both) assertThrows(android.app.AuthenticationRequiredException::class.java) { open(id) }
        offline()
        restart()
        for ((id, _) in both) assertThrows("ended before, offline", android.app.AuthenticationRequiredException::class.java) { open(id) }
        online()
        assertEquals("kept", open(kept))
        // Signed out here, there is no account at all.
        val phone = vault()
        assertNotNull(WithoutAnswer.copy(phone, server.workspace, kept, null))
        Shared.clearSession(app)
        assertNull(WithoutAnswer.copy(phone, server.workspace, kept, null))
        assertThrows(android.app.AuthenticationRequiredException::class.java) { open(kept) }
    }

    /* Another request hears that the session is over while the file's own gets no answer: the person is asked to sign in, not to check the connection. */
    @Test
    fun aSessionEndedMeanwhileAsksToSignIn() {
        val phone = vault()
        for ((id, _) in both) {
            server.beforeAnswer = { _, path ->
                if (path.endsWith("/url")) {
                    server.falseReply = { _, _ -> 401 to words("unauthorized") }
                    runCatching { phone.api.workspaceJson() }
                    throw java.io.IOException("no answer")
                }
            }
            assertThrows(android.app.AuthenticationRequiredException::class.java) { open(id) }
            online()
            phone.api.workspaceJson()
        }
    }

    /* The drive is refused, and the disk doesn't let go of the copy of it: nothing opens by that one. */
    @Test
    fun aRefusedDriveStillOnTheDiskOpensNothing() {
        offline()
        for ((id, text) in both) assertEquals(text, open(id))
        val mirror = Mirror.shared(app)
        val pictures = com.hushos.app.data.drive.ThumbnailStore.shared(app)
        pictures.keep("one", server.workspace, byteArrayOf(1))
        android.database.sqlite.SQLiteDatabase.openDatabase(app.getDatabasePath(com.hushos.app.data.drive.ThumbnailStore.NAME).path, null, android.database.sqlite.SQLiteDatabase.OPEN_READWRITE)
            .use { it.execSQL("CREATE TRIGGER stuck BEFORE DELETE ON sealed BEGIN SELECT RAISE(ABORT, 'stuck'); END") }
        assertTrue(runCatching { mirror.forgetDrive(null, "workspace:${server.userId}", com.hushos.app.data.drive.NotFound("refused", said = true), pictures) }.isFailure)
        for ((id, _) in both) shut("the drive was refused", id)
        online()
    }

    /* A save another app made is what an app reads, with an answer and without one, in place of any copy. */
    @Test
    fun aSaveStillToGoOutIsRead() {
        val target = WriteBacks.Target(server.workspace, kept, "Kept.txt", "text/plain", folder)
        WriteBacks.save(app, Reservations.generation, target, File(app.cacheDir, "edit").apply { writeText("saved here") })
        assertEquals("saved here", open(kept))
        offline()
        assertEquals("saved here", open(kept))
        // Right after another file got no answer too, when a copy opens without asking.
        assertEquals("read", open(read))
        assertEquals("saved here", open(kept))
        online()
    }

    /* The phone couldn't write down what the server said: an app isn't given the file without the server, until it was read again. */
    @Test
    fun whatCannotBeNotedIsNotGiven() {
        val open = Vault(app, DriveApi(Shared.session(app)!!))
        server.trash(kept)
        open.said.beforeNote = { throw android.database.sqlite.SQLiteFullException() }
        open.listChildren(folder)
        open.said.beforeNote = null
        offline()
        shut("a listing that isn't on disk", kept)
        online()
        server.putBack(kept)
        assertEquals("kept", open(kept))
        offline()
        assertEquals("read since", "kept", open(kept))
        online()
    }

    /* What somebody shares with this account isn't in Files, kept on this phone or not, with an answer or without one. */
    @Test
    fun aKeptFileOfAShareIsNotOpened() {
        val plan = server.file(server.graceRoot, "Plan.txt", "plan".toByteArray())
        server.shareWithMe(plan)
        server.pinGrace()
        val phone = vault()
        keepReadable(app, phone.mountShares().single().root!!, "plan".toByteArray())
        phone.sealKept()
        shut("shared with this account", plan)
        offline()
        shut("shared with this account, offline", plan)
        online()
    }

    /* An app that goes on writing a file starts from the one the server gives: without its yes the file doesn't open. */
    @Test
    fun aCopyIsNoGroundForAnEditWithoutAnAnswer() {
        offline()
        for (mode in listOf("rw", "wa")) assertThrows(mode, FileNotFoundException::class.java) { provider.openDocument(kept, mode, null).close() }
        online()
        server.falseReply = { _, path -> if (path.endsWith("/url")) 403 to words("forbidden") else null }
        for ((id, _) in both) for (mode in listOf("rw", "wa")) assertThrows("$mode refused", FileNotFoundException::class.java) { provider.openDocument(id, mode, null).close() }
        online()
    }

    /* What was refused goes from the listing too. */
    @Test
    fun aFileThatIsGoneIsntListed() {
        server.trash(kept)
        shut("in the Trash", kept)
        val names = provider.queryChildDocuments(folder, null, null as String?).use { c -> generateSequence { if (c.moveToNext()) c.getString(c.getColumnIndexOrThrow(Document.COLUMN_DISPLAY_NAME)) else null }.toList() }
        assertEquals(listOf("Read.txt"), names)
    }
}
