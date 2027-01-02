package com.hushos.app.ui.drive

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.FilesWaiting
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.vault.TrashList
import com.hushos.app.ui.sharing.AskedAgain

/*
 * One Trash for My files and for the family folders (TrashScreen): what differs between them is the place, given to the
 * same screen. How a run goes (what is asked for, in what order, when it stops), what Empty Trash takes and leaves, and the
 * words that differ are here, so the tests can reach them; the requests are the Vault's, through the gate of the workspace
 * each item is in. iOS's TrashPlace.swift and the web's lib/drive/trash-place.ts are its twins.
 */
sealed interface TrashPlace {
    data object Mine : TrashPlace
    /* Every folder of this family together. */
    data class Family(val groupId: String) : TrashPlace
}

/* What a place's Trash shows and what is under way in it (DriveState.trashes). */
data class TrashState(
    /* As the server gave it: what is restored, deleted, emptied and counted, and nothing else is. */
    val list: TrashList = TrashList(),
    /* This phone's copy until then (`FamiliesModel.showTrashFromDevice`): only looked at. */
    val kept: TrashList? = null,
    /* Whether it was ever read, and why the last read of it failed: never shown as empty before either. */
    val loaded: Boolean = false,
    val problem: String? = null,
    /* Emptied since it was last read: until it is again, neither a list from before nor "empty" is shown. */
    val emptied: Boolean = false,
    /* Rows being restored or deleted: each shows it is under way. */
    val working: Set<String> = emptySet(),
    /* A batch restore where some came back and some didn't: on screen until dismissed, retried, or Trash is left. */
    val restoreProblem: RestoreProblem? = null,
    /* Empty Trash under way: how many of the Trash's items are gone so far, of how many; none of none where the server deletes them itself. */
    val emptying: Pair<Int, Int>? = null,
    /* A pull on the list, the only thing its refresh ring stands for. */
    val refreshing: Boolean = false,
) {
    /* What is on screen. */
    val rows: List<TrashItem> get() = if (loaded) list.rows else kept?.rows.orEmpty()

    fun read(list: TrashList) = copy(list = list, kept = null, loaded = true, problem = null, emptied = false)

    fun emptied() = copy(list = TrashList(), kept = null, loaded = false, problem = null, emptied = true)

    fun without(ids: Set<String>): TrashState {
        fun TrashList.rest() = copy(rows = rows.filter { it.item.id !in ids })
        return copy(list = list.rest(), kept = kept?.rest())
    }
}

/* The question after one whose answer the server refused, for the files that came in meanwhile. */
sealed interface TrashAgain {
    val again: AskedAgain

    /* About the rows it refused. */
    data class Rows(val rows: List<TrashItem>, override val again: AskedAgain) : TrashAgain
    /* About My files' Trash, whole. `upTo`: the mark of the refused emptying; `forRoom`: the uploads that waited for it. */
    data class Everything(val upTo: String?, override val again: AskedAgain, val forRoom: Set<String>) : TrashAgain
}

/* Why a row can't be restored or deleted on this phone. */
enum class TrashRefused {
    /* Its folder's keys changed: opening the folder checks them again. */
    KEYS_CHANGED,
    /* They couldn't be checked here at all. */
    READ_ONLY,
}

private fun TrashItem.inside(ids: Set<String>) = above.any { it.id in ids }

object TrashRuns {
    /* How one request went. STOPPED: the session or the family it was for is over, so nothing after it is sent or said. */
    sealed interface Sent {
        data object Done : Sent
        data class Failed(val reason: String) : Sent
        /* No network: every later request would fail the same way, so none is sent. */
        data class Offline(val reason: String) : Sent
        /* More files wait in it, sent through links, than was told: nothing of it went, and whoever asked is asked again. */
        data class Waiting(val refusal: FilesWaiting) : Sent
        data object Stopped : Sent
    }

    data class Restored(
        val back: List<TrashItem>,
        /* Back, but at the top of their place: their own folder is still in the Trash. */
        val moved: List<TrashItem>,
        val failed: List<Pair<TrashItem, String>>, val offline: Boolean, val stopped: Boolean,
    )

    /*
     * Puts rows back one after another, shallowest first, so a folder comes back before what was trashed inside it: a row
     * whose trashed folders all came back in this run goes home, one whose folder is still in the Trash goes to the top of
     * its place (`toTop`). The server's own word that its folder is in the Trash counts over a folder held here from before
     * it was: the sheet offers the top on that word, and in place it would be refused.
     */
    suspend fun restore(rows: List<TrashItem>, landed: (TrashItem) -> Unit = {}, send: suspend (row: TrashItem, toTop: Boolean) -> Sent): Restored {
        val back = ArrayList<TrashItem>()
        val moved = ArrayList<TrashItem>()
        val failed = ArrayList<Pair<TrashItem, String>>()
        var offline: String? = null
        for (row in rows.sortedBy { it.above.size }) {
            offline?.let { failed.add(row to it) }
            if (offline != null) continue
            val ids = back.map { it.item.id }.toSet()
            val known = row.above.filter { it.node.trashedAt != null }
            val unseen = row.parentTrashed && known.isEmpty() && row.above.none { it.id in ids }
            val toTop = unseen || known.any { it.id !in ids }
            when (val sent = send(row, toTop)) {
                Sent.Done -> { back.add(row); if (toTop) moved.add(row); landed(row) }
                is Sent.Failed -> failed.add(row to sent.reason)
                is Sent.Offline -> { failed.add(row to sent.reason); offline = sent.reason }
                // Said of no restore.
                is Sent.Waiting -> failed.add(row to (sent.refusal.says ?: "Try again."))
                Sent.Stopped -> return Restored(back, moved, failed, false, stopped = true)
            }
        }
        return Restored(back, moved, failed, offline != null, stopped = false)
    }

    /* What is asked for: a row inside another of them goes with it. */
    fun tops(rows: List<TrashItem>): List<TrashItem> {
        val ids = rows.map { it.item.id }.toSet()
        return rows.filterNot { it.inside(ids) }
    }

    /*
     * `gone`: every row given that is deleted now, those inside a deleted folder included. `kept`: those the server refused for what
     * came in since the question, and with each what is inside it; `refusals`: what it said of them.
     */
    data class Purged(val gone: Set<String>, val reason: String?, val stopped: Boolean, val kept: Set<String> = emptySet(), val refusals: List<FilesWaiting> = emptyList()) {
        /* What didn't go for any other reason. */
        fun failed(rows: List<TrashItem>): Int = rows.count { it.item.id !in gone && it.item.id !in kept }
    }

    /* Deletes rows forever one after another, a refused one among them too; `starting` hears each request's row before it goes, `landed` what went with it. */
    suspend fun purge(
        rows: List<TrashItem>, starting: (row: TrashItem, done: Int, of: Int) -> Unit = { _, _, _ -> }, landed: (Set<String>) -> Unit = {},
        send: suspend (TrashItem) -> Sent,
    ): Purged {
        val gone = HashSet<String>()
        val kept = HashSet<String>()
        val refusals = ArrayList<FilesWaiting>()
        var reason: String? = null
        val tops = tops(rows)
        fun with(row: TrashItem) = rows.filter { it.item.id == row.item.id || it.inside(setOf(row.item.id)) }.map { it.item.id }.toSet()
        for ((index, row) in tops.withIndex()) {
            starting(row, index, tops.size)
            when (val sent = send(row)) {
                Sent.Done -> {
                    val went = with(row)
                    gone.addAll(went)
                    landed(went)
                }
                is Sent.Failed -> reason = reason ?: sent.reason
                is Sent.Waiting -> { kept.addAll(with(row)); refusals.add(sent.refusal) }
                is Sent.Offline -> return Purged(gone, reason ?: sent.reason, stopped = false, kept, refusals)
                Sent.Stopped -> return Purged(gone, reason, stopped = true, kept, refusals)
            }
        }
        return Purged(gone, reason, stopped = false, kept, refusals)
    }
}

/*
 * What Empty Trash takes and what stays: only rows in folders this phone may write, and only those this person may delete for
 * good. `changeable`: what may be restored, theirs to delete or not.
 */
data class EmptyTrashPlan(
    val changeable: List<TrashItem>,
    val going: List<TrashItem>, val stays: Int,
    /* Some of what stays is in a folder whose keys changed. */
    val keysChanged: Boolean,
    /* A whole family folder couldn't be opened here: nothing in it is asked for. */
    val unopened: Boolean,
    val unread: List<com.hushos.app.data.vault.UnreadTrash> = emptyList(),
) {
    /* What stays too: in folders this phone can change, but not this person's to delete. */
    val others: Int get() = changeable.size - going.size

    /* Rows that didn't open here and are inside one of `ids`: deleted with it. */
    fun unreadInside(ids: Set<String>): Int = unread.count { row -> row.above.any { it in ids } }

    companion object {
        fun of(list: TrashList, refused: (TrashItem) -> TrashRefused?): EmptyTrashPlan {
            val changeable = list.rows.filter { refused(it) == null }
            return EmptyTrashPlan(changeable, changeable.filter { it.mayDelete }, list.rows.size - changeable.size, list.rows.any { refused(it) == TrashRefused.KEYS_CHANGED }, list.unopened, list.unread)
        }
    }
}

/* The words that differ between the two, and those about what stays (the web's, with "this phone"; iOS says the same). */
object TrashWords {
    private fun items(n: Int) = if (n == 1) "1 item" else "$n items"
    private const val OPEN_TO_CHECK = "If a folder’s keys changed, check it again."

    const val KEPT = "Items are deleted for good after 30 days."
    const val EMPTY = "Items stay here for 30 days."

    /*
     * Under the list, while rows in it offer nothing or folders are missing from it; null when there is nothing to explain.
     * `waits`: what waits from links may keep a folder there longer (false once the server is known to have none).
     */
    fun stays(plan: EmptyTrashPlan, waits: Boolean): String? = listOfNotNull(
        "Items this device can’t change stay${if (waits) "" else " up to 30 days"}.".takeIf { plan.stays > 0 },
        OPEN_TO_CHECK.takeIf { plan.stays > 0 && plan.keysChanged },
        "Only a family manager can delete what others added or changed.".takeIf { plan.others > 0 },
        "Some family folders couldn’t be opened, so their Trash isn’t shown.".takeIf { plan.unopened },
        "${items(plan.unread.size)} couldn’t be opened on this phone, so ${if (plan.unread.size == 1) "it isn’t" else "they aren’t"} shown here.".takeIf { plan.unread.isNotEmpty() },
    ).ifEmpty { null }?.joinToString(" ")

    /* Added when some of what is picked isn't this person's to delete. */
    fun othersStay(n: Int): String? = "${items(n)} others added or changed ${if (n == 1) "stays" else "stay"}.".takeIf { n > 0 }

    /* What Delete forever says before it deletes the `picked` rows that may go. */
    fun deletePicked(picked: List<TrashItem>, place: TrashPlace): String {
        val going = picked.filter { it.mayDelete }
        return listOfNotNull(delete(going, place), othersStay(picked.size - going.size)).joinToString(" ")
    }

    /* What Delete forever says before it deletes `rows`. */
    fun delete(rows: List<TrashItem>, place: TrashPlace): String {
        val after = "This can’t be undone."
        val family = place != TrashPlace.Mine
        return when {
            rows.any { it.item.isFolder } -> "Everything inside goes too${if (family) ", for everyone in the family" else ""}. $after"
            family -> "${if (rows.size == 1) "It’s" else "They’re"} deleted for everyone in the family. $after"
            else -> after
        }
    }

    fun emptyTitle(place: TrashPlace, inFamily: Boolean): String = when {
        place != TrashPlace.Mine -> "Empty the family folders’ Trash?"
        inFamily -> "Empty My files’ Trash?"
        else -> "Empty the Trash?"
    }

    /* Whether there is anything to empty: in My files what didn't open here too, which the server's batches take with the rest. Not with others' items there: it could empty only some of it. */
    fun empties(plan: EmptyTrashPlan, place: TrashPlace): Boolean =
        plan.others == 0 && (plan.going.isNotEmpty() || (place == TrashPlace.Mine && plan.unread.isNotEmpty()))

    /* What Empty Trash says of the family folders' Trash: what goes and for whom, what goes with a folder, and what stays. My files' is `TrashShown`'s. */
    fun emptying(plan: EmptyTrashPlan): String {
        val count = plan.going.size
        val all = if (count > 1 && plan.stays == 0 && !plan.unopened && plan.unread.isEmpty()) "All " else ""
        val inside = plan.unreadInside(plan.going.map { it.item.id }.toSet())
        val left = plan.unread.size - inside
        return listOfNotNull(
            "$all${items(count)} in the family folders’ Trash ${if (count == 1) "is" else "are"} deleted for good, for everyone in the family.",
            "What’s inside a folder goes with it.".takeIf { plan.going.any { it.item.isFolder } },
            "${items(plan.stays)} this device can’t change ${if (plan.stays == 1) "stays" else "stay"}.".takeIf { plan.stays > 0 },
            "${items(inside)} this phone couldn’t open ${if (inside == 1) "goes with its folder" else "go with their folders"}.".takeIf { inside > 0 },
            "${items(left)} this phone couldn’t open ${if (left == 1) "stays" else "stay"}.".takeIf { left > 0 },
            "Trash in family folders that couldn’t be opened stays.".takeIf { plan.unopened },
            "This can’t be undone.",
        ).joinToString(" ")
    }

    /* My files' Trash once it was emptied, by what takes room `now` (null: no answer): something may have come, or changed, since. */
    fun emptied(now: com.hushos.app.data.drive.StorageBreakdown?): String =
        if (now != null && now.trashItems > 0) "Trash emptied, except for what changed meanwhile" else "Trash emptied"

    /*
     * What is said once Empty Trash has run: "Trash emptied" only when nothing can be left, so never with something this
     * phone can't change or couldn't open, nor after a deletion that failed.
     */
    fun emptied(plan: EmptyTrashPlan, gone: Set<String>): String {
        val failed = plan.going.count { it.item.id !in gone }
        val unread = plan.unread.size - plan.unreadInside(gone)
        val left = listOfNotNull(
            "${items(plan.stays)} this device can’t change ${if (plan.stays == 1) "is" else "are"} still there.".takeIf { plan.stays > 0 },
            othersStay(plan.others),
            "${items(unread)} this phone couldn’t open ${if (unread == 1) "is" else "are"} still there.".takeIf { unread > 0 },
            "Trash in family folders that couldn’t be opened is still there.".takeIf { plan.unopened },
        )
        if (failed > 0) return (listOf("$failed of ${items(plan.going.size)} couldn’t be deleted. Try again.") + left).joinToString(" ")
        return if (left.isEmpty()) "Trash emptied" else left.joinToString(" ")
    }

    /* "One went back to Family: its folder is still in the Trash." `tops`: where each went. */
    fun restored(count: Int, tops: List<String>): String {
        val text = "${items(count)} restored"
        if (tops.isEmpty()) return text
        return text + if (tops.size == 1) ". One went back to ${tops[0]}: its folder is still in the Trash."
        else ". ${tops.size} went back to ${one(tops)}: their folders are still in the Trash."
    }

    /* The place several went to, or "their family folders" when they are not one. */
    fun one(tops: List<String>): String = tops.distinct().singleOrNull() ?: "their family folders"

    /* A failure the general words say badly (a family folder's refusal, a key change that hasn't reached it); null for any other. */
    fun problem(error: Throwable): String? = when {
        error is ApiError && error.code == "rotating" -> FamilyWords.KEY_CHANGE_WAIT
        // Not this person's to delete: the server says who can, where the general words would say to ask who shared it.
        error is ApiError && error.code == "forbidden" -> error.message
        error is FamilyFailure -> FamilyWords.error(error)
        else -> null
    }
}
