package com.hushos.app.data.drive

import android.content.Context
import android.database.DatabaseUtils.longForQuery
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import android.database.sqlite.SQLiteOpenHelper
import com.hushos.app.data.transfers.Reservations

/*
 * What was deleted doesn't linger in the file's free pages, nor in the log beside it, where SQLite leaves what it wrote last. Throws where
 * a read under way holds it back: then it is still there.
 */
internal fun SQLiteDatabase.leaveNothing() {
    execSQL("VACUUM")
    if (longForQuery(this, "PRAGMA wal_checkpoint(TRUNCATE)", null) != 0L) throw SQLiteException("Something is still reading $path")
}

/*
 * The small pictures of files, still sealed as the server holds them, so a list draws them without a round trip and nothing
 * readable sits on disk (the iPhone's ThumbnailStore, the same rules). In a database of their own beside the mirror: they
 * are many times its size, and are only a copy of what the server has. So there is a limit, past which those not seen for
 * longest go. A damaged file is begun again, by Android itself; one that only can't be read just now is left as it is.
 *
 * Each says whose workspace it is, so a family's go with it. A session's handle is made with the account generation it began
 * in, as the mirror's (`Mirror.write`): a write either commits before a wipe's clear or is refused with NotAuthenticated.
 */
class ThumbnailStore private constructor(private val store: Store, private val accountGeneration: Long?, private val over: () -> Boolean = { false }) {
    private class Store(private val context: Context, val limit: Long) : SQLiteOpenHelper(context, NAME, null, 1) {
        override fun onConfigure(db: SQLiteDatabase) { db.enableWriteAheadLogging() }

        override fun onCreate(db: SQLiteDatabase) {
            // The pictures apart from what is said of them, so noting that one was seen doesn't write its bytes again.
            db.execSQL("CREATE TABLE kept (id INTEGER PRIMARY KEY, version_id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL, size INTEGER NOT NULL, seen INTEGER NOT NULL)")
            db.execSQL("CREATE INDEX kept_seen ON kept (seen, size)")
            db.execSQL("CREATE TABLE sealed (id INTEGER PRIMARY KEY, bytes BLOB NOT NULL)")
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}

        /* Whether none of it is left. */
        fun throwAway(): Boolean {
            close()
            context.deleteDatabase(NAME)
            return listOf("", "-wal", "-shm", "-journal").none { context.getDatabasePath(NAME + it).exists() }
        }
    }

    companion object {
        const val NAME = "thumbnails.db"

        /* What the file may come to, in bytes: some 30,000 pictures. */
        private const val LIMIT = 500_000_000L

        @Volatile private var instance: Store? = null

        /* One helper per process, as the mirror's. */
        private fun store(context: Context): Store = instance ?: synchronized(this) { instance ?: Store(context.applicationContext, LIMIT).also { instance = it } }

        /* Unfenced: the wipe that clears it, and reads that belong to no session. */
        fun shared(context: Context) = ThumbnailStore(store(context), null)

        /* A session's handle: its writes land only while no wipe has happened since `generation` (Reservations.generation), and until it is `over`. */
        fun forAccount(context: Context, generation: Long, over: () -> Boolean = { false }) = ThumbnailStore(store(context), generation, over)

        /*
         * Tests: the store let go of, to be opened again, with a limit of the test's own. Not closed: what an earlier test left
         * running (a sign-out's end) would throw in the middle of the next one.
         */
        internal fun reopen(context: Context, limit: Long = LIMIT) = synchronized(this) {
            instance = Store(context.applicationContext, limit)
        }
    }

    private fun <T> write(body: (SQLiteDatabase) -> T): T {
        // Before the file is opened too: a disk that doesn't let it is no reason to go on after a sign-out.
        checkAccount()
        val db = store.writableDatabase
        db.beginTransactionNonExclusive()
        try {
            checkAccount()
            return body(db).also { db.setTransactionSuccessful() }
        } finally {
            db.endTransaction()
        }
    }

    private fun checkAccount() {
        if (accountGeneration != null && accountGeneration != Reservations.generation) throw NotAuthenticated()
        if (over()) throw com.hushos.app.data.vault.SessionEnded()
    }

    private fun drop(db: SQLiteDatabase, ids: String, vararg args: Any) {
        db.execSQL("DELETE FROM sealed WHERE id IN ($ids)", args)
        db.execSQL("DELETE FROM kept WHERE id IN ($ids)", args)
    }

    /* A count of what was seen, not the time: a clock set back would let go of what is on screen. */
    private fun turn(db: SQLiteDatabase): Long = longForQuery(db, "SELECT coalesce(max(seen), 0) FROM kept", null)

    /* The picture of a version, noted as seen; null when there is none, or the disk didn't answer. */
    fun sealed(versionId: String): ByteArray? = try {
        val db = store.readableDatabase
        var seen = 0L
        val bytes = db.rawQuery("SELECT kept.seen, sealed.bytes FROM kept JOIN sealed ON sealed.id = kept.id WHERE version_id = ?", arrayOf(versionId)).use {
            if (it.moveToFirst()) { seen = it.getLong(0); it.getBlob(1) } else null
        }
        // Noted again only once a hundred others were: a list that is read over and over writes nothing.
        if (bytes != null && seen < turn(db) - 100) {
            runCatching { write { it.execSQL("UPDATE kept SET seen = ? WHERE version_id = ?", arrayOf<Any>(turn(it) + 1, versionId)) } }
        }
        bytes
    } catch (error: SQLiteException) {
        null
    } catch (closed: IllegalStateException) {
        // Thrown away in the middle of it (`throwAway`).
        null
    }

    /*
     * Not kept when the disk refuses it: it is shown all the same. A family's only under the copies lock, its invalidation
     * count asked first (Vault.thumbnail): a removal drops them under it. `stands` throws once the drive was refused since it
     * was asked for, and is asked inside the write: a refusal is counted before it empties this (`Mirror.forgetDrive`).
     */
    fun keep(versionId: String, workspaceId: String, bytes: ByteArray, stands: () -> Unit = {}) {
        try {
            write { db ->
                stands()
                db.execSQL(
                    "INSERT INTO kept (version_id, workspace_id, size, seen) VALUES (?, ?, ?, ?) " +
                        "ON CONFLICT (version_id) DO UPDATE SET workspace_id = excluded.workspace_id, size = excluded.size, seen = excluded.seen",
                    arrayOf<Any>(versionId, workspaceId.lowercase(), bytes.size, turn(db) + 1),
                )
                db.execSQL("INSERT OR REPLACE INTO sealed (id, bytes) SELECT id, ? FROM kept WHERE version_id = ?", arrayOf<Any>(bytes, versionId))
                makeRoom(db)
            }
        } catch (error: SQLiteException) {
            android.util.Log.w("HushOS", "A small picture wasn't kept", error)
        } catch (closed: IllegalStateException) {
            // Thrown away in the middle of it (`throwAway`): shown all the same too.
        }
    }

    /* Past the limit, those not seen for longest go, a tenth of it at once. Counted in the file's pages, which the freed ones leave. */
    private fun makeRoom(db: SQLiteDatabase) {
        val used = (longForQuery(db, "PRAGMA page_count", null) - longForQuery(db, "PRAGMA freelist_count", null)) * db.pageSize
        if (used <= store.limit) return
        drop(db, "SELECT id FROM (SELECT id, sum(size) OVER (ORDER BY seen, id) - size AS before FROM kept) WHERE before < ?", used - store.limit / 10 * 9)
    }

    /* One whose bytes don't open: fetched again. */
    fun forget(versionId: String) { runCatching { write { drop(it, "SELECT id FROM kept WHERE version_id = ?", versionId) } } }

    /*
     * Every picture kept of these workspaces, whichever run of the app kept it (a family's folders let go of, a refused drive). Whether they
     * went, which whoever asks sees to until they did (Vault.rowsGone).
     */
    fun letGo(workspaceIds: Collection<String>): Boolean = runCatching {
        write { db -> for (id in workspaceIds) drop(db, "SELECT id FROM kept WHERE workspace_id = ?", id.lowercase()) }
    }.isSuccess

    /* The account leaves the phone. A file that can't be emptied goes whole: nothing else has it open. */
    fun clear() {
        try {
            write { db ->
                db.delete("sealed", null, null)
                db.delete("kept", null, null)
            }
            store.writableDatabase.leaveNothing()
        } catch (error: SQLiteException) {
            if (!store.throwAway()) throw error
        }
    }
}
