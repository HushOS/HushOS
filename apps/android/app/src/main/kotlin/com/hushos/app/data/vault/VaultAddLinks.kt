package com.hushos.app.data.vault

import com.hushos.app.data.drive.AddLinkUndo
import com.hushos.app.data.drive.AddLinkView
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.IdField
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.addLinks
import com.hushos.app.data.drive.addLinksOn
import com.hushos.app.data.drive.createAddLink
import com.hushos.app.data.drive.myAddLinks
import com.hushos.app.data.drive.putId
import com.hushos.app.data.drive.stopAddLink
import com.hushos.app.data.drive.undoAddLink
import com.hushos.app.data.drive.updateAddLink
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.core.AddLinkSeal
import com.hushos.core.MyAddLink
import com.hushos.core.addLinkReseal
import com.hushos.core.addLinkRetitle
import com.hushos.core.addLinkTitle
import com.hushos.core.addLinkUrl
import com.hushos.core.addPageUrl
import org.json.JSONObject
import java.time.Instant
import java.time.temporal.ChronoUnit

/*
 * Making and managing this account's links that let people add files (docs/editable-links-design.md 7 and 8). A link's
 * record is sealed under the settings key, so any of its maker's devices can show its address, change it, and open what was
 * sent through it; the folder's own key is no part of it.
 */

/* What a link's maker chooses. `title`: shown to whoever opens it, empty for none. `spaceLimit`: bytes, null for no limit of its own. */
data class AddLinkChoices(val title: String, val password: String?, val spaceLimit: Long?, val expiresAt: Instant)

/* What is changed about one; what is null stays. A new password ends every page that is open, and the address stays. */
data class AddLinkChange(val title: String? = null, val password: To<String?>? = null, val spaceLimit: To<Long?>? = null, val expiresAt: Instant? = null) {
    data class To<T>(val value: T)
    val changesNothing get() = this == AddLinkChange()
}

/* A link with its title as this account opens it: empty for none, null for one that isn't its own or doesn't open here. */
data class TitledAddLink(val link: AddLinkView, val title: String?) { val id get() = link.id }

data class FolderAddLinks(val links: List<TitledAddLink> = emptyList(), val undo: List<AddLinkUndo> = emptyList()) {
    /* The links that are over and have something to undo, in the server's order. One past its date is over before the server has ended it. */
    val ended: List<AddLinkUndo> get() = undo.filter { one -> links.none { it.id == one.linkId } }
}

/* One this account made, with its folder, for By me: `folder` is null where it doesn't open here. */
data class MyAddLinkEntry(val titled: TitledAddLink, val node: NodeView, val folder: Opened?)

/* Whether the server offers them: one that has never heard of the question doesn't. Throws where it hasn't said: a link made then would be one to view. */
fun Vault.addLinksOffered(): Boolean = try { api.addLinksOn() } catch (_: NotFound) { false } catch (error: ApiError) { if (error.status == 501) false else throw error }

// Looking.

/* A folder's live links, and what each it has or had could undo. */
fun Vault.addLinks(folder: Opened): FolderAddLinks = api.addLinks(folder.id, folder.node.workspaceId).let { served ->
    FolderAddLinks(titled(served.links.map { it to folder.node.workspaceId }), served.undo)
}

fun Vault.myAddLinks(): List<MyAddLinkEntry> {
    val rows = api.myAddLinks()
    openInPlace(rows.map { it.second })
    return rows.zip(titled(rows.map { (link, node) -> link to node.workspaceId })) { (_, node), titled ->
        MyAddLinkEntry(titled, node, item(node.workspaceId, node.id))
    }
}

/* Rows not opened yet since the app started: in their drive, under the folders above them, which are asked for only where they aren't open either. */
private fun Vault.openInPlace(rows: List<NodeView>) {
    // Once the server doesn't answer, nothing more is asked for the other rows: the list waits once.
    var asks = true
    for (node in rows) {
        if (item(node.workspaceId, node.id) != null || runCatching { open(node) }.isSuccess || !asks) continue
        try {
            // This account's own drive, which its top folder opens under.
            asks = false
            loadWorkspace()
            asks = true
            node.parentId?.let { openChain(it, node.workspaceId) }
            open(node)
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (error is Unreachable) asks = false
        }
    }
}

/* Titles that can't be opened leave the links all the same: they are there. */
private fun Vault.titled(links: List<Pair<AddLinkView, String>>): List<TitledAddLink> {
    val key = if (links.none { it.first.maker != null }) null else try { marksKey(null, create = false, served = null)?.key } catch (error: Exception) { error.rethrowIfCancelled(); null }
    return links.map { (link, workspaceId) ->
        val maker = link.maker
        TitledAddLink(link, if (key == null || maker == null) null else runCatching { addLinkTitle(mine(link, workspaceId), key, maker.title) }.getOrNull())
    }
}

/* One of this account's own, as the core opens it. */
private fun Vault.mine(link: AddLinkView, workspaceId: String): MyAddLink {
    val maker = link.maker ?: throw ApiError(403, "Only whoever made this link can change it.")
    return MyAddLink(api.session.userId, workspaceId.lowercase(), link.nodeId.lowercase(), link.id.lowercase(), maker.generation, maker.record)
}

internal fun Vault.linksKey(create: Boolean): ByteArray =
    marksKey(null, create, served = null)?.key ?: throw ApiError(500, "Your settings key couldn’t be read. Try again.")

/* The whole address of one of this account's own. */
fun Vault.addLinkUrlOf(link: AddLinkView, workspaceId: String): String = addLinkUrl(mine(link, workspaceId), linksKey(create = false), api.session.origin)

// Making and changing.

fun Vault.createAddLink(folder: Opened, choices: AddLinkChoices): Pair<AddLinkView, String> {
    val key = linksKey(create = true)
    val ws = folder.node.workspaceId
    // It says whose folder this is, which the address names.
    prepareLedger()
    return writing {
        familyTarget(ws)
        val id = IdField.LINK.mint(ws)
        val made = areaLedger.addLinkCreate(api.session.userId, ws.lowercase(), folder.id.lowercase(), id.id.lowercase(), key, choices.password, choices.title, null)
        val url = addPageUrl(api.session.origin, made.token, made.secret)
        val body = made.seal.json().putId(id).put("token", made.token).put("spaceLimit", choices.spaceLimit?.toString() ?: JSONObject.NULL).put("expiresAt", end(choices.expiresAt))
        api.createAddLink(folder.id, ws, body) to url
    }
}

fun Vault.updateAddLink(link: AddLinkView, workspaceId: String, change: AddLinkChange): AddLinkView = try {
    sendAddLinkChange(link, workspaceId, change)
} catch (refused: ApiError) {
    // A new password seals the title again: another device's newer one is read first, and nothing else that changed.
    val now = if (refused.status != 409 || refused.code != "stale") null else api.addLinks(link.nodeId, workspaceId).links.firstOrNull { it.id == link.id }
    if (now?.maker == null || now.maker.generation != link.maker?.generation || now.maker.title == link.maker.title) throw refused
    sendAddLinkChange(now, workspaceId, change)
}

private fun Vault.sendAddLinkChange(link: AddLinkView, workspaceId: String, change: AddLinkChange): AddLinkView {
    val at = mine(link, workspaceId)
    val sealedTitle = link.maker?.title.orEmpty()
    val body = JSONObject().put("generation", at.generation.toLong())
    if (change.password != null) {
        body.put("seal", addLinkReseal(at, linksKey(create = false), change.password.value, change.title, sealedTitle).json())
        // Held to the title it kept: one changed since is read first, never put back.
        if (change.title == null) body.put("titleWas", sealedTitle)
    } else if (change.title != null) {
        body.put("title", addLinkRetitle(at, linksKey(create = false), change.title))
    }
    change.spaceLimit?.let { body.put("spaceLimit", it.value?.toString() ?: JSONObject.NULL) }
    change.expiresAt?.let { body.put("expiresAt", end(it)) }
    return writing {
        familyTarget(workspaceId)
        api.updateAddLink(link.id, workspaceId, body)
    }
}

private fun end(at: Instant) = at.truncatedTo(ChronoUnit.SECONDS).toString()

private fun AddLinkSeal.json(): JSONObject = JSONObject().put("salt", salt).put("box", keyBox).put("title", title).put("makerRecord", makerRecord)
    .put("passHash", passHash).put("hasPassword", hasPassword)

// Ending.

fun Vault.stopAddLink(linkId: String, workspaceId: String) = writing {
    familyTarget(workspaceId)
    api.stopAddLink(linkId, workspaceId)
}

/* Turns it off, deletes what waits and moves what is still the link's alone to the Trash. How many went there. */
fun Vault.undoAddLink(undo: AddLinkUndo, workspaceId: String): Int = writing {
    familyTarget(workspaceId)
    api.undoAddLink(undo.linkId, workspaceId, undo.waitingUntil)
}
