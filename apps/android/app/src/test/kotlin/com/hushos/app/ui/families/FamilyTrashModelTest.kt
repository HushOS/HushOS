package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.forgetFamilyCopies
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.TrashPlace
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.Timeout
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/*
 * The family's Trash as the screen has it, through the real model, vault and FakeDrive: read when asked, gone with the
 * family, and nothing that began before a removal or in another session shown or sent after it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyTrashModelTest {
    @get:Rule val limit: Timeout = Timeout.builder().withTimeout(90, TimeUnit.SECONDS).withLookingForStuckThread(true).build()

    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val place get() = TrashPlace.Family(family.groupId)

    private class Host(var vault: Vault?) : FamilyHost {
        override val currentVault: Vault? get() = vault
        override val cacheDir: File = RuntimeEnvironment.getApplication().cacheDir
        override val state = MutableStateFlow(DriveState())
        override val familyScope = UnconfinedScopes.create()
        override fun item(id: String): Opened? = vault?.item(id)
        override fun updateState(change: (DriveState) -> DriveState) = state.update(change)
        var lost = 0
        override fun lostSession() { lost++ }
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-trash-model-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        server.trash(family.fileId)
    }

    @After
    fun close() {
        server.close()
        UnconfinedScopes.cancelAll()
    }

    private fun vault() = RuntimeEnvironment.getApplication().let { Vault(it, DriveApi(Shared.session(it)!!)) }
    private fun names(host: Host) = host.state.value.trashes[place]?.list?.rows?.map { it.item.name }
    private fun accepted(host: Host): FamiliesModel = FamiliesModel(host).also { model ->
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
    }

    @Test
    fun theFamilysTrashIsReadAndGoesWithTheFamily() {
        val host = Host(vault())
        val model = accepted(host)
        assertEquals(family.groupId, model.trashFamily?.id)
        runBlocking { model.refreshTrash(family.groupId) }
        assertEquals(listOf("Recipes.txt"), names(host))
        assertEquals(family.rootId to "Photos", model.trashTop(family.workspaceId))
        family.listed = false
        family.notMember = true
        runBlocking { model.refreshFamilies(force = true) }
        assertNull("the family's Trash outlived it", host.state.value.trashes[place])
        assertNull(model.trashFamily)
        // Asked again with the family gone: nothing of it comes back.
        runBlocking { model.refreshTrash(family.groupId) }
        assertEquals(emptyList<String>(), names(host).orEmpty())
    }

    /* A folder that didn't open here is said, never an empty Trash. Fails if only the openable folders are looked at. */
    @Test
    fun aFolderThatDidntOpenIsSaid() {
        val host = Host(vault())
        val model = accepted(host)
        val view = model.shown.getValue(family.groupId)
        model.shown[family.groupId] = view.copy(areas = view.areas + view.areas[0].copy(workspaceId = java.util.UUID.randomUUID().toString(), opened = false))
        runBlocking { model.refreshTrash(family.groupId) }
        val shown = host.state.value.trashes.getValue(place)
        assertTrue(shown.loaded && shown.list.unopened)
        assertEquals(listOf("Recipes.txt"), names(host))
    }

    /* The read is out when the server says this account was removed. Fails if its late answer puts the family's names back. */
    @Test
    fun aReadOutDuringARemovalShowsNothing() {
        val host = Host(vault())
        val model = accepted(host)
        val mark = model.trashMark(family.groupId, model.begin()!!)
        val session = model.begin()!!
        assertTrue(model.trashStands(mark, session))
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        server.beforeAnswer = { method, path -> if (method == "GET" && path.endsWith("/trash")) { asked.countDown(); answer.await(30, TimeUnit.SECONDS) } }
        val reading = thread { runBlocking { model.refreshTrash(family.groupId) } }
        assertTrue(asked.await(30, TimeUnit.SECONDS))
        family.listed = false
        family.notMember = true
        runBlocking { model.refreshFamilies(force = true) }
        answer.countDown()
        reading.join(30_000)
        assertNull("a read begun before the removal showed something of the family", host.state.value.trashes[place])
        // And a run that began before it sends nothing more (DriveViewModel.sendTrash asks this before every request).
        assertFalse(model.trashStands(mark, session))
    }

    /*
     * The family let go of and accepted again while Empty Trash runs: the run was for the family as it stood, so it sends
     * nothing more. Fails if being accepted now is enough.
     */
    @Test
    fun aFamilyLetGoOfAndAcceptedAgainEndsARun() {
        val host = Host(vault())
        val model = accepted(host)
        val session = model.begin()!!
        val mark = model.trashMark(family.groupId, session)
        assertTrue(model.trashStands(mark, session))
        host.vault!!.forgetFamilyCopies(listOf(family.workspaceId))
        assertFalse(model.trashStands(mark, session))
        assertTrue(model.trashStands(model.trashMark(family.groupId, session), session))
    }

    /*
     * A family check gets no answer while Empty Trash runs: the rows stay on screen, and nothing more is written through it.
     * Fails if what keeps the rows shown is taken for leave to delete them; nor may a run reach another Trash's item.
     */
    @Test
    fun aFamilyThatGivesNoAnswerKeepsItsRowsButTakesNoWrite() {
        val host = Host(vault())
        val model = accepted(host)
        runBlocking { model.refreshTrash(family.groupId) }
        val item = host.state.value.trashes.getValue(place).list.rows.single().item
        val session = model.begin()!!
        val mark = model.trashMark(family.groupId, session)
        assertTrue(model.trashMayWrite(mark, session, item.node.workspaceId))
        assertFalse("My files' run reached a family's file", model.trashMayWrite(model.trashMark(null, session), session, item.node.workspaceId))
        val other = java.util.UUID.randomUUID().toString()
        model.shown[other] = model.shown.getValue(family.groupId)
        model.states[other] = model.states.getValue(family.groupId)
        val others = model.trashMark(other, session)
        assertTrue(model.trashStands(others, session))
        assertFalse("another family's run reached this one's file", model.trashMayWrite(others, session, item.node.workspaceId))
        // As `show` leaves a family whose check got no answer: the state alone moves; the ledger and the folders stay.
        model.states[family.groupId] = FamilyState.Failed(FamilyWords.NO_ANSWER, transient = true)
        assertTrue("its rows left the screen", model.trashStands(mark, session))
        assertEquals(listOf("Recipes.txt"), names(host))
        assertFalse(model.trashMayWrite(mark, session, item.node.workspaceId))
    }

    /*
     * My files' Trash is being read, or emptied by the server, when someone else signs in, and the old session's request is
     * answered 401. Fails if that signs the new session out, says anything, or asks for another batch; the same answer to
     * the session in use does end it.
     */
    @Test
    fun anEndedSessions401FromMyFilesTrashNeverSignsTheNewOneOut() {
        server.trash(server.file(server.root, "Receipt.txt", "paid".toByteArray()))
        val own = "drive/workspaces/${server.workspace}/trash"
        val calls = listOf<Pair<String, suspend (FamiliesModel, FamilySession, (Throwable) -> Unit) -> Unit>>(
            own to { model, session, failed -> model.refreshOwnTrash(session, failed) },
            "$own/empty" to { model, session, failed -> assertTrue(model.drainOwnTrash(session, com.hushos.app.data.drive.TrashShown.EVERYTHING, failed).left) },
        )
        val inner = server.extraRoutes!!
        for ((route, call) in calls) {
            val host = Host(vault())
            val model = accepted(host)
            host.vault!!.workspaceId
            val session = model.begin()!!
            val asked = CountDownLatch(1)
            val answer = CountDownLatch(1)
            val sends = java.util.concurrent.atomic.AtomicInteger()
            server.extraRoutes = { method, segments, query, body ->
                if (segments.joinToString("/") == route) {
                    sends.incrementAndGet(); asked.countDown(); answer.await(30, TimeUnit.SECONDS)
                    401 to org.json.JSONObject().put("message", "Sign in")
                } else inner(method, segments, query, body)
            }
            val said = java.util.Collections.synchronizedList(ArrayList<Throwable>())
            val running = thread { runBlocking { call(model, session) { said.add(it) } } }
            assertTrue(asked.await(30, TimeUnit.SECONDS))
            host.vault = vault()
            model.reset()
            answer.countDown()
            running.join(30_000)
            assertEquals("$route: the old session's 401 signed the new one out", 0, host.lost)
            assertEquals(emptyList<Throwable>(), said)
            assertNull(host.state.value.trashes[TrashPlace.Mine])
            assertEquals(1, sends.get())
            // The session in use, answered the same: it is over.
            runBlocking { call(model, model.begin()!!) { said.add(it) } }
            assertEquals(1, host.lost)
            server.extraRoutes = inner
        }
    }

    /*
     * My files' Trash is on its way when the server refuses the drive: read before that, it isn't drawn after it, not even as
     * rows that didn't open. Fails if the screens hold the Trash of a drive that has been let go of.
     */
    @Test
    fun aTrashReadBeforeTheDriveWasRefusedIsNotShown() {
        server.trash(server.file(server.root, "Receipt.txt", "paid".toByteArray()))
        val host = Host(vault())
        val model = accepted(host)
        host.vault!!.workspaceId
        val session = model.begin()!!
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("${server.workspace}/trash")) { asked.countDown(); answer.await(30, TimeUnit.SECONDS) } }
        val said = java.util.Collections.synchronizedList(ArrayList<Throwable>())
        val reading = thread { runBlocking { model.refreshOwnTrash(session) { said.add(it) } } }
        assertTrue(asked.await(30, TimeUnit.SECONDS))
        val inner = server.extraRoutes!!
        server.extraRoutes = { method, segments, query, body ->
            if (segments.lastOrNull() == "workspace") 404 to org.json.JSONObject().put("message", "No").put("code", "not-found") else inner(method, segments, query, body)
        }
        assertTrue(runCatching { host.vault!!.refreshWorkspace() }.isFailure)
        answer.countDown()
        reading.join(30_000)
        assertNull(host.state.value.trashes[TrashPlace.Mine])
        assertEquals("the read itself went through", emptyList<Throwable>(), said)
    }

    /*
     * A sign-in while the server empties My files' Trash in batches: the batch that went is the last. Fails if the old run's
     * loop asks again, with the session it began in over.
     */
    @Test
    fun emptyingMyFilesTrashStopsWithItsSession() {
        val host = Host(vault())
        val model = accepted(host)
        host.vault!!.workspaceId
        val session = model.begin()!!
        val inner = server.extraRoutes!!
        var sends = 0
        server.extraRoutes = { method, segments, query, body ->
            if (segments.joinToString("/") == "drive/workspaces/${server.workspace}/trash/empty") {
                if (++sends == 2) { host.vault = null; model.reset() }
                200 to org.json.JSONObject().put("purged", 100).put("remaining", 900)
            } else inner(method, segments, query, body)
        }
        assertTrue(runBlocking { model.drainOwnTrash(session, com.hushos.app.data.drive.TrashShown.EVERYTHING) { throw it } }.left)
        assertEquals(2, sends)
    }

    /* Signed in again meanwhile: what the last session read or began is nothing to the new one. */
    @Test
    fun anotherSessionShowsAndSendsNothingOfTheLastOnes() {
        val host = Host(vault())
        val model = accepted(host)
        val session = model.begin()!!
        val family = model.trashMark(family.groupId, session)
        val mine = model.trashMark(null, session)
        assertTrue(model.trashStands(family, session) && model.trashStands(mine, session))
        host.vault = vault()
        assertFalse(model.trashStands(family, session))
        assertFalse(model.trashStands(mine, session))
        assertNull(runBlocking { model.inVault(session) { throw AssertionError("a request of the last session ran") } })
        runBlocking { model.refreshTrash(this@FamilyTrashModelTest.family.groupId, session) }
        assertNull(host.state.value.trashes[place])
        assertNotNull(model.begin())
    }
}
