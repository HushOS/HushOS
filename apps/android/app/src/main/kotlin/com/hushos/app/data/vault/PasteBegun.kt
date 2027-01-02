package com.hushos.app.data.vault

import java.util.concurrent.ConcurrentHashMap

/*
 * What a paste made of one item before the drive was full: trying again goes on in the folders that stand, and makes nothing twice.
 * In memory, with its row. One for each item: a folder's has one for everything in it.
 */
class PasteBegun {
    /* The folder or file made here of this item. */
    @Volatile internal var made: String? = null
    private val inside = ConcurrentHashMap<String, PasteBegun>()
    internal fun of(id: String): PasteBegun = inside.getOrPut(id) { PasteBegun() }
    /* Its folder is gone from where it was made, and what was put in it with it. */
    internal fun anew() { made = null; inside.clear() }
}
