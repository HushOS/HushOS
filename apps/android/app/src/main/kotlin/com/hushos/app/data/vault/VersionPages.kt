package com.hushos.app.data.vault

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.HeldDeleteUnsupported

/*
 * A file's earlier versions deleted for good, all of them in one request, or none (docs/version-history-design.md). The server
 * holds the request to what was read before it: the version that is the file, and the file's changes. Once either is another it
 * deletes nothing, and nothing here asks again with what is there by then.
 */

/* What stands at the top of a file's history. */
data class HistoryTop(
    /* The version that is the file. */
    val currentVersionId: String?,
    /* The number the server holds a delete of the rest to: one more each time another version becomes the file's. */
    val versionChanges: Int,
    /* Whether that version is the only one. */
    val alone: Boolean,
    /* How many there are beneath it; null from a server that keeps none longer. */
    val earlier: Int? = null,
)

/* What became of a delete of every earlier version. */
enum class HistoryPurge {
    DELETED,
    /* None is. The file isn't as it was read: another version is current, or there was a save or a restore since. */
    CHANGED,
    /* None is: one is somebody else's, or this account isn't told of all of them any more. */
    NOT_YOURS,
    /* None is: refused, stopped here before it went, or no answer, and the history still has them. */
    LEFT,
    /* None is: the server is from before it deleted them all at once. */
    UNSUPPORTED,
}

/* A file's history as a delete of all that is beneath its current version reads it and asks for it. */
interface FileHistory {
    /* Null where this account isn't told of every version: what isn't listed says nothing then. */
    fun now(): HistoryTop?
    /* `allowed` is asked again as the request goes. */
    fun discard(beneath: String, changes: ChangesShown, versions: Int?, allowed: () -> Boolean)

    /*
     * Everything beneath `current`, held to the file's changes as they were shown. `versions`: how many somebody was asked about.
     * One request and never a second: without an answer it may have landed, so the history is read again and says what is there.
     */
    fun purge(current: String, changes: ChangesShown, versions: Int? = null, allowed: () -> Boolean): HistoryPurge = try {
        discard(current, changes, versions, allowed)
        HistoryPurge.DELETED
    } catch (_: HeldDeleteUnsupported) {
        HistoryPurge.UNSUPPORTED
    } catch (refused: Exception) {
        when {
            refused is ApiError && refused.status == 409 && refused.code == "stale" -> HistoryPurge.CHANGED
            refused is ApiError && refused.status == 403 -> HistoryPurge.NOT_YOURS
            !allowed() -> HistoryPurge.LEFT
            else -> {
                val left = try { now() } catch (_: Exception) { null }
                if (left?.alone == true && left.currentVersionId == current) HistoryPurge.DELETED else HistoryPurge.LEFT
            }
        }
    }

    /*
     * The same for a save that just landed as `saved` (null: it can't be told). `asked`: the file's changes as they were when the
     * person was asked. The save is one change, so with any other since then, there may be a version beneath they never saw: nothing goes.
     */
    fun purgeAfterSave(saved: String?, asked: ChangesShown?, allowed: () -> Boolean): HistoryPurge {
        if (saved == null) return HistoryPurge.CHANGED
        if (!allowed()) return HistoryPurge.LEFT
        val top = try { now() } catch (_: HeldDeleteUnsupported) { return HistoryPurge.UNSUPPORTED } catch (_: Exception) { return HistoryPurge.LEFT } ?: return HistoryPurge.NOT_YOURS
        val held = asked?.andSaved()
        return when {
            top.currentVersionId != saved -> HistoryPurge.CHANGED
            top.alone -> HistoryPurge.DELETED
            held == null || top.versionChanges != held.number -> HistoryPurge.CHANGED
            else -> purge(saved, held, null, allowed)
        }
    }
}

/* Through the vault, as every delete: its family's gate, then leave from who asked, right before the request. */
class VaultHistory(private val vault: Vault, private val file: Opened) : FileHistory {
    override fun now() = vault.api.historyTop(file.id, file.node.workspaceId)
    override fun discard(beneath: String, changes: ChangesShown, versions: Int?, allowed: () -> Boolean) =
        vault.discardHistory(file, beneath, changes, versions, allowed)
}
