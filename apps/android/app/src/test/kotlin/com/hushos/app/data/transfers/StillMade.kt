package com.hushos.app.data.transfers

import com.hushos.core.Made
import com.hushos.core.MadeItem
import com.hushos.core.madeWith

/*
 * As packages/db's `stillAsMade`, for the stand-in servers: whether `top` and all below it, of the `items` the server has,
 * are what `made` says.
 */
fun stillMade(top: String, made: Made?, items: List<MadeItem>): Boolean {
    val below = items.filter { it.id == top }.toMutableList()
    var at = 0
    while (at < below.size) below[at++].let { above -> below += items.filter { it.parentId == above.id } }
    return made != null && below.fold(null as Made?) { held, item -> madeWith(held, item) } == made
}
