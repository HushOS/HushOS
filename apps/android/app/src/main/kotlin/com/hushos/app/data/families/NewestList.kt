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
    /* A refusal asked for after `newest` (which then says what was so before it). */
    private var refusal: Pair<Ask, Throwable>? = null
    /* How many stood so far: what a check of a family began under (FamilyWrites). */
    var refusals = 0
        @Synchronized get
        private set
    /* Told of each new list or refusal, and of each check of a family that ended, on the thread it came on. More than one screen's model may listen. */
    private val listeners = java.util.concurrent.CopyOnWriteArraySet<() -> Unit>()

    val listed: Listed? @Synchronized get() = newest
    /* The refusal that stands: the server's newest word on the list, until one comes. */
    val refused: Throwable? @Synchronized get() = refusal?.second

    /* Before the request goes. */
    @Synchronized fun asks(at: Long): Ask = Ask(++asked, at)

    /*
     * What `ask` ended with, and what holds after it: what the server last said, where that was asked for later, or else its own
     * answer, kept. Settled in one step, `holds` with it, so that no two answers pass each other. No answer is
     * `null`, and comes back as that where nothing later was said.
     */
    fun ended(ask: Ask, answer: Result<List<GroupSummary>>?, holds: (List<GroupSummary>) -> Unit = {}): Result<List<GroupSummary>>? {
        var told = false
        val said = synchronized(this) {
            (since(ask) ?: answer?.also { own ->
                own.onSuccess { groups ->
                    if (ask.number > outdated) { newest = Listed(groups, ask); refusal = null; told = true }
                }.onFailure { refusal = ask to it; refusals++; told = true }
            }).also { it?.onSuccess(holds) }
        }
        if (told) looked()
        return said
    }

    /* What the server last said, where that was asked for after `ask`: whatever `ask` ends with is over then. */
    private fun since(ask: Ask): Result<List<GroupSummary>>? =
        refusal?.takeIf { it.first.number > ask.number }?.let { Result.failure(it.second) }
            ?: newest?.takeIf { it.ask.number > ask.number }?.let { Result.success(it.groups) }

    @Synchronized fun outdate() {
        outdated = asked
        newest = null
    }

    internal fun listen(told: () -> Unit) { listeners += told }
    internal fun drop(told: () -> Unit) { listeners -= told }
    internal fun looked() = listeners.forEach { it() }
}

/*
 * Which families one vault may write into, and the one place that says so: an editor's save and every write's last gate
 * (`finalWriteGate`) ask here each time, right before they send. Yes, while the last check that ended accepted began after
 * the last refusal of the families' list, whichever of the session's vaults met that, and none stands. A list that comes opens
 * nothing by itself. Compared and set under the list's own lock. HushOSKit's FamilyStanding is the same.
 */
class FamilyWrites(private val lists: NewestList) {
    /* `sure`: nothing came in place of an answer since. */
    private class Check(val began: Int, val sure: Boolean)
    private val checks = HashMap<String, Check>()

    /* `began`: the refusals there were as the check began. */
    fun accepted(groupId: String, began: Int) = synchronized(lists) { checks[groupId.lowercase()] = Check(began, sure = true) }
    fun unsure(groupId: String) = synchronized(lists) { checks.computeIfPresent(groupId.lowercase()) { _, last -> Check(last.began, sure = false) }; Unit }
    fun ended(groupId: String) = synchronized(lists) { checks.remove(groupId.lowercase()); Unit }

    fun may(groupId: String): Boolean = synchronized(lists) { checks[groupId.lowercase()]?.let { it.sure && stands(it) } == true }
    /*
     * No check of it ended accepted here since the last refusal, or none did at all (its folders are open before its first one
     * ends): what is on its way waits for the next, which comes by itself.
     */
    fun waits(groupId: String): Boolean = synchronized(lists) { checks[groupId.lowercase()]?.let(::stands) != true }
    /* The list came again and one of them wasn't checked since. One whose check met something that isn't an answer waits for the next round; without a connection it is tried at each tick. */
    val due: Boolean get() = synchronized(lists) { lists.refused == null && checks.values.any { it.sure && !stands(it) } }

    private fun stands(check: Check) = lists.refused == null && check.began == lists.refusals
}
