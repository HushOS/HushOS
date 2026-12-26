package com.hushos.app.data

import com.hushos.core.MetadataContext
import com.hushos.core.NodeKeyContext
import com.hushos.core.VersionContext
import com.hushos.core.VersionStatement
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.metadataSeal
import com.hushos.core.nodeWrap
import com.hushos.core.randomBytes
import com.hushos.core.versionOpen
import com.hushos.core.versionSeal
import com.hushos.core.versionSign
import org.json.JSONArray
import org.json.JSONObject

/*
 * What the server keeps of a family folder's items when someone else's batch of a key change replaced it, until a manager's
 * phone has compared it (packages/db/src/rotations.ts), for FakeDrive: the row as it was, and who sent the batch.
 */
class ReplacedShelf {
    private class Was(val row: JSONObject, val by: String)
    private val rows = LinkedHashMap<String, Was>()
    /* What was asked for, in order: `page`, `look`, `confirm`. */
    val asked = java.util.Collections.synchronizedList(ArrayList<String>())
    val isEmpty get() = rows.isEmpty()
    /* The past keys of the files it has, once a test sets them. */
    @Volatile var past: PastShelf? = null

    /* Of two batches the first one's stays: what the item's own writer sealed. */
    fun keep(old: FakeDrive.Node, by: String) { rows.getOrPut(old.id) { Was(old.json(), by) } }
    fun was(id: String): JSONObject? = rows[id]?.row

    fun page(node: (String) -> FakeDrive.Node?, above: (FakeDrive.Node) -> List<FakeDrive.Node>, items: List<String>? = null): JSONObject {
        asked.add(if (items == null) "page" else "look")
        val ids = rows.keys.filter { node(it) != null && items?.contains(it) != false }.sorted()
        val folders = ids.flatMap { above(node(it)!!) }.distinctBy { it.id }.filter { it.id !in ids }
        return JSONObject().put("items", JSONArray(ids.map { view(node(it)!!).put("versions", versions(node(it)!!)).put("replaced", replaced(rows.getValue(it)))
            .apply { past?.compared(node(it)!!)?.let { (past, earlier) -> put("past", past); for (version in earlier) getJSONArray("versions").put(row(version).put("earlier", true)) } } }))
            .put("above", JSONArray(folders.map(::view))).put("steps", JSONArray()).put("replacedSteps", JSONArray()).put("grants", JSONArray())
            .put("cut", false).put("nextCursor", JSONObject.NULL)
    }

    fun confirm(body: JSONObject, node: (String) -> FakeDrive.Node?): JSONObject {
        asked.add("confirm")
        val sent = body.getJSONArray("items").let { items -> (0 until items.length()).map(items::getJSONObject) }
        return JSONObject().put("results", JSONArray(sent.map { item ->
            val id = item.getString("id")
            // Never one with past keys from an app that doesn't say that it compared them.
            val fine = id in rows && (past?.entries?.get(id).isNullOrEmpty() || body.optBoolean("pastKeys")) && item.getInt("changeSeq") == node(id)?.changeSeq
            if (fine) rows.remove(id)
            JSONObject().put("id", id).put("status", if (fine) "confirmed" else "refused").apply { if (!fine) put("reason", "stale") }
        }))
    }

    private fun view(node: FakeDrive.Node) = JSONObject().put("node", node.json().apply {
        for (name in listOf("prevKeyEnvelope", "prevKeyEpoch", "prevParentKeyEpoch")) if (!has(name)) put(name, JSONObject.NULL)
    }).put("needsNewKeys", false).put("keys", JSONArray()).put("names", JSONArray())

    private fun versions(node: FakeDrive.Node) = JSONArray(listOfNotNull(node.version).map(::row))
    private fun row(version: FakeDrive.Version) = version.json().apply { remove("status"); remove("chunkCount") }

    private fun replaced(was: Was): JSONObject {
        val row = was.row
        fun part(from: JSONObject, name: String, versionId: String?) = JSONObject().put("metadataVersion", if (versionId == null) row.getLong("metadataVersion") else JSONObject.NULL)
            .put("versionId", versionId ?: JSONObject.NULL).put("keyEpoch", row.getLong("keyEpoch")).put("envelope", from.getString(if (versionId == null) "metadataEnvelope" else "contentKeyEnvelope"))
            .put("signer", from.opt(name("signer", name)) ?: JSONObject.NULL).put("signature", from.opt(name("signature", name)) ?: JSONObject.NULL)
            .put("rekey", from.opt(name("rekey", name)) ?: JSONObject.NULL).put("replacedBy", JSONArray().put(JSONObject().put("id", was.by)))
        val version = row.optJSONObject("currentVersion")
        return JSONObject().put("keys", JSONArray().put(JSONObject().put("keyEpoch", row.getLong("keyEpoch")).put("keyEnvelope", row.getString("keyEnvelope"))
            .put("parentId", row.getString("parentId")).put("parentKeyEpoch", row.getLong("parentKeyEpoch"))))
            .put("parts", JSONArray(listOfNotNull(part(row, "metadata", null), version?.let { part(it, "", it.getString("id")) })))
    }

    private fun name(field: String, of: String) = if (of.isEmpty()) field else of + field.replaceFirstChar(Char::uppercase)
}

/*
 * Another member's device gives `id` new keys in a key change that has ended, and what it had is kept. Its name comes out as
 * `name`, and its file's key as `contentKey`: as they were, without either. The file's record is signed as their own.
 */
fun FakeDrive.batchedBy(who: FakeDrive.Person, id: String, name: String? = null, contentKey: ByteArray? = null) = write {
    replaced!!.keep(node(id), who.id)
    keepPreviousKey(id)
    val (node, held, before, fresh) = Batched(node(id), record(id), keyOf(id), randomBytes(32u))
    val parent = node(node.parentId!!)
    node.version?.let { version ->
        val at = VersionContext(node.workspaceId, id, version.id, version.objectId)
        val opened = versionOpen(at, version.suite, before, base64urlDecode(version.contentKeyEnvelope), null)
        val sealed = versionSeal(at, fresh, contentKey ?: opened.key, opened.plaintextSize, opened.thumbnailBytes).envelope
        version.contentKeyEnvelope = base64urlEncode(sealed)
        version.signer = who.id
        version.signature = base64urlEncode(versionSign(who.keys.signingSeed, VersionStatement(node.workspaceId, id, version.id, version.objectId, version.suite), sealed))
        version.rekey = null
    }
    node.keyEpoch += 1
    // Drawn, as every key change's is: the next one's is past it.
    epochsPast(node.keyEpoch)
    node.parentKeyEpoch = parent.keyEpoch
    node.keyEnvelope = base64urlEncode(nodeWrap(NodeKeyContext(node.workspaceId, id, parent.id, parent.keyEpoch.toULong(), node.keyEpoch.toULong()), keyOf(parent.id), fresh))
    node.metadataEnvelope = base64urlEncode(metadataSeal(MetadataContext(node.workspaceId, id, node.metadataVersion.toULong()), fresh, name?.let { held.copy(name = it) } ?: held))
    node.metadataRekey = null
    node.signer = who.id
    node.signature = ""
    node
}

private data class Batched(val node: FakeDrive.Node, val name: com.hushos.core.NodeMetadata, val before: ByteArray, val fresh: ByteArray)
