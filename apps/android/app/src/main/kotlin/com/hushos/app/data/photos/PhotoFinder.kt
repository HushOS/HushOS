package com.hushos.app.data.photos

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.stands
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.ownPhoto
import com.hushos.core.CopySaid
import com.hushos.core.PhotoAnswer
import com.hushos.core.PhotoCheck
import com.hushos.core.PhotoRead
import com.hushos.core.PhotoSent
import com.hushos.core.PhotoStep
import com.hushos.core.base64urlEncode
import com.hushos.core.photoAnswered
import com.hushos.core.photoAttribute
import com.hushos.core.photoChecked
import com.hushos.core.photoCompare
import com.hushos.core.photoLook
import java.io.File
import java.io.InputStream
import java.security.MessageDigest
import org.json.JSONObject

/* Where photos go. `open`: others can open it, so only a copy in this very folder counts. */
data class PhotoTarget(val space: String, val folder: String, val open: Boolean)

/* What is to be done about one photo now. */
sealed interface PhotoFound {
    val photo: PhotoRef

    /* Backed up, or deleted in HushOS by the person. */
    data class Settled(override val photo: PhotoRef) : PhotoFound
    /* Changed while the phone hides places: not backed up until it shows them. */
    data class Hidden(override val photo: PhotoRef) : PhotoFound
    /* Nothing could be decided: it changed while it was read, or HushOS didn't answer. The next look asks again. */
    data class Waits(override val photo: PhotoRef) : PhotoFound
    /* No longer on the phone, or not the app's to see. */
    data class Gone(override val photo: PhotoRef) : PhotoFound
    /*
     * It goes up: `step` is Send, Edited or Original. `over`: for an Original, the only version it may replace, and only with
     * the bytes of `fingerprint`; if they change on the way nothing is sent. For an edit, the edited picture sent before, if any.
     */
    data class Goes(
        override val photo: PhotoRef, val step: PhotoStep, val fingerprint: String, val over: Copy?, internal val list: PhotoSent,
    ) : PhotoFound
}

/* HushOS says that this folder is closed to the person, though the phone's own list of families still has it: another one is needed. */
class PhotoPlaceClosed : Exception("New photos can’t be added to this folder.")

/*
 * Which photos of the phone still have to go up to one place: never twice, and never left out for a copy that isn't there
 * (docs/photos-design.md 3.5). The core decides (backup_photo.rs); here is where its questions are answered from: the phone's
 * list, its library, the opened tree and the server.
 *
 * Asked right before a batch is sent, and `landed` as each of its files is in HushOS. Between the two the phone may stop: then
 * the list knows nothing of the file, and the next look finds it by its fingerprint and asks the server for it, so it isn't
 * sent a second time. That is why the tree is brought up to date before this is asked.
 */
class PhotoFinder internal constructor(
    private val vault: Vault, private val library: PhotoLibrary, private val place: PhotoTarget, private val now: () -> Long = System::currentTimeMillis,
) {
    private val list = PhotoList(vault.context, vault.mirror).apply { follow(library.era) }

    /* Fingerprints of files already opened here, by version and value, NONE where the record doesn't say. In memory alone. */
    private val prints = HashMap<Pair<String, String?>, String>()

    private class Reading(val read: PhotoRead, val fingerprint: String, val size: Long)
    private class Asked(val photo: PhotoRef, val listed: ListedPhoto?, val reading: Reading, val copies: List<Copy>)

    /*
     * `compareAll`: read every photo again though nothing seems to have changed: once a month for a picked folder, and when the
     * library no longer says what changed. `check`: throws to stop.
     */
    fun find(photos: List<PhotoRef>, compareAll: Boolean = false, check: () -> Unit = {}): List<PhotoFound> {
        val whole = library.whole()
        val found = LinkedHashMap<PhotoRef, PhotoFound>()
        val read = ArrayList<Triple<PhotoRef, ListedPhoto?, Reading>>()
        for (photo in photos) {
            check()
            val listed = list.of(place, photo)
            when (photoLook(listed?.sent, library.mark(photo), whole, compareAll)) {
                PhotoStep.LEAVE -> found[photo] = PhotoFound.Settled(photo)
                PhotoStep.HIDDEN -> found[photo] = PhotoFound.Hidden(photo)
                else -> try { read += Triple(photo, listed, read(photo, whole, check)) } catch (_: NoSuchPhoto) { found[photo] = PhotoFound.Gone(photo) }
            }
        }
        if (read.isNotEmpty()) {
            // Without the whole tree nobody knows what is there already: nothing is sent, and nothing left out.
            val files = files()
            if (files == null) read.forEach { found[it.first] = PhotoFound.Waits(it.first) } else decide(read, files, found, check)
        }
        // The library has one photo twice: the second is found there once the first has landed.
        val going = HashSet<String>()
        return photos.map { photo ->
            val its = found.getValue(photo)
            if (its is PhotoFound.Goes && its.over == null && !going.add(its.fingerprint)) PhotoFound.Waits(photo) else its
        }
    }

    private fun decide(read: List<Triple<PhotoRef, ListedPhoto?, Reading>>, files: List<Opened>, found: MutableMap<PhotoRef, PhotoFound>, check: () -> Unit) {
        val known = HashMap<String, MutableList<Copy>>()
        val silent = HashMap<Long, MutableList<Opened>>()
        for (file in files) {
            check()
            val print = printOf(file)
            if (print != null) known.getOrPut(print) { ArrayList() } += file.here()
            // Its record doesn't say what its bytes are: compared by reading it once, if one of the same exact size comes up.
            else file.size?.let { silent.getOrPut(it) { ArrayList() } += file }
        }
        val asked = ArrayList<Asked>()
        for ((photo, listed, reading) in read) {
            val copies = known[reading.read.fingerprint].orEmpty() + try {
                silent[reading.size].orEmpty().mapNotNull { sameBytes(it, reading, check) }
            } catch (_: NoAnswer) {
                found[photo] = PhotoFound.Waits(photo)
                continue
            }
            val compared = photoCompare(listed?.sent, reading.read, copies.isNotEmpty(), null)
            if (compared.step == PhotoStep.ASK) asked += Asked(photo, listed, reading, copies) else found[photo] = settle(photo, listed, reading)
        }
        // Many at once, each photo's copies in one question.
        var batch = ArrayList<Asked>()
        fun send() {
            if (batch.isEmpty()) return
            check()
            answer(batch, found)
            batch = ArrayList()
        }
        for (one in asked) {
            if (batch.sumOf { it.copies.size } + one.copies.size > COPIES_AT_ONCE) send()
            batch += one
        }
        send()
    }

    private fun answer(batch: List<Asked>, found: MutableMap<PhotoRef, PhotoFound>) {
        val copies = batch.flatMap { it.copies.take(COPIES_AT_ONCE) }
        // A folder that is closed: the next question about its photos says so (`recheck`).
        val said = try { ask(copies) } catch (_: NotFound) { null }
        var at = 0
        for (one in batch) {
            val its = one.copies.take(COPIES_AT_ONCE)
            val answers = said?.subList(at, at + its.size)
            at += its.size
            found[one.photo] = when (val answer = photoAnswered(its.size.toUInt(), answers.orEmpty())) {
                is PhotoAnswer.Kept -> keep(one, its[answer.copy.toInt()])
                is PhotoAnswer.Deleted -> keep(one, its[answer.copy.toInt()])
                PhotoAnswer.Wait -> PhotoFound.Waits(one.photo)
                // Nothing there counts: compared once more as if nothing had matched, which says how it goes up.
                PhotoAnswer.Send -> settle(one.photo, one.listed, one.reading)
            }
        }
    }

    /* The copy that was found stands for the photo from now on. No edit goes over it: it may be the original, an edit having been undone. */
    private fun keep(one: Asked, copy: Copy): PhotoFound {
        val sent = photoCompare(one.listed?.sent, one.reading.read, true, null).list!!
        list.put(place, one.photo, ListedPhoto(sent, copy, edited = false, now(), place.open))
        return PhotoFound.Settled(one.photo)
    }

    private fun settle(photo: PhotoRef, listed: ListedPhoto?, reading: Reading): PhotoFound {
        var compared = photoCompare(listed?.sent, reading.read, false, null)
        // Its original would go over the copy without a place, unless somebody was given that very file. The server is asked
        // now, not the tree, which may not have heard of a link made a moment ago; without an answer the photo waits.
        if (compared.step == PhotoStep.READ && listed != null && reading.read.before == reading.read.after)
            compared = photoCompare(listed.sent, reading.read, false, sharedItself(listed.copy))
        // The list is taken from every answer, `Read` too: that one drops the mark of a photo that changed as it was read.
        fun kept() { if (listed != null && compared.list != null) list.put(place, photo, listed.copy(sent = compared.list!!)) }
        return when (compared.step) {
            PhotoStep.SAME, PhotoStep.LEAVE -> { kept(); PhotoFound.Settled(photo) }
            PhotoStep.HIDDEN -> { kept(); PhotoFound.Hidden(photo) }
            PhotoStep.READ, PhotoStep.ASK -> { kept(); PhotoFound.Waits(photo) }
            PhotoStep.SEND, PhotoStep.EDITED, PhotoStep.ORIGINAL -> {
                val over = when {
                    compared.step == PhotoStep.ORIGINAL -> listed!!.copy
                    // The edited picture sent before, never the original, and not one with people of its own: they see no change.
                    compared.step == PhotoStep.EDITED && listed!!.edited && listed.sent.ours -> when (sharedItself(listed.copy)) {
                        true -> null
                        false -> listed.copy
                        null -> return PhotoFound.Waits(photo)
                    }
                    else -> null
                }
                PhotoFound.Goes(photo, compared.step, reading.fingerprint, over, compared.list!!)
            }
        }
    }

    /*
     * `goes` is in HushOS as `copy`. `asRead`: the bytes sent were those it was decided by; if the photo changed on its way
     * nobody knows them, and the next look reads it again.
     */
    fun landed(goes: PhotoFound.Goes, copy: Copy, asRead: Boolean) {
        val sent = if (asRead) goes.list else goes.list.copy(fingerprint = null)
        val before = list.of(place, goes.photo)
        val edited = goes.step == PhotoStep.EDITED || goes.step == PhotoStep.ORIGINAL && before?.edited == true
        list.put(place, goes.photo, ListedPhoto(sent, copy, edited, now(), place.open))
    }

    /*
     * The month's question: whether what this phone sent is still there. At most `most` photos, those asked about longest ago
     * first; how many there were. Nothing is changed without an answer. A photo whose stored file was lost comes off the list,
     * if the phone still has it, and the next look sends it.
     */
    fun recheck(most: Int = COPIES_AT_ONCE): Int {
        val due = list.toAsk(place, now() - MONTH_MS, most.coerceAtMost(COPIES_AT_ONCE))
        if (due.isEmpty()) return 0
        val said = try { ask(due.map { it.second.copy }) ?: return 0 } catch (_: NotFound) {
            // The question itself is refused where the whole folder is closed, and also where the person may only look there now.
            // The phone's own families say which, brought up to date first.
            when (closed()) { true -> due.map { CopySaid("gone", false) }; false -> throw PhotoPlaceClosed(); null -> return 0 }
        }
        due.forEachIndexed { at, (photo, row) ->
            val file = vault.nodes.row(place.space, row.copy.id)
            val state = said[at].state
            // Open to others now, or when it was last asked about: `gone` says nothing of where it was.
            val open = place.open || state != "gone" && !said[at].placed
            val lost = when (photoChecked(state, file != null && inFolder(file), open || row.shared, file != null && mine(file))) {
                PhotoCheck.FINE -> null
                PhotoCheck.SEND_AGAIN -> {
                    if (library.holds(photo)) { list.drop(place, photo); return@forEachIndexed }
                    PhotoLoss.NOT_BACKED_UP
                }
                PhotoCheck.NOT_BACKED_UP -> PhotoLoss.NOT_BACKED_UP
                PhotoCheck.LOST_THERE -> PhotoLoss.LOST_THERE
            }
            list.put(place, photo, row.copy(askedAt = now(), shared = open || state == "gone" && row.shared, lost = lost))
        }
        return due.size
    }

    /* How many photos of this place aren't backed up any more, and why. */
    fun lost(): Map<PhotoLoss, Int> = list.lost(place)

    // The phone.

    /* One reading of a photo's bytes, the library's mark taken before and after it. */
    private fun read(photo: PhotoRef, whole: Boolean, check: () -> Unit): Reading {
        val before = library.mark(photo)
        val (print, size) = library.open(photo).use { hashed(it, check) }
        // The person may have changed what the phone shows meanwhile: bytes read half with places would count as whole.
        val shows = whole && library.whole()
        return Reading(PhotoRead(before, library.mark(photo), library.exact, list.keyed(print), shows), print, size)
    }

    // HushOS.

    /*
     * Every file of the place's drive, those in the Trash too, or a photo the person deleted would come back; null while the
     * tree isn't whole. In a family folder only what this account sealed: a copy somebody else put there is theirs.
     */
    private fun files(): List<Opened>? {
        val rows = if (vault.isFamilyWorkspace(place.space)) {
            val index = vault.areaIndexes[place.space.lowercase()]?.takeIf { vault.stands(it) && it.check != null } ?: return null
            index.ids.keys.mapNotNull { vault.nodes.row(place.space, it) }.filter { mine(it) }
        } else {
            if (vault.catalogueState != CatalogueState.READY || !place.space.equals(vault.ownWorkspaceId, ignoreCase = true)) return null
            vault.nodes.rowsIn(place.space)
        }
        return rows.filter { !it.isFolder && it.node.currentVersion != null }
    }

    /* Whether this account made the version there now: after a key change that is who first wrote it, not who sealed it again. */
    private fun mine(file: Opened): Boolean {
        val rekey = JSONObject(file.node.rawJson).optJSONObject("currentVersion")?.optJSONObject("rekey")
        val writer = if (rekey == null) file.node.currentVersion?.signer?.id else rekey.optJSONObject("origin")?.optJSONObject("signer")?.optString("id")
        return writer.equals(vault.api.session.userId, ignoreCase = true)
    }

    /* What the file's bytes are, by this account's own word alone: whoever can edit a file can write any fingerprint into its record. */
    private fun printOf(file: Opened): String? {
        val version = file.node.currentVersion!!.id
        return prints.getOrPut(version to file.metadata.attributes[ATTRIBUTE]) { vault.ownPhoto(file)?.fingerprint?.let(list::keyed) ?: NONE }
            .takeIf { it != NONE } ?: list.read(version)
    }

    /* The file, if its bytes are the photo's: read from HushOS once, and what they are is kept. NoAnswer where that can't be told now. */
    private fun sameBytes(file: Opened, reading: Reading, check: () -> Unit): Copy? {
        val copy = file.here()
        val print = list.read(copy.versionId) ?: run {
            // Only one that would count is worth fetching.
            val said = try { ask(listOf(copy)) } catch (_: NotFound) { null } ?: throw NoAnswer()
            if (!said.single().placed || said.single().state != "there") return null
            fetched(copy, check) ?: return null
        }
        return copy.takeIf { print == reading.read.fingerprint }
    }

    /* Null for one whose bytes don't come whole: the photo goes up, for a copy nobody can read is none. */
    private fun fetched(copy: Copy, check: () -> Unit): String? {
        val held = File.createTempFile("compare", null, vault.context.cacheDir)
        return try {
            vault.download(copy.id, held, expectedVersionId = copy.versionId, workspaceId = place.space)
            list.keyed(held.inputStream().use { hashed(it, check) }.first).also { list.keepRead(copy.versionId, it) }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            when {
                error is NotAuthenticated -> throw error
                error is Unreachable || error is ApiError && (error.status == 429 || error.status >= 500) -> throw NoAnswer()
                else -> null
            }
        } finally {
            held.delete()
        }
    }

    /* The server's word on each copy, or null when it gave none; NotFound where the question itself is refused. */
    private fun ask(copies: List<Copy>): List<CopySaid>? = try {
        vault.api.checkCopies(place.space, place.folder.takeIf { place.open }, copies.map { it.id to it.versionId })
    } catch (_: Unreachable) {
        null
    } catch (error: ApiError) {
        // Too many questions this minute, or a server that is down: the next look asks again.
        if (error.status == 429 || error.status >= 500) null else throw error
    }

    /* Whether the file itself, not a folder above it, has a share or a link; null when the server didn't say. */
    private fun sharedItself(copy: Copy): Boolean? = try {
        vault.api.shares(copy.id, place.space).isNotEmpty() || vault.api.links(copy.id, place.space).isNotEmpty()
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) throw error
        null
    }

    /* Whether the family folder is closed to this person, once its families are up to date; null when that can't be told. */
    private fun closed(): Boolean? {
        if (place.space.equals(vault.ownWorkspaceId, ignoreCase = true)) return null
        val group = vault.familyOf(place.space) ?: return true
        return try {
            val summary = vault.families.list().firstOrNull { it.id.equals(group, ignoreCase = true) } ?: return true
            when (vault.families.sync(summary)) {
                is FamilyState.Accepted -> vault.families.familyAreas().keys.none { it.equals(place.space, ignoreCase = true) }
                FamilyState.Wiped -> true
                else -> null
            }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (error is NotAuthenticated) throw error
            null
        }
    }

    private fun inFolder(file: Opened): Boolean {
        var at = file.node.parentId
        var steps = 0
        while (at != null && steps++ < 256) {
            if (at.equals(place.folder, ignoreCase = true)) return true
            at = vault.nodes.row(place.space, at)?.node?.parentId
        }
        return false
    }

    private fun Opened.here() = Copy(id, node.currentVersion!!.id)

    private fun hashed(from: InputStream, check: () -> Unit): Pair<String, Long> {
        val hash = MessageDigest.getInstance("SHA-256")
        val piece = ByteArray(1 shl 20)
        var size = 0L
        while (true) {
            check()
            val read = from.read(piece)
            if (read < 0) break
            hash.update(piece, 0, read)
            size += read
        }
        return base64urlEncode(hash.digest()) to size
    }
}

/* HushOS couldn't be asked now. */
private class NoAnswer : Exception()

private val ATTRIBUTE by lazy { photoAttribute() }
/* In `prints`, for a file whose record doesn't say what its bytes are. */
private const val NONE = ""
private const val COPIES_AT_ONCE = 200
private const val MONTH_MS = 30L * 24 * 60 * 60_000
