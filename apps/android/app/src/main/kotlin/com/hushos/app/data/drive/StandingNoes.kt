package com.hushos.app.data.drive

/*
 * What HushOS last refused of what all files of a drive wait for, for as long as that is its last word on it: this version of the
 * app, the own drive, a family. One for each session, whichever of its vaults heard it: the app and the Files app's families have
 * their own. It is asked where a copy on this phone is judged that nobody answered for (`WithoutAnswer`). As on iPhone.
 *
 * A no stands from the moment it comes. A good answer to the same question takes it off, asked after it came: another one says
 * nothing of it, as a family's own row says nothing of its member list. In this process alone: what must outlive it is on the disk by
 * other means (`ItemsSaid.session`, a refused drive's rows gone, a refused family's no longer confirmed).
 */
internal class StandingNoes private constructor() {
    /* A question all files of `whose` wait for, and what a good answer to it has. `whose`: one of those below, or a family's or drive's id. */
    private data class Question(val whose: String, val asked: String, val has: String = "")

    private val noes = java.util.concurrent.ConcurrentHashMap<Question, Long>()

    private fun question(asked: Asked): Question? {
        if (asked.method != "GET") return null
        val route = asked.route.map { it.lowercase() }
        return when {
            route == listOf("workspace") -> Question(OWN, "workspace", "workspaceId")
            route == listOf("drive", "spaces") -> Question(FAMILIES, "spaces", "spaces")
            route == listOf("groups") -> Question(FAMILIES, "groups", "groups")
            route.size == 3 && route[0] == "workspaces" && route[2] == "changes" -> Question(route[1], "changes", "changes")
            route.size == 2 && route[0] == "groups" -> Question(route[1], "groups", "members")
            route.size == 3 && route[0] == "groups" && route[2] in listOf("rosters", "identities") -> Question(route[1], route[2], route[2])
            else -> null
        }
    }
    private fun version(asked: Asked) = Question(EVERYONE, "${asked.method} ${asked.route.joinToString("/")}")

    /* In HushOS's own words, whatever its code: a proxy's page refuses nothing. A 401 isn't kept here (`ItemsSaid.session`). */
    fun refused(asked: Asked, status: Int, said: org.json.JSONObject?) {
        if (status == 401 || busy(status) || said?.opt("message") !is String || said.opt("code") !is String) return
        val at = ItemsSaid.now()
        // Also where it is only about that request, which is looked into (`served`).
        if (status == 426) noes[version(asked)] = at
        question(asked)?.let { noes[it] = at }
    }

    /* A good answer; `has` tells whether it holds what one to this question does. */
    fun answered(asked: Asked, has: (String) -> Boolean) {
        if (noes.isEmpty()) return
        val question = question(asked)?.takeIf { has(it.has) } ?: return
        takeOff(asked.since) { it == question || it.whose == EVERYONE }
    }

    /* The server still serves this version, asked at `since`: its 426 to `asked` was about that request alone. */
    fun served(asked: Asked, since: Long) = version(asked).let { one -> takeOff(since) { it == one } }

    private fun takeOff(since: Long, which: (Question) -> Boolean) {
        for ((question, at) in noes) if (at < since && which(question)) noes.remove(question, at)
    }

    /* Whether a no to any of `whose`, or to everyone, stands. */
    fun stands(whose: Set<String>): Boolean = noes.keys.any { it.whose == EVERYONE || it.whose in whose }

    companion object {
        private const val EVERYONE = "everyone"
        const val OWN = "own"
        const val FAMILIES = "families"

        private val sessions = java.util.concurrent.ConcurrentHashMap<String, StandingNoes>()
        fun of(session: Shared.Session): StandingNoes = sessions.computeIfAbsent(ItemsSaid.tag(session.token)) { StandingNoes() }
        /* No account is on this phone any more. */
        fun clear() = sessions.clear()
    }
}
