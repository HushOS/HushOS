package com.hushos.app.data.trust

import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.vault.Opened
import java.time.Instant

/* One item this account shares, with everyone it is shared with and every link to it (Shared's By me). */
data class Outgoing(val id: String, val item: Opened?, val shares: List<OwnedShare>, val links: List<LinkView>)

/* The rows of "shared by me" as one per item, the one shared latest first; its people and links in the order they were added. */
fun outgoingItems(rows: List<SharedByMe>): List<Outgoing> {
    fun at(iso: String?) = iso?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } ?: 0L
    fun first(item: Outgoing) = (item.shares.map { at(it.createdAt) } + item.links.map { at(it.createdAt) }).minOrNull() ?: 0L
    return rows.groupBy { it.node.id }.map { (id, list) ->
        Outgoing(id, list.firstNotNullOfOrNull { it.item }, list.mapNotNull { it.share }.sortedBy { at(it.createdAt) }, list.mapNotNull { it.link }.sortedBy { at(it.createdAt) })
    }.sortedByDescending(::first)
}

private fun firstWord(name: String) = name.trim().split(Regex("\\s+")).first()

/* A person as a row names them: by first name, or whole where two of the item's people share one. */
fun shortName(share: OwnedShare, shares: List<OwnedShare>): String {
    val name = share.granteeName.ifBlank { return share.granteeEmail }
    return if (shares.any { it.granteeId != share.granteeId && firstWord(it.granteeName) == firstWord(name) }) name else firstWord(name)
}

private fun inWords(names: List<String>) = if (names.size < 2) names.joinToString("") else names.dropLast(1).joinToString(", ") + " and " + names.last()

/*
 * Who can open it, in the web's words (outgoing.ts): "Sam and Ana can view, Lee can edit, and anyone with the link", or
 * "Anyone with the link, until 31 Jan". A password is said only when every link asks for one. Past `most` people the first
 * two are named and the rest counted, so the sentence still reaches its end, where the link is.
 */
fun whoCanOpen(shares: List<OwnedShare>, links: List<LinkView>, most: Int = 4, day: (String) -> String?): String {
    fun names(list: List<OwnedShare>) = inWords(list.map { shortName(it, shares) })
    val (editors, viewers) = shares.partition { it.role == "editor" }
    val parts = if (shares.size > most) listOf("${shares.take(2).joinToString(", ") { shortName(it, shares) }} and ${shares.size - 2} others can open it")
    else listOfNotNull(if (viewers.isEmpty()) null else "${names(viewers)} can view", if (editors.isEmpty()) null else "${names(editors)} can edit")
    if (links.isEmpty()) return parts.joinToString(", and ")
    // Open to anyone until the last of them ends; one with no end keeps it open.
    val ends = if (links.any { it.expiresAt == null }) null else links.mapNotNull { it.expiresAt }.maxByOrNull { runCatching { Instant.parse(it).toEpochMilli() }.getOrDefault(0L) }?.let(day)
    val link = "nyone with the link" + if (links.all { it.hasPassword }) " and password" else ""
    if (parts.isEmpty()) return "A$link" + (ends?.let { ", until $it" } ?: "")
    return (parts + ("and a$link" + (ends?.let { " until $it" } ?: ""))).joinToString(", ")
}
