package com.hushos.app.ui.drive

import androidx.work.WorkInfo
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.UploadOutput
import java.util.UUID

/*
 * The rows of new files on the transfer queue (DriveState.adding), kept by the model for the account signed in now and
 * dropped with it: never rebuilt from what the panel shows or WorkManager still holds, so clearing the panel or a prune
 * takes none away. A row is made at the job's first look, unless that finds it landed and this process didn't queue it
 * (`queuedHere`): it may have landed days ago and its file be anywhere since, so it counts as gone. A row learns
 * its node from the job (its output once landed, `begun` or its progress before), and goes on a failure or a cancel, or once the
 * drive accounts for the file it made (`accounted`). A job's row, once gone, is never made again.
 *
 * Main thread only, where the queue, the feed and the session's end are all heard.
 */
internal class PendingUploads(private val queuedHere: (UUID) -> Boolean = TransferQueue::queuedHere) {
    /*
     * `landedAt`: when the job was first seen landed (DriveState.stamp), null before. `pulledAt`: when the first pull of the
     * feed asked for after that had answered. A folder's listing begun after it holds the file, or the file isn't there.
     */
    private class Entry(var row: PendingRow, var landedAt: Long? = null, var pulledAt: Long? = null)

    private val entries = LinkedHashMap<UUID, Entry>()
    private val retired = HashSet<UUID>()
    /* The node each job under way last began, whether or not it has its row yet. */
    private val begun = HashMap<UUID, String>()

    val rows: List<PendingRow> get() = entries.values.map { it.row }

    /* Names (folder, name) queued and not yet seen as a row by `follow`, by job. */
    private val claims = HashMap<UUID, Pair<String, String>>()

    fun claim(job: UUID, parent: String, name: String) { claims[job] = parent to name }

    fun release(job: UUID) { claims.remove(job) }

    /* The names of the files on their way into `parent`, by `UploadNames.key`. */
    fun namesInto(parent: String): Set<String> {
        claims.keys.removeAll { it in entries || it in retired }
        return (rows.map { it.parent to it.name } + claims.values).filter { it.first == parent }.mapTo(HashSet()) { com.hushos.app.data.transfers.UploadNames.key(it.second) }
    }

    fun clear() {
        claims.clear()
        entries.clear()
        retired.clear()
        begun.clear()
    }

    /* `job` began `node` (BegunUploads). Whether a row changed. */
    fun began(job: UUID, node: String): Boolean {
        if (job in retired) return false
        begun[job] = node
        val held = entries[job]?.takeIf { it.landedAt == null && it.row.node != node } ?: return false
        held.row = held.row.copy(node = node)
        return true
    }

    /*
     * This account's queue as it is now (`infos`, its own jobs only). Returns the rows it retired: a job that failed or was
     * cancelled, or one gone from the queue without being seen to land (pruned, swept), which can land no more here. `rooms`: those that wait for room.
     */
    fun follow(infos: List<WorkInfo>, name: (WorkInfo) -> String, rooms: Set<UUID> = emptySet()): List<PendingRow> {
        val gone = ArrayList<PendingRow>()
        val seen = HashSet<UUID>()
        for (info in infos) {
            if (TransferQueue.ADDING !in info.tags || info.id in retired) continue
            val into = info.tags.firstOrNull { it.startsWith(TransferQueue.INTO) }?.removePrefix(TransferQueue.INTO) ?: continue
            seen.add(info.id)
            if (info.state == WorkInfo.State.FAILED || info.state == WorkInfo.State.CANCELLED) {
                retire(info.id)?.let(gone::add)
                continue
            }
            if (info.state == WorkInfo.State.SUCCEEDED && info.id !in entries && !queuedHere(info.id)) {
                retired.add(info.id)
                continue
            }
            // The landed node is the job's answer; a run's progress may name an earlier attempt's node.
            val node = info.outputData.getString(UploadOutput.NODE) ?: begun[info.id] ?: info.progress.getString(UploadOutput.NODE)
            val held = entries.getOrPut(info.id) { Entry(PendingRow("upload:${info.id}", into, name(info), folder = false, node = node)) }
            if (node != null && node != held.row.node) held.row = held.row.copy(node = node)
            // As its transfer says it: none of it is under way.
            val making = info.id in rooms && (info.state == WorkInfo.State.ENQUEUED || info.progress.getFloat("fraction", 0f) <= 0f)
            if (making != held.row.makingRoom) held.row = held.row.copy(makingRoom = making)
            if (info.state == WorkInfo.State.SUCCEEDED && held.landedAt == null) held.landedAt = DriveState.stamp()
        }
        for ((job, entry) in entries.toList()) if (job !in seen && entry.landedAt == null) retire(job)?.let(gone::add)
        return gone
    }

    private fun retire(job: UUID): PendingRow? {
        retired.add(job)
        begun.remove(job)
        return entries.remove(job)?.row
    }

    /* A pull of the feed asked for at `asked` (DriveState.stamp) has answered. */
    fun pulled(asked: Long) {
        for (entry in entries.values) if (entry.pulledAt == null && (entry.landedAt ?: continue) < asked) entry.pulledAt = DriveState.stamp()
    }

    /*
     * The landed rows `state` accounts for, retired: their node is drawn in their folder, or that folder's newest answer (a
     * listing, or that it is gone) was asked for after a pull that followed the landing, so a file it doesn't hold was
     * moved, trashed or deleted since, or the row never learned its node; or `refused` says their folder is a family's that
     * isn't admitted here now. A listing that failed, one begun too early, and a folder not listed yet keep the row.
     */
    fun accounted(state: DriveState, refused: (String) -> Boolean): List<PendingRow> =
        entries.filterValues { it.landedAt != null }.filterValues { entry ->
            val (row, pulledAt) = entry.row to entry.pulledAt
            (pulledAt != null && (state.listedSince[row.parent] ?: Long.MIN_VALUE) > pulledAt) ||
                (row.node != null && state.folders[row.parent].orEmpty().any { it.id == row.node }) || refused(row.parent)
        }.keys.mapNotNull(::retire)

    /* The folders drawn that a landed row still waits on though the feed was pulled since: their listing failed, or none was made. */
    fun waitingOn(state: DriveState): Set<String> =
        entries.values.filter { it.pulledAt != null }.map { it.row.parent }.filterTo(HashSet()) { it in state.folders }
}
