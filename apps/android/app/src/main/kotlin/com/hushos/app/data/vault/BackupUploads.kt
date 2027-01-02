package com.hushos.app.data.vault

import android.database.sqlite.SQLiteException
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.UploadSaid
import com.hushos.app.data.drive.IdField
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.UploadBegun
import com.hushos.app.data.drive.UploadToFinish
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.ScopedId
import com.hushos.app.data.drive.attachUploads
import com.hushos.app.data.drive.beginUploads
import com.hushos.app.data.drive.completeUploads
import com.hushos.app.data.drive.newFileMetadata
import com.hushos.app.data.drive.putId
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.families.unanswered
import com.hushos.app.data.photos.Copy
import com.hushos.app.data.photos.PART_BYTES
import com.hushos.app.data.photos.PhotoList
import com.hushos.app.data.photos.PhotoRef
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.core.BackupPlace
import com.hushos.core.BackupRefused
import com.hushos.core.BackupStop
import com.hushos.core.Content
import com.hushos.core.ContentLayout
import com.hushos.core.CoreException
import com.hushos.core.MetadataContext
import com.hushos.core.NodeKind
import com.hushos.core.VersionContext
import com.hushos.core.WaitingPhoto
import com.hushos.core.WaitingPlace
import com.hushos.core.backupBatch
import com.hushos.core.backupNotBegun
import com.hushos.core.backupNotLanded
import com.hushos.core.backupNotRekeyed
import com.hushos.core.LargeBackup
import com.hushos.core.backupTakes
import com.hushos.core.chunkLength
import com.hushos.core.contentLayout
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.contentSuite
import com.hushos.core.historyKeyId
import com.hushos.core.metadataSeal
import com.hushos.core.photoAttribute
import com.hushos.core.randomBytes
import com.hushos.core.uploadAudienceDigest
import com.hushos.core.versionSeal
import com.hushos.core.waitingPhotoOpen
import com.hushos.core.waitingPhotoSeal
import java.io.IOException
import java.time.Instant
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/*
 * Photos on their way to HushOS (docs/photos-design.md 3.3 and 3.9), in three steps: begun many at once, each one's bytes sent,
 * and finished many at once. Only through the batch routes: they alone hold an upload to who the person agreed may open the
 * folder, as it begins and in the moment it would show, and keep one that was refused instead of throwing it away. A server that
 * doesn't know them gets nothing (`BackupStop.SERVER`), never the same files by the single routes.
 *
 * Every photo goes up as a new file. Nothing here can replace, move or delete one.
 */

/*
 * One photo to send. `fingerprint`: what the caller found its bytes to be. With others it isn't sent (`BackupStop.AGAIN`).
 * `large`: it is sent by `holdLarge` and `sendLarge`, which compare every part, so it isn't read whole as it is begun.
 * `source`: of the library it comes from (`PhotoLibrary.picking`).
 */
internal class BackupFile(val plain: Plain, val name: String, val mime: String?, val thumbnail: ByteArray? = null, val fingerprint: String? = null, val large: Boolean = false, val source: String? = null)

/*
 * A photo whose bytes are all at the server: what finishes it, also on another day. `print`: its fingerprint as the phone's list
 * keeps it, or a photo that waits would be sent a second time. `sealed`: its own key and its name, which only this account opens
 * (`waitingPhotoSeal`): what makes a file of the same bytes if the folder's keys change while it waits. `seed`: of `copy`'s id,
 * once it was given new keys, so that a second try is for the same file. `left`: let go of, and the server hasn't said so yet.
 * Nothing finishes it any more, whatever the person chooses since. `choice`: of its folder, as its run began (`PhotoList.choice`).
 * `large`: it is a large video, and only the parts in `etags` are there so far. `source`: of the library it comes from, which the
 * person may take off the list (`PhotoList.onlyFrom`).
 */
internal data class BackupSent(val uploadId: String, val space: String, val folder: String, val copy: Copy, val etags: List<String>, val print: String?,
                               val sealed: String, val seed: String? = null, val left: Boolean = false, val choice: Int = 0, val large: LargeSent? = null,
                               val source: String? = null) {
    fun record(): JSONObject = JSONObject().put("upload", uploadId).put("space", space).put("folder", folder).put("node", copy.id).put("version", copy.versionId)
        .put("etags", JSONArray(etags)).put("print", print).put("sealed", sealed).put("seed", seed).put("left", if (left) true else null).put("choice", choice).put("large", large?.record()).put("source", source)

    companion object {
        fun from(record: JSONObject) = BackupSent(record.getString("upload"), record.getString("space"), record.getString("folder"),
            Copy(record.getString("node"), record.getString("version")), record.getJSONArray("etags").let { all -> List(all.length(), all::getString) },
            if (record.has("print")) record.getString("print") else null, record.getString("sealed"), if (record.has("seed")) record.getString("seed") else null, record.optBoolean("left"), record.optInt("choice"), record.optJSONObject("large")?.let(LargeSent::from),
            if (record.has("source")) record.getString("source") else null)
    }
}

/*
 * What the phone keeps of a large video on its way, beside its row: `parts`, the hash of each and the small picture, sealed
 * (`LargeBackup`), and the photo as it was read (`PhotoFinder.remember`), so that it isn't read whole again to go on with it.
 * `source`: of its library (`PhotoLibrary.source`), since another one can't say that it is gone.
 */
internal data class LargeSent(val parts: String, val photo: PhotoRef, val era: String, val mark: String?, val blanked: Boolean, val size: Long, val source: String) {
    fun record(): JSONObject = JSONObject().put("parts", parts).put("photo", photo.id).put("role", photo.role).put("era", era).put("mark", mark).put("blanked", blanked).put("size", size).put("source", source)

    companion object {
        fun from(record: JSONObject) = LargeSent(record.getString("parts"), PhotoRef(record.getString("photo"), record.getString("role")), record.getString("era"),
            if (record.has("mark")) record.getString("mark") else null, record.getBoolean("blanked"), record.getLong("size"), record.getString("source"))
    }
}

internal sealed interface BackupBegun {
    /* It takes its bytes now (`sendBackup`), or has to be let go of (`dropBackup`): it holds room until one of them. */
    class Ready internal constructor(
        internal val file: BackupFile, internal val space: String, internal val folder: String, internal val copy: Copy, internal val upload: UploadBegun,
        internal val content: Content, internal val layout: ContentLayout,
        /* The hash its bytes have to have as they are sent; null where nobody could read them ahead. */
        val fingerprint: String?,
        internal val sealed: String,
        internal val choice: Int,
    ) : BackupBegun
    data class Stopped(val why: BackupStop) : BackupBegun
}

internal sealed interface BackupEnd {
    data class Landed(val copy: Copy) : BackupEnd
    /* `refused.kept`: it waits at the server whole and on the phone's list, and `finishBackup` is asked again once `why` is over. */
    data class Stopped(val refused: BackupRefused) : BackupEnd
}

/*
 * A request that begins photos, as it goes out, for the case that no answer comes (`dropUnheard`). `files`: as they were asked for.
 */
internal class UnheardBegin(val id: String, val space: String, val folder: String, val files: List<JSONObject>, at: Long) {
    /* When it last went out. */
    var at = at
        private set
    fun goesOut() { at = Reservations.now() }

    fun record(): JSONObject = JSONObject().put("id", id).put("space", space).put("folder", folder).put("files", JSONArray(files)).put("at", at)

    companion object {
        /* As long as the server keeps room for one that gets no bytes (packages/drive/src/server.ts, QUEUED_UPLOAD_TTL_HOURS). */
        const val KEPT_MS = 60 * 60 * 60 * 1000L
        /* For so long after that it may still be under way at the server, and begin what nobody finds there yet: far longer than one takes. */
        const val UNDER_WAY_MS = 15 * 60 * 1000L
        fun from(record: JSONObject) = UnheardBegin(record.getString("id"), record.getString("space"), record.getString("folder"),
            record.getJSONArray("files").let { all -> List(all.length(), all::getJSONObject) }, record.getLong("at"))
    }
}

private class Sealing(val parentId: String, val nodeId: String, val versionId: String, val body: JSONObject, val content: Content, val layout: ContentLayout, val fingerprint: String?, val kept: String)

/*
 * Begins the first of `files` in one folder, as many as one request takes, and answers for each of those in order: what it
 * begins is in the caller's hands before anything more is asked for. `audience`: who may open the folder as the person agreed
 * to it (`BackupDecision.Go`). The folder is taken as this phone has it, so the drive is brought up to date before. `choice`: of
 * that folder, as the caller took it up. `asking`: the word on them (`BackupRun.may`), before each is read for this and right before
 * each request. It throws to stop.
 */
internal fun Vault.beginBackup(place: BackupPlace, audience: List<String>, files: List<BackupFile>, choice: Int = waitingPhotos().choice(place), asking: () -> Unit): List<BackupBegun> {
    val some = files.take(backupBatch(files.map { 1uL }).toInt())
    if (some.isEmpty()) return emptyList()
    val ws = place.space.lowercase()
    val begun = arrayOfNulls<BackupBegun>(some.size)
    try {
        writing {
            val family = backupTarget(ws)
            val parent = item(ws, place.folder) ?: return@writing some.indices.forEach { begun[it] = BackupBegun.Stopped(BackupStop.KEYS) }
            // Nothing is reserved that couldn't be put on record.
            Reservations.requireReadable(context)
            beginSome(some, parent, family, uploadAudienceDigest(audience), choice, begun) { try { asking() } catch (error: Exception) { throw NotAgreed(error) } }
        }
    } catch (error: Exception) {
        // What was begun by then is the caller's, whose next step is stopped.
        if (error is NotAgreed && begun.none { it is BackupBegun.Ready }) throw error.why
        // Nobody hears of these: the next start lets go of them, or an upload before it.
        fun nobodys() {
            for (one in begun) if (one is BackupBegun.Ready) {
                Reservations.idle(one.upload.uploadId)
                if (isFamilyWorkspace(ws)) areaLedger.forgetNodeKey(ws, one.copy.id)
            }
        }
        val why = try { stopsAll(error) } catch (ended: Exception) { nobodys(); throw ended }
        for (at in begun.indices) if (begun[at] == null) begun[at] = BackupBegun.Stopped(why)
    }
    return begun.map { it!! }
}

/* Each answer goes into `begun` as it comes, so none that holds room is lost to what fails after it. */
private fun Vault.beginSome(some: List<BackupFile>, parent: Opened, family: Boolean, digest: String, choice: Int, begun: Array<BackupBegun?>, asking: () -> Unit) {
    val ws = parent.node.workspaceId.lowercase()
    val sealed = arrayOfNulls<Sealing>(some.size)
    try {
        some.forEachIndexed { at, file -> if (!backupTakes(partsOf(file))) begun[at] = BackupBegun.Stopped(BackupStop.TOO_LARGE) }
        if (begun.none { it == null }) return
        val from = if (ws == this.workspaceId.lowercase()) null else api.allocateEpochs(ws, some.size)
        var failure: Exception? = null
        some.forEachIndexed { at, file ->
            if (begun[at] == null) try { asking(); sealed[at] = sealPhoto(file, parent, from?.plus(at.toULong()) ?: Vault.OWN_DRIVE_EPOCH, family) } catch (_: SourceChanged) {
                begun[at] = BackupBegun.Stopped(BackupStop.AGAIN)
            } catch (error: Exception) {
                error.rethrowIfCancelled()
                if (error is NotAuthenticated || error is SessionEnded || error is NotAgreed) throw error
                failure = error
            }
        }
        var asked = some.indices.filter { sealed[it] != null }
        // None can: that is no photo's doing.
        failure?.let { if (asked.isEmpty()) throw it }
        failure?.let { for (at in some.indices) if (sealed[at] == null && begun[at] == null) begun[at] = BackupBegun.Stopped(BackupStop.LATER) }
        // On the list before it goes out, or it doesn't, for `dropUnheard` where no answer comes.
        val list = waitingPhotos()
        val note = UnheardBegin(UUID.randomUUID().toString(), ws, parent.id, asked.map { sealed[it]!!.body }, Reservations.now())
        var unsure = false
        var tries = 0
        while (asked.isNotEmpty()) {
            val began = Reservations.now()
            val answers = untilAnswered { asking(); note.goesOut(); list.ask(note); api.beginUploads(ws, parent.id, digest, asked.map { sealed[it]!!.body }) }
            tries++
            // The store failed for some. They go as they were sealed: under new ids the server might hold room for both.
            val again = asked.zip(answers).filter { (_, answer) -> tries < 3 && answer is UploadSaid.Refused && answer.code == "unavailable" }.map { it.first }
            asked.zip(answers) { at, answer ->
                if (at !in again) begun[at] = began(answer, some[at], sealed[at]!!, ws, began, choice).also {
                    // What the server holds of it isn't known, or is and isn't on record here.
                    if (when (answer) {
                            is UploadSaid.Refused -> answer.code == "unavailable"
                            is UploadSaid.Begun -> answer.open && it !is BackupBegun.Ready
                            is UploadSaid.Landed, UploadSaid.Unclear -> true
                        }) unsure = true
                }
            }
            asked = again
            if (asked.isNotEmpty()) Resumable.pause(Resumable.delayMs(tries))
        }
        // Each that was begun is on the record of uploads by now.
        if (!unsure) try { list.settled(note.id) } catch (_: SQLiteException) {}
    } finally {
        // A family key made for one the server never took goes from the ledger again.
        if (family) some.indices.forEach { at -> sealed[at]?.let { if (begun[at] !is BackupBegun.Ready) areaLedger.forgetNodeKey(ws, it.nodeId) } }
    }
}

private fun Vault.began(answer: UploadSaid, file: BackupFile, one: Sealing, ws: String, began: Long, choice: Int): BackupBegun = when (answer) {
    is UploadSaid.Refused -> BackupBegun.Stopped(backupNotBegun(answer.code))
    is UploadSaid.Landed, UploadSaid.Unclear -> BackupBegun.Stopped(BackupStop.LATER)
    is UploadSaid.Begun -> when {
        !answer.open -> BackupBegun.Stopped(BackupStop.AGAIN)
        !onRecord(answer.upload, ws, began) -> BackupBegun.Stopped(BackupStop.LATER)
        else -> BackupBegun.Ready(file, ws, one.parentId, Copy(one.nodeId, one.versionId), answer.upload, one.content, one.layout, one.fingerprint, one.kept, choice)
    }
}

/*
 * Whether it goes into a family's folder; the own drive is the only other place there is. Any other is one this vault knows no
 * family of, or not yet: written to as if it were the own, its photo would lie there under a key nobody else has.
 */
private fun Vault.backupTarget(ws: String): Boolean {
    if (familyTarget(ws)) return true
    if (ws != this.workspaceId.lowercase()) throw FamilyFailure(FamilyWords.OPEN_AGAIN)
    return false
}

/*
 * Lets go of what the server began of requests whose answers nobody has. The very same request goes out again, but for an
 * audience the folder can't have: the server then names those it holds, and begins none of the others
 * (packages/drive/src/server.ts, beginUploads). None of them is ever sent a byte: that takes the key it was sealed under, which
 * was in memory alone. `check` throws to stop. Null once nobody answered: then no other is asked about either. False: some may
 * still be held, and it is to be asked again.
 */
internal fun Vault.dropUnheard(check: () -> Unit): Boolean? {
    val list = waitingPhotos()
    var all = true
    for (one in list.asks()) {
        val over = dropAsked(one, (keptBackups() + largeBackups()).mapTo(HashSet()) { it.uploadId }, check) ?: return null
        if (over) list.settled(one.id) else all = false
    }
    return all
}

/*
 * Whether nothing of it is held any more, `known` being the uploads that are on the phone's list. Nor may it be while the first
 * one may still be under way: of what that hasn't begun yet the server knows nothing. Null: nobody answered.
 */
private fun Vault.dropAsked(asked: UnheardBegin, known: Set<String>, check: () -> Unit): Boolean? {
    if (asked.files.isEmpty() || Reservations.now() - asked.at >= UnheardBegin.KEPT_MS) return true
    val nobody = uploadAudienceDigest(listOf(UUID.randomUUID().toString()))
    val answers = try { untilAnswered { check(); api.beginUploads(asked.space, asked.folder, nobody, asked.files) } } catch (refused: BatchRefused) {
        // Its folder is in the Trash, which it may come back from; and a server that takes no batches holds none.
        return refused.why == BackupStop.SERVER
    } catch (_: FamilyFailure) {
        // Not open here just now, which says nothing of the others.
        return false
    } catch (_: Unreachable) { return null } catch (_: ApiError) { return null } catch (_: NotFound) { return null }
    val underWay = Reservations.now() - asked.at < UnheardBegin.UNDER_WAY_MS
    return answers.map { answer ->
        when (answer) {
            is UploadSaid.Begun -> !answer.open || answer.upload.uploadId in known || abortReserved(answer.upload.uploadId, asked.space)
            is UploadSaid.Refused -> answer.code != "unavailable" && !underWay
            is UploadSaid.Landed -> true
            UploadSaid.Unclear -> false
        }
    }.all { it }
}

/* None that is known: more than there could be. */
private fun partsOf(file: BackupFile): ULong =
    try { contentLayout(contentSuite(), file.plain.size.toULong(), (file.thumbnail?.size ?: 0).toUInt()).chunkCount } catch (_: CoreException) { ULong.MAX_VALUE }

/* On record from here on, as every upload is, so that one nobody finishes is let go of at the next start. */
private fun Vault.onRecord(upload: UploadBegun, ws: String, began: Long): Boolean = try {
    Reservations.reserved(context, upload.uploadId, ws, "", began, upload.expiresAt, ledgerGeneration)
    true
} catch (error: SessionEnded) {
    throw error
} catch (error: Exception) {
    error.rethrowIfCancelled()
    abortReserved(upload.uploadId, ws)
    false
}

private fun Vault.sealPhoto(file: BackupFile, parent: Opened, keyEpoch: ULong, family: Boolean): Sealing {
    val ws = parent.node.workspaceId
    val (node, version, stored) = listOf(IdField.NODE, IdField.VERSION, IdField.OBJECT).map { it.mint(ws) }
    val photo = photoRead(file.plain, file.name, file.mime, hash = file.fingerprint.takeIf { file.large })
    if (file.fingerprint != null && photo.fingerprint != null && photo.fingerprint != file.fingerprint) throw SourceChanged()
    val size = file.plain.size.toULong()
    val content = Content(ws, stored.id, contentSuite(), randomBytes(32u), randomBytes(16u), size, (file.thumbnail?.size ?: 0).toUInt())
    val whole = WaitingPhoto(content, newFileMetadata(file.name, file.mime, size, Instant.ofEpochMilli(file.plain.modified).toString(),
        mapOf(photoAttribute() to photoValue(photo, content.key, ws, stored.id))))
    val kept = base64urlEncode(waitingPhotoSeal(unlockAccount(), waitingPlace(ws, version.id), whole))
    val (body, layout) = sealFile(whole, node, version.id, parent, keyEpoch, family)
    body.putId(version).putId(stored).put("contentNonce", base64urlEncode(content.nonce))
        .put("contentSuite", content.suite.toInt()).put("chunkCount", layout.chunkCount.toLong()).put("ciphertextSize", layout.ciphertextSize.toString())
        .getJSONObject("node").put("existing", false)
    return Sealing(parent.id.lowercase(), node.id, version.id, body, content, layout, file.fingerprint ?: photo.fingerprint, kept)
}

private fun Vault.waitingPlace(ws: String, versionId: String) = WaitingPlace(api.session.userId, ws, versionId)

/* What makes `node`, a file in `parent`, of a photo's bytes: its key, its record and the version's, each signed. */
private fun Vault.sealFile(photo: WaitingPhoto, node: ScopedId, versionId: String, parent: Opened, keyEpoch: ULong, family: Boolean): Pair<JSONObject, ContentLayout> {
    val ws = parent.node.workspaceId
    val content = photo.content
    val (key, wrapped) = newNodeKey(node.id, parent, keyEpoch, family)
    try {
        val named = metadataSeal(MetadataContext(ws, node.id, 1uL), key, photo.metadata)
        val sealed = versionSeal(VersionContext(ws, node.id, versionId, content.objectId), key, content.key, content.plaintextSize, content.thumbnailBytes)
        return JSONObject()
            .put("node", JSONObject().putId(node).put("keyEpoch", keyEpoch.toLong()).put("parentKeyEpoch", parent.node.keyEpoch.toLong())
                .put("keyEnvelope", base64urlEncode(wrapped)).put("metadataEnvelope", base64urlEncode(named))
                .put("metadataSignature", signMetadata(ws, node.id, NodeKind.FILE, 1uL, named)))
            .put("contentKeyEnvelope", base64urlEncode(sealed.envelope)).put("keyId", base64urlEncode(historyKeyId(key)))
            .put("versionSignature", signVersion(ws, node.id, versionId, content.objectId, content.suite, sealed.envelope)) to sealed.layout
    } catch (error: Exception) {
        if (family) areaLedger.forgetNodeKey(ws, node.id)
        throw error
    }
}

/*
 * Sends one's bytes, and has it on the phone's list of those to finish from then on (`keptBackups`). `before`: the word on it
 * (`BackupRun.may`), as `sendParts` asks it, and throws to stop. Whatever stops it, the upload is let go of; a
 * photo that changed since it was begun as well (SourceChanged). `letGo`: how, for a caller that asks no more once nobody answers.
 */
internal fun Vault.sendBackup(photo: BackupBegun.Ready, before: () -> Unit, letGo: (BackupBegun.Ready) -> Unit = { dropBackup(it) }, progress: (Float) -> Unit = {}): BackupSent = try {
    val etags = sendParts(photo.file.plain, photo.fingerprint, photo.space, photo.upload, photo.layout, photo.content, photo.file.thumbnail, before, progress)
    val list = waitingPhotos()
    BackupSent(photo.upload.uploadId, photo.space, photo.folder, photo.copy, (0 until etags.length()).map { etags.getJSONObject(it).getString("etag") },
        photo.fingerprint?.let(list::keyed), photo.sealed, choice = photo.choice, source = photo.file.source).also {
        // First here, and only then off the record of uploads to let go of: a sweep in between leaves what is on both alone.
        list.wait(it)
        Reservations.settled(context, it.uploadId)
        Reservations.idle(it.uploadId)
    }
} catch (error: Exception) {
    letGo(photo)
    throw error
}

private fun Vault.waitingPhotos() = PhotoList(context, mirror, api.session.userId)

/*
 * A large video as it is begun goes on the photos' list at once, to be sent on from there by whichever run comes to it, also
 * after the app was stopped. `hashes`: of each part, as they were read with the fingerprint.
 */
internal fun Vault.holdLarge(photo: BackupBegun.Ready, hashes: ByteArray, from: (parts: String) -> LargeSent): BackupSent = try {
    val at = waitingPlace(photo.space, photo.copy.versionId)
    val parts = LargeBackup(waitingPhotoOpen(unlockAccount(), at, base64urlDecode(photo.sealed)), hashes, photo.file.thumbnail).use { base64urlEncode(it.kept(unlockAccount(), at)) }
    val list = waitingPhotos()
    BackupSent(photo.upload.uploadId, photo.space, photo.folder, photo.copy, emptyList(), photo.fingerprint?.let(list::keyed), photo.sealed, choice = photo.choice, large = from(parts), source = photo.file.source).also {
        list.wait(it)
        Reservations.settled(context, it.uploadId)
        Reservations.idle(it.uploadId)
    }
} catch (error: Exception) {
    dropBackup(photo)
    throw error
}

/* Nothing is left of the upload at the server, or it takes no more of it: the video goes from its beginning. */
internal class UploadOver : Exception()

/*
 * Sends what is still missing of a large video, a part at a time, straight from `plain`: none but the very bytes it was found to
 * have (SourceChanged for others, and nothing of them is sealed). Each part that is there is noted before the next, so whatever
 * stops it (`before`, asked by its place as `sendParts` does) costs no more than one. The answer is the row as it waits to be finished.
 * `urls`: what the server gave as it was begun; asked for again, they give the upload more time.
 */
internal fun Vault.sendLarge(row: BackupSent, plain: Plain, urls: MutableMap<Int, String>, whole: () -> Unit, before: (Int) -> Unit): BackupSent {
    val large = row.large ?: return row
    val list = waitingPhotos()
    val video = try {
        LargeBackup.open(unlockAccount(), waitingPlace(row.space, row.copy.versionId), base64urlDecode(row.sealed), base64urlDecode(large.parts))
    } catch (_: CoreException) { throw UploadOver() }
    return video.use {
        var now = row
        plain.open().use { reader ->
            for (index in row.etags.size until video.count().toInt()) {
                before(index)
                val piece = plain.chunk(reader, index * PART_BYTES, chunkLength(large.size.toULong(), index.toULong()).toInt())
                before(index)
                val sealed = video.part(index.toULong(), piece) ?: throw SourceChanged()
                val etag = try { sendPart(row.uploadId, row.space, index + 1, sealed, urls) { before(index) } } catch (error: ApiError) {
                    throw if (error.status == 409 && error.code in listOf("expired", "conflict")) UploadOver() else error
                } catch (error: NotFound) {
                    throw if (error.said) UploadOver() else error
                }
                now = now.copy(etags = now.etags + etag)
                list.wait(now)
            }
        }
        // From here on it is finished like any other that is whole at the server.
        whole()
        now.copy(large = null).also(list::wait)
    }
}

/* What a large video's bytes are, as its own record has it; null where that doesn't open any more. */
internal fun Vault.largeFingerprint(row: BackupSent): String? = try {
    val whole = waitingPhotoOpen(unlockAccount(), waitingPlace(row.space, row.copy.versionId), base64urlDecode(row.sealed))
    saidOf(whole)?.fingerprint
} catch (_: CoreException) { null }

/*
 * The photos whose bytes are all at the server, of every folder and every run before; the large videos that are partly there; and
 * those that are only to be let go of.
 */
internal fun Vault.keptBackups(): List<BackupSent> = waitingPhotos().waiting().filter { !it.left && it.large == null }
internal fun Vault.largeBackups(): List<BackupSent> = waitingPhotos().waiting().filter { !it.left && it.large != null }
internal fun Vault.leftBackups(): List<BackupSent> = waitingPhotos().waiting().filter { it.left }

/* What the files of these are named, as far as they open here. */
internal fun Vault.backupNames(photos: List<BackupSent>): List<String> = photos.mapNotNull {
    try { waitingPhotoOpen(unlockAccount(), waitingPlace(it.space, it.copy.versionId), base64urlDecode(it.sealed)).metadata.name } catch (_: CoreException) { null }
}

/* Whether the server let go of it. Without `ask` it is only left on the record of uploads to let go of, for the next start to ask. */
internal fun Vault.dropBackup(photo: BackupBegun.Ready, ask: Boolean = true): Boolean = letGo(photo.upload.uploadId, photo.space, photo.copy, ask)
/*
 * One that was kept, for good: the person chose another folder, or it goes from its beginning. Its row says so before anything
 * else is done, so nothing finishes it from here on, also after the app was stopped. It is back on the record of uploads to let
 * go of before it leaves the photos' list, so that the next start asks again when no answer came to this. Where the disk refuses
 * that, it stays on the list, as one that is only to be let go of (`leftBackups`). Asked for whatever `ask` says where neither
 * could be written down.
 */
internal fun Vault.dropBackup(photo: BackupSent, ask: Boolean = true): Boolean {
    val noted = try { waitingPhotos().wait(photo.copy(left = true)); true } catch (_: SQLiteException) { false }
    val back = try {
        val now = Reservations.now()
        Reservations.reserved(context, photo.uploadId, photo.space, "", now, now + KEPT_MS, ledgerGeneration)
        true
    } catch (ended: SessionEnded) {
        throw ended
    } catch (_: IOException) {
        false
    }
    val gone = letGo(photo.uploadId, photo.space, photo.copy, ask || !noted && !back)
    if (gone || back) waitingPhotos().waited(photo.uploadId)
    return gone
}

/* The longest the server keeps one: a large video that is still sent. One it refused, three days (packages/drive/src/server.ts, packages/db/src/drive.ts). */
private const val KEPT_MS = 7 * 24 * 60 * 60 * 1000L

/* Whether the server's answer settled it. */
private fun Vault.letGo(uploadId: String, ws: String, copy: Copy, ask: Boolean): Boolean {
    try {
        return ask && abortReserved(uploadId, ws)
    } finally {
        Reservations.idle(uploadId)
        if (isFamilyWorkspace(ws)) areaLedger.forgetNodeKey(ws, copy.id)
    }
}

/*
 * Makes files of these, all of one drive, and answers for each, in order, and at once (`ended`). `audience`: as the person agreed
 * to it now, which may be more than as they were begun. Asked before every request that makes files of any, also one that is
 * repeated: what it throws ends this, with nothing more asked for. One whose folder changed its keys meanwhile is given new ones,
 * by `attach-batch`, and no byte of it is sent again; that needs the folder as it is now, so the drive is brought up to date
 * before. One that waits stays on the phone's list, whatever ends this halfway; the others go from it.
 *
 * What lands isn't filed here: the drive's own feed brings it, as it does on the person's other devices.
 */
internal fun Vault.finishBackup(photos: List<BackupSent>, audience: () -> List<String>, ended: (BackupSent, BackupEnd) -> Unit = { _, _ -> }): List<BackupEnd> {
    fun digest() = uploadAudienceDigest(try { audience() } catch (error: Exception) { throw NotAgreed(error) })
    val list = waitingPhotos()
    val ends = ArrayList<BackupEnd>()
    while (ends.size < photos.size) {
        val left = photos.subList(ends.size, photos.size)
        val some = left.take(backupBatch(left.map { it.etags.size.toULong() }).toInt())
        val came = finishSome(some, ::digest).toMutableList()
        val held = some.indices.filter { at -> came[at].let { it is BackupEnd.Stopped && it.refused.why == BackupStop.NEW_KEYS } }
        fun settle(at: Int) = came[at].let { end ->
            if (end is BackupEnd.Landed) list.waited(some[at].uploadId) else if (end is BackupEnd.Stopped && !end.refused.kept) dropBackup(some[at])
            ended(some[at], end)
        }
        // Those that are there are off the list before the next request is asked for.
        for (at in some.indices) if (at !in held) settle(at)
        if (held.isNotEmpty()) held.zip(rekeySome(held.map(some::get), ::digest, list)) { at, end -> came[at] = end; settle(at) }
        ends += came
    }
    return ends
}

/* The caller doesn't let the photos become files any more. */
private class NotAgreed(val why: Exception) : Exception(why)

/* Of the photos the server holds for new keys: each as a new file in its folder as that is now, of the bytes that are there. */
private fun Vault.rekeySome(photos: List<BackupSent>, digest: () -> String, list: PhotoList): List<BackupEnd> {
    val ends = arrayOfNulls<BackupEnd>(photos.size)
    val ws = photos.first().space
    val asked = ArrayList<Pair<Int, BackupSent>>()
    try {
        writing {
            val family = backupTarget(ws)
            val from = if (family) api.allocateEpochs(ws, photos.size) else null
            val attaches = ArrayList<JSONObject>()
            photos.forEachIndexed { at, photo ->
                var node: ScopedId? = null
                try {
                    val parent = item(ws, photo.folder) ?: return@forEachIndexed run { ends[at] = BackupEnd.Stopped(BackupRefused(BackupStop.KEYS, true)) }
                    // The account's key changed since, and this was under the old one: nothing opens it, so the photo goes from its beginning.
                    val whole = try { waitingPhotoOpen(unlockAccount(), waitingPlace(ws, photo.copy.versionId), base64urlDecode(photo.sealed)) } catch (_: CoreException) {
                        return@forEachIndexed run { ends[at] = BackupEnd.Stopped(BackupRefused(BackupStop.AGAIN, false)) }
                    }
                    node = photo.seed?.let { ScopedId(IdField.NODE, photo.copy.id, it) } ?: IdField.NODE.mint(ws)
                    val now = photo.copy(copy = photo.copy.copy(id = node.id), seed = node.seed)
                    val (body, _) = sealFile(whole, node, photo.copy.versionId, parent, from?.plus(at.toULong()) ?: Vault.OWN_DRIVE_EPOCH, family)
                    body.put("mode", "sibling").getJSONObject("node").put("parentId", parent.id)
                    // On the list before it is asked: with no answer, the file may be there under this id.
                    list.wait(now)
                    if (family && photo.copy.id != node.id) areaLedger.forgetNodeKey(ws, photo.copy.id)
                    asked += at to now
                    attaches += body
                } catch (error: Exception) {
                    // Its folder can't be written to now, or the phone's list can't take it: the others go on. It waits as it was.
                    if (family) node?.let { areaLedger.forgetNodeKey(ws, it.id) }
                    ends[at] = BackupEnd.Stopped(BackupRefused(stopsAll(error), kept = true))
                }
            }
            if (asked.isEmpty()) return@writing
            val answers = untilAnswered { api.attachUploads(ws, digest(), asked.zip(attaches) { (_, photo), body -> photo.uploadId to body }) }
            asked.zip(answers) { (at, photo), answer -> ends[at] = ended(photo, answer) { backupNotRekeyed(it.code, it.conflicted, it.finishing) } }
        }
    } catch (stop: NotAgreed) {
        throw stop.why
    } catch (error: Exception) {
        val why = stopsAll(error)
        for (at in ends.indices) if (ends[at] == null) ends[at] = BackupEnd.Stopped(BackupRefused(why, kept = why != BackupStop.FOLDER_GONE))
    }
    // A key made for a file that will never be goes from the ledger again.
    if (isFamilyWorkspace(ws)) for ((at, photo) in asked) ends[at].let { if (it is BackupEnd.Stopped && !it.refused.kept) areaLedger.forgetNodeKey(ws, photo.copy.id) }
    return ends.map { it!! }
}

/* What the server's answer makes of one whose bytes are all there. */
private fun ended(photo: BackupSent, answer: UploadSaid, refused: (UploadSaid.Refused) -> BackupRefused): BackupEnd = when {
    answer is UploadSaid.Refused -> BackupEnd.Stopped(refused(answer))
    answer is UploadSaid.Landed && isThere(photo, answer) -> BackupEnd.Landed(photo.copy)
    else -> BackupEnd.Stopped(BackupRefused(BackupStop.LATER, true))
}

private fun Vault.finishSome(photos: List<BackupSent>, digest: () -> String): List<BackupEnd> = try {
    val ws = photos.first().space
    val answers = writing {
        backupTarget(ws)
        untilAnswered { api.completeUploads(ws, digest(), photos.map { UploadToFinish(it.uploadId, it.parts()) }) }
    }
    photos.zip(answers) { photo, answer -> ended(photo, answer) { backupNotLanded(it.code, it.conflicted) } }
} catch (stop: NotAgreed) {
    throw stop.why
} catch (error: Exception) {
    // Every byte is there, so none is given up for an answer that didn't come, or for a drive that can't be written to now.
    val why = stopsAll(error)
    photos.map { BackupEnd.Stopped(BackupRefused(why, kept = why != BackupStop.FOLDER_GONE)) }
}

/*
 * Whether the server's word is about this photo: it names the file made here. One made just now is there, with these bytes; one
 * that was made before may have been changed or deleted since.
 */
private fun isThere(photo: BackupSent, said: UploadSaid.Landed): Boolean {
    val node = said.node ?: return !said.published
    return node.id.equals(photo.copy.id, ignoreCase = true) && node.workspaceId.equals(photo.space, ignoreCase = true) &&
        (!said.published || node.currentVersion?.id.equals(photo.copy.versionId, ignoreCase = true))
}

private fun BackupSent.parts() = JSONArray(etags.mapIndexed { at, etag -> JSONObject().put("partNumber", at + 1).put("etag", etag) })

/* What the server said of a batch as a whole. Of any other request the same words are about something else. */
private class BatchRefused(val why: BackupStop) : Exception()

/* Sent again as it was while no answer comes: the server answers a repeated batch with what became of the first. */
private fun <T> untilAnswered(ask: () -> T): T {
    var tries = 0
    while (true) {
        try { return ask() } catch (error: Exception) {
            if (error is NotFound && error.said) throw BatchRefused(BackupStop.FOLDER_GONE)
            if (error is ApiError && error.status == 501 && error.code == "unsupported") throw BatchRefused(BackupStop.SERVER)
            if (++tries >= 3 || !noAnswer(error)) throw error
            Resumable.pause(Resumable.delayMs(tries))
        }
    }
}

private fun noAnswer(error: Exception) = unanswered(error) && !(error is ApiError && error.status == 501)

/*
 * Why none of a batch goes on: the whole request was refused, or never answered. Its code isn't read as one file's: too many
 * requests this minute comes with one that means something else there. Thrown on where no photo gets any further: the session is
 * over, or the app has to be updated.
 */
private fun Vault.stopsAll(error: Exception): BackupStop {
    error.rethrowIfCancelled()
    // Once the session is over nothing opens here any more, which is no photo's and no folder's doing.
    standing()
    return when {
        error is NotAuthenticated || error is SessionEnded || error is ApiError && error.status == 426 -> throw error
        error is BatchRefused -> error.why
        error is ApiError && error.held -> BackupStop.PAUSED
        // The family's keys change, or it isn't open here yet.
        error is FamilyFailure -> BackupStop.KEYS
        else -> BackupStop.LATER
    }
}
