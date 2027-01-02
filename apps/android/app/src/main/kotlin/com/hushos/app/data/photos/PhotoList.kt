package com.hushos.app.data.photos

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.BackupSent
import com.hushos.app.data.vault.UnheardBegin
import com.hushos.core.BackupPlace
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoOwed
import com.hushos.core.PhotoSent
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import java.util.UUID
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

/* A photo as a look found it, and a screen counted it: `print` is of its bytes, as `PhotoList.keyed` has it. "Back up anyway" is a yes to those. */
data class AskedPhoto(val photo: PhotoRef, val print: String)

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
                db.delete("photos_asked", null, null)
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
        // It is there: what was asked about it is over, and so is a yes. Not where only something else is noted of one that is lost.
        if (row.sent.lost == null) db.delete("photos_asked", "$ONE AND print = ?", arrayOf(*one(place, photo), row.sent.fingerprint.orEmpty()))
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

    /*
     * The photos of this place that aren't backed up any more, and why: each once, one that goes up again among NOT_BACKED_UP. None
     * the person deleted: this is of every photo that ever was here, and one the phone has no more either is nobody's loss.
     */
    fun lost(place: PhotoTarget): Map<PhotoLoss, Int> = mirror.photosRead { db ->
        db.rawQuery("SELECT * FROM photos_sent WHERE space = ? AND folder = ? AND (lost IS NOT NULL OR owed IS NOT NULL)",
            arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            generateSequence { if (rows.moveToNext()) listed(rows).sent else null }.toList()
        }.mapNotNull { sent -> sent.lost.takeIf { it != PhotoLoss.DELETED } ?: sent.owed.firstOrNull()?.loss }.groupingBy { if (it == PhotoLoss.MISSING) PhotoLoss.NOT_BACKED_UP else it }.eachCount()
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

    /*
     * "Back up anyway": photos that may already be in HushOS, in a file that doesn't open here. `may`: those the last look found
     * so. What it gives back goes up all the same: the person said yes to those very bytes. `clear`: the others it looked at. A
     * yes among them stays for as long as the photo hasn't landed (`write`), for the next look may find it so again. `source`: of
     * the library they are in (`PhotoLibrary.source`).
     */
    fun mayBeThere(place: PhotoTarget, source: String, may: List<AskedPhoto>, clear: List<AskedPhoto>): Set<PhotoRef> {
        if (may.isEmpty() && !asksAny()) return emptySet()
        // In one step: the person may say yes in the middle of it.
        return mirror.photoRows { db ->
            for (one in clear) db.delete("photos_asked", "$ONE AND (anyway = 0 OR print != ?)", arrayOf(*one(place, one.photo), one.print))
            may.filter { one ->
                val yes = db.rawQuery("SELECT anyway FROM photos_asked WHERE $ONE AND print = ?", arrayOf(*one(place, one.photo), one.print)).use { if (it.moveToFirst()) it.flag("anyway") else null }
                if (yes == null) put(db, place, source, one)
                yes == true
            }.mapTo(HashSet()) { it.photo }
        }
    }
    private fun asksAny() = mirror.photosRead { db -> db.rawQuery("SELECT 1 FROM photos_asked LIMIT 1", null).use { it.moveToFirst() } }
    /* Those a screen counts, and may ask about: none with a yes. */
    fun asked(place: PhotoTarget, source: String? = null): List<AskedPhoto> = mirror.photosRead { db -> asked(db, place, source) }.filterValues { !it }.keys.toList()
    /* The person's yes, to these as they were counted. One that was edited since, or isn't asked about any more, isn't meant. */
    fun anyway(place: PhotoTarget, photos: List<AskedPhoto>) = mirror.photoRows { db ->
        for (one in photos) db.update("photos_asked", ContentValues().apply { put("anyway", true) }, "$ONE AND print = ?", arrayOf(*one(place, one.photo), one.print))
    }
    /* Nothing is asked about these any more: they are settled, or gone from the phone. */
    fun notAsked(place: PhotoTarget, photos: Collection<PhotoRef>) {
        if (photos.isNotEmpty() && asksAny()) mirror.photoRows { db -> photos.forEach { db.delete("photos_asked", ONE, one(place, it)) } }
    }
    /* Of which photos of a library anything is asked, or was answered. */
    fun askedOf(place: PhotoTarget, source: String): List<PhotoRef> = mirror.photosRead { db -> asked(db, place, source) }.keys.map { it.photo }
    /*
     * Of the photos of a library that it has (`has`) and doesn't list just now, those that wait for the person's answer, for the
     * sending after their yes, or to be compared. With one of them not all is backed up.
     */
    fun apart(place: PhotoTarget, source: String, has: (PhotoRef) -> Boolean): Map<PhotoRef, BackupStands> = mirror.photosRead { db ->
        older(db, place).filterValues { !it }.mapValues { BackupStands.COMPARES } + asked(db, place, source).entries.associate { (one, yes) -> one.photo to if (yes) BackupStands.WAITS else BackupStands.MAY_BE_THERE }
    }.filterKeys(has)
    /* Nor about any of a library that isn't in it now. */
    fun onlyAsked(place: PhotoTarget, source: String, here: Set<PhotoRef>) =
        notAsked(place, askedOf(place, source).filter { it !in here })
    private fun asked(db: SQLiteDatabase, place: PhotoTarget, source: String? = null): Map<AskedPhoto, Boolean> =
        db.rawQuery("SELECT * FROM photos_asked WHERE space = ? AND folder = ?${if (source == null) "" else " AND source = ?"}", listOfNotNull(place.space.lowercase(), place.folder.lowercase(), source).toTypedArray()).use { rows ->
            generateSequence { if (rows.moveToNext()) AskedPhoto(photo(rows), rows.text("print")!!) to rows.flag("anyway") else null }.toMap()
        }
    private fun put(db: SQLiteDatabase, place: PhotoTarget, source: String, one: AskedPhoto) {
        db.insertWithOnConflict("photos_asked", null, ContentValues().apply {
            put("space", place.space.lowercase()); put("folder", place.folder.lowercase()); put("photo", one.photo.id); put("role", one.photo.role)
            put("source", source); put("print", one.print); put("anyway", false)
        }, SQLiteDatabase.CONFLICT_REPLACE)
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
    /* The requests that begin photos whose uploads nobody here knows, or may not know (`UnheardBegin`), oldest first. One that can't be read is over: the server lets go of those by itself. */
    fun asks(): List<UnheardBegin> = mirror.photosRead { db ->
        db.rawQuery("SELECT name, value FROM photos_state WHERE name LIKE '$ASKED %' ORDER BY rowid", null).use { rows -> generateSequence { if (rows.moveToNext()) rows.getString(0) to rows.getString(1) else null }.toList() }
    }.mapNotNull { (name, record) ->
        try { UnheardBegin.from(JSONObject(record)) } catch (_: JSONException) { null.also { settled(name.substringAfter(' ')) } }
    }
    fun ask(asked: UnheardBegin) = mirror.photoRows { say(it, "$ASKED ${asked.id}", asked.record().toString()) }
    fun settled(id: String) = mirror.photoRows { put(it, "$ASKED $id", null) }
    /*
     * The photos that were on the phone as backup to a folder was turned on (docs/photos-design.md 3.2), where the person has to
     * say first whether those HushOS hasn't got are to go up: false. True: they said no, or wanted only what comes from then on.
     * By the photo and no date: one that came later may be old, and one that was edited later is still one of these.
     */
    fun older(place: PhotoTarget): Map<PhotoRef, Boolean> = mirror.photosRead { older(it, place) }
    /* Of these alone: a run asks for each few it takes up, of a list that may have 50,000. */
    fun older(place: PhotoTarget, some: Collection<PhotoRef>): Map<PhotoRef, Boolean> = mirror.photosRead { db ->
        some.mapNotNull { photo -> older(db, place, photo)?.let { photo to it } }.toMap()
    }
    private fun older(db: SQLiteDatabase, place: PhotoTarget, photo: PhotoRef): Boolean? = db.rawQuery("SELECT off FROM photos_older WHERE $ONE", one(place, photo)).use { if (it.moveToFirst()) it.flag("off") else null }
    private fun older(db: SQLiteDatabase, place: PhotoTarget) = db.rawQuery("SELECT * FROM photos_older WHERE space = ? AND folder = ?", arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
        generateSequence { if (rows.moveToNext()) photo(rows) to rows.flag("off") else null }.toMap()
    }
    /*
     * The person is about to choose this place, and these are the photos it is about. That it may be the next is written with them,
     * before the record is asked to take it: the server may, and the app end before it hears so. Then a later pass finds what it was
     * about (`follows`). One that was to be the next before that never came to be.
     */
    fun keepOlder(place: PhotoTarget, photos: Collection<PhotoRef>, off: Boolean) = mirror.photoRows { db ->
        notNext(db, but = named(place))
        say(db, NEXT, named(place))
        put(db, ALONG, null)
        db.delete("photos_older", "space = ? AND folder = ?", arrayOf(place.space.lowercase(), place.folder.lowercase()))
        for (one in photos) keepOlder(db, place, one, off)
        say(db, olderAt(named(place)), "1")
    }
    private fun keepOlder(db: SQLiteDatabase, place: PhotoTarget, one: PhotoRef, off: Boolean) {
        db.insertWithOnConflict("photos_older", null, ContentValues().apply {
            put("space", place.space.lowercase()); put("folder", place.folder.lowercase()); put("photo", one.id); put("role", one.role); put("off", off)
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }
    /*
     * The place a pass goes to now, by the record it just read. One nobody chose on this phone is the folder it went to before,
     * which another device moved to another drive: what was said of the older photos there goes with it, or they would all go up.
     *
     * `was`: what `goesTo` said before the record was read. False where it no longer is: a choice, or another pass, came between,
     * and what was read may be older than that. Nothing is sent by it then; the record is read anew.
     */
    fun follows(place: PhotoTarget, was: String?): Boolean = mirror.photoRows { db ->
        val now = named(place)
        val last = said(db, GOES_TO)
        val next = said(db, NEXT)
        if (last != was) return@photoRows false
        // A choice that is on its way there stays what it was.
        if (last == now) return@photoRows true
        /*
         * Another device moved it. What was left out, or is still asked about, comes along. So does what a choice is about that
         * nobody heard the end of, once: the record may have had it before it was moved. But its list stays its own as well,
         * until its answer is in or the person chooses again, for that may be any moment now.
         */
        if (next != now) {
            // Chosen here once, it has answers of its own, and what they don't name may have had a yes: asked, and not left out.
            val answered = said(db, olderAt(now)) != null
            val before = older(db, place)
            val along = HashMap<PhotoRef, Boolean>()
            for (from in listOfNotNull(last, next.takeIf { said(db, ALONG) == null })) for ((photo, off) in older(db, target(from))) along[photo] = off || along[photo] == true
            for ((photo, off) in along) keepOlder(db, place, photo, before[photo] == true || off && (photo in before || !answered))
            if (last != null && last != next) forgetOlder(db, last)
            if (next != null) say(db, ALONG, "1")
            say(db, olderAt(now), "1")
        } else put(db, NEXT, null)
        say(db, GOES_TO, now)
        true
    }
    fun goesTo(): String? = mirror.photosRead { said(it, GOES_TO) }
    /* The person's choice, once the record has it: from now on, and not from the first pass, for another device may move the folder before one can begin. */
    fun chose(place: PhotoTarget) = mirror.photoRows { db ->
        notNext(db, but = named(place))
        put(db, NEXT, null)
        say(db, GOES_TO, named(place))
        put(db, OWES, null)
    }
    private fun notNext(db: SQLiteDatabase, but: String?) { said(db, NEXT)?.takeIf { it != but && it != said(db, GOES_TO) }?.let { forgetOlder(db, it) } }
    private fun forgetOlder(db: SQLiteDatabase, place: String) {
        target(place).let { db.delete("photos_older", "space = ? AND folder = ?", arrayOf(it.space, it.folder)) }
        put(db, olderAt(place), null)
    }
    private fun named(place: PhotoTarget) = "${place.space.lowercase()} ${place.folder.lowercase()}"
    private fun target(named: String) = named.split(' ').let { (space, folder) -> PhotoTarget(space, folder, open = false) }
    private fun olderAt(place: String) = "older $place"
    /* Whether the backup record may still name this phone though backup is off here. */
    fun owes(): Boolean = mirror.photosRead { said(it, OWES) } != null
    fun owes(record: Boolean) = mirror.photoRows { put(it, OWES, if (record) "1" else null) }
    /*
     * Those of the phone that backup is about. Without videos, one that is in HushOS already is still looked after: it was
     * counted as backed up, and somebody may delete it there.
     */
    fun wanted(place: PhotoTarget, photos: List<PickedPhoto>, videos: Boolean): List<PickedPhoto> {
        val off = older(place).filterValues { it }.keys
        val known = if (videos) emptySet() else known(place)
        return photos.filter { it.photo !in off && (videos || it.photo in known || !it.isVideo) }
    }
    /* Those that are in HushOS, or were: nobody left them out. */
    fun known(place: PhotoTarget): Set<PhotoRef> = mirror.photosRead { db ->
        db.rawQuery("SELECT photo, role FROM photos_sent WHERE space = ? AND folder = ?", arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            generateSequence { if (rows.moveToNext()) photo(rows) else null }.toSet()
        }
    }
    /* Those that are there as far as the phone knows, with the library's mark each was sent or found at. */
    fun knownMarks(place: PhotoTarget): Map<PhotoRef, String?> = mirror.photosRead { db ->
        db.rawQuery("SELECT photo, role, mark FROM photos_sent WHERE space = ? AND folder = ? AND COALESCE(lost, '') != '${PhotoLoss.MISSING.name}'", arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            generateSequence { if (rows.moveToNext()) photo(rows) to (if (rows.isNull(2)) null else rows.getString(2)) else null }.toMap()
        }
    }
    /* They are in HushOS: like any other photo from now on. */
    fun notOlder(place: PhotoTarget, photos: Collection<PhotoRef>) = mirror.photoRows { db -> photos.forEach { db.delete("photos_older", ONE, one(place, it)) } }
    /* "Back up all", or "Only new ones". */
    fun answerOlder(place: PhotoTarget, all: Boolean) = mirror.photoRows { db ->
        val its = arrayOf(place.space.lowercase(), place.folder.lowercase())
        if (all) db.delete("photos_older", "space = ? AND folder = ? AND off = 0", its)
        else db.update("photos_older", ContentValues().apply { put("off", true) }, "space = ? AND folder = ?", its)
        Unit
    }

    /*
     * What is on its way, or waits to be finished, from a folder that isn't one of `pickings` (`PhotoLibrary.picking`): the person
     * took it off the list, and nothing goes on with it. Nor is anything asked about a library that isn't one of `sources`.
     */
    fun onlyFrom(pickings: Set<String>, sources: Set<String> = pickings) {
        waiting().filter { !it.left && it.source !in pickings }.forEach { wait(it.copy(left = true)) }
        mirror.photoRows { db -> db.delete("photos_asked", "source NOT IN (${sources.joinToString { "?" }})", sources.toTypedArray()) }
    }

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

    /* How far the look at the photos that are in HushOS is, where the last one was cut short (`BackupRun.lookOn`). */
    fun looked(place: PhotoTarget, source: String): String? = mirror.photosRead { said(it, looks(place, source)) }
    fun keepLooked(place: PhotoTarget, source: String, upTo: String?) { if (upTo != null || looked(place, source) != null) mirror.photoRows { db -> put(db, looks(place, source), upTo) } }
    private fun looks(place: PhotoTarget, source: String) = "looked ${place.space.lowercase()} ${place.folder.lowercase()} $source"
    /* Which folder a pass took up last (`PhotoBackup.pass`), for the new photos alone or for all, and whether the last pass was cut short among the new ones. */
    fun begun(onlyNew: Boolean): String? = mirror.photosRead { said(it, turns(onlyNew)) }
    fun amongNew(): Boolean = mirror.photosRead { said(it, "among new") != null }
    fun begins(turn: String, onlyNew: Boolean) = mirror.photoRows { say(it, turns(onlyNew), turn); put(it, "among new", if (onlyNew) "1" else null) }
    fun newRoundOver() = mirror.photoRows { put(it, "among new", null) }
    private fun turns(onlyNew: Boolean) = if (onlyNew) "begun new" else "begun"

    /* What the runs of a library to one folder found (`BackupWatch`); null: nothing is said of them any more. */
    fun seen(place: PhotoTarget, source: String): BackupSeen? = mirror.photosRead { said(it, "${sees(place)}$source") }?.let(BackupSeen::from)
    /* `anew`: what that said before the photos were listed. If it says another by now, there are more than were looked at. */
    fun keepSeen(place: PhotoTarget, source: String, seen: BackupSeen?, anew: String?) = mirror.photoRows { db ->
        put(db, "${sees(place)}$source", (if (said(db, ANEW) == anew) seen else seen?.unfinished())?.record())
    }
    /* Another word each time more is to be backed up than before. Read before the choice that the photos are listed by. */
    fun anew(): String? = mirror.photosRead { said(it, ANEW) }
    /* Nothing is called backed up until a run has looked at it all, whatever one says that began before. */
    fun looksAnew() = mirror.photoRows { db ->
        say(db, ANEW, UUID.randomUUID().toString())
        val all = db.rawQuery("SELECT name, value FROM photos_state WHERE name LIKE 'seen %'", null).use { rows -> generateSequence { if (rows.moveToNext()) rows.getString(0) to rows.getString(1) else null }.toList() }
        for ((name, seen) in all) put(db, name, BackupSeen.from(seen)?.unfinished()?.record())
    }
    /* The question the phone last showed a notice of (`BackupNotices.asks`). */
    fun noticed(): String? = mirror.photosRead { said(it, NOTICED) }
    fun notice(question: String?) { if (noticed() != question) mirror.photoRows { put(it, NOTICED, question) } }
    /* Null before the first run. `sources`: the picked folders it is about; one no run has got to counts, or the others would be called all there is. */
    fun found(place: PhotoTarget, sources: Collection<String>): BackupFound? = sources.map { seen(place, it) }.takeIf { all -> all.any { it != null } }
        ?.map { it ?: BackupSeen.UNSEEN }?.let(BackupSeen::together)?.let { BackupFound(it, sources.flatMap { one -> asked(place, one) }.distinct(), lost(place), large(place, sources)) }
    /* When the last photo landed there, sent by this phone. */
    fun lastLanded(place: PhotoTarget): Long? = mirror.photosRead { said(it, lands(place)) }?.toLong()
    fun landed(place: PhotoTarget, at: Long) = mirror.photoRows { say(it, lands(place), "$at") }
    private fun lands(place: PhotoTarget) = "landed ${place.space.lowercase()} ${place.folder.lowercase()}"
    private fun sees(place: PhotoTarget) = "seen ${place.space.lowercase()} ${place.folder.lowercase()} "
    /* The large videos of these libraries on their way there, by the parts the server has. */
    private fun large(place: PhotoTarget, sources: Collection<String>): BackupLarge? =
        waiting().filter { !it.left && it.large != null && it.large.source in sources && it.space.equals(place.space, ignoreCase = true) && it.folder.equals(place.folder, ignoreCase = true) }.takeIf { it.isNotEmpty() }
            ?.let { all -> BackupLarge(all.size, all.sumOf { minOf(it.etags.size * PART_BYTES, it.large!!.size) }, all.sumOf { it.large!!.size }) }
    /* Those that no longer are there as they were sent. One edited since is not among them: HushOS lacks an earlier picture of it. */
    fun lostOnes(place: PhotoTarget): Map<PhotoRef, PhotoLoss> = mirror.photosRead { db ->
        db.rawQuery("SELECT * FROM photos_sent WHERE space = ? AND folder = ? AND lost IS NOT NULL", arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            generateSequence { if (rows.moveToNext()) photo(rows) to listed(rows).sent.lost!! else null }.toMap()
        }
    }
    /* At which mark those were read last, where they have one still. */
    fun lostMarks(place: PhotoTarget): Map<PhotoRef, String> = mirror.photosRead { db ->
        db.rawQuery("SELECT photo, role, mark FROM photos_sent WHERE space = ? AND folder = ? AND lost IS NOT NULL AND mark IS NOT NULL", arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            generateSequence { if (rows.moveToNext()) photo(rows) to rows.text("mark")!! else null }.toMap()
        }
    }
    /* Where the photos of this place stand by what the phone knows, before anybody looks: none that is new, or goes up again. */
    fun stood(place: PhotoTarget): Map<PhotoRef, BackupStands> = mirror.photosRead { db ->
        val all = HashMap<PhotoRef, BackupStands>()
        db.rawQuery("SELECT photo, role, hidden FROM photos_sent WHERE space = ? AND folder = ? AND COALESCE(lost, '') != '${PhotoLoss.MISSING.name}'", arrayOf(place.space.lowercase(), place.folder.lowercase())).use { rows ->
            while (rows.moveToNext()) all[photo(rows)] = if (rows.flag("hidden")) BackupStands.HIDDEN else BackupStands.IN_HUSHOS
        }
        // An edit too: its row is of the picture before.
        for ((one, yes) in asked(db, place)) all[one.photo] = if (yes) BackupStands.WAITS else BackupStands.MAY_BE_THERE
        // Whether HushOS has it is only known once a run looked.
        for ((one, _) in older(db, place)) all.putIfAbsent(one, BackupStands.COMPARES)
        all
    }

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

        private fun put(db: SQLiteDatabase, name: String, value: String?) { if (value == null) db.delete("photos_state", "name = ?", arrayOf(name)) else say(db, name, value) }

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

        /* Whether anything is on its way or still to be let go of, or the backup record has to hear that this phone is out. */
        fun anyWaiting(context: Context): Boolean = Mirror.shared(context).photosRead { db -> db.rawQuery("SELECT 1 FROM photos_waiting UNION ALL SELECT 1 FROM photos_state WHERE name = '$OWES' OR name LIKE '$ASKED %' LIMIT 1", null).use { it.moveToFirst() } }
        private const val OWES = "owes the record"
        private const val ASKED = "asked"
        /* The place the last pass went to, or the last choice; and the one the person chose, until the record is known to say so. */
        private const val GOES_TO = "goes to"
        private const val NEXT = "goes to next"
        /* What that is about went along already with where the record was moved to. */
        private const val ALONG = "goes to next along"
        private const val ANEW = "looks anew"
        private const val NOTICED = "noticed"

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
            // A screen asks for these after every step of a run.
            "CREATE INDEX IF NOT EXISTS photos_lost ON photos_sent (space, folder) WHERE lost IS NOT NULL",
            "CREATE TABLE IF NOT EXISTS photos_read (version_id TEXT PRIMARY KEY, print TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS photos_tried (version_id TEXT PRIMARY KEY, tries INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS photos_waiting (upload_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
            """CREATE TABLE IF NOT EXISTS photos_asked (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL,
                source TEXT NOT NULL, print TEXT NOT NULL, anyway INTEGER NOT NULL, PRIMARY KEY (space, folder, photo, role))""",
            """CREATE TABLE IF NOT EXISTS photos_older (space TEXT NOT NULL, folder TEXT NOT NULL, photo TEXT NOT NULL, role TEXT NOT NULL,
                off INTEGER NOT NULL, PRIMARY KEY (space, folder, photo, role))""",
            "CREATE TABLE IF NOT EXISTS photos_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
        )
        val NAMES = listOf("photos_sent", "photos_read", "photos_tried", "photos_waiting", "photos_asked", "photos_older", "photos_state")

        fun key(stored: String?): ByteArray? = stored?.let { runCatching { base64urlDecode(it) }.getOrNull() }?.takeIf { it.size == 32 }
    }
}
