package com.hushos.app.data.drive

import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.vault.SessionEnded
import com.hushos.core.Content
import com.hushos.core.CopyCard
import com.hushos.core.CopyCardOpening
import com.hushos.core.CopyPlace
import com.hushos.core.CoreException
import com.hushos.core.FetchException
import com.hushos.core.KeptFileKey
import com.hushos.core.KeptFileKeyOpening
import com.hushos.core.KeptFileKeyRenewal
import com.hushos.core.KeptListOpening
import com.hushos.core.LocalSource
import com.hushos.core.RunControl
import com.hushos.core.SettingsKeyEnvelope
import com.hushos.core.VersionReader
import com.hushos.core.chunkDecrypt
import com.hushos.core.chunkEncrypt
import com.hushos.core.chunkLength
import com.hushos.core.chunkRange
import com.hushos.core.contentLayout
import com.hushos.core.contentNew
import com.hushos.core.copyMatches
import com.hushos.core.keptFileKeyCreate
import com.hushos.core.keptFileKeyOpen
import com.hushos.core.keptFileKeyRenew
import com.hushos.core.thumbnailDecrypt
import com.hushos.core.thumbnailRange
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.channels.FileChannel
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.FileTime

/*
 * Kept files as they lie on this phone, sealed (docs/phone-lock-design.md, section 3): `kept/kept-key`, `kept/list`, `kept/going`
 * while something is being deleted, and for each file an `object` and a `card` in a folder of its drive, item and version. The core seals and opens; this reads, writes,
 * and decides what may be deleted. The iPhone's twin is HushOSKit's KeptStore.swift: what one does, the other does.
 *
 * Every question has three answers: there, not there, can't tell. Only "not there" lets anything be begun anew, and nothing is
 * deleted on "can't tell".
 */
internal sealed interface KeptPresence<out T> {
    data class There<T>(val value: T) : KeptPresence<T>
    data object None : KeptPresence<Nothing>
    data class CannotTell(val doubt: KeptDoubt) : KeptPresence<Nothing>
}

internal enum class KeptDoubt {
    /* A later HushOS wrote it. */
    NEWER,
    /* The core refused its bytes. */
    DAMAGED,
    /* The account key was changed since: the settings key's envelope is to be asked of the server. */
    NEEDS_SETTINGS_KEY,
    /* No key or list, and yet there are cards. */
    MISSING,
    /* The disk didn't answer: asked again later, never taken for damage. */
    UNREADABLE,
}

/* Its words may be said beside a file that couldn't be kept. */
internal class KeptUnsure(val doubt: KeptDoubt) : IOException(if (doubt == KeptDoubt.NEWER) "Update HushOS to keep files here." else "This phone couldn’t save the copy. Try again.")

/* One kept version: the family it is kept as (none for this account's own and a share's), its drive, item and version. Ids alone, lowercase. */
data class KeptPlace private constructor(val groupId: String?, val workspaceId: String, val nodeId: String, val versionId: String) {
    /* The item, whichever version: what tells two entries or two folders apart. */
    data class Item(val groupId: String?, val workspaceId: String, val nodeId: String)
    val item get() = Item(groupId, workspaceId, nodeId)
    val core get() = CopyPlace(workspaceId, nodeId, versionId)
    /* Whether `entry` is this item's: one kept before its drive was recorded is, as everywhere (Offline.Key.names). */
    fun names(entry: Offline.Entry): Boolean = item(entry)?.let { it == item } ?: (groupId == null && entry.family == null && nodeId == entry.id.lowercase())

    companion object {
        /* Null for an id that isn't one: a server picks them, and one that were a path would reach another copy. */
        fun of(workspace: String, node: String, version: String, family: String? = null): KeptPlace? {
            val ids = listOfNotNull(workspace, node, version, family).map { it.lowercase() }
            return if (ids.all(FamilyRecords::valid)) KeptPlace(family?.lowercase(), ids[0], ids[1], ids[2]) else null
        }
        fun of(entry: Offline.Entry): KeptPlace? = entry.workspaceId?.let { of(it, entry.id, entry.versionId, entry.family?.groupId) }
        fun item(entry: Offline.Entry): Item? = entry.workspaceId?.let { Item(entry.family?.groupId?.lowercase(), it.lowercase(), entry.id.lowercase()) }
    }
}

/* What the sealed list holds. */
internal data class KeptList(
    val entries: List<Offline.Entry> = emptyList(),
    val folders: List<Offline.Folder> = emptyList(),
    val failures: List<KeepFailure> = emptyList(),
) {
    fun bytes(): ByteArray = JSONObject().put("version", VERSION).put("entries", JSONArray(entries.map(Offline::json))).put("folders", JSONArray(folders.map(Offline::json)))
        .put("failures", JSONArray(failures.map(Offline::json)))
        .toString().toByteArray()

    companion object {
        /* To be raised with every field added: a build that doesn't know the field would write the list again without it. */
        const val VERSION = 1

        /* Throws for anything it can't read whole: part of a list is not the list. */
        fun of(bytes: ByteArray): KeptList {
            val json = JSONObject(String(bytes))
            if (json.getInt("version") > VERSION) throw KeptUnsure(KeptDoubt.NEWER)
            fun <T> all(name: String, one: (JSONObject) -> T): List<T> = json.getJSONArray(name).let { array -> (0 until array.length()).map { one(array.getJSONObject(it)) } }
            return KeptList(all("entries", Offline::entry), all("folders", Offline::folder), all("failures", Offline::failure))
        }
    }
}

/*
 * `within`: runs what it is given while the account is still this phone's (Reservations.whileAccount), and says whether it did:
 * a job or a start that outlives a sign-out writes and deletes nothing, since what is there by then may be the next account's.
 * `step`: tests; called before each thing done to the disk, by name. One that throws leaves the disk as a stop there would.
 */
internal class KeptStore(private val root: File, private val userId: String, internal val within: (() -> Unit) -> Boolean = { it(); true }, private val room: () -> Long = { root.usableSpace }, internal val step: (String) -> Unit = {}) {
    companion object {
        /* Under filesDir; the account's (KeptOwed). */
        const val DIR = "kept"
        const val FAMILY = "family"
        const val KEY = "kept-key"
        const val LIST = "list"
        const val GOING = "going"
        const val OBJECT = "object"
        const val CARD = "card"
        const val PART = ".part"
        /* A file being sealed here (`seal`): its key is nowhere but in memory, so nothing goes on from what a stop left of it. */
        const val SEALING = "$OBJECT-here$PART"
        /*
         * How long an object that didn't come down whole is kept, from the last byte written to it, so that its keep goes on
         * where it was cut off, however late: a phone may be without Wi-Fi for weeks. It takes room nobody sees, so not for ever,
         * and only a day where the phone has little left: a keep that is still going on has written to it since.
         */
        const val PART_DAYS = 30L
        const val PART_DAYS_FULL = 1L
        const val LITTLE_ROOM = 1024L * 1024 * 1024

        private fun isPart(name: String) = name.startsWith(OBJECT) && name.endsWith(PART)

        /*
         * How many pieces of an object that is coming down are here to go on from. The last of them has to open: a stop may
         * leave a length on the disk without the bytes. The rest is read once it is whole (`place`). The object's last piece has
         * the thumbnail behind it, so it is here only when nothing is missing.
         */
        fun pieces(part: File, content: Content): ULong {
            val layout = contentLayout(content.suite, content.plaintextSize, content.thumbnailBytes)
            val source = KeptFileSource(part)
            var pieces = if (source.size() == layout.ciphertextSize) layout.chunkCount
                else minOf(source.size() / (layout.chunkBytes + layout.tagBytes), layout.chunkCount - 1uL)
            while (pieces > 0uL) {
                val range = chunkRange(content.suite, content.plaintextSize, content.thumbnailBytes, pieces - 1uL)
                try {
                    chunkDecrypt(content, pieces - 1uL, source.readAt(range.start, range.end - range.start + 1uL)).fill(0)
                    return pieces
                } catch (_: CoreException.Sealed) { pieces-- }
            }
            return 0uL
        }

        /* Every piece opened, from the disk; and the thumbnail, which nothing on the phone could make up for later. */
        fun whole(copy: Copy, control: RunControl) {
            copy.reader(control).use { reader ->
                var at = 0uL
                do {
                    val piece = reader.readAt(at, 1uL shl 20)
                    at += piece.size.toULong()
                    if (piece.isEmpty() && at != reader.size()) throw KeptUnsure(KeptDoubt.UNREADABLE)
                } while (at < reader.size())
            }
            copy.checkEmpty()
            val content = copy.card.content
            if (content.thumbnailBytes == 0u) return
            val range = thumbnailRange(content.suite, content.plaintextSize, content.thumbnailBytes)
            thumbnailDecrypt(content, KeptFileSource(copy.objectFile).readAt(range.start, range.end - range.start + 1uL))
        }
    }

    /*
     * One change of what is kept, whole. The viewers, the families' checks and a sign-out wait for the same lock, so it is held
     * for one file at a time. Nothing is put beside what the last account left (KeptOwed).
     */
    private fun <T> locked(body: () -> T): T {
        var result: Result<T>? = null
        held { result = runCatching { if (KeptOwed.stands(root.absoluteFile.parentFile!!)) throw KeptUnsure(KeptDoubt.UNREADABLE) else body() } }
        return (result ?: throw SessionEnded()).getOrThrow()
    }

    /* `within` for what changes something kept: the copies' lock is had first, as everywhere (FamilyCopies.LOCK). */
    fun held(body: () -> Unit): Boolean = synchronized(FamilyCopies.LOCK) { within(body) }

    fun folder(place: KeptPlace): File {
        val drives = if (place.groupId == null) File(root, "drives") else File(File(root, FAMILY), place.groupId)
        return File(File(File(drives, place.workspaceId), place.nodeId), place.versionId)
    }

    // The kept key

    /* The kept key, without a connection. None: neither it nor a card is here, and one may be made (`makeKey`). */
    fun openKey(accountKey: ByteArray): KeptPresence<KeptFileKey> = when (val file = read(File(root, KEY))) {
        is KeptPresence.CannotTell -> file
        KeptPresence.None -> if (hasCards()) KeptPresence.CannotTell(KeptDoubt.MISSING) else KeptPresence.None
        is KeptPresence.There -> try {
            when (val opening = keptFileKeyOpen(userId, accountKey, file.value)) {
                is KeptFileKeyOpening.Opened -> KeptPresence.There(opening.key)
                KeptFileKeyOpening.NeedsSettingsKey -> KeptPresence.CannotTell(KeptDoubt.NEEDS_SETTINGS_KEY)
                KeptFileKeyOpening.DoesNotOpen -> KeptPresence.CannotTell(KeptDoubt.DAMAGED)
                KeptFileKeyOpening.Newer -> KeptPresence.CannotTell(KeptDoubt.NEWER)
            }
        } catch (_: CoreException) { KeptPresence.CannotTell(KeptDoubt.DAMAGED) }
    }

    /*
     * The kept key, made where there is none: `served` is the settings key's envelope as the server has just given it, never the
     * one this process holds. Two threads can both find none, so it looks again under the lock. One that doesn't open is
     * replaced only once the last card is gone.
     */
    fun makeKey(accountKey: ByteArray, served: SettingsKeyEnvelope): KeptFileKey = locked {
        when (val answer = openKey(accountKey)) {
            is KeptPresence.There -> return@locked answer.value
            KeptPresence.None -> {}
            is KeptPresence.CannotTell -> if (answer.doubt != KeptDoubt.DAMAGED || hasCards()) throw KeptUnsure(answer.doubt)
        }
        store(keptFileKeyCreate(userId, accountKey, served).file, accountKey)
    }

    /* The same key with the settings key's envelope as it is now, after NEEDS_SETTINGS_KEY and when this phone changes the account key. */
    fun renewKey(accountKey: ByteArray, served: SettingsKeyEnvelope): KeptFileKey = locked {
        when (val file = read(File(root, KEY))) {
            KeptPresence.None -> throw KeptUnsure(KeptDoubt.MISSING)
            is KeptPresence.CannotTell -> throw KeptUnsure(file.doubt)
            is KeptPresence.There -> when (val renewal = keptFileKeyRenew(userId, accountKey, served, file.value)) {
                is KeptFileKeyRenewal.Renewed -> store(renewal.sealed.file, accountKey)
                // As one that doesn't open at all (`makeKey`): with the last card gone it opened nothing any more.
                KeptFileKeyRenewal.DoesNotOpen -> if (hasCards()) throw KeptUnsure(KeptDoubt.DAMAGED) else store(keptFileKeyCreate(userId, accountKey, served).file, accountKey)
                KeptFileKeyRenewal.Newer -> throw KeptUnsure(KeptDoubt.NEWER)
            }
        }
    }

    /* Nothing is sealed under a key that hasn't come back from the disk. */
    private fun store(file: ByteArray, accountKey: ByteArray): KeptFileKey {
        write(file, KEY)
        return (openKey(accountKey) as? KeptPresence.There)?.value ?: throw KeptUnsure(KeptDoubt.UNREADABLE)
    }

    // The list

    fun openList(key: KeptFileKey): KeptPresence<KeptList> = when (val sealed = read(File(root, LIST))) {
        is KeptPresence.CannotTell -> sealed
        // An empty list is begun only where there is no card either; otherwise `recover` puts it together again.
        KeptPresence.None -> if (hasCards()) KeptPresence.CannotTell(KeptDoubt.MISSING) else KeptPresence.None
        is KeptPresence.There -> try {
            when (val opening = key.openList(sealed.value)) {
                is KeptListOpening.Opened -> KeptPresence.There(KeptList.of(opening.contents))
                KeptListOpening.Newer -> KeptPresence.CannotTell(KeptDoubt.NEWER)
            }
        } catch (_: CoreException) { KeptPresence.CannotTell(KeptDoubt.DAMAGED) } catch (_: JSONException) { KeptPresence.CannotTell(KeptDoubt.DAMAGED) }
            catch (error: KeptUnsure) { KeptPresence.CannotTell(error.doubt) }
    }

    /* The list's file as this store last saw it open: opened again only once it is another, or each of many files would read all of it. */
    private var listThere: Any? = null
    private fun listNow(): Any? = try { Files.readAttributes(File(root, LIST).toPath(), BasicFileAttributes::class.java).let { Triple(it.fileKey(), it.lastModifiedTime(), it.size()) } } catch (_: IOException) { null }

    /* The list to go on from: refused wherever writing one would lose what is there. */
    private fun current(key: KeptFileKey): KeptList = when (val answer = openList(key)) {
        is KeptPresence.There -> answer.value
        KeptPresence.None -> KeptList()
        // As the key: once the last card is gone there is nothing it could still say.
        is KeptPresence.CannotTell -> if (answer.doubt == KeptDoubt.DAMAGED && !hasCards()) KeptList() else throw KeptUnsure(answer.doubt)
    }

    private fun save(list: KeptList, key: KeptFileKey) = write(key.sealList(list.bytes()), LIST)

    /* One change of the list, read and written under the lock: the list as it is now. */
    fun change(key: KeptFileKey, body: (KeptList) -> KeptList): KeptList = locked {
        val before = current(key)
        body(before).also { if (it != before) save(it, key) }
    }

    /*
     * The lists in clear (`old`, null for none) go into the sealed one, and only then away (`drop`). There is no sealed list
     * before this, so one that is there holds them: what was removed from it since never comes back out of them. One that can't
     * be told is `recover`'s, and they stay until it is.
     */
    fun begin(key: KeptFileKey, old: () -> KeptList?, drop: () -> Unit) = locked {
        if (openList(key) == KeptPresence.None) save(old() ?: KeptList(), key)
        if (openList(key) !is KeptPresence.There) return@locked
        step("drop the old lists")
        drop()
    }

    // One file

    /*
     * Where the object's bytes are written as they come. Its name says which object it is and how long, so what an earlier try
     * left is gone on from only where it is this very one: its pieces are the server's own, and fit no other.
     */
    private fun part(place: KeptPlace, content: Content, here: Boolean = false): File {
        if (here) return File(folder(place), SEALING)
        // The server picks it, and here it is part of a path.
        if (!FamilyRecords.valid(content.objectId)) throw KeptUnsure(KeptDoubt.DAMAGED)
        val size = contentLayout(content.suite, content.plaintextSize, content.thumbnailBytes).ciphertextSize
        return File(folder(place), "$OBJECT-${content.objectId.lowercase()}-$size$PART")
    }

    /*
     * The same, ready to be written to. What a download that isn't under way left of another version goes: nobody will ask for
     * the rest. Sealing (`here`) touches no other part than its own.
     */
    fun partial(place: KeptPlace, content: Content, here: Boolean = false, coming: (KeptPlace) -> Boolean = { false }): File = locked {
        val part = part(place, content, here)
        if (!here) for (it in versions(place)) if (it == place || !coming(it)) dropParts(it) { name -> name != part.name && name != SEALING }
        makeFolder(folder(place))
        part
    }

    /* What was left unfinished of `mine`, whose keep was given up. Never what is on its way in now: another keep of the same file, or its sealing. */
    fun dropUnfinished(mine: (KeptPlace) -> Boolean, coming: (KeptPlace) -> Boolean) = locked {
        for (place in places()) if (mine(place) && !coming(place)) dropParts(place)
    }

    private fun dropParts(place: KeptPlace, which: (String) -> Boolean = { true }) {
        val folder = folder(place)
        for (name in names(folder)) if (isPart(name) && which(name)) delete(File(folder, name))
        prune(folder)
    }

    class Copy(val objectFile: File, val card: CopyCard) {
        /*
         * The readers of a kept file are wiped at sign-out and at lock, as an archive's are: one that outlives them still holds
         * the file's content key in memory.
         */
        fun reader(control: RunControl? = null): VersionReader = VersionReader.overFile(KeptFileSource(objectFile), card.content, control)

        /* A file with nothing in it is sealed too, and its reader, asked for nothing, would open nothing. */
        fun checkEmpty() {
            val content = card.content
            if (content.plaintextSize != 0uL) return
            val range = chunkRange(content.suite, 0uL, content.thumbnailBytes, 0uL)
            chunkDecrypt(content, 0uL, KeptFileSource(objectFile).readAt(range.start, range.end - range.start + 1uL))
        }
    }

    /*
     * A kept file by its card: the object is there, whole by its length, and its first and last piece open. None: no card,
     * so nothing is kept there. Damage in the middle is found where it is read (`whole`, or the reader).
     */
    fun open(place: KeptPlace, key: KeptFileKey): KeptPresence<Copy> {
        val folder = folder(place)
        val sealed = when (val card = read(File(folder, CARD))) {
            KeptPresence.None -> return KeptPresence.None
            is KeptPresence.CannotTell -> return card
            is KeptPresence.There -> card.value
        }
        return try {
            when (val card = key.openCard(place.core, sealed)) {
                CopyCardOpening.Newer -> KeptPresence.CannotTell(KeptDoubt.NEWER)
                is CopyCardOpening.Opened -> {
                    val copy = Copy(File(folder, OBJECT), card.card)
                    when (val there = exists(copy.objectFile)) {
                        KeptPresence.None -> KeptPresence.CannotTell(KeptDoubt.DAMAGED)
                        is KeptPresence.CannotTell -> there
                        is KeptPresence.There -> copy.reader().use { reader ->
                            reader.readAt(0uL, 1uL)
                            if (reader.size() > 1uL) reader.readAt(reader.size() - 1uL, 1uL)
                            copy.checkEmpty()
                            KeptPresence.There(copy)
                        }
                    }
                }
            }
        } catch (_: CoreException.Sealed) {
            KeptPresence.CannotTell(KeptDoubt.DAMAGED)
        } catch (_: Exception) {
            // The core says "sealed" only of bytes that are wrong: this is a read that failed.
            KeptPresence.CannotTell(KeptDoubt.UNREADABLE)
        }
    }

    /*
     * The object that came down (`partial`) and its card, put in their place. Flushed and read back whole before anything here
     * is touched, then renamed, the object first, so there is never a card without it. Not kept yet: that is `record`.
     *
     * A version already here gives way where it is the same object, whose bytes fit either card, wherever this stops. One
     * sealed as another object stays if it reads whole, and only gives way if it doesn't: between its removal and the renames
     * there would be nothing. One a later HushOS made stays.
     *
     * `check` throws where it may not be kept any more (its family was let go of while it came down). `reading`: what reads the
     * object back, `whole` unless there is something to compare it with.
     */
    fun place(card: CopyCard, place: KeptPlace, key: KeptFileKey, control: RunControl, reading: (Copy) -> Unit = { whole(it, control) }, check: () -> Unit = {}): Copy {
        val folder = folder(place)
        val made = part(place, card.content, card.sealedHere)
        val sealed = key.sealCard(place.core, card)
        flush(made)
        reading(Copy(made, card))
        return locked {
            check()
            // Of this very version too, if its removal was cut short: that isn't this copy's any more.
            finish(key)
            when (val here = open(place, key)) {
                is KeptPresence.There -> if (here.value.card.content.objectId != card.content.objectId) {
                    val stays = try { whole(here.value, control); true } catch (_: CoreException.Sealed) { false }
                    if (stays) { delete(made); return@locked here.value }
                    clear(place)
                }
                KeptPresence.None -> {}
                is KeptPresence.CannotTell -> if (here.doubt == KeptDoubt.DAMAGED) clear(place) else throw KeptUnsure(here.doubt)
            }
            // The list is there before the first card: a card with no list beside it says that one was lost.
            if (listThere == null || listThere != listNow()) {
                if (openList(key) !is KeptPresence.There) save(current(key), key)
                listThere = listNow()
            }
            val cardMade = File(folder, CARD + PART)
            step("write card")
            cardMade.writeBytes(sealed)
            flush(cardMade)
            move(made, File(folder, OBJECT))
            move(cardMade, File(folder, CARD))
            flushFolders(folder)
            (open(place, key) as? KeptPresence.There)?.value ?: throw KeptUnsure(KeptDoubt.UNREADABLE)
        }
    }

    // Files that were readable

    /*
     * A file an earlier HushOS kept readable, sealed here and put in its place beside it: written, read back from the disk and
     * compared with it, byte for byte. A pair that is there is this file's from a run that was stopped, and is compared too, or it
     * came from the server whole. False where there is no room, or a later HushOS has this version. Kept as sealed once `mark` says
     * so. `wanted`: whether the list still names it as readable; removed, kept anew or replaced meanwhile, this copy is for nobody.
     */
    fun seal(entry: Offline.Entry, source: ReadableSource, key: KeptFileKey, control: RunControl, wanted: () -> Boolean): Boolean {
        val place = KeptPlace.of(entry) ?: return false
        fun same(copy: Copy): Boolean = copy.reader(control).use { copyMatches(it, source, control) }
        when (val here = open(place, key)) {
            is KeptPresence.There -> {
                if (!here.value.card.sealedHere || same(here.value)) return true
                discard(place, key)
            }
            KeptPresence.None -> {}
            is KeptPresence.CannotTell -> when (here.doubt) {
                KeptDoubt.DAMAGED -> discard(place, key)
                KeptDoubt.NEWER -> return false
                else -> throw KeptUnsure(here.doubt)
            }
        }
        val size = source.size()
        val content = contentNew(place.workspaceId, size, 0u)
        val part = partial(place, content, here = true)
        try {
            if (room() < size.toLong() + KeptReadable.SPARE_ROOM) {
                locked { dropParts(place) { it == SEALING } }
                return false
            }
            fun write(work: () -> Unit) { if (!within(work)) throw SessionEnded() }
            write { part.writeBytes(ByteArray(0)) }
            val layout = contentLayout(content.suite, size, 0u)
            FileOutputStream(part).use { out ->
                for (index in 0uL until layout.chunkCount) {
                    val plain = source.piece(index * layout.chunkBytes, chunkLength(size, index))
                    val sealed = try { chunkEncrypt(content, index, plain) } finally { plain.fill(0) }
                    write { out.write(sealed) }
                }
            }
            step("compare")
            place(CopyCard(content, entry.name, entry.mime, null, sealedHere = true), place, key, control,
                reading = { if (!same(it)) throw KeptUnsure(KeptDoubt.DAMAGED) }, check = { if (!wanted()) throw KeptUnsure(KeptDoubt.MISSING) })
            return true
        } catch (error: Exception) {
            try { locked { dropParts(place) { it == SEALING } } } catch (_: IOException) {}
            throw error
        }
    }

    /* Those that `seal` put in their place, kept as sealed from now on, in one write of the list. Only an entry of that very version that is still there. */
    fun mark(entries: List<Offline.Entry>, key: KeptFileKey) = locked {
        val sealed = entries.mapNotNullTo(HashSet()) { KeptPlace.of(it) }
        finish(key)
        change(key) { list -> list.copy(entries = list.entries.map { entry -> if (!entry.sealed && KeptPlace.of(entry)?.let { it in sealed && hasCard(it) } == true) entry.copy(sealed = true) else entry }) }
        Unit
    }

    /*
     * The file is kept: named in the list, and an older version of it goes. `change`: what else is said of it in the same write
     * (its failure cleared). Stopped before the list names it, the next start deletes the older one and finds this one by its card.
     */
    fun record(entry: Offline.Entry, key: KeptFileKey, change: (KeptList) -> KeptList = { it }) = locked {
        val place = KeptPlace.of(entry) ?: throw KeptUnsure(KeptDoubt.DAMAGED)
        finish(key)
        when (val here = open(place, key)) {
            is KeptPresence.There -> {}
            KeptPresence.None -> throw KeptUnsure(KeptDoubt.MISSING)
            is KeptPresence.CannotTell -> throw KeptUnsure(here.doubt)
        }
        // One a later HushOS sealed isn't this version's to delete, nor is a newer one, put in its place and about to be recorded.
        // One of the same moment may be newer: it stays until the item's next keep.
        val at = made(place)
        send(versions(place).filter { it != place && open(it, key) != KeptPresence.CannotTell(KeptDoubt.NEWER) && made(it) < at })
        change(key) { list -> change(list.copy(entries = list.entries.filterNot(place::names) + entry.copy(sealed = true))) }
        finish(key)
    }

    /* When its card was put there. */
    private fun made(place: KeptPlace): FileTime = written(File(folder(place), CARD))

    private fun written(file: File): FileTime = try { Files.getLastModifiedTime(file.toPath()) }
        catch (_: NoSuchFileException) { FileTime.fromMillis(0) } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }

    /*
     * The person's own Remove: this file goes, whichever versions of it are here, without any of them having to open, and
     * without a key or a list that can be read. The list is then put right once it can be.
     */
    fun remove(items: Collection<KeptPlace>, key: KeptFileKey?) = locked {
        send(items.flatMap { versions(it) + it })
        for (item in items) for (place in versions(item)) dropParts(place)
        settle(key)
    }

    /* These very versions and no other of their files, on the same terms. */
    fun removeVersions(places: Collection<KeptPlace>, key: KeptFileKey?) = locked {
        send(places)
        settle(key)
    }

    private fun settle(key: KeptFileKey?) { if (key == null || openList(key) is KeptPresence.CannotTell) going().forEach(::clear) else finish(key) }

    fun remove(item: KeptPlace, key: KeptFileKey?) = remove(listOf(item), key)

    /*
     * Every version here of an item, whatever the list says: a stop may have left one before the list named it, and the entry still
     * names a readable file. Without a drive, as for one kept before that was recorded, those of every drive.
     */
    fun pairs(item: Offline.Key): List<KeptPlace> {
        val drives = item.workspaceId?.let(::listOf) ?: if (item.groupId == null) ids(File(root, "drives")) else emptyList()
        return drives.mapNotNull { KeptPlace.of(it, item.id, item.id, item.groupId) }.flatMap(::versions).filter(::hasCard)
    }

    /*
     * One version that was put in its place and is not to be kept after all: another of the same file stays. Not where it is the
     * last whole copy of a file the list has: a change of the list that failed (`record`) may have sent the version it names, and
     * then this one is what brings the file back, at the next keep or start. `readable`: whether an entry still to be sealed has its file.
     */
    fun drop(place: KeptPlace, key: KeptFileKey, readable: (Offline.Entry) -> Boolean) = locked { if (!isLast(place, key, readable)) discard(place, key) }

    private fun isLast(place: KeptPlace, key: KeptFileKey, readable: (Offline.Entry) -> Boolean): Boolean {
        // One that can't be told says nothing of what is kept: it throws, and nothing goes.
        val entry = current(key).entries.firstOrNull(place::names) ?: return false
        if (!entry.sealed) return !readable(entry)
        val named = KeptPlace.of(entry)
        return named == null || named == place || named in going() || open(named, key).let { it == KeptPresence.None || it == KeptPresence.CannotTell(KeptDoubt.DAMAGED) }
    }

    private fun discard(place: KeptPlace, key: KeptFileKey) = locked {
        send(listOf(place))
        finish(key)
    }

    /*
     * What `going` names goes, without a key or a list: a removal that a stop cut short must not leave a card that then holds up
     * the key's replacement. It stays written down until the list is put right (`finish`).
     */
    fun finishRemovals() = locked { going().forEach(::clear) }

    /* Whether this version is here, by its card. */
    fun has(place: KeptPlace): Boolean = hasCard(place)

    // A start

    data class Recovered(
        /* Files the list had lost, or named in a version that isn't here: in it again. */
        val adopted: List<KeptPlace> = emptyList(),
        /* Here, and "Can't be opened here" (or NEWER): kept as they are until the person removes them. */
        val unopened: Map<KeptPlace, KeptDoubt> = emptyMap(),
    )

    /*
     * What a stop left is finished or thrown away, and the list put right by the cards. Every start's, before anything is kept.
     * `coming`: a file on its way in now, whose parts are its own. `leaving`: a family or folder being removed, whose files are
     * that removal's to delete and never come back. Nothing is touched while the list can't be told, but for one that is
     * missing or damaged: that is put together again from the cards that open. A damaged one only once a card has opened, which
     * says that the key is the right one.
     *
     * The lock is held for one file at a time, so a keep, a Remove or a sign-out may land between two. What was seen of the
     * files is then only what to look at again: what the list takes back is decided at the end, by the list and the cards as
     * they are there. A lost list is begun without those in clear, should there be any: what was removed since is still on them.
     */
    fun recover(key: KeptFileKey, coming: (KeptPlace) -> Boolean = { false }, leaving: (groupId: String, workspaceId: String) -> Boolean = { _, _ -> false }): Recovered {
        fun removing(place: KeptPlace) = place.groupId != null && leaving(place.groupId, place.workspaceId)
        fun lost(answer: KeptPresence<KeptList>): Boolean = when (answer) {
            is KeptPresence.CannotTell -> (answer.doubt == KeptDoubt.DAMAGED || answer.doubt == KeptDoubt.MISSING).also { if (!it) throw KeptUnsure(answer.doubt) }
            else -> false
        }
        locked {
            val answer = openList(key)
            if (answer is KeptPresence.CannotTell) going().forEach(::clear) else finish(key)
            lost(answer)
            for (name in names(root)) if (name in listOf(KEY + PART, LIST + PART, GOING + PART)) delete(File(root, name))
        }
        val oldest = FileTime.fromMillis(System.currentTimeMillis() - (if (room() < LITTLE_ROOM) PART_DAYS_FULL else PART_DAYS) * 86_400_000)
        val unopened = mutableMapOf<KeptPlace, KeptDoubt>()
        val pairs = mutableListOf<Triple<KeptPlace, CopyCard, FileTime>>()
        for (place in places()) {
            step("next")
            locked {
                if (removing(place)) return@locked
                val folder = folder(place)
                val names = names(folder)
                if (!coming(place)) {
                    if (CARD + PART in names) delete(File(folder, CARD + PART))
                    if (SEALING in names) delete(File(folder, SEALING))
                    // Its card, and the key in it, never came or is gone: nothing can open it.
                    if (OBJECT in names && CARD !in names) delete(File(folder, OBJECT))
                }
                when (val here = open(place, key)) {
                    KeptPresence.None -> {}
                    is KeptPresence.CannotTell -> unopened[place] = here.doubt
                    is KeptPresence.There -> pairs += Triple(place, here.value.card, made(place))
                }
                // An unfinished object is gone on from, but not for ever, and not where the file is here already.
                if (!coming(place)) for (name in names) if (isPart(name) && name != SEALING && (pairs.lastOrNull()?.first == place || written(File(folder, name)) < oldest)) delete(File(folder, name))
                if (!coming(place)) prune(folder)
            }
        }
        step("next")
        return locked { takeBack(key, pairs.filterNot { removing(it.first) }, unopened, ::lost) }
    }

    /* The end of a start's check: `pairs` as they were seen, each asked again before the list takes it. */
    private fun takeBack(key: KeptFileKey, pairs: List<Triple<KeptPlace, CopyCard, FileTime>>, unopened: Map<KeptPlace, KeptDoubt>, lost: (KeptPresence<KeptList>) -> Boolean): Recovered {
        val answer = openList(key)
        val lost = lost(answer)
        val list = if (lost) KeptList() else current(key)
        val entries = list.entries.toMutableList()
        val known = HashMap<KeptPlace.Item, Int>()
        // By their id alone: kept before their drive was recorded (KeptPlace.names).
        val loose = HashMap<String, Int>()
        entries.forEachIndexed { index, entry ->
            val item = KeptPlace.item(entry)
            if (item != null) known[item] = index else if (entry.family == null) loose[entry.id.lowercase()] = index
        }
        val adopted = mutableListOf<KeptPlace>()
        // The newest first: of two versions the list knows nothing of, that one is taken. The other stays until the item's next keep.
        for ((place, card, at) in pairs.sortedByDescending { it.third }) {
            val index = known[place.item] ?: if (place.groupId == null) loose.remove(place.nodeId) else null
            val earlier = index?.let(entries::get)
            val named = earlier?.let(KeptPlace::of)
            // Removed since, or put there anew by a keep that says so itself.
            if (named == place || made(place) != at) continue
            // The version the list names is here, or can't be told: it stays the kept one.
            if (named != null && open(named, key).let { it is KeptPresence.There || (it is KeptPresence.CannotTell && it.doubt != KeptDoubt.DAMAGED) }) continue
            val entry = Offline.Entry(place.nodeId, card.name, place.versionId, card.content.plaintextSize.toLong(), card.mime, earlier?.keptAt ?: at.toInstant().toString(),
                place.workspaceId, earlier?.via, earlier?.family ?: place.groupId?.let { Offline.Family(it, null) }, earlier?.seq ?: 0, sealed = true)
            known[place.item] = index ?: entries.size
            if (index != null) entries[index] = entry else entries += entry
            adopted += place
        }
        if (answer == KeptPresence.CannotTell(KeptDoubt.DAMAGED) && adopted.isEmpty() && hasCards()) throw KeptUnsure(KeptDoubt.DAMAGED)
        if (lost || adopted.isNotEmpty()) save(list.copy(entries = entries), key)
        if (lost) finish(key)
        return Recovered(adopted, unopened.filterKeys(::hasCard))
    }

    // Deleting

    /*
     * What is meant to go, in `going`: ids alone and in clear, as the folders' names are, so that it can be read without a key
     * and whatever becomes of the list. One that isn't whole names nothing, and one id that isn't an id makes it so. It has no
     * version: a shape this build can't read names nothing either, and whoever changes the shape has to keep it so.
     */
    private fun going(): List<KeptPlace> = when (val file = read(File(root, GOING))) {
        KeptPresence.None -> emptyList()
        is KeptPresence.CannotTell -> throw KeptUnsure(file.doubt)
        is KeptPresence.There -> try {
            JSONArray(String(file.value)).let { all -> (0 until all.length()).map(all::getJSONObject) }.map {
                KeptPlace.of(it.getString("workspaceId"), it.getString("nodeId"), it.getString("versionId"), if (it.isNull("groupId")) null else it.getString("groupId")) ?: throw JSONException("no place")
            }
        } catch (_: JSONException) { emptyList() }
    }

    /* Written down as meant to go, before the first of it is deleted: a removal cut short would otherwise look like a file the list has lost, and come back. */
    private fun send(places: Collection<KeptPlace>) {
        if (places.isEmpty()) return
        write(JSONArray((going() + places).distinct().map {
            JSONObject().put("groupId", it.groupId ?: JSONObject.NULL).put("workspaceId", it.workspaceId).put("nodeId", it.nodeId).put("versionId", it.versionId)
        }).toString().toByteArray(), GOING)
    }

    /*
     * What is meant to go does, before anything else is done here. It is written down until the list no longer names it either,
     * so a list that can't be told throws. Then it is emptied before it is deleted: a folder's names may not be on disk yet
     * when a delete returns, and were `going` to come back with its ids, it would take a file kept since.
     *
     * An entry whose file isn't sealed yet says nothing of a pair, and none here says anything of it: it stays.
     */
    private fun finish(key: KeptFileKey) {
        val going = going()
        if (going.isEmpty()) { if (exists(File(root, GOING)) != KeptPresence.None) delete(File(root, GOING)); return }
        going.forEach(::clear)
        val list = current(key)
        val gone = going.filter { versions(it).none(::hasCard) }.mapTo(HashSet()) { it.item }
        val left = list.entries.filter { !it.sealed || KeptPlace.item(it) !in gone }
        if (left.size < list.entries.size) save(list.copy(entries = left), key)
        write("[]".toByteArray(), GOING)
        delete(File(root, GOING))
        flushFolder(root)
    }

    /* A pair gone, the card first: without it the object is nothing, and a start throws it away. Not what is unfinished: that isn't kept yet. */
    private fun clear(place: KeptPlace) {
        val folder = folder(place)
        delete(File(folder, CARD))
        delete(File(folder, OBJECT))
        prune(folder)
    }

    private fun delete(file: File) {
        step("delete ${file.name}")
        try { Files.deleteIfExists(file.toPath()) } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }
    }

    /* A folder with nothing in it, and those above it that this empties. */
    private fun prune(folder: File) {
        var at: File = folder
        while (at != root) {
            try { Files.deleteIfExists(at.toPath()) } catch (_: DirectoryNotEmptyException) { return } catch (_: IOException) { return }
            at = at.parentFile ?: return
        }
    }

    // The disk

    private fun makeFolder(folder: File) {
        try { Files.createDirectories(folder.toPath()) } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }
    }

    /* Only a file that isn't there is None: every other failure is a disk that didn't answer. */
    private fun read(file: File): KeptPresence<ByteArray> = try { KeptPresence.There(Files.readAllBytes(file.toPath())) }
        catch (_: NoSuchFileException) { KeptPresence.None } catch (_: IOException) { KeptPresence.CannotTell(KeptDoubt.UNREADABLE) }

    private fun exists(file: File): KeptPresence<Unit> = try { Files.size(file.toPath()); KeptPresence.There(Unit) }
        catch (_: NoSuchFileException) { KeptPresence.None } catch (_: IOException) { KeptPresence.CannotTell(KeptDoubt.UNREADABLE) }

    private fun names(folder: File): List<String> = try { Files.newDirectoryStream(folder.toPath()).use { all -> all.map { it.fileName.toString() } } }
        catch (_: NoSuchFileException) { emptyList() } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }
        catch (_: java.nio.file.DirectoryIteratorException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }

    private fun ids(folder: File) = names(folder).filter(FamilyRecords::valid)

    /* Every version's folder here, whatever is in it. */
    private fun places(): List<KeptPlace> {
        fun drives(folder: File, groupId: String?) = ids(folder).flatMap { workspace ->
            ids(File(folder, workspace)).flatMap { node -> ids(File(File(folder, workspace), node)).mapNotNull { KeptPlace.of(workspace, node, it, groupId) } }
        }
        val families = File(root, FAMILY)
        return drives(File(root, "drives"), null) + ids(families).flatMap { drives(File(families, it), it) }
    }

    private fun versions(item: KeptPlace): List<KeptPlace> = ids(folder(item).parentFile!!).mapNotNull { KeptPlace.of(item.workspaceId, item.nodeId, it, item.groupId) }

    private fun hasCard(place: KeptPlace) = exists(File(folder(place), CARD)) != KeptPresence.None

    /* Whether any card is here, of whatever file. A folder that can't be listed may hold one. */
    private fun hasCards(): Boolean = try { places().any(::hasCard) } catch (_: KeptUnsure) { true }

    /* Every version that is here, by its card, without a key and whether or not it opens; none that is being deleted. */
    fun here(): List<KeptPlace> = locked { places().filter(::hasCard) - going().toSet() }

    /* Written beside, flushed and moved over, so the file is the old one or the new one, and on disk when this returns. */
    private fun write(bytes: ByteArray, name: String) {
        makeFolder(root)
        val made = File(root, name + PART)
        step("write $name")
        try { FileOutputStream(made).use { it.write(bytes) } } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }
        flush(made)
        move(made, File(root, name))
        flushFolder(root)
    }

    private fun move(from: File, to: File) {
        step("move ${to.name}")
        try { Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE) } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }
    }

    private fun flush(file: File) {
        try { FileChannel.open(file.toPath(), StandardOpenOption.WRITE).use { it.force(true) } } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }
    }

    /*
     * A folder's names, so a rename holds through a power loss. Android won't open a folder as a file at all (SaveRunJournal), so
     * there a rename or a delete may reach the disk after this returns: nothing here may count on more than their order.
     */
    private fun flushFolder(folder: File) {
        val channel = try { FileChannel.open(folder.toPath(), StandardOpenOption.READ) } catch (error: IOException) {
            if (error.message.orEmpty().let { "EISDIR" in it || "Is a directory" in it }) return
            throw KeptUnsure(KeptDoubt.UNREADABLE)
        }
        try { channel.use { it.force(true) } } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }
    }

    private fun flushFolders(folder: File) {
        var at: File = folder
        while (true) {
            flushFolder(at)
            if (at == root) return
            at = at.parentFile ?: return
        }
    }
}

/* A kept object by range, for the core's reader. A length that can't be had is no length: the core would call the file damaged for it. */
internal class KeptFileSource(private val file: File) : LocalSource {
    private val length: Long = try { Files.size(file.toPath()) } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }

    override fun size(): ULong = length.toULong()

    override fun readAt(offset: ULong, length: ULong): ByteArray = try {
        RandomAccessFile(file, "r").use { open ->
            open.seek(offset.toLong())
            ByteArray(length.toInt()).also(open::readFully)
        }
    } catch (_: IOException) { throw FetchException.Failed("This kept file couldn’t be read.") }
}
