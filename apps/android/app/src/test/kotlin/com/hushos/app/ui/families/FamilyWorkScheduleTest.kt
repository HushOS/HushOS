package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.LIST_WAIT_MS
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.drive.DriveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/*
 * Whether the app keeps the background family check scheduled (FamilyHost.familyWork) through the real model, vault and
 * FakeDrive: while the account is in a family, and while this phone still keeps a family the server hasn't confirmed it
 * left; only once nothing is listed and nothing is kept does it go.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyWorkScheduleTest {
    /* Every unconfined scope this test made ends with it (UnconfinedScopes). */
    @After
    fun cancelUnconfinedScopes() = UnconfinedScopes.cancelAll()

    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    private class Host(val vault: Vault) : FamilyHost {
        override val currentVault: Vault get() = vault
        override val cacheDir: File = RuntimeEnvironment.getApplication().cacheDir
        override val state = MutableStateFlow(DriveState())
        override val familyScope = UnconfinedScopes.create()
        val scheduled = ArrayList<Boolean>()
        override fun item(id: String): Opened? = vault.item(id)
        override fun updateState(change: (DriveState) -> DriveState) = state.update(change)
        @Volatile var lost = 0
        override fun lostSession() { lost++ }
        override fun familyWork(inFamily: Boolean) { scheduled.add(inFamily) }
        @Volatile var soon = 0
        override fun walkSoon() { soon++ }
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-work-schedule-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
    }

    @After
    fun close() = server.close()

    /* A family's file on screen before its family is known here: each version couldn't be checked. Fails if none is found to have anything wrong. */
    @Test
    fun aVersionWhoseFamilyIsntKnownCouldntBeChecked() {
        val app = RuntimeEnvironment.getApplication()
        val file = server.file(server.root, "plan.txt", "first".toByteArray())
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val item = host.vault.listChildren(server.root).single { it.id == file }
        val versions = host.vault.versions(item)
        assertEquals(versions.map { it.id }.toSet(), runBlocking { FamiliesModel(host).versionMarks(item, versions) }.keys)
    }

    /*
     * A member's phone (Maya manages nothing here) sees the folder's list of shares at each family check, on screen and in
     * the background: it may be the one that walks the key change after someone is removed. Nothing is kept while the member
     * list still has someone the server no longer lists as active (it tells a member no more than that). Fails if only
     * managers' phones read the list, if either check leaves the mark where it was (what that person shared would then end
     * with them), or if a member's phone keeps a list read while someone has left unmarked.
     */
    @Test
    fun aMembersPhoneSeesWhatIsSharedAtEveryCheck() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        val kind = com.hushos.app.data.families.FAMILY_SHARES_KIND
        // Another member's write of the list, which moves nothing this phone keeps.
        fun listed(count: Int) {
            val rosters = family.chain.map { com.hushos.core.base64urlEncode(it.statement) }
            val ledger = host.vault.areaLedger
            val current = family.documents[kind]?.let { (version, envelope) -> ledger.openDocument(family.workspaceId, kind, version.toULong(), com.hushos.core.base64urlDecode(envelope)) }
            val entries = (1..count).map { com.hushos.core.FamilyListEntry("$it".repeat(42) + "A", family.fileId, "0a0a0a0a-0000-4000-8000-00000000000$it") }
            val signed = ledger.familySharesSign(family.workspaceId, current, null, rosters, entries, host.vault.identityKeys(), null)
            family.documents[kind] = count to com.hushos.core.base64urlEncode(ledger.sealDocument(family.workspaceId, kind, count.toULong(), signed.document).envelope)
        }
        fun seen() = host.vault.familyShares.read(family.member.id, family.workspaceId).mark?.seen?.maxOfOrNull { it.listVersion }
        listed(1)
        runBlocking { model.refreshFamilies(force = true) }
        assertEquals("on screen", 1uL, seen())
        listed(2)
        com.hushos.app.data.FamilyWalkWork.run(app, host.vault, stop = {})
        assertEquals("in the background", 2uL, seen())
        listed(3)
        val served = server.extraRoutes
        // Sam has left: gone from the server's list, still on the signed one.
        server.extraRoutes = { method, segments, query, body ->
            served?.invoke(method, segments, query, body)?.also { (_, answer) ->
                if (method == "GET" && segments == listOf("groups", family.groupId)) answer.getJSONArray("members").getJSONObject(0).put("state", "left")
            }
        }
        runBlocking { model.refreshFamilies(force = true) }
        com.hushos.app.data.FamilyWalkWork.run(app, host.vault, stop = {})
        assertEquals("nothing while someone has left unmarked", 2uL, seen())
    }

    /*
     * A member's phone whose key change waits for the folder's list of shares: the family page says what comes next, as no
     * failure, and the change is walked again two minutes later, however often it waited. Fails if the wait is said as a
     * stop, tried again at once or with a growing delay, or counted as an attempt (a real failure after it would then wait
     * longer than the first one does), or if the wait, or a check during it, sends the background work to scan the folder again.
     */
    @Test
    fun aKeyChangeWaitingForTheListIsSaidAndCountsNoAttempt() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        var clock = 10_000_000L
        val model = FamiliesModel(host) { clock }
        fun until(what: String, check: () -> Boolean) {
            val end = System.currentTimeMillis() + 10_000
            while (!check() && System.currentTimeMillis() < end) Thread.sleep(20)
            assertTrue(what, check())
        }
        runBlocking { model.refreshFamilies() }
        val kind = com.hushos.app.data.families.FAMILY_SHARES_KIND
        val rosters = family.chain.map { com.hushos.core.base64urlEncode(it.statement) }
        // Two lists, each the folder's first: this phone sees one, and the other is written over it, out of turn.
        fun first(digit: Int, version: Int) {
            val ledger = host.vault.areaLedger
            val entry = com.hushos.core.FamilyListEntry("$digit".repeat(42) + "A", family.fileId, "0a0a0a0a-0000-4000-8000-00000000000$digit")
            val signed = ledger.familySharesSign(family.workspaceId, null, null, rosters, listOf(entry), host.vault.identityKeys(), null)
            family.documents[kind] = version to com.hushos.core.base64urlEncode(ledger.sealDocument(family.workspaceId, kind, version.toULong(), signed.document).envelope)
        }
        first(1, version = 1)
        runBlocking { model.refreshFamilies(force = true) }
        assertEquals(1uL, host.vault.familyShares.read(family.member.id, family.workspaceId).mark?.documentVersion)
        first(2, version = 2)
        family.replaceKeys(resealDocuments = true)
        server.rotationShares[family.fileId] = mutableListOf(org.json.JSONObject().put("id", "0b0b0b0b-0000-4000-8000-000000000001")
            .put("granteeUserId", server.grace.id.lowercase()).put("grantee", server.grace.served.toJson()).put("record", org.json.JSONObject.NULL))
        var fails = false
        var asked = 0
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.takeLast(2) == listOf("rotation", "work")) {
                asked++
                if (fails) 500 to org.json.JSONObject().put("message", "Not now.") else served?.invoke(method, segments, query, body)
            } else served?.invoke(method, segments, query, body)
        }
        val shown = { model.walks[family.workspaceId.lowercase()] }
        val walking = { host.familyScope.coroutineContext[kotlinx.coroutines.Job]!!.children.any { it.isActive } }
        fun check() = runBlocking { model.refreshFamilies(force = true) }
        check()
        until("waits, and says so: ${shown()}") { shown()?.waiting == com.hushos.app.data.families.LIST_WAITS && shown()?.error == null }
        repeat(2) {
            val before = asked
            val soon = host.soon
            clock += LIST_WAIT_MS - 1
            check()
            Thread.sleep(200)
            assertEquals("walked again before two minutes", before, asked)
            assertEquals("the background work asked for it", it + 1, soon)
            assertEquals("the background work asked for it during the wait", soon, host.soon)
            clock += 1
            check()
            until("walked again after two minutes") { asked > before }
            // The wait stays on screen while it is walked again, so the walk's own end is what the clock may move on after.
            until("still walking") { !walking() }
            assertEquals("waits again", com.hushos.app.data.families.LIST_WAITS, shown()?.waiting)
        }
        fails = true
        clock += LIST_WAIT_MS
        check()
        until("stopped: ${shown()}") { shown()?.error != null }
        assertEquals("the wait's line stays beside a failure", null, shown()?.waiting)
        val before = asked
        clock += walkWait(1)
        check()
        until("the first failure, however often it waited") { asked > before }
    }

    /*
     * Shares a repair left off while the app was closed are said once the family is on screen, by name, and once only; and a
     * model whose screens are gone hears of no more. Fails if what a background check left is never said, is said again at every
     * check, or if each model that went stays held by what tells it.
     */
    @Test
    fun whatARepairLeftOffWithTheAppClosedIsSaidOnceTheFamilyIsShown() {
        val app = RuntimeEnvironment.getApplication()
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        val said = java.util.Collections.synchronizedList(ArrayList<Pair<String, Boolean>>())
        val host = object : FamilyHost by Host(vault) {
            override fun notice(text: String, untilRead: Boolean) { said.add(text to untilRead) }
        }
        vault.familyShares.tell(family.member.id, family.workspaceId, listOf(family.fileId.lowercase()))
        val before = com.hushos.app.data.families.FamilySharesEnding.listening
        val model = FamiliesModel(host)
        assertEquals(before + 1, com.hushos.app.data.families.FamilySharesEnding.listening)
        fun until(what: String, check: () -> Boolean) {
            val end = System.currentTimeMillis() + 10_000
            while (!check() && System.currentTimeMillis() < end) Thread.sleep(20)
            assertTrue(what, check())
        }
        runBlocking { model.refreshFamilies() }
        until("said: $said") { said.size == 1 }
        val folder = model.shown.getValue(family.groupId).areas.single().name
        val name = vault.item(family.workspaceId, family.fileId)!!.name
        assertEquals("Some shares of “$name” in “$folder” will end. If someone loses access, share with them again." to true, said.single())
        assertTrue(vault.familyShares.ending(family.member.id).isEmpty())
        runBlocking { model.refreshFamilies(force = true) }
        com.hushos.app.data.families.FamilySharesEnding.tell(family.member.id)
        Thread.sleep(300)
        assertEquals("said again", 1, said.size)
        host.familyScope.coroutineContext[kotlinx.coroutines.Job]!!.cancel()
        until("the model that went still listens") { com.hushos.app.data.families.FamilySharesEnding.listening == before }
    }

    /*
     * Someone ends a share on another device, and its key change is over before this phone's next check: no check sees one
     * running, and the member list stays. Fails if the family page then goes on showing the ended share, or if checks that
     * find nothing new read the list again.
     */
    @Test
    fun aKeyChangeOverBetweenTwoChecksHasTheSharesReadAgain() {
        family.storePin(family.pin(family.mayaManages()))
        val app = RuntimeEnvironment.getApplication()
        val model = FamiliesModel(Host(Vault(app, DriveApi(Shared.session(app)!!))))
        fun check(): com.hushos.app.data.families.FamilyView {
            runBlocking { model.refreshFamilies(force = true) }
            return (model.states.getValue(family.groupId) as FamilyState.Accepted).view
        }
        val before = check()
        assertEquals("nothing changed", before.sharesAsOf, check().sharesAsOf)
        family.areaChangeSeq++
        val after = check()
        assertTrue("a check saw it running", (before.areas + after.areas).none { it.rotating })
        assertEquals(before.rosterDigest, after.rosterDigest)
        assertTrue("the ended share stays on the page", before.sharesAsOf != after.sharesAsOf)
    }

    /*
     * A manager's list of what is shared outside the family, read as a key change starts and again as it ends: the first read is
     * answered last, still with a share the change ended meanwhile. Fails if it puts that share back on the page, with its End;
     * if "End this share?" about it stays open once it is off the list; or if a 401 the first read hears is dropped with its list.
     */
    @Test
    fun aReadOfTheSharesThatEndsLateNeverPutsAnEndedOneBack() {
        family.storePin(family.pin(family.mayaManages()))
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.manages(family.groupId))
        val path = "groups/${family.groupId}/shares"
        val ended = org.json.JSONObject().put("id", "5a5a5a5a-0000-4000-8000-000000000001").put("workspaceId", family.workspaceId)
            .put("nodeId", family.fileId).put("createdAt", "2026-12-01T10:00:00.000Z").put("role", "viewer")
            .put("sharedBy", org.json.JSONObject().put("id", family.creator.id).put("name", "Sam Lindqvist").put("email", "sam@example.org"))
            .put("grantee", org.json.JSONObject().put("id", server.grace.id).put("name", "Grace Hopper").put("email", "grace@example.org"))
        fun list(vararg rows: org.json.JSONObject) = 200 to org.json.JSONObject()
            .put("shares", org.json.JSONArray(rows.toList())).put("links", org.json.JSONArray())
        val answers = java.util.concurrent.LinkedBlockingQueue<Pair<Int, org.json.JSONObject>>()
        val hold = java.util.concurrent.atomic.AtomicReference<Pair<java.util.concurrent.CountDownLatch, java.util.concurrent.CountDownLatch>?>()
        server.beforeAnswer = { method, at ->
            if (method == "GET" && at == path) hold.getAndSet(null)?.let { (arrived, release) -> arrived.countDown(); release.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        }
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == path) answers.remove() else served?.invoke(method, segments, query, body)
        }
        fun shown() = model.sharedOutside[family.groupId]?.map { it.first.id }
        // A read held while another is asked for and answered with an empty list; then the held one gets `late`.
        fun overtaken(late: Pair<Int, org.json.JSONObject>, meanwhile: () -> Unit = {}) {
            answers.addAll(listOf(list(), late))
            val (arrived, release) = java.util.concurrent.CountDownLatch(1) to java.util.concurrent.CountDownLatch(1)
            hold.set(arrived to release)
            val first = model.loadOutside(family.groupId)
            try {
                assertTrue(arrived.await(10, java.util.concurrent.TimeUnit.SECONDS))
                runBlocking { model.loadOutside(family.groupId).join() }
                assertEquals("the later read is shown", emptyList<String>(), shown())
                meanwhile()
            } finally {
                release.countDown()
            }
            runBlocking { first.join() }
            assertTrue("both reads were answered", answers.isEmpty())
        }
        answers.add(list(ended))
        runBlocking { model.loadOutside(family.groupId).join() }
        assertEquals(listOf(ended.getString("id")), shown())
        model.askEnd(family.groupId, model.sharedOutside.getValue(family.groupId).single().first)
        overtaken(list(ended)) { assertEquals("asked about a share that is gone", null, model.endAsk) }
        assertEquals("the earlier read put the ended share back", emptyList<String>(), shown())
        assertEquals(0, host.lost)
        overtaken(401 to org.json.JSONObject().put("message", "Sign in again."))
        assertEquals("the earlier read's 401 was dropped", 1, host.lost)
    }

    /* Fails if an unlisted family whose removal got no answer cancels the background check. */
    @Test
    fun theBackgroundCheckStaysWhileARemovalIsUnconfirmed() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        assertEquals(true, host.scheduled.last())
        family.listed = false
        family.rostersFail = true
        runBlocking { model.refreshFamilies(force = true) }
        assertEquals("kept while unconfirmed", true, host.scheduled.last())
        family.rostersFail = false
        family.notMember = true
        runBlocking { model.refreshFamilies(force = true) }
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertEquals(false, host.scheduled.last())
    }

    /*
     * The background work, using the app's vault, finds the removal first: the screens let go of the family too (its
     * state removed, its folders saying so), not only the vault. Fails if a removal the background work found never
     * reaches the model.
     */
    @Test
    fun aRemovalTheBackgroundWorkFindsReachesTheScreens() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        family.listed = false
        family.notMember = true
        assertEquals(com.hushos.app.data.FamilyWalkWork.Outcome.DONE, com.hushos.app.data.FamilyWalkWork.run(app, host.vault, stop = {}))
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertTrue(model.problems.values.any { it == FamilyProblem.Removed })
    }

    /*
     * Route 2 still lists the family but its member list answers not-member: the background work's own sync wipes it,
     * and the screens let go of it too. Fails if a wipe from a sync (not only route 2's reconciliation) never reaches them.
     */
    @Test
    fun aRemovalTheBackgroundWorksSyncFindsReachesTheScreens() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        family.notMember = true
        com.hushos.app.data.FamilyWalkWork.run(app, host.vault, stop = {})
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertTrue(model.problems.values.any { it == FamilyProblem.Removed })
    }

    /*
     * The server refuses the families' list to the background check while this phone keeps a family: it is asked for again. A phone
     * that keeps none is done. Fails if a refused list ends a family's background check, or keeps one going for nothing.
     */
    @Test
    fun aRefusedListIsAskedForAgainWhileAFamilyIsKept() {
        val app = RuntimeEnvironment.getApplication()
        val vault = Vault(app, DriveApi(Shared.session(app)!!))
        fun pass() = com.hushos.app.data.FamilyWalkWork.run(app, vault, stop = {})
        server.falseReply = { _, path -> if (path == "groups") 501 to org.json.JSONObject().put("code", "unsupported").put("message", "Not here.") else null }
        assertEquals(com.hushos.app.data.FamilyWalkWork.Outcome.DONE, pass())
        server.falseReply = null
        pass()
        server.falseReply = { _, path -> if (path == "groups") 501 to org.json.JSONObject().put("code", "unsupported").put("message", "Not here.") else null }
        assertEquals(com.hushos.app.data.FamilyWalkWork.Outcome.RETRY, pass())
    }

    /*
     * The background work's sync meets not-member, but the wipe can't finish (the family guard can't be read): the family
     * is refused, and the screens let go of it too, saying why, rather than drawing it as accepted. Fails if only a
     * finished wipe reaches the screens.
     */
    @Test
    fun aRemovalWhoseWipeFailsStillReachesTheScreens() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        family.notMember = true
        val folder = host.vault.familyGuard.file.parentFile!!
        try {
            assertTrue(folder.setExecutable(false, false) && folder.setReadable(false, false))
            com.hushos.app.data.FamilyWalkWork.run(app, host.vault, stop = {})
        } finally {
            folder.setExecutable(true, false)
            folder.setReadable(true, false)
        }
        val state = model.states[family.groupId]
        assertTrue("$state", state is FamilyState.Failed && state.removal)
        // What was drawn of the family is let go of: its accepted view is gone from the screens.
        assertTrue(model.shown[family.groupId] == null)
    }

    /*
     * The background work's sync finds the member list shown differently (a fork): the family's warning shows on the
     * screens and what they drew of it goes, as for the app's own sync. Fails if a refusal the background work met never
     * reaches the screens.
     */
    @Test
    fun aForkTheBackgroundWorkFindsReachesTheScreens() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        assertTrue(model.shown[family.groupId] != null)
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        com.hushos.app.data.FamilyWalkWork.run(app, host.vault, stop = {})
        assertTrue("${model.states[family.groupId]}", model.states[family.groupId] is FamilyState.Fork)
        assertTrue(model.shown[family.groupId] == null)
    }

    /* Fails if a join that lands with nothing due leaves the background check unscheduled. */
    @Test
    fun joiningSchedulesTheBackgroundCheck() {
        val app = RuntimeEnvironment.getApplication()
        val host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        val model = FamiliesModel(host)
        val session = model.begin()!!
        val state = host.vault.families.sync(family.summary)
        assertTrue(state is FamilyState.Accepted)
        runBlocking { model.joined(family.groupId, state, session) }
        assertEquals(true, host.scheduled.lastOrNull())
    }
}
