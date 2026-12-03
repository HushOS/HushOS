package com.hushos.app.data.drive

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.freshMirror
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.ui.drive.TypeFilter
import com.hushos.app.ui.families.searchableRows
import com.hushos.app.ui.drive.folderOfScreen
import com.hushos.app.ui.drive.folderScreen
import com.hushos.app.ui.drive.placeLine
import com.hushos.app.ui.drive.searchHits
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

/*
 * Family folders in search and Home's Recent (AreaIndex.kt), through the real Vault, the family's sync and the core's
 * area ledger against FakeDrive: Sam's files in the family folder "Photos" are found by name, ordered in Recent with
 * this account's own by when they changed, open under the family's keys, and leave with the family.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AreaIndexTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val app get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "area-index-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /* A phone with its own catalogue built and the family accepted and indexed, as the app has them after its first pass. */
    private fun indexed(): Vault {
        // Before the vault opens the mirror: it keeps the helper it was made with.
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.buildCatalogue()
        phone.vault.indexAreas(mapOf(family.workspaceId to family.groupId))
        return phone.vault
    }

    private fun search(vault: Vault, query: String) = searchHits(vault.catalogueAll() + vault.areaAll(), query, TypeFilter.ALL) { emptyList() }

    /*
     * Fails if search looks through this drive alone: Sam's "Recipes.txt" lives only in the family folder. A file Sam adds
     * afterwards is found once the next sync pulls the family folder's feed, as the drive's own are.
     */
    @Test
    fun aFamilyFileIsFoundByItsName() {
        server.file(server.root, "Notes.txt", "personal".toByteArray())
        val vault = indexed()
        val hit = search(vault, "recipes").single()
        assertEquals(family.fileId, hit.id)
        assertEquals(family.workspaceId, hit.node.workspaceId)
        // Where it is: the family, the family folder, as the row says it.
        assertEquals("Lindqvist family › Photos", placeLine(hit.node.parentId, vault.rootId, vault.areaGroup(hit)?.let { listOf("Lindqvist family") + vault.areaPath(hit)!! }) { null })

        val lease = server.file(family.rootId, "Lease.pdf", "lease".toByteArray())
        assertEquals(emptyList<String>(), search(vault, "lease").map { it.id })
        assertTrue(vault.indexAreas(mapOf(family.workspaceId to family.groupId)))
        assertEquals(listOf(lease), search(vault, "lease").map { it.id })
    }

    /*
     * Recent across this drive and the family folder, newest first by the same rules: Sam's upload, after this account's
     * own, comes first. Fails if Recent lists this drive alone, or puts one drive's rows after the other's. The Files app's
     * Recent stays this drive's.
     */
    @Test
    fun recentListsAFamilyFileChangedAfterAPersonalOneFirst() {
        val notes = server.file(server.root, "Notes.txt", "personal".toByteArray())
        server.changedAt(notes, "2026-11-01T10:00:00Z")
        val vault = indexed()
        val budget = server.file(family.rootId, "Budget.txt", "family".toByteArray())
        server.changedAt(budget, "2026-11-01T11:00:00Z")
        vault.sync()
        vault.indexAreas(mapOf(family.workspaceId to family.groupId))

        val rows = vault.recents(families = true).rows.map { it.id }
        assertEquals(listOf(budget, notes), rows.take(2))
        assertTrue("the family's older file is listed too", family.fileId in rows)
        assertEquals(listOf(notes), vault.recents().rows.map { it.id }.filter { it == notes || it == budget || it == family.fileId })
    }

    /*
     * A hit opens in its family folder: a file's bytes come down under the family's keys, and a folder opens as the family
     * folder's own row (Home's page names its workspace). Fails if a family hit is opened as this drive's: the file would
     * not decrypt and the folder would not be found by id in this drive. Once the family lets the folder go, nothing of it
     * is found or listed.
     */
    @Test
    fun aHitOpensInItsFamilyFolderAndLeavesWithIt() {
        val trips = server.folder(family.rootId, "Trips")
        val vault = indexed()

        val file = search(vault, "recipes").single()
        val out = File(app.cacheDir, "area-${System.nanoTime()}/${file.name}")
        vault.download(file.id, out, workspaceId = file.node.workspaceId)
        assertEquals("marker-family", out.readText())

        val folder = search(vault, "trips").single()
        val (id, workspace) = folderOfScreen(folderScreen(folder, family = true)) ?: throw AssertionError("no folder page")
        assertEquals(trips, id)
        assertEquals(family.workspaceId, workspace)
        val opened = vault.item(workspace!!, id)
        assertEquals(family.workspaceId, opened?.node?.workspaceId)
        assertTrue(vault.isFamilyWorkspace(opened!!.node.workspaceId))
        assertEquals(trips to null, folderOfScreen(folderScreen(folder, family = false)))

        vault.forgetWorkspaces(listOf(family.workspaceId))
        assertEquals(emptyList<String>(), search(vault, "recipes").map { it.id })
        assertTrue(vault.recents(families = true).rows.none { it.node.workspaceId == family.workspaceId })
    }
    /*
     * A file whose folder the feed didn't bring with it doesn't open on the first pull; the pull that brings the folder
     * opens the file too, though the cursor passed it. Fails if a row that didn't open is dropped for good.
     */
    @Test
    fun aRowWhoseFolderCameLaterIsFoundOnceTheFolderIs() {
        val trips = server.folder(family.rootId, "Trips")
        val itinerary = server.file(trips, "Itinerary.txt", "rome".toByteArray())
        server.missedByFeed.add(trips)
        val vault = indexed()
        assertEquals(emptyList<String>(), search(vault, "itinerary").map { it.id })
        server.missedByFeed.remove(trips)
        server.touch(trips)
        vault.indexAreas(mapOf(family.workspaceId to family.groupId))
        assertEquals(listOf(itinerary), search(vault, "itinerary").map { it.id })
    }

    /*
     * A family folder listed earlier and then indexed: Sam trashes "Recipes.txt", the index hears it, and the listing kept
     * from before never brings it back into search. Fails if cached listings are searched beside the index. Without an
     * index the listing is still searched, as before.
     */
    @Test
    fun aListingKeptFromBeforeNeverBringsBackWhatTheIndexSaysIsTrashed() {
        val vault = indexed()
        val listing = vault.listChildren(family.rootId, family.workspaceId)
        assertTrue(listing.any { it.id == family.fileId })
        server.trash(family.fileId)
        vault.indexAreas(mapOf(family.workspaceId to family.groupId))
        val family = { item: com.hushos.app.data.vault.Opened -> vault.isFamilyWorkspace(item.node.workspaceId) }
        val base = vault.catalogueAll() + vault.areaAll()
        val folders = mapOf(this.family.rootId to listing)
        assertTrue(searchableRows(base, folders, vault.indexedAreas(), family).none { it.id == this.family.fileId })
        assertTrue(searchableRows(base, folders, emptySet(), family).any { it.id == this.family.fileId })
    }

    /*
     * The server no longer remembers the index's cursor (`resync`) and the file was deleted meanwhile with its tombstone
     * dropped: the whole feed no longer names it, so the row this phone held goes, marked gone. Fails if a refill leaves
     * the deleted file's row live on the phone.
     */
    @Test
    fun aRefillMarksWhatTheWholeFeedNoLongerNamesGone() {
        val vault = indexed()
        assertEquals(family.fileId, vault.item(family.workspaceId, family.fileId)?.id)
        server.drop(family.fileId)
        server.touch(family.rootId)
        server.tombstonesDroppedThrough = Int.MAX_VALUE
        assertTrue(vault.indexAreas(mapOf(family.workspaceId to family.groupId)))
        assertNull(vault.item(family.workspaceId, family.fileId))
        assertTrue(vault.removed(family.workspaceId, family.fileId))
        assertEquals(emptyList<String>(), search(vault, "recipes").map { it.id })
    }

    /*
     * Sam changes the folder's keys and adds a file; this phone's index reads the feed before its family check has caught up,
     * so the file doesn't open. Once the check has, the next pull opens it though the feed brings nothing, and says something
     * changed, which is what has Recent read again. Fails if only the feed's own rows count as a change.
     */
    @Test
    fun aRowThatOpensOnAnEmptyFeedIsAChange() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.buildCatalogue()
        val areas = mapOf(family.workspaceId to family.groupId)
        phone.vault.indexAreas(areas)
        family.replaceKeys()
        val lease = server.file(family.rootId, "Lease.pdf", "lease".toByteArray())
        phone.vault.indexAreas(areas)
        assertEquals(emptyList<String>(), search(phone.vault, "lease").map { it.id })
        assertFalse("nothing new opened", phone.vault.indexAreas(areas))
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        assertTrue("a row opened and nobody was told", phone.vault.indexAreas(areas))
        assertEquals(listOf(lease), search(phone.vault, "lease").map { it.id })
        assertFalse("told again for nothing", phone.vault.indexAreas(areas))
    }

    /*
     * Sam renames "Recipes.txt" with a newer HushOS, in a format this one can't open: search and Recent leave the file out
     * rather than show it as it was, and a later copy this phone can open brings it back under its name now. Fails if the row
     * opened before stands in for the one that replaced it.
     */
    @Test
    fun aFileWhoseNewerCopyDoesNotOpenIsNotShownAsItWas() {
        val vault = indexed()
        val areas = mapOf(family.workspaceId to family.groupId)
        assertEquals(1, search(vault, "recipes").size)
        server.renameAs(family.fileId, "Cookbook.txt")
        server.node(family.fileId).envelopeSuite = ENVELOPE_SUITE + 1
        assertTrue(vault.indexAreas(areas))
        assertEquals(emptyList<String>(), search(vault, "recipes").map { it.name })
        assertTrue(vault.recents(families = true).rows.none { it.id == family.fileId })
        server.node(family.fileId).envelopeSuite = ENVELOPE_SUITE
        server.touch(family.fileId)
        assertTrue(vault.indexAreas(areas))
        assertEquals(listOf("Cookbook.txt"), search(vault, "cookbook").map { it.name })
    }
}
