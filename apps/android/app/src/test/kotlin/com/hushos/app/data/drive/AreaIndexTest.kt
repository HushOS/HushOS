package com.hushos.app.data.drive

import android.database.sqlite.SQLiteDatabase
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

    private val areas get() = mapOf(family.workspaceId to family.groupId)

    /* Runs `then` with the cursor of every question for the family folder's changes, before it is answered. */
    private fun whenTheFolderIsAsked(then: (since: Int) -> Unit) {
        val routes = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (segments == listOf("drive", "workspaces", family.workspaceId, "changes")) then(query.getValue("since").toInt())
            routes?.invoke(method, segments, query, body)
        }
    }

    /* The app started again: a vault of its own over what this phone keeps, the family accepted, its folders not read yet. */
    private fun launchedAgain(): Vault = family.phone().also { assertTrue(it.sync.sync(family.summary) is FamilyState.Accepted) }.vault

    /*
     * The app starts again after Sam added a file: the family folder is asked only for what changed since, and the file read
     * in the launch before is found as the new one is. Fails if a launch reads the whole folder again, or keeps no rows.
     */
    @Test
    fun aLaterLaunchAsksOnlyForWhatChanged() {
        indexed()
        val lease = server.file(family.rootId, "Lease.pdf", "lease".toByteArray())
        val asked = java.util.Collections.synchronizedList(ArrayList<Int>())
        whenTheFolderIsAsked { asked.add(it) }
        val again = launchedAgain()
        assertTrue(again.indexAreas(areas))
        assertEquals("one question, from where the last launch ended", 1, asked.size)
        assertTrue("the whole folder was asked for again", asked.single() > 0)
        assertEquals(listOf(lease), search(again, "lease").map { it.id })
        assertEquals(listOf(family.fileId), search(again, "recipes").map { it.id })
    }

    /*
     * The app starts again and the family folder's feed doesn't answer: nothing of what this phone kept is opened or found.
     * Meanwhile Sam trashed the file, and once the feed answers it isn't found either. Fails if a row of an earlier launch is
     * shown before the server said what became of it.
     */
    @Test
    fun whatWasKeptIsNotFoundBeforeTheFeedAnswered() {
        indexed()
        server.trash(family.fileId)
        val again = launchedAgain()
        server.changePagesLeft = 0
        assertFalse(again.indexAreas(areas))
        assertEquals(emptySet<String>(), again.indexedAreas())
        assertNull("opened from the kept copy", again.item(family.workspaceId, family.fileId))
        server.changePagesLeft = null
        assertTrue(again.indexAreas(areas))
        assertEquals(setOf(family.workspaceId.lowercase()), again.indexedAreas())
        assertEquals(emptyList<String>(), search(again, "recipes").map { it.id })
    }

    /*
     * The mark that lets the next launch draw a folder before it asks: set by the check that read the folder to its end, taken
     * away by a page read while the family's latest check wasn't accepted, and set again by the next accepted one. Fails if
     * what came under no accepted check may be drawn.
     */
    @Test
    fun onlyAnAcceptedCheckMarksWhatItRead() {
        val vault = indexed()
        assertTrue(vault.familyMirror.confirmed(family.workspaceId))
        vault.familyState.checkEnded(family.groupId, ok = false)
        server.touch(family.fileId)
        vault.indexAreas(areas)
        assertFalse("marked though no check was accepted", vault.familyMirror.confirmed(family.workspaceId))
        vault.familyState.checkEnded(family.groupId, ok = true)
        vault.indexAreas(areas)
        assertTrue(vault.familyMirror.confirmed(family.workspaceId))
    }

    /*
     * What photo backup decides by: the folder as a pull under an accepted check read it. Fails if the rows from before are given out
     * once the family's latest check got no answer.
     */
    @Test
    fun whatAFolderHoldsIsSaidOnlyUnderAnAcceptedCheck() {
        val vault = indexed()
        assertTrue(family.fileId in vault.areaHeld(family.workspaceId, family.groupId)!!.open.map { it.id })
        vault.familyState.checkEnded(family.groupId, ok = false)
        assertNull(vault.areaHeld(family.workspaceId, family.groupId))
    }

    /* Sam changes the folder's keys: until this phone has the new one, the folder's own row doesn't open and nothing is marked. */
    @Test
    fun aFolderWhoseTopDoesNotOpenIsNotMarked() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.indexAreas(areas)
        family.replaceKeys()
        phone.vault.indexAreas(areas)
        assertFalse(phone.vault.familyMirror.confirmed(family.workspaceId))
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.indexAreas(areas)
        assertTrue(phone.vault.familyMirror.confirmed(family.workspaceId))
    }

    /*
     * A family only refused (its list is split or older than this phone knows) keeps its sealed rows for the day it is accepted
     * again; one this account is no longer in, or a folder the family no longer has, leaves none. Fails if a refusal costs the
     * whole folder again, or a removal leaves its rows on the phone.
     */
    @Test
    fun aRefusalKeepsTheRowsAndARemovalLeavesNone() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.indexAreas(areas)
        assertTrue(phone.vault.familyMirror.confirmed(family.workspaceId))
        phone.sync.refuse(family.groupId)
        assertEquals(emptyList<String>(), phone.vault.areaAll().map { it.id })
        assertEquals(listOf(family.workspaceId.lowercase()), phone.vault.familyMirror.workspaces())
        assertFalse("may still be drawn at launch", phone.vault.familyMirror.confirmed(family.workspaceId))
        phone.vault.forgetWorkspaces(listOf(family.workspaceId))
        assertEquals(emptyList<String>(), phone.vault.familyMirror.workspaces())
    }

    /* The folder is let go of while its feed is being answered. Fails if that answer is written to the phone after it. */
    @Test
    fun anAnswerThatComesAfterTheFolderWasLetGoIsNotKept() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        whenTheFolderIsAsked { phone.vault.forgetWorkspaces(listOf(family.workspaceId)) }
        phone.vault.indexAreas(areas)
        assertEquals(emptyList<String>(), phone.vault.familyMirror.workspaces())
        assertEquals(emptySet<String>(), phone.vault.indexedAreas())
    }

    /*
     * The same by another vault of this app (a job that finds this account no longer in the family), which this one learns only
     * from the copy. Fails if the page on its way brings the folder's rows back after they were deleted.
     */
    @Test
    fun aFolderAnotherVaultLetGoOfIsNotWrittenBack() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        whenTheFolderIsAsked { phone.vault.familyMirror.letGo(listOf(family.workspaceId)) }
        phone.vault.indexAreas(areas)
        assertEquals(emptyList<String>(), phone.vault.familyMirror.workspaces())
        assertEquals(emptySet<String>(), phone.vault.indexedAreas())
    }

    private fun sql(vault: Vault, statement: String) = vault.mirror.write { it.execSQL(statement) }

    /*
     * This account was taken out of the family, and the disk refuses to delete the folder's rows just then: what names the folder
     * stays, so the next check deletes them. Fails if the record goes first and the rows stay on the phone for good.
     */
    @Test
    fun rowsTheDiskKeptAreDeletedByTheNextCheck() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.indexAreas(areas)
        sql(phone.vault, "CREATE TRIGGER stuck BEFORE DELETE ON feed_rows BEGIN SELECT RAISE(ABORT, 'stuck'); END")
        assertTrue(runCatching { phone.sync.wipe(family.groupId) }.isFailure)
        assertEquals("nothing of it is answered meanwhile", emptyList<String>(), phone.vault.areaAll().map { it.id })
        assertEquals(listOf(family.workspaceId), phone.records.read(family.member.id, family.groupId)?.areas)
        sql(phone.vault, "DROP TRIGGER stuck")
        phone.sync.wipe(family.groupId)
        assertEquals(emptyList<String>(), phone.vault.familyMirror.workspaces())
        assertNull(phone.records.read(family.member.id, family.groupId))
    }

    /* The same for the small pictures, which are in a database of their own. */
    @Test
    fun picturesTheDiskKeptAreDeletedByTheNextCheck() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.thumbnails.keep("theirs", family.workspaceId, byteArrayOf(1))
        val file = RuntimeEnvironment.getApplication().getDatabasePath(ThumbnailStore.NAME)
        fun pictures(statement: String) = SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use { it.execSQL(statement) }
        pictures("CREATE TRIGGER stuck BEFORE DELETE ON sealed BEGIN SELECT RAISE(ABORT, 'stuck'); END")
        assertTrue(runCatching { phone.sync.wipe(family.groupId) }.isFailure)
        assertEquals(listOf(family.workspaceId), phone.records.read(family.member.id, family.groupId)?.areas)
        pictures("DROP TRIGGER stuck")
        phone.sync.wipe(family.groupId)
        assertNull(phone.vault.thumbnails.sealed("theirs"))
        assertNull(phone.records.read(family.member.id, family.groupId))
    }

    /* The family accepted, its folders not read yet: a listing is all this phone has of them. */
    private fun listedOnly(): Vault {
        freshMirror()
        return family.phone().also { assertTrue(it.sync.sync(family.summary) is FamilyState.Accepted) }.vault
    }

    /*
     * A listing had the file; Sam renamed it since, in a folder the feed doesn't bring, so the index never opens it. Fails if where
     * the file is is told by the listing's row.
     */
    @Test
    fun aRowOnlyAListingOpenedIsNotJudgedByHowItWas() {
        val trips = server.folder(family.rootId, "Trips")
        val itinerary = server.file(trips, "Itinerary.txt", "rome".toByteArray())
        server.missedByFeed.add(trips)
        val vault = listedOnly()
        vault.listChildren(family.rootId, family.workspaceId)
        assertTrue(vault.listChildren(trips, family.workspaceId).any { it.id == itinerary })
        val listed = listOf(trips, itinerary).map { vault.item(family.workspaceId, it)!!.node }
        server.renameAs(itinerary, "Rome.txt")
        assertTrue(vault.indexAreas(areas))
        assertEquals("the listing's row isn't held: not the case tested", "Itinerary.txt", vault.item(family.workspaceId, itinerary)?.name)
        assertTrue(vault.unplaced(family.workspaceId, itinerary))
        assertEquals(FamilyStanding.Unknown, vault.familyStanding(vault.areaIndexes.values.single(), itinerary))
        // Nor does photo backup take it for what the folder holds now.
        val now = vault.areaHeld(family.workspaceId, family.groupId)!!
        assertFalse(itinerary in now.open.map { it.id })
        assertTrue(itinerary in now.shut.map { it.id })

        // The same listing answered late, once the folder had been read.
        val late = listedOnly()
        assertTrue(late.indexAreas(areas))
        for (row in listed) late.open(row)
        assertEquals("Itinerary.txt", late.item(family.workspaceId, itinerary)?.name)
        assertTrue(late.unplaced(family.workspaceId, itinerary))
    }

    /*
     * A listing had a file that the folder's whole feed, read for the first time after, doesn't name: only the server's word for that
     * file says what became of it. Fails if the listing's row goes on answering for it.
     */
    @Test
    fun aRowTheFirstReadingLeavesOutIsAskedAbout() {
        val vault = listedOnly()
        assertTrue(vault.listChildren(family.rootId, family.workspaceId).any { it.id == family.fileId })
        server.drop(family.fileId)
        server.touch(family.rootId)
        assertTrue(vault.indexAreas(areas))
        assertNull(vault.item(family.workspaceId, family.fileId))
        assertEquals(FamilyStanding.Omitted, vault.familyStanding(vault.areaIndexes.values.single(), family.fileId))
    }

    /*
     * The feed starts over while the file changes past where the refill ends: it isn't gone. Then it is deleted, and its deletion
     * dropped before this phone asked again, so the next refill, past it, doesn't name it either. Fails if the file is taken for
     * gone at first, or is found for good after.
     */
    @Test
    fun aRowChangedPastARefillsEndIsJudgedOnceTheFeedIsThere() {
        val vault = indexed()
        server.touch(family.rootId)
        server.renameAs(family.fileId, "Cookbook.txt")
        vault.listChildren(family.rootId, family.workspaceId)
        server.missedByFeed.add(family.fileId)
        server.tombstonesDroppedThrough = Int.MAX_VALUE
        vault.indexAreas(areas)
        assertEquals(listOf("Cookbook.txt"), search(vault, "cookbook").map { it.name })
        server.drop(family.fileId)
        server.touch(family.rootId)
        assertTrue(vault.indexAreas(areas))
        assertEquals(emptyList<String>(), search(vault, "cookbook").map { it.name })
        assertNull(vault.item(family.workspaceId, family.fileId))
        server.missedByFeed.remove(family.fileId)
    }

    /*
     * The family is refused and the disk won't note it just then: the copy keeps its mark, and a page another vault asked for before
     * may still land. The next check notes it whatever it ends in, and the sealed rows stay. Fails if a refusal that wasn't
     * written is forgotten, or if trying again deletes the rows.
     */
    @Test
    fun aRefusalTheDiskDidNotTakeIsNotedByTheNextCheck() {
        freshMirror()
        val phone = family.phone()
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        phone.vault.indexAreas(areas)
        val mirror = phone.vault.familyMirror
        val asked = mirror.letGoes(family.workspaceId)
        sql(phone.vault, "CREATE TRIGGER stuck BEFORE INSERT ON let_goes BEGIN SELECT RAISE(ABORT, 'stuck'); END")
        phone.sync.refuse(family.groupId)
        assertTrue("the disk took it: not the case tested", mirror.confirmed(family.workspaceId) && mirror.letGoes(family.workspaceId) == asked)
        sql(phone.vault, "DROP TRIGGER stuck")
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        assertFalse(mirror.confirmed(family.workspaceId))
        assertTrue(mirror.letGoes(family.workspaceId) > asked)
        assertEquals(listOf(family.workspaceId.lowercase()), mirror.workspaces())
    }

    /*
     * A key change made on this phone drops every row it holds, to be read again; nothing changed in the family folder, so its feed
     * brings nothing. Fails if the folder's files are never found again in this run.
     */
    @Test
    fun rowsAKeyChangeDroppedAreOpenedAgain() {
        val vault = indexed()
        vault.nodes.forgetRows()
        assertEquals(emptyList<String>(), search(vault, "recipes").map { it.id })
        assertTrue(vault.indexAreas(areas))
        assertEquals(listOf(family.fileId), search(vault, "recipes").map { it.id })
        assertFalse("told again for nothing", vault.indexAreas(areas))
    }

    /*
     * A family file whose row can't be read back from this phone's copy is "Couldn't check", beside one that can and stays the
     * family's. It is still found. Fails if it is judged as a record without a signature, or if it takes the other's verdict with it.
     */
    @Test
    fun aFamilyFileThatCantBeReadBackCouldntBeChecked() {
        val lease = server.file(family.rootId, "Lease.pdf", "lease".toByteArray())
        val vault = indexed()
        val rows = listOf(family.fileId, lease).map { vault.item(family.workspaceId, it)!!.node }
        assertTrue("only their digests are held", rows.none { it.sealed.atHand })
        assertTrue(vault.families.sync(family.summary) is FamilyState.Accepted)
        fun judged() = vault.families.verdicts(rows, family.groupId)
        assertEquals(listOf(null, null), judged().map { it.mark })
        fun onDisk(sql: String) = android.database.sqlite.SQLiteDatabase
            .openDatabase(app.getDatabasePath("mirror.db").path, null, android.database.sqlite.SQLiteDatabase.OPEN_READWRITE).use { it.execSQL(sql) }
        onDisk("CREATE TABLE aside AS SELECT id, body FROM feed_rows")
        onDisk("UPDATE feed_rows SET body = NULL WHERE id = '$lease'")
        val (recipes, lost) = judged()
        assertNull(recipes.mark)
        assertEquals(com.hushos.app.data.families.FamilyVerdict.unchecked, lost)
        assertEquals(listOf(lease), search(vault, "lease").map { it.id })
        onDisk("UPDATE feed_rows SET body = (SELECT body FROM aside WHERE aside.id = feed_rows.id)")
        assertEquals(listOf(null, null), judged().map { it.mark })
    }
}
