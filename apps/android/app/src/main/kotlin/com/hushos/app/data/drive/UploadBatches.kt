package com.hushos.app.data.drive

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/* What the server said of one file of a batch (packages/drive/src/api.ts, UploadBegunView, UploadLandedView, UploadRefusedView). */
internal sealed interface UploadSaid {
    /* It takes parts now, or it was begun before and is past that (`open` false). */
    data class Begun(val upload: UploadBegun, val open: Boolean) : UploadSaid
    /*
     * It is a file: this very request made it so (`published`), or an earlier one did, and it may have changed since. `node` is
     * null for one that went for good since.
     */
    data class Landed(val node: NodeView?, val published: Boolean) : UploadSaid
    /* `conflicted`: the upload is held for new keys. `finishing`: it was given some while the completion before is still under way. */
    data class Refused(val code: String, val conflicted: Boolean, val finishing: Boolean) : UploadSaid
    /* No answer to what was asked: a word this app doesn't know, or one about another file. Nothing is taken from it. */
    data object Unclear : UploadSaid
}

/* How the store called each part, in order, as a completion names them. */
internal data class UploadToFinish(val uploadId: String, val parts: JSONArray)

/*
 * Photos' uploads in batches: begun in one folder, finished, and given new keys. Each file is answered for itself, and the same request may be
 * sent again when its answer was lost. `audience`: who may open the folder, as the person agreed to it (`uploadAudienceDigest`).
 */
internal fun DriveApi.beginUploads(workspaceId: String, folderId: String, audience: String, files: List<JSONObject>): List<UploadSaid> =
    answers(write(workspaceId, "/uploads/begin-batch",
        JSONObject().put("workspaceId", workspaceId).put("parentId", folderId).put("audience", audience).put("files", JSONArray(files))),
        files.map { it.getString("versionId") }, "begun") { at, said ->
        val (upload, file) = said.getJSONObject("upload") to files[at]
        fun same(asked: String, answered: String) = asked.equals(answered, ignoreCase = true)
        // Bytes sent to another file's upload would be under a record that isn't theirs.
        if (same(file.getString("versionId"), upload.optString("versionId")) && same(file.getJSONObject("node").getString("id"), upload.optString("nodeId")) &&
            file.getLong("chunkCount") == upload.optLong("chunkCount", -1)) UploadSaid.Begun(UploadBegun.from(said), upload.getString("status") == "open")
        else UploadSaid.Unclear
    }

internal fun DriveApi.completeUploads(workspaceId: String, audience: String, uploads: List<UploadToFinish>): List<UploadSaid> =
    answers(write(workspaceId, "/uploads/complete-batch", JSONObject().put("workspaceId", workspaceId).put("uploads",
        JSONArray(uploads.map { JSONObject().put("id", it.uploadId).put("audience", audience).put("parts", it.parts) }))),
        uploads.map { it.uploadId }, "completed", ::landed)

/* New keys, and what makes a file of it, by the upload held for them (`UploadSaid.Refused.conflicted`). */
internal fun DriveApi.attachUploads(workspaceId: String, audience: String, uploads: List<Pair<String, JSONObject>>): List<UploadSaid> =
    answers(write(workspaceId, "/uploads/attach-batch", JSONObject().put("workspaceId", workspaceId).put("uploads",
        JSONArray(uploads.map { (id, attach) -> JSONObject().put("id", id).put("audience", audience).put("attach", attach) }))),
        uploads.map { it.first }, "completed", ::landed)

/* Only a file that can be read, or `null` in so many words. Anything else in its place says nothing of the file. */
private fun landed(at: Int, said: JSONObject): UploadSaid {
    val published = said.opt("published") as? Boolean ?: return UploadSaid.Unclear
    return when (val node = said.opt("node")) {
        JSONObject.NULL -> UploadSaid.Landed(null, published)
        is JSONObject -> try { UploadSaid.Landed(NodeView.from(node), published) } catch (_: JSONException) { UploadSaid.Unclear }
        else -> UploadSaid.Unclear
    }
}

/* One for each that was asked, in its place, or it is no answer: a file's would be taken for another's. `word`: the one good status. */
private fun DriveApi.answers(reply: JSONObject, ids: List<String>, word: String, good: (Int, JSONObject) -> UploadSaid): List<UploadSaid> {
    val results = reply.getJSONArray("results").objects()
    if (results.map { it.getString("id").lowercase() } != ids.map { it.lowercase() }) throw Unreachable()
    return results.mapIndexed { at, it ->
        when (it.optString("status")) {
            "refused" -> it.optJSONObject("data").let { data -> UploadSaid.Refused(it.getString("code"), data?.optBoolean("conflicted") == true, data?.optString("status") == "completing") }
            word -> good(at, it)
            else -> UploadSaid.Unclear
        }
        // Said of one file, in an answer that is none of the refusals DriveApi hears it in: the keys are read again for the next.
    }.also { answers -> if (answers.any { it is UploadSaid.Refused && it.code == "bad-signature" }) onBadSignature() }
}
