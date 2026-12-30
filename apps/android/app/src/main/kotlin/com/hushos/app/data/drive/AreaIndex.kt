package com.hushos.app.data.drive

import android.database.sqlite.SQLiteException
import com.hushos.app.data.platform.FamilyMarks
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.refusalsKept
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
     * Rows the feed has as they are now and that isn't opened here: it didn't open (yet), the copy no longer had it, or its
     * folder is gone or not here. What is held of one says how it was before, so it answers nothing; where it is now is the
     * feed's to say (`Feed.place`). Each is asked for again with every later pull: the cursor has passed them.
     */
    val pending: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /* Nodes the feed said were deleted for good, to this index: one from an earlier launch is only left out of `ids`. */
    val tombstones: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /*
     * What changed, and what was said to be deleted, since the feed was last read to its end: judged once it is again. Halfway,
     * a folder may be gone and what was moved out of it still inside. Under `areaIndexLock`, as every pull.
     */
    internal val heard = HashSet<String>()
    internal val deleted = HashSet<String>()
    /*
     * Rows a refill left out that changed after where the feed stood, so it said nothing of them yet: judged again at the end of
     * every pull, whether it names them or not, until the feed has come that far. Under `areaIndexLock` too.
     */
    internal val ahead = HashSet<String>()
    /*
     * The family's accepted check this reading of the feed was made under (FamilySessionState.acceptedCheck): null while it
     * is being read, and when the latest check hadn't ended accepted as it began. Only the kept copies' rule asks it.
     */
    @Volatile var check: Long? = null
    /* A pull changed something and no `indexAreas` said so yet: a new index, one that failed after it, or a keep's own. */
    @Volatile var untold = true
    /*
     * When the last pull that read it to its head after an accepted check began asking (System.nanoTime): what the folder held
     * before then is in here, opened or not. The next pass under way, or one without an answer, takes nothing of that back.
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
        try {
            if (held != null && held.groupId.equals(groupId, ignoreCase = true)) pullArea(held)
            else buildArea(workspaceId, groupId).let { holding { areaIndexes[workspaceId.lowercase()] = it } }
        } catch (error: NotAuthenticated) {
            throw error
        } catch (ended: com.hushos.app.data.vault.SessionEnded) {
            throw ended
        } catch (error: Exception) {
            // No answer, a refusal: what was indexed stays (its rows stand or fall with the folder), tried at the next sync.
            android.util.Log.w("HushOSAreas", "family folder index: ${error.javaClass.simpleName}")
        }
        // Told whether this pull ended well or not: one before it, or a kept copy's own, may have changed something.
        areaIndexes[workspaceId.lowercase()]?.takeIf(::stands)?.let { index ->
            if (index.untold) changed = true
            index.untold = false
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
    else buildArea(workspaceId, groupId).let { holding { areaIndexes[key] = it } }
    areaIndexes[key] ?: throw FamilyIndexStale()
}

/* A family folder read for the first time by this vault: from this phone's copy as far as it goes, then the server. */
private fun Vault.buildArea(workspaceId: String, groupId: String): AreaIndex =
    FamilyMarks.timed(FamilyMarks.INDEX, { index: AreaIndex -> "${index.ids.size} rows, ${index.pending.size} waiting" }) {
        AreaIndex(workspaceId, groupId, familyEpoch(workspaceId)).also { pullArea(it) }
    }

/* What a session of the feed came to: its report, the rows it handed to open in their order, each with its change, and where the copy stands. */
private class AreaReading(val report: SyncReport, val handed: Map<String, ULong>, val at: MirrorState)

/*
 * One family folder brought to its feed's head, and what came with it opened. A first reading goes through this phone's copy
 * before the server is asked: nothing of it is opened then, since a row kept from an earlier launch may be a renamed, moved or
 * deleted one, under a key replaced since. All of them are opened after the head, in an order made then.
 */
private fun Vault.pullArea(index: AreaIndex) {
    if (!stands(index)) throw FamilyIndexStale()
    val asked = System.nanoTime()
    val began = ItemsSaid.now()
    // Nothing is judged by it while it changes, nor once this pull got no answer.
    val check = familyState.acceptedCheck(index.groupId)
    index.check = null
    // A refusal the mirror doesn't know yet comes first: nothing asked for before it is kept, by any vault.
    if (!refusalsKept(listOf(index.workspaceId))) throw FamilyIndexStale()
    // From before anything is asked: what a let-go meanwhile makes void is never kept (FamilyMirror.commit).
    val letGoes = familyMirror.letGoes(index.workspaceId)
    // And what a key change made here dropped, to be read again under the folder's new key: the feed may never name those rows again.
    for (id in index.ids.keys) if (item(index.workspaceId, id) == null && !nodes.gone(index.workspaceId, id)) index.pending.add(id)
    index.feed.reopen(index.pending.toList())
    while (true) {
        val read = readArea(index, letGoes)
        if (!read.report.reachedHead) {
            index.feed.reopen(read.handed.keys.toList())
            read.report.failure?.let { throw FamilyFeedFailed(it) }
            continue
        }
        settle(index, read)
        openArea(index, read.handed)
        index.cursor = read.at.cursor.toInt()
        index.check = check
        if (check != null) index.asked = asked
        // What the next launch may draw from this copy before it asks: only what this very check vouches for, under a top folder that opened.
        if (check != null && check == familyState.acceptedCheck(index.groupId) && stands(index) && topOpen(index)) {
            // Only the next launch goes by the mark: this reading stands without it. An ended session's end is passed on.
            try { if (familyMirror.confirm(index.workspaceId, read.at, letGoes)) settleSaid(index.workspaceId, read.at.cursor.toLong(), began) } catch (error: SQLiteException) {
                android.util.Log.w("HushOSAreas", "family folder mark: ${error.javaClass.simpleName}")
            }
        }
        return
    }
}

private fun Vault.topOpen(index: AreaIndex): Boolean =
    index.ids.any { (id, ws) -> !waits(index, id) && item(ws, id)?.node?.let { it.parentId == null } == true }

/* One session of the crate's feed, step by step. Ended without a report (no answer, a let-go), it is given up: what it kept stays, and what it handed is handed again. */
private fun Vault.readArea(index: AreaIndex, letGoes: Long): AreaReading {
    val handed = LinkedHashMap<String, ULong>()
    // The deletions the page just handed over names. They count once the feed went on from it: a page it refused says nothing.
    var named: Set<String> = emptySet()
    var took: (() -> Unit)? = null
    var at = familyMirror.state(index.workspaceId)
    try {
        var step = index.feed.begin()
        while (true) {
            if (!stands(index)) throw FamilyIndexStale()
            if (step is FeedStep.Commit || step is FeedStep.Ask || (step is FeedStep.Finished && step.report.reachedHead)) {
                index.deleted.addAll(named)
                named = emptySet()
                took?.invoke()
                took = null
            }
            val answer: FeedAnswer = when (val now = step) {
                is FeedStep.ReadState -> FeedAnswer.State(familyMirror.state(index.workspaceId).also { at = it })
                is FeedStep.Ask -> {
                    val answer = api.changesBody(index.workspaceId, now.since.toLong(), now.limit.toInt())
                    // Read as this app reads it before any of it is kept: a row it can't read would stand at the cursor and never come again.
                    val page = ChangeFeed.from(JSONObject(answer.body))
                    heardKept(index.workspaceId, page.kept, page.head, page.replaced)
                    named = page.changes.mapNotNullTo(HashSet()) { change -> change.nodeId?.takeIf { change.kind == "tombstone" } }
                    took = answer.took
                    FeedAnswer.Page(answer.body)
                }
                // A disk that takes no page ends the session as the feed ends it, which may have reached the head already.
                is FeedStep.Commit -> when (try { familyMirror.commit(index.workspaceId, now.batch, letGoes) } catch (_: SQLiteException) { said.unwritten(index.workspaceId); null }) {
                    FamilyMirror.Committed.COMMITTED -> { at = now.batch.next; FeedAnswer.Committed }
                    FamilyMirror.Committed.MOVED -> FeedAnswer.Moved
                    FamilyMirror.Committed.LET_GO -> throw FamilyIndexStale()
                    null -> FeedAnswer.Failed(Failure.STORAGE)
                }
                is FeedStep.ReadRows -> familyMirror.shapes(index.workspaceId).let { (state, rows) -> at = state; FeedAnswer.Rows(state, rows) }
                is FeedStep.Open -> { for (row in now.rows) handed[row.id] = row.changeSeq; FeedAnswer.Opened(emptyList()) }
                is FeedStep.Finished -> {
                    now.report.changes.mapTo(index.heard) { it.id }
                    return AreaReading(now.report, handed, at)
                }
            }
            step = index.feed.answer(answer)
        }
    } catch (error: Throwable) {
        index.feed.cancel()
        index.feed.reopen(handed.keys.toList())
        throw error
    }
}

/*
 * The feed read to its end: what changed since it last was, judged as it is now. What is deleted goes; every row newer than
 * the one held here answers nothing until it is opened. A first reading names no change, and hands out no row whose folder is
 * missing or gone: every row held already, from a listing, is judged by it then.
 */
private fun Vault.settle(index: AreaIndex, read: AreaReading) {
    fun held(id: String) = item(index.workspaceId, id)?.node?.changeSeq?.toULong()
    fun behind(id: String, change: ULong) { if ((held(id) ?: 0uL) < change) index.pending.add(id) }
    val judged = index.heard + index.deleted + index.ahead
    if (index.heard.isNotEmpty() || index.deleted.isNotEmpty()) index.untold = true
    index.ahead.clear()
    for (id in if (read.report.built) judged + nodes.rowsIn(index.workspaceId).map { it.id } else judged) {
        val now = index.feed.place(id)
        if (now != null) {
            behind(id, now.changeSeq)
            continue
        }
        if (id in index.deleted) {
            index.tombstones.add(id)
            remove(index.workspaceId, id)
        } else {
            // Left out by a refill, which names no deletion: one changed after where the feed stands (a write landing
            // meanwhile) can't be judged by that yet, and the next pull brings it.
            val change = held(id)
            if (change != null && change > read.at.cursor) {
                index.ahead.add(id)
                continue
            }
            if (change != null) {
                remove(index.workspaceId, id)
                index.untold = true
            }
        }
        index.pending.remove(id)
        index.ids.remove(id)
    }
    index.heard.clear()
    index.deleted.clear()
    for ((id, change) in read.handed) behind(id, change)
}

/*
 * The rows a session handed, each after its folder, opened through the ledger from this phone's copy. One that won't open (no
 * key for its folder yet), or that another vault's pull has moved on, stays out until it does. Ended before the last one,
 * all of them are handed again.
 */
private fun Vault.openArea(index: AreaIndex, handed: Map<String, ULong>) {
    try {
        for (part in handed.entries.chunked(500)) {
            if (!stands(index)) throw FamilyIndexStale()
            val kept = familyMirror.bodies(index.workspaceId, part.map { it.key })
            for ((id, change) in part) runCatching {
                val body = kept[id]?.takeIf { it.first == change }?.second ?: throw FamilyIndexStale()
                familyMirror.row(body).also { open(it) }
            }
                .onSuccess { row ->
                    val added = index.ids.put(row.id, row.workspaceId) == null
                    index.tombstones.remove(row.id)
                    if (index.pending.remove(row.id) || added) index.untold = true
                }
                .onFailure { index.pending.add(id) }
        }
    } catch (error: Throwable) {
        index.feed.reopen(handed.keys.toList())
        throw error
    }
}

/* What a family folder holds, in the Trash and inside it too: the rows open here as they are now, and those that aren't. */
internal class AreaHeld(val open: List<Opened>, val shut: List<NodeView>)

/*
 * The folder as the server has it: its feed read to the end now, by a pull that began under an accepted check of the family.
 * Never what was only kept. Null when it can't be said.
 */
internal fun Vault.areaHeld(workspaceId: String, groupId: String): AreaHeld? = synchronized(areaIndexLock) {
    val index = areaNow(workspaceId, groupId)
    if (!stands(index) || index.check == null) return null
    val (open, shut) = listOf(Standing.LIVE, Standing.TRASHED, Standing.IN_TRASH, Standing.WAITING).flatMap(index.feed::all)
        .partition { nodes.row(index.workspaceId, it) != null && !waits(index, it) }
    val kept = familyMirror.bodies(index.workspaceId, shut)
    AreaHeld(
        open.map { nodes.row(index.workspaceId, it) ?: return null },
        shut.map { id -> kept[id]?.let { familyMirror.row(it.second) } ?: return null },
    )
}

/* The live rows of a folder that came and don't open here. One another vault's pull has moved on is only on its way. */
internal fun Vault.unopened(index: AreaIndex): List<NodeView> {
    val changes = index.pending.mapNotNull { id -> index.feed.place(id)?.takeIf { it.standing == Standing.LIVE }?.let { id to it.changeSeq } }.toMap()
    return familyMirror.bodies(index.workspaceId, changes.keys).mapNotNull { (id, kept) ->
        kept.second.takeIf { kept.first == changes[id] }?.let { runCatching { familyMirror.row(it) }.getOrNull() }
    }
}

/*
 * Whether what is held of a row says how it was before: the feed has it newer, not opened here. A write from here may have moved it
 * on since. One this index didn't open (a listing did, and its folder is missing or gone in the feed) is compared with the feed
 * each time.
 */
internal fun Vault.waits(index: AreaIndex, id: String): Boolean {
    val waiting = id in index.pending
    if (!waiting && index.ids.containsKey(id)) return false
    val held = item(index.workspaceId, id)?.node?.changeSeq?.toULong()
    if (!waiting && held == null) return false
    val now = index.feed.place(id) ?: return waiting
    return (held ?: 0uL) < now.changeSeq
}

/* Whether where a family folder's row is can't be told from what is held: it, or a folder above it, is newer in the feed. */
fun Vault.unplaced(workspaceId: String, id: String): Boolean {
    val index = areaIndexes[workspaceId.lowercase()]?.takeIf(::stands) ?: return false
    var at: String? = id
    var steps = 0
    while (at != null && steps++ < 256) {
        if (waits(index, at)) return true
        at = item(workspaceId, at)?.node?.parentId
    }
    return false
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
    standing()
    val out = ArrayList<Opened>()
    for (index in areaIndexes.values) {
        if (!stands(index)) continue
        val live = HashMap<String, Boolean>()
        fun row(id: String): Opened? = index.ids[id]?.let { item(it, id) }
        fun isLive(id: String, depth: Int = 0): Boolean = live[id] ?: run {
            val waits = waits(index, id)
            val now = if (waits) index.feed.place(id) else null
            val node = row(id)?.node
            val here = if (waits) now?.standing == Standing.LIVE || now?.standing == Standing.IN_TRASH else node != null && node.trashedAt == null
            val parent = if (now != null) now.parent else node?.parentId
            val value = here && depth < 256 && (parent == null || isLive(parent, depth + 1))
            value.also { live[id] = it }
        }
        for (id in index.ids.keys) if (isLive(id) && !waits(index, id)) row(id)?.let(out::add)
    }
    return out
}

/* The family folders (lowercase workspaces) an index answers for now: what their rows are is the index's word. */
fun Vault.indexedAreas(): Set<String> = standing().let { areaIndexes }.filterValues { stands(it) }.keys.toSet()

/*
 * Whether each of these family folders was read to its feed's head after an accepted check, by a pass that asked after
 * `since`, and none of them has `id`: not as a row that didn't open, nor as one whose folder isn't here.
 */
fun Vault.areasRead(workspaces: Collection<String>, id: String, since: Long): Boolean = workspaces.all { ws ->
    areaIndexes[ws.lowercase()]?.let { index ->
        stands(index) && index.asked?.let { it - since >= 0 } == true && index.feed.place(id) == null
    } == true
}

/* A family folder row's parent, as its feed has it. */
internal fun Vault.areaParent(id: String): String? {
    for (index in areaIndexes.values) index.ids[id]?.let { ws -> return if (waits(index, id)) index.feed.place(id)?.parent else item(ws, id)?.node?.parentId }
    return null
}

/*
 * Where a family folder's row is, top down: the folder's own name, then each folder below it down to the row's own
 * folder. Null for a row no index holds, or under a folder whose name now isn't known here.
 */
fun Vault.areaPath(item: Opened): List<String>? {
    val index = areaIndexes[item.node.workspaceId.lowercase()]?.takeIf { stands(it) && it.ids.containsKey(item.id) } ?: return null
    val names = ArrayList<String>()
    var parent = item.node.parentId
    var steps = 0
    while (parent != null && steps++ < 256) {
        val folder = index.ids[parent]?.takeIf { !waits(index, parent!!) }?.let { item(it, parent!!) } ?: return null
        names.add(0, folder.name)
        parent = folder.node.parentId
    }
    return names
}

/* The family a family folder's row belongs to, as its index was built for. */
fun Vault.areaGroup(item: Opened): String? = areaIndexes[item.node.workspaceId.lowercase()]?.takeIf { stands(it) && it.ids.containsKey(item.id) }?.groupId
