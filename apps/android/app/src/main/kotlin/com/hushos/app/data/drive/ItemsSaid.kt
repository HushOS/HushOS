package com.hushos.app.data.drive

import android.database.sqlite.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/*
 * What a request to the drive is about, so that a refusal can be read for the items it speaks of. `since`: when it was asked
 * (`ItemsSaid.now`), before anything was sent.
 */
internal class Asked(path: String, val method: String = "GET", body: JSONObject? = null, val since: Long = ItemsSaid.now()) {
    val route = path.substringBefore('?').split('/').filter { it.isNotEmpty() }
    val workspace: String? = (route.getOrNull(1)?.takeIf { route[0] == "workspaces" } ?: body?.text("workspaceId")
        ?: path.substringAfter('?', "").split('&').firstOrNull { it.startsWith("workspaceId=") }?.substringAfter('='))?.lowercase()

    private val node = body?.optJSONObject("node")
    /* The files, folders and versions it names as being there. */
    val items: List<String> = listOfNotNull(route.getOrNull(1)?.takeIf { route[0] == "nodes" || route[0] == "versions" }, body?.text("nodeId"),
        node?.takeIf { it.optBoolean("existing") }?.text("id"))
    /* The folders it puts something in. */
    val folders: List<String> = (listOf(body?.text("parentId"), node?.text("parentId")) + body?.optJSONArray("folders").objectsIn().map { it.text("parentId") }).filterNotNull().distinct()
    /* The version it says it takes the place of: a refusal that names that very one tells nothing new. */
    val follows: String? = node?.text("expectedVersionId")
    /* The upload it goes on with, known by its number alone; not one it gives up, whose refusal is about the upload. */
    val upload: String? = route.getOrNull(1)?.takeIf { route[0] == "uploads" && route.getOrNull(2) in listOf("parts", "complete") }
    val begins: Boolean get() = method == "POST" && route == listOf("uploads")

    /* What its answer holds of files isn't how they are now: an earlier state the server kept. Or it is the feed, which goes into the mirror itself. */
    val past: Boolean get() = route.lastOrNull() in listOf("kept", "history", "versions") || "replaced" in route

    /* What a refusal says is not there for this person, of what `about` names: this request, or the one that began its upload. */
    fun gone(status: Int, said: JSONObject?, about: Asked = this): List<String> {
        // Its own words alone: a page of something in between says nothing of an item.
        if (said?.opt("message") !is String) return emptyList()
        val code = said.text("code")
        val now = said.optJSONObject("data")?.text("currentVersionId")
        return when {
            status == 404 && code == "not-found" -> about.items + about.folders
            // Of a folder's rows and a file's bytes alone: what else is asked of an item may be somebody else's to know.
            (status == 410 || (status == 403 && code == "forbidden")) && method == "GET" && route.lastOrNull() in listOf("children", "url") -> about.items
            status == 409 && code == "trashed" -> about.items
            status == 409 && code == "parent-trashed" -> about.folders.ifEmpty { about.items }
            status == 409 && now != null && now != about.follows -> about.items
            else -> emptyList()
        }
    }
}

private fun JSONObject.text(name: String): String? = (opt(name) as? String)?.ifEmpty { null }
private fun JSONArray?.objectsIn(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }

/*
 * What the server said of single items, beside the mirror until the feed says it: a row newer than the feed was read to, and a
 * refusal of one it was asked for. Every answer of the drive's comes by here (`DriveApi`), whichever screen or job asked, so that a
 * file kept on this phone is judged by the last word there was, in the next process too. In the mirror's own file, written and
 * emptied under the same rules; ids alone, nothing that is sealed.
 *
 * A row stands until the feed was read past it. A refusal stands until an answer to something asked after it shows the item, or
 * the feed was read to its end since. `keeps`: whether anything on this phone could be opened by it.
 */
internal class ItemsSaid(private val mirror: Mirror, private val session: String = "", private val keeps: () -> Boolean = { true }) {
    companion object {
        internal const val TABLE = "said"
        internal fun create(db: SQLiteDatabase) = db.execSQL(
            "CREATE TABLE IF NOT EXISTS $TABLE (workspace_id TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER, parent TEXT, version TEXT, trashed INTEGER NOT NULL DEFAULT 0, " +
                "whole INTEGER NOT NULL DEFAULT 0, refused_run TEXT, refused_at INTEGER, PRIMARY KEY (workspace_id, id))",
        )

        /* Counted in this process alone: what an earlier one noted is older than anything asked now. */
        private val RUN = UUID.randomUUID().toString()
        private val count = AtomicLong()
        fun now(): Long = count.incrementAndGet()

        /* What the uploads under way are of, by their number: what goes on with one names nothing else. */
        private val uploads = object : LinkedHashMap<String, Asked>() {
            override fun removeEldestEntry(eldest: Map.Entry<String, Asked>) = size > 256
        }
        private const val DEEPEST = 256
        private const val MOST = 500
    }

    private class Row(val id: String, val workspace: String, val seq: Long, val parent: String?, val version: String?, val trashed: Boolean, val whole: Boolean)

    // What is heard

    /* An answer: the items in it as they are now. */
    fun heard(asked: Asked, said: JSONObject) {
        session(accepted = true)
        if (asked.begins) said.optJSONObject("upload")?.text("id")?.let { synchronized(uploads) { uploads[it] = asked } }
        if (asked.past) return
        val rows = ArrayList<Row>().also { find(said, it, 0) }
        // An address is given for a version alone, and with it the server's word that this person may have it.
        val shown = asked.items.takeIf { asked.method == "GET" && asked.route.lastOrNull() == "url" }.orEmpty()
        val gone = if (asked.method == "DELETE" && asked.route.firstOrNull() == "nodes" && asked.route.size == 2) asked.items else emptyList()
        for ((workspace, of) in rows.groupBy { it.workspace }) if (workspace != asked.workspace) note(workspace, of, asked.since)
        asked.workspace?.let { workspace -> note(workspace, rows.filter { it.workspace == workspace }, asked.since, shown, gone) }
    }

    /* A page of the feed that isn't read into the mirror: its rows, and what it says is deleted. */
    fun heardPage(asked: Asked, page: ChangeFeed) {
        val workspace = asked.workspace ?: return
        note(workspace, page.changes.mapNotNull { it.node?.let(::row) }.filter { it.workspace == workspace }, asked.since,
            gone = page.changes.filter { it.kind == "tombstone" }.mapNotNull { it.nodeId })
    }

    /* A refusal: what it is about is not there for this person. The rows it carries are newer ones, and no word that they may be read. */
    fun refused(asked: Asked, status: Int, said: JSONObject?) {
        if (status == 401) return session(accepted = false)
        val about = asked.upload?.let { synchronized(uploads) { uploads[it] } } ?: asked
        val workspace = asked.workspace ?: about.workspace ?: return
        val rows = ArrayList<Row>().also { found -> said?.let { find(it, found, 0) } }.filter { it.workspace == workspace }
        note(workspace, rows, since = null, gone = asked.gone(status, said, about))
    }

    /* An answer that says it item by item: which are there, and which are not. */
    fun heard(asked: Asked, there: Collection<String>, gone: Collection<String>) {
        session(accepted = true)
        asked.workspace?.let { note(it, emptyList(), asked.since, there, gone) }
    }

    private fun row(node: NodeView) = Row(node.id, node.workspaceId.lowercase(), node.changeSeq?.toLong() ?: -1, node.parentId, node.currentVersion?.id, node.trashedAt != null, whole = true)

    private fun find(said: Any?, into: MutableList<Row>, depth: Int) {
        if (depth > 6) return
        when (said) {
            is JSONArray -> for (at in 0 until said.length()) said.opt(at)?.takeIf { it is JSONObject || it is JSONArray }?.let { find(it, into, depth + 1) }
            is JSONObject -> {
                val id = said.text("id")
                val workspace = said.text("workspaceId")
                val seq = (said.opt("changeSeq") as? Number)?.toLong()
                if (id != null && workspace != null && seq != null && said.has("kind")) {
                    into.add(Row(id, workspace.lowercase(), seq, said.text("parentId"), said.optJSONObject("currentVersion")?.text("id"), said.text("trashedAt") != null,
                        whole = said.has("parentId") && said.has("trashedAt") && said.has("currentVersion")))
                } else for (name in said.keys()) said.opt(name)?.takeIf { it is JSONObject || it is JSONArray }?.let { find(it, into, depth + 1) }
            }
        }
    }

    /*
     * Noted, all of it or none. `since`: when what shows `rows` and `shown` was asked for, which ends the refusals heard before then;
     * null for what ends none. Nothing is kept of a drive or folder the mirror holds nothing of: no copy opens by it.
     *
     * Where the disk doesn't take it, no copy of that drive or folder opens without the server until its feed was read to the end
     * (`Mirror.unsaid`), and an app that asked through Files isn't given the answer either: the next process wouldn't know of it.
     */
    private fun note(workspace: String, rows: List<Row>, since: Long?, shown: Collection<String> = emptyList(), gone: Collection<String> = emptyList()) {
        if (rows.isEmpty() && shown.isEmpty() && gone.isEmpty()) return
        val at = now()
        try {
            beforeNote?.invoke()
            val cursor = cursor(workspace) ?: return
            val newer = rows.filter { it.seq > cursor }
            val ends = since != null && refusals(workspace)
            if (newer.isEmpty() && gone.isEmpty() && !ends) return
            mirror.write { db ->
                for (row in newer) {
                    db.execSQL("INSERT OR IGNORE INTO $TABLE (workspace_id, id) VALUES (?, ?)", arrayOf(workspace, row.id.lowercase()))
                    db.execSQL("UPDATE $TABLE SET seq = ?, parent = ?, version = ?, trashed = ?, whole = ? WHERE workspace_id = ? AND id = ? AND (seq IS NULL OR seq < ?)",
                        arrayOf<Any?>(row.seq, row.parent, row.version, if (row.trashed) 1 else 0, if (row.whole) 1 else 0, workspace, row.id.lowercase(), row.seq))
                }
                if (ends) for (id in rows.map { it.id } + shown) db.execSQL(
                    "UPDATE $TABLE SET refused_run = NULL, refused_at = NULL WHERE workspace_id = ? AND id = ? AND (refused_run <> ? OR refused_at < ?)", arrayOf<Any?>(workspace, id.lowercase(), RUN, since))
                for (id in gone) {
                    db.execSQL("INSERT OR IGNORE INTO $TABLE (workspace_id, id) VALUES (?, ?)", arrayOf(workspace, id.lowercase()))
                    db.execSQL("UPDATE $TABLE SET refused_run = ?, refused_at = ? WHERE workspace_id = ? AND id = ?", arrayOf<Any?>(RUN, at, workspace, id.lowercase()))
                }
            }
        } catch (_: NotAuthenticated) {
            // The account left the phone: nothing of it is kept that could open.
        } catch (error: Exception) {
            unsaid(workspace, at, error)
        }
    }

    private fun unsaid(workspace: String, at: Long, error: Exception) {
        android.util.Log.w("HushOSSync", "what the server said wasn't noted: ${error.javaClass.simpleName}")
        mirror.unsaid[workspace] = at
        if (Asking.now != null && keeps()) throw Unreachable()
    }

    /* Tests: run before anything is noted (a disk that takes nothing). */
    internal var beforeNote: (() -> Unit)? = null

    /*
     * `folder` was asked for when the newest change known here was `before`, and `shown` is all the server has in it. Of what lies on this phone
     * (`here`) and of the folders above it, those the mirror still has in that folder are gone; one it has elsewhere by now, or
     * that came since, is not. Where one went that isn't there any more, the feed says.
     */
    fun listed(workspaceId: String, folder: String, shown: Set<String>, before: Long?, here: Collection<String>) {
        if (before == null || here.isEmpty()) return
        val workspace = workspaceId.lowercase()
        note(workspace, emptyList(), since = null, gone = try { missing(workspace, folder, shown, before, here) } catch (error: android.database.SQLException) { return unsaid(workspace, now(), error) })
    }

    /* The newest change this phone has heard of in a drive or family folder (`listed`); null where the mirror holds nothing of it. */
    fun newest(workspaceId: String): Long? = cursor(workspaceId)?.let { cursor ->
        maxOf(cursor, mirror.readableDatabase.rawQuery("SELECT max(seq) FROM $TABLE WHERE workspace_id = ?", arrayOf(workspaceId.lowercase())).use { if (it.moveToFirst()) it.getLong(0) else 0L })
    }

    private fun missing(workspace: String, folder: String, rows: Set<String>, before: Long, here: Collection<String>): List<String> {
        val shown = rows.mapTo(HashSet()) { it.lowercase() }
        val gone = ArrayList<String>()
        val met = HashSet<String>()
        var at = here.map { it.lowercase() }
        repeat(DEEPEST) {
            val next = LinkedHashSet<String>()
            for (part in at.filter { it !in shown && met.add(it) }.chunked(MOST)) for ((id, place) in places(workspace, part)) {
                if (place.parent.equals(folder, ignoreCase = true)) { if (place.seq <= before) gone.add(id) } else place.parent?.let { next.add(it.lowercase()) }
            }
            if (next.isEmpty()) return gone
            at = next.toList()
        }
        return gone
    }

    /* The feed of `workspace` was read to `cursor`, its end, from `since` on: the mirror says it all by now. */
    fun settle(workspaceId: String, cursor: Long, since: Long) {
        val workspace = workspaceId.lowercase()
        if (mirror.readableDatabase.rawQuery("SELECT 1 FROM $TABLE WHERE workspace_id = ? LIMIT 1", arrayOf(workspace)).use { it.moveToFirst() }) mirror.write { db ->
            db.execSQL("UPDATE $TABLE SET refused_run = NULL, refused_at = NULL WHERE workspace_id = ? AND refused_run IS NOT NULL AND (refused_run <> ? OR refused_at < ?)", arrayOf<Any?>(workspace, RUN, since))
            db.execSQL("DELETE FROM $TABLE WHERE workspace_id = ? AND refused_run IS NULL AND (seq IS NULL OR seq <= ?)", arrayOf<Any?>(workspace, cursor))
        }
        mirror.unsaid.computeIfPresent(workspace) { _, at -> at.takeIf { it >= since } }
    }

    private fun refusals(workspace: String): Boolean =
        mirror.readableDatabase.rawQuery("SELECT 1 FROM $TABLE WHERE workspace_id = ? AND refused_run IS NOT NULL LIMIT 1", arrayOf(workspace)).use { it.moveToFirst() }

    /* How far the feed of a drive or a family folder was read; null where the mirror holds nothing of it. */
    fun cursor(workspaceId: String): Long? {
        val workspace = workspaceId.lowercase()
        for (table in listOf("cursors", "feed_states")) mirror.readableDatabase.rawQuery("SELECT cursor FROM $table WHERE workspace_id = ? COLLATE NOCASE", arrayOf(workspace)).use {
            if (it.moveToFirst()) return it.getLong(0)
        }
        return null
    }

    // The session

    private val outKey = "session-out:" + java.security.MessageDigest.getInstance("SHA-256").digest(session.toByteArray()).joinToString("") { "%02x".format(it) }

    /* The server ended this session, or took it again. Kept, so the next process without a network opens nothing by it either. */
    fun session(accepted: Boolean) {
        if (session.isEmpty()) return
        try {
            if (accepted) { if (sessionOut()) mirror.write { it.delete("documents", "key = ?", arrayOf(outKey)) } } else mirror.putDocument(outKey, "true")
            mirror.sessionsOut.remove(outKey)
        } catch (_: NotAuthenticated) {
        } catch (error: Exception) {
            if (!accepted) mirror.sessionsOut.add(outKey)
        }
    }

    fun sessionOut(): Boolean = outKey in mirror.sessionsOut || mirror.document(outKey) != null

    // What a copy is judged by

    /* Where an item was last said to be. Null `parent`: the top. */
    private class Place(val parent: String?, val version: String?, val trashed: Boolean, val seq: Long, val folder: Boolean, val refused: Boolean = false, val whole: Boolean = true)

    /* A file as this phone last knew it: the version current then, and the folder it was in. */
    class Standing(val version: String, val parent: String)

    /*
     * The file `id` of `workspace` as the server last said it is, by the mirror and by what was heard since: null where that is not
     * known whole, or where it or a folder above it is in the Trash, gone, or refused to this person.
     */
    fun standing(workspaceId: String, id: String): Standing? {
        val workspace = workspaceId.lowercase()
        if (mirror.unsaid.containsKey(workspace) || sessionOut()) return null
        return mirror.write {
            if (!whole(workspace)) return@write null
            fun place(of: String) = places(workspace, listOf(of.lowercase())).values.singleOrNull()?.takeIf { !it.refused && !it.trashed && it.whole }
            val file = place(id)?.takeIf { !it.folder } ?: return@write null
            val version = file.version?.takeIf { !refused(workspace, it) } ?: return@write null
            val parent = file.parent ?: return@write null
            var above: String? = parent
            repeat(DEEPEST) {
                val folder = place(above ?: return@write null)?.takeIf { it.folder } ?: return@write null
                above = folder.parent ?: return@write Standing(version, parent)
            }
            null
        }
    }

    /* The feed was read to its end once, and a family folder's by a check that accepted the family, which nothing has undone since. */
    private fun whole(workspace: String): Boolean {
        mirror.readableDatabase.rawQuery("SELECT whole, confirmed FROM feed_states WHERE workspace_id = ?", arrayOf(workspace)).use { if (it.moveToFirst()) return it.getInt(0) != 0 && it.getInt(1) != 0 }
        return mirror.readableDatabase.rawQuery("SELECT c.cursor, r.refilling FROM cursors c JOIN resets r ON r.workspace_id = c.workspace_id WHERE c.workspace_id = ? COLLATE NOCASE", arrayOf(workspace)).use {
            it.moveToFirst() && it.getLong(0) > 0 && it.getInt(1) == 0
        }
    }

    private fun refused(workspace: String, id: String): Boolean =
        mirror.readableDatabase.rawQuery("SELECT 1 FROM $TABLE WHERE workspace_id = ? AND id = ? AND refused_run IS NOT NULL", arrayOf(workspace, id.lowercase())).use { it.moveToFirst() }

    /* These items by the mirror, and by the newer row there was since. At most `MOST` of them. */
    private fun places(workspace: String, ids: List<String>): Map<String, Place> {
        val out = HashMap<String, Place>()
        val marks = ids.joinToString(",") { "?" }
        val bind = (listOf(workspace) + ids).toTypedArray()
        fun body(text: String?) = text?.let { runCatching { JSONObject(it) }.getOrNull() }
        fun add(id: String, json: JSONObject?) {
            if (json == null) return
            out[id.lowercase()] = Place(json.text("parentId"), json.optJSONObject("currentVersion")?.text("id"), json.text("trashedAt") != null, json.optLong("changeSeq"), json.text("kind") == "folder")
        }
        // The rows' ids are the server's, in lowercase as it writes them: by the table's own index.
        mirror.readableDatabase.rawQuery("SELECT id, json FROM nodes WHERE +workspace_id = ? COLLATE NOCASE AND id IN ($marks)", bind).use { while (it.moveToNext()) add(it.getString(0), body(it.getString(1))) }
        mirror.readableDatabase.rawQuery("SELECT id, body FROM feed_rows WHERE workspace_id = ? AND id IN ($marks)", bind).use { while (it.moveToNext()) add(it.getString(0), body(it.getString(1))) }
        mirror.readableDatabase.rawQuery("SELECT id, seq, parent, version, trashed, whole, refused_run FROM $TABLE WHERE workspace_id = ? AND id IN ($marks)", bind).use {
            while (it.moveToNext()) {
                val id = it.getString(0)
                val held = out[id]
                val refused = !it.isNull(6)
                out[id] = if (it.isNull(1) || (held != null && it.getLong(1) <= held.seq)) (held ?: continue).let { h -> Place(h.parent, h.version, h.trashed, h.seq, h.folder, refused) }
                    else Place(it.getString(2), it.getString(3), it.getInt(4) != 0, it.getLong(1), held?.folder ?: it.isNull(3), refused, it.getInt(5) != 0)
            }
        }
        return out
    }
}
