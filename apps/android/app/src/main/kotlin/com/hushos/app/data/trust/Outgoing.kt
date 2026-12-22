package com.hushos.app.data.trust

import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.vault.Opened
import java.time.Instant

/* One item this account shares, with everyone it is shared with and every link to it (Shared's By me). */
data class Outgoing(val id: String, val item: Opened?, val shares: List<OwnedShare>, val links: List<LinkView>)

/* The rows of "shared by me" as one per item, the one shared last first, by its newest share or link; its people and links in the order they were added. */
fun outgoingItems(rows: List<SharedByMe>): List<Outgoing> {
    fun at(iso: String?) = iso?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } ?: 0L
    fun latest(item: Outgoing) = (item.shares.map { at(it.createdAt) } + item.links.map { at(it.createdAt) }).maxOrNull() ?: 0L
    return rows.groupBy { it.node.id }.map { (id, list) ->
        Outgoing(id, list.firstNotNullOfOrNull { it.item }, list.mapNotNull { it.share }.sortedBy { at(it.createdAt) }, list.mapNotNull { it.link }.sortedBy { at(it.createdAt) })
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
fun opensStill(link: LinkView, now: Instant = Instant.now()) = link.expiresAt?.let { runCatching { Instant.parse(it) }.getOrNull() }?.isAfter(now) != false

/*
 * Whom an item is shared with, in the web's words (outgoing.ts): "Shared with Sam and Ana to view, Lee to edit, and anyone
 * with the link until 31 Jan". Only what this person shared: a folder above it, or someone else in the family, may open it
 * to more, so it never says who can open it. Past `most` people the first two are named and the rest counted. A link that
 * asks for a password is said apart from one that opens to anyone, and one past its end isn't said.
 */
fun sharedWith(shares: List<OwnedShare>, links: List<LinkView>, most: Int = 4, now: Instant = Instant.now(), day: (String) -> String?): String {
    fun names(list: List<OwnedShare>) = inWords(list.map { shortName(it, shares) })
    fun at(iso: String) = runCatching { Instant.parse(iso) }.getOrNull()
    // When the last of them ends; nothing while one has no end.
    fun until(list: List<LinkView>) = if (list.any { it.expiresAt == null }) "" else list.mapNotNull { it.expiresAt }.maxByOrNull { at(it)?.toEpochMilli() ?: 0L }?.let(day)?.let { " until $it" }.orEmpty()
    val (editors, viewers) = shares.partition { it.role == "editor" }
    val (locked, open) = links.filter { opensStill(it, now) }.partition { it.hasPassword }
    val parts = listOfNotNull(
        if (shares.size > most) "${shares.take(2).joinToString(", ") { shortName(it, shares) }} and ${shares.size - 2} others" else null,
        if (shares.size > most || viewers.isEmpty()) null else "${names(viewers)} to view",
        if (shares.size > most || editors.isEmpty()) null else "${names(editors)} to edit",
        if (open.isEmpty()) null else "anyone with the link${until(open)}",
        if (locked.isEmpty()) null else if (open.isEmpty()) "anyone with the link and its password${until(locked)}" else "anyone with the password for another link${until(locked)}",
    )
    if (parts.isEmpty()) return if (links.size == 1) "Its link has ended" else "Its links have ended"
    return "Shared with " + if (parts.size == 1) parts[0] else parts.dropLast(1).joinToString(", ") + ", and " + parts.last()
}
