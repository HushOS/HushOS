package com.hushos.app.data.drive

import android.content.Context
import org.json.JSONObject

/*
 * What HushOS last refused of what all files of a drive wait for, for as long as that is its last word on it: the session itself,
 * this version of the app, the own drive, a family. One for each session, whichever of its vaults or screens heard it: the app and
 * the Files app's families have their own vaults, and the account's routes none. It is asked where a copy on this phone is judged
 * that nobody answered for (`WithoutAnswer`). As on iPhone.
 *
 * Every answer of the server to a request of the session is read through `answer`, whoever sent the request: its status counts as soon
 * as there is one, before any of its body, so a body that never ends holds no refusal back, and a refusal's words once they are here.
 *
 * A no stands from the moment it comes. The same question's answer takes it off (`took`), asked after the no came, once the route's
 * own reader made something of it: another one says nothing of it, as a family's own row says nothing of its member list. A
 * refused session is on the disk as well, for the next process; the others are in this one alone, where what must outlive it is on
 * the disk by other means (a refused drive's rows gone, a refused family's no longer confirmed).
 */
internal class StandingNoes private constructor(private val session: Shared.Session) {
    /* A question all files of `whose` wait for. `whose`: one of those below, or a family's or drive's id. */
    private data class Question(val whose: String, val asked: String)

    private val noes = java.util.concurrent.ConcurrentHashMap<Question, Long>()

    private fun question(asked: Asked): Question? {
        if (asked.method != "GET") return null
        val route = asked.route.map { it.lowercase() }
        return when {
            route == listOf("workspace") -> Question(OWN, "workspace")
            route == listOf("drive", "spaces") -> Question(FAMILIES, "spaces")
            route == listOf("groups") -> Question(FAMILIES, "groups")
            route.size == 3 && route[0] == "workspaces" && route[2] == "changes" -> Question(route[1], "changes")
            route.size == 2 && route[0] == "groups" -> Question(route[1], "groups")
            route.size == 3 && route[0] == "groups" && route[2] in listOf("rosters", "identities") -> Question(route[1], route[2])
            else -> null
        }
    }

    /*
     * What came with `status`, the answer to `asked` that carried this session. The one way to read one, so that no refusal is
     * passed over. `body`: its text, as whoever asked reads it.
     */
    fun answer(status: Int, asked: Asked, body: () -> String): String {
        heard(status, asked)
        return bodyOf(status, body).also { if (status !in 200..299) refused(asked, status, it) }
    }

    private fun heard(status: Int, asked: Asked) {
        if (!decides(status)) return
        Silence.over()
        Asking.refused()
        if (status == 401) ended() else question(asked)?.let { noes[it] = ItemsSaid.now() }
    }

    /* A refusal in HushOS's own words, whatever its code: a proxy's page refuses nothing. Those that need none are heard by then. */
    private fun refused(asked: Asked, status: Int, text: String) {
        val said = runCatching { JSONObject(text) }.getOrNull()
        if (decides(status) || busy(status) || said?.opt("message") !is String || said.opt("code") !is String) return
        val at = ItemsSaid.now()
        // Also where it is only about that request, which is looked into (`served`).
        if (status == 426) noes[version] = at
        question(asked)?.let { noes[it] = at }
    }

    /*
     * The route's own reader took the answer to `asked`. Each of these questions is refused without a session, so the server takes it
     * by then, and serves this version.
     */
    fun took(asked: Asked) {
        val question = question(asked) ?: return
        accepted(asked.since)
        takeOff(asked.since) { it == question || it.whose == EVERYONE }
    }

    /* The server doesn't serve this version, which it was asked itself. */
    private fun unserved() { noes[version] = ItemsSaid.now() }

    /* The server serves this version, asked at `since`: every 426 heard by then was about its own request alone. */
    fun served(since: Long) = takeOff(since) { it == version }

    private fun takeOff(since: Long, which: (Question) -> Boolean) {
        for ((question, at) in noes) if (at < since && which(question)) noes.remove(question, at)
    }

    /* Whether a no to any of `whose`, or to everyone, stands. */
    fun stands(whose: Set<String>): Boolean = noes.keys.any { it.whose == EVERYONE || it.whose in whose }

    // The session itself

    private val key = "session-out:" + ItemsSaid.tag(session.token)
    private val turn = Any()
    /* When this process last heard that it is over. */
    @Volatile private var over: Long? = null

    private fun disk(): Mirror? = app?.let { Mirror.forAccount(it, session.generation) }
    private fun kept(): Boolean = disk()?.document(key) != null

    /* The server doesn't take this session. Known at once, and as long as this process runs where the disk doesn't take it. */
    fun ended() = synchronized(turn) {
        over = ItemsSaid.now()
        note { it.putDocument(key, "true") }
    }

    /* The server took this session, asked at `since`: one it refused after that stays refused. */
    fun accepted(since: Long) = synchronized(turn) {
        if (over?.let { it >= since } == true || !runCatching { sessionOut() }.getOrDefault(true)) return@synchronized
        // What the disk doesn't let go of still says so to the next process: it stands here too.
        if (note { mirror -> mirror.write { it.delete("documents", "key = ?", arrayOf(key)) } }) over = null
    }

    fun sessionOut(): Boolean = over != null || kept()

    private fun note(write: (Mirror) -> Unit): Boolean = try {
        disk()?.let(write)
        true
    } catch (_: NotAuthenticated) {
        // The account left the phone: nothing of it is kept that could open.
        true
    } catch (error: Exception) {
        android.util.Log.w("HushOSSync", "the session's end wasn't noted: ${error.javaClass.simpleName}")
        false
    }

    companion object {
        private const val EVERYONE = "everyone"
        private val version = Question(EVERYONE, "version")
        const val OWN = "own"
        const val FAMILIES = "families"

        @Volatile private var app: Context? = null
        /* Before anything is asked: in the app's own start, in the Files provider's, which can come first, and with every vault. */
        fun load(context: Context) { app = context.applicationContext }

        private val sessions = java.util.concurrent.ConcurrentHashMap<String, StandingNoes>()
        fun of(session: Shared.Session): StandingNoes = sessions.computeIfAbsent(ItemsSaid.tag(session.token)) { StandingNoes(session) }
        /* What the server at `origin` said when it was asked, without a session, whether it serves this version (`AppUpdate.ask`). */
        fun version(origin: String, served: Boolean, since: Long) {
            val session = app?.let { Shared.session(it) }?.takeIf { it.origin == origin } ?: return
            of(session).run { if (served) served(since) else unserved() }
        }
        /* No account is on this phone any more. */
        fun clear() = sessions.clear()
    }
}
