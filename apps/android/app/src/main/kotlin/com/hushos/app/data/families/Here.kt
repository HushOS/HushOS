package com.hushos.app.data.families

import com.hushos.app.data.drive.NotAuthenticated
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/*
 * Whether this account can still sign for a family, the one answer the app's own stop and the family page's menu go by.
 * HELD: it holds a key its entry on the member list names, its earlier identities included. NONE: it holds none (it started
 * over). UNKNOWN: this phone hasn't checked the family yet, or got no answer.
 */
enum class OwnKeys { HELD, NONE, UNKNOWN }

/* What "I'm here" asks of the session's families (FamilySync). */
interface HereFamilies {
    val userId: String
    val newestList: NewestList.Listed?
    fun ownKeys(groupId: String): OwnKeys
    /* Route 32, false when none ran; from its answer on, no list asked for before says anything. */
    fun stopTakeover(groupId: String): Boolean
    /* News of a take-over: no list asked for before says anything any more. */
    fun outdateLists()
}

/*
 * "I'm here" (docs/groups-design.md 3.7): somebody who manages a family opened HushOS or came back to it while the family's
 * stand-in is taking over, and that ends it. Only what a person does is an opening: HushOS came on screen unlocked, was
 * unlocked by hand, was signed in to by hand, or a notice was tapped. A rotation, a push that arrives, the Files app, the
 * share sheet and all work in the background are none. HushOSKit's Here.swift is the same, and the web's here.ts.
 *
 * Known limit: on a phone with no screen lock, the screen coming on over HushOS is taken for a person, whoever or whatever
 * woke it. Android says nothing that tells the two apart.
 *
 * An act is noted when it happens, for the account signed in then, since the drive may open seconds later. Were that another
 * account's by then, it says nothing.
 *
 * It goes by the newest list of families, whoever read it (NewestList). The app asks for one as it comes on screen and each
 * minute, so nothing is asked for here, and no timer starts anything: a stop that failed goes again with the next new list or
 * family check, then at the next opening. Nothing says a stop is done before the server did. Main thread only; `work` is where
 * the calls run.
 */
class Here(private val scope: CoroutineScope, private val work: CoroutineContext, private val now: () -> Long, private val present: () -> Boolean) {
    private class Opening(val at: Long, val userId: String) {
        /* The families it still has to say it in, by the first list it met. */
        var about: Set<String>? = null
    }

    private var opening: Opening? = null
    private var families: HereFamilies? = null
    /* A take-over was stopped, or there is news of one: the list and the family are read again, and say themselves what is so. */
    private var readAgain: (String) -> Unit = {}
    /* A stop met a session that is over, which ends as after any other request. */
    private var lost: () -> Unit = {}
    private var looking = false
    private var again = false

    /* A person opened HushOS or came back to it, signed in as `userId`; without one it is no opening. */
    fun opened(userId: String?) {
        opening = userId?.let { Opening(now(), it.lowercase()) }
        look()
    }

    /* Off the screen, locked, or the session ended. */
    fun ended() { opening = null }

    /* The session's families, once they are read. */
    fun follow(families: HereFamilies, lost: () -> Unit, readAgain: (String) -> Unit) {
        if (this.families === families) return
        this.families = families
        this.readAgain = readAgain
        this.lost = lost
        if (opening?.userId != families.userId.lowercase()) opening = null
        look()
    }

    /* That session's drive closed. */
    fun detach() {
        families = null
        readAgain = {}
        lost = {}
    }

    /*
     * News of a family's take-over, wherever HushOS is: what was listed before says nothing of it. It is read again only while
     * somebody looks; coming back asks for the list anew by itself.
     */
    fun news(groupId: String, onScreen: Boolean) {
        families?.outdateLists() ?: return
        if (onScreen) readAgain(groupId)
    }

    /* A new list of families came, or a family was checked. */
    fun look() {
        again = true
        if (looking) return
        looking = true
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                while (again) {
                    again = false
                    once()
                }
            } finally {
                looking = false
            }
        }
    }

    /* Asked again after every wait. The account too: an act may be noted while the last account's families are still read. */
    private fun stands(mine: Opening, of: HereFamilies): Boolean =
        mine === opening && of === families && mine.userId == of.userId.lowercase() && now() - mine.at <= HOLDS_MS && present()

    private suspend fun once() {
        val mine = opening ?: return
        val families = families ?: return
        if (!stands(mine, families)) return
        val named = takenOver(families.newestList, mine.at, mine.userId) ?: return
        // Those a newer list no longer names have ended.
        mine.about = mine.about?.intersect(named) ?: named
        for (groupId in mine.about.orEmpty()) {
            // The session may end meanwhile and close what this reads.
            val keys = withContext(work) { runCatching { families.ownKeys(groupId) }.getOrDefault(OwnKeys.UNKNOWN) }
            if (!stands(mine, families)) return
            if (keys == OwnKeys.UNKNOWN) continue
            if (keys == OwnKeys.HELD) {
                val answer = withContext(work) { runCatching { families.stopTakeover(groupId) } }
                if (answer.exceptionOrNull() is NotAuthenticated && this.families === families) lost()
                if (answer.isFailure) continue
                // Whatever became of the opening since, the family is read again in the session that asked.
                if (this.families === families) readAgain(groupId)
            }
            mine.about = mine.about.orEmpty() - groupId
        }
        if (mine.about?.isEmpty() == true && opening === mine) opening = null
    }

    companion object {
        /*
         * How long an opening holds while the app stays on screen: somebody whose connection came minutes later was here. The
         * first list after it settles which take-overs it is about; one asked for later isn't stopped by it.
         */
        internal const val HOLDS_MS = 10 * 60_000L
        /* One this old that names one is acted on: ending one that no longer runs is nothing. */
        internal const val FRESH_MS = 5 * 60_000L

        /*
         * What the newest list says for an opening at `at`: the families somebody else is taking over, or nothing yet. One that
         * names none settles it only if it was asked for since: one could have begun after an earlier one.
         */
        internal fun takenOver(list: NewestList.Listed?, at: Long, me: String): Set<String>? {
            val named = (list ?: return null).groups
                .filter { it.state == "active" && "members" in it.roles && it.takeover != null && it.takeover.userId.lowercase() != me }.map { it.id }.toSet()
            return named.takeIf { at - list.ask.at <= if (named.isEmpty()) 0 else FRESH_MS }
        }
    }
}
