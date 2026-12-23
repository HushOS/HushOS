package com.hushos.app.data.account

import com.hushos.app.data.drive.Shared
import java.util.concurrent.Future
import java.util.concurrent.FutureTask
import kotlin.concurrent.thread

/*
 * The registrations of this phone's device under way (`Auth.registerDevice`), by session. A sign-in goes on without its own,
 * so nothing that needs the outcome may take a registration still out for a phone without a key: the device list, the two-step
 * settings and a step before a change wait for it here (`settled`). And only one is out for a session: the server takes the
 * first key it is sent, and that has to be the one another device just approved, never one a session check made meanwhile.
 */
internal object DeviceRegistrations {
    private val running = HashMap<List<String>, FutureTask<Unit>>()
    private fun key(session: Shared.Session) = listOf(session.origin, session.userId, session.token)

    /* `work` begun for `session` on a thread of its own, or what is already out for it. */
    fun begin(session: Shared.Session, work: () -> Unit): Future<Unit> = synchronized(running) {
        // One that is over answers its callers before it leaves the list: it is out no longer, whatever the list says.
        running[key(session)]?.takeIf { !it.isDone }?.let { return it }
        val task = object : FutureTask<Unit>({ work() }) {
            // Its own place only: by now another try may have it.
            override fun done() { synchronized(running) { running.remove(key(session), this) } }
        }
        running[key(session)] = task
        thread(name = "device-registration", isDaemon = true) { task.run() }
        task
    }

    /* Returns once nothing is out for `session`, whatever became of it. Never on the main thread. */
    fun settled(session: Shared.Session?) {
        val out = synchronized(running) { session?.let { running[key(it)] } } ?: return
        runCatching { out.get() }
    }
}
