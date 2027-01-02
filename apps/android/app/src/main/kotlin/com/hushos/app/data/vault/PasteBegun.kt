package com.hushos.app.data.vault

import java.util.concurrent.ConcurrentHashMap

/*
 * What a paste made of one item before the drive was full: trying again goes on in the folders that stand, and makes nothing twice.
 * In memory, with its row. One for each item: a folder's has one for everything in it.
 */
class PasteBegun {
    /* The folder or file made here of this item. */
    @Volatile internal var made: String? = null
    /* The version and change number of a file as it was first asked for. Saved since, it isn't what was pasted, nor what there was no room for. */
    @Volatile private var asked: Pair<String, Int?>? = null
    private val inside = ConcurrentHashMap<String, PasteBegun>()
    /* Whether the file is still what was asked for. The change number says of a move's source that it was renamed or moved too. */
    internal fun asks(version: String, changeSeq: Int? = null): Boolean = (version to changeSeq).let { now -> (asked ?: now.also { asked = it }) == now }
    internal fun of(id: String): PasteBegun = inside.getOrPut(id) { PasteBegun() }
    /* Its folder is gone from where it was made, and what was put in it with it. */
    internal fun anew() { made = null; inside.values.forEach { it.anew() } }
}
