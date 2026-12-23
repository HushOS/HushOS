package com.hushos.app.data.drive

/*
 * What was asked for last, so what is held for a list as it scrolls (its decrypted pictures) has a limit: past it, those not
 * asked for the longest go. They are read from the phone again when their row comes back.
 */
class LastAsked(private val limit: Int) {
    private val keys = LinkedHashSet<String>()

    fun ask(key: String) { keys.remove(key); keys.add(key) }

    /* Those to let go of, once there are more than the limit: down to three quarters of it, so not one at every row. */
    fun over(): Set<String> = if (keys.size > limit) allBut(limit / 4 * 3) else emptySet()

    /* All but the `count` asked for last. */
    fun allBut(count: Int): Set<String> = keys.take((keys.size - count).coerceAtLeast(0)).toSet().also { keys.removeAll(it) }
}
