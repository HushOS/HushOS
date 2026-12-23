package com.hushos.app.data.drive

import com.hushos.app.data.platform.FamilyMarks
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.client.Failure
import com.hushos.client.Feed
import com.hushos.client.FeedAnswer
import com.hushos.client.FeedStep
import com.hushos.client.MirrorState
import com.hushos.client.Standing
import com.hushos.client.SyncReport
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/*
 * Family folders in search and Recent (the web's family catalogues, one per family folder): every node of each family
 * folder this phone opened, opened through the family's area ledger (Vault.open), so search and Home's Recent find a
 * family's files as they find this account's own. Which pages to ask for, what to write to this phone and what to open is
 * the shared crate's to say (crates/hushos-client, `Feed`), one of them for each folder; the rows it keeps are in the mirror
 * (FamilyMirror), so the next launch asks only for what changed. Nothing of that copy is shown by itself: a folder's rows
 * are opened, and answered, once the server's feed was read to its end after the family's own check.
 *
 * An index stands only while its folder does: a forget (a removal, a fork, a refusal) moves the folder's invalidation
 * count, and an index built under another count answers nothing and is built again; the rows it names come from the
 * vault's cache, which the same forget empties. A sign-out takes the vault, and the indexes with it.
 */
internal class AreaIndex(val workspaceId: String, val groupId: String, val epoch: Long) {
    internal val feed = Feed(workspaceId)
    @Volatile var cursor = 0
    /* Node id to the workspace its row is kept under (the feed's own spelling of it). */
    val ids = ConcurrentHashMap<String, String>()
    /*
     * Rows the feed brought that didn't open yet (a key not held, or a folder above that didn't open either), tried again
     * parents first with every later pull: the cursor has passed them.
     */
    val pending = ConcurrentHashMap<String, NodeView>()
    /* Nodes the feed said were deleted for good, to this index: one from an earlier launch is only left out of `ids`. */
    val tombstones: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /*
     * The family's accepted check this reading of the feed was made under (FamilySessionState.acceptedCheck): null while it
     * is being read, and when the latest check hadn't ended accepted as it began. Only the kept copies' rule asks it.
     */
    @Volatile var check: Long? = null
    /* A pull changed something and no `indexAreas` said so yet: one that failed after it, or a keep's own. */
    @Volatile var untold = false
    /*
     * When the last pull that read it whole, to its head, after an accepted check began asking (System.nanoTime): what the folder
     * held before then is in here. The next pass under way, or one without an answer, takes nothing of that back.
     */
    @Volatile var asked: Long? = null
}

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
        changed = try {
            if (held != null && held.groupId.equals(groupId, ignoreCase = true)) pullArea(held)
            else areaIndexes[workspaceId.lowercase()] = buildArea(workspaceId, groupId)
            val index = areaIndexes.getValue(workspaceId.lowercase())
            (index.untold || changed).also { index.untold = false }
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

/* A family folder read for the first time by this vault: from this phone's copy as far as it goes, then the server. */
private fun Vault.buildArea(workspaceId: String, groupId: String): AreaIndex =
    FamilyMarks.timed(FamilyMarks.INDEX, { index: AreaIndex -> "${index.ids.size} rows, ${index.pending.size} waiting" }) {
        AreaIndex(workspaceId, groupId, familyEpoch(workspaceId)).also { pullArea(it) }
    }

/*
 * What a session of the feed came to: its report, the rows it handed to open in their order, each with its change, what it
 * heard deleted for good, and where the copy stands.
 */
private class AreaReading(val report: SyncReport, val handed: Map<String, ULong>, val deleted: Set<String>, val at: MirrorState)

/*
 * One family folder brought to its feed's head, and what came with it opened. A first reading goes through this phone's copy
 * before the server is asked: nothing of it is opened then, since a row kept from an earlier launch may be a renamed, moved or
 * deleted one, under a key replaced since. All of them are opened after the head, in an order made then.
 */
private fun Vault.pullArea(index: AreaIndex) {
    if (!stands(index)) throw FamilyIndexStale()
    val asked = System.nanoTime()
    // Nothing is judged by it while it changes, nor once this pull got no answer.
    val check = familyState.acceptedCheck(index.groupId)
    index.check = null
    // From before anything is asked: what a let-go meanwhile makes void is never kept (FamilyMirror.commit).
    val letGoes = familyMirror.letGoes(index.workspaceId)
    index.feed.reopen(index.pending.keys.toList())
    while (true) {
        val read = readArea(index, letGoes)
        drop(index, read)
        if (!read.report.reachedHead) {
            index.feed.reopen(read.handed.keys.toList())
            read.report.failure?.let { throw FamilyFeedFailed(it) }
            continue
        }
        val whole = openArea(index, read.handed)
        index.cursor = read.at.cursor.toInt()
        index.check = check
        if (whole && check != null) index.asked = asked
        // What the next launch may draw from this copy before it asks: only what this very check vouches for, under a top folder that opened.
        if (check != null && check == familyState.acceptedCheck(index.groupId) && stands(index) && topOpen(index)) familyMirror.confirm(index.workspaceId, read.at, letGoes)
        return
    }
}

private fun Vault.topOpen(index: AreaIndex): Boolean =
    index.ids.any { (id, ws) -> !index.pending.containsKey(id) && item(ws, id)?.node?.let { it.parentId == null } == true }

/* One session of the crate's feed, step by step. Ended without a report (no answer, a let-go), it is given up: what it kept stays, and what it handed is handed again. */
private fun Vault.readArea(index: AreaIndex, letGoes: Long): AreaReading {
    val handed = LinkedHashMap<String, ULong>()
    val deleted = HashSet<String>()
    var at = familyMirror.state(index.workspaceId)
    try {
        var step = index.feed.begin()
        while (true) {
            if (!stands(index)) throw FamilyIndexStale()
            val answer: FeedAnswer = when (val now = step) {
                is FeedStep.ReadState -> FeedAnswer.State(familyMirror.state(index.workspaceId).also { at = it })
                is FeedStep.Ask -> {
                    val body = api.changesBody(index.workspaceId, now.since.toLong(), now.limit.toInt())
                    // Read as this app reads it before any of it is kept: a row it can't read would stand at the cursor and never come again.
                    val page = ChangeFeed.from(JSONObject(body))
                    heardKept(index.workspaceId, page.kept, page.head, page.replaced)
                    for (change in page.changes) if (change.kind == "tombstone") change.nodeId?.let { deleted.add(it) }
                    FeedAnswer.Page(body)
                }
                is FeedStep.Commit -> when (familyMirror.commit(index.workspaceId, now.batch, letGoes)) {
                    FamilyMirror.Committed.COMMITTED -> { at = now.batch.next; FeedAnswer.Committed }
                    FamilyMirror.Committed.MOVED -> FeedAnswer.Moved
                    FamilyMirror.Committed.LET_GO -> throw FamilyIndexStale()
                }
                is FeedStep.ReadRows -> familyMirror.shapes(index.workspaceId).let { (state, rows) -> at = state; FeedAnswer.Rows(state, rows) }
                is FeedStep.Open -> { for (row in now.rows) handed[row.id] = row.changeSeq; FeedAnswer.Opened(emptyList()) }
                is FeedStep.Finished -> return AreaReading(now.report, handed, deleted, at)
            }
            step = index.feed.answer(answer)
        }
    } catch (error: Throwable) {
        index.feed.cancel()
        index.feed.reopen(handed.keys.toList())
        throw error
    }
}

/* What a session says went, or can't be placed as it is now, let go of. */
private fun Vault.drop(index: AreaIndex, read: AreaReading) {
    fun letGo(id: String) {
        index.pending.remove(id)
        index.ids.remove(id)
    }
    for (change in read.report.changes) {
        val now = change.now
        val held = item(index.workspaceId, change.id)?.node?.changeSeq?.toULong()
        if (now == null) {
            // Left out by a refill, which names no deletion: one changed after where the feed stands (a write landing
            // meanwhile) can't be judged by that yet, and the next pull brings it.
            if (change.id !in read.deleted) {
                if (held != null && held > read.at.cursor) continue
                if (held != null) remove(index.workspaceId, change.id)
            }
            letGo(change.id)
        } else if ((now.standing == Standing.GONE || now.standing == Standing.WAITING) && held != now.changeSeq) {
            // In a folder that is gone or not here, and what is held says where it was before.
            letGo(change.id)
        }
        index.untold = true
    }
    for (id in read.deleted) {
        index.tombstones.add(id)
        letGo(id)
        remove(index.workspaceId, id)
    }
    if (read.report.built || read.deleted.isNotEmpty()) index.untold = true
}

/*
 * The rows a session handed, each after its folder, opened through the ledger from this phone's copy; one that won't open (no
 * key for its folder yet) stays out until it does. False when the copy no longer had one as it was handed: not read whole.
 */
private fun Vault.openArea(index: AreaIndex, handed: Map<String, ULong>): Boolean {
    var whole = true
    for (part in handed.entries.chunked(500)) {
        if (!stands(index)) throw FamilyIndexStale()
        val kept = familyMirror.bodies(index.workspaceId, part.map { it.key })
        for ((id, change) in part) {
            val body = kept[id]?.takeIf { it.first == change }?.second
            if (body == null) {
                // Another vault's pull has moved it on: this one's next pull brings it as it is then.
                index.feed.reopen(listOf(id))
                whole = false
                continue
            }
            val row = NodeView.from(JSONObject(body))
            runCatching { open(row) }
                .onSuccess {
                    val added = index.ids.put(row.id, row.workspaceId) == null
                    if (index.pending.remove(row.id) != null || added) index.untold = true
                }
                .onFailure { index.pending[row.id] = row }
        }
    }
    return whole
}

/* The feed answered something this app can't go on from: a page that isn't one, or a server older than this app. */
internal class FamilyFeedFailed(failure: Failure) : Exception("This family folder's changes couldn't be read: ${failure.name.lowercase()}.")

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
