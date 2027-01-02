package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.areaAll
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.indexAreas
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.freshMirror
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.families.checkCode
import com.hushos.app.data.families.checkMatch
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.newPerson
import com.hushos.app.ui.drive.DriveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/*
 * Round 6, items 1 and 3, through the real model, vault and FakeDrive: a family check that gets no answer keeps the marks
 * of the rows it keeps on screen, and a folder listing that opened its rows before a concurrent check found a fork shows
 * nothing of them after the fork's clear, which stays said.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamiliesModelRacesTest {
    /* Every unconfined scope this test made ends with it (UnconfinedScopes). */
    @After
    fun cancelUnconfinedScopes() = UnconfinedScopes.cancelAll()

    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    private class Host(var vault: Vault?) : FamilyHost {
        override val currentVault: Vault? get() = vault
        override val cacheDir: File = RuntimeEnvironment.getApplication().cacheDir
        override val state = MutableStateFlow(DriveState())
        override val familyScope = UnconfinedScopes.create()
        override fun item(id: String): Opened? = vault?.item(id)
        override fun updateState(change: (DriveState) -> DriveState) = state.update(change)
        override fun lostSession() = Unit
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "families-model-races-test")
        family = FamilyFixture(server)
    }

    @After
    fun close() = server.close()

    private fun vault() = RuntimeEnvironment.getApplication().let { Vault(it, DriveApi(Shared.session(it)!!)) }

    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 10_000
        while (!check()) {
            if (System.currentTimeMillis() > until) throw AssertionError(what)
            Thread.sleep(20)
        }
    }

    /*
     * #247 check, round 8: They match reads the member list and the server answers not-member while the family guard
     * can't be read, so the removal can't finish. The family shows the failure with its storage words (the sheet's Try
     * again), never Wiped, and the device record stays. Fails if the sheet's removal is published as Wiped whatever the
     * wipe left.
     */
    @Test
    fun theyMatchMeetingARemovalWhoseWipeFailsShowsTheFailureNotWiped() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val vault = vault()
        val host = Host(vault)
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        val sam = com.hushos.app.data.families.FamilyMemberRef(family.creator.id, "sam@example.org", "Sam Lindqvist")
        family.notMember = true
        val folder = vault.familyGuard.file.parentFile!!
        val words = try {
            assertTrue(folder.setExecutable(false, false) && folder.setReadable(false, false))
            runBlocking {
                val session = model.begin()!!
                val failed = model.run(session) { it.checkMatch(family.groupId, sam, 2uL, List(12) { "word" }) }!!.exceptionOrNull()
                model.removedDuringCheck(failed as com.hushos.app.data.families.FamilyRemovedNow, family.summary, session)
            }
        } finally {
            folder.setExecutable(true, false)
            folder.setReadable(true, false)
        }
        val state = model.states[family.groupId]
        assertTrue("a removal whose wipe failed was shown as $state", state is FamilyState.Failed)
        assertEquals((state as FamilyState.Failed).words, words)
        assertTrue(vault.families.records.read(family.member.id, family.groupId) != null)
    }

    /*
     * #247 check, round 6: a share of the family's file is kept on this phone and listed on On this phone, its thumbnail
     * drawn, before the family's first sync proves its folder. After that sync, On this phone no longer lists it and its
     * thumbnail is gone. Fails if the screens keep a purged share's rows.
     */
    @Test
    fun onThisPhoneDropsAShareFileOnceItsFolderIsProven() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        server.shareWithMe(family.fileId)
        server.pinGrace()
        val app = RuntimeEnvironment.getApplication()
        val vault = vault()
        val root = vault.mountShares().single().root!!
        // This phone holds the account (a kept file is only this account's to keep).
        com.hushos.app.data.account.AccountStore.of(app).adopt(com.hushos.app.data.drive.Shared.session(app)!!.userId)
        vault.keepDownloaded(root)
        val host = Host(vault)
        val thumb = "${family.fileId}@${root.node.currentVersion!!.id}"
        host.state.update { it.copy(offline = com.hushos.app.data.drive.Offline.entries(app), thumbnails = it.thumbnails + (thumb to byteArrayOf(1))) }
        assertTrue(host.state.value.offline.any { it.id == family.fileId })
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        assertFalse("On this phone still lists a share's file in a folder proven a family's", host.state.value.offline.any { it.id == family.fileId })
        assertFalse(thumb in host.state.value.thumbnails)
    }

    /*
     * Someone outside the family wrote a file into the folder: its row is marked. The family's next checks get no answer, or a
     * busy server's; the rows stay on screen, and so must the mark. A refusal takes both. Fails if an unanswered check drops the
     * verdicts without judging again, or if a busy server is taken for a refusal.
     */
    @Test
    fun aWarningSurvivesAnUnansweredRefresh() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val stranger = server.fileAs(newPerson(), family.rootId, "Note.txt", "not from the family".toByteArray())
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        runBlocking { model.refreshFolder(family.rootId) }
        val row = host.state.value.folders[family.rootId]!!.single { it.id == stranger }
        eventually("the row was never judged") { model.verdict(row) != null }
        val warned = model.verdict(row)!!
        assertNotNull("a file from outside the family carries no mark: $warned", warned.mark)
        // The connection drops before the server answers: no answer at all.
        server.beforeAnswer = { _, path -> if (path.startsWith("groups")) throw java.io.IOException("dropped") }
        runBlocking { model.refreshFamily(family.summary) }
        assertEquals(FamilyState.Failed(FamilyWords.NO_ANSWER, transient = true), model.states[family.groupId])
        assertTrue("the rows left the screen", host.state.value.folders.containsKey(family.rootId))
        assertEquals("the mark vanished on no answer", warned, model.verdict(row))
        server.beforeAnswer = null
        fun rosters(status: Int, code: String) { server.falseReply = { _, path -> if (path.endsWith("/rosters")) status to org.json.JSONObject().put("code", code).put("message", "Not now.") else null } }
        rosters(503, "unavailable")
        runBlocking { model.refreshFamily(family.summary) }
        assertTrue("${model.states[family.groupId]}", (model.states[family.groupId] as FamilyState.Failed).let { it.transient && it.words != FamilyWords.NO_ANSWER })
        assertTrue("a busy server closed the folder", host.state.value.folders.containsKey(family.rootId))
        assertEquals("the mark vanished on a busy server", warned, model.verdict(row))
        assertNotNull("a busy server took it out of search", model.indexable()[family.workspaceId.lowercase()] ?: model.indexable()[family.workspaceId])
        // A version no longer served closes the folder, and says so in its place.
        rosters(426, "unsupported")
        runBlocking { model.refreshFamily(family.summary) }
        assertFalse(host.state.value.folders.containsKey(family.rootId))
        assertEquals(FamilyProblem.Words(com.hushos.app.data.platform.Problems.UPDATE), model.problems[family.rootId])
        assertTrue(model.indexable().isEmpty())
        // No answer after it opens nothing.
        rosters(503, "unavailable")
        runBlocking { model.refreshFamily(family.summary); model.refreshFolder(family.rootId) }
        assertTrue("${model.states[family.groupId]}", (model.states[family.groupId] as FamilyState.Failed).outdated)
        assertFalse("a busy server opened a closed folder", host.state.value.folders.containsKey(family.rootId))
    }

    /*
     * The families' list refused, in HushOS's words or as something this app can't place, closes the family on screen and lets go of
     * nothing; no answer, a page in front of the server's included, leaves it. The next good list opens it again by itself. Fails if
     * a refused list leaves a family open, if a page closes it, if either costs the phone its record of the family, or if a server
     * that had families is never asked again.
     */
    @Test
    fun aRefusedListClosesWhatIsShownAndAGoodOneOpensIt() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        var at = 0L
        val model = FamiliesModel(host, now = { at })
        runBlocking { model.refreshFamilies(); model.refreshFolder(family.rootId) }
        fun open() = host.state.value.folders.containsKey(family.rootId) && model.states[family.groupId] is FamilyState.Accepted
        assertTrue(open())
        val sync = host.vault!!.families
        fun json(status: Int, code: String?) = status to org.json.JSONObject().apply { if (code != null) put("code", code) }.put("message", "Not now.")
        fun listed(answer: Pair<Int, org.json.JSONObject>?, page: Int? = null) {
            server.falseReply = answer?.let { { _, path -> if (path == "groups") it else null } }
            server.pageReply = page?.let { { _, path -> if (path == "groups") it else null } }
            runBlocking { model.refreshFamilies(force = true) }
            server.falseReply = null
            server.pageReply = null
        }
        for (answer in listOf(json(429, "rate-limited"), json(503, "unavailable"), json(404, null))) { listed(answer); assertTrue("$answer closed it", open()) }
        for (page in listOf(200, 403, 404, 426)) { listed(null, page); assertTrue("a page with $page closed it", open()) }
        assertTrue(model.served == true && sync.saves(family.groupId))
        for ((answer, words) in listOf(json(501, "unsupported") to "Families aren’t available on this server.", json(426, "unsupported") to com.hushos.app.data.platform.Problems.UPDATE,
            json(403, "not-today") to "Something went wrong. Try again in a moment.", (200 to org.json.JSONObject().put("groups", 1)) to "Something went wrong. Try again.")) {
            listed(answer)
            assertEquals("$answer", words, (model.states[family.groupId] as? FamilyState.Failed)?.words)
            assertFalse("$answer left the folder open", host.state.value.folders.containsKey(family.rootId))
            assertEquals(FamilyProblem.Words(words), model.problems[family.rootId])
            assertEquals(answer.first != 501, model.served)
            // Nothing of it goes from the phone for that.
            assertNotNull("$answer", sync.acceptedChain(family.groupId))
            assertFalse("$answer: an editor saves on", sync.saves(family.groupId))
            assertNotNull("$answer", sync.records.read(family.member.id, family.groupId))
            // By itself: the live sync asks on, though the server said it has no families, and shows it again.
            at += 2 * FAMILY_TICK_AGE_MS
            runBlocking { repeat(6) { model.tick() } }
            assertTrue("$answer: not opened again, ${model.states[family.groupId]}", open() && sync.saves(family.groupId))
        }
        // And at once by the folder's own Try again, which asks for the list too.
        listed(json(501, "unsupported"))
        runBlocking { model.reopen(family.rootId).join() }
        assertTrue("Try again didn't open it: ${model.states[family.groupId]}", open())
        // A server from before families answers for a route it doesn't have; nothing of a family was seen, so it isn't asked for good.
        val fresh = FamiliesModel(Host(vault()))
        server.falseReply = { _, path -> if (path == "groups") json(404, null) else null }
        runBlocking { fresh.refreshFamilies() }
        assertEquals(false, fresh.served)
        val asked = server.requests.count { it == "GET /api/groups" }
        runBlocking { repeat(12) { fresh.tick() } }
        assertEquals(asked, server.requests.count { it == "GET /api/groups" })
    }

    /*
     * While the families' list is refused, every way to ask about one family asks for the list: the folder's Try again, an open
     * editor's, the family's page, a join that just finished. So does a check that was out as it was refused. Fails if any opens the
     * family while the list is still refused, if one asks nothing, or if the list that comes then doesn't open it.
     */
    @Test
    fun onlyAListThatComesOpensAFamilyAfterARefusedOne() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies(); model.refreshFolder(family.rootId) }
        val file = host.state.value.folders[family.rootId]!!.single { it.id == family.fileId }
        fun open() = host.state.value.folders.containsKey(family.rootId) && model.states[family.groupId] is FamilyState.Accepted
        fun lists() = server.requests.count { it == "GET /api/groups" }
        // The turn a check that ends now would have taken.
        fun now() = host.vault!!.families.revise()
        fun json(code: String?) = org.json.JSONObject().put("message", "Not now.").apply { if (code != null) put("code", code) }
        for (refusal in listOf(501 to json("unsupported"), 404 to json("not-found"), 426 to json("unsupported"), 403 to json("not-today"), 200 to org.json.JSONObject().put("groups", 1))) {
            val before = model.states[family.groupId] as FamilyState.Accepted
            server.falseReply = { _, path -> if (path == "groups") refusal else null }
            val session = model.begin()!!
            // Heard first by a pass, or by a join that just finished.
            runBlocking { if (refusal.first == 403) model.joined(family.groupId, before, session, now()) else model.refreshFamilies(force = true) }
            assertFalse("$refusal", open())
            for ((what, ask) in listOf<Pair<String, suspend () -> Unit>>("the page" to { model.refreshFamily(family.summary) }, "the folder" to { model.reopen(family.rootId).join() },
                "the editor" to { model.checkAgain(file) }, "the join screen" to { model.refreshFamily(family.summary, fromJoin = true) },
                "a join" to { model.joined(family.groupId, before, session, now()) }, "Home" to { model.refreshFamilies() })) {
                val asked = lists()
                runBlocking { ask() }
                eventually("$refusal: $what asked nothing") { lists() > asked }
                assertFalse("$refusal: $what opened it", open())
            }
            // A check that was out, and what it found.
            assertFalse("$refusal", runBlocking { model.adopt(before, family.summary, session, now()) } || open())
            // No answer after it is no list that came.
            server.falseReply = { _, path -> if (path == "groups") 503 to json("unavailable") else null }
            runBlocking { model.refreshFamily(family.summary) }
            assertFalse("$refusal, then a busy server", open())
            server.falseReply = null
            model.checkAgain(file)
            eventually("$refusal: the list that came didn't open it") { open() }
            assertTrue(host.vault!!.families.saves(family.groupId))
        }
    }

    /* The next question for `path` held until `let`, while others are answered. */
    private inner class Held(path: String) {
        private val reached = CountDownLatch(1)
        private val go = CountDownLatch(1)
        private val first = java.util.concurrent.atomic.AtomicBoolean(true)
        init {
            server.beforeAnswer = { _, asked -> if (asked == path && first.getAndSet(false)) { reached.countDown(); go.await(10, TimeUnit.SECONDS) } }
        }
        fun out() = assertTrue("never asked", reached.await(10, TimeUnit.SECONDS))
        fun let() { assertTrue("held too long", go.count == 1L); go.countDown() }
    }
    private val refusedList = { _: String, path: String -> if (path == "groups") 200 to org.json.JSONObject().put("groups", 1) else null }

    /*
     * A check of a family is still out, listing its folders, as the families' list is refused and the next one comes, with another
     * name for it; then something asks with what it was called before. Fails if the family stays closed after it, for want of a
     * check of its own, or if its old name comes back.
     */
    @Test
    fun aListThatComesDuringACheckOpensTheFamily() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        fun open() = host.state.value.folders.containsKey(family.rootId) && model.states[family.groupId] is FamilyState.Accepted
        runBlocking { model.refreshFamilies(); model.refreshFolder(family.rootId) }
        val listing = Held("drive/nodes/${family.rootId}/children")
        val check = host.familyScope.launch { model.refreshFamily(family.summary) }
        listing.out()
        server.falseReply = refusedList
        runBlocking { model.refreshFamilies(force = true) }
        assertFalse(open())
        server.falseReply = null
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            served?.invoke(method, segments, query, body)?.also { (_, answer) ->
                if (method == "GET" && segments == listOf("groups")) answer.getJSONArray("groups").getJSONObject(0).put("name", "Renamed")
            }
        }
        runBlocking { model.refreshFamilies(force = true); model.refreshFamily(family.summary) }
        listing.let()
        runBlocking { check.join() }
        eventually("${model.states[family.groupId]}") { open() }
        assertEquals("Renamed", host.vault!!.families.nameOf(family.groupId))
    }

    /*
     * A families' list asked for earlier is refused after a later one came. Fails if the family closes for it or an open editor
     * stops saving, or if a refusal asked for later closes nothing, or whatever an earlier one ends with opens it after that. The
     * Files app's vault may be the one refused: an editor of this one saves no more by that either.
     */
    @Test
    fun anEarlierListRefusedLateClosesNothing() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        fun open() = host.state.value.folders.containsKey(family.rootId) && model.states[family.groupId] is FamilyState.Accepted
        runBlocking { model.refreshFamilies(); model.refreshFolder(family.rootId) }
        val list = Held("groups")
        val earlier = host.familyScope.launch { model.refreshFamilies(force = true) }
        list.out()
        runBlocking { model.refreshFamilies(force = true) }
        assertTrue(open())
        server.falseReply = refusedList
        list.let()
        runBlocking { earlier.join() }
        assertTrue("${model.states[family.groupId]}", open())
        assertTrue(host.vault!!.families.saves(family.groupId))
        val files = vault().families
        for ((earliest, elsewhere) in listOf(refusedList to false, null to false, refusedList to true, null to true)) {
            server.falseReply = null
            val late = Held("groups")
            val first = host.familyScope.launch { model.refreshFamilies(force = true) }
            late.out()
            runBlocking { model.refreshFamilies(force = true) }
            eventually("${model.states[family.groupId]}") { open() }
            server.falseReply = refusedList
            if (elsewhere) assertTrue(runCatching { files.list() }.isFailure) else runBlocking { model.refreshFamilies(force = true) }
            assertFalse("saves while it stands, refused elsewhere: $elsewhere", host.vault!!.families.saves(family.groupId))
            server.falseReply = earliest
            late.let()
            runBlocking { first.join() }
            assertFalse("opened, refused elsewhere: $elsewhere", open())
            assertFalse("saves, refused elsewhere: $elsewhere", host.vault!!.families.saves(family.groupId))
        }
    }

    /*
     * The Files app's vault is refused the families' list, and then gets one; nobody touches the screens. Fails if an editor of the
     * app's vault, or another change of it, goes on by the check from before the refusal; if a check that was out meanwhile counts
     * as one since; or if nothing checks the family again by itself, so that the save never goes. And before it all: a first check
     * that opened the folders and then got no answer lets nothing go either.
     */
    @Test
    fun aSaveGoesAgainOnceTheFamilyWasCheckedSinceTheRefusal() {
        family.storePin(family.pin(listOf(family.r1)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        val vault = host.vault!!
        server.falseReply = { method, path -> if (method == "PUT" && path == "auth/settings") 503 to org.json.JSONObject().put("message", "Not now.") else null }
        runBlocking { model.tick() }
        assertNotNull("its folders are open", vault.item(family.workspaceId, family.rootId))
        val early = runCatching { vault.createFolder(family.rootId, "Trips") }.exceptionOrNull()
        assertTrue("$early", early is com.hushos.app.data.trust.GuardLate)
        server.falseReply = null
        runBlocking { model.refreshFamilies(force = true); model.refreshFolder(family.rootId) }
        val (root, file) = vault.item(family.workspaceId, family.rootId)!! to host.state.value.folders[family.rootId]!!.single { it.id == family.fileId }
        val start = com.hushos.app.data.editor.TextSave.runs(com.hushos.app.data.transfers.VaultSaveWriter(vault) { com.hushos.app.data.account.StorageAllowance(1L shl 40, 0L, 1L shl 40) },
            com.hushos.app.data.transfers.SaveRunJournal.of(RuntimeEnvironment.getApplication()))
        fun save() = com.hushos.app.data.editor.TextSave.version("after".toByteArray(), file, root, file.node.currentVersion?.id, start, confirmed = model.saves(file))
        fun writes() = server.requests.count { it.startsWith("POST /api/drive/uploads") || it.startsWith("POST /api/drive/folders") }
        val files = vault().families
        val rosters = Held("groups/${family.groupId}/rosters")
        val check = host.familyScope.launch { model.refreshFamily(family.summary) }
        rosters.out()
        server.falseReply = refusedList
        assertTrue(runCatching { files.list() }.isFailure)
        for (there in listOf(false, true)) {
            if (there) { server.falseReply = null; files.list() }
            assertTrue("the list came: $there", runCatching { save() }.exceptionOrNull() is com.hushos.app.data.editor.TextEditing.AccessUnsure)
            assertTrue("the list came: $there", runCatching { vault.createFolder(family.rootId, "Trips") }.exceptionOrNull() is com.hushos.app.data.trust.GuardLate)
        }
        rosters.let()
        runBlocking { check.join() }
        assertFalse("a check begun before the refusal", vault.families.saves(family.groupId))
        assertEquals(0, writes())
        // The next one, still out at its last question: whether this account is in it is open until that is answered.
        val last = Held("groups/${family.groupId}")
        val next = host.familyScope.launch { model.tick() }
        last.out()
        assertFalse("before the check ended", vault.families.saves(family.groupId))
        assertTrue(runCatching { vault.createFolder(family.rootId, "Trips") }.exceptionOrNull() is com.hushos.app.data.trust.GuardLate)
        last.let()
        runBlocking { next.join() }
        assertTrue("${save()}", vault.families.saves(family.groupId))
        vault.createFolder(family.rootId, "Trips")
        assertTrue(writes() > 1)
    }

    /*
     * The list refused to the Files app's vault alone, nothing asked by the app itself: the family open in it closes, and the next list
     * opens it. Fails if it stays open until the app asks. Heard as another session has begun, it closes nothing of that one's.
     */
    @Test
    fun aListRefusedElsewhereClosesWhatIsOpenHereInItsOwnSession() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        fun open() = host.state.value.folders.containsKey(family.rootId) && model.states[family.groupId] is FamilyState.Accepted
        fun refused() {
            server.falseReply = refusedList
            assertTrue(runCatching { vault().families.list() }.isFailure)
            server.falseReply = null
        }
        runBlocking { model.refreshFamilies(); model.refreshFolder(family.rootId) }
        val asked = server.requests.count { it == "GET /api/groups" }
        refused()
        eventually("still open") { !open() }
        assertEquals("the app asked for nothing itself", asked + 1, server.requests.count { it == "GET /api/groups" })
        assertTrue((model.states[family.groupId] as FamilyState.Failed).words.isNotEmpty())
        runBlocking { model.refreshFamilies(force = true); model.refreshFolder(family.rootId) }
        assertTrue(open())
        // From here on somebody else has the app, and only the last one's vaults hear the refusal.
        host.vault = vault()
        refused()
        runBlocking { host.familyScope.launch { }.join(); kotlinx.coroutines.delay(200) }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
    }

    /* The list refused to the Files app's vault alone, and an open editor's Try again. Fails if that checks the family and not the list, so that it never saves. */
    @Test
    fun tryAgainAfterARefusalElsewhereAsksForTheList() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies(); model.refreshFolder(family.rootId) }
        val file = host.state.value.folders[family.rootId]!!.single { it.id == family.fileId }
        server.falseReply = refusedList
        assertTrue(runCatching { vault().families.list() }.isFailure)
        assertFalse(model.savesNow(file))
        server.falseReply = null
        model.checkAgain(file)
        eventually("still shut") { model.savesNow(file) }
    }

    /*
     * A family folder's own listing gets no answer, a busy server's or a page's: its rows stay. A refusal of the folder in HushOS's
     * words takes them. Fails if a busy server empties an open folder, or if a refusal leaves it.
     */
    @Test
    fun aFoldersListingWithoutAnAnswerKeepsItsRows() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies(); model.refreshFolder(family.rootId) }
        fun shown() = host.state.value.folders.containsKey(family.rootId)
        assertTrue(shown())
        val listing = { path: String -> path == "drive/nodes/${family.rootId}/children" }
        fun coded(status: Int, code: String) { server.falseReply = { _, path -> if (listing(path)) status to org.json.JSONObject().put("code", code).put("message", "Not now.") else null } }
        for (status in listOf(429, 503)) {
            coded(status, "unavailable")
            runBlocking { model.refreshFolder(family.rootId) }
            assertTrue("$status emptied the folder", shown() && model.problems[family.rootId] == null)
        }
        server.falseReply = null
        for (status in listOf(200, 403, 404)) {
            server.pageReply = { _, path -> if (listing(path)) status else null }
            runBlocking { model.refreshFolder(family.rootId) }
            assertTrue("a page with $status emptied the folder", shown() && model.problems[family.rootId] == null)
        }
        server.pageReply = null
        // A code or words alone are somebody else's.
        for ((status, body) in listOf(403 to org.json.JSONObject().put("message", "Access denied"), 404 to org.json.JSONObject().put("code", "blocked"))) {
            server.falseReply = { _, path -> if (listing(path)) status to body else null }
            runBlocking { model.refreshFolder(family.rootId) }
            assertTrue("$body emptied the folder", shown() && model.problems[family.rootId] == null)
        }
        for ((status, code) in listOf(403 to "forbidden", 403 to "not-today", 404 to "not-found", 501 to "unsupported")) {
            coded(status, code)
            runBlocking { model.refreshFolder(family.rootId) }
            assertTrue("$status left the folder open", !shown() && model.problems[family.rootId] != null)
            server.falseReply = null
            runBlocking { model.refreshFolder(family.rootId) }
            assertTrue(shown())
        }
    }

    /*
     * Files from outside the family, shown in Home's Recent and in Search's hits from a folder never browsed (the family
     * folder's index), carry their marks; the family is checked again and accepted, which drops every verdict of the
     * family. The marks are judged again for those rows too. Fails if only browsed folders' rows are judged again: the
     * warnings would silently go.
     */
    @Test
    fun marksInRecentAndSearchAreJudgedAgainAfterACheck() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val note = server.fileAs(newPerson(), family.rootId, "Note.txt", "not from the family".toByteArray())
        val memo = server.fileAs(newPerson(), family.rootId, "Memo.txt", "not from the family either".toByteArray())
        freshMirror()
        val vault = vault()
        val host = Host(vault)
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        vault.buildCatalogue()
        vault.indexAreas(model.indexable())
        val rows = vault.areaAll()
        val recent = rows.single { it.id == note }
        val hit = rows.single { it.id == memo }
        assertTrue(host.state.value.folders.isEmpty())
        host.state.update { it.copy(recents = listOf(recent)) }
        model.showing(listOf(hit))
        model.judge(listOf(recent, hit))
        eventually("the rows were never judged") { model.verdict(recent)?.mark != null && model.verdict(hit)?.mark != null }
        runBlocking { model.refreshFamily(family.summary) }
        eventually("a mark in Recent or Search went with the check") { model.verdict(recent)?.mark != null && model.verdict(hit)?.mark != null }
    }

    /*
     * Home's Recent and search's latest rows hold a family folder's file (its index) beside this account's own; the
     * server then says this account is not in the family. The family's rows leave both lists in the clear itself, this
     * account's stay, and a Recent read begun before the clear never publishes the family's rows again (`stillShown`).
     * Fails if the clear leaves Recent's rows, or a late read puts them back.
     */
    @Test
    fun aRemovalTakesTheFamilysRowsOutOfRecentAndAReadBegunBeforeIt() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val notes = server.file(server.root, "Notes.txt", "mine".toByteArray())
        freshMirror()
        val vault = vault()
        val host = Host(vault)
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        vault.buildCatalogue()
        assertEquals(true, runBlocking { model.index() })
        // A Recent read made while the family stood, published only after the clear below.
        val read = vault.recents(families = true).rows
        assertTrue("Recent read ${read.map { it.name to it.id }}, wanted Notes.txt $notes and Recipes.txt ${family.fileId} (catalogue ${vault.catalogueState})",
            notes in read.map { it.id } && family.fileId in read.map { it.id })
        val mine = read.map { it.id }.filter { it != family.fileId }
        host.state.update { it.copy(recents = read, latest = read) }
        family.notMember = true
        runBlocking { model.refreshFamily(family.summary) }
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertEquals(mine, host.state.value.recents.map { it.id })
        assertEquals(mine, host.state.value.latest.map { it.id })
        assertEquals(mine, model.stillShown(read, vault.ownWorkspaceId).map { it.id })
    }

    /*
     * Round 9, item 1 (the screen's side): the server replays older settings and the family's check is refused. Listing
     * its folder again neither shows its rows nor clears the refusal's words. Fails if a refusal leaves the folder listable.
     */
    @Test
    fun aRefusedFamilysFolderStaysRefused() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val older = server.settingsSnapshot()
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        runBlocking { model.refreshFolder(family.rootId) }
        assertTrue(host.state.value.folders.containsKey(family.rootId))
        server.editSettings { }
        host.vault!!.loadSettings()
        older()
        // The next check reads the settings afresh rather than the copy one read serves for a while (Vault.settingsToLook):
        // as after any guard write here, which moves the generation, and with no check already under way answering for it.
        host.vault!!.memory.generation.incrementAndGet()
        while (model.syncing[family.groupId] == true) Thread.sleep(10)
        runBlocking { model.refreshFamily(family.summary) }
        val refused = model.states[family.groupId]
        assertTrue("$refused", refused is FamilyState.Failed && !refused.transient)
        val words = model.problems[family.rootId]
        assertNotNull(words)
        runBlocking { model.refreshFolder(family.rootId) }
        assertFalse("the refused family's rows came back", host.state.value.folders.containsKey(family.rootId))
        assertEquals("the refusal's words were cleared", words, model.problems[family.rootId])
    }

    /*
     * Round 10, item 1: a background check holds the family's turn when Check it's Sam starts; the member check waits
     * behind it, and its own sync then finds a fork. The background check shows Accepted first, and the member check's
     * fork, a later look, shows over it; an older Accepted then shows nothing. Fails if answers are ordered by when they
     * were asked for rather than by when they ran.
     */
    @Test
    fun aCheckQueuedBehindARefreshThatFindsAForkPublishesTheFork() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        val accepted = model.states[family.groupId] as FamilyState.Accepted
        val waiting = CountDownLatch(1)
        val release = CountDownLatch(1)
        val reads = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path == "groups/${family.groupId}/rosters") {
                // The background check's read is held in its turn; the member check's, later, finds the fork.
                if (reads.incrementAndGet() == 1) { waiting.countDown(); release.await(10, TimeUnit.SECONDS) }
                else family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
            }
        }
        val refresh = kotlin.concurrent.thread { runBlocking { model.refreshFamily(family.summary) } }
        assertTrue(waiting.await(10, TimeUnit.SECONDS))
        val session = model.begin()!!
        var start: com.hushos.app.data.families.CheckStart? = null
        val check = kotlin.concurrent.thread { start = runBlocking { model.run<com.hushos.app.data.families.CheckStart>(session) { it.checkCode(family.summary, family.creator.id) } }?.getOrThrow() }
        Thread.sleep(300)
        release.countDown()
        refresh.join(10_000)
        check.join(10_000)
        // The check's sync met the fork, and a refusal any sync meets reaches the screens (FamilySync.takeRemovals): the
        // fork shows already, and the refresh's older acceptance, landing after it, never covers it.
        assertTrue("${model.states[family.groupId]}", model.states[family.groupId] is FamilyState.Fork)
        val found = start ?: throw AssertionError("the member check never finished")
        assertTrue("${found.state}", found.state is FamilyState.Fork)
        assertTrue("the fork found later was dropped", runBlocking { model.adopt(found.state, family.summary, session, found.revision) })
        assertTrue(model.states[family.groupId] is FamilyState.Fork)
        assertFalse("an older acceptance was shown over the fork", runBlocking { model.adopt(accepted, family.summary, session, found.revision!! - 1) })
        assertTrue(model.states[family.groupId] is FamilyState.Fork)
    }

    /*
     * Round 9, item 2: Check it's Sam's own sync answered Accepted, but a fork was shown before that answer landed. The
     * older answer publishes nothing over the fork. Fails if adopting a check's result ignores what was shown since.
     */
    @Test
    fun aCheckResultThatLandsAfterAForkPublishesNothing() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        val accepted = model.states[family.groupId] as FamilyState.Accepted
        val session = model.begin()!!
        // The check's own sync ran first (revision 1); the fork, found by a later sync, is on screen.
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        runBlocking { model.refreshFamily(family.summary) }
        assertTrue(model.states[family.groupId] is FamilyState.Fork)
        assertFalse("an older check result was shown", runBlocking { model.adopt(accepted, family.summary, session, 1L) })
        assertTrue("the fork was overwritten", model.states[family.groupId] is FamilyState.Fork)
        assertEquals(FamilyProblem.Words(FamilyWords.OPEN_AGAIN), model.problems[family.rootId])
    }

    /*
     * Round 16, item 1: Check it's Sam's sync accepted the family; then the families list no longer names it and the
     * server says not-member, so the list's reconcile wipes it. The check's Accepted, adopted only after, doesn't replace
     * Wiped. Fails if a removal found by the list publishes without a revision.
     */
    @Test
    fun aCheckResultAdoptedAfterAReconcileWipeDoesNotReplaceIt() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        val session = model.begin()!!
        val start = runBlocking { model.run<com.hushos.app.data.families.CheckStart>(session) { it.checkCode(family.summary, family.creator.id) } }!!.getOrThrow()
        assertTrue(start.state is FamilyState.Accepted)
        family.listed = false
        family.notMember = true
        runBlocking { model.refreshFamilies(force = true) }
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertFalse("an older check's Accepted was shown after the removal", runBlocking { model.adopt(start.state, family.summary, session, start.revision) })
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
    }

    /*
     * Round 15, item 1: after a fork cleared the family, a redraw (a restore, a sync's relist) asks for the folders on
     * screen again. The family's folder goes through its family and brings nothing back; only the drive's own folders
     * are handed back to be listed plainly. Fails if a redraw lists and merges a family folder itself.
     */
    @Test
    fun aRedrawAfterAForkClearBringsNothingBack() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        runBlocking { model.refreshFolder(family.rootId) }
        assertTrue(host.state.value.folders.containsKey(family.rootId))
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        runBlocking { model.refreshFamily(family.summary) }
        assertTrue(model.states[family.groupId] is FamilyState.Fork)
        val words = model.problems[family.rootId]
        assertNotNull(words)
        val plain = runBlocking { model.relist(listOf(family.rootId, "personal-folder")) }
        assertEquals("a family folder was handed back to be listed plainly", listOf("personal-folder"), plain)
        assertFalse("the forked family's rows came back", host.state.value.folders.containsKey(family.rootId))
        assertEquals(words, model.problems[family.rootId])
    }

    /*
     * Round 11 review (a): two listings of one family folder overlap. The first opens the file under its old name and is
     * held; the file is renamed and a second listing shows the new name. The first then lands: it shows nothing, so the
     * newer row (and the verdict judged for it) stays. Fails if an older listing landing last puts back older rows.
     */
    @Test
    fun anOlderListingThatLandsLastShowsNothing() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        val executor = Executors.newSingleThreadExecutor()
        val stall = CountDownLatch(1)
        var held = false
        server.beforeAnswer = { method, path ->
            if (!held && method == "GET" && path == "drive/nodes/${family.rootId}/children") {
                held = true
                executor.execute { stall.await(10, TimeUnit.SECONDS) }
            }
        }
        val first = CoroutineScope(executor.asCoroutineDispatcher()).launch { model.refreshFolder(family.rootId) }
        eventually("the first listing never opened its rows") { host.vault?.item(family.fileId)?.name == "Recipes.txt" }
        server.beforeAnswer = null
        server.renameAs(family.fileId, "Recipes (Sam).txt")
        runBlocking { model.refreshFolder(family.rootId) }
        assertEquals(listOf("Recipes (Sam).txt"), host.state.value.folders[family.rootId]?.map { it.name })
        stall.countDown()
        runBlocking { first.join() }
        executor.shutdown()
        assertEquals("an older listing put back the old row", listOf("Recipes (Sam).txt"), host.state.value.folders[family.rootId]?.map { it.name })
    }

    /*
     * The folder's listing has opened its rows but not yet shown them when the family's check finds a fork and clears the
     * family. The listing then resumes: it shows nothing, and the fork's words stay in the folder. Fails if only a removal
     * stops a listing that began before the clear.
     */
    @Test
    fun aListingThatResumesAfterAForkClearPublishesNothing() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        // The listing's own thread, held once its rows are opened: what follows the listing waits behind `stall`.
        val executor = Executors.newSingleThreadExecutor()
        val stall = CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path == "drive/nodes/${family.rootId}/children") executor.execute { stall.await(10, TimeUnit.SECONDS) }
        }
        val listing = CoroutineScope(executor.asCoroutineDispatcher()).launch { model.refreshFolder(family.rootId) }
        eventually("the listing never opened its rows") { host.vault?.item(family.fileId) != null }
        server.beforeAnswer = null
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        runBlocking { model.refreshFamily(family.summary) }
        assertTrue("${model.states[family.groupId]}", model.states[family.groupId] is FamilyState.Fork)
        assertEquals(FamilyProblem.Words(FamilyWords.OPEN_AGAIN), model.problems[family.rootId])
        stall.countDown()
        runBlocking { listing.join() }
        executor.shutdown()
        assertFalse("the fork's rows came back", host.state.value.folders.containsKey(family.rootId))
        assertEquals("the fork's words were cleared", FamilyProblem.Words(FamilyWords.OPEN_AGAIN), model.problems[family.rootId])
    }

    /*
     * A redraw after a sync shows a family file in Recent that no listing ever judged: it gets its family's verdict, as from
     * Recent's own load. Fails if rows put in Recent wait for some later check of the family for their mark.
     */
    @Test
    fun rowsShownInRecentAreJudged() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        freshMirror()
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        val vault = host.vault!!
        vault.buildCatalogue()
        vault.indexAreas(mapOf(family.workspaceId to family.groupId))
        val added = server.file(family.rootId, "Lease.pdf", "lease".toByteArray())
        vault.indexAreas(mapOf(family.workspaceId to family.groupId))
        model.showRecents(vault.recents(families = true), vault)
        val row = host.state.value.recents.single { it.id == added }
        eventually("Recent's family row was never judged") { model.verdict(row) != null }
    }

    /*
     * Sam's key change reaches the subfolder this person has open: its row on screen is the one from when it was opened, the
     * vault's is the re-keyed one its refresh read. New folder and the file tools are offered again. Fails if the folder is
     * judged by the row it was opened with, and waits until it is left.
     */
    @Test
    fun aFolderTheKeyChangeReachedStopsWaitingWhileItIsOpen() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val trips = server.folder(family.rootId, "Trips")
        val host = Host(vault())
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        val open = host.vault!!.listChildren(family.rootId, family.workspaceId).single { it.id == trips }
        assertFalse(model.waiting(open))
        family.replaceKeys()
        // The check starts this phone's own walk too, which re-keys the folder and drops its row to be read again: held, so
        // the only re-key is the other device's, whenever the walk would have come to it.
        val walk = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "GET" && path == "drive/nodes/${family.rootId}/rotation/work") walk.await(30, TimeUnit.SECONDS) }
        try {
            runBlocking { model.refreshFamilies(force = true) }
            assertTrue("the change hasn't reached it", model.waiting(open))
            server.rekeyedElsewhere(family.rootId, trips)
            host.vault!!.listChildren(trips, family.workspaceId)
            assertFalse("judged by the row it was opened with", model.waiting(open))
        } finally {
            walk.countDown()
        }
    }
}
