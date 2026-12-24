package com.hushos.app.data.trust

import com.hushos.app.data.drive.AddLinkWords
import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.vault.MyAddLinkEntry
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.TitledAddLink
import java.time.Instant

/*
 * One item this account shares, with everyone it is shared with and every link to it (Shared's By me). `adding`: the links
 * that let people add files, which open the folder to nobody.
 */
data class Outgoing(val id: String, val item: Opened?, val shares: List<OwnedShare>, val links: List<LinkView>, val adding: List<TitledAddLink> = emptyList()) {
    /* Whether any link to it still opens it, or still takes files. */
    fun anyLink(now: Instant = Instant.now()) = links.any { opensStill(it, now) } || adding.any { stands(it.link.expiresAt, now) }
}

/* The rows of "shared by me" as one per item, the one shared last first, by its newest share or link; its people and links in the order they were added. */
fun outgoingItems(rows: List<SharedByMe>, adding: List<MyAddLinkEntry> = emptyList()): List<Outgoing> {
    fun at(iso: String?) = iso?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } ?: 0L
    fun latest(item: Outgoing) = (item.shares.map { it.createdAt } + item.links.map { it.createdAt } + item.adding.map { it.link.createdAt }).maxOfOrNull(::at) ?: 0L
    val shared = rows.groupBy { it.node.id }
    val adds = adding.groupBy { it.node.id }
    return (shared.keys + adds.keys).map { id ->
        val list = shared[id].orEmpty()
        val own = adds[id].orEmpty()
        Outgoing(id, list.firstNotNullOfOrNull { it.item } ?: own.firstNotNullOfOrNull { it.folder }, list.mapNotNull { it.share }.sortedBy { at(it.createdAt) },
            list.mapNotNull { it.link }.sortedBy { at(it.createdAt) }, own.map { it.titled }.sortedBy { at(it.link.createdAt) })
    }.sortedByDescending(::latest)
}

private fun firstWord(name: String) = name.trim().split(Regex("\\s+")).first()

/* A person as a row names them: by first name, or whole where two of the item's people share one. */
fun shortName(share: OwnedShare, shares: List<OwnedShare>): String {
    val name = share.granteeName.ifBlank { return share.granteeEmail }
    return if (shares.any { it.granteeId != share.granteeId && firstWord(it.granteeName) == firstWord(name) }) name else firstWord(name)
}

private fun inWords(names: List<String>) = if (names.size < 2) names.joinToString("") else names.dropLast(1).joinToString(", ") + " and " + names.last()

/* Whether a link still opens: one past its end is only there to be turned off. */
fun opensStill(link: LinkView, now: Instant = Instant.now()) = stands(link.expiresAt, now)
private fun stands(end: String?, now: Instant) = end?.let { runCatching { Instant.parse(it) }.getOrNull() }?.isAfter(now) != false

/*
 * Whom an item is shared with, in the web's words (outgoing.ts): "Shared with Sam and Ana to view, Lee to edit, and anyone
 * with the link until 31 Jan". Only what this person shared: a folder above it, or someone else in the family, may open it
 * to more, so it never says who can open it. Past `most` people the first two are named and the rest counted. A link that
 * asks for a password is said apart from one that opens to anyone, and one past its end isn't said. A link to add files
 * shares nothing, so it has a sentence of its own; beside one to view, both are said there at once: "Links to view, and to
 * add files until 22 Jan".
 */
fun sharedWith(shares: List<OwnedShare>, links: List<LinkView>, adding: List<TitledAddLink> = emptyList(), most: Int = 4, now: Instant = Instant.now(),
               day: (String) -> String?): String {
    fun names(list: List<OwnedShare>) = inWords(list.map { shortName(it, shares) })
    fun at(iso: String) = runCatching { Instant.parse(iso) }.getOrNull()
    // When the last of them ends; nothing while one has no end.
    fun until(ends: List<String?>) = if (ends.any { it == null }) "" else ends.filterNotNull().maxByOrNull { at(it)?.toEpochMilli() ?: 0L }?.let(day)?.let { " until $it" }.orEmpty()
    fun listed(parts: List<String>) = if (parts.size == 1) parts[0] else parts.dropLast(1).joinToString(", ") + ", and " + parts.last()
    val (editors, viewers) = shares.partition { it.role == "editor" }
    val live = links.filter { opensStill(it, now) }
    val adds = adding.map { it.link }.filter { stands(it.expiresAt, now) }
    val (locked, open) = live.partition { it.hasPassword }.let { (yes, no) -> yes.map { it.expiresAt } to no.map { it.expiresAt } }
    val (addLocked, addOpen) = adds.partition { it.hasPassword }.let { (yes, no) -> yes.map { it.expiresAt } to no.map { it.expiresAt } }
    val both = live.isNotEmpty() && adds.isNotEmpty()

    val parts = listOfNotNull(
        if (shares.size > most) "${shares.take(2).joinToString(", ") { shortName(it, shares) }} and ${shares.size - 2} others" else null,
        if (shares.size > most || viewers.isEmpty()) null else "${names(viewers)} to view",
        if (shares.size > most || editors.isEmpty()) null else "${names(editors)} to edit",
        if (both || open.isEmpty()) null else "anyone with the link${until(open)}",
        if (both || locked.isEmpty()) null else if (open.isEmpty()) "anyone with the link and its password${until(locked)}" else "anyone with the password for another link${until(locked)}",
    )
    val adders = if (both) emptyList() else listOfNotNull(
        if (addOpen.isEmpty()) null else "anyone with the link can add files${until(addOpen)}",
        if (addLocked.isEmpty()) null else if (addOpen.isEmpty()) "anyone with the link and its password can add files${until(addLocked)}" else "anyone with the password for another link${until(addLocked)}",
    )
    val kinds = if (!both) emptyList() else listOfNotNull(
        if (open.isEmpty()) null else "to view${until(open)}",
        if (locked.isEmpty()) null else "to view with a password${until(locked)}",
        if (addOpen.isEmpty()) null else "to add files${until(addOpen)}",
        if (addLocked.isEmpty()) null else "to add files with a password${until(addLocked)}",
    )
    val sentences = listOfNotNull(
        if (parts.isEmpty()) null else "Shared with " + listed(parts),
        if (kinds.isEmpty()) null else "Links " + listed(kinds),
        if (adders.isEmpty()) null else AddLinkWords.capital(adders.joinToString(", and ")),
    )
    if (sentences.isEmpty()) return if (links.size + adding.size == 1) "Its link has ended" else "Its links have ended"
    return sentences.joinToString(". ")
}
