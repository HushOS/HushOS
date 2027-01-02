package com.hushos.app.data.drive

import com.hushos.app.data.transfers.MakingRoom
import com.hushos.app.data.vault.SessionEnded
import com.hushos.core.AddressedPart
import com.hushos.core.HashRun
import com.hushos.core.PartAsk
import com.hushos.core.PartHeader
import com.hushos.core.UploadAnswer
import com.hushos.core.SignedRecords
import com.hushos.core.UploadRefusal
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/*
 * The requests of an upload in content suite 4 (packages/drive/src/api.ts), and what came back as the core's table takes it
 * (`UploadProgress`). What a refusal means is for the table alone to say: nothing here reads a code.
 */

/* The content suites the server takes, or null where it doesn't say. */
internal fun DriveApi.contentSuites(): List<UInt>? =
    get("/capabilities").optJSONArray("contentSuites")?.let { suites -> (0 until suites.length()).map { suites.getInt(it).toUInt() } }

/*
 * An answer, and what the app keeps of it beside the table: the upload's id (`begin`), until when the server holds it, the file
 * (`complete`), and the refusal itself, whose words are the person's.
 */
internal class UploadHeard(val answer: UploadAnswer, val uploadId: String? = null, val expiresAt: Long? = null, val node: NodeView? = null, val refusal: Exception? = null)

/* The other halves of all the records a request has. */
internal fun SignedRecords.halves(): JSONObject = JSONObject()
    .put("batches", JSONArray(batches.map { JSONObject().put("count", it.count.toLong()).put("signature", it.signature) }))
    .put("records", JSONArray(records.map { JSONObject().put("id", it.id).put("batch", it.batch.toLong()).put("index", it.index.toLong()).put("path", it.path) }))

internal fun List<PartAsk>.wire(): JSONArray =
    JSONArray(map { JSONObject().put("partNumber", it.partNumber.toLong()).put("sha256", it.sha256).put("md5", it.md5) })

internal fun DriveApi.beginSigned(workspaceId: String, body: JSONObject): UploadHeard = hear {
    val said = MakingRoom.asked { write(workspaceId, "/uploads", body) }
    val upload = said.getJSONObject("upload")
    UploadHeard(addresses(said), uploadId = upload.getString("id"), expiresAt = time(upload.optString("expiresAt")))
}

/* `signed`: the version's signature, which goes along with the last of the hashes. */
internal fun DriveApi.addressesFor(uploadId: String, workspaceId: String, parts: List<PartAsk>, signed: SignedRecords?): UploadHeard = hear {
    val said = write(workspaceId, "/uploads/$uploadId/parts", JSONObject().put("workspaceId", workspaceId).put("parts", parts.wire())
        .apply { if (signed != null) put("versionSignature", signed.signatures.single()).put("halves", signed.halves()) })
    UploadHeard(addresses(said), expiresAt = time(said.optString("uploadExpiresAt")))
}

internal fun DriveApi.uploadStands(uploadId: String, workspaceId: String): UploadHeard = hear {
    val said = get("/uploads/$uploadId" + q("workspaceId" to workspaceId))
    val upload = said.getJSONObject("upload")
    UploadHeard(UploadAnswer.State(upload.getString("status"), said.optBoolean("signed"),
        said.optJSONArray("hashes")?.objects().orEmpty().map { HashRun(it.getLong("from").toULong(), it.getString("hashes")) },
        said.getJSONArray("parts").objects().map { it.getLong("partNumber").toULong() }), expiresAt = time(upload.optString("expiresAt")))
}

internal fun DriveApi.completeSigned(uploadId: String, workspaceId: String): UploadHeard = hear {
    val said = write(workspaceId, "/uploads/$uploadId/complete", JSONObject().put("workspaceId", workspaceId))
    // Anything else says nothing of the file, so it is asked again. `node` is null where the file was deleted for good since.
    if (said.opt("status") != "completed" || !said.has("node")) throw JSONException("A completion without its words.")
    UploadHeard(UploadAnswer.Completed, node = if (said.isNull("node")) null else NodeView.from(said.getJSONObject("node")))
}

/* Past the final gate, as `abortUpload`: what was begun may be let go of whatever became of its folder. */
internal fun DriveApi.cancelSigned(uploadId: String, workspaceId: String): UploadHeard = hear {
    val said = send("/uploads/$uploadId/abort", JSONObject().put("workspaceId", workspaceId))
    UploadHeard(if (said.opt("aborted") == true) UploadAnswer.Cancelled else UploadAnswer.Missing)
}

/* Whether the store took the part: every header it came with is sent, and no other. Any other outcome asks for an address again. */
internal fun DriveApi.putAddressed(part: AddressedPart, sealed: ByteArray): Boolean {
    val connection = calls.begun(URL(part.url).openConnection() as HttpURLConnection)
    connection.requestMethod = "PUT"
    connection.doOutput = true
    connection.setFixedLengthStreamingMode(sealed.size)
    connection.connectTimeout = 30_000
    connection.readTimeout = 300_000
    for (header in part.headers) connection.setRequestProperty(header.name, header.value)
    return try {
        calls.sent { connection.outputStream.use { it.write(sealed) }; connection.responseCode } in 200..299
    } catch (error: java.io.IOException) {
        if (calls.over) throw calls.noAnswer()
        false
    }
}

private fun addresses(said: JSONObject): UploadAnswer {
    val until = said.getString("urlExpiresAt")
    return UploadAnswer.Addresses(said.getJSONArray("parts").objects().map { part ->
        AddressedPart(part.getLong("partNumber").toULong(), part.getLong("length").toULong(), part.getString("url"), until,
            part.optJSONArray("headers")?.objects().orEmpty().map { PartHeader(it.getString("name"), it.getString("value")) })
    })
}

private fun time(text: String): Long? = runCatching { java.time.Instant.parse(text).toEpochMilli() }.getOrNull()

/*
 * What `ask` was answered. A refusal counts only in the server's own words: the same status from something in front of it, and
 * an answer nobody can read, are none. What stops the request here (the session's end, a family's gate) is thrown on, and so is
 * a server that makes room first: whoever wanted in waits for that, for as long as it takes.
 */
private inline fun hear(ask: () -> UploadHeard): UploadHeard = try {
    ask()
} catch (ended: SessionEnded) {
    throw ended
} catch (room: MakingRoom) {
    throw room
} catch (none: Unreachable) {
    UploadHeard(UploadAnswer.Missing, refusal = none)
} catch (unread: JSONException) {
    UploadHeard(UploadAnswer.Missing, refusal = unread)
} catch (ended: NotAuthenticated) {
    refused(ended, "", 401)
} catch (gone: NotFound) {
    if (gone.said) refused(gone, "not-found", 404) else UploadHeard(UploadAnswer.Missing, refusal = gone)
} catch (error: ApiError) {
    val code = if (error.held) "held" else error.code
    if (code == null && error.status != 426) UploadHeard(UploadAnswer.Missing, refusal = error) else refused(error, code.orEmpty(), error.status, error.data)
}

private fun refused(error: Exception, code: String, status: Int, data: JSONObject? = null): UploadHeard {
    fun text(name: String) = data?.opt(name) as? String
    return UploadHeard(UploadAnswer.Refused(UploadRefusal(code, status.toUShort(), (data?.opt("retryInSeconds") as? Number)?.toInt()?.coerceAtLeast(0)?.toUInt(),
        text("status") ?: text("upload"), data?.optBoolean("conflicted") == true, text("keptUntil") != null, text("contentRoot"))), refusal = error)
}
