package com.hushos.app.data.families

import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.ENVELOPE_SUITE
import com.hushos.app.data.drive.NewerFormat
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.vault.KeptSpares
import com.hushos.app.data.vault.RotationWork
import com.hushos.app.data.vault.RotationWorkNode
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.WalkLook
import com.hushos.app.data.vault.WorkCursor
import com.hushos.app.data.vault.WriteIntent
import com.hushos.app.data.vault.deferChildren
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.familyTarget
import com.hushos.app.data.vault.history
import com.hushos.app.data.vault.isWhole
import com.hushos.app.data.vault.lastTry
import com.hushos.app.data.vault.requireFamilyEpoch
import com.hushos.app.data.vault.rotatingVersion
import com.hushos.app.data.vault.rotationParts
import com.hushos.app.data.vault.sayWhoClosesKeys
import com.hushos.app.data.vault.setOwnItemAside
import com.hushos.app.data.vault.takeLooks
import com.hushos.app.data.vault.unopened
import com.hushos.app.data.vault.updateFinishes
import com.hushos.app.data.vault.wire
import com.hushos.app.data.vault.writing
import com.hushos.core.AgainAt
import com.hushos.core.CarriedNode
import com.hushos.core.CoreException
import com.hushos.core.ItemAt
import com.hushos.core.KeptKeys
import com.hushos.core.NodeKind
import com.hushos.core.ReplacedName
import com.hushos.core.RotatedNode
import com.hushos.core.RotatedRecord
import com.hushos.core.RotatingNode
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.locks.ReentrantLock

/*
 * A member's side of a removal (docs/groups-mobile-plan.md, Android 4; the web's lib/groups/walks.ts and the family case of
 * packages/drive's runRotation): the key change a member list started in a family folder walked to its end on this phone,
 * through the area ledger's `rotate_node`, by whoever in the family gets there first. Run in the foreground while the app
 * shows the family, and as WorkManager work (FamilyWalkWork) so it finishes with the app closed.
 */

/* A run of a family folder's key change, as a walk is given it (the web's WalkTarget). `changeSeq`: the folder's change number then. */
data class WalkTarget(val workspaceId: String, val rotationId: String?, val nodeId: String, val targetEpoch: ULong, val changeSeq: Long? = null) {
    internal val run get() = "$workspaceId:$nodeId@$targetEpoch".lowercase()
}

/*
 * Whether this phone has its own reason to walk the run route 25 names in a folder (the web's ownReasonToWalk): a roster
 * rotation of the folder (the member list moved it to a new key and re-keyed its top folder at the walk's target), which
 * the phone saw for itself, since the top folder opened here under the folder's latest key with that very key epoch. Any
 * other run the server names (a holder's Drive walk of a subtree, or one made up) is never walked on the server's word.
 */
fun ownReasonToWalk(area: FamilyArea): Boolean {
    val rotation = area.rotation ?: return false
    val root = area.root ?: return false
    return area.opened && area.rootListed && rotation.nodeId.equals(root.id, ignoreCase = true) && rotation.targetEpoch == root.keyEpoch
}

/* The run this phone walks in `area`, or null when it has no reason of its own to. */
fun FamilyArea.walkTarget(): WalkTarget? =
    rotation?.takeIf { ownReasonToWalk(this) }?.let { WalkTarget(workspaceId, it.id, it.nodeId, it.targetEpoch, changeSeq) }

/*
 * What a walk did with the shares and links it met (docs/family-sharing-design.md 3, "What the walker reports"): carried
 * under the new keys (their record verified and on the folder's list), ended (anything else), and how many carried records
 * are by people no longer in the family that this device couldn't check against a list it saw before.
 */
data class CarryTally(val carried: Int = 0, val ended: Int = 0, val fromRemoved: Int = 0, val listUnreadable: Boolean = false) {
    operator fun plus(other: CarryTally) = CarryTally(carried + other.carried, ended + other.ended, fromRemoved + other.fromRemoved,
        listUnreadable || other.listUnreadable)

    companion object {
        /*
         * One node's: what the core carried, less the links it couldn't seal again (`unsealableLinks`: their secret no longer
         * opens), which end with the node's old key and are counted ended, never kept. `unsealedFromRemoved`: how many of
         * those the core counted in `fromRemoved` (unsealedFromRemoved), which names survivors only.
         */
        fun of(node: com.hushos.core.CarriedNode, unsealedFromRemoved: Int = 0): CarryTally {
            val unsealable = node.node.unsealableLinks.toSet()
            val carried = node.carried.count { it !in unsealable }
            return CarryTally(carried, node.ended.size + (node.carried.size - carried), node.fromRemoved.toInt() - unsealedFromRemoved,
                listUnreadable = node.ended.any { it.reason == com.hushos.core.CarryReason.LIST_UNREADABLE || it.reason == com.hushos.core.CarryReason.LIST_MISMATCH })
        }

        /* A batch's, counting only the nodes the server applied: one it refused keeps its old key, and its grants with it. */
        fun applied(tallies: Map<String, CarryTally>, kept: Set<String>): CarryTally =
            tallies.filterKeys { it in kept }.values.fold(CarryTally()) { sum, each -> sum + each }
    }
    val any: Boolean get() = carried > 0 || ended > 0

    /* The report's words: "{N} shares kept.", the removed people's, "{K} shares ended." */
    fun lines(): List<String> = buildList {
        add("$carried ${if (carried == 1) "share" else "shares"} kept.")
        if (fromRemoved == 1) add("1 was made by someone no longer in the family. Check it in Shared outside the family.")
        else if (fromRemoved > 1) add("$fromRemoved were made by people no longer in the family. Check them in Shared outside the family.")
        if (ended > 0) add("$ended ${if (ended == 1) "share" else "shares"} ended.")
        if (listUnreadable) add(LIST_UNREADABLE_WORDS)
    }
}

/* The report's line when the folder's list of shares didn't read or check (CarryReason LIST_UNREADABLE, LIST_MISMATCH). */
const val LIST_UNREADABLE_WORDS = "This folder’s sharing couldn’t be checked, so some shares ended."

/* A walk that stopped short of its end, in the web's words for why. */
open class WalkStopped(message: String) : Exception(message)

/*
 * A walk that gave new keys to everything but what the server takes only from a newer version of the app: not walked again by itself
 * until that runs, or something in the folder changed (`leftForUpdate`).
 */
class WalkOutdated : WalkStopped(WALK_OUTDATED)
const val WALK_OUTDATED = "Some keys haven’t changed yet. ${Problems.UPDATE_TO_FINISH}"

/*
 * A walk that gave new keys to everything but items with a share or link, which wait for the folder's list of shares to be
 * written again (the web's RotationWaitsError): no failure, nothing of it ended, tried again in two minutes with no attempt
 * counted. `here`: this device can write it, but someone else's writes kept coming first.
 */
class WalkWaits(val here: Boolean) : WalkStopped(if (here) LIST_WAITS_HERE else LIST_WAITS)

/*
 * A walk a change has to finish before it lands (a removal): walked as any, and where it ends waiting for the folder's list,
 * walked again ending what the list can't vouch for rather than waiting (the web's `endUnvouched`).
 */
fun FamilySync.walkToFinish(groupId: String, target: WalkTarget): WalkEnd = try {
    walk(groupId, target)
} catch (_: WalkWaits) {
    walk(groupId, target, endUnvouched = true)
}

/* How a walk ended: walked to its end here, or ended by another device meanwhile (route 25 no longer runs it). */
enum class WalkEnd { WALKED, ENDED_ELSEWHERE }

/*
 * One walk of a folder at a time in this process (the web's per-folder lock): the app's, the Files app's and a WorkManager
 * job's vaults share the process, and two walks of one folder would each make fresh keys for the same nodes. A second
 * walk waits, then finds the run finished (route 25, or the work's `done`).
 */
object FamilyWalkLocks {
    private val locks = ConcurrentHashMap<String, ReentrantLock>()

    /* Whether no walk of the folder holds its lock now (tests). */
    internal fun free(workspaceId: String): Boolean = locks[workspaceId.lowercase()]?.isLocked != true

    fun <T> hold(workspaceId: String, body: () -> T): T {
        val lock = locks.getOrPut(workspaceId.lowercase()) { ReentrantLock() }
        lock.lock()
        try { return body() } finally { lock.unlock() }
    }
}

/*
 * The window a walk's batch holds fresh keys pending in this process's ledgers, per folder: the core's wrap_key_for
 * prefers a pending key for a parent at its epoch (it is what the walk's own children are wrapped under), so a write that
 * made a new node or re-wrapped a moved one meanwhile could seal it under a key the server refuses (another device won
 * that parent). Writes derive their keys only outside it (Vault.newNodeKey, the move's re-wrap), after the batch's keys
 * were committed or dropped. Process-wide: the app's, the Files app's and the jobs' vaults share the process; a ledger
 * in another process holds none of these pending keys.
 */
object FamilyKeyLocks {
    private val locks = ConcurrentHashMap<String, ReentrantLock>()

    /* Whether nothing holds the folder's lock now (tests). */
    internal fun free(workspaceId: String): Boolean = locks[workspaceId.lowercase()]?.isLocked != true

    fun <T> hold(workspaceId: String, body: () -> T): T {
        val lock = locks.getOrPut(workspaceId.lowercase()) { ReentrantLock() }
        lock.lock()
        try { return body() } finally { lock.unlock() }
    }
}

/* Whether route 25 still names the run as the folder's running one (the web's stillRunning). A folder not listed runs nothing of ours. */
fun stillRunning(spaces: Map<String, List<SpaceArea>>, groupId: String, run: WalkTarget): Boolean {
    val area = spaces[groupId.lowercase()].orEmpty().firstOrNull { it.workspaceId.equals(run.workspaceId, ignoreCase = true) } ?: return false
    val rotation = area.rotation ?: return false
    return if (run.rotationId != null) rotation.id == run.rotationId else rotation.nodeId.equals(run.nodeId, ignoreCase = true) && rotation.targetEpoch == run.targetEpoch
}

/*
 * The walks of this sync that ended waiting for a folder's list of shares (WalkWaits), for two minutes: a pass that runs by
 * itself (the background work, the items due at each family check) doesn't scan the folder again before then, as the screen
 * doesn't (FamiliesModel.startWalks). In this process only: with the app closed the hourly check always looks.
 */
internal class ListWaits(var now: () -> Long = android.os.SystemClock::elapsedRealtime) {
    private val until = ConcurrentHashMap<String, Pair<Long, Boolean>>()
    fun waited(target: WalkTarget, wait: WalkWaits) { until[target.run] = now() + LIST_WAIT_MS to wait.here }
    /* The wait still running, or null: it is over, or there was none. */
    fun of(target: WalkTarget): WalkWaits? = until[target.run]?.takeIf { now() < it.first }?.let { WalkWaits(it.second) }
}

/* Whether only a newer version of the app finishes `target`: a walk here ended so, and nothing in the folder changed since. */
fun FamilySync.leftForUpdate(target: WalkTarget): Boolean = target.changeSeq != null && outdatedWalks[target.run] == target.changeSeq

/* How long a walk whose shared items wait for a family folder's list of shares is left before it is walked again by itself. */
const val LIST_WAIT_MS = 2 * 60_000L

/*
 * Walks a run to its end (the web's walkToEnd), one walk of the folder at a time: a run route 25 no longer names (another
 * device finished it while this one waited, or a 404 from its work) is ended elsewhere, never failed; a 404 while it still
 * runs is the walk failing. `byItself`: nobody asked for this one, so one that just ended waiting for the folder's list still
 * waits, and one left for an update is left, with nothing asked of the server (ListWaits, leftForUpdate).
 */
fun FamilySync.walk(groupId: String, target: WalkTarget, progress: (Int) -> Unit = {}, checkStop: () -> Unit = {},
    carried: (CarryTally) -> Unit = {}, endUnvouched: Boolean = false, byItself: Boolean = false): WalkEnd = try {
    FamilyWalkLocks.hold(target.workspaceId) {
        checkStop()
        if (byItself) listWaits.of(target)?.let { throw it }
        if (byItself && leftForUpdate(target)) throw WalkOutdated()
        if (!stillRunning(api.spaces(), groupId, target)) return@hold WalkEnd.ENDED_ELSEWHERE
        try {
            vault.walkFamilyFolder(target, progress, checkStop, carried, endUnvouched)
            WalkEnd.WALKED
        } catch (waits: WalkWaits) {
            listWaits.waited(target, waits)
            throw waits
        } catch (outdated: WalkOutdated) {
            target.changeSeq?.let { outdatedWalks[target.run] = it }
            throw outdated
        } catch (error: NotFound) {
            if (!stillRunning(api.spaces(), groupId, target)) WalkEnd.ENDED_ELSEWHERE else throw error
        }
    }
} finally {
    // However far it got, the folder's keys moved: a pass's folder listing from before it is asked for again.
    chainLanded()
}

/*
 * The walk itself (packages/drive's runRotation for a family folder): the server hands out the work parents first; each
 * node goes through the ledger's `rotate_node` (a fresh key wrapped under its parent at the target, its records re-keyed
 * raw under it and signed with this account's key, or a node already at the target re-wrapped), and the batch is sent.
 * A family write like any other: decided at its entry (`familyTarget`, recorded for the final gate), every send through
 * `DriveApi.beforeWrite`'s final gate, and refused once the folder was let go of since it began. The fresh keys become the
 * nodes' own (`rotate_commit`) only for what the server applied; whatever stops a batch drops the rest (`rotate_drop`),
 * so a retry walks those nodes again rather than finding them pending. A process killed mid-batch held its pending keys
 * in memory only: the next walk is given the same nodes and sends them again under keys of its own. The number of nodes
 * this walk re-keyed. What doesn't open is looked at between two batches, on a holder's device (Looks.kt); `setAside` hears that
 * the change's own item was set aside, as nothing opens it.
 */
/* How the core's NOT_CARRIED begins. */
private const val NOT_CARRIED = "This item was added under a key the key change replaces"

/*
 * `checkStop` throws once the walk's job was stopped (WorkManager's window, the network lost: JobStopped): checked between
 * batches and between pages of a parent's lookup, never with a batch's keys pending, so a stop leaves no folder locked and
 * every fresh key committed (what the server took) or dropped.
 */
internal fun Vault.walkFamilyFolder(target: WalkTarget, progress: (Int) -> Unit = {}, checkStop: () -> Unit = {},
    carried: (CarryTally) -> Unit = {}, endUnvouched: Boolean = false, setAside: () -> Unit = {}): Int = writing {
    val ws = target.workspaceId
    val rootId = target.nodeId
    val epoch = target.targetEpoch
    // Decided once, at entry, as every family write is: the ledger's own folder, writable now.
    if (!familyTarget(ws)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
    val began = WriteIntent.epoch(ws) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
    val keys = identityKeys()
    val seed = keys.signingSeed
    // What the folder's shares and links are carried by (its list, the rosters, this device's mark), read once, when the
    // first node with any comes: a list that doesn't verify stops the walk in the core's words, carrying nothing.
    val groupId = familyOf(ws)
    var walkCarry: WalkCarry? = null
    // This device's mark as the walk begins: what every batch is judged by (familyCarryFor).
    val startMark = familyShares.read(api.session.userId, ws).mark
    // An unreadable list's replacement, written once per walk after the server took a node the carry judged.
    var replaced = false
    // While the folder's list waits to be written again, its items with a share or link wait (ListWait).
    val listWait = ListWait()
    fun carryFor(): com.hushos.core.FamilyCarry? = walkCarry?.carry ?: listWait.carry(this, ws, groupId, startMark, endUnvouched)?.also { walkCarry = it }?.carry
    var tally = CarryTally()
    // The top folder's own listing through the ledger: what its children are wrapped under, at the target.
    // The run's top, listed through the ledger when it is a folder (what its children are wrapped under, at the target); a
    // file (an item's own re-key) has nothing to list, and its children route refuses. Its kind as held here, else as the
    // rotation work serves it; a top applied already (a resumed walk) and not held is listed when it lists.
    when (item(ws, rootId)?.isFolder ?: api.rotationWork(ws, rootId, null).nodes.firstOrNull { it.node.id.equals(rootId, ignoreCase = true) }?.node?.isFolder) {
        // One whose own row or name doesn't open here is re-keyed with what its former keys open: the folders above it, opened
        // with the parents of the work's nodes, are all it needs. Stopping at it would leave the change running, and no other
        // of the folder's could begin.
        false -> {}
        else -> try {
            listChildren(rootId, ws)
        } catch (error: Exception) {
            if (error is NotAuthenticated || error is SessionEnded || error is Unreachable) throw error
        }
    }
    var done = 0
    // The same as a personal change's: a page the server took none of is gone past too, never asked for again from the start, which
    // would hide everything after it.
    var cursor = WorkCursor()
    WalkLook(ws, rootId, epoch).use { look ->
    KeptSpares().use { spares ->
    // A node the ledger would not carry into the new tree (only a manager clears it), and one with shares or links.
    var notCarried = false
    var shared = false
    // What this pass over the work couldn't re-key (a node the ledger refuses, one in a later format) and what is below it:
    // gone past, so the rest of the folder gets its keys however many of those lead the work, and tried again next pass.
    val refusedNow = HashSet<String>()
    var newer = false
    fun stop(): Nothing =
        throw listWait.stop(shared || notCarried) ?: if (updateFinishes(look)) WalkOutdated() else if (newer && !shared && !notCarried) NewerFormat() else WalkStopped(
            when {
                shared -> "An item in this family folder has shares or links the key change can’t judge, so its keys weren’t changed. The key change can finish once they’re ended."
                notCarried -> "One item in this folder can’t take the new keys. A manager can move it to Trash and delete it forever, then the key change finishes."
                else -> "The rotation could not finish. Try again."
            },
        )
    // Nothing more can take new keys: the change's own item set aside where a folder above it is why, else the walk can't finish.
    fun passed() { if (setOwnItemAside(look)) cursor = WorkCursor() else stop() }
    while (true) {
        checkStop()
        requireFamilyEpoch(ws, began)
        // Each batch judges by the folder's list as it is once its page of work is fetched (the first's too), read when its
        // first node with a share or link comes: one listed while the walk runs is carried, never ended as not listed.
        walkCarry = null
        listWait.batch()
        // Folders given a key again go by themselves, the one above first: until the server has it, whatever is further down is
        // listed through a folder that opens for nobody. And before the work is asked for: such a folder has its
        // key before the change may end.
        val giving = deferChildren(look.extra)
        val work = if (giving.isEmpty()) api.rotationWork(ws, rootId, cursor.after ?: look.walk.fromTheTop()) else RotationWork(epoch, giving, null, done = false)
        if (work.done) break
        // Another run than the one this walk was given (a newer key change): left to the sync that names it.
        if (work.targetEpoch != epoch) throw WalkStopped("The rotation could not finish. Try again.")
        if (work.nodes.isEmpty()) {
            if (cursor.after == null && look.walk.fromTheTop() != null) {
                if (!lastTry(look, checkStop)) stop()
                cursor = WorkCursor()
                refusedNow.clear()
                continue
            }
            if (!cursor.next(work, applied = 0, settled = false)) passed()
            continue
        }
        if (work.nodes.any { !it.node.workspaceId.equals(ws, ignoreCase = true) }) throw ApiError(502, "HushOS answered with nodes of another drive.")
        for (entry in work.nodes) if (entry.node.envelopeSuite != ENVELOPE_SUITE) { refusedNow.add(entry.node.id); newer = true }
        // Parents not opened at the target here (a resumed walk, a deep folder): listing a parent opens it through the
        // ledger, and mid-rotation its previous key too.
        val inBatch = work.nodes.map { it.node.id }.toSet()
        for (parentId in work.nodes.mapNotNull { it.node.parentId }.toSet()) {
            if (parentId in inBatch || parentId in refusedNow || (areaLedger.nodeKey(ws, parentId)?.epoch ?: 0uL) >= epoch) continue
            val served = openWalkParent(ws, parentId, checkStop)
            // Its folder is what doesn't open, though this phone may still hold the key it had before. The top's own folder has its old key all along.
            val held = areaLedger.nodeKey(ws, parentId)?.epoch
            val below = work.nodes.any { it.node.parentId == parentId && !it.node.id.equals(rootId, ignoreCase = true) }
            // It opens, and the server hasn't taken its new key: what is in it waits with it.
            if (below && held != null && served != null && served < epoch) { refusedNow.add(parentId); continue }
            if (below && (held == null || held < epoch)) look.owes(parentId) else if (held == null) look.shut(parentId)
        }
        // Only nodes whose parent's key at the target is the server's already: never one beside its parent in the same
        // batch. The server applies each node on its own, so another device walking the same run can win the parent
        // (ours `stale`) while ours wins the child (`ok`), which would leave the child sealed under a key nobody kept.
        // The children wait for a later batch, once the parent's key is confirmed (committed here, or listed as the
        // other device's).
        val sending = deferChildren(work.nodes).filter { it.node.id !in refusedNow && it.node.parentId !in refusedNow }
        val made = ArrayList<String>()
        val kept = HashSet<String>()
        // Those of them that something of what a member's batch replaced goes back of.
        val goingBack = HashMap<String, ItemAt>()
        // Those a past key of which couldn't be opened here, or the key of an earlier version found.
        val missing = HashSet<String>()
        // What each node made here carried and ended: counted once the server applied it.
        val tallies = HashMap<String, CarryTally>()
        var sent = false
        // Files' past keys go with them: who may close one there, as this device knows them by now.
        if (sending.any { it.past != null }) sayWhoClosesKeys(ws, keys)
        // Something didn't open, and what is kept of it hasn't been read: read below, with none of this batch's keys pending.
        var wanted = false
        // From the first fresh key made to the last one committed or dropped, no write of this process derives a key in
        // the folder (FamilyKeyLocks): the ledger hands its pending keys to children it wraps, and a write's child under a
        // key the server then refuses would be unreadable.
        FamilyKeyLocks.hold(ws) {
        try {
            val batch = JSONArray()
            for (entry in sending) {
                val id = entry.node.id
                val bare = entry.shares.isEmpty() && entry.links.isEmpty()
                // Its shares and links whole, with their records: only the verified, listed ones are sealed again.
                // While the folder's list waits to be written again, the item waits with it, and what is below it.
                val judge = if (bare) null else carryFor() ?: run { refusedNow.add(id); null } ?: continue
                // Wrapped under its folder's key as this phone holds it: at the target, or above it for a folder given a key again, or
                // made while the change ran; the top's under its own folder's, which may have had new keys since.
                val folder = entry.node.parentId?.let { areaLedger.nodeKey(ws, it)?.epoch } ?: 0uL
                val under = maxOf(if (id.equals(rootId, ignoreCase = true)) entry.node.parentKeyEpoch else epoch, folder)
                val looked = look.parts(entry.node)
                val again = look.walk.again(id)
                // A past no honest server sends: the file waits, never sealed again without it.
                val history = entry.past?.let { entry.history(it) ?: run { refusedNow.add(id); null } ?: continue }
                val node = rotating(entry, under, ws, whole = !bare).let { it.copy(parts = looked?.parts, history = history, changeSeq = it.changeSeq?.takeIf { at -> look.walk.putsBack(id, at) }) }
                    .let { if (again != null) it.takingAgain(again, entry) else it }
                var refused: CoreException? = null
                // Opened, and only by a key its folder once had: whoever had that could have put it there.
                var plantable = false
                /* Its keys made, opened by itself or with `kept` too; null when it didn't open. */
                fun rotate(kept: KeptKeys?): CarriedNode? = try {
                    when {
                        kept != null -> areaLedger.rotateNodeWithKept(ws, node, epoch, keys, judge, kept)
                        judge != null -> areaLedger.rotateNodeCarrying(ws, node, epoch, keys, judge)
                        else -> CarriedNode(areaLedger.rotateNode(ws, node, epoch, seed), emptyList(), emptyList(), 0u)
                    }
                } catch (error: CoreException) {
                    if (error.message.orEmpty().startsWith(NOT_CARRIED)) plantable = true
                    refused = error
                    null
                }
                // One looked at goes by what the look found, with the keys it read.
                var best = looked?.keys
                var rotated = best?.let(::rotate)
                if (rotated == null) {
                    best = null
                    rotated = rotate(null)
                    // It doesn't open: looked at with everything kept for it, after this batch.
                    if (rotated == null && refused is CoreException.Sealed && look.failed(entry.node)) continue
                }
                // Neither the item nor a link of it is broken before every key it and its folder have had was tried (Kept.kt): the
                // server ends a link for good that is sent as one that can't be sealed again.
                // As a past key of a file, and the key of an earlier version of it.
                if (rotated == null || rotated.node.unopened > 0) {
                    fun drop() { if (rotated != null) areaLedger.rotateDrop(ws, listOf(id)) }
                    val kept = if (rotated == null) spares.around(entry.node) else spares.of(entry.node)
                    if (kept == null) { drop(); wanted = true; continue }
                    var fewest = rotated?.node?.unopened ?: Int.MAX_VALUE
                    for (page in kept) {
                        drop()
                        rotated = rotate(page)
                        val left = rotated?.node?.unopened ?: continue
                        if (left < fewest) { best = page; fewest = left }
                        if (left == 0) break
                    }
                    // Opened by one of the drive's pages, a link of it still shut: its own page before that is taken for the end of it.
                    if (fewest in 1..<Int.MAX_VALUE && spares.of(entry.node) == null) { drop(); wanted = true; continue }
                    // None opened all of it: the one that left the least, made again.
                    if (fewest in 1..<Int.MAX_VALUE) { drop(); rotated = rotate(best) }
                }
                if (rotated == null) {
                    if (plantable) notCarried = true
                    if (refused?.message.orEmpty().startsWith("This item has shares or links")) shared = true
                    refusedNow.add(id)
                    continue
                }
                made.add(id)
                if (!bare) tallies[id] = CarryTally.of(rotated, unsealedFromRemoved(rotated, entry.links, groupId?.let(::acceptedChainOf)?.roster(), startMark))
                val metadata = rotated.node.metadata
                if (!rotated.node.rewrap && metadata?.carried != true && metadata?.signature == null && metadata?.rekey == null) throw WalkStopped("The rotation could not sign what it sealed. Try again.")
                val at = node.changeSeq
                if (at != null && (rotated.node.metadataFromReplaced != null || rotated.node.pastFromReplaced || rotated.node.versions.any { it.fromReplaced })) goingBack[id] = ItemAt(id, at)
                if (rotated.node.ring?.isWhole() == false) missing.add(id)
                batch.put(wire(entry.node, rotated.node, under, node.againAt))
            }
            if (batch.length() > 0) {
                // The walk's own count first (its folder let go of since it began), then the final gate on the way out.
                synchronized(familyCopiesLock) { requireWriteStands(ws) }
                sent = true
                // Sent in parts by size, in order; what one part applied is kept even if a later part fails.
                for (part in rotationParts(ws, batch, rotationPartBytes)) {
                    val outcomes = api.rotateNodes(ws, rootId, part)
                    // One that was to go back goes on without: sent so again, it would be refused again.
                    val without = look.walk.backRefused(outcomes.filter { it.second != "ok" && it.second != "already" }.mapNotNull { goingBack[it.first] }).toSet()
                    if (outcomes.any { it.second == "bad-signature" && it.first !in without }) throw ApiError(400, "This wasn’t signed by your keys. Sign in again and retry.")
                    look.answered(outcomes.filter { it.first !in without }, sending, missing)
                    outcomes.filter { it.second == "ok" || it.second == "already" }.forEach { kept.add(it.first) }
                }
                look.walk.landed(kept.toList())
            }
        } finally {
            // The keys made become the nodes' own only for what the server applied; every other one is dropped, so a retry
            // walks those nodes again instead of finding them pending.
            areaLedger.rotateCommit(ws, made.filter { it in kept })
            areaLedger.rotateDrop(ws, made.filter { it !in kept })
            // Rows served at the old keys are read again through the ledger; a send whose answer never came may have landed.
            if (sent) for (id in made) nodes.forget(ws, id)
        }
        }
        done += kept.size
        tally += CarryTally.applied(tallies, kept)
        // The server took a node the carry judged: this device has now read the folder's list it judged by, so its mark
        // moves on as a check's would (a device that only walks never checks), kept only after that confirmation.
        val judged = walkCarry?.takeIf { tallies.keys.any { it in kept } }
        listWait.batched(walkCarry != null)
        if (judged != null && listWait.unvouched) {
            // Judged as a list that doesn't read by a walk that can't wait: the list is left as it is.
        } else if (judged != null && judged.carry.unreadable()) {
            // Its grants all ended with these nodes: a fresh empty list in its place, once (a failure is the next walk's).
            if (!replaced) replaced = runCatching { replaceUnreadableList(ws, judged) }.onFailure { if (it is NotAuthenticated) throw it }.getOrDefault(false)
        } else judged?.mark?.let { familyShares.keepMark(api.session.userId, ws, it) }
        if (tally.any) carried(tally)
        progress(done)
        if (giving.isNotEmpty()) {
            // They are no work, so nothing else would come back to one the server didn't take: kept while what is kept for it is still
            // to be read, and otherwise looked at again.
            val (landed, refused) = giving.partition { it.node.id in kept }
            look.extra.removeAll(landed)
            if (!wanted) {
                look.extra.removeAll(refused)
                look.walk.notGiven(refused.map { it.node.id })
            }
        }
        // What didn't open is looked at with everything kept for it. A way through, and the work is read again from its top.
        if (look.walk.wanted() && takeLooks(look, checkStop)) {
            cursor = WorkCursor()
            refusedNow.clear()
            shared = false
            notCarried = false
            continue
        }
        if (wanted) {
            // The same page again, with what is kept to open it with.
            spares.load(this, ws, rootId)
            continue
        }
        if (giving.isNotEmpty()) continue
        for (entry in work.nodes) if (entry.node.parentId in refusedNow) refusedNow.add(entry.node.id)
        val goesOn = cursor.next(work, kept.size, settled = work.nodes.all { it.node.id in kept || it.node.id in refusedNow })
        // From the start again, parents first: what was refused is tried once more.
        if (cursor.after == null) refusedNow.clear()
        if (!goesOn) passed()
    }
    }
    if (look.ownAside) setAside()
    }
    done
}

/*
 * A parent of the work's nodes opened through the ledger as the server serves it now (its key at the target, if another
 * device re-keyed it, or this one before a stop). Listing it opens it. Anything in or under a trashed folder the children
 * route refuses (409 `trashed`), and only folders with a `trashedAt` of their own are in the trash listing, so its row and
 * every row above it up to one the ledger already holds at the epoch it is served at come from the folder's change feed
 * (state from cursor 0: every live, trashed or nested row once), and are opened from the top down. A row that won't open
 * leaves its children to wait. Answers the epoch of its key as the server has it; null where that couldn't be had.
 */
internal fun Vault.openWalkParent(ws: String, parentId: String, checkStop: () -> Unit = {}): ULong? {
    try {
        val page = api.children(parentId, ws, null)
        if (page.folder.workspaceId != ws || page.folder.id != parentId) throw ApiError(502, "HushOS answered with a different folder.")
        openFolder(page, ws)
        // The row's own number: one that doesn't open leaves the key held before.
        return page.folder.keyEpoch
    } catch (error: Exception) {
        if (error is NotAuthenticated || error is SessionEnded || error is Unreachable) throw error
    }
    val rows = HashMap<String, NodeView>()
    // The parent, then each folder above it, until one whose own parent the ledger holds at the epoch it is wrapped under;
    // null while a row of that line is still to come.
    fun chain(): List<NodeView>? {
        val out = ArrayList<NodeView>()
        var at: String = parentId
        while (out.size < 4096) {
            val row = rows[at.lowercase()] ?: return null
            out.add(row)
            val above = row.parentId?.takeIf { !it.equals(ws, ignoreCase = true) } ?: return out
            if (areaLedger.nodeKey(ws, above)?.epoch == row.parentKeyEpoch) return out
            at = above
        }
        return out
    }
    // The feed followed to its end, however long, stopping as soon as the whole line is in: a bound would leave a parent
    // past it out of reach on every retry, which would start from cursor 0 again.
    var cursor = 0
    var found: List<NodeView>? = null
    while (found == null) {
        checkStop()
        val feed = try {
            api.changes(ws, cursor)
        } catch (error: Exception) {
            if (error is NotAuthenticated || error is SessionEnded || error is Unreachable) throw error
            return null
        }
        for (change in feed.changes) change.node?.takeIf { it.workspaceId.equals(ws, ignoreCase = true) }?.let { rows[it.id.lowercase()] = it }
        found = chain()
        if (!feed.hasMore || feed.nextCursor <= cursor) break
        cursor = feed.nextCursor
    }
    for (row in (found ?: chain()).orEmpty().asReversed()) runCatching { open(row, replace = true) }
    return rows[parentId.lowercase()]?.keyEpoch
}

/*
 * A node of the work as the ledger's walk takes it, wrapped under its folder's key at the epoch `under`. `whole`: its shares and
 * links as served with their records (a walk that carries them), not by id alone (which the core refuses in a family folder
 * whenever there is any).
 */
internal fun rotating(entry: RotationWorkNode, under: ULong, ws: String, whole: Boolean = false): RotatingNode {
    val node = entry.node
    val raw = runCatching { JSONObject(node.rawJson) }.getOrNull()
    fun bytes(value: String) = runCatching { base64urlDecode(value) }.getOrDefault(ByteArray(0))
    return RotatingNode(
        node.id, node.parentId ?: ws, under, node.keyEpoch, node.parentKeyEpoch,
        bytes(node.keyEnvelope), if (node.isFolder) NodeKind.FOLDER else NodeKind.FILE, node.metadataVersion, bytes(node.metadataEnvelope),
        node.metadataSigner?.id, FamilySync.signature(node.metadataSignature), FamilySync.rekey(raw?.optJSONObject("metadataRekey")),
        entry.versions.map(::rotatingVersion),
        entry.shares.map { it.optString("id") }, entry.links.map { it.optString("id") },
        if (whole) entry.shares.mapNotNull(::rotatingShare) else emptyList(),
        if (whole) entry.links.map(::rotatingLink) else emptyList(),
        metadataUnopened = node.metadataUnopened,
        // By which the core knows the row it was to put something back of.
        changeSeq = node.changeSeq?.toULong(),
    )
}

/* Given a key again, as this change gave it a dead one: from the envelope it had before that, or as it is where a kept key opens it. */
private fun RotatingNode.takingAgain(again: AgainAt, entry: RotationWorkNode): RotatingNode {
    val before = entry.node.previousKey
    val history = history?.copy(fromBefore = again.before)
    if (!again.before || before == null) return copy(againAt = again.epoch, history = history)
    fun bytes(value: String) = runCatching { base64urlDecode(value) }.getOrDefault(ByteArray(0))
    return copy(againAt = again.epoch, history = history, keyEnvelope = bytes(before.envelope), keyEpoch = before.epoch, wrappedParentKeyEpoch = before.parentEpoch,
        nameBefore = entry.nameBefore?.let { name ->
            ReplacedName(name.getLong("metadataVersion").toULong(), bytes(name.getString("metadataEnvelope")), name.optJSONObject("metadataSigner")?.optString("id")?.ifEmpty { null },
                FamilySync.signature(name.opt("metadataSignature").takeIf { !name.isNull("metadataSignature") }), FamilySync.rekey(name.optJSONObject("metadataRekey")))
        })
}

/*
 * Of the links a node's carry couldn't seal again, those the core counted in `fromRemoved`, by its rule (carry_shares): the
 * maker is no longer active on the member list, and the newest list `mark` holds from before they left has no records.
 */
internal fun unsealedFromRemoved(node: com.hushos.core.CarriedNode, links: List<JSONObject>, head: com.hushos.core.Roster?, mark: com.hushos.core.FamilySharesMark?): Int {
    if (node.fromRemoved == 0u || head == null) return 0
    val unsealed = node.node.unsealableLinks.toSet() intersect node.carried.toSet()
    return links.count { link ->
        if (link.optString("id") !in unsealed) return@count false
        // Carried, so its record verified: what it says of its maker is theirs.
        val maker = shareRecordOf(link.optJSONObject("record"))?.let { runCatching { com.hushos.core.shareRecordParse(it.statement).granterUserId }.getOrNull() }
        val entry = head.members.firstOrNull { it.userId == maker } ?: return@count false
        entry.status != com.hushos.core.MemberStatus.ACTIVE && mark?.seen.orEmpty().filter { it.rosterVersion < entry.sinceVersion }.maxByOrNull { it.rosterVersion }?.records == null
    }
}

/* A served share as a walk judges it: its grantee's keys as served (its record binds them; anything else is ended). */
private fun rotatingShare(share: JSONObject): com.hushos.core.RotatingShare? {
    val grantee = share.optJSONObject("grantee")
    val x25519 = grantee?.optString("encryptionPublicKey")?.ifEmpty { null }?.let { runCatching { base64urlDecode(it) }.getOrNull() } ?: ByteArray(0)
    val kem = grantee?.takeIf { it.has("kemPublicKey") && !it.isNull("kemPublicKey") }?.optString("kemPublicKey")?.let { runCatching { base64urlDecode(it) }.getOrNull() }
    val id = share.optString("id").ifEmpty { return null }
    return com.hushos.core.RotatingShare(id, share.optString("granteeUserId"), x25519, kem,
        grantee?.optLong("keyVersion")?.takeIf { it >= 1 }?.toULong(),
        shareRecordOf(share.optJSONObject("record")))
}

/* A served link as a walk judges it: the owner's sealed copy of its secret and its maker's record. */
private fun rotatingLink(link: JSONObject): com.hushos.core.RotatingLink =
    com.hushos.core.RotatingLink(link.optString("id"), link.optBoolean("hasPassword"),
        link.takeIf { !it.isNull("secretEnvelope") }?.optString("secretEnvelope")?.ifEmpty { null }?.let { runCatching { base64urlDecode(it) }.getOrNull() },
        link.takeIf { it.has("kdfVersion") && !it.isNull("kdfVersion") }?.optInt("kdfVersion")?.toUInt(),
        shareRecordOf(link.optJSONObject("record")))

/* One node of the batch as the server's rotation takes it (rotatedNodeSchema): its key, and its records re-keyed or none. */
private fun wire(node: NodeView, rotated: RotatedNode, under: ULong, again: ULong?): JSONObject {
    fun rekey(record: RotatedRecord) = record.rekey?.let { JSONObject().put("originKeyEnvelope", base64urlEncode(it.originKeyEnvelope)).put("signature", base64urlEncode(it.signature)) }
    val out = JSONObject().put("id", node.id).put("changeSeq", node.changeSeq ?: 0)
        .put("parentKeyEpoch", under.toLong()).put("keyEnvelope", base64urlEncode(rotated.keyEnvelope))
    val metadata = rotated.metadata
    if (rotated.rewrap || metadata == null) return out.put("rotated", JSONObject.NULL)
    // What nothing opens goes along as it is: the server keeps it, with its writer's signature.
    fun sealed(record: RotatedRecord): Any = if (record.carried) JSONObject.NULL else base64urlEncode(record.envelope)
    val records = JSONObject().put("metadataEnvelope", sealed(metadata))
        .put("metadataSignature", metadata.signature?.let(::base64urlEncode) ?: JSONObject.NULL).put("metadataRekey", rekey(metadata) ?: JSONObject.NULL)
    if (metadata.dropOrigin) records.put("metadataDropOrigin", true)
    rotated.metadataFromKept?.let { records.put("metadataFromKept", it.toLong()) }
    rotated.metadataFromReplaced?.let { records.put("metadataFromReplaced", it.toLong()) }
    if (rotated.hold) records.put("hold", true)
    again?.let { records.put("againAt", it.toLong()) }
    rotated.prevKeyEnvelope?.let { records.put("prevKeyEnvelope", base64urlEncode(it)) }
    rotated.ring?.let { records.put("ring", it.wire()) }
    records.put("versions", JSONArray(rotated.versions.map { version ->
        JSONObject().put("id", version.versionId).put("contentKeyEnvelope", sealed(version.record))
            .put("signature", version.record.signature?.let(::base64urlEncode) ?: JSONObject.NULL).put("rekey", rekey(version.record) ?: JSONObject.NULL)
            .apply {
                if (version.record.dropOrigin) put("dropOrigin", true)
                if (version.fromReplaced) put("fromReplaced", true)
            }
    }))
    // The shares and links carried, sealed again under the fresh key; a link whose secret no longer opens, to end. What
    // the core left out ends when the node moves to its new key.
    return out.put("rotated", records
        // With the walker's re-seal of the old key, which the server keeps where the walker isn't the share's granter.
        .put("shares", JSONArray(rotated.shares.map { share ->
            JSONObject().put("id", share.id).put("shareEnvelope", base64urlEncode(share.shareEnvelope))
                .apply { share.prevShareEnvelope?.let { put("prevShareEnvelope", base64urlEncode(it)) } }
        }))
        .put("links", JSONArray(rotated.links.map {
            JSONObject().put("id", it.id).put("linkEnvelope", base64urlEncode(it.linkEnvelope)).put("secretEnvelope", base64urlEncode(it.secretEnvelope))
        }))
        .put("unsealableLinks", JSONArray(rotated.unsealableLinks)))
}

/*
 * A walk's view of the folder's list of shares while it waits to be written again (Vault.standingCarry), batch by batch:
 * whether this batch's items with a share or link wait, whether the walk as it stands ends as a wait (`waits`, by whom), and
 * whether the carry ends what the list can't vouch for (`unvouched`, a walk a removal has to finish).
 */
internal class ListWait {
    private var batch: Boolean? = null
    private var waits: Boolean? = null
    var unvouched = false
        private set

    /* A new batch: its list is read again. */
    fun batch() { batch = null }

    /* This batch's carry, read once; null while the list waits (the item waits with it). */
    fun carry(vault: Vault, workspaceId: String, groupId: String?, start: com.hushos.core.FamilySharesMark?, endUnvouched: Boolean): WalkCarry? {
        if (batch != null) return null
        return when (val standing = try {
            vault.standingCarry(workspaceId, groupId ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS), start, endUnvouched)
        } catch (refused: CoreException) {
            // Not one node's refusal: the folder's list itself didn't check, so nothing of it may be carried. Said, not skipped.
            throw WalkStopped(FamilyWords.keyChangeWords(refused.message.orEmpty()))
        }) {
            is CarryStanding.Waits -> { batch = standing.here; null }
            is CarryStanding.Carries -> { unvouched = standing.unvouched; standing.walk }
        }
    }

    /* After a batch: one that waited keeps the walk waiting, one whose list stood (`carried`) ends the wait. */
    fun batched(carried: Boolean) {
        batch?.let { waits = it } ?: run { if (carried) waits = null }
    }

    /* The wait a walk that can go no further ends as, unless something else holds it (`other`: a share it couldn't judge, an item it couldn't carry). */
    fun stop(other: Boolean): WalkWaits? = waits?.takeIf { !other }?.let(::WalkWaits)
}
