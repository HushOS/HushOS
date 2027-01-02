package com.hushos.app.data.drive

import com.hushos.app.data.LiveVaults
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Listed
import com.hushos.app.data.vault.OpenThreads
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Recents
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.vault.TrashList
import com.hushos.app.data.vault.UnreadTrash
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.openAll
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.withLock

/*
 * The catalogue, as the web builds one from its mirror: the whole workspace
 * opened in memory, parents first, so folders, recents, trash and search
 * answer without a request. The first build pulls the entire change feed
 * (a feed is state, not a log: every node appears once, as it is now); after
 * that a sync pulls only what changed since the cursor. Shared folders live in
 * other workspaces and keep going to the network. The app's start draws before
 * any of that from the mirror as it stands, opening only what is on screen
 * (openFromDevice); the build then puts the whole tree in its place.
 */
enum class CatalogueState { IDLE, BUILDING, READY, FAILED }

private const val FEED_PAGE = 500

/* This vault's own cursor no longer describes the mirror (cleared since, or mid-refill): its catalogue is built again. */
private class StaleCursor : Exception()

/* What a pull brought, and whether it had to clear the mirror and start over (a `resync`). */
private class Pulled(val changes: List<NodeChange>, val reset: Boolean)

/*
 * Pulls the feed to the head, committing each page to the mirror, and leaves this vault's own cursor (and the mirror
 * generation it belongs to) at the head. The app, the provider and the transfer jobs each hold a Vault over the one
 * mirror. A sync starts from `own`, where this vault's catalogue stands, not the mirror's cursor, which another vault
 * may have moved past changes this catalogue never filed (applying a page twice is harmless: rows are replaced, the
 * cursor only moves forward). That holds only within one generation of a whole mirror: after a clear, or while the
 * refill after one is unfinished (it failed partway), a cursor of its own would move the mirror's past rows it never
 * got back, and every later cold build would leave them out. Then `own` throws StaleCursor and the caller rebuilds,
 * pulling from the mirror's cursor (null), which carries the refill on. Held under the mirror's feed lock throughout.
 */
private fun Vault.pullFeed(workspaceId: String, own: Int?): Pulled = synchronized(mirror.feedLock) {
    val since = mirror.refusals
    val began = ItemsSaid.now()
    val state = mirror.state(workspaceId)
    if (own != null && (state.generation != catalogueGeneration || state.refilling)) throw StaleCursor()
    val arrived = ArrayList<NodeChange>()
    var cursor = own ?: state.cursor
    var refilling = state.refilling
    // A first fill is a refill too: until it reaches the head, the mirror is not a whole tree (openFromDevice, a cold build).
    if (cursor == 0 && !refilling) { mirror.filling(workspaceId); refilling = true }
    var reset = false
    var first = true
    while (true) {
        val page = askingDrive(workspaceId) { api.changes(workspaceId, cursor, FEED_PAGE, mirrored = true) }
        heardKept(workspaceId, page.kept, page.head, page.replaced)
        // `resync` speaks of the cursor a pull starts from (the web client's rule): the later pages of a refill sit below
        // the server's dropped tombstones by nature, and heeding it there would start the refill over for ever.
        if (first && page.resync && cursor > 0) {
            // The cursor predates what the server still remembers: start over from nothing, in a new generation.
            written(workspaceId) { mirror.clear(workspaceId) }
            arrived.clear()
            cursor = 0
            refilling = true
            reset = true
            continue
        }
        // Not once the drive was refused since the page was asked for: it would put back what has just gone.
        written(workspaceId) { mirror.apply(workspaceId, page.changes, page.nextCursor, since) }
        // What came is not in the catalogue yet.
        if (page.changes.isNotEmpty()) catalogueFiled = null
        // In the mirror by now. What an ordinary sync brings stays in full until it is filed; the rest of a long one is read back
        // from there as it is opened. A build reads everything from there: a list of the whole drive beside it would only take room.
        if (own != null) page.changes.mapTo(arrived) { it.copy(node = it.node?.keptBy(mirror.unbound)?.let { row -> if (arrived.size < syncInFull) row else row.light() }) }
        first = false
        cursor = page.nextCursor
        if (!page.hasMore) break
    }
    if (refilling) mirror.refilled(workspaceId)
    settleSaid(workspaceId, cursor.toLong(), began)
    catalogueCursor = cursor
    catalogueGeneration = mirror.state(workspaceId).generation
    cataloguePulled = true
    pulledSince = began
    Pulled(arrived, reset)
}

/* What a page of the feed brought goes into the mirror (`write`): where that fails, no copy of `workspaceId` opens without the server until a pull got to the end. */
private fun Vault.written(workspaceId: String, write: () -> Unit) = try { write() } catch (error: Exception) {
    said.unwritten(workspaceId)
    throw error
}

/* What single answers said since is in the mirror by now, or was taken back. A disk that refuses it leaves it to the next pull. */
internal fun Vault.settleSaid(workspaceId: String, cursor: Long, began: Long) = try { said.settle(workspaceId, cursor, began) } catch (error: android.database.SQLException) {
    android.util.Log.w("HushOSSync", "what was heard stays noted: ${error.javaClass.simpleName}")
}

/*
 * All the feed brought is filed, by a pull begun when `emptyings` said `since`: the catalogue answers for the Trash, unless some of
 * it was emptied meanwhile, or a row that couldn't be read back is still to be filed. It is whole too, also one built while the
 * mirror was still being filled: another vault finished that, and what came after this catalogue's cursor came with the pull.
 */
private fun Vault.filedWhole(since: Int) {
    catalogueWhole = true
    catalogueFiled = Any()
    if (emptyings.get() != since || rowsMissed.isNotEmpty()) catalogueFiled = null
}

/* A row of this drive the feed brought that couldn't be read back to be filed: the next sync asks for it again. */
internal fun Vault.missed(row: NodeView) {
    if (row.workspaceId == ownWorkspaceId) rowsMissed[row.id] = row.light()
}

/*
 * Of the rows earlier syncs missed (`owed`), those this pull brought nothing of, as the mirror has them by now: each the very row that
 * was missed, or one changed since. Never another, an older one it was left with above all: the feed is past the change, and it
 * would be filed for good.
 */
private fun Vault.missedThere(workspaceId: String, owed: Set<String>, brought: List<NodeChange>): List<NodeChange> {
    val ids = owed - brought.mapNotNull { it.node?.id ?: it.nodeId }.toSet()
    if (ids.isEmpty()) return emptyList()
    val there = try { mirror.kept(workspaceId, ids) } catch (_: Exception) { return emptyList() }
    fun isIt(row: NodeView, missed: NodeView) = row.sealed == missed.sealed || (row.changeSeq ?: 0) > (missed.changeSeq ?: 0)
    return there.values.filter { row -> rowsMissed[row.id]?.let { isIt(row, it) } == true }.map { NodeChange("node", it.changeSeq ?: 0, it, null) }
}

/*
 * What even the mirror doesn't have, from the feed again, from before the change that was missed: it writes the mirror's rows afresh
 * too. After what the sync itself brought is filed (`touched`), which is told whatever happens here: a failure leaves these rows
 * to the next sync, or the catalogue to be built again by it. Returns `touched` with what this filed.
 */
private fun Vault.pullMissed(workspaceId: String, owed: Set<String>, touched: Set<String>, emptied: Int): Set<String> {
    val from = (owed.mapNotNull(rowsMissed::get).minOfOrNull { it.changeSeq ?: 0 } ?: return touched) - 1
    if (catalogueState != CatalogueState.READY) return touched
    return try {
        // From nothing it would be a first fill: built again then, as when the mirror started over.
        val again = if (from > 0) try { pullFeed(workspaceId, from) } catch (_: StaleCursor) { null } else null
        touched + if (again == null || again.reset) rebuildCatalogue(workspaceId).orEmpty() else fileOrRebuild(workspaceId, again.changes, emptied)
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated || error is DriveRefused || error is com.hushos.app.data.vault.SessionEnded) throw error
        android.util.Log.w("HushOSSync", "a missed row's question failed: ${error.javaClass.name}")
        touched
    }
}

/* Rows in an order every parent precedes its children; rows whose parent is missing come back separately. */
internal fun parentsFirst(rows: List<NodeView>, known: (String) -> Boolean = { false }): Pair<List<NodeView>, List<NodeView>> {
    val byId = rows.associateBy { it.id }
    val children = HashMap<String, MutableList<NodeView>>()
    val roots = ArrayList<NodeView>()
    val orphans = ArrayList<NodeView>()
    for (row in rows) {
        val parent = row.parentId
        when {
            // A parent already open (a sync's batch sits under the catalogue) starts a chain like a root.
            parent == null || (known(parent) && !byId.containsKey(parent)) -> roots.add(row)
            byId.containsKey(parent) -> children.getOrPut(parent) { ArrayList() }.add(row)
            else -> orphans.add(row)
        }
    }
    val ordered = ArrayList<NodeView>()
    val queue = ArrayDeque(roots)
    while (queue.isNotEmpty()) {
        val node = queue.removeFirst()
        ordered.add(node)
        children[node.id]?.let { queue.addAll(it) }
    }
    return ordered to orphans
}

/*
 * Opens rows into the catalogue (parents first) and files them under their parents (`into`, the catalogue's own map unless
 * a build files a whole tree to put in its place). Only this workspace's rows: the feed is its own. One that doesn't open
 * is filed as unread: its folder lists it as that, and it is tried again with its folder. One opened from the device's
 * copy before the pull (`catalogueEarly`) that the feed left as it was is not opened again.
 */
private fun Vault.file(rows: List<NodeView>, workspaceId: String, into: MutableMap<String, MutableSet<String>> = catalogueChildren) {
    // Where each was found, written to the index on disk once for them all.
    val found = HashMap<String, String>()
    val mine = rows.filter { it.workspaceId == workspaceId }
    val early = mine.filter { row -> row.id in catalogueEarly && nodes.row(workspaceId, row.id)?.node?.sealed == row.sealed }.mapTo(HashSet()) { it.id }
    val before = mine.associate { it.id to parents[it.id] }
    // In place of a row held meanwhile: an early open (`wantFolder`) may put the device's older copy back between the
    // forget and here, and the feed's row must win over it, or the cursor moves past a change never filed. Each is forgotten
    // as it is filed; one held newer than the feed's (a listing's, a write's) stays. The whole tree behind what the screen
    // waits for: in batches, at background priority (Batch.kt).
    val opening = mine.filter { it.id !in early }
    val opened = HashMap<String, Opened>()
    // One that didn't open is filed as unread by openAll, in the same pass.
    for ((row, result) in opening.zip(openAll(opening, replace = true, forget = true, parallelism = OpenThreads.BACKGROUND))) {
        if (result != null) opened[row.id] = result
    }
    // Filed where the row kept says it is: a newer one kept over the feed's copy may be in another folder.
    for (row in mine) (opened[row.id]?.node ?: row).let { kept ->
        val parent = kept.parentId ?: return@let
        // Under the id the row kept holds, not the feed's copy of it.
        catalogueParents[kept.id] = parent
        if (before[kept.id] != parent) found[kept.id] = parent
        into.getOrPut(parent) { ConcurrentHashMap.newKeySet() }.add(kept.id)
    }
    rememberParents(found)
}

/*
 * The device's copy of the tree as the mirror holds it before the feed is pulled: its shape alone (Mirror.Shape), nothing
 * opened and no envelope read; `load` fetches the whole rows of the few that are opened, or says with null that the mirror
 * is no longer the one this shape was read from (cleared meanwhile: a pull that had to start over).
 */
internal class DeviceTree(shapes: List<Mirror.Shape>, private val load: (Collection<String>) -> List<NodeView>?) {
    val byId: Map<String, Mirror.Shape> = shapes.associateBy { it.id }
    val children: Map<String, List<Mirror.Shape>> = shapes.filter { it.parentId != null }.groupBy { it.parentId!! }

    /*
     * The whole rows of these, in this order; one the mirror no longer holds, or that doesn't read, is left out. Null once the
     * mirror was cleared: what it still answers is a part, and a folder listed from it would miss the rest.
     */
    fun rows(ids: Collection<String>): List<NodeView>? {
        val found = load(ids)?.associateBy { it.id } ?: return null
        return ids.mapNotNull { found[it] }
    }

    /* The folders from the top down to `id`, and `id` itself; null when one on the way isn't here (a row the build holds back). */
    fun chain(id: String): List<Mirror.Shape>? {
        val out = ArrayList<Mirror.Shape>()
        var at: String? = id
        while (at != null) {
            val row = byId[at] ?: return null
            if (out.size >= 256) return null
            out.add(row)
            at = row.parentId
        }
        return out.asReversed()
    }

    /*
     * Recent's candidates, newest first by the server's plain updated time (`changedMillis`, unparsed as 0): a row below the
     * top, a folder or a file with a version, with nothing trashed from it up to the top (catalogueAll's rule, as far as
     * the device's copy says). Nothing is opened to pick them.
     */
    fun recentCandidates(): List<Pair<Mirror.Shape, Long>> {
        val live = HashMap<String, Boolean>()
        fun isLive(id: String, depth: Int): Boolean = live[id] ?: run {
            val row = byId[id]
            val value = row != null && !row.trashed && depth < 256 && (row.parentId?.let { isLive(it, depth + 1) } ?: true)
            live[id] = value
            value
        }
        return byId.values.filter { it.parentId != null && (it.isFolder || it.versioned) && isLive(it.id, 0) }
            .map { it to (it.updatedMillis ?: 0L) }.sortedByDescending { it.second }
    }
}

/* Recent's rows picked from the device's copy (`ids`), every candidate updated at or after `from` (null: all of them). */
internal class RecentCut(val ids: Set<String>, val from: Long?)

/*
 * The drive's first rows from the device's own copy, before the feed is pulled (docs/fast-open-design.md, rule 2): the
 * mirror read as it stands, then only `folderId`'s chain and children opened. They answer at once (`catalogueChildren`);
 * Recent's rows follow (`openRecentFromDevice`); the build pulls the feed, opens the rest, and puts the whole tree in their
 * place. Nothing when the device holds no whole tree (a first open, a first fill or refill not finished) or the catalogue
 * is already built. Returns whether it read the device's copy.
 */
fun Vault.openFromDevice(folderId: String): Boolean = earlyLock.withLock {
    if (catalogueState == CatalogueState.READY || catalogueDevice != null) return false
    val ws = workspaceId
    val refusals = mirror.refusals
    val at = mirror.state(ws)
    if (at.cursor == 0 || at.refilling) return false
    val tree = mirror.shapes(ws)?.let { shapes -> DeviceTree(shapes) { ids -> mirror.rowsWith(ws, ids).takeIf { mirror.generation(ws) == at.generation } } }
        // An SQLite without JSON functions: every row read and parsed here instead.
        ?: mirror.rows(ws).associateBy { it.id }.let { rows -> DeviceTree(rows.values.map(Mirror.Shape::of)) { ids -> ids.mapNotNull(rows::get) } }
    catalogueDevice = tree
    earlyUnder = refusals
    earlyOpened = true
    wantFolder(folderId)
    true
}

/*
 * A write refused before anything was sent: what it needed first, the workspace as the server has it now or this drive's
 * feed read to its head, couldn't be had. A ledger or an upload record may take it as definite: nothing reached the server.
 */
class NotCaughtUp(cause: Exception) : Exception(
    if (cause is Unreachable) cause.message else "HushOS is catching up with your files. Try again in a moment.", cause,
)

/* A write's own pull of the feed: what it brings is owed to the next sync's caller, which redraws it, as the screens never heard of it here. */
internal fun Vault.pullForWrite(): Unit? = synchronized(syncLock) { syncOnce()?.forEach { owedTouched[it] = owedStamps.incrementAndGet() } }

/*
 * A write's precondition (every outermost write: Vault.writing, and the batches). The workspace the server confirmed, never
 * only the copy saved on the phone (its grant may be one a key change replaced). And once rows were opened from the
 * device's copy: such a row may carry a key another device has replaced since (a folder re-keyed while this phone was
 * away), and a move, share, link or upload wrapped under it would leave what it touches unreadable for good; the server
 * checks only where a move lands. So the first write waits until this vault's feed has been read to its head and filed (a
 * sync, which waits for a build under way). Rows drawn from the device are for showing until then. Anything short of that
 * is refused as NotCaughtUp, an ended session aside.
 */
internal fun Vault.requireAtHead() {
    if (workspaceConfirmed && (!earlyOpened || earlyAtHead)) return
    try {
        if (!workspaceConfirmed) confirmWorkspace()
        if (earlyOpened && !earlyAtHead) {
            pullForWrite() ?: throw Unreachable()
            earlyAtHead = true
        }
    } catch (error: Exception) {
        if (error is NotAuthenticated || error is NotCaughtUp || error is com.hushos.app.data.vault.SessionEnded) throw error
        // Whatever else stopped it: a session that ended meanwhile is said as that.
        standing()
        throw NotCaughtUp(error)
    }
}

/* The most of Recent's candidates opened from the device's copy before Recent waits for the whole tree instead. */
internal const val RECENT_EARLY_MOST = 2_000

/* How many of Recent's rows open in one turn of the early lock: a folder opened meanwhile waits for one part at most. */
internal const val RECENT_PART = 64

/*
 * Recent's rows from the device's copy without opening the rest (docs/fast-open-design.md, rule 8): the newest candidates
 * by the server's plain updated time, every one tied with the last taken, so collapseRecents walks exactly the start of the
 * whole drive's order. More are taken until that walk fills the list before reaching the cut (`earlyRecents`), or all of
 * them are. A walk that still hasn't filled it past `most` (a folder changed lately holding thousands of what changed just
 * before it) stops there, and Recent waits for the build. Returns whether Recent answers from the device now.
 */
fun Vault.openRecentFromDevice(limit: Int = 60, most: Int = RECENT_EARLY_MOST): Boolean {
    val tree = earlyLock.withLock {
        val tree = catalogueDevice ?: return false
        if (catalogueRecent != null) return true
        tree
    }
    val candidates = tree.recentCandidates()
    var take = limit * 2
    var answers = false
    while (!answers) {
        val cut = if (take >= candidates.size) null else candidates[take - 1].second
        val picked = if (cut == null) candidates else candidates.takeWhile { it.second >= cut }
        if (picked.size > most) break
        // Each with the folders above it, top down: a key opens only under its parent's.
        val rows = LinkedHashSet<String>()
        for ((row, _) in picked) for (step in tree.chain(row.id).orEmpty()) rows.add(step.id)
        // In parts, each in its own turn of the lock: a folder the person opens meanwhile (wantFolder) opens between two
        // parts, never after all of Recent's rows. The build may put the whole tree in place between them: then that answers.
        for (part in (tree.rows(rows) ?: return false).chunked(RECENT_PART)) earlyLock.withLock {
            if (catalogueDevice !== tree) return false
            openEarly(part, workspaceId)
        }
        earlyLock.withLock {
            if (catalogueDevice !== tree) return false
            catalogueRecent = RecentCut(picked.mapTo(HashSet()) { it.first.id }, cut)
            answers = cut == null || earlyRecents(limit, { true }, families = false) != null
            if (!answers) { catalogueRecent = null; take *= 4 }
        }
    }
    return answers
}

/*
 * `folderId`'s chain and children opened from the device's copy ahead of the rest, so it lists before the whole tree has
 * opened (opening another folder puts it first). False when there is no such copy (the catalogue is whole, or was never
 * read from the device), it doesn't hold the folder, or the mirror was cleared since: then it lists as before, from the
 * catalogue or the server.
 */
fun Vault.wantFolder(folderId: String): Boolean = earlyLock.withLock {
    val tree = catalogueDevice ?: return false
    if (folderId in catalogueAnswers) return true
    val chain = tree.chain(folderId)?.takeIf { it.last().isFolder } ?: return false
    openEarly(tree.rows((chain + tree.children[folderId].orEmpty()).map { it.id }) ?: return false, workspaceId)
    catalogueAnswers.add(folderId)
    true
}

/*
 * Rows of the device's copy opened, parents first, and filed under their parents in the catalogue's own map. A row the build
 * already opened from the feed stays as the build has it (open never replaces a held row here).
 */
private fun Vault.openEarly(rows: Collection<NodeView>, workspaceId: String) {
    val found = HashMap<String, String>()
    val fresh = rows.filter { row -> row.workspaceId == workspaceId && catalogueEarly.add(row.id) }
    for (row in fresh) row.parentId?.let { parent -> if (parents[row.id] != parent) found[row.id] = parent }
    // What the screen waits for: on every core (Batch.kt).
    for ((row, opened) in fresh.zip(openAll(fresh, replace = false, forget = false, parallelism = OpenThreads.WANTED))) {
        (opened?.node ?: row).parentId?.let { parent -> catalogueChildren.getOrPut(parent) { ConcurrentHashMap.newKeySet() }.add(row.id) }
    }
    rememberParents(found)
}

/*
 * Of the rows chosen to be replaced in `folderId` (a same-name upload's Replace, chosen from the rows on screen, which may be
 * the device's own from before the feed was read), the ids no longer there as chosen once the feed is read to its head
 * (requireAtHead): moved, renamed, trashed or gone, or one whose newer row is still to be read (`rowsMissed`), so where it is
 * now isn't known. A replacement goes by id, so it would follow the file wherever it went.
 */
fun Vault.notReplaceableIn(folderId: String, chosen: List<Opened>): Set<String> {
    requireAtHead()
    val ws = workspaceId
    return chosen.filter { row ->
        val now = nodes.row(ws, row.id)
        now == null || rowsMissed.containsKey(row.id) || now.node.trashedAt != null || !now.node.parentId.equals(folderId, ignoreCase = true) || now.name != row.name
    }.mapTo(HashSet()) { it.id }
}

/* A folder as this device holds it, its chain and children opened first while the tree isn't whole; null when the catalogue can't answer for it. */
fun Vault.listFromDevice(folderId: String): Listed? {
    if (catalogueState != CatalogueState.READY) wantFolder(folderId)
    return catalogueChildren(folderId)?.let { Listed(it, catalogueUnread(folderId), drive = workspaceId) }
}

/* Whether Recent answers from what this device holds, without the server: the whole catalogue, or Recent's rows opened early. */
fun Vault.recentFromDevice(): Boolean = catalogueState == CatalogueState.READY || catalogueRecent != null

/*
 * Builds the catalogue for this account's workspace; a second call while ready
 * is free. Returns whether the feed was pulled: false when the tree opened from
 * the phone alone because the server was out of reach, or nothing was built.
 */
fun Vault.buildCatalogue(): Boolean = synchronized(syncLock) { unlessRefused { buildCatalogue(atHead = false) }.also { if (it) readAfterAll() } }

/*
 * The feed was read to its head. Files may have asked while a build had failed, and got what could be had: which folders differ is known
 * to nobody, so it asks for all again. Never after a build from the phone alone: that tree may be older than what Files shows.
 */
private fun Vault.readAfterAll() {
    if (!buildFailed) return
    buildFailed = false
    toldFiles.incrementAndGet()
    LiveVaults.readAfterAll?.invoke(this)
}

/*
 * A build or a sync, under `syncLock`. The drive refused meanwhile, whoever heard it (Mirror.refusals): it ends with that
 * refusal, and what it opened or filed after the drive was let go of goes as well.
 */
private fun <T> Vault.unlessRefused(body: () -> T): T {
    val since = mirror.refusals
    try {
        val out = body()
        mirror.refusalSince(since)?.let { throw it }
        return out
    } finally {
        if (mirror.refusals != since) dropDrive()
    }
}

/* `atHead`: the caller's pull just reached the head, so the build files from the mirror as it stands rather than asking again. */
private fun Vault.buildCatalogue(atHead: Boolean): Boolean = synchronized(syncLock) {
    try {
        synchronized(familyState.buildTurn) { buildInTurn(atHead) }
    } catch (error: Throwable) {
        buildFailed = true
        throw error
    }
}

private fun Vault.buildInTurn(atHead: Boolean): Boolean {
    standing()
    if (catalogueState == CatalogueState.READY) return false
    val workspaceId = loadWorkspace().workspaceId
    val refusals = mirror.refusals
    val emptied = emptyings.get()
    catalogueState = CatalogueState.BUILDING
    catalogueFiled = null
    try {
        // One workspace per device: another account's tree is not kept beside this one.
        for (other in mirror.workspaces()) if (other != workspaceId) { mirror.clear(other); mirror.forgetPhotoIndex(other) }
        // No network: the tree already on this phone opens as it was; the next sync catches up.
        val pulled = atHead || try { pullFeed(workspaceId, null); true } catch (error: Unreachable) { if (mirror.cursor(workspaceId) == 0) throw error; false }
        // Where the mirror stands read with its rows, so the cursor this catalogue keeps is the one those rows are at.
        val others = familyState.others(this)
        fun read() = synchronized(mirror.feedLock) {
            val rows = mirror.rows(workspaceId) { oneCopy(it, others) }
            cataloguePurged.addAll(mirror.purged(workspaceId))
            if (pulled) mirror.prunePurged(workspaceId, rows)
            rows to mirror.state(workspaceId)
        }
        var (held, at) = read()
        val (first, orphans) = parentsFirst(held)
        var ordered = first
        if (pulled && missedPage(orphans)) {
            // A row without its parent is a page this device missed: start over once.
            synchronized(mirror.feedLock) { mirror.clear(workspaceId) }
            pullFeed(workspaceId, null)
            read().let { held = it.first; at = it.second }
            ordered = parentsFirst(held).first
        }
        catalogueCursor = at.cursor
        catalogueGeneration = at.generation
        // Filed apart and put in place at the end: a folder that opened early from the device's copy keeps answering meanwhile.
        val filed = HashMap<String, MutableSet<String>>()
        nodes.forgetUnread(workspaceId)
        rowsMissed.clear()
        file(ordered, workspaceId, filed)
        catalogueHeldBack = emptySet()
        holdBack(held, ordered, atHead = pulled && !at.refilling, workspaceId)
        // Built from a whole mirror at the head of the feed: a row this vault still holds that the mirror doesn't, last
        // changed at or before the mirror's cursor, was deleted for good (a refill after a resync carries no tombstones).
        // It goes, marked gone, as its tombstone would have had it; a row newer than the cursor (a write that landed
        // since the pull, or one without a sequence) can't be judged yet and stays.
        if (pulled && !at.refilling) {
            val mirrored = held.mapTo(HashSet()) { it.id }
            for (row in nodes.rowsIn(workspaceId)) if (row.id !in mirrored && row.node.changeSeq?.let { it <= at.cursor } == true) remove(workspaceId, row.id)
        }
        beforeHandoff?.invoke()
        // The whole tree in place of what opened early, each folder in one step, so none lists half its rows.
        // Under the locks a row's change commits under too (`open` the vault's, `adopt` the copies lock, a batch the open turn,
        // in the documented order), so none lands between the parents read below and the index put in place.
        earlyLock.withLock {
            synchronized(openTurn) {
                synchronized(this) {
                    synchronized(familyCopiesLock) {
                        // Opened early from the device's copy and gone from the mirror since: a tombstone this pull applied, the head
                        // reached or not (a pull cut off after a page). Nothing that answers (Recent, search, a folder) keeps it. Under
                        // the lock every early open takes, so none lands between this and the handoff.
                        // And one opened early after the build filed its row (an early open landing late, from a device's copy read
                        // before the pull) is put back as the build has it: the row the build held back stays out, and the row the
                        // build couldn't open stays unread, never the older copy that opened.
                        if (catalogueEarly.isNotEmpty()) {
                            val kept = held.associateBy { it.id }
                            val placed = ordered.mapTo(HashSet()) { it.id }
                            for (id in catalogueEarly) {
                                val row = kept[id]
                                when {
                                    row == null -> if (at.refilling) forget(workspaceId, id) else remove(workspaceId, id)
                                    id !in placed -> forget(workspaceId, id)
                                    // Only an early copy older than the build's is opened again: a row held newer (a listing that re-keyed
                                    // it while the build opened) stays, as the build's batch kept it and opened what is under it under its key.
                                    // One that can't be read back says nothing yet: what opened early stays until the next sync.
                                    nodes.row(workspaceId, id)?.node.let { held -> held?.sealed != row.sealed && (held == null || !row.olderThan(held)) } -> {
                                        val now = row.wholeOrNull()
                                        if (now == null) missed(row) else {
                                            runCatching { open(now, afresh = true) }.onFailure { nodes.putUnread(row) }
                                        }
                                    }
                                }
                            }
                        }
                        // A row moved after its batch was filed (a listing's newer row, a write's answer) is indexed where the row held
                        // now is: the folder it left wouldn't list it, and the one it is in would miss it until the next sync.
                        for ((parent, children) in filed.entries.toList()) for (id in children.toList()) {
                            val now = heldNode(workspaceId, id)?.parentId ?: continue
                            if (now == parent) continue
                            children.remove(id)
                            filed.getOrPut(now) { ConcurrentHashMap.newKeySet() }.add(id)
                            catalogueParents[id] = now
                        }
                        whileHandingOff?.invoke()
                        mirror.refusalSince(refusals)?.let { throw it }
                        for ((parent, children) in filed) catalogueChildren[parent] = children
                        catalogueChildren.keys.retainAll(filed.keys)
                        catalogueUnder = refusals
                        catalogueWhole = !at.refilling
                        catalogueState = CatalogueState.READY
                        // Every row filed from a mirror the feed was read to the head of: writes need not wait any more.
                        if (pulled && !at.refilling) { earlyAtHead = true; filedWhole(emptied) }
                        catalogueDevice = null
                        catalogueAnswers.clear()
                        catalogueEarly.clear()
                        catalogueRecent = null
                    }
                }
            }
        }
        return pulled
    } catch (error: Exception) {
        catalogueState = CatalogueState.FAILED
        throw error
    }
}

/*
 * Pulls what changed since this catalogue's cursor and files it; returns the ids that
 * changed (and the folders they left, entered or were removed from), or null when the
 * server was not asked because the catalogue had to be built first and opened from the
 * phone alone. Files is told of every folder whose children changed.
 */
fun Vault.sync(): Set<String>? = synchronized(syncLock) {
    val touched = syncOnce() ?: return null
    // And what a write's preflight filed that the screens haven't redrawn (requireAtHead): named by every sync until a
    // caller says it has redrawn it (`redrawn`), so a redraw cancelled after the sync answered loses nothing.
    if (owedTouched.isEmpty()) return touched
    return touched + owedTouched.keys
}

/* What a write's preflight filed that the screens haven't redrawn, as it stands now: taken before a sync, and handed to `redrawn`. */
fun Vault.owedNow(): Map<String, Long> = HashMap(owedTouched)

/* The screens redrew what a sync named, `owed` (owedNow, taken before it) among it: owed no more, unless filed again since. */
fun Vault.redrawn(owed: Map<String, Long>) {
    for ((id, stamp) in owed) owedTouched.remove(id, stamp)
}

/* One sync, under `syncLock`: what it filed, as `sync` says, without what a preflight owes. */
private fun Vault.syncOnce(): Set<String>? = unlessRefused { pullAndFile() }.also {
    if (it != null) readAfterAll()
    // The feed says nothing of the backup record, which the photos' keeper asks for again in its own time.
    photos.news.nudge()
}

private fun Vault.pullAndFile(): Set<String>? {
    // Not ready with a catalogue already filed (a rebuild threw, or a sync found rows under a folder it never saw):
    // built again against what was filed, so Files hears what changed, as from any sync. A first build tells nobody,
    // since nothing was listed from it yet.
    if (catalogueState != CatalogueState.READY && (owedFiled != null || catalogueChildren.isNotEmpty())) return rebuildCatalogue(loadWorkspace().workspaceId)
    if (catalogueState != CatalogueState.READY) return if (buildCatalogue()) emptySet() else null
    val workspaceId = loadWorkspace().workspaceId
    // Refused since, as another vault heard, and served again: never gone on with what is from before.
    if (catalogueUnder != mirror.refusals) return rebuildCatalogue(workspaceId)
    val emptied = emptyings.get()
    val pulled = try { pullFeed(workspaceId, catalogueCursor) } catch (stale: StaleCursor) { null }
    // The mirror was cleared (by this pull's resync or another vault's) or is mid-refill: the catalogue starts again from it.
    if (pulled == null || pulled.reset) return rebuildCatalogue(workspaceId)
    val owed = rowsMissed.keys.toSet()
    val changes = missedThere(workspaceId, owed, pulled.changes) + pulled.changes
    if (changes.isEmpty() && owed.isEmpty()) {
        if (catalogueFiled == null) filedWhole(emptied)
        return emptySet()
    }
    return pullMissed(workspaceId, owed, if (changes.isEmpty()) emptySet() else fileOrRebuild(workspaceId, changes, emptied), emptied)
}

/* The cursor is past `changes` already: any of them left unfiled, the catalogue is built again rather than answered from. */
private fun Vault.fileOrRebuild(workspaceId: String, changes: List<NodeChange>, emptied: Int): Set<String> = try {
    val lacked = rowsMissed.isNotEmpty()
    for (change in changes) rowsMissed.remove(change.node?.id ?: change.nodeId ?: continue)
    // The photos stood still while a row was missing (`photoSpace`): a walk may have broken off there.
    fileChanges(workspaceId, changes, emptied).also { if (lacked && rowsMissed.isEmpty()) photos.news.everything() }
} catch (error: Throwable) {
    catalogueState = CatalogueState.IDLE
    throw error
}

/* What a sync's pull, begun at `emptied` (emptyings), brought, filed: the ids that changed, as `sync` says. */
private fun Vault.fileChanges(workspaceId: String, changes: List<NodeChange>, emptied: Int): Set<String> {
    val touched = HashSet<String>()
    // The folders inside one deleted for good: what they list changes with it, and the feed names them only later.
    val inside = HashSet<String>()
    // Each node once, as it is last: one that changed again between two pages of the pull comes twice, and an earlier copy
    // filed beside the later one would keep it in the folder it left, or bring back one deleted since.
    val latest = LinkedHashMap<String, NodeView>()
    for (change in changes) {
        when (change.kind) {
            "node" -> {
                val node = change.node?.takeIf { it.workspaceId == workspaceId } ?: continue
                heldNode(workspaceId, node.id)?.parentId?.let { old -> if (old != node.parentId) { catalogueChildren[old]?.remove(node.id); touched.add(old) } }
                latest[node.id] = node
                touched.add(node.id)
                node.parentId?.let { touched.add(it) }
            }
            "tombstone" -> {
                val id = change.nodeId ?: continue
                latest.remove(id)
                (heldNode(workspaceId, id)?.parentId ?: parents[id])?.let { catalogueChildren[it]?.remove(id); touched.add(it) }
                remove(workspaceId, id)
                cataloguePurged.add(id)
                touched.add(id)
                val open = ArrayDeque(listOf(id))
                while (open.isNotEmpty()) for (child in catalogueChildren[open.removeFirst()].orEmpty()) {
                    if (heldNode(workspaceId, child)?.isFolder == true && inside.add(child)) open.add(child)
                }
            }
        }
    }
    val rows = latest.values.toList()
    // Changed rows may include a folder whose key rotated: its children are re-opened after it.
    val changedIds = rows.map { it.id }.toSet()
    val below = ArrayList<NodeView>()
    val queue = ArrayDeque(rows.map { it.id })
    // Each once: a folder repaired and moved elsewhere may still be filed where it was, and lead round to itself.
    val walked = HashSet<String>()
    while (queue.isNotEmpty()) {
        val id = queue.removeFirst()
        for (child in catalogueChildren[id].orEmpty()) if (child !in changedIds && walked.add(child)) {
            heldNode(workspaceId, child)?.let { below.add(it) }
            queue.add(child)
        }
    }
    val batch = (rows + below).map { it.id }.toSet()
    val (ordered, orphans) = parentsFirst(rows + below) { id -> id !in batch && heldNode(workspaceId, id) != null }
    file(ordered, workspaceId)
    // A folder that rows held back are or wait for (moved out of one deleted for good, or on a later page than what is
    // inside it): those didn't change and come with no pull, so the catalogue is filed again from the mirror, below.
    val cameBack = ordered.any { it.isFolder && it.id in catalogueHeldBack }
    val missed = missedPage(orphans)
    holdBack(rows + below, ordered, atHead = true, workspaceId)
    if (missed) {
        // A row under a folder this device never saw: the next build fills the gap.
        android.util.Log.w("HushOSSync", "sync: ${orphans.size} rows without an open parent")
        catalogueState = CatalogueState.IDLE
    } else if (!cameBack) {
        filedWhole(emptied)
    }
    foldersChanged(FilesRoots.foldersOf(touched, parentOf = { id -> nodes.row(workspaceId, id)?.node?.parentId ?: parents[id] },
        isFile = { id -> nodes.row(workspaceId, id)?.isFolder == false }) + inside)
    // Without asking again: a request failing here would lose what this sync has to tell. A missed page is the next sync's.
    // Unless another vault has cleared the mirror since this pull: then its refill is carried on first.
    if (cameBack && !missed) {
        val whole = mirror.state(workspaceId).let { it.generation == catalogueGeneration && !it.refilling }
        rebuildCatalogue(workspaceId, atHead = whole)?.let(touched::addAll)
    }
    return touched
}

/* The node as this device holds it: opened, or as it was served when it didn't open. */
internal fun Vault.heldNode(workspaceId: String, id: String): NodeView? = nodes.row(workspaceId, id)?.node ?: nodes.unread(workspaceId, id)

/*
 * Rows the mirror keeps and the catalogue can't place: an older row of one, opened where it was before, is not answered
 * either. One in a folder deleted for good, with the feed read to its head (`atHead`), is marked as its tombstone will
 * (Info closes); filed again, the mark goes. One moved out of there into a folder not held here yet is not gone: where it is
 * now is kept, so it is never judged by the deleted folder it left (`isGone`).
 */
private fun Vault.holdBack(rows: List<NodeView>, ordered: List<NodeView>, atHead: Boolean, workspaceId: String) {
    val placed = ordered.mapTo(HashSet()) { it.id }
    val left = rows.filter { it.id !in placed }.associateBy { it.id }
    if (left.isEmpty()) return
    catalogueHeldBack = catalogueHeldBack + left.keys + left.values.mapNotNull { it.parentId }
    for (row in left.values) {
        var missing = row.parentId
        var steps = 0
        while (missing != null && steps++ < 256) missing = (left[missing] ?: break).parentId
        if (atHead && missing != null && missing in cataloguePurged) { remove(workspaceId, row.id); continue }
        forget(workspaceId, row.id)
        if (atHead) { nodes.notGone(workspaceId, row.id); row.parentId?.let { catalogueParents[row.id] = it } }
    }
}

/*
 * The own drive's rows the catalogue doesn't answer with: those that didn't open, and those that wait for a folder that isn't
 * here even after the feed was read afresh. Not what was inside a folder deleted for good.
 */
internal fun Vault.shutRows(): List<NodeView> = nodes.unreadIn(workspaceId) + mirror.rowsWith(workspaceId, catalogueHeldBack).filter {
    heldNode(workspaceId, it.id) == null && !removed(workspaceId, it.id) && !isPurged(it.parentId, workspaceId)
}

/* Whether any of these rows without a parent here is a page this device missed, not what was inside a folder deleted for good. */
private fun Vault.missedPage(orphans: List<NodeView>): Boolean = orphans.any { row -> row.parentId?.let { it !in cataloguePurged } == true }

/*
 * The catalogue built again from the mirror, the refill carried on first, inside a sync: returns what differs from the
 * catalogue it replaces (as a sync's touched set: the nodes, the folders they left and entered), or null when the
 * server was out of reach, and tells Files of those folders. What was filed before is kept (`owedFiled`) until a
 * rebuild succeeds: one that throws leaves the catalogue FAILED, and the sync that builds it next must still compare
 * with it, or the folders that changed meanwhile are never told (that sync's cursor is current by then).
 */
private fun Vault.rebuildCatalogue(workspaceId: String, atHead: Boolean = false): Set<String>? {
    fun filed(): Map<String, Pair<String, Int?>> {
        val out = HashMap<String, Pair<String, Int?>>()
        // One that didn't open has no change number here: opening later, or no longer, is a change.
        for ((parent, children) in catalogueChildren) for (child in children) {
            val row = nodes.row(workspaceId, child)
            if (row != null || nodes.unread(workspaceId, child) != null) out[child] = parent to row?.node?.changeSeq
        }
        return out
    }
    val before = owedFiled ?: filed().also { owedFiled = it }
    catalogueState = CatalogueState.IDLE
    val pulled = buildCatalogue(atHead)
    owedFiled = null
    val after = filed()
    val touched = HashSet<String>()
    for (id in before.keys + after.keys) {
        val was = before[id]
        val now = after[id]
        if (was == now) continue
        touched.add(id)
        was?.let { touched.add(it.first) }
        now?.let { touched.add(it.first) }
    }
    foldersChanged(FilesRoots.foldersOf(touched, parentOf = { id -> after[id]?.first ?: before[id]?.first }, isFile = { id -> nodes.row(workspaceId, id)?.isFolder == false }))
    return if (pulled) touched else null
}

/*
 * This folder's children from the catalogue, or null when the catalogue cannot answer for it: once the whole tree is built,
 * or before that once the folder's chain and children opened from the device's copy (`wantFolder`).
 */
fun Vault.catalogueChildren(folderId: String): List<Opened>? {
    if (catalogueState != CatalogueState.READY && folderId !in catalogueAnswers) return null
    val ws = workspaceId
    // Only this workspace's own folder: an id-only lookup could have found a share's node by the same id.
    nodes.row(ws, folderId) ?: return null
    // Nor one inside a folder confirmed gone, which keeps its rows until its own tombstones: the server says so.
    if (isGone(folderId, ws)) return null
    // Only what still lives here: an id filed under a folder it has since left is not listed in it.
    return catalogueChildren[folderId].orEmpty().mapNotNull { nodes.row(ws, it) }
        .filter { it.node.trashedAt == null && it.node.parentId.equals(folderId, ignoreCase = true) }
        .sortedWith(NameOrder.rows)
}

/* What of a folder `catalogueChildren` answers for didn't open here, as its feed served it. */
internal fun Vault.catalogueUnread(folderId: String): List<NodeView> = catalogueChildren[folderId].orEmpty().mapNotNull { nodes.unread(workspaceId, it) }
    .filter { it.trashedAt == null && it.parentId.equals(folderId, ignoreCase = true) }

/* What of this account's Trash didn't open here. */
internal fun Vault.catalogueUnreadTrash(): List<UnreadTrash> = workspaceId.let { ws ->
    nodes.unreadIn(ws).filter { it.trashedAt != null && !isPurged(it.parentId, ws) }.map { UnreadTrash(it.id, emptySet()) }
}

/*
 * Everything live in this workspace, for Recent and search: not trashed, and no trashed folder
 * above it. Trashing a folder marks only the folder, so what is inside it is ruled out by its
 * ancestors (the web catalogue's rule). So is what was inside a folder confirmed gone (`removed`: deleted for good, or
 * trashed here and not back from the feed yet), which keeps its rows until its own tombstones. A folder only dropped to be
 * read again is climbed past, by where it was last seen. Answers are remembered for the one call.
 */
fun Vault.catalogueAll(): List<Opened> {
    standing()
    if (catalogueState != CatalogueState.READY) return emptyList()
    val ws = workspaceId
    return nodes.rowsIn(ws).filter(liveRule(ws))
}

/* catalogueAll's rule for one row, its answers remembered for as long as the rule is kept. */
internal fun Vault.liveRule(ws: String): (Opened) -> Boolean {
    val live = HashMap<String, Boolean>()
    fun isLive(item: Opened): Boolean = live[item.id] ?: run {
        var value = item.node.trashedAt == null
        // Where a folder was last seen may be older than where the ones held are, and lead back here: no verdict, never a loop.
        live[item.id] = value
        var above = item.node.parentId
        var steps = 0
        while (value && above != null && steps++ < 256) {
            val held = nodes.row(ws, above)
            if (held != null) { value = isLive(held); break }
            // A folder that doesn't open here still says whether it is in the trash, and where it is.
            val shut = nodes.unread(ws, above)
            if (shut?.trashedAt != null || removed(ws, above)) value = false
            above = if (shut != null) shut.parentId else catalogueParents[above]
        }
        value.also { live[item.id] = it }
    }
    return ::isLive
}

/*
 * `families`: the family folders' rows (AreaIndex.kt) join this drive's before anything is collapsed, so one window of the
 * newest changes is taken across all of them by the same rules, never one per drive put side by side.
 */
fun Vault.catalogueRecents(limit: Int, keep: (Opened) -> Boolean = { true }, families: Boolean = false): Recents? {
    if (catalogueState != CatalogueState.READY) return earlyRecents(limit, keep, families)
    val ws = workspaceId
    // Folders included, as the web's Recent and iOS list them; the top folder itself is not a recent item.
    val found = (catalogueAll() + (if (families) areaAll() else emptyList())).filter { it.node.parentId != null && (it.isFolder || it.node.currentVersion != null) }
    return Recents(found, limit, keep) { nodes.row(ws, it)?.node?.parentId ?: (if (families) areaParent(it) else null) }
}

/*
 * Recent from the rows opened early (`pickRecent`), by the same rules as the whole catalogue's: every live row updated at or
 * after the cut is among them, so the newest-first walk collapseRecents makes is the whole drive's up to there. It answers
 * only when that walk filled the list (a cut was made) or saw every row (none was); otherwise null, as before the build.
 */
private fun Vault.earlyRecents(limit: Int, keep: (Opened) -> Boolean, families: Boolean): Recents? {
    val cut = catalogueRecent ?: return null
    val ws = workspaceId
    val reaches = { item: Opened -> cut.from == null || (item.changedMillis ?: 0L) >= cut.from }
    val own = cut.ids.mapNotNull { nodes.row(ws, it) }.filter(liveRule(ws))
    val found = (own + (if (families) areaAll().filter(reaches) else emptyList())).filter { it.node.parentId != null && (it.isFolder || it.node.currentVersion != null) }
    val recents = Recents(found, limit, keep) { nodes.row(ws, it)?.node?.parentId ?: (if (families) areaParent(it) else null) }
    return recents.takeIf { cut.from == null || it.rows.size >= limit }
}

/*
 * Whether this account's folder, or one above it, is confirmed gone (`removed`): a listing that got no answer goes by it.
 * Any answer of the server's comes first, which may know of a restore this phone hasn't heard of.
 */
fun Vault.confirmedGone(folderId: String): Boolean = standing().let { ownWorkspaceId }?.let { isGone(folderId, it) } == true

/* Whether this folder, or one above it, is confirmed gone (`removed`). */
private fun Vault.isGone(folder: String, workspaceId: String): Boolean {
    var above: String? = folder
    var steps = 0
    while (above != null && steps++ < 256) {
        if (removed(workspaceId, above)) return true
        above = nodes.row(workspaceId, above)?.node?.parentId ?: catalogueParents[above]
    }
    return false
}

/* Whether this folder, or one above it, is among those deleted for good. */
private fun Vault.isPurged(folder: String?, workspaceId: String): Boolean {
    var above = folder
    var steps = 0
    while (cataloguePurged.isNotEmpty() && above != null && steps++ < 256) {
        if (above in cataloguePurged) return true
        above = nodes.row(workspaceId, above)?.node?.parentId ?: catalogueParents[above]
    }
    return false
}

/*
 * The Trash as this device's copy has it, for looking at while the server is asked: its rows, and the folders above them,
 * opened ahead of the rest. Nothing of it is restored, deleted or counted before `ownTrash` answered. Null without a whole
 * copy, and for a drive the server refused; one that doesn't open here is `ownTrash`'s to say.
 */
fun Vault.trashFromDevice(): TrashList? {
    val tree = catalogueDevice
    if (tree != null) {
        val rows = LinkedHashSet<String>()
        // One whose folder isn't here can't be opened, nor put back.
        for (row in tree.byId.values) if (row.trashed) for (step in tree.chain(row.id).orEmpty()) rows.add(step.id)
        for (part in (tree.rows(rows) ?: return null).chunked(RECENT_PART)) {
            val stands = earlyLock.withLock { (catalogueDevice === tree).also { if (it) openEarly(part, workspaceId) } }
            // The whole tree is in its place by now, or the drive was let go of.
            if (!stands) break
        }
        earlyLock.withLock { if (catalogueDevice === tree) return TrashList(heldTrash(workspaceId)) }
    }
    return catalogueTrash()?.let { TrashList(it) }
}

/*
 * Trashed rows, newest first, as the server lists them; the id breaks ties so the order holds between loads. One trashed
 * by itself in a folder since deleted for good (`cataloguePurged`, not one only trashed here) can't come back, and isn't
 * listed.
 */
fun Vault.catalogueTrash(): List<TrashItem>? {
    if (catalogueState != CatalogueState.READY) return null
    return heldTrash(workspaceId)
}

private fun Vault.heldTrash(ws: String): List<TrashItem> =
    nodes.rowsIn(ws).filter { it.node.trashedAt != null && !isPurged(it.node.parentId, ws) }
        .sortedWith(compareByDescending<Opened> { it.node.trashedAt }.thenBy { it.id })
        .map { item -> TrashItem(item, item.node.parentId?.let { heldNode(ws, it)?.trashedAt } != null, folderName(item.node.parentId), foldersAbove(item)) }
