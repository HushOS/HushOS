package com.hushos.app.data.vault

import com.hushos.app.data.drive.light
import com.hushos.app.data.drive.missed
import com.hushos.app.data.drive.whole
import android.os.Process
import com.hushos.app.data.drive.NameOrder
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.checkSuite
import com.hushos.app.data.drive.olderThan
import com.hushos.core.BatchOutcome
import com.hushos.core.BatchParent
import com.hushos.core.BatchPrevious
import com.hushos.core.BatchRow
import com.hushos.core.BatchVersion
import com.hushos.core.HeldKeys
import com.hushos.core.HeldPrevious
import com.hushos.core.HeldRotation
import com.hushos.core.OpenBatch
import com.hushos.core.PreviousAfter
import com.hushos.core.PreviousKeys
import com.hushos.core.openBatch

/*
 * Rows of this account's own drive opened in batches across cores (docs/fast-open-design.md, rules 4 and 6): one call into
 * the core (`openBatch`) opens a batch, each row after the row it is under and siblings at once, as `open` would one at a
 * time; this file decides what goes in and files what comes out under the vault's lock, in one pass. Every guard of `open`
 * stays: the envelope suite, the held row it keeps, ids a family row holds, the keys a row opens under (`parentKeyFor`) and
 * keeps (`keepPrevious`), and a folder proven a family's meanwhile. The batch only opens.
 */
object OpenThreads {
    /* What the screen waits for (a folder's chain and children, Recent's rows): every core. */
    const val WANTED = 0
    /* The whole tree behind it: two threads, at background priority, so a launch doesn't cost battery and heat. */
    const val BACKGROUND = 2
}

/* What becomes of each row, decided under the lock before the batch opens; filed in this order. */
private sealed interface RowPlan {
    /* `open` would answer with the row held. */
    data class Held(val row: Opened) : RowPlan
    /* `open` would refuse it before opening anything (a later format, an id a family's row holds). */
    data object Refused : RowPlan
    /* Opened by the batch, at this place in it. */
    data class Batch(val index: Int) : RowPlan
}

private data class Plan(val rows: List<RowPlan>, val batch: OpenBatch)

/*
 * `open(row, replace)` for each row, in this order, in batches: the opened row, or null for one that didn't open, filed as
 * unread (`NodeCache.putUnread`) under the lock in the same pass, never after a later copy of it opened. `forget`:
 * each row's held copy is dropped first, as the catalogue's filing does before it opens one (its key stays). `parallelism`
 * is the most threads the core uses; OpenThreads.BACKGROUND opens at background priority too. Off the main thread.
 */
internal fun Vault.openAll(rows: List<NodeView>, replace: Boolean, forget: Boolean, parallelism: Int): List<Opened?> =
    // A few thousand at a time: the lock is held to plan and file each, never for a whole tree. Each in the open turn, which a
    // rotation holds while it stages and commits keys (Vault.rotate): no key changes under a batch but a listing's or a
    // write's, which bring a newer row with it.
    rows.chunked(BATCH_ROWS).flatMap { some -> synchronized(openTurn) { openRead(some, replace, forget, parallelism) } }

/*
 * With their envelopes read back first, in one go. Of a row that couldn't be, nothing new is known: what is held of it stays as it
 * is, its key too, one never opened is filed as unread, and the next sync asks for it again (`rowsMissed`). A disk that fails is no
 * such row, and ends the sync, which is then done again.
 */
private fun Vault.openRead(rows: List<NodeView>, replace: Boolean, forget: Boolean, parallelism: Int): List<Opened?> {
    val whole = rows.whole(orFail = true)
    val opened = openBatched(whole.filterNotNull(), replace, forget, parallelism).iterator()
    return rows.zip(whole) { row, read ->
        if (read != null) opened.next() else synchronized(this) {
            synchronized(familyCopiesLock) {
                missed(row)
                nodes.row(row.workspaceId, row.id) ?: null.also { nodes.putUnread(row) }
            }
        }
    }
}

/* The most rows a batch opens: as many as the iPhone's feed hands at once. */
private const val BATCH_ROWS = 2_000

private fun Vault.openBatched(rows: List<NodeView>, replace: Boolean, forget: Boolean, parallelism: Int): List<Opened?> {
    val first = synchronized(this) { plan(rows, replace, forget, parallelism) } ?: return oneAtATime(rows, replace, forget)
    // Outside the lock: the screens' own opens and lists go on meanwhile. A batch the core refuses whole (nothing a row
    // carries should make it) opens row by row, as before batches: one row's trouble never fails the rest.
    val outcomes = runCatching {
        if (parallelism == OpenThreads.BACKGROUND) inBackground { openBatch(first.batch) } else openBatch(first.batch)
    }.getOrNull() ?: return oneAtATime(rows, replace, forget)
    whileBatchOpens?.invoke()
    // Under the lock a write's answer is kept under too (`adopt`), so none lands between the check and the filing.
    return synchronized(this) {
        synchronized(familyCopiesLock) {
            // Filed only as opened under what this vault holds now: a listing or a write meanwhile may have opened one of these
            // rows (newer than this copy: kept) or a folder above them. Then opened again here, never under keys since replaced.
            val again = plan(rows, replace, forget, parallelism) ?: return oneAtATime(rows, replace, forget)
            if (again == first) return file(rows, first, outcomes, forget)
            val reopened = runCatching {
                if (parallelism == OpenThreads.BACKGROUND) inBackground { openBatch(again.batch) } else openBatch(again.batch)
            }.getOrNull() ?: return oneAtATime(rows, replace, forget)
            file(rows, again, reopened, forget)
        }
    }
}

/* The calling thread, and the core's threads it starts, at background priority while `work` runs (Android's utility). */
private fun <T> inBackground(work: () -> T): T {
    val before = runCatching { Process.getThreadPriority(Process.myTid()) }.getOrNull() ?: return work()
    Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
    try {
        return work()
    } finally {
        Process.setThreadPriority(before)
    }
}

/*
 * What a batch can't say (a family's rows, a workspace not this account's, one row named twice) or the core refused: `open`
 * itself, row by row, a row newer than this copy kept as the batch keeps it.
 */
private fun Vault.oneAtATime(rows: List<NodeView>, replace: Boolean, forget: Boolean): List<Opened?> = rows.map { row ->
    synchronized(this) {
        val newer = if (forget) nodes.row(row.workspaceId, row.id)?.takeIf { row.olderThan(it.node) } else null
        newer ?: run {
            if (forget) forget(row.workspaceId, row.id)
            runCatching { open(row, replace) }.onFailure { nodes.putUnread(row) }.getOrNull()
        }
    }
}

/*
 * What `open` would do with each row, and the batch for those it would open: each row's parent key is what `parentKeyFor`
 * would find when its turn came, an earlier row of the batch or what this vault holds. Null when a batch can't say it.
 */
private fun Vault.plan(rows: List<NodeView>, replace: Boolean, forget: Boolean, parallelism: Int): Plan? {
    val plans = ArrayList<RowPlan>(rows.size)
    val batchRows = ArrayList<BatchRow>()
    val held = ArrayList<HeldKeys>()
    val holds = HashMap<String, UInt>()
    val inBatch = HashMap<String, Int>()
    for (row in rows) {
        val ws = row.workspaceId
        // A family's rows open through its ledger alone, and `parentKeyFor` answers differently for another account's.
        if (isFamilyWorkspace(ws) || !ws.equals(ownWorkspaceId, ignoreCase = true)) return null
        if (runCatching { checkSuite(row.envelopeSuite) }.isFailure) { plans.add(RowPlan.Refused); continue }
        // `forget` drops what is held for a copy as new or newer; a row newer than this copy (a listing's, a write's) stays,
        // and what is under it opens under its key: a row is never filed over a newer one.
        val kept = nodes.row(ws, row.id)?.let { held -> if (!forget || row.olderThan(held.node)) held else null }
        if (kept != null && (sameRecords(kept.node, row) || row.olderThan(kept.node) || !replace)) { plans.add(RowPlan.Held(kept)); continue }
        if (nodes.workspacesOf(row.id).any { !it.equals(ws, ignoreCase = true) && isFamilyWorkspace(it) }) { plans.add(RowPlan.Refused); continue }
        if (row.id in inBatch) return null
        // What this vault holds for a node, as parentKeyFor reads it: its key, a rotation's key from before, a key change's.
        fun holding(id: String): UInt = holds.getOrPut(id) {
            val rotation = rotatedKeys[ws to id]?.let { HeldRotation(it.epoch, it.previousEpoch, it.previousKey) }
            val previous = nodes.previous(ws, id)?.let { (epoch, key) -> HeldPrevious(epoch, key) }
            held.add(HeldKeys(nodes.key(ws, id), rotation, previous))
            (held.size - 1).toUInt()
        }
        val parentId = row.parentId ?: ws
        val parent = when {
            parentId == ws -> BatchParent.Workspace
            else -> inBatch[parentId]?.let { BatchParent.Row(it.toUInt()) } ?: BatchParent.Held(holding(parentId))
        }
        val own = if (nodes.key(ws, row.id) != null || rotatedKeys[ws to row.id] != null || nodes.previous(ws, row.id) != null) holding(row.id) else null
        val version = row.currentVersion?.takeIf { !row.isFolder }?.let {
            BatchVersion(it.id, it.objectId, it.contentSuite, it.contentKeyEnvelope, it.plaintextSize?.toULongOrNull())
        }
        inBatch[row.id] = batchRows.size
        plans.add(RowPlan.Batch(batchRows.size))
        batchRows.add(BatchRow(
            ws, row.id, row.parentId, row.isFolder, row.keyEpoch, row.parentKeyEpoch, row.keyEnvelope, row.metadataVersion,
            row.metadataEnvelope, version, row.previousKey?.let { BatchPrevious(it.envelope, it.epoch, it.parentEpoch) }, parent, own,
        ))
    }
    return Plan(plans, OpenBatch(workspaceKeyBytes(), held, batchRows, PreviousKeys.Kept, parallelism.toUInt()))
}

/* What the batch opened, kept as `open` keeps a row of this account's own drive, in order. */
private fun Vault.file(rows: List<NodeView>, plan: Plan, outcomes: List<BatchOutcome>, forget: Boolean): List<Opened?> =
    rows.zip(plan.rows).map { (row, step) ->
        if (forget && step !is RowPlan.Held) forget(row.workspaceId, row.id)
        when (step) {
            is RowPlan.Held -> step.row
            RowPlan.Refused -> null.also { nodes.putUnread(row) }
            is RowPlan.Batch -> when (val outcome = outcomes[step.index]) {
                is BatchOutcome.Failed -> null.also { nodes.putUnread(row) }
                is BatchOutcome.Opened -> keepOpened(row, outcome) ?: null.also { nodes.putUnread(row) }
            }
        }
    }

private fun Vault.keepOpened(row: NodeView, outcome: BatchOutcome.Opened): Opened? {
    val result = oneCopy(Opened(row.light(familyState.alike), outcome.metadata.lean(row.isFolder, familyState.alike), outcome.contentSize?.toLong(), hasPicture = outcome.thumbnail)).also(NameOrder::place)
    val before = (outcome.previous as? PreviousAfter.Set)?.let { it.previousEpoch to it.key }
    beforeKept?.invoke(row.workspaceId)
    // Under the lock a family's proof takes: a folder proven a family's since keeps nothing opened under this account's keys.
    synchronized(familyCopiesLock) {
        if (isFamilyWorkspace(row.workspaceId)) return null
        nodes.put(result, outcome.key)
        nodes.keepPrevious(row.workspaceId, row.id, before)
    }
    row.parentId?.let {
        parents[row.id] = it
        if (row.workspaceId == ownWorkspaceId) catalogueParents[row.id] = it
    }
    return result
}
