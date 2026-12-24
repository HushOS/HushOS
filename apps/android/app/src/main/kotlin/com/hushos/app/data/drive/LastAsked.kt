package com.hushos.app.data.drive

/*
 * What was asked for last, so what is held for a list as it scrolls (its decrypted pictures) has a limit: past it, those not
 * asked for the longest go. They are read from the phone again when their row comes back.
 *
 * What is drawn asks again once some went, so the limit is well over what one screen shows, some 650 at the very most (tiles on
 * a large display): under that, those let go of would be asked for at once, in the place of others on the same screen, without end.
 */
class LastAsked(private val limit: Int = 1_000) {
    private val keys = LinkedHashSet<String>()

    fun ask(key: String) { keys.remove(key); keys.add(key) }

    /*
     * What was asked for is here, or won't be: whether it is still wanted, and what goes now that there are more than the limit, down to three
     * quarters of it, so not one at every row. Said at every end, also where no picture came: what is asked for is counted until then. Only what is wanted may be held: nothing else is ever let go of.
     */
    fun land(key: String): Landed {
        val gone = if (keys.size > limit) allBut(limit / 4 * 3) else emptySet()
        return Landed(key in keys, gone)
    }

    data class Landed(val wanted: Boolean, val gone: Set<String>)

    /* All but the `count` asked for last, to let go of. */
    fun allBut(count: Int): Set<String> = keys.take((keys.size - count).coerceAtLeast(0)).toSet().also { keys.removeAll(it) }
}
