package com.hushos.app.data.transfers

import com.hushos.core.FreeNames
import com.hushos.core.nameKey
import com.hushos.core.nextName

/*
 * Where each picked file's name lands in its destination folder, worked out per pick in
 * pick order, never by name: two picked files can share a name (chosen from different
 * folders), and each needs its own answer and its own name. iOS has the same rule.
 */
object UploadNames {
    sealed interface Placement {
        /* Nothing of this name is there: it goes under this name, its own or the next free one. */
        data class Free(val name: String) : Placement
        /* A file of this name (whatever its case) is there already, and the person is asked about it. */
        data object Clash : Placement
    }

    /* What two names are compared by: the core's `nameKey`, asked only where a name isn't plain ASCII. */
    fun key(name: String): String = if (name.all { it.code < 128 }) name.lowercase() else nameKey(name)

    /*
     * For each picked name, in order: a clash when a file of that name is in the folder, else
     * free. A free name an earlier pick already took gets the next "(n)" name instead, so two
     * picked files never land under one name; there is nothing there to replace, so it isn't
     * asked about. `taken` holds every name in the folder (files and folders, by `key`) and
     * gains the free names, for the kept-both names suggested next.
     */
    fun place(names: List<String>, existingFiles: List<String>, taken: MutableSet<String>): List<Placement> {
        val files = existingFiles.mapTo(HashSet(), ::key)
        // Only another pick moves a name on: a file may still share its name with a folder there.
        val picked = HashSet<String>()
        // Handed to the core once, at the first name that is another pick's.
        var given: FreeNames? = null
        return names.map { name ->
            if (key(name) in files) return@map Placement.Clash
            val free = if (key(name) in picked) (given ?: FreeNames(taken.toList()).also { given = it }).next(name)
            else name.also { given?.hold(listOf(it)) }
            picked.add(key(free))
            taken.add(key(free))
            Placement.Free(free)
        }
    }

    /*
     * "report.pdf" becomes "report (2).pdf", then "(3)", until the name is free (whatever its case): one rule for every app.
     * For one name; many into one folder ask the core's `FreeNames`, which has what is taken once.
     */
    fun freeName(name: String, taken: Set<String>): String = nextName(name, taken.toList())
}
