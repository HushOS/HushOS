package com.hushos.app.data.transfers

import com.hushos.app.data.TransferQueue
import kotlinx.coroutines.flow.update
import java.io.File
import java.net.URLDecoder
import java.net.URLEncoder

/*
 * A queued transfer that failed, as the app keeps it: not WorkManager's job record,
 * which it prunes after about a day, but the app's own, beside the account's other
 * files (AccountStore wipes it with them). It holds what the row shows and what Retry
 * needs: for an upload, the copy staged in the app's storage (which stays readable
 * across days and reboots), the folder and the file it replaces; for a keep, the item.
 */
data class FailedTransfer(
    val id: String, val kind: String, val name: String, val reason: String, val at: Long,
    val file: String? = null, val mime: String? = null, val folder: String? = null, val replacing: String? = null,
    val node: String? = null, val isFolder: Boolean = false, val shareRoot: String? = null,
    /* An upload into a family folder: its family and workspace, so a retry opens the family in its job and a removal ends it. */
    val family: String? = null, val familyWorkspace: String? = null,
    /* The upload ledger's key its reservations are kept under (Reservations): the first job's id, carried by every Retry. */
    val ledger: String? = null,
    /* A file's slot of saves another app made (WriteBacks): its Retry sends whatever the slot holds then. */
    val slot: String? = null,
    /*
     * A save another app made that couldn't be kept in its slot (a full disk, say): the file it would replace (WriteBacks'
     * Target, as JSON), its edit kept at `file`. Its Retry keeps it in the slot again, then sends it.
     */
    val stage: String? = null,
    /* The version of `replacing` the person chose to replace: a Retry replaces that one and no newer. */
    val replacingVersion: String? = null,
) {
    /* Whose reservations this row's upload holds: its ledger key, or its own id for a job that carried none. */
    val ledgerKey: String get() = ledger ?: id

    companion object {
        /*
         * The row for a job WorkManager failed that the app has no row of (a failure from before it kept its own record): what
         * the job's output and tags still say, its family and ledger key included, so its Retry opens the family (never the
         * account's own path) and a removal of that family finds it.
         */
        fun fromWork(info: androidx.work.WorkInfo, name: String): FailedTransfer {
            val tag = { prefix: String -> info.tags.firstOrNull { it.startsWith(prefix) }?.removePrefix(prefix) }
            val out = info.outputData
            return FailedTransfer(info.id.toString(), tag("kind:") ?: TransferQueue.UPLOAD, name, out.getString("message") ?: "The transfer failed.",
                System.currentTimeMillis(), out.getString("file") ?: tag("file:"), out.getString("mime"), out.getString("folder"), out.getString("replacing"),
                tag("node:"), "folder" in info.tags, out.getString("share"),
                family = out.getString("family") ?: tag("family:"), familyWorkspace = out.getString("familyWorkspace"), ledger = out.getString("ledger") ?: tag("ledger:"),
                slot = out.getString("slot") ?: tag(WriteBacks.SLOT), replacingVersion = out.getString("replacingVersion"))
        }
    }

    /* An upload whose staged copy is gone can't be sent again: the row says to pick it again. */
    fun sourceGone(): Boolean = kind == TransferQueue.UPLOAD && (file == null || if (stage != null) !File(file).isFile else
        // A file's failed save: gone once its slot holds no save (Retry sends whatever the slot holds, its own or newer).
        if (slot != null) !WriteBacks.hasPending(File(file).parentFile, slot) else !File(file).exists())
}

/* The record on disk: one transfer per line, each field percent-encoded, so no format library is needed. */
class FailedTransfers(private val store: File) {
    fun all(): List<FailedTransfer> = runCatching { store.readLines() }.getOrDefault(emptyList()).mapNotNull(::decode)

    /* A failure to keep on the list; the same id again replaces it. */
    fun record(transfer: FailedTransfer) = write(all().filter { it.id != transfer.id } + transfer)

    /* Retried, made room for (and so sent again), or removed: off the list. */
    fun forget(id: String) {
        val list = all()
        if (list.any { it.id == id }) write(list.filter { it.id != id })
    }

    fun has(id: String) = all().any { it.id == id }

    /* Every row `matches` picks goes (a landed slot's obsolete failures). */
    fun forgetWhere(matches: (FailedTransfer) -> Boolean) {
        val list = all()
        if (list.any(matches)) write(list.filterNot(matches))
    }

    @Synchronized
    private fun write(list: List<FailedTransfer>) {
        beforeWrite?.invoke()
        store.parentFile?.mkdirs()
        if (list.isEmpty()) store.delete() else store.writeText(list.joinToString("\n", transform = ::encode))
    }

    private fun encode(t: FailedTransfer) = listOf(
        t.id, t.kind, t.name, t.reason, t.at.toString(), t.file, t.mime, t.folder, t.replacing, t.node, t.isFolder.toString(), t.shareRoot,
        t.family, t.familyWorkspace, t.ledger, t.slot, t.stage, t.replacingVersion,
    ).joinToString("\t") { if (it == null) "-" else "=" + URLEncoder.encode(it, "UTF-8") }

    private fun decode(line: String): FailedTransfer? = runCatching {
        val f = line.split("\t").map { if (it == "-") null else URLDecoder.decode(it.removePrefix("="), "UTF-8") }
        FailedTransfer(f[0]!!, f[1]!!, f[2]!!, f[3]!!, f[4]!!.toLong(), f[5], f[6], f[7], f[8], f[9], f[10] == "true", f[11], f.getOrNull(12), f.getOrNull(13), f.getOrNull(14),
            f.getOrNull(15), f.getOrNull(16), f.getOrNull(17))
    }.getOrNull()

    companion object {
        /* Tests: runs before the record is written (a full disk refusing it). */
        @Volatile internal var beforeWrite: (() -> Unit)? = null

        /* Beside the account's other files under filesDir; AccountStore lists it so it goes with them. */
        const val FILE = "transfers-failed.tsv"

        fun of(context: android.content.Context) = FailedTransfers(File(context.filesDir, FILE))

        /*
         * Moved once the list changed outside the panel's own actions (a family's uploads ended, from the app's sync or a
         * job), after every record is written: the panel reads the list again (DriveViewModel.watchQueue). WorkManager's
         * updates alone miss a family whose only uploads had failed already (their jobs pruned).
         */
        private val changed = kotlinx.coroutines.flow.MutableStateFlow(0L)
        val changes: kotlinx.coroutines.flow.StateFlow<Long> = changed
        fun changed() = changed.update { it + 1 }
    }
}
