package com.hushos.app.data.transfers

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

    /*
     * For each picked name, in order: a clash when a file of that name is in the folder, else
     * free. A free name an earlier pick already took gets the next "(n)" name instead, so two
     * picked files never land under one name; there is nothing there to replace, so it isn't
     * asked about. `taken` holds every name in the folder (files and folders, lower case) and
     * gains the free names, for the kept-both names suggested next.
     */
    fun place(names: List<String>, existingFiles: List<String>, taken: MutableSet<String>): List<Placement> {
        val files = existingFiles.map { it.lowercase() }.toSet()
        // Only another pick moves a name on: a file may still share its name with a folder there.
        val picked = HashSet<String>()
        return names.map { name ->
            if (name.lowercase() in files) return@map Placement.Clash
            val free = if (name.lowercase() in picked) freeName(name, taken) else name
            picked.add(free.lowercase())
            taken.add(free.lowercase())
            Placement.Free(free)
        }
    }

    /* The most code points a name may have (the core's check_name). */
    private const val MAX_NAME = 255

    /*
     * "report.pdf" becomes "report (2).pdf", then "(3)", until the name is free; `taken` is lower case. The stem is cut, at a
     * whole code point, so that the name with its suffix fits the limit.
     */
    fun freeName(name: String, taken: Set<String>): String {
        if (name.lowercase() !in taken) return name
        val dot = name.lastIndexOf('.')
        // An extension that leaves no room for a suffix is part of the stem.
        val ext = if (dot > 0 && name.codePointCount(dot, name.length) <= MAX_NAME - 8) name.substring(dot) else ""
        val stem = name.substring(0, name.length - ext.length)
        fun fit(suffix: String): String {
            val room = MAX_NAME - (suffix + ext).let { it.codePointCount(0, it.length) }
            return (if (stem.codePointCount(0, stem.length) <= room) stem else stem.substring(0, stem.offsetByCodePoints(0, room))) + suffix + ext
        }
        for (n in 2..999) { val candidate = fit(" ($n)"); if (candidate.lowercase() !in taken) return candidate }
        return fit(" ${System.nanoTime() % 100000}")
    }
}
