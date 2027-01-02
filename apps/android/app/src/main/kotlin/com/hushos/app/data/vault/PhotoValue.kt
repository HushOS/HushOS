package com.hushos.app.data.vault

import com.hushos.app.data.transfers.FileLocalSource
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.SaveAbortFate
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.RowUnread
import com.hushos.app.data.drive.wellFormed
import com.hushos.core.CoreException
import com.hushos.core.LocalSource
import com.hushos.core.MetadataContext
import com.hushos.core.NodeMetadata
import com.hushos.core.OpenedPhoto
import com.hushos.core.PhotoContext
import com.hushos.core.PhotoDetails
import com.hushos.core.PhotoKind
import com.hushos.core.PhotoOwner
import com.hushos.core.PhotoSpot
import com.hushos.core.PhotoTaken
import com.hushos.core.RunControl
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.WaitingPhoto
import com.hushos.core.metadataOpen
import com.hushos.core.photoAttribute
import com.hushos.core.photoCopied
import com.hushos.core.photoOpen
import com.hushos.core.photoSeal
import com.hushos.core.photoUnread
import com.hushos.core.toolWatchdogMillis
import java.nio.ByteBuffer
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject

/*
 * The sealed `photo` value of a file's record (docs/photos-design.md 5.2): what its bytes say of themselves, so that every
 * device can sort, place and compare files without fetching them. Every new file has one, a photo or not: if only photos
 * did, the server could tell which files they are.
 *
 * A file from an older app, or one a tool replaced, has none that opens. That is normal, and means that nothing is known of it.
 */

/* The bytes sent weren't those read for the value: the upload is begun again, and its value says "not known". */
internal class SourceChanged : Exception("The file changed while it was uploading.")

/* One reading of a source, each byte once and in order, hashed on the way. */
internal class HashingReader(private val from: Plain.Reader) : Plain.Reader {
    private val hash = MessageDigest.getInstance("SHA-256")

    override fun read(offset: Long, into: ByteArray) {
        from.read(offset, into)
        hash.update(into)
    }

    /* Every one of the `size` bytes, for their hash alone. */
    fun readThrough(size: Long) {
        val whole = ByteArray(1 shl 20)
        var at = 0L
        while (at < size) {
            val left = size - at
            val piece = if (left < whole.size) ByteArray(left.toInt()) else whole
            read(at, piece)
            at += piece.size
        }
    }

    /* The SHA-256 of what was read, as a record has it. Asked once: it ends the hash. */
    fun fingerprint(): String = base64urlEncode(hash.digest())

    override fun close() = from.close()
}

/* Bytes held in memory, read by range as a file's are. */
private class HeldBytes(private val bytes: ByteArray) : LocalSource {
    override fun size(): ULong = bytes.size.toULong()
    override fun readAt(offset: ULong, length: ULong): ByteArray {
        val from = offset.coerceAtMost(bytes.size.toULong()).toInt()
        return bytes.copyOfRange(from, from + length.coerceAtMost((bytes.size - from).toULong()).toInt())
    }
}

/* Bytes that lie elsewhere, a few of them at a time: what says when and where a video was taken is a small part of it. */
private class ReadBytes(private val plain: Plain) : LocalSource, java.io.Closeable {
    private val reader = plain.open()
    override fun size(): ULong = plain.size.toULong()
    override fun readAt(offset: ULong, length: ULong): ByteArray {
        val from = offset.coerceAtMost(size())
        return ByteArray(length.coerceAtMost(size() - from).toInt()).also { if (it.isNotEmpty()) synchronized(reader) { reader.read(from.toLong(), it) } }
    }
    override fun close() = reader.close()
}

/*
 * What `plain`'s own bytes say, their hash included, read once before anything is sealed: the record goes out at begin, before
 * a byte is encrypted. As they are sent they are hashed again, and an upload whose hash differs is begun afresh (SourceChanged).
 * A stream comes once, so only its kind is known; so of a file that can't be read, whose upload says why.
 * `copied`: what this account's own value said of the original, for a copy of the same bytes in another drive. `hash`: of its
 * bytes where the caller has it, for a long video isn't read for that twice.
 */
internal fun photoRead(plain: Plain, name: String, mime: String?, copied: PhotoDetails? = null, hash: String? = null): PhotoDetails {
    val given = wellFormed(name)
    val type = mime?.let(::wellFormed)
    val read = readWhole(plain, given, type, photoUnread(given, type), hash)
    return if (copied != null) photoCopied(read, copied) else read
}

private fun readWhole(plain: Plain, name: String, mime: String?, unread: PhotoDetails, known: String?): PhotoDetails {
    val bytes: LocalSource = when (plain) {
        is Plain.OnDisk -> FileLocalSource(plain.file)
        is Plain.InMemory -> HeldBytes(plain.bytes)
        is Plain.Streamed -> return unread
        is Plain.Elsewhere, is Plain.Nameless -> ReadBytes(plain)
    }
    val hash = known ?: try {
        HashingReader(plain.open()).use { it.readThrough(plain.size); it.fingerprint() }
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        return unread
    }
    // A picture or a video that can't be read has its hash all the same.
    val control = RunControl(toolWatchdogMillis(), null)
    return try { com.hushos.core.photoRead(name, mime, bytes, control) } catch (error: Exception) { error.rethrowIfCancelled(); unread } finally {
        control.finish()
        (bytes as? ReadBytes)?.close()
    }.copy(fingerprint = hash)
}

/*
 * The value for a new object, under its content key and marked as this account's own. Without the account's key (the phone
 * locked again meanwhile) it is nobody's: it says the same, and never counts as a match. No upload fails for it.
 */
internal fun Vault.photoValue(details: PhotoDetails, contentKey: ByteArray, workspaceId: String, objectId: String): String =
    photoSeal(details, contentKey, PhotoContext(workspaceId, objectId), photoOwner())

/* The same under the key of `upload`'s file, which stays in the core. */
internal fun Vault.photoValue(details: PhotoDetails, upload: com.hushos.core.UploadSealer): String = upload.photoValue(details, photoOwner())

/* What the record of a photo on its way says of it, of this account's own (`waitingPhotoOpen`). */
internal fun Vault.saidOf(photo: WaitingPhoto): PhotoDetails? = photo.metadata.attributes[PHOTO]?.let { value ->
    (photoOpen(value, photo.content.key, PhotoContext(photo.content.workspaceId, photo.content.objectId), photoOwner() ?: return null) as? OpenedPhoto.Open)?.takeIf { it.own }?.details
}

private fun Vault.photoOwner(): PhotoOwner? =
    try { PhotoOwner(api.session.userId, unlockAccount()) } catch (error: Exception) { error.rethrowIfCancelled(); null }

/*
 * What `item`'s value says of its current version, when this account sealed exactly that itself; null for anything else: none
 * (an older app's upload), a value of other bytes, or somebody else's. Whoever may write to a file could have written anything
 * into theirs.
 */
internal fun Vault.ownPhoto(item: Opened): PhotoDetails? {
    val opened = try {
        if (PHOTO !in item.metadata.attributes) return null
        // Read back once, for the value and the version. A new name given meanwhile says nothing against either.
        val row = inFull(item, content = true)
        val value = sealedPhoto(row) ?: return null
        val content = openVersion(row).content
        photoOpen(value, content.key, PhotoContext(item.node.workspaceId, content.objectId), photoOwner() ?: return null)
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        return null
    }
    return (opened as? OpenedPhoto.Open)?.takeIf { it.own }?.details
}

/*
 * Whether `item`'s record says when or where its photo was taken and `said`, of the bytes that are to replace it, doesn't:
 * "Remove details". The value of a version that went without its record doesn't open; the one owed to it says the same of the
 * photo. Where neither opens (an older app's save), it is for any photo or video that has neither.
 */
internal fun Vault.takesOut(said: PhotoDetails, item: Opened): Boolean {
    if (PHOTO !in item.metadata.attributes) return false
    val owed = owedPhotos.to(item.node.workspaceId, item.id).firstOrNull { it.versionId == item.node.currentVersion?.id }?.value
    val old = try {
        val row = inFull(item, content = true)
        val content = openVersion(row).content
        listOfNotNull(sealedPhoto(row), owed).firstNotNullOfOrNull {
            (photoOpen(it, content.key, PhotoContext(item.node.workspaceId, content.objectId), null) as? OpenedPhoto.Open)?.details
        }
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        null
    } ?: return (said.kind == PhotoKind.PICTURE || said.kind == PhotoKind.VIDEO) && !said.hasPlace && !said.hasTime
    return old.hasPlace && old.place != said.place || old.hasTime && old.taken != said.taken
}

private val PhotoDetails.hasPlace get() = place is PhotoSpot.At
private val PhotoDetails.hasTime get() = taken != PhotoTaken.Unknown && taken != PhotoTaken.None

/*
 * What a tool's new version is owed where it may land without its record, since the phone couldn't tell right then whose
 * signatures count, or the server leaves it: the value, sealed for that version. Until then the record has that of the bytes before.
 * `upload`: whose version it is. `refused`: the server itself refused each completion of it, and only the upload may still be there.
 */
internal data class OwedPhoto(val workspaceId: String, val nodeId: String, val versionId: String, val value: String, val at: Long,
                              val upload: String? = null, val refused: Boolean = false) {
    fun of(workspaceId: String, nodeId: String) = this.workspaceId.equals(workspaceId, ignoreCase = true) && this.nodeId.equals(nodeId, ignoreCase = true)

    companion object {
        /* The most files noted at once. */
        const val FILES = 100
        /* Noted before its version lands, so another version found this soon may only be the one before. */
        const val LANDS_WITHIN_MS = 10 * 60_000L
        /* What can't be sealed for this long, whatever the reason, isn't tried any more: its file is gone, say, or its family. */
        const val GIVEN_UP_MS = 30 * 24 * 60 * 60_000L
    }
}

/* Kept with the account's other documents: a wipe takes them, and nothing is kept after one. */
internal class OwedPhotos(private val vault: Vault) {
    private val key = "photo-owed:${vault.api.session.userId}"
    /* The clock they are given up by (tests move it). */
    @Volatile var clock: () -> Long = System::currentTimeMillis

    fun all(): List<OwedPhoto> = read(vault.mirror.document(key))

    /* What is owed to the versions of one file. */
    fun to(workspaceId: String, nodeId: String): List<OwedPhoto> = all().filter { it.of(workspaceId, nodeId) }

    /*
     * What is owed to the version before stays: this one may never land. Refused while as many other files as are noted wait for
     * theirs: each note may be the only word on its file's photo, so none makes room.
     */
    fun add(photo: OwedPhoto) = change { owed ->
        val others = owed.filterNot { it.of(photo.workspaceId, photo.nodeId) }
        check(others.distinctBy { it.workspaceId.lowercase() to it.nodeId.lowercase() }.size < OwedPhoto.FILES) { "The notes are full." }
        owed.filterNot { it.of(photo.workspaceId, photo.nodeId) && it.versionId == photo.versionId } + photo
    }
    fun drop(photo: OwedPhoto) = change { it - photo }
    /* These notes are over: their save never landed, or another took its place. One that can't be dropped goes with a later sync. */
    fun forget(workspaceId: String, nodeId: String, versions: Set<String>) {
        fun over(one: OwedPhoto) = one.of(workspaceId, nodeId) && one.versionId in versions
        try {
            if (all().any(::over)) change { owed -> owed.filterNot(::over) }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
        }
    }

    fun refused(upload: String) = ended(upload) { it.copy(refused = true) }
    /* The server let go of the upload, or has none after it refused it: its version never lands. */
    fun aborted(upload: String, fate: SaveAbortFate) = when (fate) {
        SaveAbortFate.ABORTED -> ended(upload) { null }
        SaveAbortFate.GONE, SaveAbortFate.DENIED -> ended(upload) { it.takeUnless(OwedPhoto::refused) }
        else -> Unit
    }
    private fun ended(upload: String, to: (OwedPhoto) -> OwedPhoto?) {
        try {
            if (all().any { it.upload == upload }) change { owed -> owed.mapNotNull { if (it.upload == upload) to(it) else it } }
        } catch (error: Exception) {
            error.rethrowIfCancelled()
        }
    }

    private fun read(json: String?): List<OwedPhoto> = json?.let {
        val rows = JSONArray(it)
        (0 until rows.length()).map(rows::getJSONObject).map { row ->
            OwedPhoto(row.getString("space"), row.getString("node"), row.getString("version"), row.getString("value"), row.optLong("at"),
                if (row.has("upload")) row.getString("upload") else null, row.optBoolean("refused"))
        }
    }.orEmpty()

    /* Read and written in one step: the app, its jobs and the Files app's provider each have a vault. */
    private fun change(to: (List<OwedPhoto>) -> List<OwedPhoto>) {
        try {
            vault.mirror.changeDocument(key) { kept ->
                JSONArray(to(read(kept)).map {
                    JSONObject().put("space", it.workspaceId).put("node", it.nodeId).put("version", it.versionId).put("value", it.value).put("at", it.at)
                        .put("upload", it.upload).put("refused", if (it.refused) true else null)
                }).toString()
            }
        } catch (_: NotAuthenticated) {
            // The account left: nothing of it is kept.
        }
    }
}

/* With `value` for the one there was, which was of other bytes or another object. */
internal fun Map<String, String>.withPhoto(value: String): Map<String, String> = filterKeys { it != PHOTO } + (PHOTO to value)

internal val PHOTO by lazy { photoAttribute() }

/* What tells one photo value from another: half of its SHA-256. */
internal data class PhotoMark(private val a: Long, private val b: Long) {
    companion object {
        fun of(value: String): PhotoMark = ByteBuffer.wrap(MessageDigest.getInstance("SHA-256").digest(value.toByteArray())).run { PhotoMark(getLong(), getLong()) }
    }
}

/*
 * A file's attributes as its row holds them: its photo value is most of what a row weighs and is asked for seldom, so here is
 * only its mark, and the value stays in the row's sealed record (`sealedPhoto`). The attribute is there, but it has no value:
 * going through them throws, so a record can't be sealed from this and lose it (`wholeMetadata`).
 */
private class WithoutPhoto(val others: Map<String, String>, val mark: PhotoMark) : Map<String, String> {
    private class LeftOut : IllegalStateException("The photo value isn't in the row.")
    private object Photo : Map.Entry<String, String> {
        override val key get() = PHOTO
        override val value: String get() = throw LeftOut()
    }

    override val size get() = others.size + 1
    override val keys get() = others.keys + PHOTO
    override val entries: Set<Map.Entry<String, String>> get() = others.entries + Photo
    override val values: Collection<String> get() = throw LeftOut()
    override fun isEmpty() = false
    override fun containsKey(key: String) = key == PHOTO || others.containsKey(key)
    override fun containsValue(value: String): Boolean = throw LeftOut()
    /* No value either, but nothing thrown: another map compared with this one asks here. */
    override fun get(key: String): String? = if (key == PHOTO) "(left out)" else others[key]
    override fun equals(other: Any?) = other is WithoutPhoto && mark == other.mark && others == other.others
    override fun hashCode() = 31 * others.hashCode() + mark.hashCode()
    override fun toString() = "${others.keys} and a photo value"
}

internal fun Map<String, String>.withoutPhoto(): Map<String, String> =
    if (this is WithoutPhoto) this else this[PHOTO]?.let { WithoutPhoto(filterKeys { key -> key != PHOTO }.ifEmpty { emptyMap() }, PhotoMark.of(it)) } ?: this

/* Null without a photo value. */
internal val Map<String, String>.photoMark: PhotoMark? get() = if (this is WithoutPhoto) mark else this[PHOTO]?.let(PhotoMark::of)

/*
 * `item`'s metadata with its photo value in it, out of its sealed record: what a record is sealed again from. Throws RowUnread
 * where that can't be read just now, or no longer is the one the row was opened from: never taken for a file without one.
 */
internal fun Vault.wholeMetadata(item: Opened): NodeMetadata {
    val held = item.metadata.attributes as? WithoutPhoto ?: return item.metadata
    val row = inFull(item)
    val key = nodes.key(row) ?: throw RowUnread()
    val value = try {
        metadataOpen(MetadataContext(row.node.workspaceId, row.id, row.node.metadataVersion), key, base64urlDecode(row.node.metadataEnvelope)).attributes[PHOTO]
    } catch (error: CoreException) {
        throw RowUnread(error)
    }
    if (value == null || PhotoMark.of(value) != held.mark) throw RowUnread()
    return item.metadata.copy(attributes = held.others.withPhoto(value))
}

/*
 * What `node`'s own record says, where it came with one: the core leaves the photo value out where a long name takes its room, and
 * another device's record may have come with the answer. A row would name a value that can't be read back.
 */
internal fun NodeMetadata.asSealedIn(node: NodeView, key: ByteArray): NodeMetadata {
    // The device's own row, put back as it was, keeps its mark without reading its record; a folder's row has the value itself.
    if (node.isFolder || !node.sealed.atHand) return this
    return try {
        metadataOpen(MetadataContext(node.workspaceId, node.id, node.metadataVersion), key, base64urlDecode(node.metadataEnvelope))
    } catch (_: CoreException) {
        // Not this row's key: no such row is kept.
        this
    }
}

/* `item`'s photo value; null when it has none. Throws as `wholeMetadata`. */
internal fun Vault.sealedPhoto(item: Opened): String? = wholeMetadata(item).attributes[PHOTO]

/* An upload some earlier write left, let go of at the server (`Reservations.settleAll`): what was owed for its photo goes with it. */
internal fun Vault.settleUpload(uploadId: String, workspaceId: String): Reservations.Abort = api.abortUpload(uploadId, workspaceId).also {
    if (it == Reservations.Abort.RELEASED) owedPhotos.aborted(uploadId, SaveAbortFate.ABORTED)
    if (it == Reservations.Abort.GONE) owedPhotos.aborted(uploadId, SaveAbortFate.GONE)
}
