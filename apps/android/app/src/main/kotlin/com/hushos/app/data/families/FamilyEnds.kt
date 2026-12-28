package com.hushos.app.data.families

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/*
 * The folders of families that ended for an account (FamilySync.end), as any vault or job of this process found them: the screens
 * hear of it here. They only follow: what was unsaved in the folders is gone by then.
 */
object FamilyEnds {
    private val _folders = MutableStateFlow<Set<Pair<String, String>>>(emptySet())
    val folders: StateFlow<Set<Pair<String, String>>> = _folders.asStateFlow()

    fun has(userId: String, workspaceId: String): Boolean = userId.lowercase() to workspaceId.lowercase() in _folders.value

    internal fun post(userId: String, workspaces: Collection<String>) = _folders.update { it + of(userId, workspaces) }

    /* Accepted again (invited back). */
    internal fun over(userId: String, workspaces: Collection<String>) = _folders.update { it - of(userId, workspaces) }

    private fun of(userId: String, workspaces: Collection<String>) = workspaces.map { userId.lowercase() to it.lowercase() }.toSet()
}
