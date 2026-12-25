package com.hushos.app.data.drive

import java.nio.ByteBuffer
import java.security.MessageDigest

/*
 * The part of a row that is big and asked for seldom: the JSON it came as, its envelopes and its signatures. A drive's rows
 * are all in memory; this part of them would be most of it, so a row the mirror keeps has it there and here only its digest.
 */
data class SealedParts(
    /* The row as the server sent it, for the mirror to keep byte for byte. */
    val json: String = "",
    val keyEnvelope: String = "", val metadataEnvelope: String = "", val metadataSignature: String? = null, val previousKey: PreviousKey? = null,
    val contentKeyEnvelope: String = "", val contentNonce: String = "", val contentSignature: String? = null,
) {
    /* Over every part, each with its length, so none passes for another. */
    internal fun digest(): RowDigest {
        val hash = MessageDigest.getInstance("SHA-256")
        for (part in listOf(json, keyEnvelope, metadataEnvelope, metadataSignature, previousKey?.envelope, previousKey?.epoch?.toString(), previousKey?.parentEpoch?.toString(),
            contentKeyEnvelope, contentNonce, contentSignature)) {
            val bytes = part?.toByteArray()
            hash.update(ByteBuffer.allocate(4).putInt(bytes?.size ?: -1).array())
            bytes?.let(hash::update)
        }
        return ByteBuffer.wrap(hash.digest()).run { RowDigest(getLong(), getLong(), getLong(), getLong()) }
    }
}

/* SHA-256, as four numbers: an array of its own for each row would cost more than what it holds. */
internal data class RowDigest(val a: Long, val b: Long, val c: Long, val d: Long)

/*
 * A row's parts couldn't be read back just now: the mirror doesn't have them, has the row as it is since a later change, or
 * the disk failed. It says nothing of the item: never that it is gone, changed or not signed. The next sync brings it again.
 */
class RowUnread(cause: Throwable? = null) : Refused("Couldn’t check", "HushOS couldn’t read this item just now. Try again.") {
    init { cause?.let { initCause(it) } }
}

/* Where kept rows are read back from: the mirror's own drive, or a family's folders in it. */
interface KeptRows {
    /* The rows as they stand there now, by id; one it doesn't have, or that doesn't read, is left out. */
    fun kept(workspaceId: String, ids: Collection<String>): Map<String, NodeView>
}

/* `held`, or what `from` keeps of the row under that digest. Equal by what is in it, whichever way it is held. */
class Sealed internal constructor(private val held: SealedParts?, private val from: KeptRows?, private val workspaceId: String, private val id: String, @Volatile private var known: RowDigest?) {
    constructor(parts: SealedParts) : this(parts, null, "", "", null)

    internal val digest: RowDigest get() = known ?: held!!.digest().also { known = it }

    /* The parts, read back where they are only kept; throws RowUnread. Never several rows one by one: `whole` reads them in one go. */
    val parts: SealedParts get() {
        held?.let { return it }
        val row = try { from!!.kept(workspaceId, listOf(id))[id] } catch (error: android.database.SQLException) { throw RowUnread(error) }
        return row?.sealed?.held?.takeIf { it.digest() == digest } ?: throw RowUnread()
    }

    /* Whether `parts` answers without the disk. */
    val atHand: Boolean get() = held != null

    internal fun keptBy(rows: KeptRows, workspaceId: String, id: String) = Sealed(held, rows, workspaceId, id, digest)
    internal fun light() = if (held == null || from == null) this else Sealed(null, from, workspaceId, id, digest)
    internal fun of(workspaceId: String) = if (from == null) this else Sealed(held, from, workspaceId, id, known)
    internal fun source() = from.takeIf { held == null }

    override fun equals(other: Any?): Boolean = this === other || (other is Sealed && if (held != null && other.held != null) held == other.held else digest == other.digest)
    override fun hashCode(): Int = digest.hashCode()
    override fun toString(): String = "Sealed(${digest.a.toULong().toString(16)}, ${if (held != null) "held" else "kept"})"
}

internal fun NodeView.sealedAs(now: Sealed) = copy(sealed = now, currentVersion = currentVersion?.let { if (it.sealed == sealed) it.copy(sealed = now) else it })

/* As `rows` keeps it by now: only its digest stays here (`light`), until it is asked for. */
fun NodeView.keptBy(rows: KeptRows): NodeView = sealedAs(sealed.keptBy(rows, workspaceId, id))
fun NodeView.light(): NodeView = sealed.light().let { if (it === sealed) this else sealedAs(it) }

/* Whether every part of the row and of its version, which may be another row's (`versionInFull`), answers without the disk. */
val NodeView.atHand: Boolean get() = sealed.atHand && currentVersion?.sealed?.atHand != false

private object Nowhere : KeptRows {
    override fun kept(workspaceId: String, ids: Collection<String>) = emptyMap<String, NodeView>()
}

/* The row as one that couldn't be read back: asked for its envelopes, or its version's, it says so, and never looks for them again. */
fun NodeView.unreadable(): NodeView {
    fun Sealed.nowhere() = if (atHand) this else Sealed(null, Nowhere, workspaceId, id, digest)
    return copy(sealed = sealed.nowhere(), currentVersion = currentVersion?.let { it.copy(sealed = it.sealed.nowhere()) })
}

/* The row with its parts in it, its version's too; throws RowUnread. */
fun NodeView.whole(): NodeView {
    val row = if (sealed.source() == null) this else listOf(this).whole()[0] ?: throw RowUnread()
    val version = row.currentVersion?.takeIf { !it.sealed.atHand } ?: return row
    return row.copy(currentVersion = version.copy(sealed = Sealed(version.sealed.parts)))
}

/* The same, or null where it couldn't be read back. */
fun NodeView.wholeOrNull(): NodeView? = try { whole() } catch (_: RowUnread) { null }

/*
 * The same for many, in one go; null for one that couldn't be. A long list goes in parts (`readInParts`), or they are all in
 * memory again. `orFail`: a disk that fails is thrown, for one whose rows must not be passed over.
 */
fun List<NodeView>.whole(orFail: Boolean = false): List<NodeView?> {
    val read = HashMap<Sealed, NodeView>()
    for ((place, rows) in filter { it.sealed.source() != null }.groupBy { it.sealed.source()!! to it.workspaceId }) {
        val (from, workspaceId) = place
        val kept = try { from.kept(workspaceId, rows.map { it.id }) } catch (error: android.database.SQLException) { if (orFail) throw error else continue }
        for (row in rows) kept[row.id]?.takeIf { it.sealed == row.sealed }?.let { read[row.sealed] = it }
    }
    return map { row -> if (row.sealed.source() == null) row else read[row.sealed]?.let { row.sealedAs(it.sealed.keptBy(row.sealed.source()!!, row.workspaceId, row.id)) } }
}

/* Its version to go on with beside another row: with its envelope in it, as the mirror will hold that other row by then. */
fun NodeView.versionInFull(): VersionView? = (wholeOrNull() ?: this).currentVersion

/* What `read` makes of each row in full, a few hundred in memory at a time; null for one that couldn't be read back. */
fun <T> List<NodeView>.readInParts(read: (NodeView) -> T): List<T?> = chunked(500).flatMap { part -> part.whole().map { it?.let(read) } }
