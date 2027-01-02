package com.hushos.app.data.vault

import java.util.concurrent.ConcurrentHashMap

/*
 * What a paste made of one item before the drive was full: trying again goes on in the folders that stand, and makes nothing twice.
 * In memory, with its row. By each item's own id, for the item and all in it: one that was moved since is still the same one.
 */
class PasteBegun {
    /* `into`: the folder it was made in. */
    private class Made(val id: String, val into: String)
    private val folders = ConcurrentHashMap<String, Made>()
    private val files = ConcurrentHashMap<String, Made>()
    private val asked = ConcurrentHashMap<String, Pair<String, Int?>>()

    /*
     * Whether the file is still what was first asked for: saved since, it isn't what was pasted. The change number says of a move's
     * source that it was renamed or moved too.
     */
    internal fun asks(file: String, version: String, changeSeq: Int? = null): Boolean = (version to changeSeq).let { now -> (asked.putIfAbsent(file, now) ?: now) == now }

    internal fun folder(source: String, into: String): String? = folders[source]?.takeIf { it.into == into }?.id
    internal fun madeFolder(source: String, into: String, id: String) { folders[source] = Made(id, into) }
    internal fun hasFile(source: String): Boolean = files.containsKey(source)
    internal fun madeFile(source: String, into: String, id: String) { files[source] = Made(id, into) }

    /* A folder made here is gone from where it was made, and what was put in it with it. */
    internal fun gone(folder: String) {
        files.values.removeAll { it.into == folder }
        folders.values.removeAll { it.id == folder }
        folders.values.filter { it.into == folder }.forEach { gone(it.id) }
    }
}
