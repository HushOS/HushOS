package com.hushos.app.data

import com.hushos.core.MetadataContext
import com.hushos.core.NodeKeyContext
import com.hushos.core.NodeMetadata
import com.hushos.core.base64urlEncode
import com.hushos.core.linkCreate
import com.hushos.core.LinkContext
import com.hushos.core.metadataSeal
import com.hushos.core.metadataWordsSeal
import com.hushos.core.nodeWrap
import com.hushos.core.randomBytes
import org.json.JSONArray
import org.json.JSONObject

/*
 * What the server keeps of what moves and renames replace, by the rules of packages/db/src/kept.ts and kept-repair.ts, for
 * FakeDrive: each page with the folders above its items and the wrapped keys above its kept keys.
 */
class KeptShelf {
    /* A row as it stood when something of it was replaced (FakeDrive's JSON of it). */
    class Key(val row: JSONObject, val by: String?, val repaired: Boolean) { val epoch = row.getLong("keyEpoch") }
    val keys = LinkedHashMap<String, MutableList<Key>>()
    val names = LinkedHashMap<String, MutableList<JSONObject>>()
    private val steps = LinkedHashMap<String, JSONObject>()
    /* The most items a page has. */
    var page = 200
    /* Every answer is said to leave something out. */
    var cut = false
    /* Pages of several items have no room for the keys kept of them: each has to be asked for by itself. */
    var crowded = false
    /* Pages asked for and confirms sent, in order: what each named. */
    val asked = ArrayList<String>()
    val confirmed = ArrayList<List<Pair<String, Int>>>()
    val isEmpty get() = keys.values.all { it.isEmpty() } && names.values.all { it.isEmpty() }

    fun keepKey(old: FakeDrive.Node, by: String, owner: Boolean, seen: Boolean, sameKey: Boolean, above: List<FakeDrive.Node>) {
        if (owner && seen && keys[old.id].orEmpty().none { it.epoch == old.keyEpoch }) return
        keepSteps(above)
        keys.getOrPut(old.id) { ArrayList() }.add(Key(old.json(), by, owner && seen && !sameKey))
    }

    /* As an item is set aside: its envelope, with the path above it. */
    fun keepFrozen(node: FakeDrive.Node, above: List<FakeDrive.Node>) {
        keepSteps(above)
        keys.getOrPut(node.id) { ArrayList() }.add(Key(node.json(), null, false))
    }

    fun keepSteps(folders: List<FakeDrive.Node>) {
        for (folder in folders) {
            step(folder.id, folder.keyEpoch, folder.keyEnvelope, folder.parentId, folder.parentKeyEpoch, false)
            folder.previous?.let { (envelope, epoch, under) -> step(folder.id, epoch, envelope, folder.parentId, under, true) }
            for (key in keys[folder.id].orEmpty()) step(folder.id, key.epoch, key.row.getString("keyEnvelope"), key.row.getString("parentId"), key.row.getLong("parentKeyEpoch"), false)
        }
    }

    private fun step(id: String, epoch: Long, envelope: String, parent: String?, under: Long, previous: Boolean) {
        steps["$id:$epoch:$envelope"] = JSONObject().put("nodeId", id).put("keyEpoch", epoch).put("keyEnvelope", envelope).put("parentId", parent ?: JSONObject.NULL)
            .put("parentKeyEpoch", under).put("previous", previous)
    }

    fun keepName(old: FakeDrive.Node, by: String, owner: Boolean, seen: Boolean) {
        if (owner && seen && keys[old.id].orEmpty().none { it.epoch == old.keyEpoch }) return
        val first = names[old.id].orEmpty().none { it.getLong("keyEpoch") == old.keyEpoch }
        if (first || old.signer != by) names.getOrPut(old.id) { ArrayList() }.add(old.json())
    }

    /* As a key change finishes: what it re-keyed has no use for keys from before. */
    fun rekeyed(node: FakeDrive.Node) { keys[node.id]?.removeAll { it.epoch < node.keyEpoch } }

    private fun needsNewKeys(node: FakeDrive.Node) = node.frozen || keys[node.id].orEmpty().any { it.repaired && it.epoch == node.keyEpoch }

    /* GET …/kept: the next items with anything kept, or `item` alone. */
    fun page(node: (String) -> FakeDrive.Node, above: (FakeDrive.Node) -> List<FakeDrive.Node>, after: String?, item: String?): JSONObject {
        val waiting = (keys.filterValues { it.isNotEmpty() }.keys + names.filterValues { it.isNotEmpty() }.keys).sorted()
        var next: String? = null
        val ids = if (item != null) { asked.add("item:$item"); waiting.filter { it == item } } else {
            asked.add("page:${after.orEmpty()}")
            val left = waiting.filter { after == null || it > after }
            left.take(page).also { if (it.size < left.size) next = it.last() }
        }
        // And the folders their kept keys are under, where they still have the key they had.
        val former = ids.flatMap { keys[it].orEmpty() }.mapNotNull { key ->
            runCatching { node(key.row.getString("parentId")) }.getOrNull()?.takeIf { it.keyEpoch == key.row.getLong("parentKeyEpoch") }
        }
        val folders = (ids.flatMap { above(node(it)) } + former.flatMap { above(it) + it }).map { it.id }.distinct().filter { it !in ids }
        return JSONObject().put("items", JSONArray(ids.map { id -> view(node(id)).also { if (crowded && item == null) it.put("keys", JSONArray()) } })).put("above", JSONArray(folders.map { view(node(it)) }))
            .put("steps", JSONArray(if (ids.isEmpty()) emptyList<JSONObject>() else steps.values)).put("cut", cut || (crowded && item == null)).put("nextCursor", next ?: JSONObject.NULL)
    }

    /* POST …/kept/look: the items named, whether or not anything is kept for them, with their versions. */
    fun look(items: List<FakeDrive.Node>, node: (String) -> FakeDrive.Node, above: (FakeDrive.Node) -> List<FakeDrive.Node>): JSONObject {
        val former = items.flatMap { keys[it.id].orEmpty() }.mapNotNull { key ->
            runCatching { node(key.row.getString("parentId")) }.getOrNull()?.takeIf { it.keyEpoch == key.row.getLong("parentKeyEpoch") }
        }
        val folders = (items.flatMap(above) + former.flatMap { above(it) + it }).distinctBy { it.id }.filter { it !in items }
        return JSONObject().put("items", JSONArray(items.map { item ->
            view(item).apply { item.nameBefore?.let { put("nameBefore", it) } }.put("versions", JSONArray(item.versions.map { v ->
                JSONObject().put("id", v.id).put("objectId", v.objectId).put("contentSuite", v.suite.toInt()).put("contentKeyEnvelope", v.contentKeyEnvelope)
                    .put("origin", v.rekey?.getJSONObject("origin")?.getString("envelope") ?: JSONObject.NULL).apply { if (v.unopened) put("unopened", true) }
            }))
        })).put("above", JSONArray(folders.map(::view))).put("steps", JSONArray(steps.values)).put("cut", cut).put("left", JSONArray())
    }

    /* POST …/kept/confirm. */
    fun confirm(body: JSONObject, nodeOf: (String) -> FakeDrive.Node?): JSONObject {
        val sent = body.getJSONArray("items").let { items -> (0 until items.length()).map(items::getJSONObject) }
        confirmed.add(sent.map { it.getString("id") to it.getInt("changeSeq") })
        return JSONObject().put("results", JSONArray(sent.map { item ->
            val id = item.getString("id")
            val node = nodeOf(id)
            val reason = when {
                node == null || !item.getBoolean("everyKeptKeyIsThePresentOne") -> "not-found"
                item.getInt("changeSeq") != node.changeSeq -> "stale"
                needsNewKeys(node) -> "needs-new-keys"
                else -> null
            }
            if (reason == null) { keys.remove(id); names.remove(id) }
            JSONObject().put("id", id).put("status", if (reason == null) "confirmed" else "refused").apply { if (reason != null) put("reason", reason) }
        }))
    }

    private fun view(node: FakeDrive.Node) = JSONObject().put("node", node.json().apply {
        for (name in listOf("prevKeyEnvelope", "prevKeyEpoch", "prevParentKeyEpoch")) if (!has(name)) put(name, JSONObject.NULL)
    }).put("needsNewKeys", needsNewKeys(node)).put("keys", JSONArray(keys[node.id].orEmpty().map { key ->
        JSONObject().put("keyEpoch", key.epoch).put("keyEnvelope", key.row.getString("keyEnvelope")).put("parentId", key.row.getString("parentId"))
            .put("parentKeyEpoch", key.row.getLong("parentKeyEpoch")).put("replacedBy", key.by?.let { JSONObject().put("id", it) } ?: JSONObject.NULL)
    })).put("names", JSONArray(names[node.id].orEmpty().map { name ->
        JSONObject().put("keyEpoch", name.getLong("keyEpoch")).put("metadataVersion", name.getLong("metadataVersion")).put("metadataEnvelope", name.getString("metadataEnvelope"))
            .put("metadataSigner", name.get("metadataSigner")).put("metadataSignature", name.get("metadataSignature")).put("metadataRekey", name.get("metadataRekey")).apply { if (name.optBoolean("metadataUnopened")) put("unopened", true) }
    }))
}

/* What someone with edit access sends for an item's key. */
sealed interface Wrapped {
    /* The item's own key, as an honest device wraps it; an envelope that opens for nobody; another key, that opens. */
    data object Honest : Wrapped
    data object Garbage : Wrapped
    class Swapped(val key: ByteArray) : Wrapped
}

/* Someone moves `id`, the server told nothing of what they have seen. */
fun FakeDrive.movedBy(who: String, id: String, to: String, wrapped: Wrapped = Wrapped.Honest) = write {
    val node = node(id)
    val parent = node(to)
    val envelope = if (wrapped is Wrapped.Garbage) randomBytes(72u) else nodeWrap(
        NodeKeyContext(node.workspaceId, id, to, parent.keyEpoch.toULong(), node.keyEpoch.toULong()), keyOf(to), (wrapped as? Wrapped.Swapped)?.key ?: keyOf(id))
    shelf!!.keepKey(node, who, owner = false, seen = false, sameKey = false, above = foldersAbove(node))
    node.parentId = to
    node.parentKeyEpoch = parent.keyEpoch
    node.keyEnvelope = base64urlEncode(envelope)
    node
}

/* Someone renames `id` under the key given (its own when none), or to an envelope that opens for nobody. */
fun FakeDrive.renamedBy(who: String, id: String, name: String?, under: ByteArray? = null) = write {
    val node = node(id)
    val version = node.metadataVersion + 1
    val envelope = if (name == null) randomBytes(300u) else
        metadataSeal(MetadataContext(node.workspaceId, id, version.toULong()), under ?: keyOf(id), NodeMetadata(name, null, null, null, emptyMap()))
    shelf!!.keepName(node, who, owner = false, seen = false)
    node.metadataVersion = version
    node.metadataEnvelope = base64urlEncode(envelope)
    node.signer = who
    node.signature = ""
    node
}

/* `id`'s records signed by the owner in version 2, as a newer app's: longer than version 1, and of no use without their other halves. */
fun FakeDrive.inVersionTwo(id: String) = write {
    val signature = base64urlEncode(randomBytes(76u))
    node(id).also { it.signer = userId; it.signature = signature; it.version?.signer = userId; it.version?.signature = signature }
}

/* A file put into `folder` by a device that holds `key` for it, at the folder's epoch: as one that saw a swapped key does. */
fun FakeDrive.addedBy(who: String, folder: String, key: ByteArray, name: String, id: String = java.util.UUID.randomUUID().toString()): String {
    val parent = node(folder)
    val own = randomBytes(32u)
    val wrap = nodeWrap(NodeKeyContext(parent.workspaceId, id, folder, parent.keyEpoch.toULong(), 1uL), key, own)
    val sealed = metadataSeal(MetadataContext(parent.workspaceId, id, 1uL), own, NodeMetadata(name, null, null, null, emptyMap()))
    put(FakeDrive.Node(id, parent.workspaceId, folder, "file", 1L, parent.keyEpoch, base64urlEncode(wrap), 1L, base64urlEncode(sealed), who, ""))
    return id
}

/* A link of `node` as rotation work lists it, sealed again by a device that held `key` for the item. */
fun FakeDrive.linkUnder(key: ByteArray, node: String, id: String): JSONObject = node(node).let {
    JSONObject().put("id", id).put("hasPassword", false).put("kdfVersion", JSONObject.NULL)
        .put("secretEnvelope", linkCreate(LinkContext(it.workspaceId, node, it.keyEpoch.toULong(), id), key, null).secretEnvelope)
}

/* `id` given new keys by another device's key change, its name with them. */
fun FakeDrive.rekeyedBy(who: String, id: String) = write {
    keepPreviousKey(id)
    val (node, name, fresh) = Triple(node(id), record(id), randomBytes(32u))
    val parent = node(node.parentId!!)
    node.keyEpoch += 1
    node.parentKeyEpoch = parent.keyEpoch
    node.keyEnvelope = base64urlEncode(nodeWrap(NodeKeyContext(node.workspaceId, id, parent.id, parent.keyEpoch.toULong(), node.keyEpoch.toULong()), keyOf(parent.id), fresh))
    node.metadataEnvelope = base64urlEncode(metadataSeal(MetadataContext(node.workspaceId, id, node.metadataVersion.toULong()), fresh, name))
    node.signer = who
    node.signature = ""
    node
}

/* `count` files in `folder`, each moved by someone else since, whose ids come before every other's: that many kept items at the front. */
fun FakeDrive.keptInFront(count: Int, folder: String, by: String, wrapped: Wrapped = Wrapped.Honest): List<String> = (1..count).map { n ->
    addedBy(by, folder, keyOf(folder), "$n.txt", "00000000-0000-4000-8000-%012d".format(n)).also { movedBy(by, it, folder, wrapped) }
}

/* `id`'s name as these very words, under its own key: as a later app, or a careless one, could write it. */
fun FakeDrive.worded(id: String, words: String) = write {
    node(id).also { it.metadataEnvelope = base64urlEncode(metadataWordsSeal(MetadataContext(it.workspaceId, id, it.metadataVersion.toULong()), keyOf(id), words.toByteArray())) }
}
