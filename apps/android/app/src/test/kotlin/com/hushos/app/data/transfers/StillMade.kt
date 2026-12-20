package com.hushos.app.data.transfers

import com.hushos.core.Made
import com.hushos.core.MadeItem
import com.hushos.core.madeWith

/*
 * As packages/db's `stillAsMade`, for the stand-in servers: whether `top` and all below it, of the `items` the server has,
 * are what `said` says, and in the Trash since it says (`trashedAt`: the server's own time for it).
 */
fun stillMade(top: String, said: MadeAndTrashed?, trashedAt: String?, items: List<MadeItem>): Boolean {
    if (said == null || said.trashedAt != trashedAt) return false
    val below = items.filter { it.id == top }.toMutableList()
    var at = 0
    while (at < below.size) below[at++].let { above -> below += items.filter { it.parentId == above.id } }
    return below.fold(Made(said.made.key, 0u, "0".repeat(64)), ::madeWith) == said.made
}
