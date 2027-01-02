package com.hushos.app.data.account

import com.hushos.app.data.drive.Refused
import com.hushos.core.IdentityEnvelope
import com.hushos.core.IdentityKeys
import com.hushos.core.IdentityUpgrade
import com.hushos.core.OwnSuccession
import com.hushos.core.base64urlDecode
import com.hushos.core.identityFingerprintOfKeys
import com.hushos.core.identityUpgradeV3
import com.hushos.core.identityComplete
import com.hushos.core.ownIdentityOpen
import com.hushos.core.ownIdentitySucceed

/* The identity served for a succession is not the one this device opened: nothing is signed over it. */
class IdentityMoved : Refused("Nothing was changed", "Your keys changed on another device. Try again.")

/* The account key as this device's record holds it, with its version: one value, so nothing names the version of another. */
class AccountKey(val bytes: ByteArray, val version: ULong)

/* An identity of this account's, opened, and the envelope it came out of. */
class OpenIdentity(val keys: IdentityKeys, val envelope: IdentityEnvelope)

/*
 * Opens this account's identity under the account key, upgrading a version 1 identity to version 2 before anything
 * is signed with it (docs/identity-pq-design.md 2), as the web's openIdentity does:
 * - the served identity is opened (which proves every half against the account key) and held to this device's marks:
 *   a lower key version than one opened before, or the version 1 form where version 2 was seen, is a rollback;
 * - a version 1 identity is upgraded in the core (the same X25519, Ed25519 and ML-KEM keys and key version, a new
 *   ML-DSA seed made from theirs, the same on every device, the keys statement signed with both halves) and stored
 *   through `store`; a 409 means another device stored its upgrade first, and
 *   the identity `served` gives now is opened instead, so the account never ends with two ML-DSA keys;
 * - only an identity with all four keys is returned (version 2 or 3), and the marks rise to it. One of version 2 moves on
 *   to version 3 after this (`largerIdentity`).
 * `upgraded` is called once this device's upgrade was stored (not when another device's was adopted).
 */
fun openOwnIdentity(
    userId: String,
    accountKey: ByteArray,
    marks: SettingsMark,
    served: () -> IdentityEnvelope,
    store: (IdentityEnvelope) -> IdentityEnvelope,
    upgraded: () -> Unit = {},
): OpenIdentity {
    var envelope = served()
    var opened = ownIdentityOpen(userId, accountKey, envelope)
    marks.checkIdentity(userId, opened.keyVersion, opened.identityVersion)
    if (opened.identityVersion == 1u) {
        val next = identityComplete(userId, accountKey, envelope)
        val (stored, ours) = try {
            store(next) to true
        } catch (error: AuthFailure) {
            if (error.status != 409) throw error
            served() to false
        }
        envelope = stored
        opened = ownIdentityOpen(userId, accountKey, envelope)
        marks.checkIdentity(userId, opened.keyVersion, opened.identityVersion)
        if (ours && opened.identityVersion == 2u) upgraded()
    }
    if (opened.identityVersion < 2u || opened.mlDsaPublicKey == null || opened.kemPublicKey == null)
        throw AuthFailure("Your keys could not be upgraded. Try again.")
    marks.recordIdentity(userId, opened.keyVersion, opened.identityVersion)
    return OpenIdentity(opened, envelope)
}

/*
 * An account on version 2 keys moved to the larger ones of version 3 (docs/identity-v3-design.md 2), beside the opening and
 * after it: nothing waits for this, and `open` stays in use until the caller takes what comes back. `takes`: whether the
 * server takes version 3 keys; no answer is no. `store` sends them, `stands` throws once this is no longer the unlock it
 * began in. Whatever came of sending them, what the server holds then decides: the answer may have got lost, or another
 * device have been first. Null: it holds what is open, or can't be read, and the account stays on the keys it has, which do
 * all it needs, until its next unlock. Throws where what is open is older than what this device has seen by now.
 */
internal fun largerIdentity(
    userId: String,
    accountKey: AccountKey,
    marks: SettingsMark,
    open: OpenIdentity,
    takes: () -> Boolean,
    store: (IdentityUpgrade) -> Unit,
    served: () -> IdentityEnvelope,
    stands: () -> Unit = {},
    make: (IdentityEnvelope) -> IdentityUpgrade = { identityUpgradeV3(userId, accountKey.bytes, it) },
): OpenIdentity? {
    if (open.keys.identityVersion != 2u) return null
    // Another vault of this account's may have opened newer ones while it was asked: then these are no longer used.
    fun stay(): OpenIdentity? { marks.checkIdentity(userId, open.keys.keyVersion, open.keys.identityVersion); return null }
    if (!runCatching(takes).getOrDefault(false)) return stay()
    // Read back from the very text that goes out: the server can't see into the sealed halves, so nobody else would notice.
    val made = runCatching { make(open.envelope) }.getOrNull()?.takeIf { Auth.identityEnvelope(org.json.JSONObject(Auth.json(it.identity).toString())) == it.identity }
    stands()
    if (made != null) try { store(made) } catch (error: Exception) { if (error.endsSession()) throw error }
    stands()
    val now = try { served() } catch (error: Exception) {
        if (error.endsSession()) throw error
        return stay()
    }
    marks.checkIdentity(userId, now.keyVersion, now.version)
    if (isOpened(open.keys, now)) return null
    val opened = ownIdentityOpen(userId, accountKey.bytes, now)
    marks.checkIdentity(userId, opened.keyVersion, opened.identityVersion)
    if (opened.identityVersion < 2u || opened.mlDsaPublicKey == null || opened.kemPublicKey == null) return null
    marks.recordIdentity(userId, opened.keyVersion, opened.identityVersion)
    return OpenIdentity(opened, now)
}

internal fun Throwable.endsSession() = this is com.hushos.app.data.drive.NotAuthenticated || this is com.hushos.app.data.vault.SessionEnded

/*
 * The person's own twelve words: the version 3 fingerprint over the four public keys the core re-derived from the
 * private halves it opened, never the served ones.
 */
fun ownFingerprint(keys: IdentityKeys): String {
    val mlDsa = keys.mlDsaPublicKey ?: throw AuthFailure("Your keys could not be upgraded. Try again.")
    val kem = keys.kemPublicKey ?: throw AuthFailure("Your keys could not be upgraded. Try again.")
    return identityFingerprintOfKeys(base64urlDecode(keys.encryptionPublicKey), base64urlDecode(keys.signingPublicKey), base64urlDecode(mlDsa), base64urlDecode(kem))
}

/*
 * Whether a served envelope is the identity this device opened: the same four public keys, key version and identity
 * version. The core opens whatever envelope it is handed under the account key, so an older identity of the account
 * (one it replaced) would open too.
 */
fun isOpened(opened: IdentityKeys, envelope: IdentityEnvelope): Boolean =
    envelope.encryptionPublicKey == opened.encryptionPublicKey && envelope.signingPublicKey == opened.signingPublicKey &&
        envelope.mlDsa?.publicKey == opened.mlDsaPublicKey && envelope.kem?.publicKey == opened.kemPublicKey &&
        envelope.keyVersion == opened.keyVersion && envelope.version == opened.identityVersion

/*
 * The succession of the identity this device opened (docs/identity-pq-design.md 2): signed over the envelope the server
 * serves now only when it is that identity, since the core signs over whichever envelope it is given. Anything else
 * (an identity the account replaced, served again, or another device's newer one) is refused before anything is signed.
 */
fun succeedOwnIdentity(userId: String, accountKey: ByteArray, opened: IdentityKeys, served: IdentityEnvelope): OwnSuccession {
    if (!isOpened(opened, served)) throw IdentityMoved()
    return ownIdentitySucceed(userId, accountKey, served)
}

/* An earlier identity as the server served it (`stored`: the whole envelope), and its keys, or why they didn't open. */
internal class EarlierIdentity(val stored: Any, val keys: Result<IdentityKeys>)

/*
 * An earlier identity of this account came back and didn't open. `lasting`: it had come back the same before and didn't
 * open then either, so asking again changes nothing, and support has to hear of it. A single bad answer says nothing.
 */
class AccountPartUnopened(val lasting: Boolean, cause: Throwable) :
    Refused("Nothing was changed", if (lasting) "Part of your account couldn’t be opened. If this stays, contact support." else "Something went wrong. Try again.") {
    init { initCause(cause) }
}

/*
 * This account's identity in use and the earlier ones a succession left, opened once and kept for the process. Both are
 * read without the lock (the fast path) and written only under it: `open` runs under it, so callers that arrive
 * meanwhile wait rather than upgrade twice, and `forget` waits for an open under way and then forgets what it cached,
 * rather than that open caching the replaced identity again after it. The history is read outside the lock (it can
 * take a while) and is kept, or returned, only beside the identity it was read with: forgotten meanwhile, both are read
 * again, so no caller gets one identity's history paired with another's current key.
 */
internal class OpenedIdentities(private val open: () -> OpenIdentity, private val history: () -> List<EarlierIdentity>) {
    @Volatile private var identity: OpenIdentity? = null
    /* Newest first; null until asked (shares sealed to earlier keys need them). */
    @Volatile private var earlier: List<IdentityKeys>? = null
    /* What the last answer for this identity held that didn't open: the same again in the next one is there to stay. */
    @Volatile private var unopened: Set<Any> = emptySet()
    private val lock = Any()
    /* The session ended: nothing is held, and nobody is given one again. */
    @Volatile private var over = false
    fun shut() { over = true; identity = null; earlier = null; unopened = emptySet() }
    private fun standing() { if (over) { identity = null; earlier = null; throw com.hushos.app.data.vault.SessionEnded() } }
    private fun opened(): OpenIdentity { standing(); return identity ?: open().also { identity = it; standing() } }

    /* The identity in use (see openOwnIdentity). */
    fun current(): IdentityKeys = now().keys
    /* The one in use, if any: nothing is opened for it. */
    fun inUse(): IdentityKeys? = identity?.keys
    fun now(): OpenIdentity { standing(); return identity ?: synchronized(lock) { opened() } }

    /*
     * `next` in use in place of `from`, in one step: whoever asks gets one or the other, and nobody waits. False, with nothing
     * changed, where `from` is no longer the one in use. `earlier`: the ones before `next`, null when they weren't read.
     */
    fun replace(from: OpenIdentity, next: OpenIdentity, earlier: List<IdentityKeys>?): Boolean = synchronized(lock) {
        standing()
        if (identity !== from) return false
        identity = next
        this.earlier = earlier
        unopened = emptySet()
        standing()
        true
    }

    /* `from` no longer counts: the next caller opens what the server serves, held to the marks. */
    fun forget(from: OpenIdentity): Boolean = synchronized(lock) { (identity === from).also { if (it) forget() } }

    /*
     * The identity in use, checked against the one the server serves now: when that is another (the keys were replaced
     * on another device), the one in use is forgotten and the served one opened, never the replaced keys kept.
     */
    fun current(served: IdentityEnvelope): IdentityKeys {
        while (true) {
            val opened = now()
            if (isOpened(opened.keys, served)) return opened.keys
            // Others took its place meanwhile (replace): those are compared with the served one in their turn.
            if (forget(opened)) return current()
        }
    }

    /* After a succession, or a signature the server refused: the next caller opens what the server serves now. */
    fun forget() = synchronized(lock) {
        identity = null
        earlier = null
        unopened = emptySet()
    }

    /*
     * Every identity this account has held, the current one first, then the earlier ones newest first. Without the
     * network the earlier ones are left out this time, not forgotten, and so is one that doesn't open; `strict` fails
     * instead, for a caller that would misread their absence: whoever judges or signs waits until every one opens.
     */
    fun all(strict: Boolean = false): List<IdentityKeys> {
        while (true) {
            // The identity and the history kept beside it, taken together: never a cached history from after a forget.
            val (current, kept) = synchronized(lock) { opened() to earlier }
            val read = if (kept != null) null else if (strict) history() else runCatching(history).getOrNull()
            val shut = read?.filter { it.keys.isFailure }.orEmpty()
            // Kept only when every one opened: the next caller asks again.
            val opened = read?.mapNotNull { it.keys.getOrNull() }
            val loaded = kept ?: opened?.takeIf { it.size == read?.size }
            // Forgotten while it was read (and perhaps opened again since): it may be the history before a succession.
            val lasting = synchronized(lock) {
                standing()
                if (identity !== current) return@synchronized null
                if (kept == null && loaded != null) { earlier = loaded; standing() }
                shut.any { it.stored in unopened }.also { if (read != null) unopened = shut.map { it.stored }.toSet() }
            } ?: continue
            if (strict) shut.firstOrNull()?.let { throw AccountPartUnopened(lasting, it.keys.exceptionOrNull()!!) }
            return listOf(current.keys) + (loaded ?: opened).orEmpty().filter { it.keyVersion != current.keys.keyVersion }
        }
    }
}
