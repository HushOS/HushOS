package com.hushos.app.ui.drive

import androidx.work.WorkInfo
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.UploadOutput
import java.util.UUID

/*
 * The rows of new files on the transfer queue (DriveState.adding), kept by the model for the account signed in now and
 * dropped with it: never rebuilt from what the panel shows or WorkManager still holds, so clearing the panel or a prune
 * takes none away. A row is made at the job's first look, whatever that finds (a fast job seen first as landed too), learns
 * its node from the job (its output once landed, its progress before), and goes on a failure or a cancel, or once the
 * drive accounts for the file it made (DriveViewModel.settleLanded). A job's row, once gone, is never made again.
 */
internal class PendingUploads {
    private class Entry(var row: PendingRow, val workspace: String?, var landed: Boolean)

    /* One landed row: its job, the row, and the workspace of the folder it went into (null when unknown here). */
    data class Landed(val job: UUID, val row: PendingRow, val workspace: String?)

    private val entries = LinkedHashMap<UUID, Entry>()
    private val retired = HashSet<UUID>()

    val rows: List<PendingRow> get() = entries.values.map { it.row }

    fun clear() {
        entries.clear()
        retired.clear()
    }

    /*
     * This account's queue as it is now (`infos`, its own jobs only). Returns the rows it retired: a job that failed or was
     * cancelled, or one gone from the queue without being seen to land (pruned, swept), which can land no more here.
     */
    fun follow(infos: List<WorkInfo>, name: (WorkInfo) -> String, workspaceOf: (String) -> String?): List<PendingRow> {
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
            // The landed node is the job's answer; a run's progress may name an earlier attempt's node.
            val node = info.outputData.getString(UploadOutput.NODE) ?: info.progress.getString(UploadOutput.NODE)
            val landed = info.state == WorkInfo.State.SUCCEEDED
            val held = entries[info.id]
            if (held == null) {
                entries[info.id] = Entry(PendingRow("upload:${info.id}", into, name(info), folder = false, node = node), workspaceOf(into), landed)
            } else {
                if (node != null && node != held.row.node) held.row = held.row.copy(node = node)
                if (landed) held.landed = true
            }
        }
        for (job in entries.keys.toList()) if (job !in seen && entries[job]?.landed == false) retire(job)?.let(gone::add)
        return gone
    }

    fun retire(job: UUID): PendingRow? {
        retired.add(job)
        return entries.remove(job)?.row
    }

    fun landed(): List<Landed> = entries.filter { it.value.landed }.map { (job, entry) -> Landed(job, entry.row, entry.workspace) }
}
