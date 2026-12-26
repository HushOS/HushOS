package com.hushos.app.data.photos

import kotlin.math.min

/*
 * Which picture is fetched next as the timeline scrolls: what is on the screen first, then what is just beside it, and only what
 * was wanted last. One that didn't come is asked for again while it is wanted, later each time; at once when the network is back.
 * `now`: in milliseconds. The iPhone's twin is PhotoAsks.swift.
 */
class PhotoAsks<Key : Any>(
    /* Together, so that their addresses are asked for in few requests (`ThumbnailAddresses`). */
    private val atOnce: Int,
) {
    private class Later(val tries: Int, val at: Long)

    private var wanted: List<Key> = emptyList()
    private val running = HashSet<Key>()
    private val later = HashMap<Key, Later>()
    /*
     * Whether what isn't on this phone is fetched. Not while hundreds of small ones fly by: what is here is drawn then, and the
     * rest is asked for once the page rests.
     */
    var fetching = true
        set(now) { field = now; if (now) away.clear() }
    private val away = HashSet<Key>()

    /* In place of everything wanted before; what is on its way comes to its end. */
    fun want(keys: List<Key>) {
        wanted = keys
        later.keys.retainAll(keys.toHashSet())
    }

    /* Those to begin now. */
    fun begin(now: Long, held: (Key) -> Boolean): List<Key> {
        val begun = ArrayList<Key>()
        for (key in wanted) {
            if (running.size >= atOnce) break
            if (key in running) continue
            // Nothing is owed of these: not due again either, or the page would look for them without end.
            if (key in away || held(key)) { later.remove(key); continue }
            if ((later[key]?.at ?: now) > now) continue
            running.add(key)
            begun.add(key)
        }
        return begun
    }

    /* When one that waits is due, if none of its kind ends before; null while no more may begin, as the next that ends says so. */
    val due: Long? get() = if (running.size >= atOnce) null else later.filterKeys { it !in running }.values.minOfOrNull { it.at }

    fun came(key: Key) {
        running.remove(key)
        later.remove(key)
    }

    fun failed(key: Key, now: Long) {
        if (!running.remove(key) || key !in wanted) return
        val tries = later[key]?.tries ?: 0
        later[key] = Later(tries + 1, now + min(FIRST shl min(tries, 4), LONGEST))
    }

    /* The file's own row isn't open yet: a moment, and no failure. */
    fun notYet(key: Key, now: Long) {
        if (!running.remove(key) || key !in wanted) return
        later[key] = Later(later[key]?.tries ?: 0, now + UNOPENED)
    }

    /* It isn't on this phone. */
    fun isAway(key: Key) {
        running.remove(key)
        if (!fetching) away.add(key)
    }

    /* The network is back: whatever waits is due. */
    fun again() = later.clear()

    /* Another session's: what is on its way is nobody's any more. */
    fun forget() { wanted = emptyList(); running.clear(); later.clear(); away.clear() }

    private companion object {
        const val FIRST = 10_000L
        const val LONGEST = 120_000L
        const val UNOPENED = 500L
    }
}
