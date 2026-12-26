package com.hushos.app.data.vault

import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.trust.Trust
import com.hushos.core.CoreException
import com.hushos.core.EndingKey
import com.hushos.core.FileHistory
import com.hushos.core.FileHistoryBefore
import com.hushos.core.IdentityKeys
import com.hushos.core.KeptKeys
import com.hushos.core.NodeKind
import com.hushos.core.PastKeyClosed
import com.hushos.core.PastKeyEntry
import com.hushos.core.PastKeyRing
import com.hushos.core.PastKeysChange
import com.hushos.core.RecordReader
import com.hushos.core.RotatedNode
import com.hushos.core.RotatingVersion
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.pastKeysWhole
import com.hushos.core.rotatePastKeys
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/*
 * A file's past keys in a key change (docs/version-history-design.md 4). An earlier version stays under the key it was saved with;
 * the change seals each of those keys under the file's new one, and signs which versions were under the one that ends. What of it
 * goes where is decided in the core (`rotatePastKeys`, past-cases.json); here is what the server says of a file's past (`history`
 * of a work's node), and what is sent back.
 */

/* That this app carries files' past keys through a key change: the server refuses one that doesn't, where it keeps them. */
internal const val KNOWS_PAST_KEYS = "pastKeys=1"

private fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
private fun JSONObject.bytes(name: String) = base64urlDecode(getString(name))
private fun JSONObject.bytesOrNull(name: String) = if (isNull(name)) null else bytes(name)
private fun JSONObject.count(name: String): ULong = getLong(name).also { if (it < 0) throw JSONException(name) }.toULong()

private fun entries(past: JSONObject) = past.getJSONArray("entries").objects().map { entry ->
    val closed = if (entry.isNull("closed")) null else entry.getJSONObject("closed")
    PastKeyEntry(entry.bytes("keyId"), entry.bytesOrNull("keyEnvelope"), entry.count("keyEpoch"), if (entry.isNull("ofEpoch")) null else entry.count("ofEpoch"),
        closed?.let { PastKeyClosed(it.bytes("listed"), it.getString("signerId").lowercase(), it.count("signerKeyVersion"), it.bytes("signature")) })
}

private fun open(past: JSONObject) = past.getJSONArray("open").objects().map { EndingKey(it.bytes("keyId"), it.count("count"), it.bytes("digest"), it.bytesOrNull("listed")) }

/* A file's past as the core takes it. Null for what no honest server sends: left out, a past key would be lost with the change. */
internal fun RotationWorkNode.history(past: JSONObject): FileHistory? = try {
    val before = if (past.isNull("before")) null else past.getJSONObject("before")
    FileHistory(entries(past), open(past), unnamed.map(::rotatingVersion), before?.let { FileHistoryBefore(entries(it), open(it), it.count("keyEpoch")) }, fromBefore = false)
} catch (_: JSONException) { null } catch (_: CoreException) { null }

/* A served version as a key change takes it. An envelope that doesn't decode opens under nothing. Accounts' ids in lower case, as what is signed has them. */
internal fun rotatingVersion(version: JSONObject) = RotatingVersion(
    version.getString("id"), version.getString("objectId"), version.getInt("contentSuite").toUInt(),
    runCatching { base64urlDecode(version.getString("contentKeyEnvelope")) }.getOrDefault(ByteArray(0)),
    version.optJSONObject("signer")?.optString("id")?.ifEmpty { null }?.lowercase(), FamilySync.signature(version.opt("signature").takeIf { !version.isNull("signature") }),
    FamilySync.rekey(version.optJSONObject("rekey")), version.optBoolean("unopened"),
)

/* As the batch sends it. */
internal fun PastKeyRing.wire(): JSONObject = JSONObject()
    .put("keyId", base64urlEncode(keyId))
    .put("entries", JSONArray(entries.map { JSONObject().put("keyId", base64urlEncode(it.keyId)).put("keyEnvelope", it.keyEnvelope?.let(::base64urlEncode) ?: JSONObject.NULL) }))
    .put("closes", JSONArray(closes.map { JSONObject().put("keyId", base64urlEncode(it.keyId)).put("signature", base64urlEncode(it.signature)) }))
    .put("named", JSONArray(named.map { named ->
        val key = named.key?.let { JSONObject().put("id", base64urlEncode(it.id)).put("epoch", it.epoch.toLong()) }
        JSONObject().put("versionId", named.versionId).put("key", key ?: JSONObject.NULL)
    }))
    .apply { if (fromBefore) put("fromBefore", true) }

/* What of a node nothing here opened: links, past keys of a file, and the keys of earlier versions. */
internal val RotatedNode.unopened: Int
    get() = unopenedLinks.size + (ring?.let { ring -> ring.entries.count { it.keyEnvelope == null } + ring.named.count { it.key == null } } ?: 0)

/* A file's past keys in this device's walk of its own drive. */
internal class OwnPast(private val workspaceId: String, private val target: ULong, private val trust: Trust, private val walker: IdentityKeys) {
    /*
     * The ring of one file, whose present key is `old` (null where that opens for nobody) and whose new one is `fresh`. Null when
     * it can't be made with what is here: refused, and the file waits.
     */
    fun ring(entry: RotationWorkNode, history: FileHistory, old: ByteArray?, fresh: ByteArray, kept: List<KeptKeys>): PastKeyRing? {
        val keys = trust.keysFor(trust.userId) ?: return null
        val change = PastKeysChange(workspaceId, entry.node.id, if (entry.node.isFolder) NodeKind.FOLDER else NodeKind.FILE, entry.node.keyEpoch, target, history, old, fresh, kept)
        return try { rotatePastKeys(change, RecordReader(trust.userId.lowercase(), keys), walker) } catch (_: CoreException) { null }
    }
}

internal fun PastKeyRing?.isWhole() = this != null && pastKeysWhole(this)

/* Said to the ledger before a batch of a family folder's walk: by whom a past key's list may be signed there. */
internal fun Vault.sayWhoClosesKeys(workspaceId: String, walker: IdentityKeys) {
    val ground = familyJudge?.replacedGround(workspaceId) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
    areaLedger.usePastSigners(ground.groupId, workspaceId, ground.reader, ground.writers, walker.keyVersion, null)
}
