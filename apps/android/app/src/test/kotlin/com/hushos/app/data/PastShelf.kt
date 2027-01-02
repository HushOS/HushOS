package com.hushos.app.data

import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

/*
 * Files' past keys as the server keeps them (packages/db/src/history.ts), for FakeDrive: which key each version is under, the
 * entry of each key that ended with the list that closed it, and a page of a file's history.
 */
class PastShelf {
    /* `signer`: in lower case, as the server's ids are and what is signed has them; the web fixture's account has capitals. */
    class Entry(val keyId: String, var envelope: String?, var keyEpoch: Long, var listed: ByteArray, signer: String, var signature: String) {
        var signer = signer.lowercase()
            set(id) { field = id.lowercase() }
        /* The epoch of the key the change that made it gave the file. */
        val made = keyEpoch
    }
    /* By version: the name of its key and that key's epoch. None for one saved by an app that didn't say. */
    val names = HashMap<String, Pair<String, Long>>()
    val entries = HashMap<String, LinkedHashMap<String, Entry>>()
    /* Whether an account is told of every version (`whole`), and how many a page has. */
    @Volatile var whole = true
    @Volatile var page = 100
    /* The last page names the first one as the next: the list goes round, for so many pages. */
    @Volatile var rounds = 0
    @Volatile var pages = 0
    /* The lists served, one for each time; and what happens after a page, by its number. */
    @Volatile var lists = 0
    @Volatile var afterPage: (Int) -> Unit = {}
    /* The first page asked for with each list once comes without them, as if they were signed again meanwhile. */
    @Volatile var withheld = false
    /* Whether a file's changes are counted; a server from before that delete of all of them doesn't. */
    @Volatile var counts = true
    /* The rings taken, in order. */
    val rings = java.util.Collections.synchronizedList(ArrayList<JSONObject>())

    private fun earlier(node: FakeDrive.Node) = node.versions.filter { it.id != node.version?.id }
    private fun under(node: FakeDrive.Node, keyId: String) = earlier(node).filter { names[it.id]?.first == keyId }

    /* A key change's work on a file; null for one without a past. */
    fun history(node: FakeDrive.Node): JSONObject? {
        val earlier = earlier(node)
        val own = entries[node.id].orEmpty()
        if (earlier.isEmpty() && own.isEmpty()) return null
        val unnamed = earlier.filter { names[it.id] == null }
        fun of(own: Map<String, Entry>): JSONObject {
            val open = earlier.mapNotNull { names[it.id]?.first }.distinct().filter { it !in own }.map { keyId ->
                val listed = listOf(under(node, keyId))
                JSONObject().put("keyId", keyId).put("count", listed.size / 32).put("digest", digest(listed))
                    .put("listed", if (unnamed.isEmpty()) JSONObject.NULL else base64urlEncode(listed))
            }
            return JSONObject().put("entries", JSONArray(own.values.map { entry ->
                val of = under(node, entry.keyId).firstOrNull()?.let { names[it.id]?.second }
                JSONObject().put("keyId", entry.keyId).put("keyEnvelope", entry.envelope ?: JSONObject.NULL).put("keyEpoch", entry.keyEpoch).put("ofEpoch", of ?: JSONObject.NULL)
                    .put("closed", if (entry.envelope != null) JSONObject.NULL else JSONObject().put("listed", base64urlEncode(entry.listed)).put("signerId", entry.signer)
                        .put("signerKeyVersion", 1).put("signature", entry.signature))
            })).put("open", JSONArray(open))
        }
        val work = of(own).put("unnamed", JSONArray(unnamed.map { it.id }))
        // Of a file the running change gave a key already: what it had then. No test seals one of those entries again meanwhile.
        node.previous?.let { (_, epoch) -> work.put("before", of(own.filterValues { it.made <= epoch }).put("keyEpoch", epoch)) }
        return work
    }

    /* Whether a batch signs a list in the place of one that is there: what a comparison found. */
    fun putsBack(node: FakeDrive.Node, ring: JSONObject?): Boolean = ring != null && !ring.optBoolean("fromBefore") &&
        ring.getJSONArray("closes").let { all -> (0 until all.length()).any { all.getJSONObject(it).getString("keyId") in entries[node.id].orEmpty() } }

    /* What a batch says of a file's past, taken: null, or why not. `fresh`: the epoch of the key it gives the file; `holder`: whether `by` manages the drive. */
    fun take(node: FakeDrive.Node, ring: JSONObject?, fresh: Long, by: String, holder: Boolean): String? {
        val work = history(node) ?: return null
        if (ring == null) return "unsupported"
        fun all(name: String) = ring.getJSONArray(name).let { rows -> (0 until rows.length()).map(rows::getJSONObject) }
        val own = entries.getOrPut(node.id) { LinkedHashMap() }
        // As planRing (packages/db/src/history.ts): only a manager's device leaves a key or a version unopened, or opens what was left so.
        fun leftBefore(keyId: String) = own[keyId]?.let { it.envelope == null || it.keyEpoch != node.keyEpoch } == true
        val versions = node.versions.associateBy { it.id }
        if (!holder && (all("entries").any { it.isNull("keyEnvelope") != leftBefore(it.getString("keyId")) } ||
                all("named").any { it.isNull("key") && !versions.getValue(it.getString("versionId")).unopened })) return "unsupported"
        // From the key before the running change: what it has made of the file's past since is made anew.
        if (ring.optBoolean("fromBefore")) node.previous!!.second.let { before -> own.values.removeIf { it.made > before } }
        for (named in all("named")) named.optJSONObject("key")?.let { names[named.getString("versionId")] = it.getString("id") to it.getLong("epoch") }
        val envelopes = all("entries").associate { it.getString("keyId") to if (it.isNull("keyEnvelope")) null else it.getString("keyEnvelope") }
        val closes = all("closes").associate { it.getString("keyId") to it.getString("signature") }
        val ended = earlier(node).mapNotNull { names[it.id]?.first }.distinct().filter { it !in own }
        // Every key a version is under has its entry from now on, and one that had none its list.
        if (envelopes.keys != own.keys + ended || !closes.keys.containsAll(ended) || !(own.keys + ended).containsAll(closes.keys)) return "stale"
        // One that has a list already gets another: only what a comparison found makes one of it.
        for (keyId in closes.keys - ended.toSet()) own.getValue(keyId).let { it.listed = listOf(under(node, keyId)); it.signer = by; it.signature = closes.getValue(keyId) }
        for (keyId in ended) own[keyId] = Entry(keyId, null, fresh, listOf(under(node, keyId)), by, closes.getValue(keyId))
        for ((keyId, envelope) in envelopes) if (envelope != null) own.getValue(keyId).let { it.envelope = envelope; it.keyEpoch = fresh }
        for (named in all("named")) if (named.isNull("key")) versions.getValue(named.getString("versionId")).unopened = true
        node.version?.let { names[it.id] = ring.getString("keyId") to fresh }
        rings.add(ring)
        check(work.getJSONArray("unnamed").length() == ring.getJSONArray("named").length()) { "an unnamed version was left out" }
        return null
    }

    /*
     * As a batch of `who`'s left it that had none of the keys: `keyId`, which the file had until then, ended without its entry, and
     * with a list nobody signed. The file's present version is under `now`.
     */
    fun closedUnsigned(node: FakeDrive.Node, keyId: String, who: String, now: String) {
        names[node.version!!.id] = now to node.keyEpoch
        entries.getOrPut(node.id) { LinkedHashMap() }[keyId] = Entry(keyId, null, node.keyEpoch, listOf(under(node, keyId)), who, base64urlEncode(ByteArray(64) { 7 }))
    }

    /* What a manager's comparison is served of a file's past, and its earlier versions; null for one without. */
    fun compared(node: FakeDrive.Node): Pair<JSONObject, List<FakeDrive.Version>>? {
        val own = entries[node.id].orEmpty()
        if (own.isEmpty()) return null
        val earlier = earlier(node)
        return JSONObject().put("entries", JSONArray(own.values.map { entry ->
            JSONObject().put("keyId", entry.keyId).put("keyEnvelope", entry.envelope ?: JSONObject.NULL).put("keyEpoch", entry.keyEpoch)
                .put("ofEpoch", under(node, entry.keyId).firstOrNull()?.let { names[it.id]?.second } ?: JSONObject.NULL).put("waits", true)
                .put("listed", base64urlEncode(entry.listed)).put("signerId", entry.signer).put("signerKeyVersion", 1).put("signature", entry.signature).put("rest", "")
        })).put("kept", JSONArray()).put("versions", JSONArray(earlier.map { JSONObject().put("id", it.id).put("keyId", names[it.id]?.first ?: JSONObject.NULL) })) to earlier
    }

    /* A page of a file's versions, newest first, after the version `after`. `row`: one as the server lists it. */
    fun page(node: FakeDrive.Node, after: String?, listsOnce: Boolean = false, row: (FakeDrive.Version) -> JSONObject): JSONObject {
        val rest = if (after == null) node.versions.toList() else node.versions.drop(node.versions.indexOfFirst { it.id == after } + 1)
        val some = rest.take(page)
        val again = node.versions.first().id.takeIf { ++pages < rounds }
        val own = entries[node.id].orEmpty()
        // As packages/db's listHistory: a list an earlier page had is left out, for whoever says it keeps them.
        val had = if (listsOnce && after == null && withheld) own.keys else if (listsOnce) node.versions.take(node.versions.size - rest.size).mapNotNull { names[it.id]?.first }.toSet() else emptySet()
        return JSONObject().put("versions", JSONArray(some.map { version ->
            val name = names[version.id]
            row(version).put("keyId", name?.first ?: JSONObject.NULL).put("keyEpoch", name?.second ?: JSONObject.NULL)
        })).put("pastKeys", JSONArray(some.mapNotNull { names[it.id]?.first }.distinct().mapNotNull(own::get).map { entry ->
            if (entry.keyId !in had) lists++
            JSONObject().put("keyId", entry.keyId).put("keyEnvelope", entry.envelope ?: JSONObject.NULL).put("keyEpoch", entry.keyEpoch)
                .put("listed", if (entry.keyId in had) JSONObject.NULL else base64urlEncode(entry.listed))
                .put("signer", JSONObject().put("id", entry.signer).put("name", "Somebody").put("keyVersion", 1)).put("signature", entry.signature)
        })).put("nextCursor", if (some.size < rest.size) some.last().id else again ?: JSONObject.NULL).put("whole", whole).also { afterPage(pages) }
    }

    /* The list that closes a key: a line of 32 bytes for each signed version, in the order of the bytes (packages/db/src/signatures.ts, listedVersion). */
    private fun listOf(versions: List<FakeDrive.Version>): ByteArray = versions.mapNotNull { version ->
        val signature = version.rekey?.getString("signature") ?: version.signature.ifEmpty { return@mapNotNull null }
        fun of(value: String) = digest(base64urlDecode(value))
        sha256("""["hushos/drive/listed",1,"${version.id.lowercase()}","${version.objectId.lowercase()}",${version.suite},"${of(version.contentKeyEnvelope)}",["account","${version.signer.lowercase()}"],"${of(signature)}"]""".toByteArray())
    }.sortedWith { a, b -> java.util.Arrays.compareUnsigned(a, b) }.fold(ByteArray(0)) { all, line -> all + line }

    private fun digest(bytes: ByteArray) = base64urlEncode(sha256(bytes))
    private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)
}
