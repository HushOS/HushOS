package com.hushos.app.ui.families

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.TagRegistry
import com.hushos.app.data.drive.saveTags
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.forgetFamilyCopies
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.FamilyTags
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/*
 * Family folders' tag lists on screen (Codex round 1, items 3, 7 and 9), through the real model, vault and FakeDrive: the
 * lists are read when a family's folders open, go with the family when it is let go of, an answer begun before that is
 * never shown, and a tag write's catch-up waits for a family check already out instead of skipping it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyTagsModelTest {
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
        FamilyFixture.signIn(server, "family-tags-model-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val tag = JSONObject().put("id", "sam-0").put("name", "Holiday").put("colour", "#70adfb")
        family.documents["tags"] = 1 to family.sealedTags(1, JSONObject().put("version", 2).put("tags", JSONArray().put(tag))
            .put("items", JSONObject().put("sam-0", JSONArray().put(family.fileId))).toString())
    }

    @After
    fun close() = server.close()

    private fun vault() = RuntimeEnvironment.getApplication().let { Vault(it, DriveApi(Shared.session(it)!!)) }

    private val ws get() = family.workspaceId.lowercase()

    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 10_000
        while (!check()) {
            if (System.currentTimeMillis() > until) throw AssertionError(what)
            Thread.sleep(20)
        }
    }

    private fun names(host: Host) = (host.state.value.familyTags[ws] as? FamilyTags.Ready)?.registry?.tags?.map { it.name }

    /* The family accepted, and its folder's tag list read without anyone asking (item 7). */
    private fun accepted(host: Host): FamiliesModel {
        val model = FamiliesModel(host)
        runBlocking { model.refreshFamilies() }
        assertTrue(model.states[family.groupId] is FamilyState.Accepted)
        eventually("the family folder's tag list was never read") { names(host) == listOf("Holiday") }
        return model
    }

    /*
     * Item 7: nobody calls refreshTags; the family's check opening its folder is what reads the folder's tag list. Fails
     * if the lists are read only from a snapshot taken before the family's folders were known.
     */
    @Test
    fun aFamilyFolderOpeningReadsItsTagList() {
        accepted(Host(vault()))
    }

    /*
     * Who the family folder's items are open to is read when the folder opens and again when asked (a share made or ended),
     * for its rows, and goes with the family. Fails if the rows have nothing to say, keep an ended share, or the family's
     * grants outlive a removal.
     */
    @Test
    fun aFamilyFoldersGrantsAreReadForItsRowsAndGoWithTheFamily() {
        fun grants(vararg people: String) = JSONObject().put("shares", JSONArray(people.map { name ->
            JSONObject().put("nodeId", family.fileId).put("grantee", JSONObject().put("id", name).put("name", "$name Ruiz")) }))
            .put("links", JSONArray().put(JSONObject().put("nodeId", family.rootId).put("expiresAt", JSONObject.NULL)))
        family.grants = { grants("Ana") }
        val host = Host(vault())
        val model = accepted(host)
        fun people() = host.state.value.familyGrants[ws]?.get(family.fileId)?.people?.map { it.first }
        eventually("the family folder's grants were never read") { people() == listOf("Ana") }
        assertEquals(1, host.state.value.familyGrants[ws]?.get(family.rootId)?.links)
        family.grants = { grants() }
        runBlocking { model.refreshGrants() }
        assertNull("an ended share is still said", people())
        family.listed = false
        family.notMember = true
        runBlocking { model.refreshFamilies(force = true) }
        assertNull("the family's grants outlived it", host.state.value.familyGrants[ws])
    }

    /*
     * Item 3: the account is removed from the family. Its folder's tag list goes with it, so a tag chosen on Home no
     * longer has a list to show files from. Fails if the clear leaves the family's lists in the drive state.
     */
    @Test
    fun aRemovalTakesTheFamilysTagListsWithIt() {
        val host = Host(vault())
        val model = accepted(host)
        family.listed = false
        family.notMember = true
        runBlocking { model.refreshFamilies(force = true) }
        assertEquals(FamilyState.Wiped, model.states[family.groupId])
        assertNull("the family's tag list outlived it", host.state.value.familyTags[ws])
        assertTrue(model.tagPlaces().isEmpty())
    }

    /*
     * Item 3: a read or save that began before the family folder was let go of (its invalidation count moved, as a
     * removal or a fork moves it) lands afterwards: its answer is dropped, and so is one from another vault (another
     * session). Fails if a late answer reaches the screen.
     */
    @Test
    fun anAnswerBegunBeforeTheFolderWasLetGoOfIsNotShown() {
        val host = Host(vault())
        val model = accepted(host)
        val vault = host.vault!!
        val epoch = vault.familyEpoch(ws)
        val late = FamilyTags.Ready(TagRegistry.empty().also { it.add("Late") })
        vault.forgetFamilyCopies(listOf(ws))
        assertFalse(model.publishTags(vault, ws, epoch, late))
        assertFalse(model.publishTags(vault(), ws, vault.familyEpoch(ws), late))
        assertEquals(listOf("Holiday"), names(host))
        // One begun after it is shown.
        assertTrue(model.publishTags(vault, ws, vault.familyEpoch(ws), late))
        assertEquals(listOf("Late"), names(host))
    }

    /*
     * Item 9: a tag write met a key change while a check of the family is already out (begun, perhaps, before the change).
     * The catch-up waits for that check to end and then checks the family again, instead of returning at once and letting
     * the write's second try run on what the phone knew before. Fails if catchUp returns while a check is in flight.
     */
    @Test
    fun aCatchUpWaitsForACheckAlreadyOutThenChecksAgain() {
        val host = Host(vault())
        val model = accepted(host)
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val armed = AtomicBoolean(true)
        // The request a family check starts with: held the first time, and counted, so a second check shows.
        var opening: String? = null
        val checks = AtomicInteger()
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path.startsWith("groups/${family.groupId}")) {
                if (armed.compareAndSet(true, false)) opening = path
                if (path == opening) checks.incrementAndGet()
                if (path == opening && checks.get() == 1) {
                    started.countDown()
                    release.await(20, TimeUnit.SECONDS)
                }
            }
        }
        val summary = model.list!!.first { it.id == family.groupId }
        val first = thread { runBlocking { model.refreshFamily(summary) } }
        assertTrue("the family's check never went out", started.await(10, TimeUnit.SECONDS))
        val caughtUp = CountDownLatch(1)
        thread { runBlocking { model.catchUp(family.workspaceId) }; caughtUp.countDown() }
        assertFalse("catchUp returned while a check was still out", caughtUp.await(500, TimeUnit.MILLISECONDS))
        release.countDown()
        assertTrue(caughtUp.await(20, TimeUnit.SECONDS))
        first.join(10_000)
        assertTrue("the family wasn't checked again after the one in flight", checks.get() >= 2)
    }

    /* The tag document writes the server took, by any session. */
    private fun countPuts(): AtomicInteger {
        val puts = AtomicInteger()
        server.beforeAnswer = { method, path -> if (method == "PUT" && path.contains("/documents/")) puts.incrementAndGet() }
        return puts
    }

    /*
     * Codex round 2: a family tag write met a key change, and a sign-in replaced the vault while the family was being
     * checked again. The retry is dropped before anything is sent: the edit never goes out under the new session (nor
     * on the old vault, no longer the one in use). Fails if the retry runs on whichever vault is current by then.
     */
    @Test
    fun aRetryAfterASignInReplacedTheVaultSendsNothing() {
        val host = Host(vault())
        val model = accepted(host)
        val began = host.vault!!
        val puts = countPuts()
        val tried = mutableListOf<Vault>()
        val saved = runBlocking {
            model.saveTags(began, ws) { on ->
                tried += on
                if (tried.size == 1) {
                    // The first try met a key change; meanwhile someone signs in, and the app holds a new vault.
                    host.vault = vault()
                    FamiliesModel.TagSave.Moved
                } else FamiliesModel.TagSave.Saved(on.saveTags(ws) { it.add("Late") })
            }
        }
        assertNull(saved)
        assertEquals(listOf(began), tried)
        assertEquals("a tag list went out after the session changed", 0, puts.get())
        assertEquals(listOf("Holiday"), names(host))
    }

    /*
     * The same write with nothing replaced: the retry runs on the vault it began on, lands, and is shown. Fails if a
     * key change ends the write instead of being waited out.
     */
    @Test
    fun aRetryOnTheSameVaultLandsAndIsShown() {
        val host = Host(vault())
        val model = accepted(host)
        val began = host.vault!!
        val puts = countPuts()
        val tried = mutableListOf<Vault>()
        val saved = runBlocking {
            model.saveTags(began, ws) { on ->
                tried += on
                if (tried.size == 1) FamiliesModel.TagSave.Moved
                else FamiliesModel.TagSave.Saved(on.saveTags(ws) { it.add("After") })
            }
        }
        assertEquals(listOf(began, began), tried)
        assertEquals(1, puts.get())
        assertEquals(listOf("After", "Holiday").sorted(), saved?.tags?.map { it.name }?.sorted())
        assertEquals(listOf("After", "Holiday").sorted(), names(host)?.sorted())
    }
}
