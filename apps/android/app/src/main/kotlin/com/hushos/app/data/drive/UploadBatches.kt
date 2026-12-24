package com.hushos.app.data.drive

import org.json.JSONArray
import org.json.JSONObject

/* What the server said of one file of a batch (packages/drive/src/api.ts, UploadBegunView, UploadLandedView, UploadRefusedView). */
internal sealed interface UploadSaid {
    /* It takes parts now, or it was begun before and is past that (`open` false). */
    data class Begun(val upload: UploadBegun, val open: Boolean) : UploadSaid
    /* It is a file. `node` is null for one that went for good since. */
    data class Landed(val node: NodeView?) : UploadSaid
    /* `conflicted`: the upload is held for new keys. */
    data class Refused(val code: String, val conflicted: Boolean) : UploadSaid
}

/* How the store called each part, in order, as a completion names them. */
internal data class UploadToFinish(val uploadId: String, val parts: JSONArray)

/*
 * Photos' uploads in batches: begun in one folder, and finished. Each file is answered for itself, and the same request may be
 * sent again when its answer was lost. `audience`: who may open the folder, as the person agreed to it (`uploadAudienceDigest`).
 */
internal fun DriveApi.beginUploads(workspaceId: String, folderId: String, audience: String, files: List<JSONObject>): List<UploadSaid> =
    answers(write(workspaceId, "/uploads/begin-batch",
        JSONObject().put("workspaceId", workspaceId).put("parentId", folderId).put("audience", audience).put("files", JSONArray(files))),
        files.map { it.getString("versionId") }) { UploadSaid.Begun(UploadBegun.from(it), it.getJSONObject("upload").getString("status") == "open") }

internal fun DriveApi.completeUploads(workspaceId: String, audience: String, uploads: List<UploadToFinish>): List<UploadSaid> =
    answers(write(workspaceId, "/uploads/complete-batch", JSONObject().put("workspaceId", workspaceId).put("uploads",
        JSONArray(uploads.map { JSONObject().put("id", it.uploadId).put("audience", audience).put("parts", it.parts) }))),
        uploads.map { it.uploadId }) { UploadSaid.Landed(it.optJSONObject("node")?.let(NodeView::from)) }

/* One for each that was asked, in its place, or it is no answer: a file's would be taken for another's. */
private fun DriveApi.answers(reply: JSONObject, ids: List<String>, good: (JSONObject) -> UploadSaid): List<UploadSaid> {
    val results = reply.getJSONArray("results").objects()
    if (results.map { it.getString("id").lowercase() } != ids.map { it.lowercase() }) throw Unreachable()
    return results.map {
        if (it.getString("status") == "refused") UploadSaid.Refused(it.getString("code"), it.optJSONObject("data")?.optBoolean("conflicted") == true)
        else good(it)
        // Said of one file, in an answer that is none of the refusals DriveApi hears it in: the keys are read again for the next.
    }.also { answers -> if (answers.any { it is UploadSaid.Refused && it.code == "bad-signature" }) onBadSignature() }
}
