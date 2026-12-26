package com.hushos.app.data.photos

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.BackupSent
import com.hushos.core.BackupPlace
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoOwed
import com.hushos.core.PhotoSent
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.json.JSONException
import org.json.JSONObject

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
        // and every photo would look like an edit. Without them it is read again, and HushOS is asked for a match. What is owed
        // goes too: nobody could ever tell that those bytes are back, and it would be said to be lost for good.
        val made = keyed("this list's key")
        mirror.photoRows { db ->
            if (said(db, "key") != made) {
                db.execSQL("UPDATE photos_sent SET print = NULL, owed = NULL")
                db.delete("photos_read", null, null)
                // Nor could it tell that a photo waits, which would go a second time beside it. The server lets go of these by itself.
                db.delete("photos_waiting", null, null)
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

    fun of(place: PhotoTarget, photo: PhotoRef): ListedPhoto? = mirror.photosRead { db -> row(db, place, photo) }
    private fun row(db: SQLiteDatabase, place: PhotoTarget, photo: PhotoRef): ListedPhoto? =
        db.rawQuery("SELECT * FROM photos_sent WHERE $ONE", one(place, photo)).use { if (it.moveToFirst()) listed(it) else null }

    /*
     * The row as `to` makes it from what it is now, in one step: the month's question writes here while a photo is on its way.
     * Null leaves it alone. `era`: the library's when the row's mark was read. If it began again since, the mark means nothing
     * and isn't kept.
     */
    fun change(place: PhotoTarget, photo: PhotoRef, era: String, to: (ListedPhoto?) -> ListedPhoto?) = mirror.photoRows { db ->
        to(row(db, place, photo))?.let { write(db, place, photo, it, era) }
        Unit
    }

    private fun write(db: SQLiteDatabase, place: PhotoTarget, photo: PhotoRef, row: ListedPhoto, era: String) {
        db.insertWithOnConflict("photos_sent", null, ContentValues().apply {
            put("space", place.space.lowercase()); put("folder", place.folder.lowercase()); put("photo", photo.id); put("role", photo.role)
            put("mark", row.sent.mark.takeIf { said(db, "era") == era }); put("print", row.sent.fingerprint)
            put("blanked", row.sent.blanked); put("hidden", row.sent.hidden)
            put("node_id", row.copy.id); put("version_id", row.copy.versionId)
            put("asked_at", row.askedAt); put("shared", row.shared); put("lost", row.sent.lost?.name)
            put("owed", owed(row.sent.owed))
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    /* What the month's question said of `copy`, unless another one stands for the photo by now. */
    fun checked(place: PhotoTarget, photo: PhotoRef, copy: Copy, lost: PhotoLoss?, askedAt: Long, shared: Boolean) = mirror.photoRows { db ->
        db.update("photos_sent", ContentValues().apply { put("lost", lost?.name); put("asked_at", askedAt); put("shared", shared) },
            "$ONE AND node_id = ? AND version_id = ?", arrayOf(*one(place, photo), copy.id, copy.versionId))
        Unit
    }

    /* Asked about, and not decided: it stays due, and the others go first. */
    fun undecided(place: PhotoTarget, photo: PhotoRef, at: Long) = mirror.photoRows { db ->
        db.update("photos_sent", ContentValues().apply { put("tried_at", at) }, ONE, one(place, photo))
        Unit
    }

    /*
     * The photos of this place the server said nothing of since `before`, those nobody asked about for longest first; none that
     * was asked about since `tried` without its being decided.
     */
    fun toAsk(place: PhotoTarget, before: Long, tried: Long, most: Int): List<Pair<PhotoRef, ListedPhoto>> = mirror.photosRead { db ->
        db.rawQuery("SELECT * FROM photos_sent WHERE space = ? AND folder = ? AND asked_at < ? AND tried_at < ? ORDER BY MAX(asked_at, tried_at) LIMIT $most",
            arrayOf(place.space.lowercase(), place.folder.lowercase(), before.toString(), tried.toString())).use { rows ->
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

    /* The fingerprints of what is lost of this place's photos that were edited since. */
    fun owed(place: PhotoTarget): Set<String> = mirror.photosRead { db -> owing(db, place).flatMapTo(HashSet()) { (_, row) -> row.sent.owed.map { it.fingerprint } } }

    /* These are in HushOS again. */
    fun back(place: PhotoTarget, prints: Set<String>) = mirror.photoRows { db ->
        for ((photo, row) in owing(db, place)) {
            val owed = row.sent.owed.filter { it.fingerprint !in prints }
            db.update("photos_sent", ContentValues().apply { put("owed", owed(owed)) }, ONE, one(place, photo))
        }
    }
    private fun owing(db: SQLiteDatabase, place: PhotoTarget): List<Pair<PhotoRef, ListedPhoto>> =
        db.rawQuery("SELECT * FROM photos_sent WHERE space = ? AND folder = ? AND owed IS NOT NULL", arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            generateSequence { if (rows.moveToNext()) photo(rows) to listed(rows) else null }.toList()
        }
    private fun owed(owed: List<PhotoOwed>): String? = owed.joinToString(" ") { "${it.loss.name}:${it.fingerprint}" }.ifEmpty { null }

    /*
     * The family this folder was once checked to be of. Kept, since a person who left it, or whose folder there is closed, gets
     * no list it is on any more, and only the family can say that.
     */
    fun family(space: String): String? = mirror.photosRead { said(it, "family ${space.lowercase()}") }
    fun keepFamily(space: String, group: String) { if (family(space) != group) mirror.photoRows { say(it, "family ${space.lowercase()}", group) } }

    /*
     * What this version of a file holds, where its record doesn't say: this phone sent those bytes, or read them from HushOS, once
     * and not at every look. A file that was changed since has another version, of which this says nothing.
     */
    fun read(versionId: String): String? = mirror.photosRead { db ->
        db.rawQuery("SELECT print FROM photos_read WHERE version_id = ?", arrayOf(versionId)).use { if (it.moveToFirst()) it.getString(0) else null }
    }
    fun keepRead(versionId: String, print: String) = mirror.photoRows { db ->
        db.delete("photos_tried", "version_id = ?", arrayOf(versionId))
        db.insertWithOnConflict("photos_read", null, ContentValues().apply { put("version_id", versionId); put("print", print) }, SQLiteDatabase.CONFLICT_REPLACE)
        Unit
    }

    /* How many readings of this version from HushOS were begun and never came to their end. */
    fun broken(versionId: String): Int = mirror.photosRead { db ->
        db.rawQuery("SELECT tries FROM photos_tried WHERE version_id = ?", arrayOf(versionId)).use { if (it.moveToFirst()) it.getInt(0) else 0 }
    }
    fun breaks(versionId: String) = mirror.photoRows { db ->
        db.execSQL("INSERT OR REPLACE INTO photos_tried SELECT ?1, 1 + COALESCE((SELECT tries FROM photos_tried WHERE version_id = ?1), 0)", arrayOf(versionId))
    }

    /*
     * The photos whose bytes are all in HushOS and that aren't finished there: no byte of them is sent again, on whatever day it
     * is. While one is here no start of the app lets go of its upload (Reservations.settleAll).
     */
    fun waiting(): List<BackupSent> = mirror.photosRead { db ->
        db.rawQuery("SELECT upload_id, record FROM photos_waiting ORDER BY rowid", null).use { rows -> generateSequence { if (rows.moveToNext()) rows.getString(0) to rows.getString(1) else null }.toList() }
    }.mapNotNull { (upload, record) ->
        // One that can't be read can't be finished either, and must not stop the others: the server lets go of it by itself.
        try { BackupSent.from(JSONObject(record)) } catch (_: JSONException) { null.also { waited(upload) } }
    }
    /* One that was given up meanwhile stays given up, and so is one begun before its folder was last taken out, though nobody knew of it here then. */
    fun wait(photo: BackupSent) = mirror.photoRows { db ->
        val left = photo.left || photo.choice < choice(db, photo.space, photo.folder) || db.rawQuery("SELECT record FROM photos_waiting WHERE upload_id = ?", arrayOf(photo.uploadId)).use { it.moveToFirst() && left(it.getString(0)) }
        db.insertWithOnConflict("photos_waiting", null, ContentValues().apply { put("upload_id", photo.uploadId); put("record", photo.copy(left = left).record().toString()) }, SQLiteDatabase.CONFLICT_REPLACE)
        Unit
    }
    /* What is on its way from a picked folder that isn't one of `sources` (`PhotoLibrary.source`): the person took it off the list, and nothing goes on with it. */
    fun onlyFrom(sources: Set<String>) = waiting().filter { !it.left && it.large?.era == PickedFolder.ERA && it.large.source !in sources }.forEach { wait(it.copy(left = true)) }
    /*
     * Which choice of this folder it is: how often it was taken out of those the phone backs up to. Work of an earlier one never
     * becomes a file, also once the folder is chosen again.
     */
    fun choice(place: BackupPlace): Int = mirror.photosRead { choice(it, place.space, place.folder) }
    fun waited(uploadId: String) = mirror.photoRows { db -> db.delete("photos_waiting", "upload_id = ?", arrayOf(uploadId)); Unit }

    /*
     * The month's reading of every photo of a library whose marks prove little (`source`), for one place: when the last one ended,
     * and how far one that has begun is.
     */
    fun reading(place: PhotoTarget, source: String): Pair<Long, String?>? = mirror.photosRead { said(it, reads(place, source)) }?.split(" ", limit = 2)?.let { it[0].toLong() to it.getOrNull(1) }
    fun keepReading(place: PhotoTarget, source: String, ended: Long, upTo: String?) = mirror.photoRows { say(it, reads(place, source), listOfNotNull("$ended", upTo).joinToString(" ")) }
    private fun reads(place: PhotoTarget, source: String) = "reading ${place.space.lowercase()} ${place.folder.lowercase()} $source"

    private fun one(place: PhotoTarget, photo: PhotoRef) = arrayOf(place.space.lowercase(), place.folder.lowercase(), photo.id, photo.role)
    private fun photo(row: Cursor) = PhotoRef(row.text("photo")!!, row.text("role")!!)
    private fun listed(row: Cursor) = ListedPhoto(
        PhotoSent(row.text("mark"), row.text("print"), row.flag("blanked"), row.flag("hidden"), row.text("lost")?.let(::loss),
            row.text("owed").orEmpty().split(" ").filter { ":" in it }.map { PhotoOwed(it.substringAfter(":"), loss(it.substringBefore(":"))) }),
        Copy(row.text("node_id")!!, row.text("version_id")!!), row.getLong(row.getColumnIndexOrThrow("asked_at")), row.flag("shared"),
    )
    /* One a later version kept is a loss all the same. */
    private fun loss(name: String) = PhotoLoss.entries.firstOrNull { it.name == name } ?: PhotoLoss.NOT_BACKED_UP

    private fun Cursor.text(column: String): String? = getColumnIndexOrThrow(column).let { if (isNull(it)) null else getString(it) }
    private fun Cursor.flag(column: String) = getInt(getColumnIndexOrThrow(column)) != 0

    companion object {
        private const val ONE = "space = ? AND folder = ? AND photo = ? AND role = ?"

        private fun said(db: SQLiteDatabase, name: String): String? =
            db.rawQuery("SELECT value FROM photos_state WHERE name = ?", arrayOf(name)).use { if (it.moveToFirst()) it.getString(0) else null }
        private fun say(db: SQLiteDatabase, name: String, value: String) {
            db.insertWithOnConflict("photos_state", null, ContentValues().apply { put("name", name); put("value", value) }, SQLiteDatabase.CONFLICT_REPLACE)
        }

        private fun leaving(space: String, folder: String) = "left ${space.lowercase()} ${folder.lowercase()}"
        private fun choice(db: SQLiteDatabase, space: String, folder: String) = said(db, leaving(space, folder))?.toIntOrNull() ?: 0

        private fun left(record: String) = runCatching { JSONObject(record).optBoolean("left") }.getOrDefault(false)

        /* Nothing that waits for this folder is finished any more. */
        fun leave(db: SQLiteDatabase, place: BackupPlace) {
            say(db, leaving(place.space, place.folder), "${choice(db, place.space, place.folder) + 1}")
            val some = db.rawQuery("SELECT upload_id, record FROM photos_waiting", null).use { rows -> generateSequence { if (rows.moveToNext()) rows.getString(0) to rows.getString(1) else null }.toList() }
            for ((upload, text) in some) {
                val record = runCatching { JSONObject(text) }.getOrNull() ?: continue
                if (!record.optString("space").equals(place.space, ignoreCase = true) || !record.optString("folder").equals(place.folder, ignoreCase = true)) continue
                db.update("photos_waiting", ContentValues().apply { put("record", record.put("left", true).toString()) }, "upload_id = ?", arrayOf(upload))
            }
        }

        /* Whether anything is on its way, or is still to be let go of. */
        fun anyWaiting(context: Context): Boolean = Mirror.shared(context).photosRead { db -> db.rawQuery("SELECT 1 FROM photos_waiting LIMIT 1", null).use { it.moveToFirst() } }

        /* The uploads of `waiting` that are still to be finished, whoever asks; throws where the phone can't say. */
        fun waitingUploads(context: Context): Set<String> = Mirror.shared(context).photosRead { db ->
            db.rawQuery("SELECT upload_id, record FROM photos_waiting", null).use { rows -> generateSequence { if (rows.moveToNext()) rows.getString(0) to rows.getString(1) else null }.toList() }
                .filterNot { (_, record) -> left(record) }.mapTo(HashSet()) { it.first }
        }

        /*
         * A photo is one row for each folder it is backed up to. `owed`: what `PhotoSent.owed` says, "<loss>:<print>" with spaces
         * between. `tried_at`: when the month's question last got a word on it that didn't decide.
         */
        val TABLES = listOf(
            """CREATE TABLE IF NOT EXISTS photos_sent (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL,
                mark TEXT, print TEXT, blanked INTEGER NOT NULL, hidden INTEGER NOT NULL,
                node_id TEXT NOT NULL, version_id TEXT NOT NULL, asked_at INTEGER NOT NULL, tried_at INTEGER NOT NULL DEFAULT 0, shared INTEGER NOT NULL,
                lost TEXT, owed TEXT, PRIMARY KEY (space, folder, photo, role))""",
            "CREATE TABLE IF NOT EXISTS photos_read (version_id TEXT PRIMARY KEY, print TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS photos_tried (version_id TEXT PRIMARY KEY, tries INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS photos_waiting (upload_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS photos_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
        )
        val NAMES = listOf("photos_sent", "photos_read", "photos_tried", "photos_waiting", "photos_state")

        fun key(stored: String?): ByteArray? = stored?.let { runCatching { base64urlDecode(it) }.getOrNull() }?.takeIf { it.size == 32 }
    }
}
