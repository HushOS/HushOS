package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/*
 * Copy and Versions in a family folder (docs/folder-capabilities.md: Copy within the same place while it may be written,
 * Versions everywhere), through the real Vault and the core's area ledger against FakeDrive serving rosters the core
 * signs. Before this change the vault refused both in family folders (FamilyUnavailable); each test here fails on that.
 * A copy never crosses between a family folder and this account's own files: only Move does.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyCopyVersionsTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private val app get() = RuntimeEnvironment.getApplication()

    /* The file's earlier versions, newest first, as the server keeps them (FakeDrive holds only the current one). */
    private val earlier = HashMap<String, MutableList<FakeDrive.Version>>()

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-copy-versions-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val inner = server.extraRoutes
        server.extraRoutes = { method, segments, query, body -> versionRoutes(method, segments, body) ?: inner?.invoke(method, segments, query, body) }
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /* packages/db's version routes: the list, restore (a swap with the current version) and discard (an earlier one only). */
    /* Every delete's path, as sent. */
    private val deletePaths = mutableListOf<String>()

    private fun versionRoutes(method: String, segments: List<String>, body: JSONObject): Pair<Int, JSONObject>? {
        val path = segments.joinToString("/")
        fun row(v: FakeDrive.Version, current: Boolean) = v.json().put("current", current).put("createdAt", "2026-11-30T10:00:00Z")
            .put("supersededAt", if (current) JSONObject.NULL else "2026-11-30T11:00:00Z")
        return when {
            method == "GET" && segments.size == 4 && path.startsWith("drive/nodes/") && segments[3] == "versions" -> {
                val node = server.node(segments[2])
                200 to JSONObject().put("versions", JSONArray(listOfNotNull(node.version?.let { row(it, true) }) + earlier[node.id].orEmpty().map { row(it, false) }))
            }
            method == "POST" && segments.size == 4 && path.startsWith("drive/versions/") && segments[3] == "restore" -> {
                val (id, list) = earlier.entries.firstOrNull { (_, list) -> list.any { it.id == segments[2] } } ?: return 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                val node = server.node(id)
                val restored = list.first { it.id == segments[2] }
                list.remove(restored)
                node.version?.let { list.add(0, it) }
                node.version = restored
                node.changeSeq++
                200 to JSONObject().put("node", node.json())
            }
            // The Versions screen's plain delete (versions/:id), or Replace and delete's held one (versions/:id/beneath/:currentId).
            method == "DELETE" && path.startsWith("drive/versions/") && (segments.size == 3 || (segments.size == 5 && segments[3] == "beneath")) -> {
                deletePaths += path
                val (id, list) = earlier.entries.firstOrNull { (_, list) -> list.any { it.id == segments[2] } } ?: return 409 to JSONObject().put("code", "current").put("message", "This is the current version.")
                // Held: refused in the delete's own step once another version is current (packages/db discardVersion).
                val current = server.node(id).version?.id
                val whileCurrent = segments.getOrNull(4)
                if (whileCurrent != null && whileCurrent != current)
                    return 409 to JSONObject().put("code", "stale").put("message", "Someone saved a newer version, so the earlier versions were kept.")
                        .put("data", JSONObject().put("currentVersionId", current))
                list.removeAll { it.id == segments[2] }
                200 to JSONObject()
            }
            else -> null
        }
    }

    private fun accepted(phone: FamilyFixture.Phone): FamilyView =
        (phone.sync.sync(family.summary) as? FamilyState.Accepted)?.view ?: throw AssertionError("not accepted")

    private fun opened(): FamilyFixture.Phone = family.phone().also { phone -> accepted(phone); phone.vault.listChildren(family.rootId, family.workspaceId) }

    private fun local(name: String, text: String) = File(app.cacheDir, "local-${System.nanoTime()}/$name").apply { parentFile!!.mkdirs(); writeText(text) }

    private fun sentSince(count: Int) = server.requests.drop(count).filter { !it.startsWith("GET") }

    private fun read(vault: Vault, item: Opened): String {
        val out = File(app.cacheDir, "read-${System.nanoTime()}/${item.name}")
        vault.download(item.id, out, workspaceId = item.node.workspaceId)
        return out.readText()
    }

    /*
     * Sam's file copied into a folder of the same family folder, and a folder with a file in it copied beside it: each copy
     * lands under the folder it was pasted into, in the family's workspace, kept here as the ledger's row, and another phone
     * of the account opens the copies through its own ledger and reads the bytes. Fails if a family copy is refused, lands
     * under the wrong parent, or is sealed under a key the ledger didn't make (the other phone couldn't open it).
     */
    @Test
    fun aCopyWithinAFamilyFolderLandsUnderItsDestinationThroughTheLedger() {
        val phone = opened()
        val vault = phone.vault
        val trips = vault.createFolder(family.rootId, "Trips")
        val copied = vault.copy(family.fileId, trips.id)
        assertEquals(trips.id, server.node(copied.id).parentId)
        assertEquals(family.workspaceId, server.node(copied.id).workspaceId)
        assertTrue(vault.nodes.viaLedger(family.workspaceId, copied.id))
        // The original stays where it was.
        assertEquals(family.rootId, server.node(family.fileId).parentId)
        val notes = vault.upload(local("Notes.txt", "packing list"), "Notes.txt", "text/plain", trips.id, null)
        val tripsAgain = vault.copy(trips.id, family.rootId, "Trips copy")
        assertEquals(family.rootId, server.node(tripsAgain.id).parentId)
        vault.close()
        val other = family.phone()
        accepted(other)
        val inside = other.vault.listChildren(trips.id, family.workspaceId)
        assertEquals("marker-family", read(other.vault, inside.single { it.id == copied.id }))
        val copiedFolder = other.vault.listChildren(family.rootId, family.workspaceId).single { it.id == tripsAgain.id }
        assertEquals("Trips copy", copiedFolder.name)
        val within = other.vault.listChildren(copiedFolder.id, family.workspaceId)
        assertEquals(setOf("Recipes.txt", "Notes.txt"), within.map { it.name }.toSet())
        assertTrue("a folder's copy took the original rows, not copies", within.none { it.id == notes.id || it.id == copied.id })
        assertEquals("packing list", read(other.vault, within.single { it.name == "Notes.txt" }))
    }

    /*
     * Copy never crosses between a family folder and this account's own files, either way: refused before anything is sent,
     * whatever the screens offer. Fails if a copy across is sealed under keys the family's ledger never made, or copies a
     * family's file out of the family.
     */
    @Test
    fun aCopyBetweenOwnFilesAndAFamilyFolderSendsNothing() {
        val phone = opened()
        val vault = phone.vault
        val own = vault.upload(local("Mine.txt", "mine"), "Mine.txt", "text/plain", server.root, null)
        val sent = server.requests.size
        assertThrows(FamilyUnavailable::class.java) { vault.copy(own.id, family.rootId) }
        assertThrows(FamilyUnavailable::class.java) { vault.copy(family.fileId, server.root) }
        assertEquals(emptyList<String>(), sentSince(sent))
    }

    /*
     * The family folder may no longer be written here (its member list no longer committed, as after a refusal): a copy into
     * it sends nothing, and no key the ledger would make is left behind for it. Fails if a family copy skips require_writable.
     */
    @Test
    fun aCopyIntoAFamilyFolderTheLedgerWontWriteSendsNothing() {
        val phone = opened()
        val sent = server.requests.size
        phone.vault.areaLedger.uncommit(family.groupId, false)
        assertThrows(FamilyFailure::class.java) { phone.vault.copy(family.fileId, family.rootId) }
        assertEquals(emptyList<String>(), sentSince(sent))
    }

    /*
     * Versions of a family folder's file: listed, the earlier one restored (the server's swap goes through the family's write
     * gate), its bytes read again as Sam wrote them, and the displaced one then deleted for good. Fails if Versions in a family
     * folder is refused (it was: FamilyUnavailable), or a restore's answer isn't kept as the ledger's row.
     */
    @Test
    fun aFamilyFilesEarlierVersionIsListedRestoredAndDeleted() {
        val phone = opened()
        val vault = phone.vault
        val recipes = vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val sams = server.node(family.fileId).version!!
        vault.upload(local("Recipes.txt", "new recipes"), "Recipes.txt", "text/plain", family.rootId, recipes)
        earlier[family.fileId] = mutableListOf(sams)
        val listed = vault.versions(vault.resolve(family.fileId))
        assertEquals(2, listed.size)
        val older = listed.single { !it.current }
        assertEquals(sams.id, older.id)
        val restored = vault.restoreVersion(older, family.fileId)
        assertEquals(sams.id, server.node(family.fileId).version!!.id)
        assertTrue(vault.nodes.viaLedger(family.workspaceId, restored.id))
        assertEquals("marker-family", read(vault, restored))
        val displaced = vault.versions(vault.resolve(family.fileId)).single { !it.current }
        vault.discardVersion(restored, displaced)
        assertEquals(listOf(sams.id), vault.versions(vault.resolve(family.fileId)).map { it.id })
    }

    /*
     * A restore or a discard in a family folder this device may no longer write sends nothing: the family's write gate
     * decides it as any other family write. Fails if either goes out past require_writable.
     */
    @Test
    fun aFamilyVersionChangeTheLedgerWontWriteSendsNothing() {
        val phone = opened()
        val vault = phone.vault
        val recipes = vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val sams = server.node(family.fileId).version!!
        vault.upload(local("Recipes.txt", "new recipes"), "Recipes.txt", "text/plain", family.rootId, recipes)
        earlier[family.fileId] = mutableListOf(sams)
        val older = vault.versions(vault.resolve(family.fileId)).single { !it.current }
        vault.areaLedger.uncommit(family.groupId, false)
        val sent = server.requests.size
        assertThrows(FamilyFailure::class.java) { vault.restoreVersion(older, family.fileId) }
        assertThrows(FamilyFailure::class.java) { vault.discardVersion(recipes, older) }
        assertEquals(emptyList<String>(), sentSince(sent))
        // Sam's version is still the earlier one and the new one still current: nothing changed on the server.
        assertEquals(listOf(sams.id), earlier.getValue(family.fileId).map { it.id })
        assertTrue(server.node(family.fileId).version!!.id != sams.id)
    }

    /*
     * Replace and delete's purge in a writable family folder goes through the vault (its family write gate before each
     * delete) and names the version the save made in the held route's path (versions/:id/beneath/:currentId); once another
     * version is current the server refuses it as stale, which the vault passes on as such. The Versions sheet's plain
     * delete names none. Fails if the purge's delete goes out on the plain route, or a stale refusal is lost.
     */
    @Test
    fun aPurgeDeleteNamesTheSavesVersionAndIsRefusedOnceAnotherIsCurrent() {
        val phone = opened()
        val vault = phone.vault
        val recipes = vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        val sams = server.node(family.fileId).version!!
        vault.upload(local("Recipes.txt", "new recipes"), "Recipes.txt", "text/plain", family.rootId, recipes)
        val mine = server.node(family.fileId).version!!.id
        earlier[family.fileId] = mutableListOf(sams)
        val older = vault.versions(vault.resolve(family.fileId)).single { !it.current }
        // Another save made a newer version current: the purge's delete, sent while `mine` was the save's, is refused.
        val now = vault.listChildren(family.rootId, family.workspaceId).single { it.id == family.fileId }
        vault.upload(local("Recipes.txt", "newer recipes"), "Recipes.txt", "text/plain", family.rootId, now)
        val newer = server.node(family.fileId).version!!.id
        assertTrue(newer != mine)
        val stale = assertThrows(com.hushos.app.data.drive.ApiError::class.java) { vault.discardVersion(recipes, older, whileCurrent = mine) }
        assertEquals(409, stale.status)
        assertEquals("stale", stale.code)
        assertEquals(listOf(sams.id), earlier.getValue(family.fileId).map { it.id })
        // While the version named is current, it goes; the Versions sheet's delete (none named) is as before.
        vault.discardVersion(recipes, older, whileCurrent = newer)
        assertEquals(emptyList<String>(), earlier.getValue(family.fileId).map { it.id })
        // Held to the version named on its own route; the Versions sheet's plain delete names none.
        assertEquals(listOf("drive/versions/${older.id}/beneath/$mine", "drive/versions/${older.id}/beneath/$newer"), deletePaths.toList())
        earlier[family.fileId] = mutableListOf(sams)
        val plain = vault.versions(vault.resolve(family.fileId)).single { !it.current }
        vault.discardVersion(recipes, plain)
        assertEquals("drive/versions/${plain.id}", deletePaths.last())
    }
}
