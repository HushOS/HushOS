package com.hushos.app.data.drive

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

object EarlierVersions {
    sealed interface Removed {
        data object All : Removed
        /* Some are still there. `bytes`: how much, once part of it went; null where that isn't known. `why`: null where the server just took no more. */
        data class Left(val bytes: Long?, val why: Throwable?) : Removed
        /* The session it began in is over: nothing more was sent, and nobody is told. */
        data object Over : Removed
    }

    /*
     * Every earlier version there was as `shown` was read, a batch at a time until none is left or none moves. Each batch goes only
     * up to then, so what somebody saves over after the question stays. `batch` is null once the session ended. After a failure the
     * figures say what is left: the last batch may have landed and lost its answer. It isn't sent again.
     */
    suspend fun remove(shown: StorageBreakdown, stands: () -> Boolean, batch: suspend (upTo: String?) -> Result<EmptyTrashResult>?,
                       figures: suspend () -> StorageBreakdown?): Removed {
        if (!shown.removable.any) return Removed.All
        val upTo = (shown.removableUpTo as? StorageBreakdown.UpTo.Time)?.at
        var gone = 0
        var why: Throwable? = null
        while (true) {
            if (!stands()) return Removed.Over
            val step = (batch(upTo) ?: return Removed.Over).getOrElse { why = it; null } ?: break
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
