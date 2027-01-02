package com.hushos.app.data.drive

import com.hushos.app.ui.drive.formatSpace
import com.hushos.core.WaitingTold

/*
 * What somebody was shown of My files' Trash before it is emptied: the words, and the server's mark that every batch is held to, both
 * of one reading of the figures. Made for the question, once, and the only thing the requests take. What came into the Trash or
 * changed after the reading stays. `waiting`: what it said waits in there, sent through links, which every batch carries too.
 */
class TrashShown private constructor(
    val says: String, val upTo: String?, /* There is nothing to ask about. */ val nothing: Boolean = false, val waiting: List<WaitingTold> = emptyList(),
) {
    /* The same, once it is known what waits in it. */
    fun telling(waiting: List<WaitingTold>) = TrashShown(says, upTo, nothing, waiting)

    companion object {
        /*
         * Where the server refused to empty it and can't be asked what waits: what it refused, by the mark it was refused with. No
         * count, since the figures may be of another moment.
         */
        fun refused(upTo: String?, waiting: List<WaitingTold>) = TrashShown(EVERYTHING.says, upTo, waiting = waiting)

        /* Of no figures, or a server's that gives no mark: no count, since nothing holds the requests to it, and all of it goes. */
        val EVERYTHING = TrashShown("Everything in the Trash is deleted for good. This can’t be undone.", null)

        fun of(figures: StorageBreakdown): TrashShown {
            if (figures.trashItems == 0 || figures.trashUpTo == StorageBreakdown.UpTo.None) return TrashShown("The Trash is empty.", null, nothing = true)
            val upTo = (figures.trashUpTo as? StorageBreakdown.UpTo.Said)?.text ?: return EVERYTHING
            val versions = if (figures.removable.bytes > figures.supersededBytes) " with earlier versions" else ""
            val items = if (figures.trashItems == 1) "1 item" else "All ${figures.trashItems} items"
            return TrashShown("$items (${formatSpace(figures.trashBytes)}$versions) ${if (figures.trashItems == 1) "is" else "are"} deleted. This can’t be undone.", upTo)
        }
    }
}
