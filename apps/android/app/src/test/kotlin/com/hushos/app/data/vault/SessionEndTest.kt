package com.hushos.app.data.vault

import androidx.work.ListenableWorker
import androidx.work.testing.TestListenableWorkerBuilder
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.UploadWorker
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.areaAll
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.bytes
import com.hushos.app.data.drive.catalogueAll
import com.hushos.app.data.drive.confirmedGone
import com.hushos.app.data.drive.sync
import com.hushos.app.data.editor.DraftLookup
import com.hushos.app.data.editor.DraftStore
import com.hushos.app.data.editor.readDraft
import com.hushos.app.data.editor.writeDraft
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.FailedTransfers
import com.hushos.app.data.transfers.JobNames
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.core.Draft
import com.hushos.core.DraftFrame
import com.hushos.core.DraftSelection
import com.hushos.core.LineEnding
import com.hushos.core.TextEncoding
import com.hushos.core.TextFormat
import com.hushos.core.deviceRemember
import com.hushos.core.randomBytes
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.IdentityHashMap
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/*
 * The end of a session closes its vault, whoever still holds it: no key and no name stays in it, and every question is refused
 * with an error, never answered as if nothing were there. What waits for the same person goes on in their next session.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SessionEndTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    /* Requests held at the server until the test ends. */
    private val held = CountDownLatch(1)

    @Before
    fun signIn() {
        freshMirror()
        FamilyFixture.signIn(server, "session-end-test")
        AccountStore.of(app).adopt(Shared.session(app)!!.userId)
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        held.countDown()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun vault() = Vault(app, DriveApi(Shared.session(app)!!))

    /* The same person signs in again: another session, the account's files kept. */
    private fun signedInAgain(): Vault {
        val next = Shared.session(app)!!.copy(token = "again")
        server.renewed.add(next.token)
        Shared.writeSession(app, next)
        return vault()
    }

    /* Another thread's call, and what came of it: it is over in a few seconds, whatever the server does. */
    private class Call(work: () -> Unit) {
        private var ended: Result<Unit>? = null
        private val thread = Thread { ended = runCatching(work) }.apply { isDaemon = true; start() }
        fun result(): Result<Unit> { thread.join(8_000); return ended ?: throw AssertionError("still waiting for the server") }
    }

    /* The keys and names of `wanted` that this app's own objects can still reach from `from`. */
    private fun reached(from: Any, wanted: Map<String, Any>): Set<String> {
        val seen = IdentityHashMap<Any, Boolean>()
        val open = ArrayDeque<Any>().apply { add(from) }
        val found = HashSet<String>()
        while (open.isNotEmpty()) {
            val at = open.removeFirst()
            if (seen.put(at, true) != null) continue
            when (at) {
                is ByteArray -> wanted.forEach { (name, key) -> if (key is ByteArray && key.contentEquals(at)) found.add(name) }
                is String -> wanted.forEach { (name, word) -> if (word is String && word in at) found.add(name) }
                is Map<*, *> -> at.entries.forEach { (key, value) -> key?.let(open::add); value?.let(open::add) }
                is Iterable<*> -> at.forEach { it?.let(open::add) }
                is Array<*> -> at.forEach { it?.let(open::add) }
                else -> if (at.javaClass.name.startsWith("com.hushos") || at is Pair<*, *>) {
                    var type: Class<*>? = at.javaClass
                    while (type != null && !type.name.startsWith("java.")) {
                        for (field in type.declaredFields) if (!field.type.isPrimitive && !java.lang.reflect.Modifier.isStatic(field.modifiers))
                            field.apply { isAccessible = true }.get(at)?.let(open::add)
                        type = type.superclass
                    }
                }
            }
        }
        return found
    }

    private fun wanted(vararg nodes: String) = mapOf<String, Any>(
        "the account's key" to server.accountKey, "the drive's key" to server.workspaceKey, "a name" to "zebra", "a signing key" to server.me.keys.signingSeed,
    ) + nodes.associate { "the key of $it" to server.keyOf(it) }

    /*
     * Somebody holds the vault after its session ended, and the next person is signed in on the phone. Fails if it answers
     * from what it held or as if nothing were there, takes the next person's key for its own, or keeps a key or a name.
     */
    @Test
    fun aVaultHeldPastTheEndAnswersNothing() {
        val empty = server.folder(server.root, "zebra empty")
        val file = server.file(server.root, "zebra.txt", "one".toByteArray())
        val vault = vault()
        assertTrue(vault.buildCatalogue())
        assertEquals(2, vault.list(server.root).rows.size)
        vault.identityKeys()
        val item = vault.resolve(file)
        val all = wanted(file, empty)
        assertEquals("the walk sees what an open vault holds", all.keys, reached(vault, all))

        val key = vault.unlockAccount()
        vault.close()
        Shared.writeDevice(app, deviceRemember(server.userId, randomBytes(32u), 1uL, 1uL, UUID.randomUUID().toString()))

        val asks = mapOf<String, () -> Any?>(
            "a folder" to { vault.list(server.root) }, "an empty folder" to { vault.list(empty) }, "asked afresh" to { vault.list(server.root, fresh = true) },
            "a row" to { vault.item(file) }, "a file" to { vault.resolve(file) }, "whether it is here" to { vault.holds(file) },
            "whether it is gone" to { vault.confirmedGone(file) }, "whether it was removed" to { vault.removed(server.workspace, file) },
            "everything" to { vault.catalogueAll() }, "the families' rows" to { vault.areaAll() }, "a sync" to { vault.sync() }, "a build" to { vault.buildCatalogue() },
            "the account's key" to { vault.unlockAccount() }, "the drive's key" to { vault.workspaceKey() }, "the identity" to { vault.identityKeys() },
            "the settings" to { vault.loadSettings() }, "a version" to { vault.openVersion(item) }, "a new folder" to { vault.createFolder("later", server.root) },
        )
        for ((what, ask) in asks) assertEquals(what, SessionEnded::class.java, runCatching(ask).fold({ "answered: $it" }, { it.javaClass }))
        assertEquals(emptySet<String>(), reached(vault, all))
        assertArrayEquals("a seal still running on it goes on under the real key", server.accountKey, key)
    }

    /*
     * The end comes while a batch of rows opens. Fails if what the call opened is filed in the closed vault, or if the call
     * answers.
     */
    @Test
    fun aCallUnderWayAtTheEndFilesNothing() {
        val file = server.file(server.root, "zebra.txt", "one".toByteArray())
        val vault = vault()
        var ended = false
        vault.whileBatchOpens = { if (!ended) { ended = true; vault.close() } }
        assertThrows(SessionEnded::class.java) { vault.buildCatalogue() }
        assertTrue(ended)
        assertEquals(emptySet<String>(), reached(vault, wanted(file)))
    }

    /*
     * The ended session's read of the feed gets no answer. Fails if it keeps the turn the next session's list waits for, or
     * if its end reaches the next session's vault.
     */
    @Test
    fun aHangingRequestOfTheEndedSessionHoldsNobodyUp() {
        server.file(server.root, "zebra.txt", "one".toByteArray())
        val first = vault()
        first.loadWorkspace()
        val asked = CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) { server.beforeAnswer = null; asked.countDown(); held.await(60, TimeUnit.SECONDS) } }
        val hanging = Call { first.buildCatalogue() }
        assertTrue(asked.await(8, TimeUnit.SECONDS))
        first.close()
        val next = signedInAgain()
        Call { next.buildCatalogue() }.result().getOrThrow()
        assertEquals(listOf("zebra.txt"), next.list(server.root).rows.map { it.name })
        assertTrue(hanging.result().isFailure)
        first.close()
        assertEquals(listOf("zebra.txt"), next.list(server.root).rows.map { it.name })
    }

    private fun worker(id: UUID, file: File): UploadWorker {
        val request = TransferQueue.uploadRequest(id, file, "text/plain", server.root, null, session = TransferQueue.accountTag(Shared.session(app)!!))
        JobNames.of(app).put(id.toString(), "Notes.txt")
        return TestListenableWorkerBuilder<UploadWorker>(app).setId(id).setInputData(request.workSpec.input).setTags(request.tags.toList()).build()
    }

    /* A queued upload of this account, and its session ended and opened again by the same person `at` that request. */
    private fun endedAt(at: (method: String, path: String) -> Boolean, answered: Boolean) {
        val app = app
        var pauses = 0
        Resumable.pause = { pauses++ }
        val screens = vault()
        val kept = server.file(server.root, "Kept.txt", "kept".toByteArray())
        screens.list(server.root)
        screens.keepDownloaded(screens.resolve(kept))
        val drafts = DraftStore(File(app.filesDir, "drafts-test"))
        val base = screens.resolve(kept).node.currentVersion!!.id
        val typed = Draft(DraftFrame(base, TextFormat(TextEncoding.UTF8, LineEnding.LF, false), System.currentTimeMillis().toULong()), "typed", DraftSelection(0u, 0u), base)
        assertTrue(screens.writeDraft(drafts, typed, screens.resolve(kept)))
        val edited = screens.resolve(kept)
        val id = UUID.randomUUID()
        val words = "packing list".toByteArray()
        val file = File(app.filesDir, "queue/$id/content").apply { parentFile!!.mkdirs(); writeBytes(words) }
        var ended = false
        val end = { method: String, path: String -> if (!ended && at(method, path)) { ended = true; screens.close(); signedInAgain() } }
        if (answered) server.dropReply = { method, path -> end(method, path); false } else server.beforeAnswer = end

        assertEquals(ListenableWorker.Result.retry(), runBlocking { worker(id, file).doWork() })
        assertTrue("the session ended in the middle", ended)
        assertEquals("nothing is asked again of a vault that never answers", 0, pauses)
        assertEquals("no row says it failed", emptyList<String>(), FailedTransfers.of(app).all().map { it.id })
        assertTrue("its copy waits", file.exists())

        assertTrue(runBlocking { worker(id, file).doWork() } is ListenableWorker.Result.Success)
        val made = server.children(server.root).filter { server.record(it.id).name == "Notes.txt" }
        assertEquals("it is there once", 1, made.size)
        val vault = vault()
        vault.list(server.root)
        val read = java.io.ByteArrayOutputStream()
        vault.resolve(made.single().id).let { vault.readThrough(it, it.node.currentVersion!!.id) { part -> read.write(part) } }
        assertArrayEquals("sealed under its own key", words, read.toByteArray())
        assertEquals("nothing is left owed", emptyList<Any>(), Reservations.all(app))
        assertEquals("the closed vault doesn't say there is no draft", DraftLookup.Unavailable, screens.readDraft(drafts, edited))
        assertEquals("unsaved text stays", "typed", vault.readDraft(drafts, edited).draft?.text)
        assertArrayEquals("a kept file stays", "kept".toByteArray(), Offline.bytes(app, Offline.entries(app).single { it.id == kept }))
    }

    /* Fails if the job of the same person stays with the ended vault, goes round on it, or is said to have failed. */
    @Test
    fun anUploadUnderWayGoesOnInTheNextSession() = endedAt({ method, path -> method == "PUT" && path.startsWith("/store/parts") }, answered = false)

    /* The completion landed and nobody heard. Fails if that is taken for "didn't happen": the file would be there twice. */
    @Test
    fun aLandingNobodyHeardIsNotSentAgain() = endedAt({ method, path -> method == "POST" && path.endsWith("/complete") }, answered = true)
}
