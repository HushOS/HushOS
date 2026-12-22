package com.hushos.app.data.account

import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/*
 * Sign-ins and removal wipes, once per process. The app's screen and a file picker's sign-in screen each have a view
 * model of their own, so a guard kept in one of them let the other's sign-in land in the middle of its wipe, and the
 * wipe cleared the session just stored. Here every sign-in moves one generation and holds one lock while it writes;
 * a wipe runs under the same lock and only if no sign-in began since the moment it was decided.
 *
 * That lock is held while a sign-in waits for the server, so a sign-out, which waits for nobody, never takes it. The step in
 * which the phone changes hands (`storing`) has a lock of its own, held for what is on this phone only.
 */
object SessionGuard {
    private val hands = ReentrantLock()

    /* A sign-in's session and keys stored, or an account cleared: one at a time. Never held for a server's answer. */
    fun <T> storing(block: () -> T): T = hands.withLock(block)

    private val lock = ReentrantLock()
    @Volatile private var generation = 0L

    /* Where sign-ins stand now; a wipe decided at this point passes it to wipeUnlessSignedInSince. */
    fun seen(): Long = generation

    /* A sign-in: waits for a wipe under way, and drops any wipe decided before it began. */
    fun <T> signingIn(block: () -> T): T = lock.withLock {
        generation++
        block()
    }

    /* Runs `wipe` unless a sign-in began after `seen`, in which case it returns null and touches nothing. */
    fun <T> wipeUnlessSignedInSince(seen: Long, wipe: () -> T): T? = lock.withLock {
        if (generation != seen) null else wipe()
    }
}
