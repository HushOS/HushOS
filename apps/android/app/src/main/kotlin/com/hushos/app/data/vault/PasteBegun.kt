package com.hushos.app.data.vault

import java.util.concurrent.ConcurrentHashMap

/*
 * What a paste made of one item, and of all in it, before the drive was full: trying again goes on in the folders that stand, and makes
 * nothing twice there. In memory, with its row. Made counts only in the folder it was made in (`into`): what was moved since is made
 * where it is now, and so is everything of a folder that had to be made anew. Nothing is left out for having been made elsewhere.
 */
class PasteBegun {
    /* By the source and the folder it was made in. */
    private val folders = ConcurrentHashMap<Pair<String, String>, String>()
    private val files = ConcurrentHashMap.newKeySet<Pair<String, String>>()
    private val asked = ConcurrentHashMap<String, Pair<String, Int?>>()

    /*
     * Whether the file is still what was first asked for, wherever it is by now: saved since, it isn't what was pasted. The change
     * number says of a move's source that it was renamed or moved too.
     */
    internal fun asks(file: String, version: String, changeSeq: Int? = null): Boolean = (version to changeSeq).let { now -> (asked.putIfAbsent(file, now) ?: now) == now }

    private val known = ConcurrentHashMap.newKeySet<String>()
    @Volatile private var tried = false

    /*
     * Whether a move found the item at its first try, which looks at all there is. What came into the folder since was never asked for,
     * and would leave its place, maybe for one that others open.
     */
    internal fun knows(id: String): Boolean = if (tried) id in known else { known.add(id); true }
    internal fun triedOnce() { tried = true }

    internal fun folder(source: String, into: String): String? = folders[source to into]
    internal fun madeFolder(source: String, into: String, id: String) { folders[source to into] = id }
    internal fun hasFile(source: String, into: String): Boolean = (source to into) in files
    internal fun madeFile(source: String, into: String) { files.add(source to into) }
}
