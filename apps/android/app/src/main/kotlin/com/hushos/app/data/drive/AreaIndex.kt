package com.hushos.app.data.drive

import com.hushos.app.data.platform.FamilyMarks
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.isFamilyWorkspace
import java.util.concurrent.ConcurrentHashMap

/*
 * Family folders in search and Recent (the web's family catalogues, one per family folder): every node of each family
 * folder this phone opened, from that folder's own change feed, opened through the family's area ledger (Vault.open), so
 * search and Home's Recent find a family's files as they find this account's own. In memory only: the mirror keeps one
 * workspace per device (a build clears any other), and what a family let go of must leave with its keys.
 *
 * An index stands only while its folder does: a forget (a removal, a fork, a refusal) moves the folder's invalidation
 * count, and an index built under another count answers nothing and is built again; the rows it names come from the
 * vault's cache, which the same forget empties. A sign-out takes the vault, and the indexes with it.
 */
internal class AreaIndex(val workspaceId: String, val groupId: String, val epoch: Long) {
    @Volatile var cursor = 0
    /* Node id to the workspace its row is kept under (the feed's own spelling of it). */
    val ids = ConcurrentHashMap<String, String>()
    /*
     * Rows the feed brought that didn't open yet (their folder's key not held: a folder the feed hasn't brought, or one
     * that didn't open either), tried again parents first with every later pull: the cursor has passed them.
     */
    val pending = ConcurrentHashMap<String, NodeView>()
    /* Nodes the feed said were deleted for good. */
    val tombstones: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /*
     * The family's accepted check this reading of the feed was made under (FamilySessionState.acceptedCheck): null while it
     * is being read, and when the latest check hadn't ended accepted as it began. Only the kept copies' rule asks it.
     */
    @Volatile var check: Long? = null
    /* Read from its feed's beginning for a page that was missed (`missedPage`): once, for what is still missing then the server has that way. */
    @Volatile var afresh = false
    /*
     * When the last pass that read it to its head after an accepted check began asking (System.nanoTime): what the folder
     * held before then is in here. The next pass under way, or one without an answer, takes nothing of that back.
     */
    @Volatile var asked: Long? = null
}

private const val AREA_FEED_PAGE = 500

/* Whether a row waits for a folder the feed never named: a page this device missed, not what was inside a folder deleted for good. */
private fun AreaIndex.missedPage(): Boolean =
    pending.values.any { row -> row.parentId?.let { !ids.containsKey(it) && !pending.containsKey(it) && it !in tombstones } == true }

/* Whether an index still speaks for its folder: the session open, the folder a family's, and no forget since it was built. */
internal fun Vault.stands(index: AreaIndex): Boolean =
    !closed && isFamilyWorkspace(index.workspaceId) && familyEpoch(index.workspaceId) == index.epoch

/*
 * Every family folder in `areas` (workspace to family: the openable folders of the families accepted now) indexed, or
 * brought up to date from its feed; every other index dropped. One folder failing leaves the others. Returns whether
 * anything an index answers changed.
 */
fun Vault.indexAreas(areas: Map<String, String>): Boolean = synchronized(areaIndexLock) {
    // Keyed lowercase, as the families key their folders; asked of the server as route 25 spelled them.
    val wanted = areas.keys.map { it.lowercase() }.toSet()
    var changed = false
    for (key in areaIndexes.keys.toList()) if (key !in wanted || areaIndexes[key]?.let(::stands) != true) {
        areaIndexes.remove(key)
        changed = true
    }
    for ((workspaceId, groupId) in areas) {
        if (!isFamilyWorkspace(workspaceId)) continue
        val held = areaIndexes[workspaceId.lowercase()]
        val asked = System.nanoTime()
        changed = try {
            val news = if (held != null && held.groupId.equals(groupId, ignoreCase = true)) pullArea(held)
            else { areaIndexes[workspaceId.lowercase()] = buildArea(workspaceId, groupId, previous = held); true }
            areaIndexes[workspaceId.lowercase()]?.let { if (it.check != null) it.asked = asked }
            news || changed
        } catch (error: NotAuthenticated) {
            throw error
        } catch (error: Exception) {
            // No answer, a refusal: what was indexed stays (its rows stand or fall with the folder), tried at the next sync.
            android.util.Log.w("HushOSAreas", "family folder index: ${error.javaClass.simpleName}")
            changed
        }
    }
    changed
}

/*
 * One family folder's index brought up to its feed's head now, or the failure thrown: what a keep job reads the folder by
 * (FamilyKeeps), right after its own accepted check of the family.
 */
internal fun Vault.areaNow(workspaceId: String, groupId: String): AreaIndex = synchronized(areaIndexLock) {
    val key = workspaceId.lowercase()
    val held = areaIndexes[key]
    if (held != null && stands(held) && held.groupId.equals(groupId, ignoreCase = true)) pullArea(held)
    else areaIndexes[key] = buildArea(workspaceId, groupId)
    areaIndexes[key] ?: throw FamilyIndexStale()
}

/* The same, read afresh once where a page of it was missed. */
internal fun Vault.wholeArea(workspaceId: String, groupId: String): AreaIndex = synchronized(areaIndexLock) {
    val held = areaNow(workspaceId, groupId)
    if (held.afresh || !held.missedPage()) held
    else buildArea(workspaceId, groupId, previous = held).also { it.afresh = true; areaIndexes[workspaceId.lowercase()] = it }
}

/*
 * The whole feed of one family folder, opened parents first through its family's ledger. Over a `previous` index (a
 * cursor the server no longer remembers): a refill names no deletion, so a row that index held which the whole feed no
 * longer names, last changed at or before where the feed now stands, was deleted for good and goes, marked gone, as its
 * tombstone would have had it (the catalogue's rule); one changed later can't be judged yet and stays.
 */
private fun Vault.buildArea(workspaceId: String, groupId: String, previous: AreaIndex? = null): AreaIndex =
    FamilyMarks.timed(FamilyMarks.INDEX, { index: AreaIndex -> "${index.ids.size} rows, ${index.pending.size} waiting" }) { readArea(workspaceId, groupId, previous) }

private fun Vault.readArea(workspaceId: String, groupId: String, previous: AreaIndex?): AreaIndex {
    val index = AreaIndex(workspaceId, groupId, familyEpoch(workspaceId))
    val check = familyState.acceptedCheck(groupId)
    val latest = LinkedHashMap<String, NodeView>()
    var cursor = 0
    while (true) {
        val page = api.changes(workspaceId, cursor, AREA_FEED_PAGE)
        heardKept(workspaceId, page.kept, page.head, page.replaced)
        for (change in page.changes) when (change.kind) {
            "node" -> change.node?.let { latest[it.id] = it }
            "tombstone" -> change.nodeId?.let { latest.remove(it); index.tombstones.add(it) }
        }
        cursor = page.nextCursor
        if (!page.hasMore) break
    }
    fileArea(index, latest.values.toList())
    index.cursor = cursor
    index.check = check
    if (!stands(index)) throw FamilyIndexStale()
    if (previous != null) for ((id, ws) in previous.ids) {
        if (id in latest) continue
        val seq = item(ws, id)?.node?.changeSeq
        if (seq != null && seq <= cursor) remove(ws, id)
    }
    return index
}

/* What changed in one family folder since its index's cursor; a cursor the server no longer remembers starts it over. */
private fun Vault.pullArea(index: AreaIndex): Boolean {
    if (!stands(index)) throw FamilyIndexStale()
    // Nothing is judged by it while it changes, nor once this pull got no answer.
    val check = familyState.acceptedCheck(index.groupId)
    index.check = null
    val rows = ArrayList<NodeView>()
    val gone = ArrayList<String>()
    var cursor = index.cursor
    var first = true
    while (true) {
        val page = api.changes(index.workspaceId, cursor, AREA_FEED_PAGE)
        heardKept(index.workspaceId, page.kept, page.head, page.replaced)
        if (first && page.resync && cursor > 0) {
            areaIndexes[index.workspaceId.lowercase()] = buildArea(index.workspaceId, index.groupId, previous = index)
            return true
        }
        first = false
        for (change in page.changes) when (change.kind) {
            "node" -> change.node?.let { rows.add(it) }
            "tombstone" -> change.nodeId?.let { gone.add(it) }
        }
        cursor = page.nextCursor
        if (!page.hasMore) break
    }
    val opened = fileArea(index, lastCopies(rows))
    for (id in gone) {
        index.pending.remove(id)
        index.tombstones.add(id)
        index.ids.remove(id)?.let { remove(it, id) }
    }
    index.cursor = cursor
    index.check = check
    // Rows that waited for a key and open now are news too, on a feed that brought nothing.
    return rows.isNotEmpty() || gone.isNotEmpty() || opened
}

/*
 * Rows opened through the ledger, parents first; one that won't open (no key for its folder yet) stays out until it does.
 * Whether any of them opened that had waited, or that the index didn't hold.
 */
private fun Vault.fileArea(index: AreaIndex, rows: List<NodeView>): Boolean {
    // What waited from earlier pulls first, each at its newest copy: this batch may bring the folder it waited for.
    val fresh = rows.filter { it.workspaceId.equals(index.workspaceId, ignoreCase = true) }
    val batch = LinkedHashMap<String, NodeView>()
    for (row in index.pending.values) batch[row.id] = row
    for (row in fresh) { batch.remove(row.id); batch[row.id] = row }
    val (ordered, orphans) = parentsFirst(batch.values.toList()) { id -> index.ids.containsKey(id) }
    var opened = false
    for (row in ordered + orphans) {
        runCatching { open(row) }
            .onSuccess {
                val added = index.ids.put(row.id, row.workspaceId) == null
                if (index.pending.remove(row.id) != null || added) opened = true
            }
            .onFailure { index.pending[row.id] = row }
    }
    return opened
}

/* Each node of a batch once, at its last copy (it changed again between two pages of one pull). */
private fun lastCopies(rows: List<NodeView>): List<NodeView> {
    val byId = LinkedHashMap<String, NodeView>()
    for (row in rows) { byId.remove(row.id); byId[row.id] = row }
    return byId.values.toList()
}

internal class FamilyIndexStale : Exception("This family folder was let go of meanwhile.")

/*
 * Every live row of every family folder indexed: not trashed, and every folder above it up to the folder's top held and
 * live (a folder purged takes what was in it, whose own tombstones come later). The folders' tops are in it, so search
 * finds a family folder by its name; Recent leaves them out, as it does this account's top folder. A row whose newer copy
 * doesn't open here yet (`pending`) is left out until it does, never shown as it was before; where that copy sits, and
 * whether it is in the Trash, still counts for what is inside it.
 */
fun Vault.areaAll(): List<Opened> {
    val out = ArrayList<Opened>()
    for (index in areaIndexes.values) {
        if (!stands(index)) continue
        val live = HashMap<String, Boolean>()
        fun row(id: String): Opened? = index.ids[id]?.let { item(it, id) }
        fun isLive(id: String, depth: Int = 0): Boolean = live[id] ?: run {
            val node = row(id)?.node?.let { index.pending[id] ?: it }
            val parent = node?.parentId
            val value = node != null && node.trashedAt == null && depth < 256 && (parent == null || isLive(parent, depth + 1))
            value.also { live[id] = it }
        }
        for (id in index.ids.keys) if (!index.pending.containsKey(id) && isLive(id)) row(id)?.let(out::add)
    }
    return out
}

/* The family folders (lowercase workspaces) an index answers for now: what their rows are is the index's word. */
fun Vault.indexedAreas(): Set<String> = areaIndexes.filterValues { stands(it) }.keys.toSet()

/*
 * Whether each of these family folders was read to its feed's head after an accepted check, by a pass that asked after
 * `since`, and none of them holds `id` as a row that didn't open: an item not found then isn't in them.
 */
fun Vault.areasRead(workspaces: Collection<String>, id: String, since: Long): Boolean = workspaces.all { ws ->
    areaIndexes[ws.lowercase()]?.let { index ->
        stands(index) && index.asked?.let { it - since >= 0 } == true && !index.pending.containsKey(id)
    } == true
}

/* A family folder row's parent, as its index holds it. */
internal fun Vault.areaParent(id: String): String? {
    for (index in areaIndexes.values) index.ids[id]?.let { ws -> return item(ws, id)?.node?.parentId }
    return null
}

/*
 * Where a family folder's row is, top down: the folder's own name, then each folder below it down to the row's own
 * folder. Null for a row no index holds.
 */
fun Vault.areaPath(item: Opened): List<String>? {
    val index = areaIndexes[item.node.workspaceId.lowercase()]?.takeIf { stands(it) && it.ids.containsKey(item.id) } ?: return null
    val names = ArrayList<String>()
    var parent = item.node.parentId
    var steps = 0
    while (parent != null && steps++ < 256) {
        val folder = index.ids[parent]?.let { item(it, parent!!) } ?: return null
        names.add(0, folder.name)
        parent = folder.node.parentId
    }
    return names
}

/* The family a family folder's row belongs to, as its index was built for. */
fun Vault.areaGroup(item: Opened): String? = areaIndexes[item.node.workspaceId.lowercase()]?.takeIf { stands(it) && it.ids.containsKey(item.id) }?.groupId
