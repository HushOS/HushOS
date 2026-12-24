package com.hushos.app.ui.drive

import com.hushos.app.data.account.AccountPartUnopened
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.drive.NewerFormat
import com.hushos.app.data.trust.TrustUnavailable
import com.hushos.app.data.vault.RotationOutdated
import com.hushos.app.data.vault.RotationStuck

/*
 * What is said of a stop that didn't go all the way, in the iPhone's words (RotationsOwed.swift) as far as they are true here:
 * a key change still owed is tried again after the syncs, and at the next Drive open at the latest. `who`: the people, null for a link.
 */
object StopWords {
    /* DONE: the caller says so. SAID: everything there is to say was said. FAILED: something wasn't stopped. */
    enum class Stop { DONE, SAID, FAILED }

    private fun over(who: String?, name: String) = if (who != null) "$who can’t open “$name” any more" else "The link to “$name” is turned off"

    /* Stopped, its key change not finished for `why`. `kept`: it is on this phone for the next open. */
    fun keysWait(who: String?, name: String, why: Throwable?, kept: Boolean): String = over(who, name) + when {
        // Nothing is promised that another try can't bring.
        why is RotationStuck || why is NewerFormat -> ", but some of its keys couldn’t change: not all of it opens here."
        !kept -> ", but ${if (why is RotationOutdated) "some" else "its"} keys haven’t changed yet, and this phone has no room to remember it."
        ((why as? TrustUnavailable)?.cause as? AccountPartUnopened)?.lasting == true -> ", but its keys haven’t changed yet. ${why.message}"
        why is RotationOutdated -> ", but some keys haven’t changed yet. ${Problems.UPDATE_TO_FINISH}"
        Problems.refusedAsOld(why) -> ", but its keys haven’t changed yet. ${Problems.UPDATE_TO_FINISH}"
        why is ApiError && why.code == "rotating" -> ", but its keys wait for another key change to finish."
        else -> ", but its keys haven’t changed yet. HushOS finishes it the next time you open it."
    }

    /* The keys items still owe, which only a later version can change: whatever they are owed for. Null: one that doesn't open here. */
    fun tooOld(names: List<String?>): String =
        (names.singleOrNull()?.let { "The keys of “$it” haven’t changed yet." } ?: "Some keys haven’t changed yet.") + " ${Problems.UPDATE_TO_FINISH}"

    /* A family folder's: due on the server, for any manager's device. */
    fun family(who: String?, name: String): String = over(who, name) + ", but its keys haven’t changed yet. $MANAGERS"
    const val MANAGERS = "A manager’s device finishes this later."

    /* No answer to the stop: it may have gone through or not, so nothing is promised. */
    fun unanswered(who: String?, name: String): String {
        val may = if (who != null) "$who may still be able to open “$name”" else "the link to “$name” may still open it"
        return "No answer came back, so $may. Check who can open it."
    }
}
