package com.hushos.app.data.account

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first

/*
 * Whether the app stayed on screen since something began. Every time it leaves the screen ends a stay, and whatever has
 * to be for the person in front now (the recovery phrase) takes its stay as it begins and counts only if that stay still
 * `stands`: being in front again at the end says nothing about who is holding the phone. A rotation is not leaving
 * (MainActivity). HushOSKit's Foreground.swift is the same. Main thread only.
 */
class Foreground {
    /* One time in front, from the app coming on screen to its leaving. None (null inside) when taken while away. */
    @JvmInline value class Stay internal constructor(internal val number: Int?)

    private var number = 0
    private val front = MutableStateFlow<Int?>(null)
    private val leavers = mutableListOf<() -> Unit>()

    val stay: Stay get() = Stay(front.value)

    fun stands(stay: Stay): Boolean = stay.number != null && stay.number == front.value

    /* Whether it came on screen: false when it was there already (a rotation). */
    fun entered(): Boolean = (front.value == null).also { came ->
        if (came) since = System.nanoTime()
        front.value = number
    }

    /* When it last came on screen. */
    var since = System.nanoTime()
        private set

    /* The app left the screen: the stay is over before anything that was under way hears of it. */
    fun left() {
        number++
        front.value = null
        for (leaver in leavers.toList()) leaver()
    }

    /* The stay the app is in, once it is on screen. */
    internal suspend fun back(): Stay = Stay(front.filterNotNull().first())

    /* `left` runs each time the app leaves, until what comes back is called. */
    internal fun onLeave(left: () -> Unit): () -> Unit {
        leavers += left
        return { leavers -= left }
    }
}
