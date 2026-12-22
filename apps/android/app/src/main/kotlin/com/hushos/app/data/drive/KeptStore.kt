package com.hushos.app.data.drive

import com.hushos.app.data.families.FamilyRecords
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
import java.time.Instant

/*
 * Kept files as they lie on this phone, sealed (docs/phone-lock-design.md, section 3): `kept/kept-key`, `kept/list`, and for
 * each file an `object` and a `card` in a folder of its drive, item and version. The core seals and opens; this reads, writes,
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

internal class KeptUnsure(val doubt: KeptDoubt) : IOException("What is kept can't be told: $doubt")

/* One kept version: the family it is kept as (none for this account's own and a share's), its drive, item and version. Ids alone, lowercase. */
internal data class KeptPlace private constructor(val groupId: String?, val workspaceId: String, val nodeId: String, val versionId: String) {
    /* The item, whichever version: what tells two entries or two folders apart. */
    data class Item(val groupId: String?, val workspaceId: String, val nodeId: String)
    val item get() = Item(groupId, workspaceId, nodeId)
    val core get() = CopyPlace(workspaceId, nodeId, versionId)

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
    /*
     * What is meant to go, written before the first of it is deleted. A start finishes these and no others: a removal stopped
     * half way would otherwise look like a file the list has lost, and come back.
     */
    val going: List<KeptPlace> = emptyList(),
) {
    fun bytes(): ByteArray = JSONObject().put("entries", JSONArray(entries.map(Offline::json))).put("folders", JSONArray(folders.map(Offline::json)))
        .put("failures", JSONArray(failures.map(Offline::json)))
        .put("going", JSONArray(going.map { JSONObject().put("group", it.groupId ?: JSONObject.NULL).put("workspace", it.workspaceId).put("node", it.nodeId).put("version", it.versionId) }))
        .toString().toByteArray()

    companion object {
        /* Throws for anything it can't read whole: part of a list is not the list. */
        fun of(bytes: ByteArray): KeptList {
            val json = JSONObject(String(bytes))
            fun <T> all(name: String, one: (JSONObject) -> T): List<T> = json.getJSONArray(name).let { array -> (0 until array.length()).map { one(array.getJSONObject(it)) } }
            return KeptList(all("entries", Offline::entry), all("folders", Offline::folder), all("failures", Offline::failure), all("going") {
                KeptPlace.of(it.getString("workspace"), it.getString("node"), it.getString("version"), if (it.isNull("group")) null else it.getString("group")) ?: throw JSONException("no place")
            })
        }
    }
}

/* `step`: tests; called before each thing done to the disk, by name. One that throws leaves the disk as a stop there would. */
internal class KeptStore(private val root: File, private val userId: String, private val step: (String) -> Unit = {}) {
    companion object {
        /* Under filesDir; the account's (AccountStore.ACCOUNT_FILES). */
        const val DIR = "kept"
        const val KEY = "kept-key"
        const val LIST = "list"
        const val OBJECT = "object"
        const val CARD = "card"
        const val PART = ".part"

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
            val content = copy.card.content
            if (content.thumbnailBytes == 0u) return
            val range = thumbnailRange(content.suite, content.plaintextSize, content.thumbnailBytes)
            thumbnailDecrypt(content, KeptFileSource(copy.objectFile).readAt(range.start, range.end - range.start + 1uL))
        }
    }

    private val lock get() = FamilyCopies.LOCK

    fun folder(place: KeptPlace): File {
        val drives = if (place.groupId == null) File(root, "drives") else File(File(root, "family"), place.groupId)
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
    fun makeKey(accountKey: ByteArray, served: SettingsKeyEnvelope): KeptFileKey = synchronized(lock) {
        when (val answer = openKey(accountKey)) {
            is KeptPresence.There -> return answer.value
            KeptPresence.None -> {}
            is KeptPresence.CannotTell -> if (answer.doubt != KeptDoubt.DAMAGED || hasCards()) throw KeptUnsure(answer.doubt)
        }
        store(keptFileKeyCreate(userId, accountKey, served).file, accountKey)
    }

    /* The same key with the settings key's envelope as it is now, after NEEDS_SETTINGS_KEY and when this phone changes the account key. */
    fun renewKey(accountKey: ByteArray, served: SettingsKeyEnvelope): KeptFileKey = synchronized(lock) {
        when (val file = read(File(root, KEY))) {
            KeptPresence.None -> throw KeptUnsure(KeptDoubt.MISSING)
            is KeptPresence.CannotTell -> throw KeptUnsure(file.doubt)
            is KeptPresence.There -> when (val renewal = keptFileKeyRenew(userId, accountKey, served, file.value)) {
                is KeptFileKeyRenewal.Renewed -> store(renewal.sealed.file, accountKey)
                KeptFileKeyRenewal.DoesNotOpen -> throw KeptUnsure(KeptDoubt.DAMAGED)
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
    }

    /* The list to go on from: refused wherever writing one would lose what is there. */
    private fun current(key: KeptFileKey): KeptList = when (val answer = openList(key)) {
        is KeptPresence.There -> answer.value
        KeptPresence.None -> KeptList()
        // As the key: once the last card is gone there is nothing it could still say.
        is KeptPresence.CannotTell -> if (answer.doubt == KeptDoubt.DAMAGED && !hasCards()) KeptList() else throw KeptUnsure(answer.doubt)
    }

    private fun save(list: KeptList, key: KeptFileKey) = write(key.sealList(list.bytes()), LIST)

    /* One change of the list, read and written under the lock. */
    fun change(key: KeptFileKey, body: (KeptList) -> KeptList) = synchronized(lock) {
        val before = current(key)
        val list = body(before)
        if (list != before) save(list, key)
    }

    // One file

    /* Where the object's bytes are written as they come. */
    fun partial(place: KeptPlace): File = folder(place).let { makeFolder(it); File(it, OBJECT + PART) }

    class Copy(val objectFile: File, val card: CopyCard) {
        fun reader(control: RunControl? = null): VersionReader = VersionReader.overFile(KeptFileSource(objectFile), card.content, control)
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
     * is touched, then renamed, the object first, so there is never a card without it. Not kept yet: that is `record`. A
     * version that is here and opens is left as it is; one that is damaged gives way; one a later HushOS made stays.
     */
    fun place(card: CopyCard, place: KeptPlace, key: KeptFileKey, control: RunControl): Copy {
        val folder = folder(place)
        val made = File(folder, OBJECT + PART)
        val sealed = key.sealCard(place.core, card)
        flush(made)
        whole(Copy(made, card), control)
        return synchronized(lock) {
            // A removal of this very version that was cut short is finished first, and isn't this copy's any more.
            finish(key) { it == place }
            when (val here = open(place, key)) {
                is KeptPresence.There -> { delete(made); return here.value }
                KeptPresence.None -> {}
                is KeptPresence.CannotTell -> if (here.doubt == KeptDoubt.DAMAGED) clear(place) else throw KeptUnsure(here.doubt)
            }
            // The list is there before the first card: a card with no list beside it says that one was lost.
            if (openList(key) !is KeptPresence.There) save(current(key), key)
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

    /*
     * The file is kept: named in the list, and only then does an older version of it go. `change`: what else is said of it in
     * the same write (its failure cleared).
     */
    fun record(entry: Offline.Entry, key: KeptFileKey, change: (KeptList) -> KeptList = { it }) = synchronized(lock) {
        val place = KeptPlace.of(entry) ?: throw KeptUnsure(KeptDoubt.DAMAGED)
        when (val here = open(place, key)) {
            is KeptPresence.There -> {}
            KeptPresence.None -> throw KeptUnsure(KeptDoubt.MISSING)
            is KeptPresence.CannotTell -> throw KeptUnsure(here.doubt)
        }
        // One a later HushOS sealed isn't this version's to delete.
        val older = versions(place).filter { it != place && open(it, key) != KeptPresence.CannotTell(KeptDoubt.NEWER) }
        change(key) { list ->
            change(list.copy(entries = list.entries.filter { KeptPlace.item(it) != place.item } + entry, going = (list.going + older).distinct()))
        }
        finish(key) { it.item == place.item }
    }

    /*
     * The person's own Remove: this file goes, whichever versions of it are here, and without any of them having to open. With
     * no list that can be read there is nowhere to write it down; the card goes first then too, and an object without one is
     * thrown away by the next start.
     */
    fun remove(item: KeptPlace, key: KeptFileKey?) = synchronized(lock) {
        val here = versions(item)
        val before = key?.let { try { current(it) } catch (_: KeptUnsure) { null } }
        if (key == null || before == null) { here.forEach(::clear); return@synchronized }
        val named = before.entries.mapNotNull(KeptPlace::of).filter { it.item == item.item }
        change(key) { list -> list.copy(entries = list.entries.filter { KeptPlace.item(it) != item.item }, going = (list.going + here + named).distinct()) }
        finish(key) { it.item == item.item }
    }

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
     */
    fun recover(key: KeptFileKey, coming: (KeptPlace) -> Boolean = { false }, leaving: (groupId: String, workspaceId: String) -> Boolean = { _, _ -> false }): Recovered = synchronized(lock) {
        val answer = openList(key)
        val damaged = answer == KeptPresence.CannotTell(KeptDoubt.DAMAGED)
        val lost = damaged || answer == KeptPresence.CannotTell(KeptDoubt.MISSING)
        if (answer is KeptPresence.CannotTell && !lost) throw KeptUnsure(answer.doubt)
        if (answer is KeptPresence.There) finish(key) { true }
        val list = if (lost) KeptList() else current(key)
        for (name in names(root)) if (name == KEY + PART || name == LIST + PART) delete(File(root, name))
        val adopted = mutableListOf<KeptPlace>()
        val unopened = mutableMapOf<KeptPlace, KeptDoubt>()
        val pairs = mutableListOf<Triple<KeptPlace, Copy, Long>>()
        for (place in places()) {
            if (place.groupId != null && leaving(place.groupId, place.workspaceId)) continue
            val folder = folder(place)
            val names = names(folder)
            if (!coming(place)) {
                for (name in listOf(OBJECT + PART, CARD + PART)) if (name in names) delete(File(folder, name))
                // Its card, and the key in it, never came or is gone: nothing can open it.
                if (OBJECT in names && CARD !in names) delete(File(folder, OBJECT))
            }
            when (val here = open(place, key)) {
                KeptPresence.None -> if (!coming(place)) prune(folder)
                is KeptPresence.CannotTell -> unopened[place] = here.doubt
                is KeptPresence.There -> pairs += Triple(place, here.value, File(folder, CARD).lastModified())
            }
        }
        if (damaged && pairs.isEmpty() && unopened.isNotEmpty()) throw KeptUnsure(KeptDoubt.DAMAGED)
        val here = pairs.mapTo(HashSet()) { it.first }
        val entries = list.entries.toMutableList()
        val known = HashMap<KeptPlace.Item, Int>()
        entries.forEachIndexed { index, entry -> KeptPlace.item(entry)?.let { known[it] = index } }
        // The newest first: of two versions the list knows nothing of, that one is taken. The other stays until the item's next keep.
        for ((place, copy, at) in pairs.sortedByDescending { it.third }) {
            val index = known[place.item]
            val earlier = index?.let(entries::get)
            // The version the list names is here, or can't be told: it stays the kept one.
            val named = earlier?.let(KeptPlace::of)
            if (named != null && (named in here || (unopened[named] ?: KeptDoubt.DAMAGED) != KeptDoubt.DAMAGED)) continue
            val card = copy.card
            val entry = Offline.Entry(place.nodeId, card.name, place.versionId, card.content.plaintextSize.toLong(), card.mime, earlier?.keptAt ?: Instant.ofEpochMilli(at).toString(),
                place.workspaceId, earlier?.via, earlier?.family ?: place.groupId?.let { Offline.Family(it, null) }, earlier?.seq ?: 0)
            if (index != null) entries[index] = entry else { known[place.item] = entries.size; entries += entry }
            adopted += place
        }
        if (lost || adopted.isNotEmpty()) save(list.copy(entries = entries), key)
        Recovered(adopted, unopened)
    }

    // Deleting

    /* What the list says is to go, deleted; then no longer said. */
    private fun finish(key: KeptFileKey, which: (KeptPlace) -> Boolean) {
        val going = current(key).going.filter(which)
        if (going.isEmpty()) return
        going.forEach(::clear)
        change(key) { list -> list.copy(going = list.going - going.toSet()) }
    }

    /* A pair gone, the card first: without it the object is nothing, and a start throws it away. Never a part on its way in. */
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
        val families = File(root, "family")
        return drives(File(root, "drives"), null) + ids(families).flatMap { drives(File(families, it), it) }
    }

    private fun versions(item: KeptPlace): List<KeptPlace> = ids(folder(item).parentFile!!).mapNotNull { KeptPlace.of(item.workspaceId, item.nodeId, it, item.groupId) }

    /* Whether any card is here, of whatever file. A folder that can't be listed may hold one. */
    private fun hasCards(): Boolean = try { places().any { exists(File(folder(it), CARD)) != KeptPresence.None } } catch (_: KeptUnsure) { true }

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

    /* A folder's names, so a rename holds through a power loss. One this platform won't open as a file at all is as it is (SaveRunJournal). */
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
private class KeptFileSource(private val file: File) : LocalSource {
    private val length: Long = try { Files.size(file.toPath()) } catch (_: IOException) { throw KeptUnsure(KeptDoubt.UNREADABLE) }

    override fun size(): ULong = length.toULong()

    override fun readAt(offset: ULong, length: ULong): ByteArray = try {
        RandomAccessFile(file, "r").use { open ->
            open.seek(offset.toLong())
            ByteArray(length.toInt()).also(open::readFully)
        }
    } catch (_: IOException) { throw FetchException.Failed("This kept file couldn’t be read.") }
}
