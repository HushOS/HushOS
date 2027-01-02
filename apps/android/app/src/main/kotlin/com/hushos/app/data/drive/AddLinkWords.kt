package com.hushos.app.data.drive

import com.hushos.app.data.vault.TitledAddLink
import com.hushos.app.ui.drive.formatSpace
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

/*
 * What is said of a link that lets people add files (docs/editable-links-design.md 7 and 8), and what tells one from another
 * where several are alike. The web's add-link-words.ts and iOS's AddLinkWords.swift say the same.
 */
object AddLinkWords {
    /* Between the facts of a row. It stays at the end of a line, and the next begins with a word. */
    private const val DOT = "\u00a0· "

    fun files(count: Int): String = if (count == 1) "1 file" else "$count files"
    internal fun capital(text: String): String = text.replaceFirstChar { it.uppercase(Locale.UK) }
    private fun at(iso: String?): Instant? = iso?.let { runCatching { Instant.parse(it) }.getOrNull() }
    private fun date(at: Instant): LocalDate = at.atZone(ZoneId.systemDefault()).toLocalDate()

    // When.

    /* "3 Dec", or "3 Dec 2025" outside this year. */
    fun day(at: Instant, now: Instant = Instant.now()): String =
        DateTimeFormatter.ofPattern(if (date(at).year == date(now).year) "d MMM" else "d MMM yyyy", Locale.UK).format(date(at)).replace("Sept", "Sep")

    /* "today, 14:08", "yesterday" or "3 Dec". */
    internal fun whenever(at: Instant, now: Instant = Instant.now()): String = when (date(at)) {
        date(now) -> "today, ${time(at)}"
        date(now).minusDays(1) -> "yesterday"
        else -> day(at, now)
    }

    /* "today, 14:08", "yesterday, 14:08" or "3 Dec, 14:08": what happened on one day is told apart. */
    internal fun exactly(at: Instant, now: Instant = Instant.now()): String = whenever(at, now).let { if (it.endsWith(time(at))) it else "$it, ${time(at)}" }

    private fun time(at: Instant): String = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(at.atZone(ZoneId.systemDefault()))

    /* "made today, 14:08 by Sam": either is left out where it isn't needed. */
    private fun made(at: String?, by: String?): String? = if (at == null && by == null) null else listOfNotNull("made", at, by?.let { "by $it" }).joinToString(" ")

    // A live one.

    /*
     * What tells a live link from another in the folder by the same maker with the same title or, like it, none: when each
     * was made, and a number where that reads the same too, the first made first.
     */
    data class Apart(val made: String? = null, val number: Int? = null)

    fun tellApart(one: TitledAddLink, among: List<TitledAddLink>, now: Instant = Instant.now()): Apart {
        val alike = among.filter { it.link.madeById == one.link.madeById && it.title.orEmpty() == one.title.orEmpty() }.map { it.link }
        val made = at(one.link.createdAt)?.takeIf { alike.size > 1 }?.let { exactly(it, now) } ?: return Apart()
        val together = alike.mapNotNull { link -> at(link.createdAt)?.let { link.id to it } }.filter { exactly(it.second, now) == made }
            .sortedWith(compareBy({ it.second }, { it.first }))
        return Apart(made, if (together.size > 1) together.indexOfFirst { it.first == one.id }.takeIf { it >= 0 }?.plus(1) else null)
    }

    /*
     * "Can add files · 12 files, 340 MB · used today, 14:08 · ends 22 Jan · password", after "Link 2" where another reads the
     * same. The kind is left out where the row's own heading says it, and how much there is where it is another member's (`by`).
     */
    fun describe(link: AddLinkView, titled: Boolean, by: String? = null, apart: Apart = Apart(), now: Instant = Instant.now()): String = capital(listOfNotNull(
        apart.number?.let { "link $it" },
        if (titled) "can add files" else null,
        made(apart.made, by),
        // A no-break space, so that a narrow row never ends between the number and its unit.
        link.maker?.takeIf { it.files > 0 }?.let { "${files(it.files)}, ${formatSpace(it.bytes).replace(' ', '\u00a0')}" },
        at(link.lastUsedAt)?.let { "used ${whenever(it, now)}" } ?: "not used yet",
        at(link.expiresAt)?.let { "ends ${day(it, now)}" },
        if (link.hasPassword) "password" else null,
    ).joinToString(DOT))

    /*
     * Which one a question is about, after "with": "“Photos”", "the link made today, 14:08", "link 2, made today, 14:08," or
     * "it" where that is plain.
     */
    fun which(title: String?, by: String? = null, apart: Apart = Apart()): String {
        val words = made(apart.made, by)
        val named = title?.ifEmpty { null }?.let { "“$it”" }
        if (named == null && apart.number == null) return words?.let { "the link $it" } ?: "it"
        val facts = listOfNotNull(named, apart.number?.let { "link $it" }, words)
        return if (facts.size > 1) facts.joinToString(", ") + "," else facts[0]
    }

    // Undoing.

    /* What undoing does, from what the server counted just now. It names only what it knows of: a tag counts for nothing there. */
    fun undo(undo: AddLinkUndo): String {
        val does = listOfNotNull(
            if (undo.files > 0) "moves ${files(undo.files)} it brought to the Trash for 30 days" else null,
            if (undo.waiting > 0) "deletes ${files(undo.waiting)} not added yet" else null,
        ).joinToString(" and ")
        return "Undo $does." + when (undo.changed) {
            0 -> ""
            1 -> " 1 file stays, because it was renamed, moved, shared or saved since."
            else -> " ${undo.changed} files stay, because they were renamed, moved, shared or saved since."
        }
    }

    /* "ended today, 14:08 · made by Sam": what is left of one that is over. The server deletes its title and when it was made. */
    fun ended(undo: AddLinkUndo, by: String?, now: Instant = Instant.now()): String =
        listOfNotNull(at(undo.endedAt)?.let { "ended ${exactly(it, now)}" }, made(null, by)).joinToString(DOT)

    /* A row of one that is over. Those that read the same, as two that a family's setting ends at once can, are numbered. */
    data class EndedRow(val undo: AddLinkUndo, val line: String, val number: Int?) {
        val name get() = number?.let { "Link $it ended" } ?: "Link ended"
    }

    /* `nameOf` gives its maker's name in a family, null outside one. */
    fun endedRows(ended: List<AddLinkUndo>, now: Instant = Instant.now(), nameOf: (String) -> String?): List<EndedRow> {
        val lines = ended.map { undo ->
            capital(listOfNotNull(
                at(undo.endedAt)?.let { exactly(it, now) },
                made(null, nameOf(undo.madeById)),
                if (undo.files > 0) "brought ${files(undo.files)}" else null,
                if (undo.waiting > 0) "${files(undo.waiting)} not added yet" else null,
            ).joinToString(DOT))
        }
        var last = 0
        return ended.zip(lines) { undo, line -> EndedRow(undo, line, if (lines.count { it == line } > 1) ++last else null) }
    }

    // Taking in.

    /*
     * "Sam, Ana and 2 others can open this folder, so they’d see these files too." Two are named and the rest counted; null
     * for somebody neither a contact nor an address names. `linked`: so can anyone with a link to it.
     */
    fun seen(people: List<String?>, linked: Boolean, files: Int): String {
        val named = people.filterNotNull().take(2)
        val rest = people.size - named.size
        val who = named + listOfNotNull(
            when {
                rest == 0 -> null
                named.isNotEmpty() -> "$rest ${if (rest == 1) "other" else "others"}"
                else -> if (rest == 1) "Someone else" else "$rest people"
            },
            if (!linked) null else if (people.isEmpty()) "Anyone with a link" else "anyone with a link",
        )
        val list = if (who.size < 2) who.joinToString("") else who.dropLast(1).joinToString(", ") + " and " + who.last()
        return "$list can open this folder, so they’d see ${if (files == 1) "this file" else "these files"} too."
    }

    // What a deletion takes with it.

    /* Beside what else a deletion takes with it, or null where nothing goes. */
    fun lost(waiting: Int): String? =
        if (waiting == 0) null else "${files(waiting)} sent through links ${if (waiting == 1) "isn’t added yet and is" else "aren’t added yet and are"} deleted too."

    const val UNCHECKED = "Couldn’t check for files sent through links."
    /* A number was said before, and the deletion refused. */
    const val MORE_CAME = "More files came in."

    /* `families`: a family's folders go too, each of which can be deleted on its own. */
    fun fromTooMany(families: Boolean): String =
        "Files sent through more than $MAX_WAITING_LINKS links aren’t added yet. Delete ${if (families) "the family’s folders" else "them"} one by one first."

    /* What went before the server refused the rest. */
    fun went(gone: Int): String? = if (gone == 0) null else if (gone == 1) "1 item is already deleted." else "$gone items are already deleted."

    /* On a folder's row in the Trash, or null where nothing keeps it there. */
    fun stays(waiting: Int): String? = if (waiting == 0) null else "Stays while $waiting sent ${if (waiting == 1) "file waits" else "files wait"}"
}

/* How much a link may bring, as it is chosen. `typed`: what was typed for an amount of one's own, in GB. */
data class AddLinkSpace(val choice: Choice, val typed: String = "") {
    sealed interface Choice {
        data class Gigabytes(val count: Long) : Choice
        data object Custom : Choice
        data object None : Choice
    }

    /* What was chosen in bytes, null for no limit. */
    data class Bytes(val count: Long?)

    /* Null where what was typed is no amount. */
    val bytes: Bytes? get() = when (choice) {
        Choice.None -> Bytes(null)
        is Choice.Gigabytes -> Bytes(choice.count * GB)
        // "2,5" where a comma is the decimal sign.
        Choice.Custom -> typed.trim().replace(',', '.').takeIf { Regex("[0-9]{1,6}(\\.[0-9]{1,3})?").matches(it) }
            ?.let { java.math.BigDecimal(it).movePointRight(3).toLong() * GB / 1000 }?.takeIf { it >= LEAST }?.let(::Bytes)
    }

    companion object {
        val AMOUNTS = listOf(1L, 5L, 20L, 100L)
        const val NO_AMOUNT = "Type an amount of at least 0.1 GB."
        private const val GB = 1L shl 30
        /* The least the server takes (MIN_ADD_LINK_SPACE). */
        private const val LEAST = 100L shl 20

        /* 5 GB, or 1 GB where that is more than a tenth of the storage, as on the free plan, or that isn't known. A family's folder starts at 5. */
        fun first(quotaBytes: Long?, inFamily: Boolean) = AddLinkSpace(Choice.Gigabytes(if (inFamily || (quotaBytes ?: 0) >= 50 * GB) 5 else 1))

        /* One a link has now. A typed amount is shown to the megabyte, which every amount made in an app is. */
        fun of(bytes: Long?): AddLinkSpace {
            if (bytes == null) return AddLinkSpace(Choice.None)
            AMOUNTS.firstOrNull { it * GB == bytes }?.let { return AddLinkSpace(Choice.Gigabytes(it)) }
            val shown = java.math.BigDecimal(bytes).multiply(java.math.BigDecimal(1000)).divide(java.math.BigDecimal(GB), 0, java.math.RoundingMode.HALF_UP).movePointLeft(3)
            return AddLinkSpace(Choice.Custom, shown.stripTrailingZeros().toPlainString())
        }
    }
}
