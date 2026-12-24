package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.core.BackupState
import com.hushos.core.PhotoOwner
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRestore
import com.hushos.core.photoTagKey
import org.json.JSONArray
import org.json.JSONObject

/*
 * The key this phone made its photo codes with, for the day the account key is replaced (docs/photos-design.md 5.2): then a
 * photo sent before is still known, and not sent again. Kept like the device key: replacing the account key ends every session,
 * so it outlives one, and goes at sign-out.
 *
 * Only what was derived from the account key for this is kept, by the account key's version. The record is given a key once the
 * account has a newer one, never before.
 */
internal data class PhotoCodeKeys(val userId: String, val origin: String, val keys: List<Key> = emptyList()) {
    class Key(val version: Long, val key: ByteArray) {
        override fun equals(other: Any?) = other is Key && other.version == version && other.key.contentEquals(key)
        override fun hashCode() = version.hashCode()
    }

    /* Not over a newer one: what this phone has read of the account may be older than what it knew. */
    fun remember(key: Key) = if (keys.all { it.version < key.version }) copy(keys = (keys + key).takeLast(8)) else this

    /* Those of the account keys before `now`. */
    fun before(now: Key): List<ByteArray> = keys.filter { it.version < now.version && !it.key.contentEquals(now.key) }.map { it.key }

    fun drop(given: List<ByteArray>) = copy(keys = keys.filter { kept -> given.none { it.contentEquals(kept.key) } })

    fun json(): JSONObject = JSONObject().put("userId", userId).put("origin", origin)
        .put("keys", JSONArray(keys.map { JSONObject().put("version", it.version).put("key", base64urlEncode(it.key)) }))

    companion object {
        /* What is kept for `session`'s account; none for anybody else's. */
        fun of(session: Shared.Session, kept: JSONObject?): PhotoCodeKeys {
            val empty = PhotoCodeKeys(session.userId.lowercase(), session.origin)
            if (kept?.optString("userId") != empty.userId || kept.optString("origin") != empty.origin) return empty
            val all = kept.optJSONArray("keys") ?: return empty
            return empty.copy(keys = (0 until all.length()).mapNotNull { at ->
                runCatching { all.getJSONObject(at).let { Key(it.getLong("version"), base64urlDecode(it.getString("key"))) } }.getOrNull()
            })
        }

        fun keyOf(session: Shared.Session, accountKey: ByteArray, version: ULong) = Key(version.toLong(), photoTagKey(PhotoOwner(session.userId, accountKey)))

        fun kept(context: Context, session: Shared.Session) = of(session, Shared.photoCodes(context))

        /* In one step with the look that `session` is still signed in here, so never after a wipe. */
        fun change(context: Context, session: Shared.Session, change: (PhotoCodeKeys) -> PhotoCodeKeys) {
            if (kept(context, session).let { change(it) == it }) return
            Auth.ifStillHere(context, session) { Shared.writePhotoCodes(context, change(kept(context, session)).json()) }
        }
    }
}

/* The key of the codes made here now; null where this phone remembers another account key than this vault has open. */
private fun Vault.photoCodeKey(): PhotoCodeKeys.Key? {
    val device = Shared.device(context) ?: return null
    val account = deviceRestore(device.bundle, device.deviceKey)
    return if (account.contentEquals(unlockAccount())) PhotoCodeKeys.keyOf(api.session, account, device.bundle.keyVersion) else null
}

/*
 * The keys this account's photos may be coded with besides its present one, by the record and by this phone, which remembers its
 * present one for later. Null where HushOS didn't say: without them a whole library would be fetched to compare it.
 */
internal fun Vault.photoKeysBefore(): List<ByteArray>? {
    val now = photoCodeKey() ?: return null
    PhotoCodeKeys.change(context, api.session) { it.remember(now) }
    // What the record doesn't take now counts here all the same, and is offered again.
    try { handOverPhotoKeys() } catch (error: Exception) { error.rethrowIfCancelled() }
    val reading = backup.read()
    if (reading.state() != BackupState.READY && reading.state() != BackupState.NEW) return null
    val recorded = reading.photoKeys()
    val here = PhotoCodeKeys.kept(context, api.session).before(now).filter { key -> recorded.none { it.contentEquals(key) } }
    return (recorded + here).filterNot { it.contentEquals(now.key) }
}

/*
 * Gives the record the keys this phone knows from before the account's present one, and forgets them once it has them. Without
 * a record, or room in it, they stay here.
 */
private fun Vault.handOverPhotoKeys() {
    val now = photoCodeKey() ?: return
    val before = PhotoCodeKeys.kept(context, api.session).before(now)
    if (before.isEmpty() || backup.recordPhotoKeys(before, now.key) != BackupSaved.Saved) return
    PhotoCodeKeys.change(context, api.session) { it.drop(before) }
}

/* The same after a sync, for a phone that replaced the account key and backs nothing up itself: until HushOS has answered once. */
fun Vault.settlePhotoKeys() {
    if (photoKeysSettled) return
    handOverPhotoKeys()
    photoKeysSettled = true
}
