package com.hushos.app.data.photos

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.core.PhotoSent
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/* A file in HushOS at the version this phone knows. */
data class Copy(val id: String, val versionId: String)

/*
 * What the phone keeps of one photo it sent, or found in HushOS. `edited`: `copy` is the edited picture beside the original.
 * `askedAt`: when the server last said something of it. `shared`: others could change it then.
 */
internal data class ListedPhoto(
    val sent: PhotoSent, val copy: Copy, val edited: Boolean, val askedAt: Long, val shared: Boolean, val lost: PhotoLoss? = null,
)

/* Why a photo on the list isn't backed up, as the last question found: shown until it is there again. */
enum class PhotoLoss { NOT_BACKED_UP, LOST_THERE }

/*
 * This phone's list of what it sent (docs/photos-design.md 3.5), a table of the mirror: it goes with the account, and a write
 * after a wipe is refused there. The library's ids and marks are in the clear, and no name: they
 * mean something only beside the phone's own library.
 *
 * A fingerprint is kept only under a key made on this phone and held by its Keystore: as it is, it would say that the phone
 * once had that very file, also after the photo was deleted. Not under the account's key, or the list would die with "Rotate
 * account key" and the whole library be read again. The core only asks whether two are equal, so it takes these as they are.
 */
internal class PhotoList(context: Context, private val mirror: Mirror) {
    private val key = SecretKeySpec(Shared.photoListKey(context) ?: throw NotAuthenticated(), "HmacSHA256")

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

    fun put(place: PhotoTarget, photo: PhotoRef, row: ListedPhoto) = mirror.photoRows { db ->
        db.insertWithOnConflict("photos_sent", null, ContentValues().apply {
            put("space", place.space.lowercase()); put("folder", place.folder.lowercase()); put("photo", photo.id); put("role", photo.role)
            put("mark", row.sent.mark); put("print", row.sent.fingerprint)
            put("blanked", row.sent.blanked); put("hidden", row.sent.hidden); put("ours", row.sent.ours); put("edited", row.edited)
            put("node_id", row.copy.id); put("version_id", row.copy.versionId)
            put("asked_at", row.askedAt); put("shared", row.shared); put("lost", row.lost?.name)
        }, SQLiteDatabase.CONFLICT_REPLACE)
        Unit
    }

    /* Forgotten, so the next look reads it as one that was never sent. */
    fun drop(place: PhotoTarget, photo: PhotoRef) = mirror.photoRows { db -> db.delete("photos_sent", ONE, one(place, photo)); Unit }

    /* The photos of this place the server said nothing of since `before`, longest ago first. */
    fun toAsk(place: PhotoTarget, before: Long, most: Int): List<Pair<PhotoRef, ListedPhoto>> = mirror.photosRead { db ->
        db.rawQuery("SELECT * FROM photos_sent WHERE space = ? AND folder = ? AND asked_at < ? ORDER BY asked_at LIMIT $most",
            arrayOf(place.space.lowercase(), place.folder.lowercase(), before.toString())).use { rows ->
            generateSequence { if (rows.moveToNext()) photo(rows) to listed(rows) else null }.toList()
        }
    }

    /* The photos of this place that aren't backed up any more, and why. */
    fun lost(place: PhotoTarget): Map<PhotoLoss, Int> = mirror.photosRead { db ->
        db.rawQuery("SELECT lost, COUNT(*) FROM photos_sent WHERE space = ? AND folder = ? AND lost IS NOT NULL GROUP BY lost",
            arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            generateSequence { if (rows.moveToNext()) loss(rows.getString(0)) to rows.getInt(1) else null }.toList()
        }.groupBy({ it.first }, { it.second }).mapValues { it.value.sum() }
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
        PhotoSent(row.text("mark"), row.text("print"), row.flag("blanked"), row.flag("hidden"), row.flag("ours")),
        Copy(row.text("node_id")!!, row.text("version_id")!!), row.flag("edited"), row.getLong(row.getColumnIndexOrThrow("asked_at")), row.flag("shared"),
        row.text("lost")?.let(::loss),
    )
    /* One a later version kept is a loss all the same. */
    private fun loss(name: String) = PhotoLoss.entries.firstOrNull { it.name == name } ?: PhotoLoss.NOT_BACKED_UP

    private fun Cursor.text(column: String): String? = getColumnIndexOrThrow(column).let { if (isNull(it)) null else getString(it) }
    private fun Cursor.flag(column: String) = getInt(getColumnIndexOrThrow(column)) != 0

    companion object {
        private const val ONE = "space = ? AND folder = ? AND photo = ? AND role = ?"

        /* A photo is one row for each folder it is backed up to. */
        val TABLES = listOf(
            """CREATE TABLE IF NOT EXISTS photos_sent (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL,
                mark TEXT, print TEXT, blanked INTEGER NOT NULL, hidden INTEGER NOT NULL, ours INTEGER NOT NULL,
                edited INTEGER NOT NULL, node_id TEXT NOT NULL, version_id TEXT NOT NULL, asked_at INTEGER NOT NULL, shared INTEGER NOT NULL,
                lost TEXT, PRIMARY KEY (space, folder, photo, role))""",
            "CREATE TABLE IF NOT EXISTS photos_read (version_id TEXT PRIMARY KEY, print TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS photos_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
        )
        val NAMES = listOf("photos_sent", "photos_read", "photos_state")

        fun key(stored: String?): ByteArray? = stored?.let { runCatching { base64urlDecode(it) }.getOrNull() }?.takeIf { it.size == 32 }
    }
}
