package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.everything
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.keptCopy
import com.hushos.app.data.drive.olderThan
import com.hushos.app.data.drive.sync
import com.hushos.app.data.editor.DraftPlace
import com.hushos.app.data.editor.DraftStore
import com.hushos.app.data.editor.write
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.drainFamilyPurged
import com.hushos.app.data.vault.familyGuardKept
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.data.vault.holdAsFamilyWorkspaces
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.openListed
import com.hushos.app.data.vault.refuseFamilyWrite
import com.hushos.app.data.vault.sweepFamilyCopies
import com.hushos.core.base64urlEncode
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
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID

/*
 * Family spaces read only (Android 1; iOS's FamilySyncTests) through the real Vault, GroupsApi and the core's area ledger
 * against FakeDrive serving rosters the core signs: a member's folder opens and its creator's file is verified by the
 * family; a chain short of what this phone accepted is refused; a fork opens nothing; not-member wipes but keeps the
 * settings pin; what family folders don't offer is refused before anything is sent; and removal on another device is
 * found by asking route 5, never by a list that failed.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilySyncTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-sync-test")
        family = FamilyFixture(server)
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun accepted(phone: FamilyFixture.Phone): FamilyView =
        (phone.sync.sync(family.summary) as? FamilyState.Accepted)?.view ?: throw AssertionError("not accepted: ${phone.sync.sync(family.summary)}")

    /*
     * Maya's settings pin through roster 2 (her web join): the phone accepts, stores the guard and the record, opens the
     * folder from its grant and lists Sam's file, which reads "Verified by Lindqvist family" with no mark. Fails if the
     * folder opens under anything but the ledger, or the verdict judges by the personal trust set.
     */
    @Test
    fun aMembersFolderOpensAndItsCreatorsFileIsVerifiedByTheFamily() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        val view = accepted(phone)
        assertEquals(2uL, view.rosterVersion)
        assertEquals(listOf("Photos"), view.areas.map { it.name })
        assertTrue(view.areas.single().openable)
        assertEquals(2uL, phone.records.read(family.member.id, family.groupId)?.rosterVersion)
        assertEquals(2uL, phone.vault.familyGuard.family(family.groupId)?.rosterVersion)
        val file = phone.vault.listChildren(family.rootId).single()
        assertEquals("Recipes.txt", file.name)
        val verdict = phone.sync.verdicts(listOf(file.node), family.groupId).single()
        assertNull(verdict.mark)
        assertEquals("Verified by Lindqvist family", verdict.verifiedBy)
        // Vouched for by the family: no "Not verified" writer for Info.
        assertNull(verdict.seen)
        // The marker went in with the first save of a group pin from this phone; the web's pin, from before it, reads checked.
        assertTrue(server.settings().json.has("familyChecksSince"))
        assertTrue(phone.sync.familyChecked(family.groupId))
    }

    /*
     * One family sync reads the settings once (the pin it accepts against, the pin it settles over, whether this person
     * vouched for the family), and a pass asks route 25 once however many families it syncs, for its own syncs only. Fails
     * if a step of the sync fetches the settings again, a pass asks for the folders per family, or another sync is handed
     * the pass's answer.
     */
    @Test
    fun aSyncReadsTheSettingsOnceAndAPassAsksForTheFoldersOnce() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        var now = 1_000_000L
        phone.vault.memory.clock = { now }
        accepted(phone)
        // The next sync, past the reuse window, with nothing to save.
        now += Vault.SETTINGS_REUSE_MS
        val reads = server.settingsGets.get()
        accepted(phone)
        assertEquals(1, server.settingsGets.get() - reads)
        family.asked.clear()
        kotlinx.coroutines.runBlocking(FamilySync.pass()) {
            phone.sync.sync(family.summary)
            // On another thread, as the app's syncs run on IO: still this pass.
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { phone.sync.sync(family.summary) }
            assertEquals(1, family.asked.count { it == "GET /drive/spaces" })
            // A sync that isn't the pass's own (an act's, after it lands) asks for itself, never the pass's answer.
            val other = Thread { phone.sync.sync(family.summary) }
            other.start()
            other.join()
            assertEquals(2, family.asked.count { it == "GET /drive/spaces" })
        }
        family.asked.clear()
        phone.sync.sync(family.summary)
        phone.sync.sync(family.summary)
        assertEquals(2, family.asked.count { it == "GET /drive/spaces" })
    }

    /*
     * The record is at roster 3 and the settings pin only at 2 (an older save from another device). A fresh start of the
     * app, and the server serves roster 2 as the head again: the record's own pin is still a mark, so it is a rollback,
     * refused, and nothing opens. Fails if the record isn't held as a mark from version 1.
     */
    @Test
    fun aChainShortOfTheDeviceRecordIsRefusedAndNothingStaysOpen() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val first = family.phone()
        assertEquals(3uL, accepted(first).rosterVersion)
        family.chain = listOf(family.r1, family.r2)
        family.ignoringAfter = true
        family.asked.clear()
        val later = family.phone(first.folder)
        val state = later.sync.sync(family.summary)
        assertTrue("$state", state is FamilyState.Failed)
        assertFalse(family.asked.contains("GET /drive/spaces"))
        assertFalse(later.vault.areaLedger.isArea(family.workspaceId))
        assertEquals(3uL, later.records.read(family.member.id, family.groupId)?.rosterVersion)
    }

    /* Another history from roster 3 than the one accepted: the hard warning, and nothing of the family stays open. */
    @Test
    fun aForkShowsTheWarningAndOpensNothing() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        family.asked.clear()
        val state = phone.sync.sync(family.summary)
        assertTrue("$state", state is FamilyState.Fork)
        val fork = (state as FamilyState.Fork).fork
        assertTrue(fork.memberList && fork.version == 3uL)
        assertTrue(fork.sides.flatMap { it.from }.contains("what the server shows now"))
        assertFalse(family.asked.contains("GET /drive/spaces"))
        assertNull(phone.vault.item(family.fileId))
        assertNull(phone.vault.item(family.rootId))
        // The core holds the family's keys back after the fork: the listing is refused there, not by the app.
        val refused = assertThrows(Exception::class.java) { phone.vault.listChildren(family.rootId) }
        assertEquals(FamilyWords.OPEN_AGAIN, FamilyWords.error(refused))
    }

    /*
     * Not-member: the device record and what was opened go, but the settings pin and the family guard stay (D7 reversed,
     * 3.3), so a server that erased the family can't make it first use again. Fails if the wipe deletes either.
     */
    @Test
    fun aNotMemberAnswerWipesWhatThePhoneKeptButKeepsThePinAndTheGuard() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
        assertNull(phone.records.read(family.member.id, family.groupId))
        assertNull(phone.vault.item(family.fileId))
        assertFalse(phone.vault.areaLedger.isArea(family.workspaceId))
        assertNotNull(server.settings().groupPin(family.groupId))
        assertEquals(2uL, phone.vault.familyGuard.family(family.groupId)?.rosterVersion)
    }

    /*
     * The marks held for the family's kept calls go with the calls, also of one that doesn't read; another family's stay.
     * Fails if they are left on the phone, where nothing finds them any more.
     */
    @Test
    fun theMarksHeldForAnEndedFamilysCallsGoWithThem() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val user = family.member.id
        val other = UUID.randomUUID().toString()
        val (reads, broken, theirs) = List(3) { UUID.randomUUID().toString() }
        for ((group, call) in listOf(family.groupId to reads, family.groupId to broken, other to theirs)) {
            phone.sync.outbox.put(user, group, call, "AAAA")
            phone.vault.familyShares.hold(user, call, mapOf(family.workspaceId to com.hushos.core.FamilySharesMark(listOf(com.hushos.core.SeenList(1uL, 1uL, "d", null)))))
        }
        val kept = File(org.robolectric.RuntimeEnvironment.getApplication().noBackupFilesDir, FamilyRecords.FOLDER)
        fun marks() = kept.list()!!.filter { it.endsWith(".marks") }
        File(kept, "outbox").listFiles()!!.single { it.name.endsWith("_$broken.call") }.writeText("{")
        assertEquals(3, marks().size)
        family.notMember = true
        // Marks that won't go keep their call, by which the next check finds them.
        val stuck = File(kept, "${user.lowercase()}_$reads.marks")
        assertTrue(stuck.delete() && File(stuck, "x").mkdirs())
        assertFalse(phone.sync.sync(family.summary) == FamilyState.Wiped)
        assertTrue(File(stuck, "x").delete())
        assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
        assertEquals(listOf("${user.lowercase()}_$theirs.marks"), marks())
    }

    /*
     * Not-member, on a phone with the editor's drafts kept: every draft of the family's files goes with the wipe itself
     * (no screen, no view model), and a draft of the account's own files stays. Fails if family drafts survive the wipe, if the
     * screens aren't told, or if somebody invited back can't keep a draft there again.
     */
    @Test
    fun aNotMemberWipeDeletesTheFamilysDraftsAndKeepsTheAccountsOwn() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        val store = DraftStore.of(phone.vault.context)
        val key = phone.vault.unlockAccount()
        val user = family.member.id
        val draft = com.hushos.core.Draft(
            com.hushos.core.DraftFrame("9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
                com.hushos.core.TextFormat(com.hushos.core.TextEncoding.UTF8, com.hushos.core.LineEnding.LF, false),
                System.currentTimeMillis().toULong()),
            "family text", null, null)
        val inFamily = DraftPlace(user, family.workspaceId, family.fileId)
        val own = DraftPlace(user, "0e0e0e0e-0000-4000-8000-00000000000e", "0f0f0f0f-0000-4000-8000-00000000000f")
        assertTrue(store.write(draft, inFamily, key))
        assertTrue(store.write(draft.copy(text = "own text"), own, key))
        val opened = store.generation
        val since = FamilyEnds.count.value
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
        assertNull(store.read(inFamily, key).draft)
        assertEquals("own text", store.read(own, key).draft?.text)
        assertTrue(FamilyEnds.ended(user, family.workspaceId.uppercase(), since) && !FamilyEnds.ended(user, own.workspaceId, since))
        assertFalse(store.write(draft, inFamily, key, opened))
        family.notMember = false
        accepted(phone)
        // What was open before stays closed; what opens now isn't.
        assertTrue(FamilyEnds.ended(user, family.workspaceId, since) && !FamilyEnds.ended(user, family.workspaceId, FamilyEnds.count.value))
        assertTrue(store.write(draft, inFamily, key))
    }

    private class Stopped : Error()

    /* What an editor had unsaved to a file of the family, and whether it is on the phone. */
    private val kept get() = DraftPlace(family.member.id, family.workspaceId, family.fileId)
    private fun keep(phone: FamilyFixture.Phone) = assertTrue(DraftStore.of(phone.vault.context).write(com.hushos.core.Draft(
        com.hushos.core.DraftFrame("9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
            com.hushos.core.TextFormat(com.hushos.core.TextEncoding.UTF8, com.hushos.core.LineEnding.LF, false), System.currentTimeMillis().toULong()),
        "mine", null, null), kept, phone.vault.unlockAccount()))
    private fun held(phone: FamilyFixture.Phone) = DraftStore.of(phone.vault.context).holds(kept, phone.vault.unlockAccount())

    /*
     * HushOS is stopped before one step of a family's end, and starts again over the same disk. Fails if the family's record goes before
     * what it names, so that nothing finds the rest any more: the next check has to finish the end.
     */
    @Test
    fun aStopAnywhereInAnEndIsFinishedByTheNextCheck() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        for (at in listOf("end", "drafts", "note", "folders", "kept", "calls", "record", "fork")) {
            family.notMember = false
            family.chain = listOf(family.r1, family.r2, family.r3)
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            val since = FamilyEnds.count.value
            phone.sync.step = { if (it == at || at == "fork") throw Stopped() }
            if (at == "fork") family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork) else family.notMember = true
            org.junit.Assert.assertThrows(at, Stopped::class.java) { phone.sync.sync(family.summary) }
            assertNotNull(at, phone.records.read(family.member.id, family.groupId))
            assertEquals(at, at in listOf("end", "drafts", "fork"), held(phone))
            phone.vault.close()
            val next = family.phone(phone.folder)
            val state = next.sync.sync(family.summary)
            assertTrue("$at: $state", if (at == "fork") state is FamilyState.Fork else state == FamilyState.Wiped)
            assertFalse(at, held(next))
            assertTrue(at, FamilyEnds.ended(family.member.id, family.workspaceId, since))
            assertEquals(at, at == "fork", next.records.read(family.member.id, family.groupId) != null)
        }
    }

    /*
     * A check gets no answer, the member list or this version is refused, or this phone's own record can't be read. Fails if a check
     * that settled nothing so much as asks for somebody's work to be deleted, if one without an answer closes what an earlier one
     * accepted, if a refusal leaves it open, or if an editor saves on after a server that couldn't answer.
     */
    @Test
    fun aCheckThatSettledNothingNeverReachesWhatIsUnsaved() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val plain = server.extraRoutes!!
        val quiet = setOf("408", "429", "500", "502", "503", "504", "no answer", "a page", "a proxy's 404", "a proxy's 426", "a code alone")
        fun coded(code: String) = org.json.JSONObject().put("code", code).put("message", "Not now.")
        for (answer in quiet + listOf("refused", "426", "501", "unknown code", "unreadable record", "broken record")) {
            val first = family.phone()
            accepted(first)
            keep(first)
            first.vault.close()
            val phone = family.phone(first.folder)
            val steps = mutableListOf<String>()
            val since = FamilyEnds.count.value
            phone.sync.step = { steps.add(it) }
            val record = first.folder.walkTopDown().single { it.isFile && it.extension == "json" }
            fun reply(status: Int, body: org.json.JSONObject) { server.falseReply = { _, path -> if (path.endsWith("/rosters")) status to body else null } }
            accepted(phone)
            steps.clear()
            when (answer) {
                "a page" -> server.pageReply = { _, path -> if (path.endsWith("/rosters")) 200 else null }
                "a proxy's 404", "a proxy's 426" -> server.pageReply = { _, path -> if (path.endsWith("/rosters")) answer.takeLast(3).toInt() else null }
                "a code alone" -> reply(403, org.json.JSONObject().put("code", "blocked"))
                "426", "501" -> reply(answer.toInt(), coded("unsupported"))
                "unknown code" -> reply(403, coded("not-today"))
                "no answer" -> server.dropReply = { _, path -> path.endsWith("/rosters") }
                "refused" -> { family.chain = listOf(family.r1, family.r3); family.ignoringAfter = true }
                "unreadable record" -> record.writeText(org.json.JSONObject(record.readText()).put("envelope", "AAAA").toString())
                "broken record" -> record.writeText("{")
                else -> server.extraRoutes = { method, segments, query, body ->
                    if (segments.lastOrNull() == "rosters") answer.toInt() to org.json.JSONObject().put("message", "Try again in a moment.") else plain(method, segments, query, body)
                }
            }
            val state = phone.sync.sync(family.summary)
            if ("record" !in answer) {
                assertTrue("$answer: $state", state is FamilyState.Failed && !state.removal && state.transient == (answer in quiet) && state.outdated == (answer == "426"))
                assertEquals("$answer: $state", answer in quiet, phone.sync.stands(family.groupId))
                assertEquals(answer, answer in quiet, !state.letsGo)
                assertEquals(answer, answer == "no answer", phone.sync.saves(family.groupId))
            }
            if (answer == "501") assertEquals("Families aren’t available on this server.", FamilySync.checkProblem(state))
            if (answer == "426") assertEquals(com.hushos.app.data.platform.Problems.UPDATE, FamilySync.checkProblem(state))
            assertEquals(answer, emptyList<String>(), steps)
            assertFalse(answer, FamilyEnds.ended(family.member.id, family.workspaceId, since))
            assertTrue(answer, held(phone))
            server.dropReply = null
            server.falseReply = null
            server.pageReply = null
            server.extraRoutes = plain
            family.chain = listOf(family.r1, family.r2)
            family.ignoringAfter = false
            accepted(phone)
            assertTrue(answer, held(phone) && phone.sync.saves(family.groupId))
        }
    }

    /*
     * The account's settings, which a check reads the family's mark from, get no answer: that says as little as a member list that
     * didn't come. The same of this account's keys, which open the folder. Fails if a busy server there, or a page in its place,
     * closes a family or its folder, if an editor saves on after either, or if a refusal of the settings leaves it open.
     */
    @Test
    fun settingsAndKeysWithoutAnAnswerDecideNothing() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        for (route in listOf("auth/settings", "auth/identity")) for ((answer, quiet) in listOf("503" to true, "429" to true, "page 200" to true, "page 403" to true, "none" to true, "403" to false)) {
            // Refused the served keys, the folder opens by the grant this phone made itself.
            if (route == "auth/identity" && !quiet) continue
            accepted(phone)
            // Read afresh, not from the copy one read serves for a while (Vault.settingsToLook).
            phone.vault.memory.generation.incrementAndGet()
            val status = answer.takeLast(3).toIntOrNull() ?: 0
            if (answer == "none") server.dropReply = { method, path -> method == "GET" && path == route }
            else if (answer.startsWith("page")) server.pageReply = { method, path -> if (method == "GET" && path == route) status else null }
            else server.falseReply = { method, path -> if (method == "GET" && path == route) status to org.json.JSONObject().put("message", "Not now.") else null }
            val state = phone.sync.sync(family.summary)
            assertTrue("$route $answer: $state", state is FamilyState.Failed && state.transient == quiet)
            assertEquals("$route $answer", quiet, phone.sync.stands(family.groupId))
            assertEquals("$route $answer", answer == "none", phone.sync.saves(family.groupId))
            server.dropReply = null
            server.falseReply = null
            server.pageReply = null
            phone.vault.memory.generation.incrementAndGet()
        }
    }

    /*
     * The disk refuses to let what is unsaved go, or HushOS is stopped before it did, and by the next check the person was let in again.
     * Fails if the family opens with it still there; if nothing remembers it over a restart; or if what they write after it goes too.
     */
    @Test
    fun anEndIsFinishedThoughTheyWereLetInAgain() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        for (stopped in listOf(true, false)) {
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            val folder = java.io.File(phone.vault.context.noBackupFilesDir, DraftStore.DIR).listFiles()!!.single { it.isDirectory }
            family.notMember = true
            if (stopped) {
                phone.sync.step = { if (it == "drafts") throw Stopped() }
                assertThrows(Stopped::class.java) { phone.sync.sync(family.summary) }
            }
            assertTrue(folder.setWritable(false))
            if (!stopped) assertTrue(phone.sync.sync(family.summary).let { it is FamilyState.Failed && it.removal })
            family.notMember = false
            phone.vault.close()
            val next = family.phone(phone.folder)
            assertTrue(next.sync.sync(family.summary) is FamilyState.Failed)
            assertTrue(held(next))
            assertTrue(folder.setWritable(true))
            accepted(next)
            assertFalse(held(next))
            keep(next)
            accepted(next)
            assertTrue(held(next))
            assertTrue(DraftStore.deleteAll(next.vault.context.noBackupFilesDir))
        }
    }

    private fun note(phone: FamilyFixture.Phone) = phone.folder.listFiles()!!.single { it.extension == "end" }

    /*
     * This phone can't say whether the family ended before: the note of an end is there and isn't given, or nothing of its records can
     * be reached. The server, asked, says they are in the family, and once more that they aren't. Fails if anything is deleted on no
     * answer, if the family opens before there is one, or if the server's own word deletes nothing.
     */
    @Test
    fun whatThePhoneCantSayIsNoEnd() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        for (way in listOf("the note", "the records")) for (ended in listOf(false, true)) {
            val case = "$way, $ended"
            family.notMember = false
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            if (way == "the note") phone.records.putEnd(family.member.id, family.groupId, listOf(family.workspaceId))
            val shut = if (way == "the note") note(phone) else phone.folder
            fun open(yes: Boolean) { shut.setReadable(yes); if (shut.isDirectory) shut.setExecutable(yes) }
            val steps = mutableListOf<String>()
            phone.sync.step = { steps.add(it) }
            open(false)
            family.notMember = ended
            val state = phone.sync.sync(family.summary)
            open(true)
            assertEquals(case, !ended, held(phone))
            assertTrue("$case: $state", state is FamilyState.Failed && state.removal == ended)
            assertFalse(case, phone.sync.stands(family.groupId))
            assertEquals("$case: $steps", ended, "end" in steps)
            family.notMember = false
            accepted(phone)
            // The note reads now, and is an end; the records name none.
            assertEquals(case, way == "the records" && !ended, held(phone))
            assertTrue(DraftStore.deleteAll(phone.vault.context.noBackupFilesDir))
        }
    }

    /*
     * The note of an end can't be read, and the server's one answer, to whoever asks, is that they aren't in the family; then it is out
     * of reach. Fails if a join or a list leaves what is unsaved in the family's folders for another answer.
     */
    @Test
    fun theFirstNotMemberIsActedOnByWhoeverAsked() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        for (by in listOf("a join", "a list")) {
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            phone.records.putEnd(family.member.id, family.groupId, listOf(family.workspaceId))
            val note = note(phone)
            assertTrue(note.setReadable(false))
            var asked = 0
            server.falseReply = { _, path ->
                if (!path.endsWith("/rosters")) null
                else org.json.JSONObject().put("code", "not-member").put("message", "Not now.").let { if (asked++ == 0) 404 to it else 503 to it }
            }
            family.listed = by == "a join"
            if (by == "a join") assertTrue(runCatching { phone.sync.joinStatus(family.groupId) }.isFailure) else phone.sync.listReconciling()
            assertFalse(by, held(phone))
            assertFalse(by, phone.sync.stands(family.groupId))
            server.falseReply = null
            family.listed = true
            assertTrue(note.setReadable(true))
            accepted(phone)
            phone.vault.close()
        }
    }

    /*
     * The member list names a folder that was never proven the family's: a share from somebody else, say, with somebody's work in it. An
     * end was noted before and can't be read, says nothing, or knows no folder, and the server says they are in the family. Fails if the
     * list's word deletes that work, or if a note that says nothing shuts the family for ever.
     */
    @Test
    fun aFolderOnlyTheMemberListNamesIsNotTheFamilysToClear() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        family.areaListed = false
        for (says in listOf("can't be read", "nothing", "no folder")) {
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            phone.records.putEnd(family.member.id, family.groupId, emptyList())
            val note = note(phone)
            if (says == "nothing") note.writeText("{") else if (says == "can't be read") assertTrue(note.setReadable(false))
            val state = phone.sync.sync(family.summary)
            assertTrue(says, held(phone))
            assertTrue("$says: $state", if (says == "can't be read") state is FamilyState.Failed && !state.removal else state is FamilyState.Accepted)
            assertEquals(says, says == "can't be read", note.exists())
            note.setReadable(true)
            accepted(phone)
            assertTrue(says, held(phone))
            assertFalse(says, note.exists())
        }
    }

    /*
     * Another vault of the app's finds the family's end while this check waits for an answer the server gave before it. Fails if that
     * answer is taken: the record it deleted would be back, and the family open.
     */
    @Test
    fun anAnswerOlderThanAnEndElsewhereIsAskedForAgain() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val inner = server.extraRoutes!!
        for (letIn in listOf(true, false)) {
            family.notMember = false
            val phone = family.phone()
            accepted(phone)
            val key = phone.vault.unlockAccount()
            var asks = 0
            server.extraRoutes = { method, segments, query, body ->
                inner(method, segments, query, body).also {
                    if (segments.lastOrNull() == "rosters" && ++asks == 1) {
                        assertTrue(DraftStore.of(phone.vault.context).removeWorkspace(family.member.id, family.workspaceId, key))
                        phone.records.delete(family.member.id, family.groupId)
                        family.notMember = !letIn
                    }
                }
            }
            val state = phone.sync.sync(family.summary)
            server.extraRoutes = inner
            assertTrue("$letIn: $state", if (letIn) state is FamilyState.Accepted && asks > 1 else state == FamilyState.Wiped)
            assertEquals(letIn, phone.records.read(family.member.id, family.groupId) != null)
        }
    }

    private fun draftsFolder(phone: FamilyFixture.Phone) = java.io.File(phone.vault.context.noBackupFilesDir, DraftStore.DIR).listFiles()!!.single { it.isDirectory }

    /*
     * Another vault of the app's finds the family's end while this check waits for its answer, and can't delete what is unsaved, or is
     * stopped before it did; the server says they are in it again. Fails if the family opens over what is left, or if the next check takes
     * what was written since.
     */
    @Test
    fun anEndLeftUnfinishedWhileACheckAsksIsFinishedFirst() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val inner = server.extraRoutes!!
        for (stuck in listOf(true, false)) {
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            val folder = draftsFolder(phone)
            var asks = 0
            server.extraRoutes = { method, segments, query, body ->
                inner(method, segments, query, body).also {
                    if (segments.lastOrNull() == "rosters" && ++asks == 1) {
                        phone.records.putEnd(family.member.id, family.groupId, listOf(family.workspaceId))
                        if (stuck) assertTrue(folder.setWritable(false))
                    }
                }
            }
            val state = phone.sync.sync(family.summary)
            server.extraRoutes = inner
            if (stuck) {
                assertTrue("$state", state is FamilyState.Failed && held(phone))
                assertTrue(folder.setWritable(true))
                accepted(phone)
            } else assertTrue("$state", state is FamilyState.Accepted)
            assertFalse(held(phone))
            keep(phone)
            accepted(phone)
            assertTrue(held(phone))
            assertTrue(DraftStore.deleteAll(phone.vault.context.noBackupFilesDir))
        }
    }

    /*
     * The phone deletes nothing of what is unsaved and won't write that it is still to go either. Fails if the next check doesn't finish
     * it while the server still says they aren't in the family, or if anything is deleted once it says they are: nothing here says more.
     */
    @Test
    fun anEndThePhoneCantNoteGoesByTheServersNextWord() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        for (letIn in listOf(false, true)) {
            family.notMember = false
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            val folder = draftsFolder(phone)
            family.notMember = true
            assertTrue(folder.setWritable(false) && phone.folder.setWritable(false))
            assertTrue(phone.sync.sync(family.summary).let { it is FamilyState.Failed && it.removal })
            assertTrue(phone.folder.setWritable(true) && folder.setWritable(true))
            assertTrue(phone.folder.walkTopDown().none { it.extension == "end" })
            family.notMember = !letIn
            if (letIn) accepted(phone) else assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
            assertEquals(letIn, held(phone))
            assertTrue(DraftStore.deleteAll(phone.vault.context.noBackupFilesDir))
        }
    }

    /*
     * The family's record can't be opened and goes, HushOS starts again, and then the family ends. Fails unless the end finds what is
     * unsaved in its folders, which knows only its folder.
     */
    @Test
    fun whatIsUnsavedIsFoundThoughTheRecordWentFirst() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        keep(phone)
        phone.sync.dropRecord(family.groupId)
        phone.vault.close()
        family.listed = false
        val next = family.phone(phone.folder)
        assertEquals(emptyList<FamilySync.Revised>(), next.sync.listReconciling().second)
        assertTrue(held(next))
        family.notMember = true
        assertEquals(listOf(FamilyState.Wiped), next.sync.listReconciling().second.map { it.state })
        assertFalse(held(next))
        assertEquals(emptyList<String>(), next.sync.unsettled(emptyList()))
    }

    /*
     * The family ends while the note of its folders, the one thing that still names them, can't be read (or nothing can be written
     * either). Then the server's list leaves the family out for good, or they are let in again, the note readable by then or not. Fails
     * if the end counts as finished, if it isn't asked about again, if the family opens while an end is noted and not finished, or if
     * anything is deleted for an end nothing says any more.
     */
    @Test
    fun anEndThatCantReadEverythingIsFinishedLater() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        for (then in listOf("left out", "let in", "let in, still unreadable", "let in, was never written")) {
            family.notMember = false
            family.listed = true
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            phone.sync.dropRecord(family.groupId)
            phone.vault.close()
            val next = family.phone(phone.folder)
            fun notes() = phone.folder.listFiles()!!.filter { it.extension == "end" || it.extension == "areas" }
            val areas = notes().single()
            assertTrue(areas.setReadable(false))
            if (then.endsWith("written")) assertTrue(phone.folder.setWritable(false))
            family.listed = false
            family.notMember = true
            assertTrue(then, next.sync.listReconciling().second.single().state.let { it is FamilyState.Failed && it.removal })
            assertTrue(then, held(next))
            assertTrue(phone.folder.setWritable(true))
            assertEquals(then, !then.endsWith("written"), notes().any { it.extension == "end" })
            if (!then.endsWith("unreadable")) assertTrue(areas.setReadable(true))
            if (then == "left out") {
                assertEquals(listOf(FamilyState.Wiped), next.sync.listReconciling().second.map { it.state })
            } else {
                family.notMember = false
                family.listed = true
                if (then.endsWith("unreadable")) {
                    assertTrue(then, next.sync.sync(family.summary) is FamilyState.Failed && held(next))
                    assertTrue(areas.setReadable(true))
                }
                accepted(next)
            }
            val unsaid = then.endsWith("written")
            assertEquals(then, unsaid, held(next))
            assertEquals(then, if (unsaid) listOf("areas") else emptyList(), notes().map { it.extension })
            assertEquals(then, emptyList<String>(), if (then == "left out") next.sync.unsettled(emptyList()) else emptyList())
            assertTrue(DraftStore.deleteAll(next.vault.context.noBackupFilesDir))
            next.vault.close()
        }
    }

    /* Somebody signs out once an end is finished and before the screens are told. Fails if whoever signs in next is told of it. */
    @Test
    fun anEndIsToldToItsOwnSessionOnly() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        val session = com.hushos.app.data.drive.Shared.session(app)!!
        for (locked in listOf(false, true)) {
            family.notMember = false
            val phone = family.phone()
            accepted(phone)
            val since = FamilyEnds.count.value
            var reached = false
            phone.sync.step = {
                if (it == "told") {
                    // Signed out as it is open, or locked first and somebody signed in since.
                    if (locked) { FamilySessions.lock(); com.hushos.app.data.drive.Shared.writeSession(app, session.copy(token = "another")) } else phone.vault.close()
                    reached = true
                }
            }
            family.notMember = true
            val state = runCatching { phone.sync.sync(family.summary) }
            assertTrue("$locked: $state ${state.exceptionOrNull()?.stackTraceToString()}", reached && phone.vault.locked == locked)
            assertEquals("$locked", since, FamilyEnds.count.value)
        }
    }

    /*
     * An end isn't finished, HushOS starts again, and the server gives a check no answer for the account's keys, or the join screen none
     * for the families. Fails if what is unsaved waits for that answer: deleting it needs none.
     */
    @Test
    fun anEndIsFinishedWithNoAnswer() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val inner = server.extraRoutes!!
        for (joining in listOf(false, true)) {
            val phone = family.phone()
            accepted(phone)
            keep(phone)
            phone.records.putEnd(family.member.id, family.groupId, listOf(family.workspaceId))
            phone.vault.close()
            val next = family.phone(phone.folder)
            val since = FamilyEnds.count.value
            server.extraRoutes = { method, segments, query, body ->
                if (segments == if (joining) listOf("groups") else listOf("auth", "identity")) 503 to org.json.JSONObject().put("message", "No.") else inner(method, segments, query, body)
            }
            if (joining) assertTrue(runCatching { next.sync.joinStatus(family.groupId) }.isFailure) else assertTrue(next.sync.sync(family.summary) is FamilyState.Failed)
            server.extraRoutes = inner
            assertFalse("$joining", held(next))
            assertTrue(FamilyEnds.ended(family.member.id, family.workspaceId, since))
        }
    }

    /* A family found forked: its end was acted on then. Fails if a refusal after it is taken for another end. */
    @Test
    fun aRefusalAfterAForkIsNoOtherEnd() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        family.chain = listOf(family.r1, family.r2, family.r3)
        val phone = family.phone()
        accepted(phone)
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Fork)
        val steps = mutableListOf<String>()
        phone.sync.step = { steps.add(it) }
        phone.sync.refuse(family.groupId)
        assertEquals(emptyList<String>(), steps)
    }

    /*
     * Another member renames Sam's file and uploads a new version: a refresh of the folder shows the new name and opens the
     * new content, through the ledger. Fails if a family row this process opened is kept whatever the server serves now.
     */
    @Test
    fun anotherMembersRenameAndNewVersionShowAfterARefresh() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        assertEquals("Recipes.txt", phone.vault.listChildren(family.rootId).single().name)
        server.renameAs(family.fileId, "Recipes (Sam).txt")
        server.newVersion(family.fileId, "second version".toByteArray())
        val after = phone.vault.listChildren(family.rootId).single()
        assertEquals("Recipes (Sam).txt", after.name)
        val out = File.createTempFile("family", ".txt")
        phone.vault.download(after.id, out)
        assertEquals("second version", out.readText())
        // Still the family's: judged by its member list, Sam's rename verified by the family.
        assertNull(phone.sync.verdicts(listOf(after.node), family.groupId).single().mark)
    }

    /*
     * Another member's new version, and the folder's own row listed afresh: the screens find the row from before until the new one is
     * open, never none, which they take for gone. One that stops opening here goes, and is said not to open. Fails if a row is dropped
     * before the one that takes its place is there, or if one that doesn't open now leaves its older copy to be read.
     */
    @Test
    fun aRowStaysUntilItsNewerCopyIsOpenAndGoesWhereThatDoesntOpen() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        fun version() = phone.vault.item(family.workspaceId, family.fileId)?.node?.currentVersion?.id
        val file = phone.vault.listChildren(family.rootId).single()
        val top = phone.vault.item(family.workspaceId, family.rootId)!!.node
        val before = file.node.currentVersion!!.id
        server.newVersion(family.fileId, "second version".toByteArray())
        val after = server.node(family.fileId).versions.first().id
        val seen = ArrayList<Pair<Boolean, String?>>()
        phone.vault.whileLedgerOpens = { seen.add((phone.vault.item(family.workspaceId, family.rootId) != null) to version()) }
        phone.vault.listChildren(family.rootId)
        phone.vault.openListed(top)
        phone.vault.whileLedgerOpens = null
        assertEquals(listOf(true to before, true to after), listOf(seen.first(), seen.last()))
        assertTrue("missing for a moment: $seen", seen.all { (there, version) -> there && version != null })
        assertEquals(after, version())

        server.damage(family.fileId)
        assertEquals(listOf(family.fileId), phone.vault.list(family.rootId, family.workspaceId).unread.map { it.id })
        assertNull(phone.vault.item(family.workspaceId, family.fileId))
        assertNull(phone.vault.nodes.key(family.workspaceId, family.fileId))
    }

    /*
     * Every row was dropped (a key change), and a family's file keeps its key until it is read again. Served in a later format, or
     * damaged, it is not open here any more: its key goes too. A write that landed while it failed keeps what it brought. Fails if a key
     * without a row stays to read an older copy by, or if what landed meanwhile goes with what was there before.
     */
    @Test
    fun aKeyWithoutItsRowGoesWhereTheFileDoesntOpenNow() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val nodes = phone.vault.nodes
        val served = phone.vault.api.children(family.rootId, family.workspaceId, null).children.single()
        val damaged = com.hushos.app.data.drive.NodeView.from(JSONObject(served.rawJson).put("metadataEnvelope", base64urlEncode(ByteArray(96) { 7 })).put("metadataVersion", served.metadataVersion.toLong() + 1))
        for (now in listOf(served.copy(envelopeSuite = 2), damaged)) {
            phone.vault.openListed(served)
            nodes.forgetRows()
            assertNotNull(nodes.key(family.workspaceId, family.fileId))
            assertThrows(Exception::class.java) { phone.vault.openListed(now) }
            assertNull(nodes.key(family.workspaceId, family.fileId))
            assertFalse(nodes.viaLedger(family.workspaceId, family.fileId))
        }
        val held = phone.vault.openListed(served)
        val key = nodes.key(family.workspaceId, family.fileId)!!
        val written = held.copy(node = held.node.copy(metadataVersion = damaged.metadataVersion + 1uL))
        phone.vault.whileLedgerOpens = { nodes.put(written, key, viaLedger = true) }
        assertThrows(Exception::class.java) { phone.vault.openListed(damaged) }
        phone.vault.whileLedgerOpens = null
        assertTrue(written === phone.vault.item(family.workspaceId, family.fileId))
        assertNotNull(nodes.key(family.workspaceId, family.fileId))
    }

    /* A family's file is asked for with every row dropped. Fails if it is looked for in this account's own drive. */
    @Test
    fun aFileIsFetchedWhileNoRowOfItsFamilyIsHeld() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val inner = server.folder(family.rootId, "Inner")
        val deep = server.file(inner, "Deep.txt", "deep".toByteArray())
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        phone.vault.listChildren(inner, family.workspaceId)
        phone.vault.nodes.forgetRows()
        val out = File.createTempFile("family", ".txt")
        phone.vault.download(deep, out, workspaceId = family.workspaceId)
        assertEquals("deep", out.readText())
    }

    /*
     * Route 25 names one of this account's own folders as the family area's top folder: refused as the family's Couldn't
     * check, never opened through the personal key path, and nothing personal becomes a family folder. Fails if the root is
     * opened by its own workspace.
     */
    @Test
    fun aRootFromAnotherWorkspaceIsRefusedAndNothingPersonalBecomesAFamilyFolder() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        family.servedRootId = server.root
        val phone = family.phone()
        val area = accepted(phone).areas.single()
        assertFalse(area.openable)
        assertNull("a personal folder was handed out as the family's top folder", area.root)
        assertEquals("Couldn’t check this folder’s keys", area.line)
        assertFalse(phone.vault.isFamilyWorkspace(server.workspace))
        assertFalse(phone.sync.familyAreas().containsKey(server.workspace.lowercase()))
        assertFalse(phone.vault.familyNodes.containsKey(server.root))
    }

    /* Route 25 names a file inside the area, not its top folder: refused the same way. */
    @Test
    fun aRootThatIsNotTheAreasTopFolderIsRefused() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        family.servedRootId = family.fileId
        val phone = family.phone()
        val area = accepted(phone).areas.single()
        assertFalse(area.openable)
        assertNull(area.root)
    }

    /* Holds the first GET of a version's address until released; the latch says it is waiting. */
    private fun holdVersionUrl(): Pair<java.util.concurrent.CountDownLatch, java.util.concurrent.CountDownLatch> {
        val waiting = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        var held = false
        server.beforeAnswer = { method, path ->
            if (!held && method == "GET" && path.startsWith("drive/versions/") && path.endsWith("/url")) {
                held = true
                waiting.countDown()
                release.await(10, java.util.concurrent.TimeUnit.SECONDS)
            }
        }
        return waiting to release
    }

    /*
     * #247 check, round 3: a share (Grace's, served by the server) that targets the family's own folder. Mounted after
     * route 25 proved the folder, it is refused, and the family's rows stay the ledger's. Fails if a share mount can put a
     * row and key into a family's folder.
     */
    @Test
    fun aShareIntoAFamilyFolderIsRefusedAtMount() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        server.shareWithMe(family.fileId)
        server.pinGrace()
        val mount = phone.vault.mountShares().single()
        assertNotNull("a share into a family folder was mounted", mount.error)
        assertTrue(phone.vault.nodes.viaLedger(family.workspaceId, family.fileId))
    }

    /*
     * #247 check, round 3: the share was mounted before the family's folder was proven (nothing yet named it a family's).
     * Once route 25 proves it, what the share put there goes, and the family's file is opened by the ledger alone. Fails if
     * becoming a family folder keeps a share's rows.
     */
    @Test
    fun aShareMountedBeforeTheFolderWasProvenIsEvictedWhenItIs() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        assertNull(phone.vault.mountShares().single().error)
        assertNotNull(phone.vault.nodes.row(family.workspaceId, family.fileId))
        accepted(phone)
        assertNull("the share's row outlived the folder becoming a family's", phone.vault.nodes.row(family.workspaceId, family.fileId))
        assertNull(phone.vault.nodes.key(family.workspaceId, family.fileId))
        phone.vault.listChildren(family.rootId, family.workspaceId)
        assertTrue(phone.vault.nodes.viaLedger(family.workspaceId, family.fileId))
    }

    /*
     * #247 check, round 3: after a fork cleared the family, a share refresh can't put the family's file back, and a
     * download of it refuses; nor does a row and key put there any way but the ledger download. Fails if a share mount or
     * a cached row stands in for the ledger.
     */
    @Test
    fun afterAForkClearAShareRefreshCantRefillTheFamilyAndDownloadRefuses() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single()
        val key = phone.vault.nodes.key(family.workspaceId, family.fileId)!!
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Fork)
        server.shareWithMe(family.fileId)
        server.pinGrace()
        assertNotNull(phone.vault.mountShares().single().error)
        assertNull("a share refresh refilled the forked family", phone.vault.nodes.row(family.workspaceId, family.fileId))
        // A row and key held for the family file that its ledger didn't open (as a share mount would leave them).
        phone.vault.nodes.put(file, key)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val out = File(cache, "opened/elsewhere/Recipes.txt")
        assertThrows(FamilyFailure::class.java) { phone.vault.download(family.fileId, out, workspaceId = family.workspaceId) }
        assertFalse(out.exists())
    }

    /*
     * A family's file is being looked at (the photo backup compares its bytes) when the family is let go of: not one piece of
     * it is handed over after. Fails if only downloads ask.
     */
    @Test
    fun aFileReadThroughStopsWithItsFamily() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val file = phone.vault.listChildren(family.rootId, family.workspaceId).single()
        val version = file.node.currentVersion!!.id
        var pieces = 0
        phone.vault.readThrough(file, version) { pieces++ }
        assertTrue(pieces > 0)
        pieces = 0
        val (waiting, release) = holdVersionUrl()
        var failure: Throwable? = null
        val read = kotlin.concurrent.thread { failure = runCatching { phone.vault.readThrough(file, version) { pieces++ } }.exceptionOrNull() }
        assertTrue("the reading never asked for its address", waiting.await(10, java.util.concurrent.TimeUnit.SECONDS))
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Fork)
        release.countDown()
        read.join(10_000)
        server.beforeAnswer = null
        assertTrue("$failure", failure is FamilyFailure)
        assertEquals(0, pieces)
    }

    /*
     * #247 check, round 9: a share of the family's file is opened (the viewer's copy, not kept) and the app restarts
     * before its folder is proven; the new vault holds nothing of the share. When the sync proves the folder, the copy
     * goes all the same: share copies live under their workspace's folder, which a proof deletes whole. Fails if a proof
     * finds a share's copies only by the ids this process remembers.
     */
    @Test
    fun aShareCopyOpenedBeforeARestartGoesWhenItsFolderIsProven() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val before = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        val root = before.vault.mountShares().single().root!!
        val copy = File(before.vault.openedCopyFolder(root)!!, "${family.fileId}/${root.node.currentVersion!!.id}/${root.name}")
        before.vault.download(family.fileId, copy, workspaceId = family.workspaceId)
        assertTrue(copy.exists())
        // A restart: this session's vault ends, and the next holds no row, key or id of the share.
        before.vault.close()
        val after = family.phone()
        assertNull(after.vault.nodes.row(family.workspaceId, family.fileId))
        assertTrue(copy.exists())
        accepted(after)
        assertFalse("a share's copy outlived a restart and its folder being proven a family's", copy.exists())
    }

    /*
     * #247 check, round 9: copies an earlier release left flat under opened/<node> can't be tied to a workspace a proof
     * looks in. At the next start, each one this account's own drive doesn't hold goes; the own drive's stays. Fails if
     * a flat copy of something else outlives the start, or the own drive's copies are swept with them.
     */
    @Test
    fun aFlatCopyAnEarlierReleaseLeftGoesAtStartUnlessItIsTheOwnDrives() {
        // The mirror is one per process and Robolectric keeps statics between tests: one an earlier test left at the head
        // of the same workspace's feed never files Mine.txt, and its copy would read as someone else's.
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        org.robolectric.RuntimeEnvironment.getApplication().deleteDatabase("mirror.db")
        val mine = server.file(server.root, "Mine.txt", "my own".toByteArray())
        val first = family.phone()
        first.vault.buildCatalogue()
        first.vault.close()
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val stray = File(cache, "opened/${UUID.randomUUID()}/v1/Recipes.txt").apply { parentFile!!.mkdirs(); writeText("theirs") }
        val own = File(cache, "opened/$mine/v1/Mine.txt").apply { parentFile!!.mkdirs(); writeText("my own") }
        family.phone()
        assertFalse("a flat copy of a share outlived the next start", stray.exists())
        assertTrue("the own drive's copy was swept", own.exists())
    }

    /*
     * #247 check, round 7: a keep job's own vault (jobVault, a second vault of the session) opened a share of the family's
     * file and is downloading it when the app's vault proves the folder a family's. The job stops, its partial copy goes,
     * and it keeps, downloads and mounts nothing of the folder after. Fails if a vault's family state is its own, so a
     * job never sees what the app's vault learned.
     */
    @Test
    fun aJobsVaultKeepsNothingOnceTheAppsVaultProvesTheShareAFamilysFolder() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        AccountStore.of(app).adopt(Shared.session(app)!!.userId)
        val job = Vault.fromShared(app)!!
        val root = job.mountShares().single().root!!
        val (waiting, release) = holdVersionUrl()
        var failure: Throwable? = null
        val keep = kotlin.concurrent.thread { failure = runCatching { job.keepDownloaded(root) }.exceptionOrNull() }
        assertTrue("the keep never asked for its address", waiting.await(10, java.util.concurrent.TimeUnit.SECONDS))
        accepted(phone)
        release.countDown()
        keep.join(10_000)
        server.beforeAnswer = null
        assertNotNull("a job's keep went on after the app's vault proved the folder a family's", failure)
        assertFalse(Offline.entries(app).any { it.id == family.fileId })
        assertFalse("a job's partial copy stayed", File(Offline.root(app), family.fileId).exists())
        // The share's row again, now a family folder's: kept only under the family's keys, never under the share's.
        assertThrows(FamilyFailure::class.java) { job.keepDownloaded(root) }
        val out = File(app.cacheDir, "opened/${family.fileId}/v/Recipes.txt")
        assertThrows(FamilyFailure::class.java) { job.download(family.fileId, out, workspaceId = family.workspaceId) }
        assertFalse(out.exists())
        assertNotNull(job.mountShares().single().error)
    }

    /*
     * #247 check, round 6: a share of the family's file is kept on this phone and opened in another app before route 25
     * proves its folder. Once proven, the kept file, its entry and the copy opened from it are gone (none of them is under
     * opened/family/<workspace>, where a family's clear looks), and the screens hear which. Fails if becoming a family
     * folder leaves a share's plaintext on the phone.
     */
    @Test
    fun aShareFileKeptOnThisPhoneGoesWhenItsFolderIsProven() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        val root = phone.vault.mountShares().single().root!!
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        // This phone holds the account (a kept file is only this account's to keep).
        AccountStore.of(app).adopt(Shared.session(app)!!.userId)
        phone.vault.keepDownloaded(root)
        assertNotNull(phone.vault.keptCopy(root))
        assertTrue(Offline.entries(app).any { it.id == family.fileId })
        assertEquals(1, Offline.everything(app).size)
        val opened = File(app.cacheDir, "opened/${family.fileId}/${root.node.currentVersion!!.id}/${root.name}")
        phone.vault.download(family.fileId, opened, workspaceId = family.workspaceId)
        assertTrue(opened.exists())
        accepted(phone)
        assertFalse("a share's kept file outlived its folder becoming a family's", Offline.entries(app).any { it.id == family.fileId })
        assertEquals(emptyList<String>(), Offline.everything(app))
        assertFalse(File(Offline.root(app), family.fileId).exists())
        assertFalse("a copy opened from the share outlived its folder becoming a family's", opened.exists())
        assertTrue(family.fileId in phone.vault.drainFamilyPurged())
    }

    /*
     * #247 check, round 6: a rename of a share's file starts before route 25 proves its folder; a sync proves it (its
     * guard stored) as the rename reaches its final gate. The rename is refused as a family folder's and nothing is sent.
     * Fails if the last check before a write lets a proven family folder through once its guard is stored.
     */
    @Test
    fun aRenameHeldWhileItsFolderIsProvenIsRefusedAndNothingIsSent() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        assertNull(phone.vault.mountShares().single().error)
        val before = server.node(family.fileId).metadataVersion
        proveAtTheGate(phone)
        // Begun on the share's path (its keys): refused at the final gate, never sent as the family's.
        assertThrows(FamilyFailure::class.java) { phone.vault.rename(family.fileId, "Renamed.txt") }
        assertEquals("a rename was sent into a folder proven a family's", before, server.node(family.fileId).metadataVersion)
    }

    /*
     * #247 check, round 6: sharing a share's file with Grace; her address is looked up and checked, then a sync proves
     * the folder before the share is sent. It is refused and the server makes no share. Fails if share() sends without the
     * final gate after its lookup.
     */
    @Test
    fun aShareSentAfterItsLookupIntoAFolderProvenMeanwhileIsRefused() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        val root = phone.vault.mountShares().single().root!!
        val grace = server.settings().pinOf(server.grace.id)!!
        proveAtTheGate(phone)
        assertThrows(FamilyFailure::class.java) { phone.vault.share(root, grace, "viewer") }
        assertEquals("a share was made in a folder proven a family's", 0, server.sharesMade.size)
    }

    /*
     * #247 check, round 6: a selection with a share's file goes to the trash while a sync proves its folder. The batch is
     * refused and the file stays where it is. Fails if a batch write skips the final gate.
     */
    @Test
    fun aBatchIntoAFolderProvenMeanwhileIsRefused() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        assertNull(phone.vault.mountShares().single().error)
        val sent = java.util.Collections.synchronizedList(ArrayList<String>())
        server.beforeAnswer = { method, path -> if (method != "GET") sent.add(path) }
        proveAtTheGate(phone)
        val outcome = kotlinx.coroutines.runBlocking { phone.vault.trashMany(listOf(family.fileId)) }.single()
        server.beforeAnswer = null
        assertTrue("a batch went out into a folder proven a family's: $sent", sent.none { "trash" in it })
        assertTrue(outcome.isFailure)
        assertNull(server.node(family.fileId).trashedAt)
    }

    /* The first write into the family's folder that reaches its final gate finds it proven by a sync (its guard stored). */
    private fun proveAtTheGate(phone: FamilyFixture.Phone) {
        var proven = false
        phone.vault.beforeWriteGate = { ws ->
            if (!proven && ws.equals(family.workspaceId, ignoreCase = true)) { proven = true; accepted(phone) }
        }
    }

    /*
     * #247 check, item 1: an accepted member list names a received share's workspace (a hostile roster). The barrier's
     * hold over it never makes it a family folder: the share still opens and lists, a write into it isn't refused as a
     * family's, and the family's own folder, proven by route 25, still is one. Fails if a roster's word classes a
     * workspace as family.
     */
    @Test
    fun aRosterNamingAShareNeverMakesItAFamilyFolder() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val shared = server.folder(server.graceRoot, "S")
        server.file(shared, "t.txt", "theirs".toByteArray())
        server.shareWithMe(shared)
        server.pinGrace()
        assertNull(phone.vault.mountShares().single().error)
        // What the accept path holds when the member list names the share's workspace.
        phone.vault.holdAsFamilyWorkspaces(listOf(server.graceWorkspace), family.groupId)
        assertFalse("a roster's word made a share a family folder", phone.vault.isFamilyWorkspace(server.graceWorkspace))
        assertEquals(listOf("t.txt"), phone.vault.listChildren(shared).map { it.name })
        phone.vault.refuseFamilyWrite(server.graceWorkspace)
        assertTrue(phone.vault.isFamilyWorkspace(family.workspaceId))
    }

    /*
     * #247 check, round 4: a member list names a received share's workspace before the share is mounted. While that
     * family's guard is owed, the barrier refuses the mount; once the guard is stored, the share mounts, lists and opens
     * like any other, on every later refresh. Fails if a roster's word keeps refusing the share after the guard is stored.
     */
    @Test
    fun aShareARosterNamedMountsOnceTheGuardIsStored() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val shared = server.folder(server.graceRoot, "S")
        server.file(shared, "t.txt", "theirs".toByteArray())
        server.shareWithMe(shared)
        server.pinGrace()
        // What the accept path holds when the member list names the share's workspace, its guard not yet stored.
        val debt = family.leaveGuardOwed(phone.vault)
        phone.vault.holdAsFamilyWorkspaces(listOf(server.graceWorkspace), family.groupId)
        assertNotNull("a share was mounted under a barrier still up", phone.vault.mountShares().single().error)
        phone.vault.familyGuardKept(debt)
        repeat(2) {
            assertNull("a stored guard's roster still refused the share", phone.vault.mountShares().single().error)
            assertEquals(listOf("t.txt"), phone.vault.listChildren(shared).map { it.name })
        }
        assertFalse(phone.vault.isFamilyWorkspace(server.graceWorkspace))
    }

    /*
     * #247 check, round 4: two families' member lists name the same workspace, the first one's guard stored. The second
     * family's barrier still holds writes into it while its own guard is owed. Fails if the first roster to name a
     * workspace keeps every later family's barrier off it.
     */
    @Test
    fun aWorkspaceNamedByTwoFamiliesIsHeldByEachBarrier() {
        val other = UUID.randomUUID().toString()
        val phone = family.phone()
        phone.vault.holdAsFamilyWorkspaces(listOf(server.graceWorkspace), other)
        val debt = family.leaveGuardOwed(phone.vault)
        phone.vault.holdAsFamilyWorkspaces(listOf(server.graceWorkspace), family.groupId)
        assertThrows(GuardUnsaved::class.java) { phone.vault.refuseFamilyWrite(server.graceWorkspace) }
        phone.vault.familyGuardKept(debt)
        phone.vault.refuseFamilyWrite(server.graceWorkspace)
    }

    /*
     * #247 check, round 5: a share into the family's folder is checked and its granter judged before route 25 proved the
     * folder; the sync proves it (and empties it) while the mount is between the granter and keeping the row. The mount
     * resumes and keeps nothing, and the family's file is the ledger's alone. Fails if the last check isn't made where
     * the share is kept, under the lock the proof takes.
     */
    @Test
    fun aShareMountedWhileItsFolderIsProvenKeepsNothing() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        var proven = false
        phone.vault.beforeKept = { ws -> if (!proven && ws.equals(family.workspaceId, ignoreCase = true)) { proven = true; accepted(phone) } }
        val mount = phone.vault.mountShares().single()
        phone.vault.beforeKept = null
        assertTrue("the sync never ran while the share was mounted", proven)
        assertNotNull("a share was kept in a folder proven a family's while it mounted", mount.error)
        assertNull(phone.vault.nodes.row(family.workspaceId, family.fileId))
        assertNull(phone.vault.nodes.key(family.workspaceId, family.fileId))
        phone.vault.listChildren(family.rootId, family.workspaceId)
        assertTrue(phone.vault.nodes.viaLedger(family.workspaceId, family.fileId))
    }

    /*
     * #247 check, round 5: a share of the family's top folder, mounted before route 25 proved it, is listed; the sync
     * proves the folder (its ledger opens the folder and file) while the listing opens them under the share's keys. What
     * the listing opened is not kept over the ledger's. Fails if a row opened outside the ledger is kept without
     * checking, where it is kept, that its folder isn't a family's now.
     */
    @Test
    fun aShareListingWhileItsFolderIsProvenKeepsNothingOverTheLedger() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.rootId)
        server.pinGrace()
        assertNull(phone.vault.mountShares().single().error)
        var proven = false
        phone.vault.beforeKept = { ws -> if (!proven && ws.equals(family.workspaceId, ignoreCase = true)) { proven = true; accepted(phone) } }
        runCatching { phone.vault.listChildren(family.rootId, family.workspaceId) }
        phone.vault.beforeKept = null
        assertTrue("the sync never ran while the share was listed", proven)
        for (id in listOf(family.rootId, family.fileId)) {
            if (phone.vault.nodes.row(family.workspaceId, id) != null) {
                assertTrue("a row opened under the share's keys replaced the ledger's", phone.vault.nodes.viaLedger(family.workspaceId, id))
            }
        }
    }

    /*
     * #247 check, round 5: a share of the family's file downloads while route 25 proves its folder. The download stops
     * with the family's words, and nothing is written under the share's key. Fails if a download that began as a share's
     * goes on writing once its folder is proven a family's.
     */
    @Test
    fun aShareDownloadStopsWhenItsFolderIsProven() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        assertNull(phone.vault.mountShares().single().error)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val destination = File(cache, "opened/elsewhere/Recipes.txt")
        val (waiting, release) = holdVersionUrl()
        var failure: Throwable? = null
        val download = kotlin.concurrent.thread {
            failure = runCatching { phone.vault.download(family.fileId, destination, workspaceId = family.workspaceId) }.exceptionOrNull()
        }
        assertTrue("the download never asked for its address", waiting.await(10, java.util.concurrent.TimeUnit.SECONDS))
        accepted(phone)
        release.countDown()
        download.join(10_000)
        server.beforeAnswer = null
        assertTrue("a share's download went on in a folder proven a family's: $failure", failure is FamilyFailure)
        assertFalse(destination.exists())
    }

    /*
     * Round 16, item 2: another member moves the file from the family's top folder into a subfolder. The subfolder's
     * newer listing opens it first; the top folder's older listing (answered before the move) lands after. The file shows
     * only in its new folder. Fails if a listing keeps a cached row whose parent is now another folder.
     */
    @Test
    fun aMovedFileShowsOnlyInItsNewFolder() {
        val sub = server.folder(family.rootId, "Trips")
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        assertEquals(setOf(sub, family.fileId), phone.vault.listChildren(family.rootId, family.workspaceId).map { it.id }.toSet())
        // The top folder's page as the server answered it before the move.
        val before = JSONObject().put("folder", server.node(family.rootId).json()).put("ancestors", org.json.JSONArray())
            .put("children", org.json.JSONArray().put(server.node(sub).json()).put(server.node(family.fileId).json())).put("nextCursor", JSONObject.NULL)
        server.moveAs(family.fileId, sub)
        assertEquals(listOf(family.fileId), phone.vault.listChildren(sub, family.workspaceId).map { it.id })
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "drive/nodes/${family.rootId}/children") 200 to before else inner(method, segments, query, body)
        }
        assertEquals("the moved file showed in its old folder too", listOf(sub), phone.vault.listChildren(family.rootId, family.workspaceId).map { it.id })
    }

    /*
     * Round 15: ids shared between a family and this account's drive. A family row served with a personal file's id is
     * refused, and so is a personal row with a family file's id, so nothing keyed by node id can mix them; and the family's
     * own root and file open, list, download and judge by their workspace. Fails if a family row may share an id with
     * another workspace's, or if a family lookup goes by id alone.
     */
    @Test
    fun familyRowsNeverShareAnIdWithAnotherWorkspace() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId, family.workspaceId)
        val mine = server.file(server.root, "Mine.txt", "my own".toByteArray())
        phone.vault.listChildren(server.root)
        val personal = phone.vault.item(server.workspace, mine)!!
        // A family listing that names the personal file's id: refused, nothing kept under the family's workspace.
        val familyFile = phone.vault.item(family.workspaceId, family.fileId)!!
        assertThrows(FamilyFailure::class.java) { phone.vault.open(familyFile.node.copy(id = mine)) }
        assertNull(phone.vault.item(family.workspaceId, mine))
        // A personal row that names the family file's id: refused too.
        assertThrows(Refused::class.java) { phone.vault.open(personal.node.copy(id = family.fileId)) }
        assertEquals(setOf(family.workspaceId), phone.vault.nodes.workspacesOf(family.fileId))
        // The family's own: listed, downloaded and found by its workspace.
        assertEquals(listOf(family.fileId), phone.vault.listChildren(family.rootId, family.workspaceId).map { it.id })
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        phone.vault.download(family.fileId, copy, workspaceId = family.workspaceId)
        assertEquals("marker-family", copy.readText())
        assertEquals(family.workspaceId, phone.vault.item(family.workspaceId, family.rootId)?.node?.workspaceId)
    }

    /*
     * Round 14, item 1: a family row and a personal file share a node id. Downloading the family row never fetches the
     * personal file: not its bytes, not under the family row's path. Fails if the download looks the row up by id alone
     * (which prefers this account's own).
     */
    @Test
    fun aFamilyRowNeverDownloadsThePersonalFileWithItsId() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val mine = server.file(server.root, "Mine.txt", "my own plaintext".toByteArray())
        val personal = phone.vault.listChildren(server.root).single { it.id == mine }
        // A row of the family folder under the same id, as a hostile or colliding listing would leave it.
        val twin = personal.copy(node = personal.node.copy(workspaceId = family.workspaceId))
        phone.vault.nodes.put(twin, com.hushos.core.randomBytes(32u))
        assertEquals("the trap: by id alone, this account's own row", server.workspace, phone.vault.item(mine)?.node?.workspaceId)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val destination = File(FamilyCopies.folder(cache, family.workspaceId)!!, "$mine/v/Mine.txt")
        runCatching { phone.vault.download(mine, destination, workspaceId = family.workspaceId) }
        assertFalse("the family row's download wrote the personal file", destination.exists() && destination.readText() == "my own plaintext")
        assertFalse(destination.exists())
        // An id the family's workspace doesn't hold at all is refused, never answered with the personal row.
        val other = server.file(server.root, "Other.txt", "also mine".toByteArray())
        phone.vault.listChildren(server.root)
        assertThrows(NotFound::class.java) { phone.vault.download(other, File(cache, "opened/x/Other.txt"), workspaceId = family.workspaceId) }
    }

    /*
     * Round 13, A: a family copy left from a workspace no family here holds (a record that lost track of it, a crash) is
     * deleted when the families start, before any family download, and again after a wipe. Fails if copy cleanup still
     * depends on a record naming the workspace.
     */
    @Test
    fun aCopyNoFamilyHoldsIsDeletedAtStartAndAfterAWipe() {
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        fun stray() = File(cache, "opened/family/0a1b2c3d-0000-4000-8000-0000000000b9/node/v1/Old.txt").apply { parentFile!!.mkdirs(); writeText("plaintext") }
        val first = stray()
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        assertFalse("a copy no family holds survived the start", first.exists())
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        phone.vault.download(family.fileId, copy)
        val second = stray()
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
        assertFalse("a copy no family holds survived the wipe", second.exists())
        assertFalse(copy.exists())
    }

    /* Round 13, A: the copies of a family accepted now survive every sweep (a sync, a change of its folders, a sweep run alone). */
    @Test
    fun anAcceptedFamilysCopiesSurviveTheSweep() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        phone.vault.download(family.fileId, copy)
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.sync.sweepCopies()
        assertTrue("an accepted family's copy was swept", copy.exists())
    }

    /* Round 13, A: a closed vault sweeps nothing: what is there may be the next session's. */
    @Test
    fun aClosedVaultSweepsNothing() {
        val phone = family.phone()
        phone.vault.close()
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(cache, "opened/family/0a1b2c3d-0000-4000-8000-0000000000c9/node/v1/New.txt").apply { parentFile!!.mkdirs(); writeText("next session") }
        phone.vault.sweepFamilyCopies(emptySet())
        assertTrue("a closed vault swept the next session's copy", copy.exists())
    }

    /*
     * Round 12, item 1: a copy opened before the app closed; the family folder is deleted while it is closed; the app
     * starts again with nothing in memory. Its sync must still find the folder through the record (merged, never replaced
     * by what this process proved so far), forget its copy, and only then let the record go of it; a removal after
     * leaves nothing either. Fails if an acceptance after a relaunch replaces the record's folders.
     */
    @Test
    fun aFolderDeletedWhileTheAppWasClosedLeavesNoCopy() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val before = family.phone()
        accepted(before)
        before.vault.listChildren(family.rootId)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        before.vault.download(family.fileId, copy)
        // Closed; the folder deleted elsewhere meanwhile; started again over the same records.
        family.areaListed = false
        val after = family.phone(before.folder)
        assertTrue(after.sync.sync(family.summary) is FamilyState.Accepted)
        assertFalse("the deleted folder's copy outlived the relaunch", copy.exists())
        assertEquals(emptyList<String>(), after.records.read(family.member.id, family.groupId)?.areas)
        family.notMember = true
        assertEquals(FamilyState.Wiped, after.sync.sync(family.summary))
        assertFalse(FamilyCopies.folder(cache, family.workspaceId)!!.exists())
    }

    /*
     * Round 12, item 2: two listings of the family folder answered out of order. The newer one (the file at its second
     * version) is opened first; the older one lands after and is opened too. The cache keeps the newer row and key, and a
     * download fetches the newer version; asked for the older version's id, it refuses rather than keep the wrong bytes.
     * Fails if an older answer replaces a newer cached row.
     */
    @Test
    fun anOlderAnswerLandingLastKeepsTheNewerRow() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val older = phone.vault.listChildren(family.rootId).single().node
        server.newVersion(family.fileId, "the second version".toByteArray())
        val newer = phone.vault.listChildren(family.rootId).single().node
        assertTrue(older.olderThan(newer))
        // The older listing's answer lands now.
        phone.vault.open(older)
        assertEquals("an older answer replaced the newer row", newer.currentVersion?.id, phone.vault.item(family.fileId)?.node?.currentVersion?.id)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/${newer.currentVersion!!.id}/Recipes.txt")
        phone.vault.download(family.fileId, copy, expectedVersionId = newer.currentVersion!!.id)
        assertEquals("the second version", copy.readText())
        val stale = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/${older.currentVersion!!.id}/Recipes.txt")
        assertThrows(Refused::class.java) { phone.vault.download(family.fileId, stale, expectedVersionId = older.currentVersion!!.id) }
        assertFalse(stale.exists())
    }

    /*
     * Round 11, item 2: the family folder is deleted elsewhere and route 25 stops listing it. Its opened copy goes then,
     * before the record lets go of it; after a relaunch and a removal, no copy of it is left anywhere. Fails if the tie
     * between a folder and its family is dropped before its plaintext is.
     */
    @Test
    fun aFolderTheFamilyStopsListingLeavesNoCopy() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        phone.vault.download(family.fileId, copy)
        family.areaListed = false
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        assertFalse("the dropped folder's copy outlived it", copy.exists())
        assertEquals(emptyList<String>(), phone.records.read(family.member.id, family.groupId)?.areas)
        val relaunched = family.phone(phone.folder)
        family.notMember = true
        assertEquals(FamilyState.Wiped, relaunched.sync.sync(family.summary))
        assertFalse(copy.exists())
        assertFalse(FamilyCopies.folder(cache, family.workspaceId)!!.exists())
    }

    /*
     * Round 11, item 3: a sync of the last session answers not-member after the account signed in again (its vault
     * closed). Its wipe deletes nothing the new session wrote: not the copy it opened, not the record it saved. Fails if a
     * closed vault's cleanup reaches the shared paths, or if the new session's editors are told that the family ended.
     */
    @Test
    fun aClosedVaultsWipeDeletesNothingTheNewSessionWrote() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val old = family.phone()
        accepted(old)
        old.vault.close()
        // Signed in again: a new vault, its own sync and copy, over the same records folder.
        val now = family.phone(old.folder)
        accepted(now)
        now.vault.listChildren(family.rootId)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        now.vault.download(family.fileId, copy)
        // The old session's late not-member, wiped by its own sync.
        val since = FamilyEnds.count.value
        assertThrows(FamilyRecords.Unsaved::class.java) { old.sync.wipe(family.groupId) }
        assertFalse("the new session's editors were told", FamilyEnds.ended(family.member.id, family.workspaceId, since))
        assertTrue("the old session's wipe deleted the new session's copy", copy.exists())
        assertNotNull("the old session's wipe deleted the new session's record", now.records.read(family.member.id, family.groupId))
        assertNotNull(now.vault.item(family.rootId))
    }

    /*
     * Round 10, item 2: this phone holds a record for another family whose saved folders name this family's workspace
     * (its roster listed it). Wiping that other family leaves this family's rows, keys and opened copies alone; the
     * record this family keeps names only the folder proven its own. Fails if a roster's word lets one family clear another's.
     */
    @Test
    fun wipingAnotherFamilyLeavesThisFamilysFolder() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        assertEquals(listOf(family.workspaceId), phone.records.read(family.member.id, family.groupId)?.areas)
        phone.vault.listChildren(family.rootId)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        phone.vault.download(family.fileId, copy)
        val other = "0a1b2c3d-0000-4000-8000-0000000000a9"
        phone.records.put(family.member.id, other, FamilyRecords.Row("e30", 1uL, listOf(family.workspaceId)))
        phone.sync.wipe(other)
        assertTrue("the other family's wipe deleted this family's copy", copy.exists())
        assertNotNull("the other family's wipe dropped this family's rows", phone.vault.item(family.rootId))
        assertNotNull(phone.vault.nodes.key(family.workspaceId, family.rootId))
        assertEquals(1, phone.vault.listChildren(family.rootId).size)
    }

    /*
     * Round 9, item 1: the server replays older settings (a rollback) after the family was accepted. The sync is refused
     * before the core is asked, and the core must stop opening the family too: listing its folder afterwards is refused,
     * not answered through the chain the earlier sync committed. Fails if a refusal only clears the app's own caches.
     */
    @Test
    fun aSettingsRollbackStopsTheCoreOpeningTheFamily() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val older = server.settingsSnapshot()
        val phone = family.phone()
        var now = 1_000_000L
        phone.vault.memory.clock = { now }
        accepted(phone)
        assertEquals(1, phone.vault.listChildren(family.rootId).size)
        // Another device saves; this phone reads it, then the server serves the copy from before.
        server.editSettings { }
        phone.vault.loadSettings()
        older()
        // The next sync, past the window one settings read serves (Vault.settingsToLook), reads them afresh.
        now += Vault.SETTINGS_REUSE_MS
        val state = phone.sync.sync(family.summary)
        assertTrue("$state", state is FamilyState.Failed && !state.transient)
        assertThrows("the refused family's folder was listed again", Exception::class.java) { phone.vault.listChildren(family.rootId) }
        assertNull(phone.vault.item(family.fileId))
    }

    /*
     * Round 9, item 3: a member check's own read of the member list (after its sync accepted) answers not-member, and so
     * does They match's. Either is a removal: the family is let go of in two phases and shown wiped, not only an error.
     */
    @Test
    fun aNotMemberDuringAMemberCheckWipesTheFamily() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val inner = server.extraRoutes!!
        // The sync reads from the record's version; the check's own read starts at version 1, and that one says not-member.
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "groups/${family.groupId}/rosters" && (query["after"] ?: "0") == "0")
                404 to JSONObject().put("code", "not-member").put("message", "You are not in this group.")
            else inner(method, segments, query, body)
        }
        val start = phone.sync.checkCode(family.summary, family.creator.id)
        assertEquals(FamilyState.Wiped, start.state)
        assertEquals(FamilyWords.NOT_IN_FAMILY, start.problem)
        assertNull(phone.records.read(family.member.id, family.groupId))
        assertNull(phone.vault.item(family.rootId))
        // They match on another phone of the account, still in the family: its own read says not-member too.
        val other = family.phone()
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        server.extraRoutes = inner
        accepted(other)
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "groups/${family.groupId}/rosters" && (query["after"] ?: "0") == "0")
                404 to JSONObject().put("code", "not-member").put("message", "You are not in this group.")
            else inner(method, segments, query, body)
        }
        val refused = assertThrows(FamilyRemovedNow::class.java) {
            other.sync.checkMatch(family.groupId, FamilyMemberRef(family.creator.id, "sam@example.org", "Sam Lindqvist"), 2uL, List(12) { "word" })
        }
        assertTrue((refused.cause as GroupsApiError).isNotMember)
        assertEquals(FamilyState.Wiped, refused.removed.state)
        assertNull(other.records.read(family.member.id, family.groupId))
    }

    /*
     * Round 8, item 1: the account signs out while a family download and a personal one wait on their versions'
     * addresses, holding their content keys. The vault closes, the account's copies are wiped, and then the answers come:
     * neither writes anything. Fails if a download's checks pass after its session ended.
     */
    @Test
    fun aSignOutDuringDownloadsLeavesNoFileAfterTheyResume() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val mine = server.file(server.root, "Mine.txt", "my own".toByteArray())
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val familyCopy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        val personalCopy = File(cache, "opened/$mine/v1/Mine.txt")
        // Each download in a session of its own, signed out while it waits.
        for ((id, destination) in listOf(family.fileId to familyCopy, mine to personalCopy)) {
            val phone = family.phone()
            if (id == family.fileId) { accepted(phone); phone.vault.listChildren(family.rootId) } else phone.vault.listChildren(server.root)
            val (waiting, release) = holdVersionUrl()
            var failure: Throwable? = null
            val download = kotlin.concurrent.thread { failure = runCatching { phone.vault.download(id, destination) }.exceptionOrNull() }
            assertTrue("the download never asked for its address", waiting.await(10, java.util.concurrent.TimeUnit.SECONDS))
            // Sign-out: the vault closes, then the account's copies are wiped (AccountStore.wipe).
            phone.vault.close()
            File(cache, "opened").deleteRecursively()
            release.countDown()
            download.join(10_000)
            assertNotNull("the download finished after the sign-out", failure)
            assertFalse("${destination.name} was written after the sign-out", destination.exists())
            assertFalse(File(destination.path + ".part").exists())
        }
        assertFalse("the family's folder came back", FamilyCopies.folder(cache, family.workspaceId)!!.exists())
    }

    /*
     * Round 8, item 2: a download from before a forget waits on its address while the family is let go of and opened
     * again, and a newer download of the same file is kept. The old one then resumes and fails with the family's words,
     * and the newer copy stays. Fails if a stale download's error path deletes what it didn't write.
     */
    @Test
    fun aStaleDownloadLeavesTheNewerCopyInPlace() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val destination = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt")
        val (waiting, release) = holdVersionUrl()
        var failure: Throwable? = null
        val old = kotlin.concurrent.thread { failure = runCatching { phone.vault.download(family.fileId, destination) }.exceptionOrNull() }
        assertTrue(waiting.await(10, java.util.concurrent.TimeUnit.SECONDS))
        // Let go of (a refusal), then opened again by the next sync, and the file opened again.
        phone.vault.forgetWorkspaces(listOf(family.workspaceId))
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.listChildren(family.rootId)
        phone.vault.download(family.fileId, destination)
        assertEquals("marker-family", destination.readText())
        release.countDown()
        old.join(10_000)
        assertEquals(FamilyWords.OPEN_AGAIN, FamilyWords.error(failure ?: throw AssertionError("the stale download finished")))
        assertTrue("the stale download deleted the newer copy", destination.exists())
        assertEquals("marker-family", destination.readText())
    }

    /*
     * Round 8, item 3: the rosters answer and the family is accepted, then route 3 (the member list's names) says
     * not-member. That is a removal: the family is wiped, not shown accepted with its keys, rows and copies kept.
     */
    @Test
    fun aNotMemberFromTheMemberListWipesTheFamily() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments.joinToString("/") == "groups/${family.groupId}") 404 to JSONObject().put("code", "not-member").put("message", "You are not in this group.")
            else inner(method, segments, query, body)
        }
        assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
        assertNull(phone.records.read(family.member.id, family.groupId))
        assertNull(phone.vault.item(family.fileId))
        assertNull(phone.vault.item(family.rootId))
    }

    /*
     * Round 7, item 1: a file's row is being opened through the ledger, which has handed over its key, when the family's
     * check finds a fork and clears the folder. The open then resumes: it keeps neither the row nor the key, and asking for
     * the file afterwards is refused rather than answered from the cache. Fails if an open puts back what a forget cleared.
     */
    @Test
    fun anOpenThatResumesAfterAForkKeepsNothing() {
        family.chain = listOf(family.r1, family.r2, family.r3)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        family.chain = listOf(family.r1, family.r2, family.r3Fork, family.r4Fork)
        var forked: FamilyState? = null
        phone.vault.afterFamilyOpen = { if (forked == null) forked = phone.sync.sync(family.summary) }
        assertThrows(Exception::class.java) { phone.vault.listChildren(family.rootId) }
        assertTrue("$forked", forked is FamilyState.Fork)
        phone.vault.afterFamilyOpen = null
        assertNull("the opened row came back after the fork", phone.vault.item(family.fileId))
        assertNull(phone.vault.nodes.key(family.workspaceId, family.fileId))
        assertThrows(Exception::class.java) { phone.vault.resolve(family.fileId) }
    }

    /*
     * Round 6, item 2: a family file's download is waiting on its version's address when the server says not-member and
     * the phone wipes the family. The download already holds the content key; it must not make the folder, write the
     * plaintext or keep the file afterwards, and it reports the family's words. Fails if the download writes after the wipe.
     */
    @Test
    fun aRemovalDuringADownloadLeavesNoFileAndHandsOffNothing() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val folder = FamilyCopies.folder(cache, family.workspaceId)!!
        val destination = File(folder, "${family.fileId}/v1/Recipes.txt")
        val waiting = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path.startsWith("drive/versions/") && path.endsWith("/url")) {
                waiting.countDown()
                release.await(10, java.util.concurrent.TimeUnit.SECONDS)
            }
        }
        var failure: Throwable? = null
        val download = kotlin.concurrent.thread { failure = runCatching { phone.vault.download(family.fileId, destination) }.exceptionOrNull() }
        assertTrue("the download never asked for its address", waiting.await(10, java.util.concurrent.TimeUnit.SECONDS))
        family.notMember = true
        assertEquals(FamilyState.Wiped, phone.sync.sync(family.summary))
        release.countDown()
        download.join(10_000)
        assertFalse("the plaintext was written after the wipe", destination.exists())
        assertFalse(File(destination.path + ".part").exists())
        assertFalse("the family's folder came back", folder.exists())
        assertEquals(FamilyWords.NOT_IN_FAMILY, FamilyWords.error(failure ?: throw AssertionError("the download finished after the wipe")))
    }

    /*
     * A family file opened in an earlier session (a copy under the cache, younger than the day the startup sweep waits),
     * then the app relaunched and the server says not-member: the copy goes with the family, whatever this session saw,
     * and a personal copy beside it stays. Fails if the wipe only removes what this session opened.
     */
    @Test
    fun aCopyOpenedInAnEarlierSessionGoesWhenTheFamilyIsRemoved() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val first = family.phone()
        accepted(first)
        val cache = org.robolectric.RuntimeEnvironment.getApplication().cacheDir
        val copy = File(FamilyCopies.folder(cache, family.workspaceId)!!, "${family.fileId}/v1/Recipes.txt").apply { parentFile!!.mkdirs(); writeText("plaintext") }
        val personal = File(cache, "opened/personal-node/v1/mine.txt").apply { parentFile!!.mkdirs(); writeText("mine") }
        val relaunched = family.phone(first.folder)
        family.notMember = true
        assertEquals(FamilyState.Wiped, relaunched.sync.sync(family.summary))
        assertFalse(copy.exists())
        assertFalse(FamilyCopies.folder(cache, family.workspaceId)!!.exists())
        assertTrue(personal.exists())
    }

    /* A record is never written over one at a later roster version (an acceptance that finished late). */
    @Test
    fun aLateRecordNeverReplacesALaterOne() {
        val records = FamilyRecords(File(org.robolectric.RuntimeEnvironment.getApplication().cacheDir, "late-" + System.nanoTime()))
        assertTrue(records.put(family.member.id, family.groupId, FamilyRecords.Row("at-3", 3uL, emptyList())))
        assertFalse(records.put(family.member.id, family.groupId, FamilyRecords.Row("at-2", 2uL, emptyList())))
        assertEquals("at-3", records.read(family.member.id, family.groupId)?.envelope)
    }

    /*
     * 6c: what family folders don't offer (iOS's list: reports, keeping on this phone, copies in or out (a
     * copy within the folder is offered: FamilyCopyVersionsTest), a walk of its keys, and a restore under the account's own
     * top folder), and sharing and links while the family's setting doesn't allow them, is refused before anything is sent,
     * after a sync accepted the family (so the ledger would hand out keys). Fails if any of them reaches the server.
     */
    @Test
    fun whatFamilyFoldersDontOfferIsRefusedBeforeAnythingIsSent() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        val vault = phone.vault
        val file = vault.listChildren(family.rootId).single()
        val root = vault.resolve(family.rootId)
        val sent = server.requests.size
        val writes: List<() -> Unit> = listOf(
            { vault.copy(file.id, server.root) }, { vault.copyAcross(file.id, server.root) },
            { vault.report(file, "spam", "", null) }, { vault.rotate(root) },
            { vault.restore(TrashItem(file, true)) },
        )
        for (write in writes) assertThrows(FamilyUnavailable::class.java) { write() }
        // Sharing and links while the family's setting is off (the default): refused in the family's words, nothing looked up or minted.
        val sharing: List<() -> Unit> = listOf(
            { vault.createLink(file, null, null) },
            { vault.share(file, ContactPin.of(family.creator.id, "sam@example.org", "Sam", com.hushos.core.PinKeys(1uL, "a", "b", null, null, ""), "", null), "viewer") },
        )
        for (write in sharing) assertEquals(SHARING_OFF, assertThrows(FamilyFailure::class.java) { write() }.message)
        assertEquals("nothing was sent", emptyList<String>(), server.requests.drop(sent).filter { !it.startsWith("GET") })
    }

    /*
     * Removed on another device: route 2 stops listing the family and route 5 answers not-member. The phone drops it
     * without a relaunch, and doesn't ask again. Fails if a family route 2 no longer lists is never asked about.
     */
    @Test
    fun aFamilyNoLongerListedAndNotMemberIsWiped() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        phone.vault.listChildren(family.rootId)
        family.listed = false
        family.notMember = true
        val (listed, removed) = phone.sync.listReconciling()
        assertTrue(listed.isEmpty())
        assertEquals(listOf(family.groupId), removed.map { it.groupId })
        assertNull(phone.records.read(family.member.id, family.groupId))
        assertFalse(phone.vault.areaLedger.isArea(family.workspaceId))
        assertNull(phone.vault.item(family.fileId))
        family.asked.clear()
        assertTrue(phone.sync.listReconciling().second.isEmpty())
        assertFalse(family.asked.any { it.contains("/rosters") })
    }

    /* Route 2 fails, or route 5 answers a 503: nothing is taken away. Only not-member is a removal. */
    @Test
    fun aListOrAnAnswerThatFailsWipesNothing() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        family.groupsFail = true
        family.notMember = true
        assertThrows(GroupsApiError::class.java) { phone.sync.listReconciling() }
        assertNotNull(phone.records.read(family.member.id, family.groupId))
        assertTrue(phone.vault.areaLedger.isArea(family.workspaceId))
        family.groupsFail = false
        family.notMember = false
        family.listed = false
        family.rostersFail = true
        assertTrue(phone.sync.listReconciling().second.isEmpty())
        assertNotNull(phone.records.read(family.member.id, family.groupId))
        assertTrue(phone.vault.areaLedger.isArea(family.workspaceId))
    }

    /* Route 2 stops listing the family but route 5 still serves it: a race, never a removal. */
    @Test
    fun aFamilyUnlistedButStillServedIsKept() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accepted(phone)
        family.listed = false
        assertTrue(phone.sync.listReconciling().second.isEmpty())
        assertNotNull(phone.records.read(family.member.id, family.groupId))
        assertEquals(listOf("Recipes.txt"), phone.vault.listChildren(family.rootId).map { it.name })
    }

    /*
     * The family check records and the marker another client wrote (a check with its words, a `before` record, fields this
     * version doesn't know, odd text) come back exactly as they were from a save of the group pin, and no record is added
     * for a family that has one: Android edits the JSON in place. Fails if a save rebuilds the records or the marker.
     */
    @Test
    fun familyChecksAndTheMarkerAreKeptAsTheyWereThroughASave() {
        val other = "0a1b2c3d-0000-4000-8000-000000000001"
        val third = "0a1b2c3d-0000-4000-8000-000000000003"
        val checks = JSONObject()
            .put(third, JSONObject().put("rosterVersion", 1).put("with", family.creator.id).put("code", org.json.JSONArray(listOf("ocean", "cliff", "état/über 😀")))
                .put("checkedAt", "2026-10-26T10:00:00.000Z").put("zz-later", JSONObject().put("nested", org.json.JSONArray(listOf(1, true, JSONObject.NULL)))))
            .put(other, JSONObject().put("rosterVersion", 9007199254740991L).put("how", "before").put("checkedAt", "2026-10-25T00:00:00.000Z"))
        server.editSettings {
            it.json.put("familyChecks", checks).put("familyChecksSince", "2026-10-25T00:00:00.000Z").put("aLaterClientsField", JSONObject().put("x", 1.5))
            it.setGroupPin(family.groupId, family.pin(listOf(family.r1)))
        }
        val before = server.settings().json
        val phone = family.phone()
        accepted(phone)
        val after = server.settings().json
        assertEquals(2uL, server.settings().groupPin(family.groupId)?.rosterVersion)
        // A first-use family (the marker set, no record of its own) gets no record from a sync's save either.
        assertEquals(before.getJSONObject("familyChecks").toString(), after.getJSONObject("familyChecks").toString())
        assertEquals(before.getString("familyChecksSince"), after.getString("familyChecksSince"))
        assertEquals(before.getJSONObject("aLaterClientsField").toString(), after.getJSONObject("aLaterClientsField").toString())
    }

    /* The same rule from a family that never had a marker: the first save adds it and a `before` record at that pin's roster. */
    @Test
    fun theFirstSaveAddsTheMarkerAndBeforeRecordsForPinsAlreadyThere() {
        val older = "0a1b2c3d-0000-4000-8000-000000000002"
        val olderPin = JSONObject().put("rosterVersion", 4).put("anything", "kept")
        server.editSettings {
            it.json.put("groups", JSONObject().put(older, olderPin))
            it.setGroupPin(family.groupId, family.pin(listOf(family.r1)))
        }
        val phone = family.phone()
        accepted(phone)
        val after = server.settings().json
        assertTrue(after.has("familyChecksSince"))
        val record = after.getJSONObject("familyChecks").getJSONObject(older)
        assertEquals(4, record.getInt("rosterVersion"))
        assertEquals("before", record.getString("how"))
        assertTrue(after.getJSONObject("familyChecks").getJSONObject(family.groupId).getString("how") == "before")
        assertEquals(olderPin.toString(), after.getJSONObject("groups").getJSONObject(older).toString())
    }
}
