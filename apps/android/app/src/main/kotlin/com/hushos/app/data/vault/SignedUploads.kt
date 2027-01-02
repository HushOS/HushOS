package com.hushos.app.data.vault

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.UploadHeard
import com.hushos.app.data.drive.addressesFor
import com.hushos.app.data.drive.beginSigned
import com.hushos.app.data.drive.cancelSigned
import com.hushos.app.data.drive.completeSigned
import com.hushos.app.data.drive.contentSuites
import com.hushos.app.data.drive.halves
import com.hushos.app.data.drive.putAddressed
import com.hushos.app.data.drive.putId
import com.hushos.app.data.drive.ScopedId
import com.hushos.app.data.drive.uploadStands
import com.hushos.app.data.drive.wire
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.transfers.UploadFinish
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.core.AddressedPart
import com.hushos.core.CoreException
import com.hushos.core.IdentityKeys
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKind
import com.hushos.core.RecordForm
import com.hushos.core.RecordToSign
import com.hushos.core.RecordWriter
import com.hushos.core.UploadFile
import com.hushos.core.UploadProgress
import com.hushos.core.UploadRequest
import com.hushos.core.UploadSealer
import com.hushos.core.UploadStep
import com.hushos.core.UploadVersion
import com.hushos.core.VersionContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.chunkLength
import com.hushos.core.historyKeyId
import com.hushos.core.signRecords
import com.hushos.core.uploadSuite
import org.json.JSONObject

/* Over at the server, and no file: the whole of it may be sent once more, under new ids. */
internal class UploadStartsOver : Exception()

/* The writer of what an account signs, as every record in version 2 names it. */
internal fun Vault.writer(keys: IdentityKeys) = RecordWriter.Account(api.session.userId, keys.keyVersion)

/*
 * What the next upload into `workspaceId` is sealed by, or null where it goes in content suite 3, as from every account whose keys
 * aren't version 3: the server is asked nothing for those. Throws where this account can't upload now, and never falls back.
 * `built`: whether this way of sending can write suite 4 yet.
 */
internal fun Vault.signedSealer(workspaceId: String, objectId: String, size: ULong, thumbnail: ByteArray?, built: Boolean): UploadSealer? {
    val identity = identityKeys().identityVersion
    if (uploadSuite(identity, if (identity < 3u) null else api.contentSuites()) == 3u) return null
    if (!built) throw CoreException.Input("Files can’t be uploaded right now. Try again later.")
    return UploadSealer(UploadFile(workspaceId, objectId, size, thumbnail, null))
}

/* Whether the version is there, for an upload that was signed and that the server has no more. Null where that can't be told now. */
internal fun Vault.isThere(workspaceId: String, file: Reservations.SignedFile): Boolean? = try {
    api.versions(file.nodeId, workspaceId).any { it.id.equals(file.versionId, ignoreCase = true) }
} catch (gone: NotFound) {
    if (gone.said) false else null
} catch (error: Exception) {
    error.rethrowIfCancelled()
    null
}

/*
 * Sends `plain` as `upload` seals it, and answers the file it became. `node`: what the begin says of the file, its name's signature
 * left out. What `job` left before is settled first. `onCompleting`: asked once the signature is noted, before anything of it may
 * be a file, and throws to stop.
 */
internal fun Vault.sendSigned(upload: UploadSealer, plain: Plain, fingerprint: String?, ws: String, nodeId: String, nodeKey: ByteArray, versionId: ScopedId, objectId: ScopedId,
                              node: JSONObject, job: String, onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit, progress: (Float) -> Unit): NodeView {
    if (job.isNotEmpty()) when (Reservations.settleJob(context, job, ::isThere) { id, at -> api.abortUpload(id, at) }) {
        Reservations.Settle.PENDING -> throw Unreachable()
        Reservations.Settle.LANDED -> throw Reservations.Landed()
        Reservations.Settle.CLEAR -> {}
    }
    // Only over a ledger that can be read.
    Reservations.requireReadable(context)
    val version = upload.version(VersionContext(ws, nodeId, versionId.id, objectId.id), nodeKey)
    val layout = upload.layout()
    val size = plain.size
    val beganAt = Reservations.now()
    val notes = object : UploadNotes {
        override fun begun(uploadId: String, expiresAt: Long?, mayBeThere: Boolean) {
            Reservations.reserved(context, uploadId, ws, job, beganAt, expiresAt, ledgerGeneration, Reservations.SignedFile(nodeId, versionId.id, mayBeThere))
            onBegun(Vault.BegunIds(ws, uploadId, nodeId, versionId.id))
            if (mayBeThere) onCompleting(uploadId)
        }
        override fun mayBeThere(uploadId: String) {
            Reservations.mayBeThere(context, uploadId, ledgerGeneration)
            onCompleting(uploadId)
        }
        override fun heldUntil(uploadId: String, expiresAt: Long) = Reservations.heldUntil(context, uploadId, expiresAt, ledgerGeneration)
        override fun landed(uploadId: String) { Reservations.completed(context, uploadId) }
        override fun over(uploadId: String) = Reservations.settled(context, uploadId)
    }
    val envelope = base64urlDecode(node.getString("metadataEnvelope"))
    val body = JSONObject().put("node", node).putId(versionId).putId(objectId).put("contentKeyEnvelope", base64urlEncode(version.envelope()))
        .put("contentNonce", base64urlEncode(upload.contentNonce())).put("keyId", base64urlEncode(historyKeyId(nodeKey)))
        .put("contentSuite", 4).put("chunkCount", layout.chunkCount.toLong()).put("ciphertextSize", layout.ciphertextSize.toString())
    var parts = 0
    fun told() = progress(Resumable.fraction(parts.toULong(), layout.chunkCount, layout.chunkBytes.toLong(), size))
    return HashingReader(plain.open()).use { reader ->
        val whole by lazy { reader.fingerprint() }
        val sending = SignedUpload(this, ws, upload, version, begin = { JSONObject(body.toString()) },
            name = RecordToSign.Name(MetadataStatement(ws, nodeId, NodeKind.FILE, 1uL), envelope, RecordForm.Written),
            read = { index -> plain.chunk(reader, (index * layout.chunkBytes).toLong(), chunkLength(size.toULong(), index).toInt()) },
            ready = { again ->
                // A job that was stopped throws here.
                told()
                if (fingerprint != null && whole != fingerprint) throw SourceChanged()
                sendingIntoFamily(ws)
                if (again) servedIdentityKeys() else identityKeys()
            },
            found = { isThere(ws, Reservations.SignedFile(nodeId, versionId.id, true)) }, notes = notes,
            heldFor = if (job.isNotEmpty()) UploadFinish.HELD_WAIT_MS else 0, sent = { parts = it; told() })
        try {
            // Without one: it landed, and somebody deleted it for good since.
            sending.run() ?: throw Reservations.Landed()
        } finally {
            sending.uploadId?.let(Reservations::idle)
        }
    }
}

/* What the phone keeps of an upload while it is on its way, in the ledger of reservations. */
internal interface UploadNotes {
    /* The server has it. `mayBeThere`: its begin had the signature, so it may become a file once its bytes are sent. */
    fun begun(uploadId: String, expiresAt: Long?, mayBeThere: Boolean)
    /* Before the signature leaves. What can't be noted isn't signed. */
    fun mayBeThere(uploadId: String)
    fun heldUntil(uploadId: String, expiresAt: Long)
    fun landed(uploadId: String)
    fun over(uploadId: String)
}

/*
 * One upload in content suite 4, from its begin to its end, on one thread. The core's table says what comes next (`UploadProgress`)
 * and what an answer means; this does it. Each part is sealed once, sent, and let go of, so one is in memory at a time.
 *
 * `begin`: what it is begun with beside its parts. `name`: the file's name record, where it brings one.
 * `ready`: everything that can still say no, asked each time before the version is signed: from then on the server may make a
 * file of it without the app. It answers with the keys to sign with (`again`: as the server has them now). `found`: whether the
 * version is there; null where nobody can tell.
 */
internal class SignedUpload(
    private val vault: Vault, private val ws: String, private val sealer: UploadSealer, private val version: UploadVersion,
    private val begin: () -> JSONObject, private val name: RecordToSign?,
    private val read: (index: ULong) -> ByteArray, private val ready: (again: Boolean) -> IdentityKeys, private val found: () -> Boolean?,
    private val notes: UploadNotes, private val heldFor: Long, private val sent: (parts: Int) -> Unit,
) {
    private var progress = UploadProgress(sealer, false, emptyList())
    var uploadId: String? = null
        private set
    private val sealed = HashMap<ULong, ByteArray>()
    private var stored = 0
    /* Set once everything was asked, for the one request that signs. */
    private var keys: IdentityKeys? = null
    /* The last request, to be sent again word for word, and what it was. */
    private var asked: Pair<UploadRequest, () -> UploadHeard>? = null
    private var last: UploadHeard? = null
    private var held = 0L
    /* A signature went out, or is about to. */
    private var marked = false

    /* The file it became, as its completion answered it. Whatever stops it, it is let go of, and that may find that it is there. */
    fun run(): NodeView? = try {
        go()
    } catch (over: UploadStartsOver) {
        throw over
    } catch (unsure: Reservations.Unsure) {
        throw unsure
    } catch (landed: Reservations.Landed) {
        throw landed
    } catch (later: Later) {
        throw later.why
    } catch (error: Exception) {
        if (letGo()) last?.node else throw error
    } finally {
        sealed.clear()
    }

    private class Later(val why: Exception) : Exception()

    private fun next(): UploadStep = progress.next(keys != null, MOST)

    private fun go(): NodeView? {
        var step = next()
        while (true) step = when (step) {
            is UploadStep.Go -> next()
            is UploadStep.Seal -> step.indexes.first().let { index -> sealed[index] = sealer.part(index, read(index)); next() }
            is UploadStep.Ask -> ask(step)
            is UploadStep.ReadyToSign -> { keys = ready(false); next() }
            is UploadStep.SignAgain -> { keys = ready(true); next() }
            is UploadStep.Put -> { step.parts.forEach(::send); next() }
            is UploadStep.Repeat -> { pause(step.after); again() }
            is UploadStep.AskState -> { pause(step.after); state() }
            is UploadStep.Complete -> { pause(step.after); complete(vault.api) }
            is UploadStep.Done -> { notes.landed(uploadId!!); return last?.node }
            // Not given up: the answer may be that it starts over, or that it is a file.
            is UploadStep.Cancel -> cancel(vault.api)
            is UploadStep.StartOver -> { uploadId?.let(notes::over); throw UploadStartsOver() }
            is UploadStep.LookForFile -> look()
            // Its keys changed while it was on its way, or something keeps it: let go of, and its refusal is the answer.
            is UploadStep.Conflicted, is UploadStep.Kept, is UploadStep.Refused, is UploadStep.Ended -> throw last?.refusal ?: Unreachable()
            is UploadStep.Later -> later()
            // Parts go one after another here: none is ever on its way while the next step is asked for.
            is UploadStep.Wait -> throw IllegalStateException("An upload waits for a part nobody sends.")
        }
    }

    private fun ask(step: UploadStep.Ask): UploadStep {
        pause(step.after)
        val parts = sealer.asks(step.indexes)
        val signing = keys.takeIf { step.sign }
        keys = null
        val id = uploadId
        if (signing != null && id != null) { notes.mayBeThere(id); marked = true }
        val whole = signing?.let { RecordToSign.Upload(sealer.recordToPublish(version), RecordForm.Written) }
        // Once, for every time this request goes out.
        val signed = listOfNotNull(name.takeIf { id == null }, whole).ifEmpty { null }
            ?.let { records -> (signing ?: vault.identityKeys()).let { signRecords(it.signingSeed, it.mlDsaSeed, vault.writer(it), records) } }
        if (id != null) return hear(UploadRequest.ADDRESSES) { vault.api.addressesFor(id, ws, parts, signed) }
        val body = begin().put("workspaceId", ws).put("parts", parts.wire())
        if (signed != null) {
            body.put("halves", signed.halves())
            if (name != null) body.getJSONObject("node").put("metadataSignature", signed.signatures.first())
            if (whole != null) body.put("versionSignature", signed.signatures.last())
        }
        // Word for word the same each time: the server compares one that comes again.
        return hear(UploadRequest.BEGIN) { vault.api.beginSigned(ws, JSONObject(body.toString())).also { if (it.uploadId != null) begun(it, whole != null) } }
    }

    private fun begun(said: UploadHeard, signed: Boolean) {
        if (uploadId != null) return
        uploadId = said.uploadId
        marked = signed
        notes.begun(said.uploadId!!, said.expiresAt, signed)
    }

    private fun hear(request: UploadRequest, send: () -> UploadHeard): UploadStep {
        asked = request to send
        val said = send()
        last = said
        val id = uploadId
        if (id != null && said.expiresAt != null) notes.heldUntil(id, said.expiresAt)
        return progress.answered(request, said.answer)
    }

    private fun again(): UploadStep = asked!!.let { (request, send) -> hear(request, send) }
    private fun state(): UploadStep = hear(UploadRequest.STATE) { vault.api.uploadStands(uploadId!!, ws) }
    private fun cancel(api: DriveApi): UploadStep = hear(UploadRequest.CANCEL) { api.cancelSigned(uploadId!!, ws) }
    private fun complete(api: DriveApi): UploadStep = hear(UploadRequest.COMPLETE) { api.completeSigned(uploadId!!, ws) }

    private fun send(part: AddressedPart) {
        val index = part.partNumber - 1uL
        val bytes = sealed[index] ?: return progress.bytesLost(index).also { progress.notStored(index) }
        if (bytes.size.toULong() != part.length || !vault.api.putAddressed(part, bytes)) return progress.notStored(index)
        sealed.remove(index)
        progress.stored(index)
        sent(++stored)
    }

    /* It failed for now. A family manager's pause is waited out where somebody sees that it waits. */
    private fun later(): UploadStep {
        val why = last?.refusal ?: Unreachable()
        if (why is ApiError && why.held && held < heldFor) {
            held += UploadFinish.HELD_LOOK_MS
            Resumable.pause(UploadFinish.HELD_LOOK_MS)
            progress = UploadProgress(sealer, marked, emptyList())
            return state()
        }
        throw Later(why)
    }

    private fun look(): Nothing {
        when (found()) {
            true -> { notes.landed(uploadId!!); throw Reservations.Landed() }
            false -> throw Reservations.Unsure()
            null -> throw Later(Unreachable())
        }
    }

    /*
     * Given up. True where it is a file all the same: it was finished before it could be stopped. On requests of its own, which the
     * session's end doesn't cut. One without an answer stays in the notes, and whoever comes next asks again.
     */
    private fun letGo(): Boolean {
        val api = DriveApi(vault.api.session)
        progress.giveUp()
        val id = uploadId ?: return false
        var tries = 0
        var step = progress.next(false, MOST)
        while (true) step = when (step) {
            is UploadStep.Cancel -> if (tries++ < TRIES) cancel(api) else return false
            is UploadStep.Complete -> if (tries++ < TRIES) complete(api) else return false
            is UploadStep.Repeat -> if (tries++ < TRIES) again() else return false
            is UploadStep.Done -> { notes.landed(id); return true }
            is UploadStep.LookForFile -> look()
            is UploadStep.Ended -> { notes.over(id); return false }
            else -> return false
        }
    }

    /* As long as the phone has no network nothing is asked, and no try is spent. */
    private fun pause(seconds: UInt) {
        if (seconds > 0u) Resumable.pause(seconds.toLong() * 1_000)
        var waited = 0L
        while (!Resumable.online(vault.context) && waited < OFFLINE_MS) { Resumable.pause(1_000); waited += 1_000 }
    }

    private companion object {
        /* How many parts one request may name (packages/drive/src/protocol.ts MAX_PART_URLS_PER_REQUEST). */
        const val MOST = 64u
        const val TRIES = 4
        const val OFFLINE_MS = 10 * 60_000L
    }
}
