package com.hushos.app.data.vault

import java.util.concurrent.ConcurrentHashMap

/*
 * What a paste made of one item, and of all in it, before the drive was full: trying again goes on in the folders that stand, and makes
 * nothing twice there. In memory, with its row. Made counts only in the folder it was made in (`into`): what was moved since is made
 * where it is now, and so is everything of a folder that had to be made anew. Nothing is left out for having been made elsewhere.
 */
class PasteBegun {
    private class Made(val id: String, val into: String)
    private val folders = ConcurrentHashMap<String, Made>()
    private val files = ConcurrentHashMap<String, String>()
    private val asked = ConcurrentHashMap<String, Pair<String, Int?>>()

    /*
     * Whether the file is still what was first asked for, wherever it is by now: saved since, it isn't what was pasted. The change
     * number says of a move's source that it was renamed or moved too.
     */
    internal fun asks(file: String, version: String, changeSeq: Int? = null): Boolean = (version to changeSeq).let { now -> (asked.putIfAbsent(file, now) ?: now) == now }

    internal fun folder(source: String, into: String): String? = folders[source]?.takeIf { it.into == into }?.id
    internal fun madeFolder(source: String, into: String, id: String) { folders[source] = Made(id, into) }
    internal fun hasFile(source: String, into: String): Boolean = files[source] == into
    internal fun madeFile(source: String, into: String) { files[source] = into }
}
