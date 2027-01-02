package com.hushos.app.data.drive

import org.json.JSONArray
import org.json.JSONObject

/*
 * Links that let whoever has them add files to a folder and see nothing of it (docs/editable-links-design.md 3), as their
 * maker's phone uses them: what the server answers and how it is asked. Making and changing one is VaultAddLinks.kt, and
 * taking in what came VaultTakingIn.kt. Everything sealed is the core's (`drive/add_links.rs`).
 */
data class AddLinkView(
    val id: String, val nodeId: String, val madeById: String, val hasPassword: Boolean,
    /* Bytes; null for no limit of its own. */
    val spaceLimit: Long?,
    val expiresAt: String, val lastUsedAt: String?, val createdAt: String, val maker: Maker?,
) {
    /*
     * What only its maker is served. `generation`: the password it is on, from 1; every change names it. `waiting`: files not
     * taken in yet, among all it brought that is still here (`files`, `bytes`).
     */
    data class Maker(val generation: ULong, val title: String, internal val record: String, val waiting: Int, val files: Int, val bytes: Long)

    companion object {
        fun from(json: JSONObject) = AddLinkView(
            json.rowId("id"), json.rowId("nodeId"), json.rowId("madeById"), json.getBoolean("hasPassword"), json.nullableString("spaceLimit")?.toLong(),
            json.getString("expiresAt"), json.nullableString("lastUsedAt"), json.getString("createdAt"),
            json.optJSONObject("maker")?.let {
                Maker(it.getLong("generation").toULong(), it.getString("title"), it.getString("record"), it.getInt("waiting"), it.getInt("files"), it.getString("bytes").toLong())
            },
        )
    }
}

/*
 * What undoing one would do, as the server counted it when asked. `endedAt`: null while it is live, and past its date until
 * the server has ended it. `files` would go to the Trash, `changed` stay because somebody changed them since, and `waiting`
 * would be deleted; `waitingUntil` says when the last of those came, and is sent back so that none that came after goes.
 */
data class AddLinkUndo(
    val linkId: String, val madeById: String, val endedAt: String?, val files: Int, val changed: Int, val waiting: Int, val waitingUntil: String?,
) {
    companion object {
        fun from(json: JSONObject) = AddLinkUndo(json.rowId("linkId"), json.rowId("madeById"), json.nullableString("endedAt"),
            json.getInt("files"), json.getInt("changed"), json.getInt("waiting"), json.nullableString("waitingUntil"))
    }
}

/* A folder's live links, and what can be undone of any it has or had. */
data class AddLinksView(val links: List<AddLinkView>, val undo: List<AddLinkUndo>)

/* A page of what waits to be taken in, wherever it is. */
internal data class WaitingPage(val links: List<Link>, val files: List<File>, val after: String?) {
    /* `nodeId`: the folder it was sent to. `path`: that folder and those above it, the outermost first; `trashed`: as many of them as are in the Trash. */
    data class Link(val id: String, val workspaceId: String, val nodeId: String, val generation: ULong, val record: String, val path: List<String>, val trashed: List<String>)
    data class File(
        val id: String, val linkId: String, val objectId: String, val keyEnvelope: String, val body: String, val contentSuite: UInt,
        val chunkCount: ULong, val contentNonce: String, val ciphertextSize: String, val url: String,
    )

    companion object {
        private fun JSONArray.strings() = (0 until length()).map(::getString)
        fun from(json: JSONObject) = WaitingPage(
            json.getJSONArray("links").objects().map {
                Link(it.rowId("id"), it.rowId("workspaceId"), it.rowId("nodeId"), it.getLong("generation").toULong(), it.getString("record"),
                    it.getJSONArray("path").strings(), it.getJSONArray("trashed").strings())
            },
            json.getJSONArray("files").objects().map {
                File(it.rowId("id"), it.rowId("linkId"), it.rowId("objectId"), it.getString("keyEnvelope"), it.getString("body"), it.getInt("contentSuite").toUInt(),
                    it.getLong("chunkCount").toULong(), it.getString("contentNonce"), it.getString("ciphertextSize"), it.getString("url"))
            },
            json.nullableString("after"),
        )
    }
}

/* What became of one file, in the order asked. */
internal data class TakenInAnswer(val id: String, val status: String, val node: NodeView?, val code: String?)

/* Whether the server has these links switched on. */
internal fun DriveApi.addLinksOn(): Boolean = get("/capabilities").optBoolean("addLinks")

internal fun DriveApi.addLinks(nodeId: String, workspaceId: String): AddLinksView = get("/nodes/$nodeId/add-links" + q("workspaceId" to workspaceId)).let { json ->
    AddLinksView(json.getJSONArray("links").objects().map(AddLinkView::from), json.getJSONArray("undo").objects().map(AddLinkUndo::from))
}

/* Every one this account made that is live, with its folder to name it. */
internal fun DriveApi.myAddLinks(): List<Pair<AddLinkView, NodeView>> =
    get("/add-links/mine").getJSONArray("links").objects().map { AddLinkView.from(it) to NodeView.from(it.getJSONObject("node")) }

internal fun DriveApi.createAddLink(nodeId: String, workspaceId: String, body: JSONObject): AddLinkView =
    AddLinkView.from(write(workspaceId, "/nodes/$nodeId/add-links", body.put("workspaceId", workspaceId)).getJSONObject("link"))

internal fun DriveApi.updateAddLink(linkId: String, workspaceId: String, body: JSONObject): AddLinkView =
    AddLinkView.from(write(workspaceId, "/add-links/$linkId", body.put("workspaceId", workspaceId), "PATCH").getJSONObject("link"))

/* One that is over already is done. */
internal fun DriveApi.stopAddLink(linkId: String, workspaceId: String) {
    try { write(workspaceId, "/add-links/$linkId", JSONObject().put("workspaceId", workspaceId), "DELETE") } catch (_: AlreadyEnded) {}
}

/* Turns it off too, if it is on. Cut off part way, asking again goes on. How many files went to the Trash. */
internal fun DriveApi.undoAddLink(linkId: String, workspaceId: String, waitingUntil: String?): Int =
    write(workspaceId, "/add-links/$linkId/undo", JSONObject().put("workspaceId", workspaceId).put("waitingUntil", waitingUntil ?: JSONObject.NULL)).getInt("trashed")

internal fun DriveApi.waitingFiles(after: String?): WaitingPage = WaitingPage.from(get("/add-links/waiting" + if (after != null) q("after" to after) else ""))

/* How many wait for each link, anybody's, in folders this account may delete for good; `trash` and `upTo`: only what emptying that drive's Trash takes. */
internal fun DriveApi.waitingCounts(trash: String?, upTo: String?): List<WaitingCount> =
    get("/add-links/waiting/counts" + if (trash != null) q("trash" to trash, "upTo" to upTo) else "").getJSONArray("links").objects().map(WaitingCount::from)

internal fun DriveApi.takeIn(files: List<JSONObject>, workspaceId: String, beforeSend: () -> Unit): List<TakenInAnswer> =
    write(workspaceId, "/add-links/waiting/take-in", JSONObject().put("workspaceId", workspaceId).put("files", JSONArray(files)), onSend = beforeSend)
        .getJSONArray("results").objects().map { TakenInAnswer(it.getString("id"), it.getString("status"), it.optJSONObject("node")?.let(NodeView::from), it.nullableString("code")) }
        // Said of one file in an answer that is none of the refusals DriveApi hears it in: the keys are read again for the next round.
        .also { answers -> if (answers.any { it.code == "bad-signature" }) onBadSignature() }

/* For good. One that is gone already is no failure. */
internal fun DriveApi.deleteWaiting(id: String, linkId: String, workspaceId: String, beforeSend: () -> Unit) {
    write(workspaceId, "/add-links/$linkId/waiting/$id", JSONObject().put("workspaceId", workspaceId), "DELETE", beforeSend)
}
