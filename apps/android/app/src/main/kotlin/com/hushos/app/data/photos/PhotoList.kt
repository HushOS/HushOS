package com.hushos.app.data.photos

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoOwed
import com.hushos.core.PhotoSent
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/* A file in HushOS at the version this phone knows. */
data class Copy(val id: String, val versionId: String)

/*
 * What the phone keeps of one photo it sent, or found in HushOS. `askedAt`: when the server last said something of it.
 * `shared`: others could change it then.
 */
internal data class ListedPhoto(val sent: PhotoSent, val copy: Copy, val askedAt: Long, val shared: Boolean)

/*
 * This phone's list of what it sent (docs/photos-design.md 3.5), a table of the mirror: it goes with the account, and a write
 * after a wipe is refused there. The library's ids and marks are in the clear, and no name: they
 * mean something only beside the phone's own library.
 *
 * A fingerprint is kept only under a key made on this phone and held by its Keystore: as it is, it would say that the phone
 * once had that very file, also after the photo was deleted. Not under the account's key, or the list would die with "Rotate
 * account key" and the whole library be read again. The core only asks whether two are equal, so it takes these as they are.
 */
internal class PhotoList(context: Context, private val mirror: Mirror, userId: String) {
    private val key = SecretKeySpec(Shared.photoListKey(context, userId) ?: throw NotAuthenticated(), "HmacSHA256")

    init {
        // A list that came without its key (a restore, a Keystore that lost it): nothing compares equal to its fingerprints,
        // and every photo would look like an edit. Without them it is read again, and HushOS is asked for a match.
        val made = keyed("this list's key")
        mirror.photoRows { db ->
            if (said(db, "key") != made) {
                db.execSQL("UPDATE photos_sent SET print = NULL")
                db.delete("photos_read", null, null)
                say(db, "key", made)
            }
        }
    }

    /* A fingerprint as this phone keeps and compares it. */
    fun keyed(fingerprint: String): String = Mac.getInstance("HmacSHA256").run { init(key); base64urlEncode(doFinal(fingerprint.toByteArray())) }

    /*
     * The library is this one, and its marks count from now on. If they began again, all the old ones go in one step: one that
     * came up a second time would pass an edit for the photo that was sent.
     */
    fun follow(era: String) = mirror.photoRows { db ->
        if (said(db, "era") != era) {
            db.execSQL("UPDATE photos_sent SET mark = NULL")
            say(db, "era", era)
        }
    }

    fun of(place: PhotoTarget, photo: PhotoRef): ListedPhoto? = mirror.photosRead { db ->
        db.rawQuery("SELECT * FROM photos_sent WHERE $ONE", one(place, photo)).use { if (it.moveToFirst()) listed(it) else null }
    }

    /* `era`: the library's when the row's mark was read. If it began again since, the mark means nothing and isn't kept. */
    fun put(place: PhotoTarget, photo: PhotoRef, row: ListedPhoto, era: String) = mirror.photoRows { db -> write(db, place, photo, row, era) }

    /*
     * The same for a photo that went over the version `over`. Other photos that stood at it have lost their backup with that:
     * they are sent again. In one step, or the phone could stop with nobody knowing.
     */
    fun land(place: PhotoTarget, photo: PhotoRef, row: ListedPhoto, era: String, over: Copy?) = mirror.photoRows { db ->
        if (over != null) db.execSQL("UPDATE photos_sent SET lost = ? WHERE space = ? AND node_id = ? AND version_id = ? AND NOT ($ONE)",
            arrayOf(PhotoLoss.MISSING.name, place.space.lowercase(), over.id, over.versionId, *one(place, photo)))
        write(db, place, photo, row, era)
    }

    private fun write(db: SQLiteDatabase, place: PhotoTarget, photo: PhotoRef, row: ListedPhoto, era: String) {
        db.insertWithOnConflict("photos_sent", null, ContentValues().apply {
            put("space", place.space.lowercase()); put("folder", place.folder.lowercase()); put("photo", photo.id); put("role", photo.role)
            put("mark", row.sent.mark.takeIf { said(db, "era") == era }); put("print", row.sent.fingerprint)
            put("blanked", row.sent.blanked); put("hidden", row.sent.hidden); put("ours", row.sent.ours); put("original", row.sent.original); put("edited", row.sent.edited)
            put("node_id", row.copy.id); put("version_id", row.copy.versionId)
            put("asked_at", row.askedAt); put("shared", row.shared); put("lost", row.sent.lost?.name)
            put("owed", row.sent.owed.joinToString(" ") { "${it.loss.name}:${it.fingerprint}" }.ifEmpty { null })
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    /* What the month's question said of `copy`, unless another one stands for the photo by now. */
    fun checked(place: PhotoTarget, photo: PhotoRef, copy: Copy, lost: PhotoLoss?, askedAt: Long, shared: Boolean) = mirror.photoRows { db ->
        db.update("photos_sent", ContentValues().apply { put("lost", lost?.name); put("asked_at", askedAt); put("shared", shared) },
            "$ONE AND node_id = ? AND version_id = ?", arrayOf(*one(place, photo), copy.id, copy.versionId))
        Unit
    }

    /* Whether another photo stands at this file, or this one for another folder: whatever goes over it takes their backup away. */
    fun needed(place: PhotoTarget, photo: PhotoRef, copy: Copy): Boolean = mirror.photosRead { db ->
        db.rawQuery("SELECT 1 FROM photos_sent WHERE space = ? AND node_id = ? AND NOT ($ONE) LIMIT 1",
            arrayOf(place.space.lowercase(), copy.id, *one(place, photo))).use { it.moveToFirst() }
    }

    /* Whether a photo on the list stands at this file with another version: this backup put it there. */
    fun overtaken(place: PhotoTarget, copy: Copy): Boolean = mirror.photosRead { db ->
        db.rawQuery("SELECT 1 FROM photos_sent WHERE space = ? AND node_id = ? AND version_id <> ? LIMIT 1",
            arrayOf(place.space.lowercase(), copy.id, copy.versionId)).use { it.moveToFirst() }
    }

    /* The photos of this place the server said nothing of since `before`, longest ago first. */
    fun toAsk(place: PhotoTarget, before: Long, most: Int): List<Pair<PhotoRef, ListedPhoto>> = mirror.photosRead { db ->
        db.rawQuery("SELECT * FROM photos_sent WHERE space = ? AND folder = ? AND asked_at < ? ORDER BY asked_at LIMIT $most",
            arrayOf(place.space.lowercase(), place.folder.lowercase(), before.toString())).use { rows ->
            generateSequence { if (rows.moveToNext()) photo(rows) to listed(rows) else null }.toList()
        }
    }

    /* The photos of this place that aren't backed up any more, and why: each once, one that goes up again among NOT_BACKED_UP. */
    fun lost(place: PhotoTarget): Map<PhotoLoss, Int> = mirror.photosRead { db ->
        db.rawQuery("SELECT * FROM photos_sent WHERE space = ? AND folder = ? AND (lost IS NOT NULL OR owed IS NOT NULL)",
            arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            generateSequence { if (rows.moveToNext()) listed(rows).sent.let { it.lost ?: it.owed.first().loss } else null }.toList()
        }.groupingBy { if (it == PhotoLoss.MISSING) PhotoLoss.NOT_BACKED_UP else it }.eachCount()
    }

    /* What reading a file from HushOS found its contents to be, where its record doesn't say: read once, not at every look. */
    fun read(versionId: String): String? = mirror.photosRead { db ->
        db.rawQuery("SELECT print FROM photos_read WHERE version_id = ?", arrayOf(versionId)).use { if (it.moveToFirst()) it.getString(0) else null }
    }
    fun keepRead(versionId: String, print: String) = mirror.photoRows { db ->
        db.insertWithOnConflict("photos_read", null, ContentValues().apply { put("version_id", versionId); put("print", print) }, SQLiteDatabase.CONFLICT_REPLACE)
        Unit
    }

    private fun said(db: SQLiteDatabase, name: String): String? =
        db.rawQuery("SELECT value FROM photos_state WHERE name = ?", arrayOf(name)).use { if (it.moveToFirst()) it.getString(0) else null }
    private fun say(db: SQLiteDatabase, name: String, value: String) {
        db.insertWithOnConflict("photos_state", null, ContentValues().apply { put("name", name); put("value", value) }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun one(place: PhotoTarget, photo: PhotoRef) = arrayOf(place.space.lowercase(), place.folder.lowercase(), photo.id, photo.role)
    private fun photo(row: Cursor) = PhotoRef(row.text("photo")!!, row.text("role")!!)
    private fun listed(row: Cursor) = ListedPhoto(
        PhotoSent(row.text("mark"), row.text("print"), row.flag("blanked"), row.flag("hidden"), row.flag("ours"), row.flag("original"), row.flag("edited"), row.text("lost")?.let(::loss),
            row.text("owed").orEmpty().split(" ").filter { ":" in it }.map { PhotoOwed(it.substringAfter(":"), loss(it.substringBefore(":"))) }),
        Copy(row.text("node_id")!!, row.text("version_id")!!), row.getLong(row.getColumnIndexOrThrow("asked_at")), row.flag("shared"),
    )
    /* One a later version kept is a loss all the same. */
    private fun loss(name: String) = PhotoLoss.entries.firstOrNull { it.name == name } ?: PhotoLoss.NOT_BACKED_UP

    private fun Cursor.text(column: String): String? = getColumnIndexOrThrow(column).let { if (isNull(it)) null else getString(it) }
    private fun Cursor.flag(column: String) = getInt(getColumnIndexOrThrow(column)) != 0

    companion object {
        private const val ONE = "space = ? AND folder = ? AND photo = ? AND role = ?"

        /* A photo is one row for each folder it is backed up to. `owed`: what `PhotoSent.owed` says, "<loss>:<print>" with spaces between. */
        val TABLES = listOf(
            """CREATE TABLE IF NOT EXISTS photos_sent (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL,
                mark TEXT, print TEXT, blanked INTEGER NOT NULL, hidden INTEGER NOT NULL, ours INTEGER NOT NULL,
                original INTEGER NOT NULL, edited INTEGER NOT NULL, node_id TEXT NOT NULL, version_id TEXT NOT NULL, asked_at INTEGER NOT NULL, shared INTEGER NOT NULL,
                lost TEXT, owed TEXT, PRIMARY KEY (space, folder, photo, role))""",
            "CREATE TABLE IF NOT EXISTS photos_read (version_id TEXT PRIMARY KEY, print TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS photos_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
        )
        val NAMES = listOf("photos_sent", "photos_read", "photos_state")

        fun key(stored: String?): ByteArray? = stored?.let { runCatching { base64urlDecode(it) }.getOrNull() }?.takeIf { it.size == 32 }
    }
}
