package com.hushos.app.ui.drive

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NewerFormat
import com.hushos.app.data.vault.RotationStuck

/*
 * What is said of a stop that didn't go all the way, in the iPhone's words (RotationsOwed.swift) as far as they are true here:
 * a key change still owed is finished at the next Drive open, never by itself before. `who`: the people, null for a link.
 */
object StopWords {
    /* DONE: the caller says so. SAID: everything there is to say was said. FAILED: something wasn't stopped. */
    enum class Stop { DONE, SAID, FAILED }

    private fun over(who: String?, name: String) = if (who != null) "$who can’t open “$name” any more" else "The link to “$name” is turned off"

    /* Stopped, its key change not finished for `why`. `kept`: it is on this phone for the next open. */
    fun keysWait(who: String?, name: String, why: Throwable?, kept: Boolean): String = over(who, name) + when {
        // Nothing is promised that another try can't bring.
        why is RotationStuck || why is NewerFormat -> ", but some of its keys couldn’t change: not all of it opens here."
        !kept -> ", but its keys haven’t changed yet, and this phone has no room to remember it."
        why is ApiError && why.code == "rotating" -> ", but its keys wait for another key change to finish."
        else -> ", but its keys haven’t changed yet. HushOS finishes it the next time you open it."
    }

    /* A family folder's: due on the server, for any manager's device. */
    fun family(who: String?, name: String): String = over(who, name) + ", but its keys haven’t changed yet. $MANAGERS"
    const val MANAGERS = "A manager’s device finishes it the next time they open the family."

    fun unanswered(who: String?, name: String, kept: Boolean): String {
        val may = if (who != null) "$who may still be able to open “$name”" else "The link to “$name” may still open it"
        return if (kept) "No answer came back. $may until the next time you open HushOS." else "No answer came back. $may. Check who can open it, then try again."
    }
}
