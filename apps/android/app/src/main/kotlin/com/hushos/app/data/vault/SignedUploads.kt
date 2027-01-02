package com.hushos.app.data.vault

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.PhoneFull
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
import com.hushos.app.data.trust.TrustUnavailable
import com.hushos.core.AddressedPart
import com.hushos.core.CoreException
import com.hushos.core.IdentityKeys
import com.hushos.core.Integrity
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKind
import com.hushos.core.RecordForm
import com.hushos.core.RecordToSign
import com.hushos.core.RecordWriter
import com.hushos.core.SignedRecords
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
    if (uploadSuite(identity, if (identity < 3u) null else TakenSuites.of(api)) == 3u) return null
    if (!built) throw CoreException.Input("Files can’t be uploaded right now. Try again later.")
    return UploadSealer(UploadFile(workspaceId, objectId, size, thumbnail, null))
}

/* What a server that takes suite 4 said, for a few minutes: many small files don't ask once each. Any other answer is asked again. */
internal object TakenSuites {
    private const val GOOD_FOR_MS = 5 * 60_000L
    private val said = java.util.concurrent.ConcurrentHashMap<String, Pair<Long, List<UInt>>>()

    fun of(api: DriveApi): List<UInt>? {
        val now = android.os.SystemClock.elapsedRealtime()
        said[api.session.origin]?.let { (at, suites) -> if (now - at in 0 until GOOD_FOR_MS) return suites }
        return api.contentSuites()?.also { if (4u in it) said[api.session.origin] = now to it }
    }

    /* It refused an upload, perhaps for its suite: it is asked before the next one. */
    fun refused(api: DriveApi) { said.remove(api.session.origin) }
}

/* Looks for the version of an upload that was signed and that the server has no more. */
internal fun Vault.lookFor(workspaceId: String, file: Reservations.SignedFile): Reservations.Look = try {
    if (api.versions(file.nodeId, workspaceId).any { it.id.equals(file.versionId, ignoreCase = true) }) Reservations.Look.THERE else Reservations.Look.GONE
} catch (gone: NotFound) {
    if (gone.said) Reservations.Look.GONE else Reservations.Look.UNKNOWN
} catch (error: ApiError) {
    if (error.notServed) Reservations.Look.CLOSED else Reservations.Look.UNKNOWN
} catch (error: Exception) {
    error.rethrowIfCancelled()
    Reservations.Look.UNKNOWN
}

/*
 * Sends `plain` as `upload` seals it, and answers the file it became. `node`: what the begin says of the file, its name's signature
 * left out. What `job` left before is settled first. `onCompleting`: asked once the signature is noted, before anything of it may
 * be a file, and throws to stop.
 */
internal fun Vault.sendSigned(upload: UploadSealer, plain: Plain, fingerprint: String?, ws: String, nodeId: String, nodeKey: ByteArray, versionId: ScopedId, objectId: ScopedId,
                              node: JSONObject, job: String, onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit, progress: (Float) -> Unit): NodeView {
    if (job.isNotEmpty()) when (Reservations.settleJob(context, job, ::lookFor) { id, at -> api.abortUpload(id, at) }) {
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
        override fun begun(uploadId: String, expiresAt: Long?, mayBeThere: Boolean, noted: () -> Unit) {
            noting { Reservations.reserved(context, uploadId, ws, job, beganAt, expiresAt, ledgerGeneration, Reservations.SignedFile(nodeId, versionId.id, mayBeThere)) }
            noted()
            onBegun(Vault.BegunIds(ws, uploadId, nodeId, versionId.id))
            if (mayBeThere) onCompleting(uploadId)
        }
        override fun mayBeThere(uploadId: String) {
            noting { Reservations.mayBeThere(context, uploadId, ledgerGeneration) }
            onCompleting(uploadId)
        }
        override fun heldUntil(uploadId: String, expiresAt: Long) = Reservations.heldUntil(context, uploadId, expiresAt, ledgerGeneration)
        override fun landed(uploadId: String) { Reservations.completed(context, uploadId) }
        override fun over(uploadId: String) = Reservations.settled(context, uploadId)
        override fun lookedFor(uploadId: String) = Reservations.lookedFor(context, uploadId, ledgerGeneration)
    }
    // A new version comes without one: the file has a name.
    val envelope = node.optString("metadataEnvelope").ifEmpty { null }?.let(::base64urlDecode)
    val body = JSONObject().put("node", node).putId(versionId).putId(objectId).put("contentKeyEnvelope", base64urlEncode(version.envelope()))
        .put("contentNonce", base64urlEncode(upload.contentNonce())).put("keyId", base64urlEncode(historyKeyId(nodeKey)))
        .put("contentSuite", 4).put("chunkCount", layout.chunkCount.toLong()).put("ciphertextSize", layout.ciphertextSize.toString())
    var parts = 0
    fun told() = progress(Resumable.fraction(parts.toULong(), layout.chunkCount, layout.chunkBytes.toLong(), size))
    return HashingReader(plain.open()).use { reader ->
        val whole by lazy { reader.fingerprint() }
        val sending = SignedUpload(this, ws, upload, version, begin = { JSONObject(body.toString()) },
            name = envelope?.let { RecordToSign.Name(MetadataStatement(ws, nodeId, NodeKind.FILE, 1uL), it, RecordForm.Written) },
            read = { index -> plain.chunk(reader, (index * layout.chunkBytes).toLong(), chunkLength(size.toULong(), index).toInt()) },
            ready = { again ->
                // A job that was stopped throws here.
                told()
                if (fingerprint != null && whole != fingerprint) throw SourceChanged()
                sendingIntoFamily(ws)
                if (again) servedIdentityKeys() else identityKeys()
            },
            look = { lookFor(ws, Reservations.SignedFile(nodeId, versionId.id, true)) }, notes = notes,
            heldFor = if (job.isNotEmpty()) UploadFinish.HELD_WAIT_MS else 0, sent = { parts = it; told() })
        try {
            // Without one: it landed, and somebody deleted it for good since.
            sending.run() ?: throw Reservations.Landed()
        } finally {
            sending.uploadId?.let(Reservations::idle)
        }
    }
}

/* A ledger the disk doesn't take is no connection of theirs, and no try later mends it: the row says so. */
private fun noting(write: () -> Unit) = try { write() } catch (unread: Reservations.LedgerUnreadable) { throw unread } catch (_: java.io.IOException) { throw PhoneFull() }

/*
 * A name signed again for a file this account gave a new version, in version 2; null for keys that sign version 1. `prior`: as
 * `metadataSignature` has it, which says the same in version 1.
 */
internal fun Vault.signedName(statement: MetadataStatement, envelope: ByteArray, prior: Integrity?): SignedRecords? = identityKeys().takeIf { it.identityVersion >= 3u }?.let {
    val form = when (prior) {
        null, Integrity.VERIFIED -> RecordForm.Written
        Integrity.SAVED_FROM_LINK -> RecordForm.Saved
        Integrity.UNCHECKED -> throw TrustUnavailable()
        else -> RecordForm.Resealed
    }
    signRecords(it.signingSeed, it.mlDsaSeed, writer(it), listOf(RecordToSign.Name(statement, envelope, form)))
}

/* What the phone keeps of an upload while it is on its way, in the ledger of reservations. */
internal interface UploadNotes {
    /* The server has it. `mayBeThere`: its begin had the signature, so it may become a file once its bytes are sent. `noted`: told once it is. */
    fun begun(uploadId: String, expiresAt: Long?, mayBeThere: Boolean, noted: () -> Unit)
    /* Before the signature leaves. What can't be noted isn't signed. */
    fun mayBeThere(uploadId: String)
    fun heldUntil(uploadId: String, expiresAt: Long)
    fun landed(uploadId: String)
    fun over(uploadId: String)
    /* Neither the upload nor its file is there. */
    fun lookedFor(uploadId: String)
}

/*
 * One upload in content suite 4, from its begin to its end, on one thread. The core's table says what comes next (`UploadProgress`)
 * and what an answer means; this does it. Each part is sealed once, sent, and let go of, so one is in memory at a time.
 *
 * `begin`: what it is begun with beside its parts. `name`: the file's name record, where it brings one.
 * `ready`: everything that can still say no, asked each time before the version is signed: from then on the server may make a
 * file of it without the app. It answers with the keys to sign with (`again`: as the server has them now). `look`:
 * for the version, where the server has no such upload.
 */
internal class SignedUpload(
    private val vault: Vault, private val ws: String, private val sealer: UploadSealer, private val version: UploadVersion,
    private val begin: () -> JSONObject, private val name: RecordToSign?,
    private val read: (index: ULong) -> ByteArray, private val ready: (again: Boolean) -> IdentityKeys, private val look: () -> Reservations.Look,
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
    /* The phone's ledger has it. */
    private var noted = false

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
        // Why it stopped is what counts, whatever letting go of it met. Only one that the phone couldn't note is asked about again first.
        val there = letGo()
        if (there == true) last?.node else throw if (there == null && uploadId != null && !noted) Unreachable() else error
    } finally {
        sealed.clear()
    }

    private class Later(val why: Exception) : Exception()

    /* It stays as it is, for the next run. One that was stopped has none: it throws here, and is let go of. */
    private fun later(why: Exception): Later { sent(stored); return Later(why) }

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
            // `name`: whether a name record goes along. No upload here has one for its end: a name is signed again once it landed.
            is UploadStep.Complete -> { pause(step.after); complete(vault.api) }
            is UploadStep.Done -> { notes.landed(uploadId!!); return last?.node }
            // Not given up: the answer may be that it starts over, or that it is a file.
            is UploadStep.Cancel -> cancel(vault.api)
            is UploadStep.StartOver -> { uploadId?.let(notes::over); throw UploadStartsOver() }
            is UploadStep.LookForFile -> throw if (landed() == null) later(Unreachable()) else Reservations.Landed()
            is UploadStep.Kept -> if (waitsOut()) state() else throw last?.refusal ?: Unreachable()
            // Keys changed while it was on its way, or it was refused: let go of, and the refusal is the answer.
            is UploadStep.Conflicted, is UploadStep.Ended -> throw last?.refusal ?: Unreachable()
            is UploadStep.Refused -> { TakenSuites.refused(vault.api); throw last?.refusal ?: Unreachable() }
            is UploadStep.Later -> if (waitsOut()) state() else throw later(last?.refusal ?: Unreachable())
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
        notes.begun(said.uploadId!!, said.expiresAt, signed) { noted = true }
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
        // One that was stopped throws here: with its last part the server may make a file of it.
        sent(stored)
        val index = part.partNumber - 1uL
        val bytes = sealed[index] ?: return progress.bytesLost(index).also { progress.notStored(index) }
        if (bytes.size.toULong() != part.length || !vault.api.putAddressed(part, bytes)) return progress.notStored(index)
        sealed.remove(index)
        progress.stored(index)
        sent(++stored)
    }

    /* A family manager's pause is waited out where somebody sees that it waits. True: it is time to look again. */
    private fun waitsOut(): Boolean {
        val why = last?.refusal
        if (why !is ApiError || !why.held || held >= heldFor) return false
        held += UploadFinish.HELD_LOOK_MS
        rest(UploadFinish.HELD_LOOK_MS)
        progress = UploadProgress(sealer, marked, emptyList())
        return true
    }

    /* Whether its file is there, null where nobody can tell now. Throws where it is nowhere. */
    private fun landed(): Boolean? = when (look()) {
        Reservations.Look.THERE -> { notes.landed(uploadId!!); true }
        Reservations.Look.GONE -> { notes.lookedFor(uploadId!!); throw Reservations.Unsure() }
        Reservations.Look.CLOSED, Reservations.Look.UNKNOWN -> null
    }

    /*
     * Given up. True where it is a file all the same (it was finished before it could be stopped), false where it is over, null where
     * that isn't known: it stays in the notes, and whoever comes next asks again. Throws Landed and Unsure, and nothing else. On
     * requests of its own, which the session's end doesn't cut.
     */
    private fun letGo(): Boolean? = try { ends() } catch (landed: Reservations.Landed) { throw landed } catch (unsure: Reservations.Unsure) { throw unsure } catch (_: Exception) { null }

    private fun ends(): Boolean? {
        val api = DriveApi(vault.api.session)
        progress.giveUp()
        val id = uploadId ?: return false
        var tries = 0
        var step = progress.next(false, MOST)
        while (true) step = when (step) {
            is UploadStep.Cancel -> if (tries++ < TRIES) cancel(api) else return null
            is UploadStep.Complete -> if (tries++ < TRIES) complete(api) else return null
            is UploadStep.Repeat -> if (tries++ < TRIES) again() else return null
            is UploadStep.Done -> { notes.landed(id); return true }
            is UploadStep.LookForFile -> if (landed() == null) return null else throw Reservations.Landed()
            is UploadStep.Ended -> { notes.over(id); return false }
            else -> return null
        }
    }

    /* As long as the phone has no network nothing is asked, and no try is spent. */
    private fun pause(seconds: UInt) {
        rest(seconds.toLong() * 1_000)
        var waited = 0L
        while (!Resumable.online(vault.context) && waited < OFFLINE_MS) { rest(1_000); waited += 1_000 }
    }

    /* A second at a time: one that is stopped meanwhile throws here (`sent`). */
    private fun rest(ms: Long) {
        for (second in 0 until ms / 1_000) { Resumable.pause(1_000); sent(stored) }
    }

    private companion object {
        /* How many parts one request may name (packages/drive/src/protocol.ts MAX_PART_URLS_PER_REQUEST). */
        const val MOST = 64u
        const val TRIES = 4
        const val OFFLINE_MS = 10 * 60_000L
    }
}
