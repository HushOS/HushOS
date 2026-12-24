package com.hushos.app.data.drive

import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyTarget
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.writing
import com.hushos.core.DocumentContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.documentOpen
import com.hushos.core.documentSeal
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/*
 * Tags: flat sets an item belongs to across folders. The workspace keeps one
 * registry as a sealed document under the workspace key (tags, and which
 * items carry each), so a share's recipient learns nothing of them. Each
 * family folder keeps one list of its own the same way, under its area key:
 * the family's, seen and used by everyone in it.
 */
data class Tag(val id: String, val name: String, val colour: String)

/*
 * The registry as edited here, over the document as read: `raw` is the opened JSON, kept whole, so a
 * field a newer client writes (beside `tags`, inside a tag, or in `items` under a key that is no tag)
 * survives a save from this one. `tags` and `items` are the parts this version reads and edits; a save
 * writes them over `raw` and leaves the rest as it was.
 */
class TagRegistry(val tags: MutableList<Tag>, val items: MutableMap<String, MutableList<String>>, private val raw: JSONObject = JSONObject()) {
    /* The ids `items` speaks for: the tags as read and any made since. A key in raw `items` outside these is not ours to drop. */
    private val known: MutableSet<String> = tags.mapTo(HashSet()) { it.id }

    companion object {
        /* The Ledger colours tags were first given, still read wherever a tag has one. */
        val PRESETS = listOf("blue", "ink", "yellow", "teal", "coral")
        /*
         * The swatches offered for a tag and the colours new tags cycle through: the ones folders offer, as their
         * hex, in the web's order and with its names (packages/drive/src/colour.ts FOLDER_COLOURS, COLOUR_NAMES).
         */
        val OFFERED = listOf("#70adfb", "#53c48e", "#f28881", "#aa9cf7", "#00c3cb", "#e488be", "#8fbb5f", "#e99355")
        private val NAMES = OFFERED.zip(listOf("Blue", "Mint", "Coral", "Violet", "Teal", "Pink", "Lime", "Orange")).toMap()
        /* A tag colour's name: an offered swatch's, an older tag's preset, or "Custom colour". */
        fun colourName(colour: String): String =
            NAMES[colour] ?: if (colour in PRESETS) colour.replaceFirstChar { it.uppercase() } else "Custom colour"
        fun empty() = TagRegistry(mutableListOf(), mutableMapOf())

        fun parse(json: String): TagRegistry {
            val root = JSONObject(json)
            // As the web's parseRegistry: a version this app doesn't know is a format it can't write back.
            val version = root.opt("version")
            if (version != 1 && version != 2) throw AuthFailure("The tag list was made by a newer app.")
            val tags = root.getJSONArray("tags").let { a -> (0 until a.length()).map { a.getJSONObject(it) }.map { Tag(it.getString("id"), it.getString("name"), it.getString("colour")) } }
            val items = mutableMapOf<String, MutableList<String>>()
            val raw = root.optJSONObject("items") ?: JSONObject()
            for (tag in tags) raw.optJSONArray(tag.id)?.let { a -> items[tag.id] = (0 until a.length()).map { a.getString(it) }.toMutableList() }
            return TagRegistry(tags.toMutableList(), items, root)
        }
    }

    fun toJson(): String {
        val out = JSONObject(raw.toString())
        val rawTags = HashMap<String, JSONObject>()
        raw.optJSONArray("tags")?.let { a -> for (i in 0 until a.length()) a.optJSONObject(i)?.let { t -> t.optString("id").ifEmpty { null }?.let { rawTags[it] = t } } }
        val tagArray = JSONArray(tags.map { tag ->
            val entry = rawTags[tag.id]?.let { JSONObject(it.toString()) } ?: JSONObject()
            entry.put("id", tag.id).put("name", tag.name).put("colour", tag.colour)
        })
        val items = out.optJSONObject("items") ?: JSONObject()
        for (id in known) items.remove(id)
        for ((k, v) in this.items) if (v.isNotEmpty()) items.put(k, JSONArray(v))
        return out.put("version", 2).put("tags", tagArray).put("items", items).toString()
    }

    fun tagsOf(nodeId: String): List<Tag> = tags.filter { items[it.id]?.contains(nodeId) == true }
    fun nodesWith(tagId: String): List<String> = items[tagId].orEmpty()

    /* A new tag in `colour`, or the next colour the web offers, cycling as the web does. */
    fun add(name: String, colour: String? = null): Tag {
        val clean = checkName(name)
        tags.firstOrNull { it.name.equals(clean, ignoreCase = true) }?.let { return it }
        if (tags.size >= 200) throw AuthFailure("A workspace can have at most 200 tags.")
        val tag = Tag(UUID.randomUUID().toString(), clean, colour ?: OFFERED[tags.size % OFFERED.size])
        tags.add(tag)
        known.add(tag.id)
        return tag
    }

    fun rename(id: String, name: String) {
        val clean = checkName(name)
        val index = tags.indexOfFirst { it.id == id }
        if (index >= 0) tags[index] = tags[index].copy(name = clean)
    }

    fun recolour(id: String, colour: String) {
        val index = tags.indexOfFirst { it.id == id }
        if (index >= 0) tags[index] = tags[index].copy(colour = colour)
    }

    fun remove(id: String) {
        tags.removeAll { it.id == id }
        items.remove(id)
    }

    /* The same for somebody told it is on `count` items: refused while it is on more by now, as another device saved it. */
    fun remove(id: String, count: Int) {
        val now = nodesWith(id).size
        if (now > count) throw AuthFailure("“${tags.firstOrNull { it.id == id }?.name}” is on ${if (now == 1) "1 item" else "$now items"} now. Nothing was removed.")
        remove(id)
    }

    fun assign(nodeId: String, tagIds: Collection<String>) {
        if (tagIds.size > 16) throw AuthFailure("An item can carry at most 16 tags.")
        // A tag the node keeps keeps its place in the list, as on the web; only what changed moves.
        for (tag in tags) {
            val nodes = items.getOrPut(tag.id) { mutableListOf() }
            if (tag.id in tagIds) { if (nodeId !in nodes) nodes.add(nodeId) } else nodes.remove(nodeId)
            if (nodes.isEmpty()) items.remove(tag.id)
        }
    }

    private fun checkName(name: String): String {
        val clean = name.trim().replace(Regex("\\s+"), " ")
        if (clean.isEmpty()) throw AuthFailure("Enter a tag name.")
        if (clean.codePointCount(0, clean.length) > 40) throw AuthFailure("Use a tag name of at most 40 characters.")
        return clean
    }
}

private const val TAGS_KIND = "tags"

/*
 * A family folder's tag list couldn't be opened or sealed because its keys moved on (a key change this phone hasn't
 * caught up with, or one still on its way to the folder): the caller syncs the family once and tries once more.
 */
class TagKeysMoved(title: String, words: String) : Refused(title, words)

/* The server refused a list sealed under a key version other than the folder's current one (409 `key-changed`). */
private const val KEY_CHANGED_WORDS = "This folder is being updated. Try again in a moment."

/* The core's words for a family folder whose keys moved on (area_ledger.rs), and its document's (DOCUMENT_NOT_CURRENT). */
internal val KEYS_MOVED = setOf(
    "This folder’s keys changed: the key change has not reached it yet.",
    "This folder’s keys changed. Reload to continue.",
    "This document is not sealed under the folder’s current key.",
)

/*
 * A family folder refusal in the person's words: one a sync could cure is TagKeysMoved, the rest a plain refusal. Judged by
 * the core's own sentence (a FamilyFailure carries it beside its worded one), never by words already reworded for a screen.
 */
internal fun familyTagRefusal(title: String, error: Exception): Exception {
    val raw = (error as? com.hushos.app.data.families.FamilyFailure)?.raw ?: error.message.orEmpty()
    val words = if (raw == "This document is not sealed under the folder’s current key.") "This folder’s tags didn’t open. Try again in a moment."
        else com.hushos.app.data.families.FamilyWords.keyChangeWords(raw)
    return if (raw in KEYS_MOVED) TagKeysMoved(title, words) else Refused(title, words)
}

/* A tag list as read, and the version the next write is based on. `fromServer`: the server gave it just now, else it is this phone's copy, for want of an answer. */
data class TagList(val registry: TagRegistry, val version: Int, val fromServer: Boolean)

/*
 * The registry `ws` holds (this account's own workspace by default, or a family folder's), with the version the next
 * write is based on. This account's own is sealed under its workspace key and kept sealed in the mirror, so it reads
 * without network too; a family folder's is the family's, sealed under the folder's area key, which only the area ledger
 * holds (and opens only at the folder's current key version), and is not kept on this phone: leaving the family leaves
 * nothing of it behind.
 */
fun Vault.tags(ws: String = workspaceId): TagList {
    if (isFamilyWorkspace(ws)) return familyTags(ws)
    if (!ws.equals(workspaceId, ignoreCase = true)) throw Refused("Tags aren’t available here", "Only your own files and family folders have tags.")
    // Kept sealed in the mirror, so the registry reads without network too.
    val key = Mirror.tagsKey(ws)
    val since = mirror.refusals
    var fromServer = true
    val document = try {
        ofDrive { api.document(ws, TAGS_KIND) }.also { fetched ->
            keepDocument(key, org.json.JSONObject().put("envelope", fetched?.first ?: org.json.JSONObject.NULL).put("version", fetched?.second ?: 0).toString(), since)
        }
    } catch (error: Unreachable) {
        val cached = mirror.document(key)?.let { org.json.JSONObject(it) } ?: throw error
        fromServer = false
        if (cached.isNull("envelope")) null else cached.getString("envelope") to cached.getInt("version")
    } ?: return TagList(TagRegistry.empty(), 0, fromServer)
    val json = documentOpen(DocumentContext(ws, TAGS_KIND, document.second.toULong()), workspaceKey(), base64urlDecode(document.first))
    return TagList(TagRegistry.parse(json), document.second, fromServer)
}

/* This account's own list as the sealed copy kept here has it, with nothing asked; null without one, or when it doesn't open. */
fun Vault.tagsFromDevice(): TagRegistry? {
    val ws = (loadSavedWorkspace() ?: return null).workspaceId
    val kept = mirror.document(Mirror.tagsKey(ws))?.let { org.json.JSONObject(it) }?.takeIf { !it.isNull("envelope") } ?: return null
    return runCatching {
        TagRegistry.parse(documentOpen(DocumentContext(ws, TAGS_KIND, kept.getInt("version").toULong()), workspaceKey(), base64urlDecode(kept.getString("envelope"))))
    }.getOrNull()
}

private fun Vault.familyTags(ws: String): TagList {
    // Never opened under any key but the family's: a folder whose family isn't open in this vault waits for it.
    if (!areaLedger.isArea(ws)) throw Refused("Tags couldn’t be opened", com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
    val document = api.document(ws, TAGS_KIND) ?: return TagList(TagRegistry.empty(), 0, fromServer = true)
    val json = try {
        areaLedger.openDocument(ws, TAGS_KIND, document.second.toULong(), base64urlDecode(document.first))
    } catch (error: com.hushos.core.CoreException) {
        throw familyTagRefusal("Tags couldn’t be opened", error)
    }
    return TagList(TagRegistry.parse(json), document.second, fromServer = true)
}

/*
 * Seals and writes the registry of `ws` one version up; a stale base is reloaded and the change reapplied once. In a
 * family folder it is a family write like any other (familyTarget, then the final gate as it is sent): refused before
 * anything is asked of the server while this phone may not write there, and sealed by the area ledger under the
 * folder's key at its write version.
 */
fun Vault.saveTags(ws: String = workspaceId, change: (TagRegistry) -> Unit): TagRegistry {
    // Before `writing`, whose own precondition (requireAtHead) may ask the server for the workspace and the feed.
    tagsAreFamilys(ws)
    return writing { saveTagsAt(ws, change) }
}

/* Whether `ws`'s tags are a family folder's, refused where a list may not be written now. */
private fun Vault.tagsAreFamilys(ws: String): Boolean {
    val family = try {
        familyTarget(ws)
    } catch (refused: com.hushos.app.data.families.FamilyFailure) {
        throw familyTagRefusal("Tags weren’t saved", refused)
    }
    if (!family && !ws.equals(workspaceId, ignoreCase = true)) throw Refused("Tags aren’t available here", "Only your own files and family folders have tags.")
    return family
}

private fun Vault.saveTagsAt(ws: String, change: (TagRegistry) -> Unit): TagRegistry {
    // Asked again: the catch-up may have taken a moment, and this decision is the one the final gate goes by.
    val family = tagsAreFamilys(ws)
    var attempt = 0
    while (true) {
        val (registry, version) = tags(ws)
        change(registry)
        val context = DocumentContext(ws, TAGS_KIND, (version + 1).toULong())
        // A family folder's list names the area key version it is sealed under: the server takes it only at the folder's
        // current one, so a phone still on a replaced key never writes the first list nobody else can open.
        val (envelope, keyVersion) = if (family) {
            try {
                areaLedger.sealDocument(ws, TAGS_KIND, (version + 1).toULong(), registry.toJson()).let { it.envelope to it.keyVersion.toLong() }
            } catch (error: com.hushos.core.CoreException) {
                throw familyTagRefusal("Tags weren’t saved", error)
            }
        } else documentSeal(context, workspaceKey(), registry.toJson()) to null
        try {
            api.putDocument(ws, TAGS_KIND, version, base64urlEncode(envelope), keyVersion)
            return registry
        } catch (error: ApiError) {
            // The folder's keys moved on since this phone last checked its family: a sync, then one more try (TagKeysMoved).
            if (family && error.status == 409 && error.code == "key-changed") throw TagKeysMoved("Tags weren’t saved", KEY_CHANGED_WORDS)
            if (error.status != 409 || attempt > 0) throw error
            attempt++
        } catch (refused: com.hushos.app.data.families.FamilyFailure) {
            // The final gate, as the write is sent: a key change this phone learned of since the write began is the same cue.
            throw familyTagRefusal("Tags weren’t saved", refused)
        }
    }
}
