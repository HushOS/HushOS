package com.hushos.app.data.drive

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.DatabaseUtils.longForQuery
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import android.database.sqlite.SQLiteOpenHelper
import com.hushos.app.data.photos.PhotoList
import com.hushos.app.data.transfers.Reservations
import org.json.JSONObject

/*
 * The tree mirror, as the web keeps one in IndexedDB: every node of a
 * workspace as the server serves it, in SQLite so the app and the documents
 * provider read the same rows. Rows are envelopes and ids, the same bytes the
 * server holds; no name or key ever lands here. A page of the change feed and
 * the cursor it advances to are written in one transaction, so the cursor
 * never claims a page that was not kept. The small pictures are in a store of
 * their own (ThumbnailStore).
 *
 * Nothing of an account stays on the phone after it leaves (a sign-out, the device removed). A session's work holds a
 * handle made with the account generation it began in (`forAccount`, the upload ledger's, which every wipe moves before
 * it clears the mirror), and every write goes through `write`, which checks that generation inside its own transaction on
 * the one connection the wipe's clear takes too: a write either commits before the clear, which then removes it, or is
 * refused with NotAuthenticated, so a build or sync still running at a sign-out writes nothing after the wipe.
 *
 * `nodes`, `cursors`, `purged` and `resets` are this account's own drive. The family folders have tables of their own in
 * the same file (FamilyMirror), written through the same `write` and emptied by the same `clear`.
 */
class Mirror private constructor(private val store: Store, val accountGeneration: Long?, private val over: () -> Boolean = { false }) : KeptRows {
    private class Store(context: Context) : SQLiteOpenHelper(context, "mirror.db", null, 1) {
        /* Mirror.feedLock: one for every handle. */
        val feedLock = Any()
        /* Mirror.refusals and the last of them: counted in the process, for every handle. */
        val refusals = java.util.concurrent.atomic.AtomicInteger()
        @Volatile var refused: Exception? = null
        /* Mirror.refusedHere. */
        @Volatile var refusedHere = false
        /* Mirror.forgets. */
        val forgets = java.util.concurrent.atomic.AtomicInteger()
        /* Mirror.unsaid and Mirror.sessionsOut. */
        val unsaid = java.util.concurrent.ConcurrentHashMap<String, Long>()
        val sessionsOut: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE nodes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL)")
            db.execSQL("CREATE INDEX nodes_workspace ON nodes (workspace_id)")
            db.execSQL("CREATE TABLE cursors (workspace_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL)")
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}

        /* Sealed documents the app needs before it can ask the server: the workspace view, the tags registry. */
        override fun onOpen(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE IF NOT EXISTS documents (key TEXT PRIMARY KEY, json TEXT NOT NULL)")
            // Folders deleted for good whose contents may still be here (`purged`).
            db.execSQL("CREATE TABLE IF NOT EXISTS purged (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)")
            db.execSQL("CREATE TABLE IF NOT EXISTS resets (workspace_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, refilling INTEGER NOT NULL)")
            PhotoList.TABLES.forEach(db::execSQL)
            db.execSQL("CREATE TABLE IF NOT EXISTS photo_index (space TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (space, part))")
            FamilyMirror.create(db)
            ItemsSaid.create(db)
        }
    }

    companion object {
        @Volatile private var instance: Store? = null

        /* One helper per process: the app and the documents provider share its connection, so their writes never lock each other out. */
        private fun store(context: Context): Store = instance ?: synchronized(this) { instance ?: Store(context.applicationContext).also { instance = it } }

        private const val PART = 1_000_000

        /* How many rows a statement asks for: what fits one part of a cursor in memory (2 MB) also where rows are long. */
        internal const val ROWS = 500

        /*
         * The statement for `count` rows by their ids: their places first, then the rows in that order, as they lie on the disk.
         * In the order of their ids each was a jump elsewhere, ten times as long for a drive not in memory. The `+` keeps SQLite
         * from going by the workspace: with no figures about the table it takes that index for the better one, and it holds the
         * whole drive.
         */
        internal fun named(count: Int) =
            "SELECT json FROM nodes WHERE +workspace_id = ? AND rowid IN (SELECT rowid FROM nodes WHERE id IN (${List(count) { "?" }.joinToString(",")}))"

        fun tagsKey(workspaceId: String) = "tags:$workspaceId"
        fun photoFoldersKey(userId: String) = "photo-folders:$userId"

        /* The whole store, unfenced: the wipe that clears it, and reads that belong to no session. */
        fun shared(context: Context): Mirror = Mirror(store(context), null)

        /* A session's handle: its writes land only while no wipe has happened since `generation` (Reservations.generation), and not once it is `over`. */
        fun forAccount(context: Context, generation: Long, over: () -> Boolean = { false }): Mirror = Mirror(store(context), generation, over)
    }

    internal val readableDatabase: SQLiteDatabase get() = store.readableDatabase

    /*
     * Every write, in one transaction that first checks this handle's account is still the one on the phone. Nested in an
     * outer one, it joins it. `since`: how many refusals there were (`refusals`) when what it writes was asked for; one heard
     * since, by any handle, refuses it.
     */
    internal fun <T> write(since: Int? = null, body: (SQLiteDatabase) -> T): T {
        val db = store.writableDatabase
        db.beginTransaction()
        try {
            if (accountGeneration != null && accountGeneration != Reservations.generation) throw NotAuthenticated()
            if (over()) throw com.hushos.app.data.vault.SessionEnded()
            if (since != null) refusalSince(since)?.let { throw it }
            val out = body(db)
            db.setTransactionSuccessful()
            return out
        } finally {
            db.endTransaction()
        }
    }

    /*
     * Held by whoever pulls the feed into the mirror, from reading where the mirror stands to the last page applied: the
     * app's, the provider's and the transfer jobs' Vaults share the mirror, and a pull that started from a cursor the
     * mirror no longer stands on must not land beside another's reset. Never the helper itself, whose monitor
     * SQLiteOpenHelper takes for every read.
     */
    val feedLock: Any get() = store.feedLock

    /*
     * Where a workspace's mirror stands: its cursor; its generation, which every clear bumps, so a cursor a Vault took
     * under an earlier one is known to describe rows the mirror no longer holds; and whether a refill after a clear
     * is still unfinished, when the cursor is only as far as the refill got and no other cursor may move it.
     */
    data class FeedState(val cursor: Int, val generation: Long, val refilling: Boolean)

    fun state(workspaceId: String): FeedState = write { db ->
        db.execSQL("INSERT OR IGNORE INTO resets (workspace_id, generation, refilling) VALUES (?, 1, 0)", arrayOf(workspaceId))
        db.rawQuery("SELECT generation, refilling FROM resets WHERE workspace_id = ?", arrayOf(workspaceId)).use {
            it.moveToFirst()
            FeedState(cursor(workspaceId), it.getLong(0), it.getInt(1) != 0)
        }
    }

    /* The generation alone, without `state`'s write: 0 when nothing is known of the workspace. */
    fun generation(workspaceId: String): Long = readableDatabase.rawQuery("SELECT generation FROM resets WHERE workspace_id = ?", arrayOf(workspaceId)).use {
        if (it.moveToFirst()) it.getLong(0) else 0L
    }

    /* A first fill begins (nothing here yet): like a refill, unfinished until it reaches the head of the feed. */
    fun filling(workspaceId: String) = write { db ->
        db.execSQL("INSERT OR IGNORE INTO resets (workspace_id, generation, refilling) VALUES (?, 1, 0)", arrayOf(workspaceId))
        db.execSQL("UPDATE resets SET refilling = 1 WHERE workspace_id = ?", arrayOf(workspaceId))
    }

    /* A refill reached the head of the feed: the mirror holds the whole workspace again. */
    fun refilled(workspaceId: String) = write { db ->
        db.execSQL("UPDATE resets SET refilling = 0 WHERE workspace_id = ?", arrayOf(workspaceId))
    }

    /* A new generation, a refill owed (in the clear's own transaction). */
    private fun reset(db: SQLiteDatabase, workspaceId: String) {
        val generation = db.rawQuery("SELECT generation FROM resets WHERE workspace_id = ?", arrayOf(workspaceId)).use { if (it.moveToFirst()) it.getLong(0) else 0L }
        db.insertWithOnConflict("resets", null, ContentValues().apply {
            put("workspace_id", workspaceId); put("generation", generation + 1); put("refilling", 1)
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun document(key: String): String? = readableDatabase.rawQuery("SELECT json FROM documents WHERE key = ?", arrayOf(key)).use {
        if (it.moveToFirst()) it.getString(0) else null
    }

    /*
     * How many times the server refused this account's drive in this process, whichever handle heard it (`forgetDrive`): what
     * was asked before a refusal is not written after it. `refusalSince`: the last one, if any came since `count`.
     */
    val refusals: Int get() = store.refusals.get()
    fun refusalSince(count: Int): Exception? = if (store.refusals.get() == count) null else store.refused

    /*
     * The drives and family folders of which something the server said isn't on disk (`ItemsSaid`), and when it was heard; and the
     * sessions it ended whose end isn't. One for every handle of the process.
     */
    internal val unsaid: java.util.concurrent.ConcurrentHashMap<String, Long> get() = store.unsaid
    internal val sessionsOut: MutableSet<String> get() = store.sessionsOut

    /* How many times the copy of a refused drive left the disk in this process, whichever handle took it: one the disk held on to isn't counted. */
    val forgets: Int get() = store.forgets.get()

    /*
     * The drive kept here goes: its rows, where they stood, its small pictures in `pictures`, its tags and its index of photos, and the workspace
     * document `key` that opens them. The pictures first, in a file of their own: when they don't go nothing here does, and it
     * throws, so whoever asks again still finds whose they are. `workspaceId` is the drive the server refused, whose document stays when it is of
     * another by now; null is the one this account had (the mirror holds one, see buildCatalogue). Counted first, so nothing
     * asked before lands after.
     */
    fun forgetDrive(workspaceId: String?, key: String, because: Exception, pictures: ThumbnailStore) {
        store.refused = because
        store.refusedHere = true
        store.refusals.incrementAndGet()
        write { db ->
            val named = document(key)?.let { runCatching { JSONObject(it).getString("workspaceId") }.getOrNull() }
            if (workspaceId == null || named == null || named.equals(workspaceId, ignoreCase = true)) {
                db.delete("documents", "key = ?", arrayOf(key))
                forgetPhotoFolders(db)
            }
            val drives = workspaces().filter { workspaceId == null || it.equals(workspaceId, ignoreCase = true) }
            val whose = (drives + listOfNotNull(workspaceId ?: named)).distinctBy { it.lowercase() }
            if (!pictures.letGo(whose)) throw SQLiteException("the small pictures are still there")
            for (drive in drives) clear(drive)
            for (drive in whose) {
                db.delete("documents", "key = ? COLLATE NOCASE", arrayOf(tagsKey(drive)))
                forgetPhotoIndex(drive)
            }
            // Those from before `ThumbnailStore` don't all say whose they are.
            db.execSQL("DROP TABLE IF EXISTS thumbnails")
        }
        store.refusedHere = false
        store.forgets.incrementAndGet()
    }

    /* The server refused this account's drive, and the disk still holds the copy of it: nothing opens by that one. */
    val refusedHere: Boolean get() = store.refusedHere

    fun putDocument(key: String, json: String, since: Int? = null) {
        write(since) { db -> db.insertWithOnConflict("documents", null, ContentValues().apply { put("key", key); put("json", json) }, SQLiteDatabase.CONFLICT_REPLACE) }
    }

    /* The same with `change` made to what is there, in one transaction: another vault writes here too. */
    fun changeDocument(key: String, change: (String?) -> String) = write { putDocument(key, change(document(key))) }

    /*
     * The index of `space`'s photos as this phone kept it (PhotoKeeper), sealed by the core under the account key; null where
     * there is none. Throws where that couldn't be read just now: an empty one begun then would be written over it. In a
     * transaction, or a write between two of its parts would be read half.
     */
    fun photoIndex(space: String): ByteArray? = write { db ->
        db.rawQuery("SELECT bytes FROM photo_index WHERE space = ? ORDER BY part", arrayOf(space.lowercase())).use {
            val sealed = java.io.ByteArrayOutputStream()
            while (it.moveToNext()) sealed.write(it.getBlob(0))
            if (it.count == 0) null else sealed.toByteArray()
        }
    }

    /*
     * In place of the one there was; whether it was kept. Not once the drive was refused `since` it was opened, nor unless the
     * document `on` says that Photos is switched on: whoever takes the index away moves one of them first, so nothing written
     * late brings it back.
     */
    fun keepPhotoIndex(space: String, sealed: ByteArray, on: String, since: Int): Boolean = write(since) { db ->
        if (document(on) != "true") return@write false
        forgetPhotoIndex(space)
        // In parts: a row larger than a cursor's window can't be read.
        for (at in sealed.indices step PART) db.insertOrThrow("photo_index", null, ContentValues().apply {
            put("space", space.lowercase()); put("part", at / PART); put("bytes", sealed.copyOfRange(at, minOf(at + PART, sealed.size)))
        })
        true
    }

    /* The folders photos are backed up to, which the index goes by, as the document `key` of `photoFoldersKey`: written and gone as the index is. */
    fun keepPhotoFolders(key: String, json: String, on: String, since: Int): Boolean = write(since) {
        if (document(on) != "true") return@write false
        putDocument(key, json)
        true
    }

    private fun forgetPhotoFolders(db: SQLiteDatabase) = db.delete("documents", "key GLOB ?", arrayOf(photoFoldersKey("*")))

    /* Whether the server has Photos switched on, kept as the document `key`. Off, every index goes with it. */
    fun putPhotos(on: Boolean, key: String) = write { db ->
        putDocument(key, on.toString())
        if (!on) {
            db.delete("photo_index", null, null)
            forgetPhotoFolders(db)
        }
    }

    internal fun forgetPhotoIndex(space: String) = write { it.delete("photo_index", "space = ?", arrayOf(space.lowercase())) }

    /* The last change sequence applied for this workspace; 0 when nothing has been. */
    fun cursor(workspaceId: String): Int = readableDatabase.rawQuery("SELECT cursor FROM cursors WHERE workspace_id = ?", arrayOf(workspaceId)).use {
        if (it.moveToFirst()) it.getInt(0) else 0
    }

    /* Applies a page and advances the cursor to `nextCursor`, atomically. */
    fun apply(workspaceId: String, changes: List<NodeChange>, nextCursor: Int, since: Int? = null) = write(since) { db ->
        for (change in changes) {
            when (change.kind) {
                "node" -> change.node?.let { node ->
                    db.insertWithOnConflict("nodes", null, ContentValues().apply {
                        put("id", node.id); put("workspace_id", node.workspaceId); put("json", node.rawJson)
                    }, SQLiteDatabase.CONFLICT_REPLACE)
                }
                "tombstone" -> change.nodeId?.let {
                    // A folder, or one never held here: what was inside keeps its rows until its own tombstones.
                    if (!holdsFile(it)) db.execSQL("INSERT OR IGNORE INTO purged (id, workspace_id) VALUES (?, ?)", arrayOf(it, workspaceId))
                    db.delete("nodes", "id = ?", arrayOf(it))
                }
            }
        }
        val current = cursor(workspaceId)
        db.insertWithOnConflict("cursors", null, ContentValues().apply { put("workspace_id", workspaceId); put("cursor", maxOf(current, nextCursor)) }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    /* Whether this account's own drive (what the mirror keeps) holds a node with this id. */
    fun holds(nodeId: String): Boolean =
        readableDatabase.rawQuery("SELECT 1 FROM nodes WHERE id = ? COLLATE NOCASE LIMIT 1", arrayOf(nodeId)).use { it.moveToFirst() }

    private fun holdsFile(nodeId: String): Boolean = readableDatabase.rawQuery("SELECT json FROM nodes WHERE id = ?", arrayOf(nodeId)).use {
        it.moveToFirst() && runCatching { JSONObject(it.getString(0)).getString("kind") != "folder" }.getOrDefault(false)
    }

    /*
     * The folders the feed deleted for good. The server purges what was inside minutes later and tombstones it then, so
     * rows below one of these are not a page this device missed. They are kept until then, never dropped with the
     * folder: one may have been moved out first, which a later page says, and what is inside it would not come again.
     */
    fun purged(workspaceId: String): Set<String> = readableDatabase.rawQuery("SELECT id FROM purged WHERE workspace_id = ?", arrayOf(workspaceId)).use { cursor ->
        val out = HashSet<String>()
        while (cursor.moveToNext()) out.add(cursor.getString(0))
        out
    }

    /* Forgets the purged folders no row here is in any more: `rows`, all of the workspace's, read under `feedLock`. */
    fun prunePurged(workspaceId: String, rows: List<NodeView>) {
        val empty = purged(workspaceId) - rows.mapNotNullTo(HashSet()) { it.parentId }
        if (empty.isEmpty()) return
        write { db -> for (id in empty) db.delete("purged", "id = ?", arrayOf(id)) }
    }

    /*
     * The same account's rows with no session asked about: what a row is read back from. A row may be held by several vaults, after
     * the one that read it was let go of, and must not keep that one in memory.
     */
    internal val unbound: Mirror by lazy { Mirror(store, accountGeneration) }

    override fun kept(workspaceId: String, ids: Collection<String>): Map<String, NodeView> = rowsWith(workspaceId, ids).associateBy { it.id }

    /*
     * Every row, each with only the digest of what is big in it (`Sealed`). `keep`: what stands for a row as it was read, so
     * that one held already is not held twice (`Vault.oneCopy`).
     */
    fun rows(workspaceId: String, keep: (NodeView) -> NodeView = { it }): List<NodeView> = each(workspaceId, "json") { cursor ->
        runCatching { NodeView.from(JSONObject(cursor.getString(2))) }.getOrNull()?.let { keep(it.copy(workspaceId = workspaceId).keptBy(unbound).light()) }
    }

    /*
     * What `read` makes of every row of the workspace (null: left out), its id at 1 and `columns` from 2, some hundred rows at a
     * time and each time on from the last one. One cursor over them all starts from the first row again for each part it brings
     * into memory: with 100,000 files most of a start went to that.
     * Nothing keeps other threads from writing between two parts, or a folder opened meanwhile would wait for the whole drive.
     * A row written then gets a place after all others and is met there, whether the place it had was read already or not: the
     * later one stands for the row. One written once the last row was read comes after this reading.
     */
    private fun <T : Any> each(workspaceId: String, columns: String, read: (Cursor) -> T?): List<T> {
        val out = LinkedHashMap<String, T>()
        var last = 0L
        do {
            var met = 0
            readableDatabase.rawQuery("SELECT rowid, id, $columns FROM nodes WHERE workspace_id = ? AND rowid > ? ORDER BY rowid LIMIT $ROWS", arrayOf(workspaceId, last.toString())).use { cursor ->
                while (cursor.moveToNext()) {
                    met++
                    last = cursor.getLong(0)
                    val id = cursor.getString(1)
                    read(cursor)?.let { out[id] = it } ?: out.remove(id)
                }
            }
            betweenParts?.invoke()
        } while (met == ROWS)
        return ArrayList(out.values)
    }

    /* Tests: run after each part `each` read. */
    internal var betweenParts: (() -> Unit)? = null

    /* These rows of the workspace, whole, as `rows` reads them; one not held here is left out. */
    fun rowsWith(workspaceId: String, ids: Collection<String>): List<NodeView> {
        val out = ArrayList<NodeView>()
        // Under SQLite's limit of bound arguments a statement.
        for (part in ids.distinct().chunked(ROWS)) {
            readableDatabase.rawQuery(named(part.size), arrayOf(workspaceId) + part).use { cursor ->
                while (cursor.moveToNext()) runCatching { NodeView.from(JSONObject(cursor.getString(0))) }.onSuccess { out.add(it.keptBy(unbound)) }
            }
        }
        return out
    }

    /* A row's place in the tree and what Recent picks by, without its envelopes (the device's copy, Catalogue.kt DeviceTree). */
    data class Shape(val id: String, val parentId: String?, val kind: String, val trashed: Boolean, val updatedMillis: Long?, val versioned: Boolean) {
        val isFolder get() = kind == "folder"

        companion object {
            fun of(node: NodeView) = Shape(node.id, node.parentId, node.kind, node.trashedAt != null, node.updatedMillis, node.currentVersion != null)
        }
    }

    /*
     * Every row's shape, SQLite reading the JSON so none of the rows' envelopes are copied out or parsed here (a tenth of the
     * time on a large drive). Null where this SQLite has no JSON functions: the caller reads `rows` instead.
     */
    fun shapes(workspaceId: String): List<Shape>? = try {
        each(
            workspaceId,
            "json_extract(json, '$.parentId'), json_extract(json, '$.kind'), json_extract(json, '$.trashedAt'), " +
                "json_extract(json, '$.updatedAt'), json_type(json, '$.currentVersion')",
        ) { cursor ->
            cursor.getString(3)?.let { kind ->
                Shape(cursor.getString(1), cursor.getString(2), kind, !cursor.isNull(4), cursor.getString(5)?.let(::millisOf), cursor.getString(6) == "object")
            }
        }
    } catch (error: android.database.sqlite.SQLiteException) {
        null
    }

    /*
     * Forgets everything about `workspaceId`, which moves to a new generation with a refill owed (kept across the clear, so
     * no Vault's cursor from before it counts again). With none named, the account leaves the phone (AccountStore's wipe):
     * every row goes, the workspaces' generations too, since every handle of that account is refused from now on.
     */
    fun clear(workspaceId: String? = null) {
        if (workspaceId == null) {
            write { db ->
                db.execSQL("DROP TABLE IF EXISTS thumbnails")
                for (table in listOf("nodes", "cursors", "documents", "purged", "resets", "photo_index", ItemsSaid.TABLE) + PhotoList.NAMES + FamilyMirror.TABLES) db.delete(table, null, null)
            }
            store.refusedHere = false
            store.unsaid.clear()
            store.sessionsOut.clear()
            StandingNoes.clear()
            store.writableDatabase.leaveNothing()
            return
        }
        write { db ->
            db.delete("nodes", "workspace_id = ?", arrayOf(workspaceId)); db.delete("cursors", "workspace_id = ?", arrayOf(workspaceId))
            db.delete("purged", "workspace_id = ?", arrayOf(workspaceId))
            // A refusal outlives the rows: only an answer since takes it back.
            db.delete(ItemsSaid.TABLE, "workspace_id = ? AND refused_run IS NULL", arrayOf(workspaceId.lowercase()))
            reset(db, workspaceId)
        }
    }

    /*
     * The small pictures were in this file until they got one of their own (ThumbnailStore): hundreds of MB, fetched again as
     * they are drawn. SQLite walks all of it to let go of it, so that is never done as the mirror opens but behind the first screen,
     * a few at a time: the mirror's one connection is held for no longer than those take. Cut short anywhere, the next start
     * goes on; a sign-out and a family's end take what is left (`clear`, `FamilyMirror.letGo`). The room they leave is the tree's to use.
     */
    fun dropOldPictures() {
        while (longForQuery(store.writableDatabase, "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'thumbnails'", null) > 0) {
            val gone = write { it.delete("thumbnails", "rowid IN (SELECT rowid FROM thumbnails LIMIT 200)", null) }
            if (gone == 0) write { it.execSQL("DROP TABLE IF EXISTS thumbnails") }
            Thread.sleep(10)
        }
    }

    /* The photo backup's own tables (PhotoList): refused after a wipe as every write here is. */
    internal fun <T> photoRows(body: (SQLiteDatabase) -> T): T = write(body = body)
    internal fun <T> photosRead(body: (SQLiteDatabase) -> T): T = body(readableDatabase)

    fun workspaces(): List<String> = readableDatabase.rawQuery("SELECT workspace_id FROM cursors", null).use { cursor ->
        val out = ArrayList<String>()
        while (cursor.moveToNext()) out.add(cursor.getString(0))
        out
    }
}
