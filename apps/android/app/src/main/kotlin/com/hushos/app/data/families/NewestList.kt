package com.hushos.app.data.families

/*
 * The newest list of families (route 2), whoever in the app asked for it: the screens, a join, a transfer job, the Files app.
 * One for all the session's vaults (FamilySessionState), so it ends with the lock, a sign-out and a change of account. "I'm
 * here" goes by it (Here.kt), never by what a screen shows, since no family may be on screen at all.
 *
 * Newest is the one asked for last, by a counter: two can be asked for in one tick, and answers come in any order. After a
 * take-over was stopped, or news of one, no list asked for before says anything any more, whenever its answer comes.
 * HushOSKit's NewestList.swift is the same.
 */
class NewestList {
    /* `at`: SystemClock.elapsedRealtime. */
    class Ask internal constructor(internal val number: Int, val at: Long)
    class Listed(val groups: List<GroupSummary>, val ask: Ask)

    private var asked = 0
    private var outdated = 0
    private var newest: Listed? = null
    /* Told of each new list, and of each check of a family that ended, on the thread it came on. More than one screen's model may listen. */
    private val listeners = java.util.concurrent.CopyOnWriteArraySet<() -> Unit>()

    val listed: Listed? @Synchronized get() = newest

    /* Before the request goes. */
    @Synchronized fun asks(at: Long): Ask = Ask(++asked, at)

    /* Its answer: true when it is the newest one now. */
    fun came(groups: List<GroupSummary>, ask: Ask): Boolean {
        synchronized(this) {
            if (ask.number <= outdated || ask.number <= (newest?.ask?.number ?: 0)) return false
            newest = Listed(groups, ask)
        }
        looked()
        return true
    }

    @Synchronized fun outdate() {
        outdated = asked
        newest = null
    }

    internal fun listen(told: () -> Unit) { listeners += told }
    internal fun drop(told: () -> Unit) { listeners -= told }
    internal fun looked() = listeners.forEach { it() }
}
