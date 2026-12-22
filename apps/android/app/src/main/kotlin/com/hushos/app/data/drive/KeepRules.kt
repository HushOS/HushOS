package com.hushos.app.data.drive

import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.vault.SessionEnded

/*
 * The decisions behind kept folders, apart from storage and the network so a test can
 * hold them: when a file that failed is tried again, what a failure means for the
 * folder's job, what the folder row says, and which kept folders and files lose their share.
 */

/* A file in a kept folder that couldn't be kept: why, how often, and when it is tried next. */
data class KeepFailure(val fileId: String, val folderId: String, val name: String, val reason: String, val attempts: Int, val nextAt: Long,
    /* Whose it is, as the kept folder's record says (Offline.Key). */
    val workspaceId: String? = null, val groupId: String? = null)

object KeepRules {
    /* The first wait after a failure, doubling each time up to `LONGEST`. */
    const val FIRST_WAIT = 60_000L
    const val LONGEST_WAIT = 6 * 60 * 60_000L

    /* Whether a file is tried in this run: never failed, its wait is over, or the person asked to retry. */
    fun due(failure: KeepFailure?, now: Long): Boolean = failure == null || now >= failure.nextAt

    /* After another failure: one more attempt counted, and a longer wait before the next. */
    fun failed(previous: KeepFailure?, fileId: String, folderId: String, name: String, reason: String, now: Long): KeepFailure {
        val attempts = (previous?.attempts ?: 0) + 1
        val wait = (FIRST_WAIT shl (attempts - 1).coerceAtMost(20)).coerceAtMost(LONGEST_WAIT)
        return KeepFailure(fileId, folderId, name, reason, attempts, now + wait)
    }

    /* Retry, asked for: tried in the next run, the count kept so a further failure still waits longer. */
    fun retryNow(failure: KeepFailure): KeepFailure = failure.copy(nextAt = 0L)

    /*
     * What a file's error means for the folder's job. No network or no session fails the
     * whole job (WorkManager tries it again with its own backoff), and so does a family folder
     * let go of meanwhile (FamilyFailure: a removal, a refusal), where every other file would
     * fail the same way; anything else belongs to that file, and the rest of the folder is kept.
     */
    fun failsTheJob(error: Exception): Boolean =
        error is Unreachable || error is NotAuthenticated || error is SessionEnded || error is FamilyFailure ||
            error is kotlin.coroutines.cancellation.CancellationException

    /* The record of a kept file replaced since: `version` is the one the file is at now. */
    fun outdated(kept: List<Offline.Entry>, key: Offline.Key, version: String?): Offline.Entry? =
        kept.firstOrNull(key::names)?.takeIf { version != null && !it.versionId.equals(version, ignoreCase = true) }

    /*
     * The older copy that may open in place of a version this phone hasn't got: only when `error`, what asking the server
     * for that version came to, is that the server couldn't be reached. Any answer (refused, gone, signed out) opens nothing.
     */
    fun olderCopy(kept: List<Offline.Entry>, key: Offline.Key, version: String?, error: Throwable?): Offline.Entry? =
        outdated(kept, key, version)?.takeIf { error != null && com.hushos.app.data.platform.Problems.offline(error) }

    /* The folder row's line when some of its files couldn't be kept. */
    fun folderLine(failures: Int): String? = when (failures) {
        0 -> null
        1 -> "1 file couldn’t be kept"
        else -> "$failures files couldn’t be kept"
    }

    /*
     * Kept folders whose share stopped: a folder kept out of a share whose root is no longer
     * among the shares this account receives. Only a list the server just sent counts;
     * an unreachable server proves nothing and removes nothing. A family's goes with its family
     * (FamilySync), whatever the shares say.
     */
    fun unshared(kept: List<Offline.Folder>, receivedRoots: Set<String>): List<Offline.Folder> =
        kept.filter { it.family == null && it.shareRoot != null && it.shareRoot !in receivedRoots }

    /*
     * Files kept on their own whose share stopped. `received` is the shares the server just listed, each root by the
     * workspace it is in. A file shared by itself stands while it is among them; one whose owner shares nothing any more
     * goes; one from inside a shared folder is asked about (`gone`), and only an answer that it is gone takes it. A kept
     * folder's files go with the folder, this drive's own and a family's never here.
     */
    fun unsharedFiles(kept: List<Offline.Entry>, own: String, received: Map<String, String>, gone: (Offline.Entry) -> Boolean): List<Offline.Entry> =
        kept.filter { entry ->
            val drive = entry.workspaceId
            entry.family == null && entry.via == null && drive != null && !drive.equals(own, ignoreCase = true) && entry.id !in received &&
                (received.values.none { it.equals(drive, ignoreCase = true) } || gone(entry))
        }

    /*
     * Whether `item` is one of `roots` (what the server just listed as shared with this account) or in one, by the folders
     * `parent` knows. One whose folders aren't known isn't.
     */
    fun within(roots: Set<ShareCopies.Place>, item: ShareCopies.Place, parent: (ShareCopies.Place) -> String?): Boolean {
        var cursor = item
        repeat(256) {
            if (cursor in roots) return true
            cursor = ShareCopies.Place(item.workspaceId, parent(cursor) ?: return false)
        }
        return false
    }
}
