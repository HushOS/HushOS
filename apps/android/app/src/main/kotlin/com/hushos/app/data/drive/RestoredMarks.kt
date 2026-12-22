package com.hushos.app.data.drive

import com.hushos.app.data.vault.RestoredItem
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/*
 * Items this device put right after someone's move or rename (vault/Kept.kt), until the person has looked: said on the item's
 * row and in its Info, and nowhere else. Ids and times alone, and gone with the account at sign-out. A mark goes once the item
 * or its Info is opened, after 30 days, or with the item when it is deleted for good. The iPhone's twin is RestoredMarks.swift.
 */
data class RestoredMarks(private val marks: List<Mark> = emptyList()) {
    data class Mark(val workspaceId: String, val nodeId: String, val by: String?, val at: Long)

    val isEmpty: Boolean get() = marks.isEmpty()

    /* The same by item: a row asks on every draw. */
    private val byItem: Map<Pair<String, String>, Mark> by lazy { marks.associateBy { it.workspaceId to it.nodeId } }

    /* Whether the item has a mark, whatever its folders say. */
    fun has(workspaceId: String, nodeId: String): Boolean = (workspaceId.lowercase() to nodeId.lowercase()) in byItem

    /* Without the marks of these drives. */
    fun withoutWorkspaces(workspaces: Collection<String>): RestoredMarks {
        val gone = workspaces.mapTo(HashSet()) { it.lowercase() }
        return if (marks.none { it.workspaceId in gone }) this else RestoredMarks(marks.filterNot { it.workspaceId in gone })
    }

    /* Twice is once, at its latest; past the most, the oldest goes. */
    fun with(item: RestoredItem, now: Long = System.currentTimeMillis()): RestoredMarks {
        val mark = Mark(item.workspaceId.lowercase(), item.nodeId.lowercase(), item.by?.lowercase(), now)
        return RestoredMarks((marks.filterNot { it.workspaceId == mark.workspaceId && it.nodeId == mark.nodeId } + mark).takeLast(MOST))
    }

    /* Looked at, or deleted for good. */
    fun without(workspaceId: String, nodeIds: Collection<String>): RestoredMarks {
        val gone = nodeIds.mapTo(HashSet()) { it.lowercase() }
        val left = marks.filterNot { it.workspaceId == workspaceId.lowercase() && it.nodeId in gone }
        return if (left.size == marks.size) this else RestoredMarks(left)
    }

    /*
     * What an item's row and Info say, or null. Nothing inside a folder that says it itself (`above`, its folders): the folder
     * was what was put back. `name`: what this person calls someone, from their contacts or the family's member list.
     */
    fun words(workspaceId: String, nodeId: String, above: Collection<String>, me: String, now: Long = System.currentTimeMillis(), name: (String) -> String?): String? {
        val ws = workspaceId.lowercase()
        val mark = byItem[ws to nodeId.lowercase()]?.takeIf { now - it.at < DAYS_MS } ?: return null
        if (above.any { (ws to it.lowercase()) in byItem }) return null
        val by = mark.by ?: return SOMEONE_ELSE
        if (by == me.lowercase()) return "Restored after a change"
        // A contact with no name goes by their address, or as “Someone”: that names nobody.
        val full = name(by)?.takeUnless { it == "Someone" || '@' in it } ?: return SOMEONE_ELSE
        val first = full.trim().split(Regex("\\s+")).first().ifEmpty { return SOMEONE_ELSE }
        return "Restored after $first’s change"
    }

    /* Written whole, under another name first. */
    fun save(file: File) {
        if (marks.isEmpty()) { file.delete(); return }
        val rows = JSONArray()
        for (mark in marks) rows.put(JSONObject().put("workspaceId", mark.workspaceId).put("nodeId", mark.nodeId).put("by", mark.by ?: JSONObject.NULL).put("at", mark.at))
        val next = File(file.path + ".next")
        next.writeText(rows.toString())
        if (!next.renameTo(file)) next.delete()
    }

    companion object {
        const val FILE = "restored.json"
        const val MOST = 2000
        const val DAYS_MS = 30L * 24 * 60 * 60 * 1000
        private const val SOMEONE_ELSE = "Restored after a change by someone else"

        fun file(context: android.content.Context) = File(context.filesDir, FILE)

        fun read(file: File, now: Long = System.currentTimeMillis()): RestoredMarks = runCatching {
            val rows = JSONArray(file.readText())
            RestoredMarks((0 until rows.length()).map(rows::getJSONObject)
                .map { Mark(it.getString("workspaceId"), it.getString("nodeId"), if (it.isNull("by")) null else it.getString("by"), it.getLong("at")) }
                .filter { now - it.at < DAYS_MS })
        }.getOrDefault(RestoredMarks())
    }
}
