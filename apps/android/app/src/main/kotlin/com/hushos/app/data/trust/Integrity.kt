package com.hushos.app.data.trust

import com.hushos.app.data.account.AccountPartUnopened
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.Unreachable
import kotlinx.coroutines.async
import com.hushos.core.Integrity
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKind
import com.hushos.core.TrustedKeys
import com.hushos.core.VersionStatement
import com.hushos.core.base64urlDecode
import com.hushos.core.metadataCopySign
import com.hushos.core.metadataIntegrity
import com.hushos.core.metadataResealSign
import com.hushos.core.metadataSign
import com.hushos.core.shownAddress
import com.hushos.core.shownName
import com.hushos.core.versionCopySign
import com.hushos.core.versionIntegrity
import com.hushos.core.versionResealSign
import com.hushos.core.versionSign
import com.hushos.core.onlyVersion2Noted
import org.json.JSONObject

/*
 * The signing keys this person trusts, by account (docs/integrity-design.md, "Reading" and "Retired keys"): their own,
 * the current one proven against its seed when the identity opened and the earlier ones from their own history; and
 * each verified contact's pinned key with the earlier ones a checked succession vouched for. Only a current key can
 * verify; an earlier one can only make a record `RetiredKey`. Anyone else has none, so what they signed reads as an
 * unknown signer, never as verified. Names come from here too: "you", a checked contact's name, or nobody.
 */
class Trust private constructor(
    val userId: String,
    private val own: TrustedKeys,
    private val contacts: Map<String, TrustedKeys>,
    private val names: Map<String, String>,
    /* People pinned whose pin vouches for nothing (legacy or malformed), by id: their address and name, where "Check it’s Maya" can start. */
    private val unchecked: Map<String, Pair<String, String>>,
    /* The address of each contact whose keys count, to check them by (Info's "Check it’s Maya"). */
    private val emails: Map<String, String> = emptyMap(),
) {
    /* Whether both say the same of everybody: each load makes a new one. */
    fun sameAs(other: Trust): Boolean {
        fun same(a: List<ByteArray>, b: List<ByteArray>) = a.size == b.size && a.indices.all { a[it].contentEquals(b[it]) }
        fun same(a: TrustedKeys, b: TrustedKeys) =
            a.seen == b.seen && a.current.contentEquals(b.current) && same(a.retired, b.retired) && same(a.onlyVersion2, b.onlyVersion2)
        return this === other || userId == other.userId && names == other.names && unchecked == other.unchecked && emails == other.emails &&
            same(own, other.own) && contacts.keys == other.contacts.keys && contacts.all { (id, keys) -> same(keys, other.contacts.getValue(id)) }
    }

    fun emailOf(signerId: String): String? = emails[signerId.lowercase()]?.ifEmpty { null }

    fun keysFor(signerId: String?): TrustedKeys? = when {
        signerId == null -> null
        signerId.equals(userId, ignoreCase = true) -> own
        else -> contacts[signerId.lowercase()]
    }

    /* Who wrote it, as this person can name them: never from what the server says, which is an account id alone. */
    fun writer(signerId: String?): Writer = when {
        signerId == null -> Writer.Unknown(null)
        signerId.equals(userId, ignoreCase = true) -> Writer.You
        else -> names[signerId.lowercase()]?.let { Writer.Contact(it) }
            ?: unchecked[signerId.lowercase()]?.let { (email, name) -> Writer.Unknown(email, name) } ?: Writer.Unknown(null)
    }

    companion object {
        /*
         * `ownCurrent` is the signing key of the identity opened now; `ownEarlier` those of the identities it replaced.
         * `pins` as this phone's guard allows them (Vault.effectivePins). A verified pin verifies; a first-seen one reads
         * `Seen` (no mark, "Not verified" in Info); anything else vouches for nobody, and a pinned key that does not
         * decode is left out rather than trusted in part.
         */
        fun of(userId: String, ownCurrent: ByteArray, ownEarlier: List<ByteArray>, pins: Collection<ContactPin>): Trust {
            val contacts = HashMap<String, TrustedKeys>()
            val names = HashMap<String, String>()
            val unchecked = HashMap<String, Pair<String, String>>()
            val emails = HashMap<String, String>()
            for (pin in pins) {
                val id = pin.userId.lowercase()
                if (id == userId.lowercase()) continue
                val current = if (pin.held) runCatching { base64urlDecode(pin.signingPublicKey) }.getOrNull() else null
                if (current == null) { if (pin.email.isNotEmpty()) unchecked[id] = pin.email to pin.name; continue }
                contacts[id] = TrustedKeys(current, pin.previousSigningKeys.mapNotNull { runCatching { base64urlDecode(it) }.getOrNull() },
                    seen = !pin.verified, onlyVersion2 = onlyVersion2Noted(listOf(pin.onlyVersion2)))
                // Their own words: what every line that names them says (the core's shown_name).
                names[id] = shownName(pin.name) ?: shownAddress(pin.email) ?: "Someone"
                emails[id] = pin.email
            }
            return Trust(userId, TrustedKeys(ownCurrent, ownEarlier.filter { !it.contentEquals(ownCurrent) }), contacts, names, unchecked, emails)
        }
    }
}

/* Who a record's writer is to this person. `Unknown.email` is set when there is someone to check by address (a pin that vouches for nothing). */
sealed interface Writer {
    data object You : Writer
    data class Contact(val name: String) : Writer
    data class Unknown(val email: String?, val name: String = "") : Writer
}

/* Why a record is not verified, and who wrote it as this person can name them. Verified records have none. */
data class Unverified(val integrity: Integrity, val signerId: String?, val writer: Writer) {
    companion object {
        /* Nothing could be checked: whom this person trusts did not load. Never shown as clean. */
        fun unchecked(signerId: String? = null) = Unverified(Integrity.UNCHECKED, signerId, Writer.Unknown(null))

        /*
         * The editor's mark over text restored from another version than the one read (`contentUnknown`): never the read
         * version's clean verdict; a mark the row already has stands, a clean row shows Couldn't check.
         */
        fun overRestored(read: Unverified?, contentUnknown: Boolean) = if (contentUnknown) read ?: unchecked() else read
    }
}

/*
 * Which verdict a row shows when its name and its content disagree: the clearest warning wins. Saved from a link is
 * no warning, but it says more than verified (Info names it), so it ranks just above.
 */
internal fun severity(integrity: Integrity) = when (integrity) {
    Integrity.VERIFIED -> 0
    // Signed by someone first seen and not checked: no mark, but Info says who added it and that nobody checked.
    Integrity.SEEN -> 1
    Integrity.SAVED_FROM_LINK -> 2
    Integrity.RESEALED -> 3
    Integrity.UNSIGNED -> 4
    Integrity.RETIRED_KEY -> 5
    Integrity.UNKNOWN_SIGNER -> 6
    Integrity.UNCHECKED -> 7
    Integrity.BAD_SIGNATURE -> 8
}

/*
 * What carries no mark: a record that verified, one whose writer this person's devices first saw (nothing is wrong,
 * nobody checked: docs/optional-verification.md 2.6), and one this person or a contact saved from a link.
 */
private fun unmarked(integrity: Integrity) = integrity == Integrity.VERIFIED || integrity == Integrity.SEEN || integrity == Integrity.SAVED_FROM_LINK

/* Malformed base64 is no signature this device can check: verification fails on it as on any wrong one. */
private fun signatureBytes(value: String?): ByteArray? = value?.let { runCatching { base64urlDecode(it) }.getOrDefault(ByteArray(0)) }

/*
 * A node's metadata verdict against the keys trusted for the account the server names as its writer. No trust set
 * (it did not load) or a check that throws is `Unchecked`, never a pass.
 */
fun metadataVerdict(node: NodeView, trust: Trust?): Integrity {
    trust ?: return Integrity.UNCHECKED
    return try {
        // Its envelope and signature read back first, or nothing was checked (RowUnread).
        val sealed = node.sealed.parts
        metadataIntegrity(
            trust.keysFor(node.metadataSigner?.id),
            MetadataStatement(node.workspaceId, node.id, if (node.isFolder) NodeKind.FOLDER else NodeKind.FILE, node.metadataVersion),
            base64urlDecode(sealed.metadataEnvelope), signatureBytes(sealed.metadataSignature),
        )
    } catch (error: Exception) {
        Integrity.UNCHECKED
    }
}

/* A version's verdict, as `metadataVerdict`: the version as served, its signer and signature, under the node it belongs to. */
fun versionVerdict(
    workspaceId: String, nodeId: String, versionId: String, objectId: String, contentSuite: UInt, contentKeyEnvelope: String,
    signerId: String?, signature: String?, trust: Trust?,
): Integrity {
    trust ?: return Integrity.UNCHECKED
    return try {
        versionIntegrity(
            trust.keysFor(signerId), VersionStatement(workspaceId, nodeId, versionId, objectId, contentSuite),
            base64urlDecode(contentKeyEnvelope), signatureBytes(signature),
        )
    } catch (error: Exception) {
        Integrity.UNCHECKED
    }
}

fun versionVerdict(node: NodeView, trust: Trust?): Integrity? = node.currentVersion?.takeIf { !node.isFolder }?.let { version ->
    trust ?: return Integrity.UNCHECKED
    // Its envelope and signature can't be read back just now: nothing was checked.
    val sealed = runCatching { version.sealed.parts }.getOrNull() ?: return Integrity.UNCHECKED
    versionVerdict(node.workspaceId, node.id, version.id, version.objectId, version.contentSuite, sealed.contentKeyEnvelope, version.signer?.id, sealed.contentSignature, trust)
}

/*
 * A node's metadata and its current version, each checked against the keys trusted for the account the server names
 * as its writer, the worse of the two first: a forged version under an honest name is as untrustworthy as a forged
 * name.
 */
private fun worstOf(node: NodeView, trust: Trust): Unverified {
    val metadataId = node.metadataSigner?.id
    var worst = Unverified(metadataVerdict(node, trust), metadataId, trust.writer(metadataId))
    versionVerdict(node, trust)?.let { content ->
        val versionId = node.currentVersion?.signer?.id
        if (severity(content) > severity(worst.integrity)) worst = Unverified(content, versionId, trust.writer(versionId))
    }
    return worst
}

/*
 * The mark a row shows: the worse of its two records, or none when both verified or were saved from a link. Without
 * a trust set every record is `Unchecked`: failing to load is never clean.
 */
fun unverifiedOf(node: NodeView, trust: Trust?): Unverified? {
    if (trust == null) return Unverified.unchecked(node.metadataSigner?.id)
    return worstOf(node, trust).takeIf { !unmarked(it.integrity) }
}

/*
 * Who saved this item from a link, when that is the whole story (docs/integrity-design.md, "Saved copies, by where
 * they came from"): no mark, and Info says so in a neutral line. Null for anything verified outright or unverified.
 */
fun savedFromLinkOf(node: NodeView, trust: Trust?): Writer? {
    trust ?: return null
    val worst = worstOf(node, trust)
    return if (worst.integrity == Integrity.SAVED_FROM_LINK) worst.writer else null
}

/*
 * Who made a file that a tool made from one sent through a link: this person or a contact they checked, by the content's
 * writer. Its records say saved, as those of what it was made from do. Null where a mark speaks, and for one nobody checked
 * (seenByOf).
 */
fun makerOf(node: NodeView, trust: Trust?): String? {
    trust ?: return null
    if (!unmarked(worstOf(node, trust).integrity)) return null
    val verdict = versionVerdict(node, trust)
    if (verdict != Integrity.VERIFIED && verdict != Integrity.SAVED_FROM_LINK) return null
    return when (val writer = trust.writer(node.currentVersion?.signer?.id)) {
        Writer.You -> "You"
        is Writer.Contact -> writer.name
        is Writer.Unknown -> null
    }
}

/*
 * Who added an item whose writer this person's devices first saw and nobody checked (2.6, 6.4): the name and account
 * id, for Info's "Added by" with "Not verified". Null when a mark speaks instead, when every record verified, or when
 * nobody can be named. The content's writer first: who added what is there now.
 */
data class SeenBy(val name: String, val id: String, val email: String?)

/*
 * How a writer is named in a line about what they wrote. The name is their own words: one line of at most 64 characters,
 * without what is invisible or turns what follows it (the core's shown_name). `email`: the address to say beside it, for a
 * family's member, whose name the server serves (D10); cleaned the same and whole, as it tells two people of one name apart,
 * and alone where nothing of the name can be shown.
 */
fun writerName(name: String, email: String? = null): String {
    val address = email?.let(::shownAddress)
    val shown = shownName(name) ?: return address ?: "Someone"
    return if (address == null || address.equals(shown, ignoreCase = true)) shown else "$shown ($address)"
}

/* A person in a line about them: their name as above, or their address where nothing of it can be shown; null where neither can. */
fun lineName(name: String, email: String?): String? = shownName(name) ?: email?.let(::shownAddress)

fun seenByOf(node: NodeView, trust: Trust?): SeenBy? {
    trust ?: return null
    if (!unmarked(worstOf(node, trust).integrity)) return null
    val records = listOfNotNull(versionVerdict(node, trust)?.let { it to node.currentVersion?.signer?.id }, metadataVerdict(node, trust) to node.metadataSigner?.id)
    for ((integrity, signer) in records) {
        if (integrity != Integrity.SEEN || signer == null) continue
        (trust.writer(signer) as? Writer.Contact)?.let { return SeenBy(it.name, signer, trust.emailOf(signer)) }
    }
    return null
}

/* Info's line for a copy saved from a link: who saved it, as this person can name them, and what that can't say. */
fun savedFromLinkLine(writer: Writer): String = when (writer) {
    Writer.You -> "Saved from a link by you. HushOS can’t confirm who made the original."
    is Writer.Contact -> "Saved from a link by ${writer.name}. HushOS can’t confirm who made the original."
    // A saved signature only checks under keys this person trusts, so the saver is always named; never guessed.
    is Writer.Unknown -> "Saved from a link. HushOS can’t confirm who made the original."
}

/*
 * What the Unverified mark explains, per case, in calm words (docs/optional-verification.md 6.12). A stripped signature
 * and an unknown writer read alike ("HushOS can't tell who wrote this"), so a server cannot pick the milder warning;
 * only a writer this person's pins name is named.
 */
fun Unverified.explanation(): String = when (integrity) {
    Integrity.UNCHECKED -> "HushOS couldn’t check this right now."
    Integrity.UNSIGNED, Integrity.UNKNOWN_SIGNER -> "HushOS can’t tell who wrote this."
    Integrity.BAD_SIGNATURE -> when (val who = writer) {
        Writer.You -> "HushOS couldn’t confirm this was written by you."
        is Writer.Contact -> "HushOS couldn’t confirm this was written by ${firstNameOf(who.name)}."
        is Writer.Unknown -> "HushOS couldn’t confirm who wrote this."
    }
    Integrity.RESEALED -> when (val who = writer) {
        Writer.You -> "Re-locked by you; HushOS couldn’t confirm who wrote it before."
        is Writer.Contact -> "Re-locked by ${who.name}; HushOS couldn’t confirm who wrote it before."
        is Writer.Unknown -> "Re-locked by someone you haven’t checked; HushOS couldn’t confirm who wrote it before."
    }
    Integrity.RETIRED_KEY -> when (val who = writer) {
        Writer.You -> "Signed with keys you have since replaced."
        is Writer.Contact -> "Signed with keys ${who.name} has since replaced."
        is Writer.Unknown -> "Signed with keys its writer has since replaced."
    }
    // None carries a mark, so none is explained as one.
    Integrity.VERIFIED, Integrity.SEEN, Integrity.SAVED_FROM_LINK -> ""
}

/*
 * Who a mark's way out checks (6.12): someone in Contacts whose pin vouches for nothing, by their address (Check it's
 * Maya); someone nobody pinned, found by their email first (Check who wrote this), where only the writer's account is
 * taken. Null when there is nobody to check.
 */
data class CheckTarget(val id: String, val email: String, val name: String, val pinned: Boolean)

val Unverified.checkTarget: CheckTarget? get() {
    if (integrity != Integrity.UNKNOWN_SIGNER) return null
    val id = signerId ?: return null
    val who = writer as? Writer.Unknown ?: return null
    return if (who.email != null) CheckTarget(id, who.email, who.name, pinned = true) else CheckTarget(id, "", "", pinned = false)
}

/*
 * Whom this person trusts, as the screens hold it: not asked yet, loaded, or failed to load. Failed is never treated as
 * clean: every record shows the Couldn't check mark until a retry loads it.
 */
sealed interface TrustState {
    data object Loading : TrustState
    data class Ready(val trust: Trust) : TrustState
    data object Failed : TrustState

    fun sameAs(other: TrustState): Boolean = this == other || this is Ready && other is Ready && trust.sameAs(other.trust)

    /*
     * The state after a load. Without a network the trust set already loaded stays (it is what this person trusted a
     * moment ago, and offline nothing new arrives to check); any other failure (settings refused as rolled back, an
     * identity that won't open, a check that throws) fails closed, whatever was loaded before.
     */
    fun after(result: Result<Trust>): TrustState = result.fold({ Ready(it) }) { error -> if (error is Unreachable && this is Ready) this else Failed }
}

/*
 * Trust loads of which only the latest begun may land. Loads overlap (a refresh, then a succession or a pin change and
 * the refresh after it), and the older one can finish last: kept, it would put back the replaced key or the old pins
 * until the next load. `land` checks and applies under one lock, so a load begun meanwhile always lands after it.
 */
class TrustLoads {
    private val begun = java.util.concurrent.atomic.AtomicLong()
    private val lock = Any()

    /* A ticket for a load about to start; any load begun before it no longer lands. */
    fun begin(): Long = begun.incrementAndGet()

    /* No load begun so far lands (the account or the session changed). */
    fun dropAll() { begun.incrementAndGet() }

    /* Runs `apply` (which keeps the load's result) only when no load began after `ticket`; null otherwise. */
    fun <T> land(ticket: Long, apply: () -> T): T? = synchronized(lock) { if (ticket == begun.get()) apply() else null }
}

/*
 * The view model's launch-time trust loads (loadRoot and coming to the front ask from two places at once): an ask that
 * may `join` waits for a load already under way for the same key (the vault) and generation, and is answered by it when it
 * settled the trust set. Otherwise, and only while `current()` is still that key (a session change while it waited is
 * never loaded for), it starts its own. The run is held only while it runs: a finished one, and `clear` (sign-out, a lost
 * session, another account), let go of the key, so a signed-out vault is never kept reachable from here.
 */
class JoinedLoads<K : Any> {
    private class Run<K>(val load: kotlinx.coroutines.Deferred<Boolean>, val key: K, val generation: Long)
    private val lock = Any()
    private var run: Run<K>? = null

    /* What is held now: for tests (a finished or cleared run holds nothing). */
    val holding: K? get() = synchronized(lock) { run?.key }

    suspend fun load(
        scope: kotlinx.coroutines.CoroutineScope,
        key: K,
        generation: Long,
        join: Boolean,
        current: () -> K?,
        start: suspend () -> Boolean,
    ) {
        if (join) {
            val joined = synchronized(lock) { run?.takeIf { it.load.isActive && it.key === key && it.generation == generation } }
            if (joined != null && joined.load.await()) return
            // The joined load didn't settle it: loaded once more, but only for the session still current.
            if (current() !== key) return
        }
        val started = scope.async { start() }
        val mine = Run(started, key, generation)
        synchronized(lock) { run = mine }
        started.invokeOnCompletion { synchronized(lock) { if (run === mine) run = null } }
        started.await()
    }

    fun clear() = synchronized(lock) { run = null }
}

/*
 * One load at a time, shared by everyone who asks while it runs (the Files app asks from many threads at once): a load
 * per request would multiply the loads, and with only the latest kept, none would land while browsing goes on. Loads
 * are for the current `key` (the vault, set by `reset`): one is joined only for that key and only if nothing
 * invalidated since it began, and only such a load is kept. A request still holding another key (a vault dropped since
 * it took it) loads for itself: never joined, never kept, never in the way of the current key's load.
 */
class SharedLoad<K : Any, T> {
    private class Flight<K, T>(val key: K, val generation: Long) {
        val done = java.util.concurrent.CompletableFuture<T>()
    }

    private val lock = Any()
    private var generation = 0L
    private var current: K? = null
    private var flight: Flight<K, T>? = null

    /* `key` is the one loads are for from now (null: none); nothing begun before is kept or joined. `then` runs under the same lock. */
    fun reset(key: K?, then: () -> Unit = {}) = synchronized(lock) {
        generation++
        current = key
        flight = null
        then()
    }

    /* The identity or the pins changed: the next caller loads afresh, and the load under way keeps nothing. */
    fun invalidate() = synchronized(lock) { reset(current) }

    /*
     * The result of the load for `key` under way, or of one started now with `read`. The one that ran `read` hands the
     * result to `keep` under the lock, only when `key` is still the current one and nothing invalidated since it
     * began. Those who joined get the same result, kept or not (they asked before it changed), and always get it:
     * a `keep` that throws fails only the caller that ran it.
     */
    fun load(key: K, read: () -> T, keep: (T) -> Unit): T {
        val (mine, joined) = synchronized(lock) {
            val running = flight?.takeIf { it.key === key && it.generation == generation }
            when {
                running != null -> running to true
                key !== current -> Flight<K, T>(key, generation) to false
                else -> Flight<K, T>(key, generation).also { flight = it } to false
            }
        }
        if (joined) {
            try {
                return mine.done.get()
            } catch (failure: java.util.concurrent.ExecutionException) {
                throw failure.cause ?: failure
            }
        }
        var outcome: Result<T>? = null
        try {
            val result = read()
            outcome = Result.success(result)
            synchronized(lock) { if (mine.generation == generation && key === current) keep(result) }
            return result
        } catch (failure: Throwable) {
            if (outcome == null) outcome = Result.failure(failure)
            throw failure
        } finally {
            synchronized(lock) { if (flight === mine) flight = null }
            outcome?.fold({ mine.done.complete(it) }, { mine.done.completeExceptionally(it) })
        }
    }
}

/* The mark a row shows under `state`: none while it loads, Couldn't check when it failed, otherwise the verdict. */
fun markOf(node: NodeView, state: TrustState): Unverified? = when (state) {
    TrustState.Loading -> null
    TrustState.Failed -> Unverified.unchecked(node.metadataSigner?.id)
    is TrustState.Ready -> try { unverifiedOf(node, state.trust) } catch (error: Exception) { Unverified.unchecked(node.metadataSigner?.id) }
}

/*
 * The same for one version, in the versions list and the viewer: what it says of itself beside the file's name record, the worse
 * of the two. One not `confirmed` (Versions.kt) couldn't be checked, whoever signed it.
 */
fun markOf(version: VersionListView, node: NodeView, state: TrustState, confirmed: (Trust) -> Boolean): Unverified? {
    if (state == TrustState.Loading) return null
    val trust = (state as? TrustState.Ready)?.trust ?: return Unverified.unchecked(version.signerId)
    val signer = node.metadataSigner?.id
    val signature = JSONObject(version.served).let { row -> if (row.isNull("signature")) null else row.optString("signature") }
    val name = Unverified(metadataVerdict(node, trust), signer, trust.writer(signer))
    val content = if (!confirmed(trust)) Unverified.unchecked(version.signerId) else Unverified(
        versionVerdict(node.workspaceId, node.id, version.id, version.objectId, version.contentSuite, version.contentKeyEnvelope, version.signerId, signature, trust),
        version.signerId, trust.writer(version.signerId),
    )
    return listOf(name, content).maxBy { severity(it.integrity) }.takeIf { !unmarked(it.integrity) }
}

/*
 * What the system Files app shows under a row's name: nothing for a verified record or one saved from a link,
 * otherwise that it is unverified, and when the check couldn't run, that too.
 */
fun providerSummary(node: NodeView, state: TrustState): String? {
    val mark = markOf(node, state) ?: return null
    return if (mark.integrity == Integrity.UNCHECKED) "Unverified: HushOS couldn’t check who wrote this" else "Unverified"
}

/* Info's saved-from-link line under `state`, or null: only once whom this person trusts has loaded. */
fun savedLineOf(node: NodeView, state: TrustState): String? = (state as? TrustState.Ready)?.let { ready ->
    runCatching { savedFromLinkOf(node, ready.trust) }.getOrNull()?.let(::savedFromLinkLine)
}

fun makerOf(node: NodeView, state: TrustState): String? = (state as? TrustState.Ready)?.let { runCatching { makerOf(node, it.trust) }.getOrNull() }

/* Info's "Added by" under `state`: who added it, first seen and not verified; null until whom this person trusts loaded. */
fun seenByOf(node: NodeView, state: TrustState): SeenBy? = (state as? TrustState.Ready)?.let { runCatching { seenByOf(node, it.trust) }.getOrNull() }

/*
 * How a copy's records are signed, by where the copy came from (docs/integrity-design.md, "Saved copies, by where they
 * came from"): from a link, the saved statements (a visitor never sees signatures, so there is no verdict to keep);
 * otherwise the source's metadata and version verdicts as they were, checked here at copy time. A verified one is
 * signed with the ordinary statement, one saved from a link stays saved, anything else is re-sealed.
 */
data class Prior(val metadata: Integrity, val version: Integrity, val fromLink: Boolean = false) {
    companion object {
        /* "Save a copy" from a link: the file and every folder the save creates. */
        val FROM_LINK = Prior(Integrity.UNCHECKED, Integrity.UNCHECKED, fromLink = true)

        /* A folder has no version: its slot is never signed, and a file without one is not copied. */
        fun of(node: NodeView, trust: Trust?) = Prior(metadataVerdict(node, trust), versionVerdict(node, trust) ?: Integrity.UNCHECKED)
    }
}

/*
 * What a key change signs a record in version 2 as, which it seals again: re-sealed, whoever wrote it. Such a one is judged
 * with its other half alone, which nobody here has asked for, and no record may hold up a key change (the core's
 * key_change_priors). Null for every other, which goes by its verdict.
 */
fun unjudgedPrior(signature: String?): Integrity? = Integrity.RESEALED.takeIf { (signatureBytes(signature)?.size ?: 0) > 64 }

/* The same of an item's name. One whose signature can't be read back just now goes by its verdict, which says so. */
fun unjudgedPrior(node: NodeView): Integrity? = unjudgedPrior(runCatching { node.sealed.parts.metadataSignature }.getOrNull())

/*
 * The signature a write sends over a metadata envelope. `prior` null: this person wrote it (a new folder, a rename, an
 * upload) and signs the ordinary statement. Otherwise the envelope re-seals a record that existed before (a rotation,
 * a new version keeping a name), and `prior` is its verdict as it was: `Verified` keeps the ordinary statement,
 * `SavedFromLink` the saved one, anything else gets the re-sealed one, and a record whose check did not run
 * (`Unchecked`) is not re-signed at all. A copy signs with copyMetadataSignature.
 */
fun metadataSignature(seed: ByteArray, statement: MetadataStatement, envelope: ByteArray, prior: Integrity?): ByteArray = when (prior) {
    null -> metadataSign(seed, statement, envelope)
    Integrity.UNCHECKED -> throw TrustUnavailable()
    else -> metadataResealSign(seed, prior, statement, envelope)
}

/*
 * The same for a content-key envelope. A version 1 signature says nothing of a file in content suite 4, so its record is
 * `Unchecked` however often it is looked at: the core signs that one as re-sealed, or no key change would get past it.
 */
fun versionSignature(seed: ByteArray, statement: VersionStatement, envelope: ByteArray, prior: Integrity?): ByteArray = when (prior) {
    null -> versionSign(seed, statement, envelope)
    Integrity.UNCHECKED if statement.contentSuite != 4u -> throw TrustUnavailable()
    else -> versionResealSign(seed, prior, statement, envelope)
}

/*
 * The signature a copy sends over its new metadata envelope, by `prior` (see Prior). A copy that isn't from a link and
 * whose source could not be checked is not signed at all: nothing is copied without knowing whom this person trusts.
 */
fun copyMetadataSignature(seed: ByteArray, statement: MetadataStatement, envelope: ByteArray, prior: Prior): ByteArray {
    if (!prior.fromLink && prior.metadata == Integrity.UNCHECKED) throw TrustUnavailable()
    return metadataCopySign(seed, prior.metadata, prior.fromLink, statement, envelope)
}

/* The same for a copy's content-key envelope. */
fun copyVersionSignature(seed: ByteArray, statement: VersionStatement, envelope: ByteArray, prior: Prior): ByteArray {
    if (!prior.fromLink && prior.version == Integrity.UNCHECKED) throw TrustUnavailable()
    return versionCopySign(seed, prior.version, prior.fromLink, statement, envelope)
}

/*
 * Thrown where a write must not go ahead without knowing whom this person trusts (a rotation, a copy). `again`: it goes on by
 * itself later, as a key change does; a rename is the person's to try again. A part of the account that doesn't open says so.
 */
class TrustUnavailable(cause: Throwable? = null, again: Boolean = false) :
    Refused("Nothing was changed", (cause as? AccountPartUnopened)?.takeIf { it.lasting }?.message
        ?: "HushOS couldn’t check who wrote it, so nothing was changed. ${if (again) "It tries" else "Try"} again later.") {
    init { cause?.let { initCause(it) } }
}
