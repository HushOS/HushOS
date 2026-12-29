package com.hushos.app.data.vault

import androidx.work.ListenableWorker
import androidx.work.testing.TestListenableWorkerBuilder
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.UploadWorker
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.Alike
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.areaAll
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.bytes
import com.hushos.app.data.drive.catalogueAll
import com.hushos.app.data.drive.confirmedGone
import com.hushos.app.data.drive.indexAreas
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
                is java.util.concurrent.atomic.AtomicReference<*> -> at.get()?.let(open::add)
                // Kotlin's own holders too (a pair, a lazy value).
                else -> if (at.javaClass.name.startsWith("com.hushos") || at.javaClass.name.startsWith("kotlin.")) {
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
     * A vault that did everything once: a family checked and indexed, the own drive, settings, a contact, what others share,
     * a file added from a link that never got its answer. Fails if a key, a name or a person of any of it stays, or comes back with an
     * answer that lands after the end.
     */
    @Test
    fun nothingOfWhatItEverDidStays() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        server.pinGrace()
        val shared = server.folder(server.graceRoot, "zebra shared")
        server.shareWithMe(shared)
        val inbox = server.folder(server.root, "zebra inbox")
        val lease = server.file(server.root, "zebra.pdf", "one".toByteArray())
        val phone = family.phone()
        val vault = phone.vault
        assertTrue(phone.sync.sync(family.summary) is com.hushos.app.data.families.FamilyState.Accepted)
        assertTrue(vault.buildCatalogue())
        vault.indexAreas(mapOf(family.workspaceId to family.groupId))
        assertEquals(listOf(shared), vault.mountShares().mapNotNull { it.root?.id })
        vault.loadSettings()
        vault.settingsToLook()
        vault.identityKeys()
        server.extraRoutes = { _, segments, _, _ ->
            if (segments.last() != "take-in") null else 500 to org.json.JSONObject().put("message", "The answer was lost")
        }
        fun take(name: String, asItGoes: () -> Unit = {}) {
            val sent = com.hushos.app.data.drive.WaitingPage.File(UUID.randomUUID().toString(), UUID.randomUUID().toString(), UUID.randomUUID().toString(), "", "", 2u, 1uL, "", "17", "https://store.test/x")
            val file = WaitingFile(sent, server.workspace.lowercase(), WaitingFile.Opened.Said(com.hushos.core.DropDetails(name, null, null, "Erik"), com.hushos.core.ContentKey(randomBytes(32u), 1uL, 0u),
                com.hushos.core.newId(com.hushos.core.IdKind.NODE, server.workspace.lowercase()), com.hushos.core.newId(com.hushos.core.IdKind.VERSION, server.workspace.lowercase())))
            vault.sentProven.add(file.id)
            assertTrue(runCatching { vault.takeIn(listOf(file to name), vault.resolve(inbox).node, emptyList(), asItGoes) }.isFailure)
        }
        take("zebra taxes.pdf")
        val all = wanted(lease, inbox, shared, family.fileId) + ("a person" to "grace@")
        assertEquals("it holds all of it before", all.keys, reached(vault, all))
        assertEquals(1, vault.sentAsked.size)

        // The next one gets no answer, and the session is over before that is filed.
        take("zebra later.pdf") { vault.close(); throw com.hushos.app.data.drive.Unreachable() }
        assertTrue(vault.closed)
        assertEquals(emptySet<String>(), reached(vault, all))
        assertEquals("the ask that was cut off isn't kept either", 0, vault.sentAsked.size + vault.sentProven.size)
        server.extraRoutes = null
    }

    /*
     * One step of the end fails, in the first of the session's vaults. Fails if anything after it is left out: the rest of that vault,
     * the other vault, whoever is told of the end, the families' folders; or if nobody hears of the fault.
     */
    @Test
    fun aStepThatFailsKeepsNoOtherFromTheEnd() {
        val file = server.file(server.root, "zebra.txt", "one".toByteArray())
        val (one, two) = vault() to vault()
        for (open in listOf(one, two)) { assertTrue(open.buildCatalogue()); open.identityKeys() }
        val all = wanted(file)
        val told = ArrayList<String>()
        one.whenEnded { told.add("one"); throw IllegalStateException("whoever was told") }
        two.whenEnded { told.add("two") }
        one.familyEpochs["folder"] = 1L to "open"
        val revoked = one.familyState.revocations.value
        // The first thing each lets go of fails, in both: whichever goes first keeps the other from nothing.
        for (open in listOf(one, two)) {
            val held = Vault::class.java.getDeclaredField("allHeld").apply { isAccessible = true }.get(open)
            @Suppress("UNCHECKED_CAST") (held as ArrayList<Any?>).add(0, null)
        }

        val fault = assertThrows(NullPointerException::class.java) { one.close() }
        assertEquals("the others are said with the first", 2, fault.suppressed.size)
        for (open in listOf(one, two)) assertEquals(emptySet<String>(), reached(open, all))
        assertEquals(setOf("one", "two"), told.toSet())
        assertEquals(2L, one.familyEpochs["folder"]?.first)
        assertEquals(revoked + 1, one.familyState.revocations.value)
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
     * What the session's rows say alike is held once for all of them, a file's type among it. Fails if any of it outlives the
     * session, or if a row still being opened as it ends, or after, puts its own there.
     */
    @Test
    fun nothingItsRowsSayAlikeOutlivesIt() {
        fun kept(alike: Alike) = (Alike::class.java.getDeclaredField("held").apply { isAccessible = true }.get(alike) as java.util.concurrent.atomic.AtomicReferenceArray<*>)
            .let { held -> (0 until held.length()).mapNotNull(held::get) }
        server.file(server.root, "zebra.txt", "one".toByteArray())
        val vault = vault()
        assertTrue(vault.buildCatalogue())
        val alike = vault.familyState.alike
        assertTrue("its rows share what they say alike", server.workspace.lowercase() in kept(alike).map { it.toString().lowercase() })
        vault.close()
        assertEquals(emptyList<Any?>(), kept(alike))
        val late = NodeView(UUID.randomUUID().toString(), server.workspace, server.root, "folder", 1uL, 1uL, "", 1uL, "", null, null, null, null)
        com.hushos.app.data.vault.openedRow(late, com.hushos.core.NodeMetadata("late", "zebra/late", null, null, mapOf("zebra" to "late")), randomBytes(32u), alike)
        assertEquals("a row opened after the end", emptyList<Any?>(), kept(alike))

        repeat(200) { round ->
            val ending = Alike()
            val begun = CountDownLatch(1)
            val opening = kotlin.concurrent.thread { for (n in 0 until 20_000) { ending.of("zebra $n"); if (n == 200) begun.countDown() } }
            begun.await()
            ending.shut()
            opening.join()
            assertEquals("round $round", emptyList<Any?>(), kept(ending))
        }
    }

    /*
     * The session ends as another thread opens the account's key, a little later each time. Fails if the key opened just then
     * stays in the vault.
     */
    @Test
    fun aKeyOpenedAsItEndsIsNotKept() {
        val key = mapOf<String, Any>("the account's key" to server.accountKey)
        repeat(200) { round ->
            val vault = vault()
            val opening = CountDownLatch(1)
            val opened = Thread { opening.countDown(); runCatching { vault.unlockAccount() } }.apply { start() }
            opening.await()
            val until = System.nanoTime() + round * 4_000L
            while (System.nanoTime() < until) Thread.onSpinWait()
            vault.close()
            opened.join()
            assertEquals("round $round", emptySet<String>(), reached(vault, key))
        }
    }

    /*
     * The session ends while another vault of it is being made. Fails if making it crashes, or if what comes of it answers.
     */
    @Test
    fun aVaultMadeAsItsSessionEndsIsClosed() {
        val first = vault()
        first.unlockAccount()
        // Made as in a job's process, which reads the families kept here in between: the end comes at that moment.
        first.familyState.seeded = false
        var ends = false
        val at = object : android.content.ContextWrapper(app) {
            override fun getApplicationContext(): android.content.Context = this
            override fun getFilesDir(): File {
                if (!ends && Thread.currentThread().stackTrace.any { it.methodName == "seedFamilyAreas" }) { ends = true; first.close() }
                return super.getFilesDir()
            }
        }
        val late = Vault(at, DriveApi(Shared.session(app)!!))
        assertTrue("the end came while it was made", ends)
        for (ask in listOf<() -> Any?>({ late.unlockAccount() }, { late.settingsToLook() }, { late.list(server.root) })) assertThrows(SessionEnded::class.java) { ask() }
    }

    /*
     * The server refuses the drive, and the session ends before the vault acts on it. Fails if it counts as a refusal still: the
     * copy the same person's next session starts from would go.
     */
    @Test
    fun aRefusalHeardAsItEndsTakesNothing() {
        server.file(server.root, "zebra.txt", "one".toByteArray())
        val vault = vault()
        assertTrue(vault.buildCatalogue())
        val key = "workspace:${server.userId}"
        val kept = vault.mirror.document(key)!!
        val (forgets, refusals) = vault.mirror.forgets to vault.mirror.refusals
        assertThrows(SessionEnded::class.java) {
            vault.askingDrive(null) { vault.close(); throw com.hushos.app.data.drive.NotFound("Not found", said = true) }
        }
        assertEquals(kept to forgets, vault.mirror.document(key) to vault.mirror.forgets)
        assertEquals("nor is what the next session has just read held to be older than it", refusals, vault.mirror.refusals)
    }

    /*
     * The same person is signed in again. Fails if the ended session's vault still takes small pictures off the phone, or puts one
     * there that it fetched before.
     */
    @Test
    fun anEndedVaultLeavesTheSmallPicturesAlone() {
        val vault = vault()
        val ws = vault.loadWorkspace().workspaceId
        vault.thumbnails.keep("one", ws, byteArrayOf(1))
        vault.close()
        val next = signedInAgain()
        assertFalse(vault.thumbnails.letGo(listOf(ws)))
        assertThrows(SessionEnded::class.java) { vault.thumbnails.keep("late", ws, byteArrayOf(2)) }
        assertArrayEquals(byteArrayOf(1), next.thumbnails.sealed("one"))
        assertNull(next.thumbnails.sealed("late"))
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

    /*
     * The store and the server send their answers a byte at a time as the session ends; the connection then can't be closed under
     * the reader. Fails if either is read to its end, or taken for an answer.
     */
    @Test
    fun anAnswerThatTricklesInStopsWithItsSession() {
        val reading = CountDownLatch(2)
        val slow = com.sun.net.httpserver.HttpServer.create(java.net.InetSocketAddress("127.0.0.1", 0), 0)
        val workers = java.util.concurrent.Executors.newCachedThreadPool()
        slow.executor = workers
        slow.createContext("/") { exchange ->
            exchange.responseHeaders.add("Connection", "close")
            exchange.sendResponseHeaders(if (exchange.requestHeaders.containsKey("Range")) 206 else 200, 300)
            runCatching { exchange.responseBody.use { out -> repeat(300) { out.write(' '.code); out.flush(); if (it == 3) reading.countDown(); Thread.sleep(100) } } }
        }
        slow.start()
        try {
            val origin = "http://127.0.0.1:${slow.address.port}"
            val api = DriveApi(Shared.session(app)!!.copy(origin = origin))
            val calls = listOf(Call { api.range("$origin/part", com.hushos.core.ByteRange(0uL, 299uL)) }, Call { api.get("/workspace") })
            assertTrue(reading.await(8, TimeUnit.SECONDS))
            api.calls.end()
            for (call in calls) assertTrue(call.result().exceptionOrNull() is SessionEnded)
        } finally {
            slow.stop(0)
            workers.shutdownNow()
        }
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
