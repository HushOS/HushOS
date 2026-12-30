package com.hushos.app.data.drive

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.freshMirror
import com.hushos.app.data.vault.Vault
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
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
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors

/*
 * What the server says of single items, as this phone keeps it (ItemsSaid): which item a refusal speaks of, what takes a refusal
 * back, and what no answer is (`noAnswer`, Asking, Silence). `standing` is what a file that opens without the server goes by. The
 * iPhone's cases are the same (FilesKeptTests).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ItemsSaidTest {
    private val server = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private lateinit var phone: Vault
    private lateinit var trips: String
    private lateinit var rome: String
    private lateinit var notes: String
    private val ws get() = server.workspace
    private val version get() = server.node(notes).version!!.id

    @Before
    fun signIn() {
        freshMirror()
        Silence.over()
        FamilyFixture.signIn(server, "items-said-test")
        trips = server.folder(server.root, "Trips")
        rome = server.folder(trips, "Rome")
        notes = server.file(rome, "Notes.txt", "1".toByteArray())
        phone = Vault(app, DriveApi(Shared.session(app)!!)).also { it.buildCatalogue() }
        // The file is on this phone, read by another app before.
        File(app.cacheDir, "files/$notes/$version").apply { parentFile!!.mkdirs(); writeText("1") }
    }

    @After
    fun close() {
        Silence.over()
        File(app.cacheDir, "files").deleteRecursively()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun standing(id: String = notes) = phone.said.standing(ws, id)
    private fun stands(what: String) = assertEquals(what, version, standing()?.version)
    private fun shut(what: String) = assertNull(what, standing())
    /* The feed is read to its end: every refusal is over, and every row in the mirror. */
    private fun readFeed() { phone.sync() }
    /* A folder as the server has it now, asked for by a vault that holds no tree. */
    private fun listed(folder: String) = Vault(app, DriveApi(Shared.session(app)!!)).listChildren(folder)
    private fun words(code: String?, data: JSONObject? = null) = JSONObject().put("message", "No.").apply { code?.let { put("code", it) }; data?.let { put("data", it) } }
    private fun refused(path: String, status: Int, said: JSONObject?, method: String = "GET", body: JSONObject? = null) = phone.said.refused(Asked(path, method, body), status, said)

    @Test
    fun aRefusalShutsWhatItSpeaksOfAndNothingElse() {
        val children = "/nodes/$rome/children?workspaceId=$ws"
        val url = "/versions/$version/url?workspaceId=$ws"
        val other = UUID.randomUUID().toString()
        fun upload(node: JSONObject) = JSONObject().put("workspaceId", ws).put("node", node)
        // What is said, of what, and whether the file is still what it was.
        val cases = listOf<Pair<String, () -> Unit>>(
            "its folder isn't there" to { refused(children, 404, words("not-found")) },
            "its folder is in the Trash" to { refused(children, 409, words("trashed")) },
            "its folder is somebody else's" to { refused(children, 403, words("forbidden")) },
            "its folder is gone" to { refused(children, 410, words("gone")) },
            "its version isn't there" to { refused(url, 404, words("not-found")) },
            "its version is somebody else's" to { refused(url, 403, words("forbidden")) },
            "the file isn't there" to { refused("/nodes/$notes/metadata", 404, words("not-found"), "POST", JSONObject().put("workspaceId", ws)) },
            "a new version of it, and it isn't there" to { refused("/uploads", 404, words("not-found"), "POST", upload(JSONObject().put("id", notes).put("existing", true))) },
            "a new version of it, and it is in the Trash" to { refused("/uploads", 409, words("trashed"), "POST", upload(JSONObject().put("id", notes).put("existing", true).put("expectedVersionId", version))) },
            "a new version, and there is another by now" to {
                refused("/uploads", 409, words("conflict", JSONObject().put("currentVersionId", other)), "POST", upload(JSONObject().put("id", notes).put("existing", true).put("expectedVersionId", version)))
            },
            "a move into its folder, which is in the Trash" to { refused("/nodes/$other/move", 409, words("parent-trashed"), "POST", JSONObject().put("workspaceId", ws).put("parentId", rome)) },
            "a folder made in the one above, which isn't there" to {
                refused("/folders", 404, words("not-found"), "POST", JSONObject().put("workspaceId", ws).put("folders", JSONArray().put(JSONObject().put("id", other).put("parentId", trips))))
            },
        )
        for ((what, say) in cases) {
            stands("before: $what")
            say()
            shut(what)
            readFeed()
            stands("after the feed: $what")
        }
        val nothing = listOf<Pair<String, () -> Unit>>(
            "a move of it, where only the other folder is in the Trash" to { refused("/nodes/$notes/move", 409, words("parent-trashed"), "POST", JSONObject().put("workspaceId", ws).put("parentId", other)) },
            "another version of it" to { refused("/versions/$other/url?workspaceId=$ws", 404, words("not-found")) },
            "a page of something in between" to { refused(url, 404, null) },
            "a request this server doesn't know" to { refused(url, 404, words("unknown-route")) },
            "a refusal without a code" to { refused(url, 410, JSONObject().put("message", "Gone.")) },
            "no words" to { refused(url, 404, JSONObject().put("code", "not-found")) },
            "a rename it may not do" to { refused("/nodes/$notes/metadata", 403, words("forbidden"), "POST", JSONObject().put("workspaceId", ws)) },
            "its last version, which is still the one" to {
                refused("/uploads", 409, words("conflict", JSONObject().put("currentVersionId", version)), "POST", upload(JSONObject().put("id", notes).put("existing", true).put("expectedVersionId", version)))
            },
            "the account out of room" to { refused("/uploads", 413, words("quota"), "POST", upload(JSONObject().put("id", notes).put("existing", true))) },
        )
        for ((what, say) in nothing) { say(); stands(what) }
    }

    /* An upload goes on by its number alone, and that is what the server refuses: the file it is of. */
    @Test
    fun anUploadRefusedSpeaksOfItsFile() {
        val upload = UUID.randomUUID().toString()
        val begin = Asked("/uploads", "POST", JSONObject().put("workspaceId", ws).put("node", JSONObject().put("id", notes).put("existing", true).put("expectedVersionId", version)))
        phone.said.heard(begin, JSONObject().put("upload", JSONObject().put("id", upload)))
        // Given up: that says nothing of the file.
        refused("/uploads/$upload", 404, words("not-found"), "DELETE")
        stands("an upload given up")
        // A part of it, or its number not known: the upload's alone.
        refused("/uploads/$upload/parts", 404, words("not-found"), "POST", JSONObject())
        stands("an upload that isn't there")
        refused("/uploads/$upload/complete", 409, words("trashed"), "POST", JSONObject())
        shut("the file is in the Trash")
    }

    /* An answer that has the file says nothing of the folders above it, and one can be on its way since before the refusal: only the feed read since ends one. */
    @Test
    fun onlyTheFeedReadSinceEndsARefusal() {
        val url = "/versions/$version/url?workspaceId=$ws"
        val row = JSONObject().put("url", "x").put("node", server.node(notes).json()).put("version", JSONObject().put("id", version))
        val change = JSONObject().put("workspaceId", ws)
        for (say in listOf({ refused(url, 403, words("forbidden")) }, { refused("/nodes/$notes/metadata", 409, words("trashed"), "POST", change) })) {
            val began = ItemsSaid.now()
            say()
            phone.said.heard(Asked(url), row)
            shut("the file's own row took a refusal back")
            phone.said.settle(ws, phone.said.cursor(ws)!!, began)
            shut("a feed from before took a refusal back")
            phone.said.settle(ws, phone.said.cursor(ws)!!, ItemsSaid.now())
            stands("the feed was read since")
        }
    }

    /* The next process reads the same notes: a refusal, a newer row, an ended session. */
    @Test
    fun whatWasHeardOutlivesTheProcess() {
        fun restart() {
            Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
            StandingNoes.clear()
            phone = Vault(app, DriveApi(Shared.session(app)!!))
        }
        fun session() = StandingNoes.of(phone.api.session)
        restart()
        stands("nothing was said")
        refused("/nodes/$trips/children?workspaceId=$ws", 404, words("not-found"))
        restart()
        shut("a refusal of a folder above it")
        phone.buildCatalogue()
        stands("the feed was read since")
        session().ended()
        restart()
        shut("the session was ended")
        session().accepted(ItemsSaid.now())
        stands("the session was taken again")
        // A disk that takes nothing: known all the same, as long as this process runs.
        phone.mirror.write { it.execSQL("CREATE TRIGGER full BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, 'full'); END") }
        session().ended()
        shut("the session was ended, and the disk is full")
        session().accepted(ItemsSaid.now())
        stands("the session was taken again, and the disk is full")
        phone.mirror.write { it.execSQL("DROP TRIGGER full") }
        server.trash(notes)
        phone.said.heard(Asked("/versions/$version/url?workspaceId=$ws"), JSONObject().put("node", server.node(notes).json()))
        restart()
        shut("its row says it is in the Trash")
    }

    /* A row newer than the feed was read to counts at once: moved it is where it is now, and that folder is judged; of another version it is that one. */
    @Test
    fun theNewestRowIsTheOneThatCounts() {
        val away = server.folder(server.root, "Away")
        readFeed()
        fun hear(id: String) = phone.said.heard(Asked("/nodes/$id/metadata", "POST", JSONObject().put("workspaceId", ws)), JSONObject().put("node", server.node(id).json()))
        server.moveAs(notes, away)
        hear(notes)
        assertEquals(away, standing()?.parent)
        server.trash(away)
        hear(away)
        shut("the folder it was moved to is in the Trash")
        server.putBack(away)
        hear(away)
        stands("the folder is back")
        val old = version
        server.newVersion(notes, "2".toByteArray())
        hear(notes)
        assertTrue(standing()!!.version == version && version != old)
        // An older row that comes late changes nothing.
        val late = server.node(notes).json().put("changeSeq", 1).put("trashedAt", "2026-10-30T00:00:00Z")
        phone.said.heard(Asked("/nodes/$notes/metadata", "POST", JSONObject().put("workspaceId", ws)), JSONObject().put("node", late))
        stands("an older row counted")
        // Nor does a note the feed has gone past, before that was read to its end.
        server.trash(notes)
        hear(notes)
        shut("it is in the Trash")
        server.putBack(notes)
        phone.api.changes(ws, phone.said.cursor(ws)!!.toInt(), mirrored = true).let { phone.mirror.apply(ws, it.changes, it.nextCursor) }
        stands("the feed's row is the newer one")
    }

    @Test
    fun aFileMissingFromItsFolderIsGone() {
        server.trash(notes)
        listed(rome)
        shut("a listing without it")
        server.putBack(notes)
        listed(rome)
        shut("a listing with it says nothing of the folders above")
        readFeed()
        stands("the feed was read since")
        // Moved, and not heard of yet: gone from there, until the feed says where it is.
        server.moveAs(notes, trips)
        listed(rome)
        shut("it isn't there any more")
        readFeed()
        stands("the feed says where it went")
        listed(rome)
        stands("missing from where it no longer is")
        // And the folder it is in, missing from the one above.
        server.trash(trips)
        listed(server.root)
        shut("its folder is missing from the one above")
    }

    /* A change of it that came while the folder was being listed: the listing is from before, and says nothing of it. */
    @Test
    fun aListingFromBeforeSaysNothing() {
        val before = phone.said.newest(ws)
        server.touch(notes)
        phone.said.heard(Asked("/nodes/$notes/metadata", "POST", JSONObject().put("workspaceId", ws)), JSONObject().put("node", server.node(notes).json()))
        phone.said.listed(ws, rome, emptySet(), before, setOf(notes))
        stands("a listing from before")
        phone.said.listed(ws, rome, emptySet(), phone.said.newest(ws), setOf(notes))
        shut("a listing since")
    }

    /* A batch answers item by item: what it put in the Trash is gone, what it put back is there. */
    @Test
    fun aBatchIsHeardItemByItem() {
        val batch = Asked("/workspaces/$ws/nodes/trash", "POST", JSONObject())
        phone.said.heard(batch, gone = listOf(notes))
        shut("it was put in the Trash")
        readFeed()
        stands("the feed was read since")
    }

    /* What a look at the copies on the server finds goes for a copy kept here too: one replaced is there, as another version than the one asked about. */
    @Test
    fun aLookAtCopiesIsHeardItemByItem() {
        fun look(state: String, of: String = version) {
            server.extraRoutes = { _, path, _, _ -> if (path.takeLast(2) == listOf("copies", "check"))
                200 to JSONObject().put("results", JSONArray().put(JSONObject().put("id", notes).put("state", state).put("placed", true))) else null }
            assertEquals(state, phone.api.checkCopies(ws, null, listOf(notes to of)).single().state)
        }
        for (state in listOf("gone", "trashed", "replaced")) {
            look(state)
            shut(state)
            readFeed()
            stands("the feed was read since")
        }
        look("replaced", of = UUID.randomUUID().toString())
        stands("another version of it was replaced")
        for (state in listOf("there", "missing", "set-aside")) { look(state); stands(state) }
    }

    /* A page of the feed that this phone couldn't take in: something changed, and what isn't known until the feed is read again to its end. */
    @Test
    fun aPageThatIsntWrittenShuts() {
        server.trash(notes)
        phone.mirror.write { it.execSQL("CREATE TRIGGER full BEFORE INSERT ON nodes BEGIN SELECT RAISE(ABORT, 'full'); END") }
        assertThrows(Exception::class.java) { readFeed() }
        phone.mirror.write { it.execSQL("DROP TRIGGER full") }
        shut("a page came and isn't here")
        server.putBack(notes)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) throw java.io.IOException("offline") }
        runCatching { readFeed() }
        shut("nor did the next pull come to an end")
        server.beforeAnswer = null
        readFeed()
        stands("the feed was read since")
    }

    /* An answer that has only part of a newer row: something changed, and where the file stands isn't known. */
    @Test
    fun aRowInPartShuts() {
        server.newVersion(notes, "2".toByteArray())
        val row = server.node(notes).json().apply { remove("trashedAt") }
        phone.said.heard(Asked("/nodes/$notes/metadata", "POST", JSONObject().put("workspaceId", ws)), JSONObject().put("node", row))
        shut("a row without its place")
        readFeed()
        stands("the feed was read since")
    }

    /* The feed wasn't read whole: nothing is known of where a file stands. */
    @Test
    fun aFeedReadInPartSaysNothing() {
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        app.deleteDatabase("mirror.db")
        phone = Vault(app, DriveApi(Shared.session(app)!!))
        shut("nothing was read")
    }

    @Test
    fun whatCannotBeNotedIsNotGivenToFiles() {
        val url = "/versions/$version/url?workspaceId=$ws"
        fun ask() = Asking().on { phone.api.versionUrl(version, ws) }
        server.falseReply = { _, path -> if (path.endsWith("/url")) 403 to words("forbidden") else null }
        phone.said.beforeNote = { throw android.database.sqlite.SQLiteFullException() }
        assertTrue(noAnswer(assertThrows(Exception::class.java) { ask() }))
        phone.said.beforeNote = null
        shut("a refusal that isn't on disk")
        server.falseReply = null
        readFeed()
        stands("the feed was read since")
        // The app's own screens go on as ever.
        phone.said.beforeNote = { throw android.database.sqlite.SQLiteFullException() }
        server.trash(notes)
        assertNotNull(phone.api.versionUrl(version, ws))
        phone.said.beforeNote = null
        shut("a row that isn't on disk")
        readFeed()
        // A phone that keeps nothing has nothing that could open by it.
        File(app.cacheDir, "files").deleteRecursively()
        server.touch(notes)
        phone.said.beforeNote = { throw android.database.sqlite.SQLiteFullException() }
        assertNotNull(ask())
        phone.said.beforeNote = null
        refused(url, 403, words("forbidden"))
    }

    // Answer, or no answer

    @Test
    fun whatIsNoAnswer() {
        fun said(status: Int, reply: JSONObject): Throwable {
            server.falseReply = { _, path -> if (path.endsWith("/url")) status to reply else null }
            try { return assertThrows(Exception::class.java) { phone.api.versionUrl(version, ws) } } finally { server.falseReply = null }
        }
        for (status in listOf(408, 429, 500, 502, 503, 504)) assertTrue("$status", noAnswer(said(status, words("busy"))))
        // A page of something in between, whatever its number.
        for (status in listOf(403, 404, 410, 451)) assertTrue("$status without words", noAnswer(said(status, JSONObject())))
        assertTrue("words alone are somebody else's", noAnswer(said(400, words(null))))
        for ((status, code) in listOf(400 to "invalid", 401 to null, 403 to "forbidden", 404 to "not-found", 409 to "trashed", 410 to "gone", 418 to "new-to-this-app", 423 to "locked", 426 to "upgrade", 501 to "unsupported"))
            assertTrue("$status is an answer", !noAnswer(said(status, words(code))))
        server.beforeAnswer = { _, _ -> throw java.io.IOException("offline") }
        assertTrue(noAnswer(assertThrows(Exception::class.java) { phone.api.versionUrl(version, ws) }))
        server.beforeAnswer = null
        // What went wrong here is neither.
        for (own in listOf(java.io.IOException("disk"), android.database.sqlite.SQLiteFullException(), IllegalStateException(), java.util.concurrent.CancellationException(), java.io.FileNotFoundException())) assertTrue("$own", !noAnswer(own))
    }

    /* A no that came in time decides, however long the rest takes; one to somebody else's question doesn't, nor a busy server. */
    @Test
    fun aNoInTimeStopsTheClock() {
        val threads = Executors.newCachedThreadPool()
        fun url() = phone.api.versionUrl(version, ws)
        class After : Exception()
        try {
            server.falseReply = { _, path -> if (path.endsWith("/url")) 403 to words("forbidden") else null }
            assertThrows(After::class.java) { Asking().within(300, threads) { runCatching { url() }; Thread.sleep(900); throw After() } }
            // Asked by the app meanwhile, on a thread of its own.
            assertThrows(NobodyAnswered::class.java) { Asking().within(300, threads) { val other = Thread { runCatching { url() } }; other.start(); other.join(); Thread.sleep(900); throw After() } }
            // Waited for on another thread by the one who asks.
            assertThrows(After::class.java) { Asking().within(300, threads) { val pull = Asking(); Asking.now!!.joined(pull); threads.submit { pull.on { runCatching { url() } } }.get(); Thread.sleep(900); throw After() } }
            server.falseReply = { _, path -> if (path.endsWith("/url")) 503 to words("busy") else null }
            assertThrows(NobodyAnswered::class.java) { Asking().within(300, threads) { runCatching { url() }; Thread.sleep(900); throw After() } }
        } finally { server.falseReply = null; threads.shutdownNow() }
    }

    @Test
    fun aSilenceIsOverAtAnyAnswerOrOnAnotherNetwork() {
        Silence.begins(app)
        assertTrue(Silence.stands(app))
        phone.api.versionUrl(version, ws)
        assertTrue("answered", !Silence.stands(app))
        Silence.begins(app)
        server.falseReply = { _, path -> if (path.endsWith("/url")) 403 to words("forbidden") else null }
        runCatching { phone.api.versionUrl(version, ws) }
        assertTrue("refused is answered", !Silence.stands(app))
        Silence.begins(app)
        server.falseReply = { _, path -> if (path.endsWith("/url")) 503 to words("busy") else null }
        runCatching { phone.api.versionUrl(version, ws) }
        assertTrue("busy is no answer", Silence.stands(app))
        server.falseReply = null
        val networks = org.robolectric.Shadows.shadowOf(app.getSystemService(android.net.ConnectivityManager::class.java))
        networks.setDefaultNetworkActive(false)
        networks.setActiveNetworkInfo(null)
        assertTrue("another network", !Silence.stands(app))
        Silence.begins(app)
        org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofMillis(Silence.MS))
        assertTrue("a while ago", !Silence.stands(app))
    }
}
