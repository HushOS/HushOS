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
    const val UNSURE = "Couldn’t check that the earlier versions were removed."

    /* The most a batch takes, on every server. */
    private const val BATCH = 200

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
        /* No answer to the last of it, and what is there now can't be read or may all have been replaced since the question: nobody can tell. */
        data object Unsure : Removed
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
            // Without `removable`, those of files in the Trash are told of by nothing but a batch that isn't full.
            val done = step.removable?.let { it == 0 } ?: (step.remaining == 0 && step.purged < BATCH)
            if (done) return if (stands()) Removed.All else Removed.Over
            if (step.purged == 0) break
        }
        if (!stands()) return Removed.Over
        val now = figures()
        if (!stands()) return Removed.Over
        if (now?.removable?.any == false) return Removed.All
        val untold = now == null || later(now.removableUpTo, shown.upTo)
        // A refusal took nothing; anything else may have landed.
        val unanswered = why != null && why !is NotAuthenticated && (why as? ApiError)?.status !in 400..499
        if (unanswered && untold) return Removed.Unsure
        return Removed.Left(now?.removable?.bytes?.takeIf { gone > 0 && it > 0 && !untold }, why)
    }

    /* Whether some there now may have been replaced after `shown`; where either says no time, they may. */
    private fun later(now: StorageBreakdown.UpTo, shown: String?): Boolean {
        val last = (now as? StorageBreakdown.UpTo.Time)?.at ?: return true
        if (shown == null) return true
        return try { java.time.Instant.parse(last) > java.time.Instant.parse(shown) } catch (_: java.time.format.DateTimeParseException) { last != shown }
    }
}
