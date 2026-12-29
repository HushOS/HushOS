package com.hushos.app.data.families

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/*
 * The families that ended for an account of this process (FamilySync.end), whichever of its vaults or jobs found it: a count that only
 * grows, and where it stood at each folder's last end. The screens hold the count from when they opened something (an editor, one
 * waiting to come back, a notice about one) and ask whether its folder's family ended since: being let in again takes nothing of that
 * back, so an end is heard however soon the next acceptance follows. What was unsaved in the folders is gone by then.
 */
object FamilyEnds {
    private val last = HashMap<Pair<String, String>, Long>()
    private val _count = MutableStateFlow(0L)
    val count: StateFlow<Long> = _count.asStateFlow()

    fun ended(userId: String, workspaceId: String, since: Long): Boolean = synchronized(last) { (last[key(userId, workspaceId)] ?: 0L) > since }

    internal fun post(userId: String, workspaces: Collection<String>) = synchronized(last) {
        val now = _count.value + 1
        for (workspace in workspaces) last[key(userId, workspace)] = now
        _count.value = now
    }

    private fun key(userId: String, workspaceId: String) = userId.lowercase() to workspaceId.lowercase()
}
