package com.hushos.app.data.drive

import com.hushos.app.ui.drive.formatSpace

/*
 * What Remove earlier versions deletes, by the storage page's figures (`removableVersions`, the web's lib/billing/storage.ts). A
 * server from before `removableBytes` deletes those of files in the Trash too and has no size of them: `bytes` is then the least it
 * is (`all` false), and at 0 there may still be some. So there may where one has the same bytes as the file itself, which
 * `removableUpTo` tells of.
 */
data class Removable(val bytes: Long, val all: Boolean, val any: Boolean)

val StorageBreakdown.removable: Removable get() {
    val all = removableBytes != null
    val bytes = removableBytes ?: supersededBytes
    return Removable(bytes, all, when (removableUpTo) {
        StorageBreakdown.UpTo.Unsaid -> bytes > 0 || !all
        StorageBreakdown.UpTo.None -> false
        is StorageBreakdown.UpTo.Time -> true
    })
}

/* What the storage page lists, as the web's `storageParts`. */
data class StorageParts(val files: Long, val versions: Long, val trash: Long)

/* `own`: what this account's files take (`StorageAllowance.own`), with their earlier versions unless those `makeRoom`. */
fun StorageBreakdown.parts(own: Long, makeRoom: Boolean): StorageParts {
    if (!makeRoom) return StorageParts((own - trashBytes - supersededBytes).coerceAtLeast(0L), supersededBytes, trashBytes)
    // Those of files in the Trash are with the others then, so that files and the Trash are what is used.
    val all = removable.bytes
    val binned = (trashBytes - (all - supersededBytes)).coerceAtLeast(0L)
    return StorageParts((own - binned).coerceAtLeast(0L), all, binned)
}

/*
 * What somebody was shown of the earlier versions that Remove deletes: the size and the words, and the time the request is held to,
 * all of the same figures. Made of those on screen, once, and the only thing the request takes: nothing on its way reads them again.
 */
class RemovalShown private constructor(val removable: Removable, val upTo: String?, val says: String) {
    companion object {
        /* Null where there are none. `own`, `makeRoom`: the account's, as `parts` has them. */
        fun of(figures: StorageBreakdown?, own: Long, makeRoom: Boolean): RemovalShown? = figures?.removable?.takeIf { it.any }?.let { removable ->
            RemovalShown(removable, (figures.removableUpTo as? StorageBreakdown.UpTo.Time)?.at, EarlierVersions.asks(removable, figures.parts(own, makeRoom).versions))
        }
    }
}

object EarlierVersions {
    const val REMOVED = "Earlier versions removed"
    const val NOT_REMOVED = "Couldn’t remove the earlier versions."

    /*
     * What the question says. A server that can't tell all of it has only the least it is. `shown`: the figure beside it, which
     * leaves out those of files in the Trash where the server counts them with the Trash.
     */
    internal fun asks(removable: Removable, shown: Long): String {
        val what = if (removable.bytes == 0L) "every earlier version" else (if (removable.all) "" else "at least ") + formatSpace(removable.bytes)
        return "This deletes $what${if (!removable.all || removable.bytes > shown) ", including from files in the Trash," else ""} and can’t be undone."
    }

    sealed interface Removed {
        data object All : Removed
        /* Some are still there. `bytes`: how much, once part of it went; null where that isn't known. `why`: null where the server just took no more. */
        data class Left(val bytes: Long?, val why: Throwable?) : Removed
        /* The session it began in is over: nothing more was sent, and nobody is told. */
        data object Over : Removed
    }

    /*
     * Every earlier version there was as they were `shown`, a batch at a time until none is left or none moves. Each batch goes only
     * up to then, so what somebody saves over after the question stays. `batch` is null once the session ended. After a failure the
     * figures say what is left: the last batch may have landed and lost its answer. It isn't sent again.
     */
    suspend fun remove(shown: RemovalShown, stands: () -> Boolean, batch: suspend (RemovalShown) -> Result<EmptyTrashResult>?,
                       figures: suspend () -> StorageBreakdown?): Removed {
        var gone = 0
        var why: Throwable? = null
        while (true) {
            if (!stands()) return Removed.Over
            val step = (batch(shown) ?: return Removed.Over).getOrElse { why = it; null } ?: break
            gone += step.purged
            if (step.left == 0) return if (stands()) Removed.All else Removed.Over
            if (step.purged == 0) break
        }
        if (!stands()) return Removed.Over
        val left = figures()?.removable
        if (!stands()) return Removed.Over
        if (left?.any == false) return Removed.All
        return Removed.Left(left?.bytes?.takeIf { gone > 0 && it > 0 }, why)
    }
}
