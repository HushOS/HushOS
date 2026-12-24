package com.hushos.app.data.drive

/*
 * What many rows say alike (their drive, their folder, who signed them, a type, a kind), held once: read from JSON each row
 * would have a copy of its own. A small table with one place for each hash, so it stays small whatever comes, and two that
 * want one place only cost a copy. Safe from any thread: a value is only ever put in place of an equal or another one.
 */
internal object Alike {
    private val held = arrayOfNulls<Any>(1 shl 12)

    @Suppress("UNCHECKED_CAST")
    fun <T : Any> of(value: T): T {
        val hash = value.hashCode()
        val at = (hash xor (hash ushr 12) xor (hash ushr 24)) and (held.size - 1)
        val same = held[at]
        if (same == value) return same as T
        held[at] = value
        return value
    }

    /* The session ended: nothing of its rows stays. */
    fun forget() = held.fill(null)
}
