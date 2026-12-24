package com.hushos.app.data.vault

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.UploadSaid
import com.hushos.app.data.drive.IdField
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.UploadBegun
import com.hushos.app.data.drive.UploadToFinish
import com.hushos.app.data.drive.beginUploads
import com.hushos.app.data.drive.completeUploads
import com.hushos.app.data.drive.newFileMetadata
import com.hushos.app.data.drive.putId
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.families.unanswered
import com.hushos.app.data.photos.Copy
import com.hushos.app.data.photos.PhotoList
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
import com.hushos.core.backupBatch
import com.hushos.core.backupNotBegun
import com.hushos.core.backupNotLanded
import com.hushos.core.backupTakes
import com.hushos.core.contentLayout
import com.hushos.core.base64urlEncode
import com.hushos.core.contentSuite
import com.hushos.core.metadataSeal
import com.hushos.core.photoAttribute
import com.hushos.core.randomBytes
import com.hushos.core.uploadAudienceDigest
import com.hushos.core.versionSeal
import java.io.IOException
import java.time.Instant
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

/* One photo to send. */
internal class BackupFile(val plain: Plain, val name: String, val mime: String?, val thumbnail: ByteArray? = null)

/*
 * A photo whose bytes are all at the server: what finishes it, also on another day. No key is in it, and no name. `print`: its
 * fingerprint as the phone's list keeps it, or a photo that waits would be sent a second time.
 */
internal data class BackupSent(val uploadId: String, val space: String, val folder: String, val copy: Copy, val etags: List<String>, val print: String?) {
    fun record(): JSONObject = JSONObject().put("upload", uploadId).put("space", space).put("folder", folder).put("node", copy.id).put("version", copy.versionId)
        .put("etags", JSONArray(etags)).put("print", print)

    companion object {
        fun from(record: JSONObject) = BackupSent(record.getString("upload"), record.getString("space"), record.getString("folder"),
            Copy(record.getString("node"), record.getString("version")), record.getJSONArray("etags").let { all -> List(all.length(), all::getString) },
            if (record.has("print")) record.getString("print") else null)
    }
}

internal sealed interface BackupBegun {
    /* It takes its bytes now (`sendBackup`), or has to be let go of (`dropBackup`): it holds room until one of them. */
    class Ready internal constructor(
        internal val file: BackupFile, internal val space: String, internal val folder: String, internal val copy: Copy, internal val upload: UploadBegun,
        internal val content: Content, internal val layout: ContentLayout,
        /* The hash of the bytes its record speaks of; null where they couldn't be read ahead. */
        val fingerprint: String?,
    ) : BackupBegun
    data class Stopped(val why: BackupStop) : BackupBegun
}

internal sealed interface BackupEnd {
    data class Landed(val copy: Copy) : BackupEnd
    /* `refused.kept`: it waits at the server whole and on the phone's list, and `finishBackup` is asked again once `why` is over. */
    data class Stopped(val refused: BackupRefused) : BackupEnd
}

private class Sealing(val parentId: String, val nodeId: String, val versionId: String, val body: JSONObject, val content: Content, val layout: ContentLayout, val fingerprint: String?)

/*
 * Begins the first of `files` in one folder, as many as one request takes, and answers for each of those in order: what it
 * begins is in the caller's hands before anything more is asked for. `audience`: who may open the folder as the person agreed
 * to it (`BackupDecision.Go`). The folder is taken as this phone has it, so the drive is brought up to date before.
 */
internal fun Vault.beginBackup(place: BackupPlace, audience: List<String>, files: List<BackupFile>): List<BackupBegun> {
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
            beginSome(some, parent, family, uploadAudienceDigest(audience), begun)
        }
    } catch (error: Exception) {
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
private fun Vault.beginSome(some: List<BackupFile>, parent: Opened, family: Boolean, digest: String, begun: Array<BackupBegun?>) {
    val ws = parent.node.workspaceId.lowercase()
    val sealed = arrayOfNulls<Sealing>(some.size)
    try {
        some.forEachIndexed { at, file -> if (!backupTakes(partsOf(file))) begun[at] = BackupBegun.Stopped(BackupStop.TOO_LARGE) }
        if (begun.none { it == null }) return
        val from = if (ws == this.workspaceId.lowercase()) null else api.allocateEpochs(ws, some.size)
        var failure: Exception? = null
        some.forEachIndexed { at, file ->
            if (begun[at] == null) try { sealed[at] = sealPhoto(file, parent, from?.plus(at.toULong()) ?: Vault.OWN_DRIVE_EPOCH, family) } catch (error: Exception) {
                error.rethrowIfCancelled()
                if (error is NotAuthenticated || error is SessionEnded) throw error
                failure = error
            }
        }
        var asked = some.indices.filter { sealed[it] != null }
        // None can: that is no photo's doing.
        failure?.let { if (asked.isEmpty()) throw it }
        failure?.let { for (at in some.indices) if (sealed[at] == null && begun[at] == null) begun[at] = BackupBegun.Stopped(BackupStop.LATER) }
        var tries = 0
        while (asked.isNotEmpty()) {
            // Without an answer to the end, the server may hold room for them that nobody here knows of, until it expires there.
            val began = Reservations.now()
            val answers = untilAnswered { api.beginUploads(ws, parent.id, digest, asked.map { sealed[it]!!.body }) }
            tries++
            // The store failed for some. They go as they were sealed: under new ids the server might hold room for both.
            val again = asked.zip(answers).filter { (_, answer) -> tries < 3 && answer is UploadSaid.Refused && answer.code == "unavailable" }.map { it.first }
            asked.zip(answers) { at, answer -> if (at !in again) begun[at] = began(answer, some[at], sealed[at]!!, ws, began) }
            asked = again
            if (asked.isNotEmpty()) Resumable.pause(Resumable.delayMs(tries))
        }
    } finally {
        // A family key made for one the server never took goes from the ledger again.
        if (family) some.indices.forEach { at -> sealed[at]?.let { if (begun[at] !is BackupBegun.Ready) areaLedger.forgetNodeKey(ws, it.nodeId) } }
    }
}

private fun Vault.began(answer: UploadSaid, file: BackupFile, one: Sealing, ws: String, began: Long): BackupBegun = when (answer) {
    is UploadSaid.Refused -> BackupBegun.Stopped(backupNotBegun(answer.code))
    is UploadSaid.Landed, UploadSaid.Unclear -> BackupBegun.Stopped(BackupStop.LATER)
    is UploadSaid.Begun -> when {
        !answer.open -> BackupBegun.Stopped(BackupStop.AGAIN)
        !onRecord(answer.upload, ws, began) -> BackupBegun.Stopped(BackupStop.LATER)
        else -> BackupBegun.Ready(file, ws, one.parentId, Copy(one.nodeId, one.versionId), answer.upload, one.content, one.layout, one.fingerprint)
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
    val photo = photoRead(file.plain, file.name, file.mime)
    val size = file.plain.size.toULong()
    val content = Content(ws, stored.id, contentSuite(), randomBytes(32u), randomBytes(16u), size, (file.thumbnail?.size ?: 0).toUInt())
    val (key, wrapped) = newNodeKey(node.id, parent, keyEpoch, family)
    try {
        val metadata = newFileMetadata(file.name, file.mime, size, Instant.ofEpochMilli(file.plain.modified).toString(),
            mapOf(photoAttribute() to photoValue(photo, content.key, ws, stored.id)))
        val named = metadataSeal(MetadataContext(ws, node.id, 1uL), key, metadata)
        val sealed = versionSeal(VersionContext(ws, node.id, version.id, stored.id), key, content.key, size, content.thumbnailBytes)
        val body = JSONObject().putId(version).putId(stored)
            .put("node", JSONObject().put("existing", false).putId(node).put("keyEpoch", keyEpoch.toLong()).put("parentKeyEpoch", parent.node.keyEpoch.toLong())
                .put("keyEnvelope", base64urlEncode(wrapped)).put("metadataEnvelope", base64urlEncode(named))
                .put("metadataSignature", signMetadata(ws, node.id, NodeKind.FILE, 1uL, named)))
            .put("contentKeyEnvelope", base64urlEncode(sealed.envelope)).put("contentNonce", base64urlEncode(content.nonce))
            .put("versionSignature", signVersion(ws, node.id, version.id, stored.id, content.suite, sealed.envelope))
            .put("contentSuite", content.suite.toInt()).put("chunkCount", sealed.layout.chunkCount.toLong())
            .put("ciphertextSize", sealed.layout.ciphertextSize.toString())
        return Sealing(parent.id.lowercase(), node.id, version.id, body, content, sealed.layout, photo.fingerprint)
    } catch (error: Exception) {
        if (family) areaLedger.forgetNodeKey(ws, node.id)
        throw error
    }
}

/*
 * Sends one's bytes, and has it on the phone's list of those to finish from then on (`keptBackups`). `before`: asked before each
 * part, and throws to stop (`backupHeld`: the phone may leave its Wi-Fi halfway). Whatever stops it, the upload is let go of; a
 * photo that changed since it was begun as well (SourceChanged).
 */
internal fun Vault.sendBackup(photo: BackupBegun.Ready, before: () -> Unit = {}, progress: (Float) -> Unit = {}): BackupSent = try {
    val etags = sendParts(photo.file.plain, photo.fingerprint, photo.space, photo.upload, photo.layout, photo.content, photo.file.thumbnail, before, progress)
    val list = waitingPhotos()
    BackupSent(photo.upload.uploadId, photo.space, photo.folder, photo.copy, (0 until etags.length()).map { etags.getJSONObject(it).getString("etag") },
        photo.fingerprint?.let(list::keyed)).also {
        // First here, and only then off the record of uploads to let go of: a sweep in between leaves what is on both alone.
        list.wait(it)
        Reservations.settled(context, it.uploadId)
        Reservations.idle(it.uploadId)
    }
} catch (error: Exception) {
    dropBackup(photo)
    throw error
}

private fun Vault.waitingPhotos() = PhotoList(context, mirror, api.session.userId)

/* The photos whose bytes are all at the server, of every folder and every run before. */
internal fun Vault.keptBackups(): List<BackupSent> = waitingPhotos().waiting()

internal fun Vault.dropBackup(photo: BackupBegun.Ready) = letGo(photo.upload.uploadId, photo.space, photo.copy)
/*
 * One that was kept, for good: the person chose another folder, or it goes from its beginning. It is back on the record of uploads
 * to let go of before it leaves the photos' list, so that the next start asks again when no answer came to this. Where the disk
 * refuses that, it stays on the list until an answer comes.
 */
internal fun Vault.dropBackup(photo: BackupSent) {
    val back = try {
        val now = Reservations.now()
        Reservations.reserved(context, photo.uploadId, photo.space, "", now, now + KEPT_MS, ledgerGeneration)
        true
    } catch (ended: SessionEnded) {
        throw ended
    } catch (_: IOException) {
        false
    }
    if (letGo(photo.uploadId, photo.space, photo.copy) || back) waitingPhotos().waited(photo.uploadId)
}

/* How long the server keeps one it refused (packages/db/src/drive.ts KEPT_UPLOAD_HOURS), and none is open for longer. */
private const val KEPT_MS = 72 * 60 * 60 * 1000L

/* Whether the server's answer settled it. */
private fun Vault.letGo(uploadId: String, ws: String, copy: Copy): Boolean {
    try {
        return abortReserved(uploadId, ws)
    } finally {
        Reservations.idle(uploadId)
        if (isFamilyWorkspace(ws)) areaLedger.forgetNodeKey(ws, copy.id)
    }
}

/*
 * Makes files of these, all of one drive, and answers for each, in order. `audience`: as the person agreed to it now, which may
 * be more than as they were begun. One that waits stays on the phone's list, whatever ends this halfway; the others go from it.
 *
 * What lands isn't filed here: the drive's own feed brings it, as it does on the person's other devices.
 */
internal fun Vault.finishBackup(photos: List<BackupSent>, audience: List<String>): List<BackupEnd> {
    val digest = uploadAudienceDigest(audience)
    val list = waitingPhotos()
    val ends = ArrayList<BackupEnd>()
    while (ends.size < photos.size) {
        val left = photos.subList(ends.size, photos.size)
        val some = left.take(backupBatch(left.map { it.etags.size.toULong() }).toInt())
        ends += finishSome(some, digest).also { came ->
            some.zip(came) { photo, end -> if (end is BackupEnd.Landed) list.waited(photo.uploadId) else if (end is BackupEnd.Stopped && !end.refused.kept) dropBackup(photo) }
        }
    }
    return ends
}

private fun Vault.finishSome(photos: List<BackupSent>, digest: String): List<BackupEnd> = try {
    val ws = photos.first().space
    val answers = writing {
        backupTarget(ws)
        untilAnswered { api.completeUploads(ws, digest, photos.map { UploadToFinish(it.uploadId, it.parts()) }) }
    }
    photos.zip(answers) { photo, answer ->
        when {
            answer is UploadSaid.Refused -> BackupEnd.Stopped(backupNotLanded(answer.code, answer.conflicted))
            answer is UploadSaid.Landed && isThere(photo, answer) -> BackupEnd.Landed(photo.copy)
            else -> BackupEnd.Stopped(BackupRefused(BackupStop.LATER, true))
        }
    }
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
