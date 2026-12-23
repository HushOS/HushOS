package com.hushos.app.data.photos

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.pullForWrite
import com.hushos.app.data.drive.stands
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.ownPhoto
import com.hushos.core.CopySaid
import com.hushos.core.CoreException
import com.hushos.core.PhotoAnswer
import com.hushos.core.PhotoCompared
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoMatch
import com.hushos.core.PhotoOver
import com.hushos.core.PhotoRead
import com.hushos.core.PhotoSent
import com.hushos.core.PhotoStep
import com.hushos.core.base64urlEncode
import com.hushos.core.photoAnswered
import com.hushos.core.photoAttribute
import com.hushos.core.photoChecked
import com.hushos.core.photoCompare
import com.hushos.core.photoLanded
import com.hushos.core.photoLook
import com.hushos.core.photoQuestions
import java.io.IOException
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
     * It goes up: `step` is Send, Edited or Original. `over`: the only version it may replace, and only with the bytes of
     * `fingerprint`; if they change on the way nothing is sent. Without one it is a file of its own. `era`: the library's
     * when it was read.
     */
    data class Goes(
        override val photo: PhotoRef, val step: PhotoStep, val fingerprint: String, val over: Copy?, internal val list: PhotoSent, internal val era: String,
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
    private val list = PhotoList(vault.context, vault.mirror, vault.api.session.userId)

    /* Fingerprints of files already opened here, by version and value, NONE where the record doesn't say. In memory alone. */
    private val prints = HashMap<Pair<String, String?>, String>()

    private class Reading(val read: PhotoRead, val fingerprint: String, val size: Long)
    private class Look(val photo: PhotoRef, val listed: ListedPhoto?, val reading: Reading, val copies: List<Copy>)

    /*
     * `compareAll`: read every photo again though nothing seems to have changed: once a month for a picked folder, and when the
     * library no longer says what changed. `check`: throws to stop.
     */
    fun find(photos: List<PhotoRef>, compareAll: Boolean = false, check: () -> Unit = {}): List<PhotoFound> {
        // Asked at every look, also of a finder that is kept: marks that began again mean nothing.
        val era = library.era
        list.follow(era)
        val whole = library.whole()
        val found = LinkedHashMap<PhotoRef, PhotoFound>()
        val read = ArrayList<Triple<PhotoRef, ListedPhoto?, Reading>>()
        for (photo in photos) {
            check()
            val listed = list.of(place, photo)
            when (photoLook(listed?.sent, library.mark(photo), whole, compareAll)) {
                PhotoStep.LEAVE -> found[photo] = PhotoFound.Settled(photo)
                PhotoStep.HIDDEN -> found[photo] = PhotoFound.Hidden(photo)
                else -> try {
                    val reading = read(photo, whole, check)
                    // It changed while it was read. Its mark goes now, whatever becomes of this look: the library may come back to it.
                    if (reading.read.before != reading.read.after) found[photo] = settle(photo, listed, reading, photoCompare(listed?.sent, reading.read, PhotoMatch.NONE, PhotoOver.NOT_ASKED), era)
                    else read += Triple(photo, listed, reading)
                } catch (_: NoSuchPhoto) {
                    found[photo] = PhotoFound.Gone(photo)
                } catch (_: IOException) {
                    // The phone couldn't read it now: that says nothing of what it is.
                    found[photo] = PhotoFound.Waits(photo)
                }
            }
        }
        // The library began again under this look: nothing it said goes with a mark from before.
        if (library.era != era) return photos.map { PhotoFound.Waits(it) }
        if (read.isNotEmpty()) {
            // Without the whole tree nobody knows what is there already: nothing is sent, and nothing left out.
            val files = files()
            if (files == null) read.forEach { found[it.first] = PhotoFound.Waits(it.first) } else decide(read, files, found, era, check)
        }
        // The library has one photo twice: the second is found there once the first has landed.
        val going = HashSet<String>()
        return photos.map { photo ->
            val its = found.getValue(photo)
            if (its is PhotoFound.Goes && its.over == null && !going.add(its.fingerprint)) PhotoFound.Waits(photo) else its
        }
    }

    private fun decide(read: List<Triple<PhotoRef, ListedPhoto?, Reading>>, files: List<Opened>, found: MutableMap<PhotoRef, PhotoFound>, era: String, check: () -> Unit) {
        val known = HashMap<String, MutableList<Copy>>()
        val silent = HashMap<Long, MutableList<Opened>>()
        for (file in files) {
            check()
            val print = printOf(file)
            if (print != null) known.getOrPut(print) { ArrayList() } += file.here()
            // Its record doesn't say what its bytes are: compared by reading it once, if one of the same exact size comes up.
            else file.size?.let { silent.getOrPut(it) { ArrayList() } += file }
        }
        val looks = ArrayList<Look>()
        val asks = LinkedHashSet<Copy>()
        for ((photo, listed, reading) in read) {
            val copies = known[reading.read.fingerprint].orEmpty() + try {
                silent[reading.size].orEmpty().mapNotNull { sameBytes(it, reading, check) }
            } catch (_: NoAnswer) {
                found[photo] = PhotoFound.Waits(photo)
                continue
            }
            val look = Look(photo, listed, reading, copies)
            looks += look
            // What this photo's answers will be needed of, so that many are asked about at once.
            when (compare(look, look.matched, PhotoOver.NOT_ASKED).step) {
                PhotoStep.ASK -> asks += copies
                PhotoStep.TARGET -> { asks += copies; asks += listed!!.copy }
                else -> {}
            }
        }
        // A folder that is closed: the next question about its photos says so (`recheck`).
        val said = try { ask(asks, check) } catch (_: NotFound) { emptyMap() }
        for (look in looks) { check(); found[look.photo] = resolve(look, said, era) }
        // A photo that was found in HushOS stands at its file from now on, so none that was looked at before may go over it.
        // Each is decided once more at most, so this ends whatever the answers are; what still would go over one waits.
        fun overNeeded(look: Look) = (found[look.photo] as? PhotoFound.Goes)?.over?.let { list.needed(place, look.photo, it) } == true
        var left: List<Look> = looks
        while (true) {
            val again = left.filter(::overNeeded).toSet()
            if (again.isEmpty()) break
            left = left.filter { it !in again }
            for (look in again) { check(); found[look.photo] = resolve(look, said, era) }
        }
        for (look in looks) if (overNeeded(look)) found[look.photo] = PhotoFound.Waits(look.photo)
    }

    private val Look.matched get() = if (copies.isEmpty()) PhotoMatch.NONE else PhotoMatch.FOUND
    private fun compare(look: Look, matched: PhotoMatch, over: PhotoOver) = photoCompare(look.listed?.sent, look.reading.read, matched, over)

    /* One photo, until the core has no question left. Each is answered once: asked again, the photo waits for the next look. `said`: the server's word on each copy, as far as it gave one. */
    private fun resolve(look: Look, said: Map<Copy, CopySaid>, era: String): PhotoFound {
        var matched = look.matched
        var over = PhotoOver.NOT_ASKED
        while (true) {
            val compared = compare(look, matched, over)
            when {
                compared.step == PhotoStep.TARGET && over == PhotoOver.NOT_ASKED -> over = replaceable(look.photo, look.listed!!.copy, said)
                compared.step == PhotoStep.ASK && matched == PhotoMatch.FOUND -> when (val answer = photoAnswered(look.copies.size.toUInt(), look.copies.mapNotNull { said[it] })) {
                    is PhotoAnswer.Kept -> return keep(look, look.copies[answer.copy.toInt()], compared, era)
                    is PhotoAnswer.Deleted -> return keep(look, look.copies[answer.copy.toInt()], compared, era)
                    PhotoAnswer.Wait -> return PhotoFound.Waits(look.photo)
                    PhotoAnswer.Send -> matched = PhotoMatch.NONE_COUNTS
                }
                else -> return settle(look.photo, look.listed, look.reading, compared, era)
            }
        }
    }

    /*
     * Whether what was sent may get a new version (`PhotoOver`). Its shares and links are asked of the server now, not the
     * tree, which may not have heard of one made a moment ago.
     */
    private fun replaceable(photo: PhotoRef, sent: Copy, said: Map<Copy, CopySaid>): PhotoOver {
        if (!vault.nodes.row(place.space, sent.id)?.node?.currentVersion?.id.equals(sent.versionId, ignoreCase = true)) return PhotoOver.TAKEN
        if (list.needed(place, photo, sent)) return PhotoOver.TAKEN
        val word = said[sent] ?: return PhotoOver.UNKNOWN
        if (word.state != "there" || !word.placed) return PhotoOver.TAKEN
        return when (sharedItself(sent)) { null -> PhotoOver.UNKNOWN; true -> PhotoOver.TAKEN; false -> PhotoOver.FREE }
    }

    /* The copy that was found stands for the photo from now on. */
    private fun keep(look: Look, copy: Copy, compared: PhotoCompared, era: String): PhotoFound {
        list.put(place, look.photo, ListedPhoto(photoLanded(compared.list!!, true, look.listed?.sent), copy, now(), place.open), era)
        return PhotoFound.Settled(look.photo)
    }

    private fun settle(photo: PhotoRef, listed: ListedPhoto?, reading: Reading, compared: PhotoCompared, era: String): PhotoFound {
        // The list is taken from every answer, `Read` too: that one drops the mark of a photo that changed as it was read.
        fun kept() { if (listed != null && compared.list != null) list.put(place, photo, listed.copy(sent = compared.list!!), era) }
        return when (compared.step) {
            PhotoStep.SAME, PhotoStep.LEAVE -> { kept(); PhotoFound.Settled(photo) }
            PhotoStep.HIDDEN -> { kept(); PhotoFound.Hidden(photo) }
            PhotoStep.READ, PhotoStep.ASK, PhotoStep.TARGET -> { kept(); PhotoFound.Waits(photo) }
            PhotoStep.SEND, PhotoStep.EDITED, PhotoStep.ORIGINAL ->
                PhotoFound.Goes(photo, compared.step, reading.fingerprint, listed?.copy?.takeIf { compared.over }, compared.list!!, era)
        }
    }

    /*
     * `goes` is in HushOS as `copy`. `asRead`: the bytes sent were those it was decided by; if the photo changed on its way
     * nobody knows them, and the next look reads it again.
     */
    fun landed(goes: PhotoFound.Goes, copy: Copy, asRead: Boolean) {
        val sent = photoLanded(goes.list, asRead, list.of(place, goes.photo)?.sent)
        list.land(place, goes.photo, ListedPhoto(sent, copy, now(), place.open), goes.era, goes.over)
    }

    /*
     * The month's question: whether what this phone sent is still there. At most `most` photos, those asked about longest ago
     * first; how many got an answer. Nothing is changed without one. A photo whose stored file was lost is sent by the next
     * look, and said to be lost until HushOS has the same bytes again.
     */
    fun recheck(most: Int = 200, check: () -> Unit = {}): Int {
        val due = list.toAsk(place, now() - MONTH_MS, most)
        if (due.isEmpty()) return 0
        val copies = due.mapTo(LinkedHashSet()) { it.second.copy }
        val said = try { ask(copies, check) } catch (_: NotFound) {
            // The question itself is refused where the whole folder is closed, and also where the person may only look there now.
            // The phone's own families say which, brought up to date first.
            when (closed()) { true -> copies.associateWith { CopySaid("gone", false) }; false -> throw PhotoPlaceClosed(); null -> return 0 }
        }
        // Whose the version after it is can't be told while the tree still has the one that was asked about.
        fun behind(copy: Copy) = said[copy]?.state == "replaced" &&
            vault.nodes.row(place.space, copy.id)?.node?.currentVersion?.id.let { it == null || it.equals(copy.versionId, ignoreCase = true) }
        val fresh = copies.none(::behind) || upToDate()
        var answered = 0
        for ((photo, row) in due) {
            val word = said[row.copy] ?: continue
            val file = vault.nodes.row(place.space, row.copy.id)
            if (behind(row.copy) && (!fresh || file != null)) continue
            // Open to others now, or when it was last asked about: `gone` says nothing of where it was.
            val open = place.open || word.state != "gone" && !word.placed
            val sent = photoChecked(row.sent, word.state, file != null && inFolder(file), open || row.shared, file != null && mine(file), list.overtaken(place, row.copy))
            list.checked(place, photo, row.copy, sent.lost, now(), shared = open || word.state == "gone" && row.shared)
            answered++
        }
        return answered
    }

    /* How many photos of this place aren't backed up any more, and why. */
    fun lost(): Map<PhotoLoss, Int> = list.lost(place)

    // The phone.

    /* One reading of a photo's bytes, the library's mark taken before and after it. */
    private fun read(photo: PhotoRef, whole: Boolean, check: () -> Unit): Reading {
        val before = library.mark(photo)
        val untouched = library.untouched(photo)
        val (print, size) = library.open(photo).use { hashed(it, check) }
        // The person may have changed what the phone shows meanwhile: bytes read half with places would count as whole.
        val shows = whole && library.whole()
        return Reading(PhotoRead(before, library.mark(photo), library.exact, list.keyed(print), shows, untouched), print, size)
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
            val said = try { ask(setOf(copy), check)[copy] } catch (_: NotFound) { null } ?: throw NoAnswer()
            if (!said.placed || said.state != "there") return null
            fetched(copy, check) ?: return null
        }
        return copy.takeIf { print == reading.read.fingerprint }
    }

    /* Null for one whose bytes don't come whole: the photo goes up, for a copy nobody can read is none. */
    private fun fetched(copy: Copy, check: () -> Unit): String? {
        val hash = MessageDigest.getInstance("SHA-256")
        try {
            vault.readThrough(vault.nodes.row(place.space, copy.id) ?: throw NoAnswer(), copy.versionId) { check(); hash.update(it) }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            when {
                error is NotAuthenticated -> throw error
                // What HushOS handed over isn't the file, or it has none.
                error is CoreException || error is NotFound || error is ApiError && error.status in 400..499 && error.status !in listOf(403, 408, 429) -> return null
                // Anything else says nothing of the copy: no network, a phone that is full, a family that was closed.
                else -> throw NoAnswer()
            }
        }
        return list.keyed(base64urlEncode(hash.digest())).also { list.keepRead(copy.versionId, it) }
    }

    /*
     * The server's word on each of these, asked once however many photos wait for it; one it gave none on is left out. NotFound
     * where the question itself is refused.
     */
    private fun ask(copies: Set<Copy>, check: () -> Unit): Map<Copy, CopySaid> {
        val all = copies.toList()
        val said = HashMap<Copy, CopySaid>()
        for (question in photoQuestions(all.map { it.id })) {
            check()
            val asked = question.map { all[it.toInt()] }
            val answers = try {
                vault.api.checkCopies(place.space, place.folder.takeIf { place.open }, asked.map { it.id to it.versionId })
            } catch (_: Unreachable) {
                break
            } catch (error: ApiError) {
                // Too many questions this minute, or a server that is down: the next look asks again.
                if (error.status == 429 || error.status >= 500) break else throw error
            }
            said += asked.zip(answers)
        }
        return said
    }

    /* Whether the file itself, not a folder above it, has a share or a link; null when the server didn't say. */
    private fun sharedItself(copy: Copy): Boolean? = try {
        vault.api.shares(copy.id, place.space).isNotEmpty() || vault.api.links(copy.id, place.space).isNotEmpty()
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) throw error
        null
    }

    /* The place's family, asked of the server now; null when it isn't the person's any more. NoAnswer where that can't be told. */
    private fun family(): FamilyState? {
        val group = vault.familyOf(place.space) ?: return null
        return try {
            vault.families.sync(vault.families.list().firstOrNull { it.id.equals(group, ignoreCase = true) } ?: return null)
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (error is NotAuthenticated) throw error
            throw NoAnswer()
        }
    }

    /* Whether the family folder is closed to this person, once its families are up to date; null when that can't be told. */
    private fun closed(): Boolean? {
        if (place.space.equals(vault.ownWorkspaceId, ignoreCase = true)) return null
        return try {
            when (family()) {
                is FamilyState.Accepted -> vault.families.familyAreas().keys.none { it.equals(place.space, ignoreCase = true) }
                null, FamilyState.Wiped -> true
                else -> null
            }
        } catch (_: NoAnswer) {
            null
        }
    }

    /* Brings the tree up to date; false when it couldn't be. What the screens don't hear of is owed to them (pullForWrite). */
    private fun upToDate(): Boolean = try {
        if (vault.isFamilyWorkspace(place.space)) family() is FamilyState.Accepted else vault.pullForWrite() != null
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) throw error
        false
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
private const val MONTH_MS = 30L * 24 * 60 * 60_000
