package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.families.FamilyOutbox
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.LetIn
import com.hushos.app.data.families.outbox
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.families.PendingPerson
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.families.letIn
import com.hushos.app.data.trust.addContact
import com.hushos.app.data.trust.continueWith
import com.hushos.app.data.families.changeRole
import com.hushos.app.ui.NoticeQueue
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.Notice
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID

/*
 * A manager's family page through the real model, vault and FakeDrive: Maya manages the Lindqvist family, Grace waits to
 * be let in. What the screens are told, and when the lists they draw are read again.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyManageModelTest {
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
        /* As the app shows them: one notice on screen (DriveState.notice), until-read ones waiting their turn. */
        @Volatile var shown: Notice? = null
        val notices = NoticeQueue { shown = it }

        /* What the person reads now: the notice on screen, then each one after it as OK closes the last. */
        fun read(): List<String> = generateSequence { shown?.text?.also { notices.dismiss() } }.toList()
        override fun item(id: String): Opened? = vault.item(id)
        override fun updateState(change: (DriveState) -> DriveState) = state.update(change)
        @Volatile var lostSessions = 0
        @Volatile var trustMoves = 0
        override fun trustMoved() { trustMoves++ }
        override fun lostSession() { lostSessions++ }
        override fun notice(text: String, untilRead: Boolean) {
            val notice = Notice(System.nanoTime(), text, {}, if (untilRead) "OK" else "Undo")
            if (untilRead) notices.untilRead(notice) else notices.passing(notice)
        }
    }

    private lateinit var host: Host
    private lateinit var model: FamiliesModel
    /* How far the model's clock is ahead: a test moves it past a wait. */
    @Volatile private var ahead = 0L

    @Before
    fun signIn() {
        FamilyFixture.allowPatch()
        FamilyFixture.signIn(server, "family-manage-model-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(family.mayaManages()))
        family.waiting(server.grace, "grace@example.org", "Grace Hopper")
        val app = RuntimeEnvironment.getApplication()
        host = Host(Vault(app, DriveApi(Shared.session(app)!!)))
        model = FamiliesModel(host) { System.currentTimeMillis() + ahead }
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        assertTrue(model.manages(family.groupId))
        runBlocking { model.loadManaged(family.groupId) }
        assertEquals(listOf(server.grace.id.lowercase()), model.waiting[family.groupId]?.map { it.userId.lowercase() })
        assertEquals(emptyList<Any>(), model.invitations[family.groupId])
        assertEquals(null, model.managedErrors[family.groupId])
    }

    @After
    fun close() {
        // The model reads the family again after it says what landed: its work ends before the server does.
        runBlocking { kotlinx.coroutines.withTimeout(20_000) { host.familyScope.coroutineContext[kotlinx.coroutines.Job]!!.children.forEach { it.join() } } }
        pageThread.close()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /*
     * Someone accepts an invitation: who waits changes, the member list doesn't. Pull to refresh reads who waits again.
     * Fails if a refresh reads only the family, so the new person never shows until the page is opened again.
     */
    @Test
    fun pullToRefreshReadsWhoWaitsAgain() {
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.waiting(ada, "ada@example.org", "Ada Lovelace")
        runBlocking { model.refreshPage(family.groupId) }
        assertEquals(setOf(server.grace.id.lowercase(), ada.id.lowercase()), model.waiting[family.groupId]?.map { it.userId.lowercase() }?.toSet())
    }

    /*
     * Someone who was let in leaves on their own device: the next check of the family (the app open anywhere, no family page)
     * marks them left and gives the folder new keys, once. Fails if it waits for a manager to open the family's page, or
     * goes on replacing keys at every check of a server that still names them.
     */
    @Test
    fun aFamilyCheckFinishesALeavingWithoutThePage() {
        val grace = family.pendingRows.map(PendingPerson::from).single()
        assertEquals(LetIn.Landed, host.vault.families.letIn(family.summary, grace))
        family.dueMarkLeft = listOf(grace.userId.lowercase())
        settled { model.refreshFamilies(force = true) }
        val calls = family.rotatingCalls.map { it.first }
        assertEquals(listOf("rosters"), calls)
        assertTrue(family.dueMarkLeft.isEmpty())
        family.dueRotations = listOf(family.workspaceId)
        settled { model.refreshFamilies(force = true) }
        assertEquals("new keys again right after", calls, family.rotatingCalls.map { it.first })
        assertEquals(emptyList<String>(), host.read())
    }

    /*
     * The server refuses the marking: said once, and the checks right after sign nothing. A check after the rest tries again
     * and, refused in the same words, says nothing more. Fails if every check signs new keys for the whole family again, none
     * ever does, or the same notice comes back for as long as the server refuses.
     */
    @Test
    fun aRefusedLeavingIsNotSignedAgainAtEveryCheck() {
        val grace = family.pendingRows.map(PendingPerson::from).single()
        assertEquals(LetIn.Landed, host.vault.families.letIn(family.summary, grace))
        family.dueMarkLeft = listOf(grace.userId.lowercase())
        repeat(8) {
            family.rotatingAnswers.add { _, _ -> 400 to JSONObject().put("code", "invalid").put("message", "The change was refused.") }
        }
        settled { model.refreshFamilies(force = true) }
        val signed = family.rotatingCalls.size
        assertEquals(listOf("rosters"), family.rotatingCalls.map { it.first }.distinct())
        repeat(2) { settled { model.refreshFamilies(force = true) } }
        assertEquals("signed again right after", signed, family.rotatingCalls.size)
        // Read and closed: one still on screen would hide a second with the same words.
        assertEquals(1, host.read().size)
        ahead = 31_000L
        settled { model.refreshFamilies(force = true) }
        assertTrue("never tried again", family.rotatingCalls.size > signed)
        assertEquals("said again after it was read", emptyList<String>(), host.read())
    }

    /*
     * The server refuses the family key's own change to the larger size: nothing is said, and the checks right after make no
     * other. One after the rest tries again. Fails if every check makes another key and sends it.
     */
    @Test
    fun aRefusedChangeOfTheFamilyKeyRests() {
        family.mayaUpgraded()
        val served = server.extraRoutes
        val sent = java.util.concurrent.atomic.AtomicInteger()
        server.extraRoutes = { method, segments, query, body ->
            if (method == "POST" && segments.lastOrNull() == "key-successions") {
                sent.incrementAndGet()
                400 to JSONObject().put("code", "invalid").put("message", "The change was refused.")
            } else served?.invoke(method, segments, query, body)
        }
        // The first takes Maya's new keys, and the key's own change comes right after it.
        settled { model.refreshFamilies(force = true) }
        ahead = 31_000L
        settled { model.refreshFamilies(force = true) }
        val tried = sent.get()
        assertTrue("never made", tried > 0)
        repeat(2) { settled { model.refreshFamilies(force = true) } }
        assertEquals("made again right after", tried, sent.get())
        ahead = 62_000L
        settled { model.refreshFamilies(force = true) }
        assertTrue("never tried again", sent.get() > tried)
        assertEquals(emptyList<String>(), host.read())
    }

    /* `work`, then everything it left running in the families' scope. */
    private fun settled(work: suspend () -> Unit) = runBlocking {
        work()
        kotlinx.coroutines.withTimeout(20_000) { host.familyScope.coroutineContext[kotlinx.coroutines.Job]!!.children.forEach { it.join() } }
    }

    /*
     * At the page's open, what the kept sends came to is said: an entry this phone can no longer open (sealed before a
     * master-key change) is deleted and said lost, in the web's words; a kept Let them in the server refuses says why,
     * naming the person. Both reach the person, one after the other, through the app's single notice. Fails if either is
     * dropped without a word, or one replaces the other before it is read.
     */
    @Test
    fun whatResumedSendsCameToIsSaid() {
        repeat(3) {
            family.admitAnswers.add { _ -> 503 to JSONObject().put("message", "Drive is temporarily unavailable. Please try again.") }
        }
        val grace = family.pendingRows.map(PendingPerson::from).single()
        assertTrue(host.vault.families.letIn(family.summary, grace) is LetIn.Pending)
        family.admitAnswers.add { _ -> 409 to JSONObject().put("code", "not-pending").put("message", "They are not waiting to join.") }
        val outbox = FamilyOutbox.of(RuntimeEnvironment.getApplication())
        outbox.put(family.member.id, family.groupId, UUID.randomUUID().toString(), "AAAA")
        host.notices.clear()
        runBlocking { model.loadManaged(family.groupId) }
        val read = host.read()
        assertEquals(2, read.size)
        assertEquals(setOf("A change to Lindqvist family was lost before it was sent. Make it again.",
            "Grace isn’t waiting to join any more."), read.toSet())
        assertTrue(outbox.list(family.member.id, family.groupId).isEmpty())
    }

    /*
     * Who waits can't be read: the rows last read stay, and why is said, with Try again; the next read that succeeds clears
     * it. A lost session goes to the lost-session handling. Fails if a failed read empties the section silently, leaves it
     * looking current, or swallows a sign-out.
     */
    @Test
    fun aListThatDoesntLoadIsSaidAndKeepsItsRows() {
        family.pendingAnswer = 503 to JSONObject().put("message", "Drive is temporarily unavailable. Please try again.")
        runBlocking { model.loadManaged(family.groupId) }
        assertEquals(listOf(server.grace.id.lowercase()), model.waiting[family.groupId]?.map { it.userId.lowercase() })
        assertEquals("Something went wrong. Try again in a moment.", model.managedErrors[family.groupId])
        family.pendingAnswer = null
        runBlocking { model.loadManaged(family.groupId) }
        assertEquals(null, model.managedErrors[family.groupId])
        assertEquals(0, host.lostSessions)
        family.pendingAnswer = 401 to JSONObject().put("message", "Sign in again.")
        runBlocking { model.loadManaged(family.groupId) }
        assertEquals(1, host.lostSessions)
    }

    /*
     * Route 16 serves someone's keys that don't read whole: the list is said not to have loaded, never shown with a person
     * whose keys are missing. Fails if a malformed identity reads as none.
     */
    @Test
    fun aWaitingPersonWhoseKeysDontReadFailsTheList() {
        family.pendingRows.add(JSONObject().put("userId", UUID.randomUUID().toString()).put("name", "Ada Lovelace").put("email", "ada@example.org")
            .put("roles", org.json.JSONArray()).put("acceptedAt", "2026-11-02T10:00:00.000Z").put("identity", JSONObject().put("keyVersion", 1)).put("inFamily", false))
        runBlocking { model.loadManaged(family.groupId) }
        assertEquals(listOf(server.grace.id.lowercase()), model.waiting[family.groupId]?.map { it.userId.lowercase() })
        assertTrue(model.managedErrors[family.groupId] != null)
    }

    private fun until(what: String, check: () -> Boolean) {
        val end = System.currentTimeMillis() + 10_000
        while (!check() && System.currentTimeMillis() < end) Thread.sleep(20)
        assertTrue(what, check())
    }

    /*
     * The session ends while Invite someone, Not now or Cancel invitation is on its way (a 401): each goes to the
     * lost-session handling, as Let them in and the lists do, and leaves no dialog or row words behind. Fails if a
     * sign-out is shown as an ordinary refusal on the dialog or the row.
     */
    @Test
    fun aSessionThatEndsMidActionGoesToTheLostSession() {
        family.manageAnswer = 401 to JSONObject().put("message", "Sign in again.")
        model.askInvite(family.groupId)
        model.typeInvite("ada@example.org")
        model.sendInvite()
        until("the invite's 401 went to the lost session") { host.lostSessions == 1 }
        assertEquals(null, model.inviting)
        val grace = family.pendingRows.map(PendingPerson::from).single()
        model.turnDown(family.groupId, grace)
        until("Not now's 401 went to the lost session") { host.lostSessions == 2 }
        assertEquals(WaitingRow(), model.waitingRow(family.groupId, grace.userId))
        model.cancelInvitation(family.groupId, com.hushos.app.data.families.OpenInvitation(UUID.randomUUID().toString(), "ada@example.org", null, "2026-11-10T00:00:00.000Z"))
        until("Cancel invitation's 401 went to the lost session") { host.lostSessions == 3 }
        assertTrue(host.read().none { it.startsWith("Couldn’t cancel it.") })
    }

    /*
     * A refresh's read of the invitations is still on its way, made before Ada's invitation was cancelled, when the cancel
     * lands and its own reload shows her gone; then the old answer arrives. It is dropped: the cancelled invitation stays
     * gone. Fails if a late answer overwrites the state a later change left.
     */
    @Test
    fun aRefreshAnsweredAfterACancelNeverBringsTheInvitationBack() {
        val id = UUID.randomUUID().toString()
        val ada = JSONObject().put("id", id).put("email", "ada@example.org").put("invitedBy", JSONObject.NULL).put("expiresAt", "2026-11-10T00:00:00.000Z")
        family.invitationRows.add(ada)
        runBlocking { model.loadManaged(family.groupId) }
        assertEquals(listOf(id), model.invitations[family.groupId]?.map { it.id })
        val arrived = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        var held = false
        server.beforeAnswer = { method, path ->
            if (!held && method == "GET" && path == "groups/${family.groupId}/invitations") {
                held = true
                // Read now, before the cancel; answered once released.
                family.readBefore.set(listOf(ada))
                arrived.countDown()
                release.await(10, java.util.concurrent.TimeUnit.SECONDS)
            }
        }
        val refresh = Thread { runBlocking { model.loadManaged(family.groupId) } }.apply { start() }
        assertTrue(arrived.await(10, java.util.concurrent.TimeUnit.SECONDS))
        model.cancelInvitation(family.groupId, model.invitations[family.groupId]!!.single())
        until("the cancel's own reload shows it gone") { model.invitations[family.groupId]?.isEmpty() == true }
        release.countDown()
        refresh.join(10_000)
        server.beforeAnswer = null
        assertTrue(model.invitations[family.groupId]!!.isEmpty())
        assertTrue(family.invitationRows.isEmpty())
    }

    /*
     * Who waits fails as any request can, and the invitations answer 401: the lost session wins, whichever read failed
     * first. Fails if the first failure's words are shown and the sign-out is dropped.
     */
    @Test
    fun aLostSessionFromEitherListIsALostSession() {
        family.pendingAnswer = 503 to JSONObject().put("message", "Drive is temporarily unavailable. Please try again.")
        family.invitationsAnswer = 401 to JSONObject().put("message", "Sign in again.")
        runBlocking { model.loadManaged(family.groupId) }
        assertEquals(1, host.lostSessions)
    }

    private fun answers(n: Int, status: Int, code: String? = null) = repeat(n) {
        family.admitAnswers.add { _ -> status to JSONObject().put("message", "Not now.").apply { code?.let { put("code", it) } } }
    }

    private val pageThread = java.util.concurrent.Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private val grace get() = family.pendingRows.map(PendingPerson::from).single { it.userId.equals(server.grace.id, ignoreCase = true) }

    /*
     * The page, as Compose runs its effect: a scope of its own that leaving the page cancels, on a thread of its own as
     * Main is (on IO itself, the work's withContext wouldn't dispatch and would never see the cancellation).
     */
    private fun leaveMidResume(): java.util.concurrent.CountDownLatch {
        val arrived = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path.endsWith("/admit") && arrived.count > 0) { arrived.countDown(); release.await(10, java.util.concurrent.TimeUnit.SECONDS) }
        }
        val page = kotlinx.coroutines.CoroutineScope(pageThread + kotlinx.coroutines.Job())
        page.launch { model.loadManaged(family.groupId) }
        assertTrue(arrived.await(10, java.util.concurrent.TimeUnit.SECONDS))
        page.cancel()
        return release
    }

    /*
     * The page is left while its resume is sending a kept Let them in, which the server then refuses: the refusal still
     * reaches the person, though its entry is gone. Fails if what a resume met is dropped with the page.
     */
    @Test
    fun aRefusalMetAfterThePageIsLeftStillShows() {
        answers(3, 503)
        assertTrue(host.vault.families.letIn(family.summary, grace) is LetIn.Pending)
        answers(1, 409, "not-pending")
        leaveMidResume().countDown()
        until("the refusal reached the person") { host.shown != null }
        server.beforeAnswer = null
        assertEquals(listOf("Grace isn’t waiting to join any more."), host.read())
    }

    /*
     * The page is left while its resume is sending a kept Let them in, which then lands: the lists are still read again,
     * so Grace stops showing as waiting. Fails if the resume's work after the send runs in the page's scope.
     */
    @Test
    fun aKeptCallThatLandsAfterThePageIsLeftStillUpdatesTheLists() {
        answers(3, 503)
        assertTrue(host.vault.families.letIn(family.summary, grace) is LetIn.Pending)
        leaveMidResume().countDown()
        until("who waits was read again") { model.waiting[family.groupId]?.isEmpty() == true }
        server.beforeAnswer = null
    }

    /*
     * Two kept calls: the first is refused, then the second throws (its settings can't be read). The first's refusal still
     * reaches the person, and the second is still kept. Fails if one failure throws away what earlier calls came to.
     */
    @Test
    fun aLaterCallThatThrowsKeepsWhatEarlierOnesCameTo() {
        answers(3, 503)
        assertTrue(host.vault.families.letIn(family.summary, grace) is LetIn.Pending)
        val outbox = FamilyOutbox.of(RuntimeEnvironment.getApplication())
        val graceEntry = outbox.list(family.member.id, family.groupId).single()
        // Two kept calls, as an earlier version's outbox could hold them (this one stages nothing over a kept call): Grace's
        // set aside while Ada's is made, then put back.
        val outboxFolder = java.io.File(java.io.File(RuntimeEnvironment.getApplication().noBackupFilesDir, com.hushos.app.data.families.FamilyRecords.FOLDER), "outbox")
        val graceFile = outboxFolder.listFiles()!!.single { it.name.contains(graceEntry.outboxId) }
        val aside = java.io.File(graceFile.path + ".aside")
        assertTrue(graceFile.renameTo(aside))
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.waiting(ada, "ada@example.org", "Ada Lovelace")
        val adaWaiting = family.pendingRows.map(PendingPerson::from).single { it.userId.equals(ada.id, ignoreCase = true) }
        answers(3, 503)
        assertTrue(host.vault.families.letIn(family.summary, adaWaiting) is LetIn.Pending)
        assertTrue(aside.renameTo(graceFile))
        // Grace's is the older: sent first.
        val folder = java.io.File(java.io.File(RuntimeEnvironment.getApplication().noBackupFilesDir, com.hushos.app.data.families.FamilyRecords.FOLDER), "outbox")
        folder.listFiles()!!.single { it.name.contains(graceEntry.outboxId) }.setLastModified(System.currentTimeMillis() - 60_000)
        family.admitAnswers.add { _ ->
            server.settingsReadAnswer = 400 to JSONObject().put("message", "Bad request.")
            409 to JSONObject().put("code", "not-pending").put("message", "Not waiting.")
        }
        runBlocking { model.loadManaged(family.groupId) }
        server.settingsReadAnswer = null
        assertTrue(host.read().contains("Grace isn’t waiting to join any more."))
        assertEquals(1, outbox.list(family.member.id, family.groupId).size)
    }

    /*
     * Let them in kept because the server said it's been tried too often: the person is told it is saved here and why,
     * in the rate limit's words, never that the server couldn't be reached or that they will be let in.
     */
    @Test
    fun aRateLimitedLetInSaysWhyItIsKept() {
        answers(3, 429, "rate-limited")
        model.letIn(family.groupId, grace)
        until("Let them in finished") { model.waitingRow(family.groupId, grace.userId).busy == null && host.shown != null }
        assertEquals(listOf("Saved on this device. Too many tries. Try again later."), host.read())
    }

    /*
     * Two kept calls: Grace's admission, which another manager's change then overtook, and Ada's, whose settings can't be
     * read on the resume. The overtaken one is still said, before its entry goes, so the person lets Grace in again.
     * Fails if an overtaken admission is dropped without a word, or its word is lost to a later call that throws.
     */
    @Test
    fun anOvertakenAdmissionIsSaidEvenWhenALaterCallThrows() {
        answers(3, 503)
        assertTrue(host.vault.families.letIn(family.summary, grace) is LetIn.Pending)
        val outbox = FamilyOutbox.of(RuntimeEnvironment.getApplication())
        val graceEntry = outbox.list(family.member.id, family.groupId).single()
        // Two kept calls, as an earlier version's outbox could hold them (this one stages nothing over a kept call): Grace's
        // set aside while Ada's is made, then put back.
        val outboxFolder = java.io.File(java.io.File(RuntimeEnvironment.getApplication().noBackupFilesDir, com.hushos.app.data.families.FamilyRecords.FOLDER), "outbox")
        val graceFile = outboxFolder.listFiles()!!.single { it.name.contains(graceEntry.outboxId) }
        val aside = java.io.File(graceFile.path + ".aside")
        assertTrue(graceFile.renameTo(aside))
        val ada = server.another("ada@example.org", "Ada Lovelace")
        family.waiting(ada, "ada@example.org", "Ada Lovelace")
        answers(3, 503)
        assertTrue(host.vault.families.letIn(family.summary, family.pendingRows.map(PendingPerson::from).single { it.userId.equals(ada.id, ignoreCase = true) }) is LetIn.Pending)
        assertTrue(aside.renameTo(graceFile))
        val folder = File(File(RuntimeEnvironment.getApplication().noBackupFilesDir, com.hushos.app.data.families.FamilyRecords.FOLDER), "outbox")
        folder.listFiles()!!.single { it.name.contains(graceEntry.outboxId) }.setLastModified(System.currentTimeMillis() - 60_000)
        family.samChangesTheList()
        // Grace's entry is read with the settings as they are; every read after it is refused.
        server.onNextSettingsGet = { server.settingsReadAnswer = 400 to JSONObject().put("message", "Bad request.") }
        runBlocking { model.loadManaged(family.groupId) }
        server.settingsReadAnswer = null
        assertTrue(host.read().contains("Grace wasn’t let in earlier. Let them in again."))
    }

    /*
     * Let them manage the family from a member's row, for Grace whom this phone never checked: confirmed once, with no
     * check asked first, it lands and says so. Fails if a promotion still waits for a check of their words.
     */
    @Test
    fun managingTheFamilyIsConfirmedOnceAndLandsWithoutACheck() {
        assertEquals(LetIn.Landed, host.vault.families.letIn(family.summary, grace))
        runBlocking { model.refreshFamilies(force = true) }
        val ref = com.hushos.app.data.families.FamilyMemberRef(server.grace.id, "grace@example.org", "Grace Hopper")
        val manage = RoleAsk(family.groupId, ref, RoleKind.MANAGE)
        model.askRole(manage)
        assertEquals(manage, model.roleAsk)
        model.confirmRole()
        until("it landed") { model.roleBusy == null && host.shown != null }
        assertEquals(listOf("Grace can manage the family"), host.read())
        assertEquals(1, family.memberCalls.size)
    }

    /*
     * Invite someone with Let them manage the family on, then Let them in on their row: the dialog says they will manage
     * the family (their invitation's statement checked here), and once it lands, that they're in and manage it. Fails if
     * the switch is dropped on the way to route 11, or the dialog or the notice promises a role the admission didn't give.
     */
    @Test
    fun anInvitationToManageIsSaidBeforeAndAfterLettingThemIn() {
        model.askInvite(family.groupId)
        model.typeInvite("grace@example.org")
        model.inviteManages(true)
        model.sendInvite()
        until("the invitation was sent") { model.inviting == null }
        family.accepted(server.grace, family.served(family.invites.single()))
        runBlocking { model.loadManaged(family.groupId) }
        val row = model.waiting[family.groupId]!!.single()
        model.askLetIn(family.groupId, row)
        until("the invitation was checked") { model.lettingIn?.manages != null }
        assertEquals(true, model.lettingIn?.manages)
        model.confirmLetIn()
        until("Let them in landed") { host.shown?.text?.startsWith("Grace is in") == true }
        assertEquals(listOf("Grace is in Lindqvist family. Grace manages the family."), host.read())
        assertTrue("members" in (model.states[family.groupId] as FamilyState.Accepted).view.members.single { it.userId.equals(row.userId, ignoreCase = true) }.roles)
    }

    /*
     * The invitation can't be checked (route 6 doesn't answer): the dialog says so with Try again and Let them in does
     * nothing, never guessing a plain member; Try again once route 6 answers shows what it gives and lets them in. Fails if
     * a failed check is shown as "no role" and Let them in goes ahead on it.
     */
    @Test
    fun aFailedInvitationCheckHoldsLetInBackUntilTryAgainAnswers() {
        model.askInvite(family.groupId)
        model.typeInvite("grace@example.org")
        model.inviteManages(true)
        model.sendInvite()
        until("the invitation was sent") { model.inviting == null }
        family.accepted(server.grace, family.served(family.invites.single()))
        runBlocking { model.loadManaged(family.groupId) }
        val row = model.waiting[family.groupId]!!.single()
        family.identityReadsLeft = 0
        model.askLetIn(family.groupId, row)
        until("the check failed") { model.lettingIn?.failed == true }
        assertEquals(null, model.lettingIn?.roles)
        model.confirmLetIn()
        assertTrue("Let them in went ahead on a failed check", family.callBodies.isEmpty())
        assertTrue(model.lettingIn != null)
        family.identityReadsLeft = -1
        model.retryLetIn()
        until("Try again answered") { model.lettingIn?.roles != null }
        assertEquals(false, model.lettingIn?.failed)
        assertEquals(true, model.lettingIn?.manages)
        model.confirmLetIn()
        until("Let them in landed") { host.shown?.text?.startsWith("Grace is in") == true }
        assertEquals(1, family.callBodies.size)
    }

    /*
     * Let them in said Grace will manage the family and got no answer; then her account changed, so the kept admission is held
     * and the row offers Drop it and let them in. Her invitation gives nothing by then: the admission made in its place is held
     * to what the dialog showed, so it isn't sent, and the row says to open Let them in again. Fails if the replacement goes
     * with whatever roles it has, which nobody was shown.
     */
    @Test
    fun dropItAndLetThemInIsHeldToTheRolesTheDialogShowed() {
        val unanswered = { repeat(3) { family.admitAnswers.add { _ -> 503 to JSONObject().put("message", "Try again.") } } }
        val letIn = {
            runBlocking { model.loadManaged(family.groupId) }
            model.askLetIn(family.groupId, model.waiting[family.groupId]!!.single())
            until("the invitation was checked") { model.lettingIn?.roles != null }
            assertEquals(true, model.lettingIn?.manages)
            model.confirmLetIn()
        }
        fun row() = model.waitingRow(family.groupId, server.grace.id)
        model.askInvite(family.groupId)
        model.typeInvite("grace@example.org")
        model.inviteManages(true)
        model.sendInvite()
        until("the invitation was sent") { model.inviting == null }
        val invitation = family.served(family.invites.single())
        family.accepted(server.grace, invitation)
        unanswered()
        letIn()
        until("it was kept") { host.vault.families.outbox.list(family.member.id, family.groupId).isNotEmpty() && row().busy == null }

        server.startOverGrace()
        family.pendingRows.clear()
        family.waiting(server.grace, "grace@example.org", "Grace Hopper")
        family.accepted(server.grace, invitation)
        val added = host.vault.addContact("grace@example.org", writer = server.grace.id, firstSeen = "family")
        host.vault.continueWith((added as com.hushos.app.data.trust.Added.Changed).change)
        letIn()
        until("the kept one is held") { row().keptOther }

        val forged = com.hushos.core.base64urlDecode(invitation.getString("signature")).also { it[it.size / 2] = (it[it.size / 2].toInt() xor 1).toByte() }
        family.accepted(server.grace, JSONObject(invitation.toString()).put("signature", com.hushos.core.base64urlEncode(forged)))
        val sends = family.callBodies.size
        model.dropAndLetIn(family.groupId, model.waiting[family.groupId]!!.single())
        // For its words, not for the end of the wait: the row is set down empty a moment before them.
        until("the row says why") { row().error != null }
        assertEquals(com.hushos.app.data.families.invitationChanged("Grace"), row().error)
        assertEquals("an admission nobody was shown was sent", sends, family.callBodies.size)

        // Her invitation as it was: let in with what the dialog says.
        family.accepted(server.grace, invitation)
        letIn()
        until("Let them in landed") { host.shown?.text?.startsWith("Grace is in") == true }
    }

    /*
     * Each tapped notice starts afresh. Grace's opened her Let them in; the next names someone who isn't waiting any more, or
     * is for a family this account isn't in: neither leaves Grace's dialog up as its answer, and an ask whose list never came
     * is not answered by the next visit. Fails if what one notice opened or asked for stays for the next.
     */
    @Test
    fun aNoticeNeverInheritsWhatTheLastOneOpened() {
        for (next in listOf(family.groupId to UUID.randomUUID().toString(), UUID.randomUUID().toString() to server.grace.id)) {
            model.openLetIn(family.groupId, server.grace.id)
            until("Let them in opened") { model.lettingIn?.roles != null }
            settled { model.openLetIn(next.first, next.second) }
            assertEquals(null, model.letInOpening)
            assertEquals(null, model.lettingIn)
        }
        // No answer for the waiting list: the ask waits on the page, and goes when the page is left.
        server.dropReply = { _, path -> path.endsWith("/pending") }
        model.openLetIn(family.groupId, server.grace.id)
        until("the list's read failed") { model.managedErrors[family.groupId] != null }
        model.dropOpening(family.groupId)
        server.dropReply = null
        runBlocking { model.loadManaged(family.groupId) }
        assertEquals(null, model.lettingIn)
    }

    /* A notice for a family this account isn't in keeps no Let them in to open later. */
    @Test
    fun aNoticeForAnotherFamilyOpensNoLetIn() {
        model.openLetIn(UUID.randomUUID().toString(), server.grace.id)
        assertEquals(null, model.letInOpening)
        assertEquals(null, model.lettingIn)
    }

    /*
     * A tapped "waiting to join" notice naming Grace: her Let them in opens once the family's waiting list is read, saying
     * nothing of managing (her invitation gave no role); one naming someone who isn't waiting any more opens nothing and
     * is let go of. Fails if the notice opens nothing, the wrong person, or an ask that lingers for a later list.
     */
    @Test
    fun aTappedWaitingNoticeOpensLetInForWhoItNames() {
        model.openLetIn(family.groupId, server.grace.id.uppercase())
        until("Let them in opened") { model.lettingIn?.manages != null }
        assertEquals(server.grace.id.lowercase(), model.lettingIn?.person?.userId?.lowercase())
        assertEquals(false, model.lettingIn?.manages)
        assertEquals(null, model.letInOpening)
        model.dismissLetIn()
        settled { model.openLetIn(family.groupId, UUID.randomUUID().toString()) }
        assertEquals(null, model.letInOpening)
        assertEquals(null, model.lettingIn)
    }

    /*
     * Codex #281 round 3, 2: a removal Maya confirmed is left only as its intent (no kept call). At the page's open it is
     * continued and lands; the family is read again, so the page drops Grace (and starts walking the folders' new keys), and
     * says it. Fails if a removal continued from its intent alone leaves the page showing the person removed.
     */
    @Test
    fun aContinuedRemovalShowsTheFamilyAsItIsNow() {
        val graceId = server.grace.id.lowercase()
        assertEquals(LetIn.Landed, host.vault.families.letIn(family.summary, grace))
        runBlocking { model.refreshFamilies(force = true) }
        fun shown() = (model.states[family.groupId] as FamilyState.Accepted).view.members.map { it.userId.lowercase() }
        assertTrue(graceId in shown())
        val entry = (model.states[family.groupId] as FamilyState.Accepted).view.members.single { it.userId.equals(graceId, ignoreCase = true) }
        host.vault.families.outbox.keepRemoval(family.member.id, family.groupId,
            com.hushos.app.data.families.FamilyOutbox.Removal(graceId, "Grace", emptyList(), false, com.hushos.app.data.families.FamilyOutbox.Membership.of(entry)))
        runBlocking { model.loadManaged(family.groupId) }
        assertFalse(graceId in shown())
        assertTrue(host.read().contains("Grace is no longer in Lindqvist family."))
    }

    /*
     * Codex #281 round 12, 1: Remove from family on Grace, who manages the family: taking that from her lands, then the
     * removal meets `ends-lapsed` and the sheet asks about her plan. Remove and end the plan goes on with the same removal
     * (its demotion still its own) and she is removed. Fails if the confirmation starts a fresh removal from the row as it
     * was drawn, which takes her demoted entry for a change nobody confirmed and stops as moved.
     */
    @Test
    fun confirmingAPlanAfterADemotionStillRemoves() {
        val graceId = server.grace.id.lowercase()
        assertEquals(LetIn.Landed, host.vault.families.letIn(family.summary, grace))
        family.verifyPin(server.grace, "grace@example.org", "Grace Hopper")
        assertEquals(com.hushos.app.data.families.RoleEnd.Landed, host.vault.families.changeRole(family.summary, graceId, "Grace", com.hushos.core.MembersRole.GRANT))
        runBlocking { model.refreshFamilies(force = true) }
        val entry = (model.states[family.groupId] as FamilyState.Accepted).view.members.single { it.userId.equals(graceId, ignoreCase = true) }
        assertTrue("members" in entry.roles)
        family.rotatingAnswers.add { _, _ ->
            409 to JSONObject().put("code", "ends-lapsed").put("message", "A plan would end.")
                .put("data", JSONObject().put("plans", org.json.JSONArray().put(JSONObject().put("id", "plan-1").put("name", "Family Pro (monthly)").put("standing", "paused"))))
        }
        model.askRemove(family.groupId, com.hushos.app.data.families.FamilyMemberRef(graceId, "grace@example.org", "Grace Hopper"), entry)
        model.runRemove(demote = true)
        until("the plan asked about") { model.removal?.phase is RemovalPhase.ConfirmPlan }
        val plan = model.removal!!.phase as RemovalPhase.ConfirmPlan
        model.runRemove(plan.demote, plan.ids, plan.carried)
        until("the removal ended") { model.removal?.phase is RemovalPhase.Done }
        assertEquals(com.hushos.app.data.families.RemovalEnd.Removed, (model.removal!!.phase as RemovalPhase.Done).end)
        assertEquals("plan-1", JSONObject(family.rotatingCalls.last { it.first == "remove" }.second).getJSONArray("endsLapsed").getString(0))
    }

    /*
     * A member whose account changed: the page offers Continue after the family's check, and only a landed one takes the
     * notice away. Meanwhile their row says so, whatever was checked over the keys they had. Fails if the notice never comes
     * (the member stays out of every folder with nothing to press), if it goes while they are still out, if their old check
     * is shown for the new keys, or if a pin moved and nothing is judged again because the list was refused.
     */
    @Test
    fun continueIsOfferedUntilTheyAreBackIn() {
        family.samLetsIn(server.grace)
        family.graceStartsOver()
        ahead += 60 * 60_000L
        runBlocking { model.refreshPage(family.groupId) }
        val grace = com.hushos.app.data.families.FamilyMemberRef(server.grace.id.lowercase(), "grace@example.org", "Grace Hopper")
        settled()
        assertEquals(setOf(grace.userId), model.accountsChanged[family.groupId])
        val verified = com.hushos.app.data.families.MemberStanding.VERIFIED
        assertEquals(com.hushos.app.data.families.MemberStanding.CHANGED, model.standing(family.groupId, grace.userId.uppercase(), verified))
        family.rotatingAnswers.add { _, _ -> 400 to JSONObject().put("code", "invalid").put("message", "The change was refused.") }
        model.letBackIn(family.groupId, listOf(grace))
        settled()
        assertEquals(setOf(grace.userId), model.accountsChanged[family.groupId])
        assertEquals(1, host.trustMoves)
        host.read()
        // They match: she goes back in, but not by herself while Ada waits too.
        model.accountsChanged[family.groupId] = setOf(grace.userId, "ada")
        val checked = server.settings().pinOf(grace.userId)!!
        model.checkedBack(family.groupId, grace, checked)
        settled()
        assertEquals(1, family.rotatingCalls.size)
        model.accountsChanged[family.groupId] = setOf(grace.userId)
        // Nor over other keys than the ones checked: nothing is said, and Continue is still offered.
        model.checkedBack(family.groupId, grace, checked.copy(signingPublicKey = checked.encryptionPublicKey))
        settled()
        assertEquals(1, family.rotatingCalls.size)
        assertEquals(setOf(grace.userId), model.accountsChanged[family.groupId])
        assertEquals(emptyList<String>(), host.read())
        model.checkedBack(family.groupId, grace, checked)
        settled()
        assertEquals(null, model.accountsChanged[family.groupId])
        assertEquals(verified, model.standing(family.groupId, grace.userId, verified))
        assertFalse(model.lettingBackIn)
        assertEquals("the pin was right already", 1, host.trustMoves)
        assertEquals(listOf("Grace has the family folders again"), host.read())
    }

    /*
     * An invitation is the first to find that Grace's account changed: the page offers Continue with its refusal. Fails if it
     * says to press what isn't there until the next check.
     */
    @Test
    fun continueIsOfferedWithTheRefusalThatFoundIt() {
        family.samLetsIn(server.grace)
        settled { model.refreshPage(family.groupId) }
        family.graceStartsOver()
        family.asksGrants = true
        family.dueGrants = listOf(family.workspaceId to server.grace.id.lowercase())
        assertEquals(null, model.accountsChanged[family.groupId])
        model.askSharing(family.groupId, com.hushos.core.SharingPolicy.EVERYONE)
        model.confirmSharing()
        settled()
        assertEquals(setOf(server.grace.id.lowercase()), model.accountsChanged[family.groupId])
    }

    /*
     * The account changes while the family is read again after Continue landed: the next session gets no notice of it, and
     * its Continue isn't held. Fails if somebody's name from the old account shows in the new one.
     */
    @Test
    fun continuesNoticeStaysWithItsSession() {
        family.samLetsIn(server.grace)
        family.graceStartsOver()
        host.read()
        val served = server.extraRoutes
        var ended = false
        model.accountsChanged[family.groupId] = setOf(server.grace.id.lowercase())
        server.extraRoutes = { method, segments, query, body ->
            // Nobody waits any more: Continue itself is done, and the page reads the family again.
            if (!ended && method == "GET" && segments == listOf("groups", family.groupId) && model.accountsChanged[family.groupId] == null) {
                ended = true
                model.reset()
                assertFalse(model.lettingBackIn)
            }
            served?.invoke(method, segments, query, body)
        }
        model.letBackIn(family.groupId, listOf(com.hushos.app.data.families.FamilyMemberRef(server.grace.id.lowercase(), "grace@example.org", "Grace Hopper")))
        settled()
        assertTrue(ended)
        assertEquals(emptyList<String>(), host.read())
    }

    /* A name from HushOS is cleaned before it is said. Fails if one can turn the sentence around or say nothing. */
    @Test
    fun whoIsBackIsSaidWithACleanName() {
        fun named(name: String) = letBackInWords(listOf(com.hushos.app.data.families.FamilyMemberRef("g", "g@example.org", name)), emptyList())
        assertEquals("Grace has the family folders again", named("\u202EGrace\u200B Hopper"))
        assertEquals("Someone has the family folders again", named("\u200B"))
    }

    private fun settled() = runBlocking {
        kotlinx.coroutines.withTimeout(20_000) { host.familyScope.coroutineContext[kotlinx.coroutines.Job]!!.children.forEach { it.join() } }
    }
}
