package com.hushos.app.data.drive

import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import com.hushos.client.MirrorBatch
import com.hushos.client.MirrorState
import com.hushos.client.RowKind
import com.hushos.client.RowShape
import org.json.JSONObject

/*
 * The family folders' part of the mirror: the store the shared crate drives (crates/hushos-client), in the shape the
 * iPhone's has, one workspace beside another. This account's own drive keeps the older tables beside them (Mirror) until it
 * moves to the crate too (docs/client-design.md, step 4). Rows are the server's JSON as it came, envelopes and ids: no name
 * or key lands here. Workspaces are named in lowercase.
 *
 * Each folder has a count that every let-go moves in the transaction that empties it, and that stays when the rows go. A
 * write says the count from before it asked the server, so what was asked for before a let-go is never kept after it.
 */
class FamilyMirror(private val mirror: Mirror) : KeptRows {
    companion object {
        internal val TABLES = listOf("feed_rows", "feed_states", "let_goes")

        internal fun create(db: SQLiteDatabase) {
            db.execSQL(
                "CREATE TABLE IF NOT EXISTS feed_rows (workspace_id TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, kind INTEGER NOT NULL, " +
                    "change_seq INTEGER NOT NULL, trashed INTEGER NOT NULL, key_epoch INTEGER NOT NULL, body TEXT, updated_at TEXT, PRIMARY KEY (workspace_id, id))",
            )
            // A folder's shape read from this index alone, never from the bodies.
            db.execSQL("CREATE INDEX IF NOT EXISTS feed_rows_shapes ON feed_rows (workspace_id, id, parent, kind, change_seq, trashed, key_epoch)")
            db.execSQL(
                "CREATE TABLE IF NOT EXISTS feed_states (workspace_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, cursor INTEGER NOT NULL, " +
                    "whole INTEGER NOT NULL, filling_from INTEGER, confirmed INTEGER NOT NULL DEFAULT 0)",
            )
            db.execSQL("CREATE TABLE IF NOT EXISTS let_goes (workspace_id TEXT PRIMARY KEY, count INTEGER NOT NULL)")
        }

        private val START = MirrorState(generation = 0uL, cursor = 0uL, whole = false, fillingFrom = null)
        private val KINDS = listOf(RowKind.FOLDER, RowKind.FILE, RowKind.GONE)
    }

    private fun <T> read(sql: String, vararg bind: String, row: (Cursor) -> T): List<T> =
        mirror.readableDatabase.rawQuery(sql, bind).use { cursor -> generateSequence { if (cursor.moveToNext()) row(cursor) else null }.toList() }

    /* How often the folder was let go of here. Read before anything of it is asked for, and handed to `commit` and `confirm`. */
    fun letGoes(workspaceId: String): Long =
        read("SELECT count FROM let_goes WHERE workspace_id = ?", workspaceId.lowercase()) { it.getLong(0) }.firstOrNull() ?: 0L

    /* Where a folder's rows stand; one nobody wrote yet is at the start. */
    fun state(workspaceId: String): MirrorState =
        read("SELECT generation, cursor, whole, filling_from FROM feed_states WHERE workspace_id = ?", workspaceId.lowercase()) {
            MirrorState(it.getLong(0).toULong(), it.getLong(1).toULong(), it.getInt(2) != 0, if (it.isNull(3)) null else it.getLong(3).toULong())
        }.firstOrNull() ?: START

    enum class Committed { COMMITTED, MOVED, LET_GO }

    /*
     * One batch in one transaction, only where the rows stand where it expects (another vault may have written first) and the
     * folder wasn't let go of since `letGoes`. It takes the confirmed mark with it: what a page brought is confirmed only by
     * the check that reads the feed to its end.
     */
    fun commit(workspaceId: String, batch: MirrorBatch, letGoes: Long): Committed = mirror.write { db ->
        val workspace = workspaceId.lowercase()
        if (letGoes(workspace) != letGoes) return@write Committed.LET_GO
        if (state(workspace) != batch.expect) return@write Committed.MOVED
        if (batch.clear) db.delete("feed_rows", "workspace_id = ?", arrayOf(workspace))
        db.compileStatement(
            "INSERT OR REPLACE INTO feed_rows (workspace_id, id, parent, kind, change_seq, trashed, key_epoch, body, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).use { put ->
            for ((shape, body) in batch.puts) {
                put.clearBindings()
                put.bindString(1, workspace)
                put.bindString(2, shape.id)
                shape.parent?.let { put.bindString(3, it) }
                put.bindLong(4, KINDS.indexOf(shape.kind).toLong())
                put.bindLong(5, signed(shape.changeSeq))
                put.bindLong(6, if (shape.trashed) 1 else 0)
                put.bindLong(7, signed(shape.keyEpoch))
                body?.let { text ->
                    put.bindString(8, text)
                    JSONObject(text).optString("updatedAt").ifEmpty { null }?.let { put.bindString(9, it) }
                }
                put.executeInsert()
            }
        }
        for (id in batch.deletes) db.delete("feed_rows", "workspace_id = ? AND id = ?", arrayOf(workspace, id))
        val next = batch.next
        db.execSQL(
            "INSERT OR REPLACE INTO feed_states (workspace_id, generation, cursor, whole, filling_from, confirmed) VALUES (?, ?, ?, ?, ?, 0)",
            arrayOf<Any?>(workspace, signed(next.generation), signed(next.cursor), if (next.whole) 1 else 0, next.fillingFrom?.let(::signed)),
        )
        Committed.COMMITTED
    }

    /* SQLite holds signed numbers: one past them ends the transaction, never cut short. */
    private fun signed(number: ULong): Long = number.toLong().also { check(it >= 0) { "a number of the feed is past what this phone keeps" } }

    /* Every row's shape with the state they stand at, read together. */
    fun shapes(workspaceId: String): Pair<MirrorState, List<RowShape>> = mirror.write {
        state(workspaceId) to read("SELECT id, parent, kind, change_seq, trashed, key_epoch FROM feed_rows WHERE workspace_id = ?", workspaceId.lowercase()) {
            RowShape(it.getString(0), it.getString(1), KINDS[it.getInt(2)], it.getLong(3).toULong(), it.getInt(4) != 0, it.getLong(5).toULong())
        }
    }

    private val unbound by lazy { FamilyMirror(mirror.unbound) }

    override fun kept(workspaceId: String, ids: Collection<String>): Map<String, NodeView> =
        bodies(workspaceId, ids).mapNotNull { (id, kept) -> runCatching { row(kept.second) }.getOrNull()?.let { id to it } }.toMap()

    /* A row from its body here, which it can be read back from. */
    fun row(body: String): NodeView = NodeView.from(JSONObject(body)).keptBy(unbound)

    /* The rows named, each with the change it stands at and its body; one not held, or with no body, is left out. */
    fun bodies(workspaceId: String, ids: Collection<String>): Map<String, Pair<ULong, String>> = mirror.write {
        // Under SQLite's limit of bound arguments a statement.
        ids.distinct().chunked(500).flatMap { part ->
            val marks = part.joinToString(",") { "?" }
            read("SELECT id, change_seq, body FROM feed_rows WHERE workspace_id = ? AND id IN ($marks) AND body IS NOT NULL", workspaceId.lowercase(), *part.toTypedArray()) {
                it.getString(0) to (it.getLong(1).toULong() to it.getString(2))
            }
        }.toMap()
    }

    /*
     * The rows as they stand at `at`, the end of the feed, are what an accepted and settled check of the family read: the next
     * launch may draw them before it asks (docs/family-fast-open-design.md 3.2). Not when they moved on or the folder was let
     * go of meanwhile. Whether they are marked now.
     */
    fun confirm(workspaceId: String, at: MirrorState, letGoes: Long): Boolean = mirror.write { db ->
        val workspace = workspaceId.lowercase()
        if (!at.whole || letGoes(workspace) != letGoes || state(workspace) != at) return@write false
        db.execSQL("UPDATE feed_states SET confirmed = 1 WHERE workspace_id = ?", arrayOf(workspace))
        true
    }

    fun confirmed(workspaceId: String): Boolean =
        read("SELECT confirmed FROM feed_states WHERE workspace_id = ?", workspaceId.lowercase()) { it.getInt(0) != 0 }.firstOrNull() ?: false

    /*
     * These folders let go of: nothing asked for before is kept after. Their rows go, unless the
     * family is only refused (`rows` false): what this phone holds of it stays, no longer confirmed, until a check accepts it again. All of
     * it or none.
     */
    fun letGo(workspaceIds: Collection<String>, rows: Boolean = true) {
        if (workspaceIds.isEmpty()) return
        mirror.write { db ->
            // Small pictures from before ThumbnailStore say nothing of whose they are, so all of them go where any are still here.
            db.execSQL("DROP TABLE IF EXISTS thumbnails")
            for (workspace in workspaceIds.mapTo(LinkedHashSet()) { it.lowercase() }) {
                db.execSQL("INSERT OR REPLACE INTO let_goes (workspace_id, count) VALUES (?, ?)", arrayOf<Any?>(workspace, letGoes(workspace) + 1))
                if (!rows) {
                    db.execSQL("UPDATE feed_states SET confirmed = 0 WHERE workspace_id = ?", arrayOf(workspace))
                    continue
                }
                db.delete("feed_rows", "workspace_id = ?", arrayOf(workspace))
                db.delete("feed_states", "workspace_id = ?", arrayOf(workspace))
                db.delete(ItemsSaid.TABLE, "workspace_id = ?", arrayOf(workspace))
            }
        }
    }

    /* Every folder with rows or a state here. */
    fun workspaces(): List<String> = read("SELECT workspace_id FROM feed_states UNION SELECT DISTINCT workspace_id FROM feed_rows") { it.getString(0) }
}
