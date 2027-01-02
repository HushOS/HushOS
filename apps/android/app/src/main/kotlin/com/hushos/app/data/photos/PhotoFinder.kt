package com.hushos.app.data.photos

import com.hushos.app.data.drive.RowUnread
import com.hushos.app.data.drive.readInParts
import com.hushos.app.data.drive.whole
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.areaHeld
import com.hushos.app.data.drive.pullForWrite
import com.hushos.app.data.drive.shutRows
import com.hushos.app.data.drive.unplaced
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.GroupsApiError
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.LargeSent
import com.hushos.app.data.vault.PHOTO
import com.hushos.app.data.vault.PhotoMark
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.whole
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.ownPhoto
import com.hushos.app.data.vault.photoMark
import com.hushos.core.CopySaid
import com.hushos.core.CoreException
import com.hushos.core.PhotoAnswer
import com.hushos.core.PhotoCompared
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoRead
import com.hushos.core.PhotoStands
import com.hushos.core.PhotoStep
import com.hushos.core.ShutFile
import com.hushos.core.backupIsLarge
import com.hushos.core.base64urlEncode
import com.hushos.core.photoAnswered
import com.hushos.core.photoChecked
import com.hushos.core.photoCompare
import com.hushos.core.photoLanded
import com.hushos.core.photoLook
import com.hushos.core.photoQuestions
import com.hushos.core.photoReadFits
import com.hushos.core.photosMayBe
import java.io.ByteArrayOutputStream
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
    /*
     * HushOS has a file of its size whose contents aren't known yet, and this look didn't read it: the network is to be spared,
     * the battery is low, or it had read enough. It is neither backed up nor about to go up.
     */
    data class Compares(override val photo: PhotoRef) : PhotoFound
    /*
     * It would go up, but HushOS has a file that doesn't open on this phone and may be this very photo. Not sent for as long as
     * that lasts, which may be for good, unless the person says "Back up anyway" (`PhotoList.asked`).
     */
    data class MayBeThere(override val photo: PhotoRef) : PhotoFound
    /* No longer on the phone, or not the app's to see. */
    data class Gone(override val photo: PhotoRef) : PhotoFound
    /*
     * It goes up as a file of its own, whatever `step` says (Send or Edited): backup never writes over, moves or deletes what is in
     * HushOS. `size`: of the bytes that have the fingerprint. `era`: the library's when it was read.
     */
    data class Goes(
        override val photo: PhotoRef, val step: PhotoStep, val fingerprint: String, val size: Long, internal val compared: PhotoCompared, internal val era: String,
        /* The SHA-256 of each part, one after the other, where the look was asked for them and read the photo itself. */
        internal val parts: ByteArray? = null,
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
 * sent a second time. That is why the tree is brought up to date each time.
 *
 * `mayRead`: whether files may be read from HushOS now to compare them, by the rule for uploads (`backupHeld`). Asked before
 * each piece, on the thread of the look. `again`: whether one is read once more, after so many readings that broke off halfway
 * (`photoReadAgain`).
 */
class PhotoFinder internal constructor(
    private val vault: Vault, private val library: PhotoLibrary, private val place: PhotoTarget, private val mayRead: () -> Boolean, private val again: (Int) -> Boolean,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val list = PhotoList(vault.context, vault.mirror, vault.api.session.userId)

    /* Fingerprints of files already opened here, by version and value, NONE where the record doesn't say. In memory alone. */
    private val prints = HashMap<Pair<String, PhotoMark?>, String>()

    /* Files HushOS has no bytes of, by its own word: not asked for again by this finder. */
    private val empty = HashSet<String>()

    /* How many files of HushOS this finder has settled by reading them, each once, and whether its last look had no answer from there. */
    internal var compared = 0
        private set
    internal var unheard = false
        private set
    /* The names in the very folder photos go to, as the last look at an edited one found it. */
    internal var names = emptyList<String>()
        private set
    /* What the last month's question (`recheck`) found to be lost of the photos it asked about. */
    private val lost = HashSet<PhotoRef>()
    internal val missed: Set<PhotoRef> get() = lost

    /* What was read of the photos whose comparing isn't over, with the era it was read in: a long video isn't read again for each file it is compared with. */
    private val begun = HashMap<PhotoRef, Pair<String, Reading>>()

    private class Reading(val read: PhotoRead, val fingerprint: String, val size: Long, val parts: ByteArray? = null)
    private class Look(val photo: PhotoRef, val listed: ListedPhoto?, val reading: Reading, val copies: List<Copy>)

    /* What the place has. `shut`: what is there and says nothing of its contents here, so that it may be any photo of its length. `all`: whoever put it there, for a name that is taken is taken. */
    private class There(val files: List<Opened>, val shut: List<NodeView>, val all: List<Opened> = files)

    /*
     * `compareAll`: read every photo again though nothing seems to have changed: once a month for a picked folder, and when the
     * library no longer says what changed. `large`: those that may be too large to be sent in one go, with their length as the
     * library says it, whose parts are hashed as well. With `later` none of them is read: they wait, for reading them all could
     * take longer than the app is given. `check`: throws to stop.
     *
     * One that is to be read again goes without its mark until it is settled, so that one that can't be read now, or an edit that
     * can't be sent, stays due for the next look. A large video keeps it until it was read or can't be: read so far it is due
     * where the month's reading left off, which goes on only while the phone charges.
     */
    fun find(photos: List<PhotoRef>, compareAll: Boolean = false, large: Map<PhotoRef, Long?> = emptyMap(), later: Boolean = false, check: () -> Unit = {}): List<PhotoFound> {
        // Asked at every look, also of a finder that is kept: marks that began again mean nothing.
        val era = library.era
        list.follow(era)
        val whole = library.whole()
        unheard = false
        val found = LinkedHashMap<PhotoRef, PhotoFound>()
        val read = ArrayList<Triple<PhotoRef, ListedPhoto?, Reading>>()
        fun due(photo: PhotoRef) = list.change(place, photo, era) { row -> row?.let { it.copy(sent = it.sent.copy(mark = null)) } }
        for (photo in photos) {
            check()
            val listed = list.of(place, photo)
            when (photoLook(listed?.sent, library.mark(photo), whole, compareAll)) {
                PhotoStep.LEAVE -> found[photo] = PhotoFound.Settled(photo)
                PhotoStep.HIDDEN -> found[photo] = PhotoFound.Hidden(photo)
                else -> try {
                    if (compareAll) {
                        if (photo !in large) due(photo)
                        forget(photo)
                    }
                    if (later && photo in large) { found[photo] = PhotoFound.Waits(photo); continue }
                    val reading = begun(photo, whole, era) ?: read(photo, whole, photo in large, large[photo], check)
                    // It changed while it was read. Its mark goes now, whatever becomes of this look: the library may come back to it.
                    if (reading.read.before != reading.read.after) found[photo] = settle(photo, listed, reading, photoCompare(listed?.sent, reading.read, false), era)
                    else {
                        // Before anything is asked of HushOS: with no answer the next run would take the old mark's word for these bytes.
                        if (compareAll && listed != null && listed.sent.fingerprint != reading.read.fingerprint) due(photo)
                        read += Triple(photo, listed, reading)
                    }
                } catch (_: NoSuchPhoto) {
                    // It may come back under the mark it had, and nobody read it.
                    if (compareAll) due(photo)
                    found[photo] = PhotoFound.Gone(photo)
                } catch (error: Exception) {
                    if (error !is IOException && error !is VideosOff) throw error
                    // It couldn't be read now, or may not be: that says nothing of what it is.
                    if (compareAll) due(photo)
                    found[photo] = PhotoFound.Waits(photo)
                }
            }
        }
        // The library began again under this look: nothing it said goes with a mark from before.
        if (library.era != era) return photos.map { PhotoFound.Waits(it) }
        if (read.isNotEmpty()) {
            // Without the whole tree as it is now nobody knows what is there already: nothing is sent, and nothing left out.
            val there = thereNow()
            if (there == null) { unheard = true; read.forEach { found[it.first] = PhotoFound.Waits(it.first) } } else decide(read, there, found, era, check)
            for ((photo, _, reading) in read) {
                val its = found[photo]
                // A large video that couldn't go now isn't read again for the next look.
                val again = its is PhotoFound.Compares || its is PhotoFound.Goes && reading.parts != null && backupIsLarge(reading.size.toULong())
                if (again) begun[photo] = era to reading else begun.remove(photo)
            }
        }
        list.notAsked(place, found.filterValues { it is PhotoFound.Settled || it is PhotoFound.Gone }.keys)
        // The library has one photo twice: the second is found there once the first has landed.
        val going = HashSet<String>()
        return photos.map { photo ->
            val its = found.getValue(photo)
            if (its is PhotoFound.Goes && !going.add(its.fingerprint)) PhotoFound.Waits(photo) else its
        }
    }

    private fun decide(read: List<Triple<PhotoRef, ListedPhoto?, Reading>>, there: There, found: MutableMap<PhotoRef, PhotoFound>, era: String, check: () -> Unit) {
        val known = HashMap<String, MutableList<Copy>>()
        val silent = HashMap<Long, MutableList<Opened>>()
        val shut = ArrayList(there.shut)
        for (part in there.files.chunked(500)) for ((file, print) in part.zip(printsOf(part, check))) {
            check()
            if (print != null) known.getOrPut(print) { ArrayList() } += file.here()
            // Its record doesn't say what its bytes are: compared by reading it once, if one of the same exact size comes up.
            else file.size?.let { silent.getOrPut(it) { ArrayList() } += file } ?: shut.add(file.node)
        }
        // A photo that wouldn't go up whatever HushOS has needs nothing looked up. Nor does one that is there by a file's own word.
        val open = read.filter { (_, listed, reading) -> photoCompare(listed?.sent, reading.read, true).step == PhotoStep.ASK }
        fun matching(reading: Reading) = known[reading.read.fingerprint].orEmpty()
        val reads = Reads { answers(it, check) }
        val said = reads.said
        reads.ask(open.flatMapTo(LinkedHashSet()) { matching(it.third) })
        fun decided(copies: List<Copy>) = copies.isNotEmpty() && photoAnswered(copies.size.toUInt(), copies.mapNotNull { said[it] }).let { it is PhotoAnswer.Kept || it == PhotoAnswer.Wait }
        val undecided = open.filterNot { decided(matching(it.third)) }.associate { it.first to silent[it.third.size].orEmpty() }
        // By length, and not by photo: a thousand raw photos of one length would name a thousand files each.
        reads.files = undecided.entries.distinctBy { (_, files) -> files.firstOrNull()?.size }.flatMap { (_, files) -> files.map { it.here() } }
        val looks = ArrayList<Look>()
        val asks = LinkedHashSet<Copy>()
        for ((photo, listed, reading) in read) {
            val copies = matching(reading).toMutableList()
            var left = false
            try {
                for (file in undecided[photo].orEmpty()) {
                    if (decided(copies)) break
                    if (file.node.currentVersion!!.id in empty) continue
                    // It broke off too often. The others go on: one of them may be the photo.
                    if (!reads.prints.containsKey(file.node.currentVersion.id) && !again(list.broken(file.node.currentVersion.id))) { left = true; continue }
                    sameBytes(file, reading, reads, check)?.let(copies::add)
                }
                if (left && !decided(copies)) throw Unread()
            } catch (_: NoAnswer) {
                found[photo] = PhotoFound.Waits(photo)
                continue
            } catch (_: Unread) {
                found[photo] = PhotoFound.Compares(photo)
                continue
            }
            val look = Look(photo, listed, reading, copies)
            looks += look
            // What this photo's answers will be needed of, so that many are asked about at once.
            if (compare(look, copies.isNotEmpty()).step == PhotoStep.ASK) asks += copies
        }
        // What is lost of an earlier picture of a photo may be back, too: out of the Trash, or from another phone.
        val owed = list.owed(place).associateWith { known[it].orEmpty() }
        reads.ask(asks + owed.values.flatten() - said.keys)
        unheard = reads.unanswered
        val back = owed.filterValues { copies -> copies.any { said[it]?.run { placed && state == "there" } == true } }
        if (back.isNotEmpty()) list.back(place, back.keys)
        for (look in looks) {
            check()
            found[look.photo] = resolve(look, said, era)
        }
        // Asked of the core once for all of them: a first backup has thousands, and each file here is read only once for it.
        val going = looks.filter { found[it.photo] is PhotoFound.Goes }
        if (going.any { (found[it.photo] as PhotoFound.Goes).step == PhotoStep.EDITED }) names = there.all.filter { it.node.parentId.equals(place.folder, ignoreCase = true) }.map { it.name }
        fun asked(look: Look) = AskedPhoto(look.photo, look.reading.read.fingerprint)
        if (going.isEmpty() || shut.isEmpty()) { list.mayBeThere(place, library.source, emptyList(), going.map(::asked)); return }
        val lengths = shut.readInParts(::length)
        // Of one that can't be read back just now not even its length is known, and it may be any of them.
        if (null in lengths) return going.forEach { found[it.photo] = PhotoFound.Waits(it.photo) }
        val mayBe = photosMayBe(going.map { it.reading.size.toULong() }, lengths.filterNotNull().distinct())
        val (may, clear) = going.withIndex().partition { mayBe[it.index] }
        val anyway = list.mayBeThere(place, library.source, may.map { asked(it.value) }, clear.map { asked(it.value) })
        for ((_, look) in may) if (look.photo !in anyway) found[look.photo] = PhotoFound.MayBeThere(look.photo)
    }

    private fun compare(look: Look, matched: Boolean) = photoCompare(look.listed?.sent, look.reading.read, matched)

    /* One photo. `said`: the server's word on each copy, as far as it gave one. */
    private fun resolve(look: Look, said: Map<Copy, CopySaid>, era: String): PhotoFound {
        val compared = compare(look, look.copies.isNotEmpty())
        if (compared.step != PhotoStep.ASK) return settle(look.photo, look.listed, look.reading, compared, era)
        return when (val answer = photoAnswered(look.copies.size.toUInt(), look.copies.mapNotNull { said[it] })) {
            is PhotoAnswer.Kept -> keep(look, look.copies[answer.copy.toInt()], compared, era, deleted = false)
            is PhotoAnswer.Deleted -> keep(look, look.copies[answer.copy.toInt()], compared, era, deleted = true)
            PhotoAnswer.Wait -> PhotoFound.Waits(look.photo)
            // None of them counts.
            PhotoAnswer.Send -> settle(look.photo, look.listed, look.reading, compare(look, false), era)
        }
    }

    /* The copy that was found stands for the photo from now on. What the month's question found meanwhile is in the row as it is now. */
    private fun keep(look: Look, copy: Copy, compared: PhotoCompared, era: String, deleted: Boolean): PhotoFound {
        list.change(place, look.photo, era) { row -> inHushOS(compared, row, copy, deleted) }
        holds(copy, look.reading.fingerprint)
        return PhotoFound.Settled(look.photo)
    }

    private fun inHushOS(compared: PhotoCompared, row: ListedPhoto?, copy: Copy, deleted: Boolean = false): ListedPhoto {
        val sent = photoLanded(compared.list!!, compared.placeOnly, row?.sent)
        // Only in the Trash: where others can change things nobody knows who put it there, so it is said at once as the month's question would.
        return ListedPhoto(if (deleted) photoChecked(sent, "trashed", null, place.open)!! else sent, copy, now(), place.open)
    }

    private fun settle(photo: PhotoRef, listed: ListedPhoto?, reading: Reading, compared: PhotoCompared, era: String): PhotoFound {
        // The list is taken from every answer, `Read` too: that one drops the mark of a photo that changed as it was read. Of what
        // is lost and owed only the row as it is now speaks, and one that speaks of another file by now is left alone.
        fun kept() {
            val sent = compared.list ?: return
            list.change(place, photo, era) { row -> row?.takeIf { it.copy == listed?.copy }?.let { it.copy(sent = sent.copy(lost = it.sent.lost, owed = it.sent.owed)) } }
        }
        return when (compared.step) {
            PhotoStep.SAME, PhotoStep.LEAVE -> { kept(); PhotoFound.Settled(photo) }
            PhotoStep.HIDDEN -> { kept(); PhotoFound.Hidden(photo) }
            PhotoStep.READ, PhotoStep.ASK -> { kept(); PhotoFound.Waits(photo) }
            PhotoStep.SEND, PhotoStep.EDITED -> PhotoFound.Goes(photo, compared.step, reading.fingerprint, reading.size, compared, era, reading.parts)
        }
    }

    /* `goes` is in HushOS as `copy`, with the very bytes that have its fingerprint. */
    fun landed(goes: PhotoFound.Goes, copy: Copy) {
        list.change(place, goes.photo, goes.era) { row -> inHushOS(goes.compared, row, copy) }
        holds(copy, goes.fingerprint)
    }

    /*
     * What this very version holds, for the day its record no longer says so to this account (a new account key): or every later
     * photo of the same size would have it fetched. Not taken from the photo's row, which goes on to what the phone reads later.
     */
    private fun holds(copy: Copy, fingerprint: String) = list.keepRead(copy.versionId, list.keyed(fingerprint))

    /*
     * The month's question: whether what this phone sent is still there. At most `most` photos, those asked about longest ago
     * first; how many got an answer. Nothing is changed without one. A photo whose stored file was lost is sent by the next
     * look, and said to be lost until HushOS has the same bytes again.
     *
     * `more`: whether another `most` may be asked about; not once an answer didn't come. `since`: one that couldn't be decided
     * since then isn't asked about again; without it, one that this very call couldn't decide.
     */
    fun recheck(most: Int = 200, since: Long? = null, more: () -> Boolean = { false }, check: () -> Unit = {}): Int {
        var answered = 0
        lost.clear()
        val began = now()
        var tried = since ?: Long.MAX_VALUE
        while (true) {
            val due = list.toAsk(place, now() - MONTH_MS, tried, most)
            tried = since ?: began
            val (its, heard) = recheck(due, check) ?: return answered
            answered += its
            if (!heard || due.size < most || !more()) return answered
        }
    }

    /* Null where there is nothing to ask, or nobody can say who the folder is open to. Else how many got an answer, and whether the server had a word on each. */
    private fun recheck(due: List<Pair<PhotoRef, ListedPhoto>>, check: () -> Unit): Pair<Int, Boolean>? {
        if (due.isEmpty()) return null
        val copies = due.mapTo(LinkedHashSet()) { it.second.copy }
        val said = try { ask(copies, check) } catch (_: NotFound) {
            // The question itself is refused where the whole folder is closed, and also where the person may only look there now.
            // The phone's own families say which, brought up to date first.
            when (closed()) { true -> copies.associateWith { CopySaid("gone", false) }; false -> throw PhotoPlaceClosed(); null -> return null }
        }
        // Open to others now, or when it was last asked about: `gone` says nothing of where it was.
        fun open(word: CopySaid) = place.open || word.state != "gone" && !word.placed
        fun checked(row: ListedPhoto, word: CopySaid, file: PhotoStands?) =
            photoChecked(row.sent, word.state, file, open(word) || row.shared)
        // Where a lost file is, and whose a new version, only the tree says, and only as it is now. The rest need none.
        val asksTree = due.any { (_, row) -> said[row.copy]?.let { checked(row, it, null) == null } == true }
        val current = !asksTree || thereNow() != null
        var answered = 0
        for ((photo, row) in due) {
            val word = said[row.copy] ?: continue
            val sent = checked(row, word, if (current) stands(row.copy) else null)
            if (sent == null) { list.undecided(place, photo, now()); continue }
            list.checked(place, photo, row.copy, sent.lost, now(), shared = open(word) || word.state == "gone" && row.shared)
            if (sent.lost != null && sent.lost != row.sent.lost) lost += photo
            answered++
        }
        return answered to copies.all { it in said }
    }

    /* How many photos of this place aren't backed up any more, and why. */
    fun lost(): Map<PhotoLoss, Int> = list.lost(place)

    // The phone.

    /* What an earlier look read of it, while the library says that nothing has changed since. */
    private fun begun(photo: PhotoRef, whole: Boolean, era: String): Reading? =
        begun[photo]?.takeIf { (its, reading) -> its == era && reading.read.after != null && reading.read.after == library.mark(photo) && reading.read.whole == whole }?.second

    /* A large video on its way, as it was read when it was begun: not read whole again for as long as its mark stays. */
    internal fun remember(its: LargeSent, fingerprint: String) {
        begun.getOrPut(its.photo) { its.era to Reading(PhotoRead(its.mark, its.mark, library.exact, list.keyed(fingerprint), !its.blanked), fingerprint, its.size) }
    }
    internal fun forget(photo: PhotoRef) { begun -= photo }

    /*
     * One reading of a photo's bytes, the library's mark taken before and after it. `says`: how long the library says that a
     * large video is. It goes by the hashes of this reading, and one that broke off would make a beginning pass for the whole.
     */
    private fun read(photo: PhotoRef, whole: Boolean, inParts: Boolean, says: Long?, check: () -> Unit): Reading {
        val before = library.mark(photo)
        val (print, size, parts) = library.open(photo).use { hashed(it, inParts, check) }
        if (says != null && size < says) throw IOException("The phone gave only a part of this video.")
        // The person may have changed what the phone shows meanwhile: bytes read half with places would count as whole.
        val shows = whole && library.whole()
        return Reading(PhotoRead(before, library.mark(photo), library.exact, list.keyed(print), shows), print, size, parts)
    }

    // HushOS.

    /* Has this vault hear of what changed in the place's drive, its folder's keys among it. */
    internal fun catchUp() { thereNow() }

    /*
     * Every file of the place's drive, those in the Trash too, or a photo the person deleted would come back, and what this phone
     * can't look into; null unless the tree was brought up to date now and is whole, by keys that are open in this very vault.
     * What the screens don't hear of is owed to them (pullForWrite).
     */
    private fun thereNow(): There? = try {
        val group = family()
        val there = if (group != null) inFamily(group) else inOwnDrive()
        // Where others can add photos only what this account put there: a copy somebody else has is theirs to delete.
        val mineOnly = group != null || place.open
        fun <T> List<T>.counted(row: (T) -> NodeView): List<T> {
            val files = filter { val file = row(it); !file.isFolder && file.currentVersion != null }
            if (!mineOnly) return files
            val mine = files.map(row).readInParts(::mine)
            return files.filterIndexed { at, _ -> mine[at] ?: throw RowUnread() }
        }
        there?.run { There(files.counted { it.node }, shut.counted { it }, files) }
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        if (endsBackup(error)) throw error
        null
    }

    /* Whose folder it is; none for the own drive. Kept with the list once the family's own check said so. */
    private fun family(): String? = vault.familyOf(place.space)?.also { list.keepFamily(place.space, it) } ?: list.family(place.space)

    private fun inOwnDrive(): There? {
        if (!place.space.equals(vault.workspaceId, ignoreCase = true) || vault.pullForWrite() == null || vault.catalogueState != CatalogueState.READY) return null
        // `READY` alone doesn't say that it is whole: it opens what the phone has, half a first fill too.
        val at = vault.mirror.state(vault.workspaceId)
        if (at.refilling || at.generation != vault.catalogueGeneration || at.cursor != vault.catalogueCursor) return null
        return There(vault.nodes.rowsIn(place.space), vault.shutRows())
    }

    /* A family's folder has a feed of its own, read only once its family was checked. */
    private fun inFamily(group: String): There? {
        // Another vault of this session may have checked it, but the keys are in each vault's own ledger: without them no row
        // opens, and the folder would look empty.
        fun opens() = vault.areaLedger.isArea(place.space.lowercase())
        if ((vault.familyState.acceptedCheck(group) == null || !opens()) &&
            (vault.families.list().none { it.id.equals(group, ignoreCase = true) && vault.families.sync(it) is FamilyState.Accepted } || !opens())) return null
        return vault.areaHeld(place.space, group)?.let { There(it.open, it.shut) }
    }

    /* Whether this account made the version there now: after a key change that is who first wrote it, not who sealed it again. */
    private fun mine(file: NodeView): Boolean {
        val rekey = JSONObject(file.rawJson).optJSONObject("currentVersion")?.optJSONObject("rekey")
        val writer = if (rekey == null) file.currentVersion?.signer?.id else rekey.optJSONObject("origin")?.optJSONObject("signer")?.optString("id")
        return writer.equals(vault.api.session.userId, ignoreCase = true)
    }

    /* All that is known of the contents of a file that doesn't open here. */
    private fun length(file: NodeView): ShutFile = JSONObject(file.rawJson).getJSONObject("currentVersion")
        .let { ShutFile(it.getInt("contentSuite").toUInt(), it.optString("ciphertextSize").toULongOrNull()) }

    /*
     * What each file's bytes are, by this account's own word alone: whoever can edit a file can write any fingerprint into its
     * record. Those that need their envelopes for it are read back together.
     */
    private fun printsOf(files: List<Opened>, check: () -> Unit): List<String?> {
        fun key(file: Opened) = file.node.currentVersion!!.id to file.metadata.attributes.photoMark
        for (file in files.filter { PHOTO in it.metadata.attributes && key(it) !in prints }.whole()) {
            check()
            prints[key(file)] = vault.ownPhoto(file)?.fingerprint?.let(list::keyed) ?: NONE
        }
        return files.map { file -> prints[key(file)]?.takeIf { it != NONE } ?: list.read(file.node.currentVersion!!.id) }
    }

    /*
     * The file, if its bytes are the photo's: read from HushOS once, and what they are is kept. One in the Trash too, or a photo
     * they threw away would come back. NoAnswer where that can't be told now.
     */
    private fun sameBytes(file: Opened, reading: Reading, reads: Reads, check: () -> Unit): Copy? {
        val copy = file.here()
        val print = reads.prints[copy.versionId] ?: run {
            if (!mayRead() || !photoReadFits(reads.bytes, reading.size.toULong())) throw Unread()
            // Only one that would count is worth fetching.
            val word = reads.word(copy) ?: throw NoAnswer()
            if (!word.placed || word.state !in listOf("there", "trashed")) return null
            fetched(file, copy, reading.size, reads, check).also { reads.prints[copy.versionId] = it; compared++ }
        }
        return copy.takeIf { print == reading.read.fingerprint }
    }

    /* NONE for one HushOS hasn't got whole: the photo goes up, for a copy nobody can read is none. */
    private fun fetched(file: Opened, copy: Copy, size: Long, reads: Reads, check: () -> Unit): String {
        val hash = MessageDigest.getInstance("SHA-256")
        var came = 0L
        try {
            // The phone may leave its Wi-Fi in the middle of a file.
            vault.readThrough(file, copy.versionId, before = { if (!mayRead()) throw Unread() }) {
                check()
                // Counted before it can break off: most often it is the phone that stops HushOS, and nothing is written then.
                if (came == 0L && it.size < size) list.breaks(copy.versionId)
                came += it.size
                reads.bytes += it.size.toULong()
                hash.update(it)
            }
        } catch (error: Unread) {
            throw error
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            when {
                endsBackup(error) -> throw error
                // A piece came whole and isn't of the file. Kept as what this version holds, or it would be read again at every look
                // and those behind it never.
                error is CoreException -> return NONE.also { list.keepRead(copy.versionId, it) }
                // The server's own word, or its store's, that there are no bytes.
                error is NotFound && error.said || error is ApiError && error.status in listOf(404, 409) -> return NONE.also { empty += copy.versionId }
                // Anything else says nothing of the copy: no network, half an answer, a phone that is full, a family that was closed.
                else -> throw NoAnswer()
            }
        }
        return list.keyed(base64urlEncode(hash.digest())).also { list.keepRead(copy.versionId, it) }
    }

    /* The same as `ask` in a folder that is closed, too: the month's question about its photos says so (`recheck`). */
    private fun answers(copies: Set<Copy>, check: () -> Unit) = try { ask(copies, check) } catch (_: NotFound) { emptyMap() }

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
            } catch (error: NotFound) {
                // Not the server's own words: a hotel's sign-in page, say.
                if (error.said) throw error else break
            } catch (error: ApiError) {
                // Too many questions this minute, or a server that is down: the next look asks again.
                if (error.status == 429 || error.status >= 500) break else throw error
            }
            said += asked.zip(answers)
        }
        return said
    }

    /*
     * Whether the family folder is closed to this person, by the family as the server has it now; null when that can't be told.
     * Not by the folders this phone knows: it goes on knowing one that was deleted (`familyAreas`).
     */
    private fun closed(): Boolean? {
        val group = family() ?: return null
        return try {
            val listed = vault.families.list().firstOrNull { it.id.equals(group, ignoreCase = true) }
            // A list can leave a family out by mistake; only its own answer says that the person isn't in it.
                ?: return if (vault.families.notMember(group)) true else null
            when (val state = vault.families.sync(listed)) {
                is FamilyState.Accepted -> state.view.areas.none { it.workspaceId.equals(place.space, ignoreCase = true) }
                FamilyState.Wiped -> true
                else -> null
            }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (endsBackup(error)) throw error
            null
        }
    }

    /* Where the tree has the file; null when it hasn't, or has a newer row of it, or of a folder above it, that doesn't open, or its row can't be read back. */
    private fun stands(copy: Copy): PhotoStands? {
        if (vault.unplaced(place.space, copy.id) || vault.nodes.unread(place.space, copy.id) != null) return null
        val file = vault.nodes.row(place.space, copy.id) ?: return null
        return PhotoStands(inFolder(file), file.node.currentVersion?.id.equals(copy.versionId, ignoreCase = true), mine(try { file.node.whole() } catch (_: RowUnread) { return null }))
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

    private fun hashed(from: InputStream, inParts: Boolean, check: () -> Unit): Triple<String, Long, ByteArray?> {
        val hash = MessageDigest.getInstance("SHA-256")
        val part = MessageDigest.getInstance("SHA-256")
        val parts = ByteArrayOutputStream()
        val piece = ByteArray(1 shl 20)
        var size = 0L
        while (true) {
            check()
            val read = from.read(piece)
            if (read < 0) break
            hash.update(piece, 0, read)
            if (inParts) {
                val first = minOf(read.toLong(), PART_BYTES - size % PART_BYTES).toInt()
                part.update(piece, 0, first)
                if ((size + first) % PART_BYTES == 0L) parts.write(part.digest())
                part.update(piece, first, read - first)
            }
            size += read
        }
        if (size % PART_BYTES != 0L || size == 0L) parts.write(part.digest())
        return Triple(base64urlEncode(hash.digest()), size, parts.toByteArray().takeIf { inParts })
    }
}

/* The session is over, or the server asks for a newer app: no look gets further, and the person has to hear of it. */
internal fun endsBackup(error: Exception) = error is NotAuthenticated || error is SessionEnded || error is ApiError && error.status == 426 || error is GroupsApiError && error.outdated

/* HushOS couldn't be asked now. */
private class NoAnswer : Exception()

/* A file that may not be read from HushOS now, or not in this look any more. */
private class Unread : Exception()

/*
 * What one look asks HushOS, and what it reads from there to compare it. The server is asked about `files` a question at a time, as
 * they come up: about one at a time they would use up what it answers in a minute, and about all of them when only a few are read,
 * too. Once a question went unanswered it is asked nothing more: a photo that waits for one answer has left out what else could be
 * compared with it, so an answer that came later in the same look would send it.
 */
private class Reads(private val answers: (Set<Copy>) -> Map<Copy, CopySaid>) {
    val said = HashMap<Copy, CopySaid>()
    /* What the files read in this look hold, by version; NONE for one that can't be read. */
    val prints = HashMap<String, String>()
    var bytes = 0uL
    var files: List<Copy> = emptyList()
    private var next = 0
    var unanswered = false
        private set

    fun ask(copies: Set<Copy>) {
        if (unanswered || copies.isEmpty()) return
        said += answers(copies)
        unanswered = copies.any { it !in said }
    }

    fun word(copy: Copy): CopySaid? {
        while (copy !in said && !unanswered && next < files.size) {
            val asked = files.subList(next, minOf(next + 200, files.size))
            next += asked.size
            ask(asked.toSet())
        }
        return said[copy]
    }
}

/* No fingerprint: of a file whose record doesn't say what its bytes are, and of one that can't be read whole. */
private const val NONE = ""
/* Of a part as the core seals it (`ContentLayout.chunkBytes`). */
internal const val PART_BYTES = 8L shl 20
internal const val MONTH_MS = 30L * 24 * 60 * 60_000
