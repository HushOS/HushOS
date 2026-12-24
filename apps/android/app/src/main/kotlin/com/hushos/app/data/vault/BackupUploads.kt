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
import com.hushos.app.data.families.unanswered
import com.hushos.app.data.photos.Copy
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.core.BackupPlace
import com.hushos.core.BackupRefused
import com.hushos.core.BackupStop
import com.hushos.core.Content
import com.hushos.core.ContentLayout
import com.hushos.core.MetadataContext
import com.hushos.core.NodeKind
import com.hushos.core.VersionContext
import com.hushos.core.backupBatch
import com.hushos.core.backupNotBegun
import com.hushos.core.backupNotLanded
import com.hushos.core.base64urlEncode
import com.hushos.core.contentSuite
import com.hushos.core.metadataSeal
import com.hushos.core.photoAttribute
import com.hushos.core.randomBytes
import com.hushos.core.uploadAudienceDigest
import com.hushos.core.versionSeal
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

/* A photo whose bytes are all at the server: what finishes it, also on another day. No key is in it, and no name. */
internal data class BackupSent(val uploadId: String, val space: String, val copy: Copy, val etags: List<String>)

internal sealed interface BackupBegun {
    /* It takes its bytes now (`sendBackup`), or has to be let go of (`dropBackup`): it holds room until one of them. */
    class Ready internal constructor(
        internal val file: BackupFile, internal val space: String, internal val copy: Copy, internal val upload: UploadBegun,
        internal val content: Content, internal val layout: ContentLayout,
        /* The hash of the bytes its record speaks of; null where they couldn't be read ahead. */
        val fingerprint: String?,
    ) : BackupBegun
    data class Stopped(val why: BackupStop) : BackupBegun
}

internal sealed interface BackupEnd {
    data class Landed(val copy: Copy) : BackupEnd
    /* `refused.kept`: it waits at the server whole, and `finishBackup` is asked again once `why` is over. */
    data class Stopped(val refused: BackupRefused) : BackupEnd
}

private class Sealing(val nodeId: String, val versionId: String, val body: JSONObject, val content: Content, val layout: ContentLayout, val fingerprint: String?)

/*
 * Begins `files` in one folder and answers for each, in order. `audience`: who may open the folder as the person agreed to it
 * (`BackupDecision.Go`). The folder is taken as this phone has it, so the drive is brought up to date before.
 */
internal fun Vault.beginBackup(place: BackupPlace, audience: List<String>, files: List<BackupFile>): List<BackupBegun> = writing {
    val ws = place.space.lowercase()
    val family = try { familyTarget(ws) } catch (error: Exception) { stopsAll(error).let { why -> return@writing files.map { BackupBegun.Stopped(why) } } }
    val parent = item(ws, place.folder) ?: return@writing files.map { BackupBegun.Stopped(BackupStop.KEYS) }
    // Nothing is reserved that couldn't be put on record.
    Reservations.requireReadable(context)
    val own = !family && ws == this.workspaceId.lowercase()
    val digest = uploadAudienceDigest(audience)
    files.chunked(backupBatch(files.map { 1uL }).toInt()).flatMap { some ->
        val sealed = arrayOfNulls<Sealing>(some.size)
        val taken = HashSet<String>()
        try {
            val from = if (own) null else api.allocateEpochs(ws, some.size)
            var failure: Exception? = null
            some.forEachIndexed { at, file ->
                try { sealed[at] = sealPhoto(file, parent, from?.plus(at.toULong()) ?: Vault.OWN_DRIVE_EPOCH, family) } catch (error: Exception) {
                    error.rethrowIfCancelled()
                    if (error is NotAuthenticated || error is SessionEnded) throw error
                    failure = error
                }
            }
            val asked = sealed.filterNotNull()
            // None can: that is no photo's doing.
            failure?.let { if (asked.isEmpty()) throw it }
            // Without an answer to the end, the server may hold room for them that nobody here knows of, until it expires there.
            val began = Reservations.now()
            val answers = asked.zip(untilAnswered { api.beginUploads(ws, parent.id, digest, asked.map { it.body }) }).toMap()
            some.indices.map { at ->
                val one = sealed[at] ?: return@map BackupBegun.Stopped(BackupStop.LATER)
                when (val answer = answers.getValue(one)) {
                    is UploadSaid.Refused -> BackupBegun.Stopped(backupNotBegun(answer.code))
                    is UploadSaid.Landed -> BackupBegun.Stopped(BackupStop.LATER)
                    is UploadSaid.Begun -> when {
                        !answer.open -> BackupBegun.Stopped(BackupStop.AGAIN)
                        !onRecord(answer.upload, ws, began) -> BackupBegun.Stopped(BackupStop.LATER)
                        else -> {
                            taken += one.nodeId
                            BackupBegun.Ready(some[at], ws, Copy(one.nodeId, one.versionId), answer.upload, one.content, one.layout, one.fingerprint)
                        }
                    }
                }
            }
        } catch (error: Exception) {
            val why = stopsAll(error)
            some.map { BackupBegun.Stopped(why) }
        } finally {
            // A family key made for one the server never took goes from the ledger again.
            if (family) for (one in sealed) if (one != null && one.nodeId !in taken) areaLedger.forgetNodeKey(ws, one.nodeId)
        }
    }
}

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
        return Sealing(node.id, version.id, body, content, sealed.layout, photo.fingerprint)
    } catch (error: Exception) {
        if (family) areaLedger.forgetNodeKey(ws, node.id)
        throw error
    }
}

/*
 * Sends one's bytes. `before`: asked before each part, and throws to stop (`backupHeld`: the phone may leave its Wi-Fi halfway).
 * Whatever stops it, the upload is let go of; a photo that changed since it was begun as well (SourceChanged).
 */
internal fun Vault.sendBackup(photo: BackupBegun.Ready, before: () -> Unit = {}, progress: (Float) -> Unit = {}): BackupSent = try {
    val etags = sendParts(photo.file.plain, photo.fingerprint, photo.space, photo.upload, photo.layout, photo.content, photo.file.thumbnail, before, progress)
    BackupSent(photo.upload.uploadId, photo.space, photo.copy, (0 until etags.length()).map { etags.getJSONObject(it).getString("etag") })
} catch (error: Exception) {
    dropBackup(photo)
    throw error
}

internal fun Vault.dropBackup(photo: BackupBegun.Ready) = letGo(photo.upload.uploadId, photo.space, photo.copy)
/* One that was kept, for good: the person chose another folder, or it goes from its beginning. */
internal fun Vault.dropBackup(photo: BackupSent) = letGo(photo.uploadId, photo.space, photo.copy)

private fun Vault.letGo(uploadId: String, ws: String, copy: Copy) {
    try {
        abortReserved(uploadId, ws)
    } finally {
        Reservations.idle(uploadId)
        if (isFamilyWorkspace(ws)) areaLedger.forgetNodeKey(ws, copy.id)
    }
}

/*
 * Makes files of these, all of one drive, and answers for each, in order. `audience`: as the person agreed to it now, which may
 * be more than as they were begun. `keep` is handed each one that waits at the server and has to put it where the next run finds
 * it, before it goes off the record of uploads to let go of.
 *
 * What lands isn't filed here: the drive's own feed brings it, as it does on the person's other devices.
 */
internal fun Vault.finishBackup(photos: List<BackupSent>, audience: List<String>, keep: (BackupSent, BackupStop) -> Unit): List<BackupEnd> {
    val digest = uploadAudienceDigest(audience)
    val ends = ArrayList<BackupEnd>()
    try {
        while (ends.size < photos.size) {
            val left = photos.subList(ends.size, photos.size)
            val some = left.take(backupBatch(left.map { it.etags.size.toULong() }).toInt())
            ends += finishSome(some, digest).also { came -> some.zip(came).forEach { (photo, end) -> settle(photo, end, keep) } }
        }
    } finally {
        photos.forEach { Reservations.idle(it.uploadId) }
    }
    return ends
}

private fun Vault.finishSome(photos: List<BackupSent>, digest: String): List<BackupEnd> = try {
    val ws = photos.first().space
    val answers = writing {
        familyTarget(ws)
        untilAnswered { api.completeUploads(ws, digest, photos.map { UploadToFinish(it.uploadId, it.parts()) }) }
    }
    photos.zip(answers) { photo, answer ->
        when {
            answer is UploadSaid.Refused -> BackupEnd.Stopped(backupNotLanded(answer.code, answer.conflicted))
            // It names the file made here, or it says nothing of this one.
            answer is UploadSaid.Landed && (answer.node == null || answer.node.id.equals(photo.copy.id, ignoreCase = true)) -> BackupEnd.Landed(photo.copy)
            else -> BackupEnd.Stopped(BackupRefused(BackupStop.LATER, true))
        }
    }
} catch (error: Exception) {
    // Every byte is there, so none is given up for an answer that didn't come, or for a drive that can't be written to now.
    val why = stopsAll(error)
    photos.map { BackupEnd.Stopped(BackupRefused(why, kept = why != BackupStop.FOLDER_GONE)) }
}

private fun BackupSent.parts() = JSONArray(etags.mapIndexed { at, etag -> JSONObject().put("partNumber", at + 1).put("etag", etag) })

private fun Vault.settle(photo: BackupSent, end: BackupEnd, keep: (BackupSent, BackupStop) -> Unit) {
    when {
        end is BackupEnd.Landed -> Reservations.settled(context, photo.uploadId)
        end is BackupEnd.Stopped && end.refused.kept -> {
            keep(photo, end.refused.why)
            Reservations.settled(context, photo.uploadId)
        }
        else -> dropBackup(photo)
    }
}

/* Sent again as it was while no answer comes: the server answers a repeated batch with what became of the first. */
private fun <T> untilAnswered(ask: () -> T): T {
    var tries = 0
    while (true) {
        try { return ask() } catch (error: Exception) {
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
private fun stopsAll(error: Exception): BackupStop {
    error.rethrowIfCancelled()
    return when {
        error is NotAuthenticated || error is SessionEnded || error is ApiError && error.status == 426 -> throw error
        error is NotFound && error.said -> BackupStop.FOLDER_GONE
        error is ApiError && error.status == 501 && error.code == "unsupported" -> BackupStop.SERVER
        error is ApiError && error.held -> BackupStop.PAUSED
        // The family's keys change, or it isn't open here yet.
        error is FamilyFailure -> BackupStop.KEYS
        else -> BackupStop.LATER
    }
}
