package com.hushos.app.data.drive

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.account.LockAfter
import com.hushos.core.DeviceMemory
import com.hushos.core.LockedDevice
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.randomBytes
import com.hushos.core.lockedDeviceFromJson
import com.hushos.core.lockedDeviceToJson
import com.hushos.core.rememberedDeviceFromJson
import com.hushos.core.rememberedDeviceToJson
import org.json.JSONArray
import org.json.JSONObject

/* What this phone keeps under its Keystore can't be read just now. That is no answer: nothing is cancelled, let go of or made anew for it. */
open class StoreUnread : Exception()

/*
 * What the app leaves for the documents provider: the session, the remembered
 * device that opens the account key, and the instance it talks to. Kept in an
 * encrypted preferences file under an Android Keystore master key; the
 * provider runs in the app's own process and reads the same file.
 */
object Shared {
    private const val FILE = "hushos-files"
    private const val SESSION = "session"
    private const val DEVICE = "device"
    private const val DEVICE_ROOM = "device-room"
    private const val CONFIG = "config"
    private const val DEVICE_IDENTITY = "device-identity"
    private const val PUSH = "push-registration"
    private const val PUSH_PENDING = "push-pending-deletions"
    private const val STEP_ADVERTS = "step-adverts"
    private const val UPDATES_OWED = "updates-owed"
    private const val PHOTO_LIST = "photo-list"
    private const val PHOTO_BACKUP = "photo-backup"
    private const val PHOTO_WEEK = "photo-backup-week"
    private const val LOCK_AFTER = "lock-after"

    /*
     * `email`: for the Files app's root, which names the account; empty for a session saved before it was kept.
     * `generation`: the account generation (Reservations.generation, which every wipe moves) this snapshot was read or made
     * under. A vault takes its write allowance from it, never from when it is built, so a session read before a sign-out's
     * wipe and acted on after it (a request that waited on a lock) writes nothing (Vault, Mirror.write).
     */
    data class Session(val origin: String, val token: String, val userId: String, val email: String = "",
                       val generation: Long = com.hushos.app.data.transfers.Reservations.generation)

    /*
     * This installation's device key (docs/devices-design.md): the seed the core made, the device
     * row it belongs to, the account, and the digest of the email it was made for (never the
     * address). Under the same Keystore master key as the session; not hardware Ed25519, which
     * needs API 33 against the app's minSdk 30. Kept apart from the remembered unlock: it outlives
     * a session ending and goes on sign-out.
     */
    data class DeviceIdentity(val userId: String, val emailHash: String, val deviceId: String, val seed: ByteArray)

    @Volatile private var opened: SharedPreferences? = null

    /*
     * Opened once per process. Each open does Keystore work, and the Keystore service
     * answers one caller at a time: opening it on every read made the main thread wait
     * behind a background upload's reads, long enough for Android to call the app frozen.
     */
    private fun prefs(context: Context): SharedPreferences = opened ?: synchronized(this) {
        opened ?: run {
            val app = context.applicationContext
            val key = MasterKey.Builder(app).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build()
            EncryptedSharedPreferences.create(
                app, FILE, key,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            ).also { opened = it }
        }
    }

    /* A store that cannot be opened (a lost keyset, a wiped file) reads as signed out rather than failing every caller. */
    private fun read(context: Context, account: String): JSONObject? =
        runCatching { prefs(context).getString(account, null) }.getOrNull()?.let { runCatching { JSONObject(it) }.getOrNull() }

    /*
     * The session and the keys that open its account: nobody's while a sign-out is unfinished (AccountStore.leave). Here, so
     * the app, the Files provider and every job hear it from the one place they all ask.
     */
    private fun readAccount(context: Context, account: String): JSONObject? =
        if (com.hushos.app.data.account.AccountStore.leaving(context)) null else read(context, account)

    private fun write(context: Context, account: String, value: JSONObject) {
        prefs(context).edit().putString(account, value.toString()).apply()
    }

    /*
     * The stored session, unless what is on the phone is another account's or that can't be told, with the account generation it was read under: taken before the read, and the read made again
     * if a wipe moved it meanwhile, so credentials read before a wipe never carry the generation after it.
     */
    fun session(context: Context): Session? {
        while (true) {
            val generation = com.hushos.app.data.transfers.Reservations.generation
            val session = readAccount(context, SESSION)?.let {
                Session(it.getString("origin"), it.getString("token"), it.getString("userId"), it.optString("email"), generation)
            }?.takeIf { com.hushos.app.data.account.AccountStore.admits(context, it.userId) }
            whileSessionReads?.invoke()
            if (com.hushos.app.data.transfers.Reservations.generation == generation) return session
        }
    }

    /* As `session`, for whoever acts on nobody being signed in: throws `StoreUnread` where that can't be told just now. */
    fun sessionForSure(context: Context): Session? {
        session(context)?.let { return it }
        if (com.hushos.app.data.account.AccountStore.leaving(context)) return null
        try {
            val stored = prefs(context).getString(SESSION, null) ?: return null
            val whose = try { JSONObject(stored).getString("userId") } catch (_: org.json.JSONException) { return null }
            if (!com.hushos.app.data.account.AccountStore.admitsForSure(context, whose)) return null
        } catch (_: Exception) { throw StoreUnread() }
        // It answers by now, and didn't a moment ago.
        return session(context) ?: throw StoreUnread()
    }

    /* Tests: runs once a session's preferences are read, before its generation is checked again. */
    @Volatile internal var whileSessionReads: (() -> Unit)? = null

    /*
     * The session is stored or dropped here, and the file pickers are told here: wherever it happens (the app, a
     * sign-in from a picker whose screen is then killed, a removal wipe), the HushOS root and its listing ask again.
     */
    fun writeSession(context: Context, session: Session) {
        write(context, SESSION, JSONObject().put("origin", session.origin).put("token", session.token).put("userId", session.userId).put("email", session.email))
        FilesRoots.changed(context)
    }

    fun clearSession(context: Context) {
        com.hushos.app.data.vault.SavedHere.forget()
        prefs(context).edit().remove(SESSION).apply()
        FilesRoots.changed(context)
    }

    /*
     * The pair that opens the account. One item, in one of two shapes: as it is, or sealed as a whole under the app lock's key
     * (AppLock), which its shape alone says. Throws AppLocked while that key isn't held: a pair is there, and nobody is signed out.
     */
    fun device(context: Context): DeviceMemory? = openDevice(context) ?: lockedDevice(context)?.let { item ->
        val userId = readAccount(context, SESSION)?.optString("userId") ?: return null
        AppLock.open(context, item, userId)
    }

    /* The pair in the open shape: the app lock is off. */
    internal fun openDevice(context: Context): DeviceMemory? = readAccount(context, DEVICE)?.let {
        runCatching { DeviceMemory(base64urlDecode(it.getString("deviceKey")), rememberedDeviceFromJson(it.getString("bundle"))) }.getOrNull()
    }

    /*
     * Whether the app lock is on, or that can't be told: the store doesn't answer, or the item is neither shape (garbled, or a later
     * version's). For what has to stay shut while it is on, and before anything is written over it.
     */
    internal fun mayBeLocked(context: Context): Boolean {
        val stored = runCatching { prefs(context).getString(DEVICE, null) }.getOrElse { return true } ?: return false
        return lockedDeviceFromJson(stored) != null || openDevice(context) == null && !com.hushos.app.data.account.AccountStore.leaving(context)
    }

    /* The pair in the sealed shape: the app lock is on. */
    fun lockedDevice(context: Context): LockedDevice? = readAccount(context, DEVICE)?.let { lockedDeviceFromJson(it.toString()) }

    internal fun json(memory: DeviceMemory): String =
        JSONObject().put("bundle", rememberedDeviceToJson(memory.bundle)).put("deviceKey", base64urlEncode(memory.deviceKey)).toString()
    internal fun json(locked: LockedDevice): String = lockedDeviceToJson(locked)

    /*
     * A new pair (a password changed, a new account key, a sign-in), sealed where the app lock is open (AppLock.shaped). False when
     * the disk refused it: then the one before is what this process reads again too, as the next start will.
     */
    fun writeDevice(context: Context, memory: DeviceMemory, signsIn: Boolean = false): Boolean {
        val item = AppLock.shaped(context, memory, signsIn)
        val before = runCatching { prefs(context).getString(DEVICE, null) }
        val stored = if (before.getOrNull() != null) replaceDevice(context, item) else storeDevice(context, item, unread = before.isFailure)
        if (stored && signsIn) AppLock.signedIn(context)
        return stored
    }

    /*
     * `item` where there is none, or one that can't be read (`unread`: the person's own sign-in goes over it, `shaped`). That one can't
     * be put back once this process has the new one in its place, and any later write would take the new one to the disk: so the disk
     * is asked first, with as many random bytes under another name.
     */
    private fun storeDevice(context: Context, item: String, unread: Boolean): Boolean {
        fun commit(edit: SharedPreferences.Editor.() -> Unit) = runCatching { prefs(context).edit().apply(edit).commit() }.getOrDefault(false)
        if (unread && !commit { putString(DEVICE_ROOM, base64urlEncode(randomBytes(item.length.toUInt()))) }) { commit { remove(DEVICE_ROOM) }; return false }
        deviceWritten = true
        if (commit { putString(DEVICE, item).remove(DEVICE_ROOM) }) return true
        // None again, for this process too: read back, it would be taken for one that is stored.
        if (!unread) commit { remove(DEVICE) }
        return false
    }

    /*
     * `item` in place of the one there, in one step. False when the disk refused it: what this process reads is then what was there
     * before again, as the disk may have it, and the key of either shape is kept (AppLock.sweep).
     */
    internal fun replaceDevice(context: Context, item: String): Boolean {
        deviceWritten = true
        val before = runCatching { prefs(context).getString(DEVICE, null) }.getOrNull() ?: return false
        if (runCatching { prefs(context).edit().putString(DEVICE, item).commit() }.getOrDefault(false)) return true
        runCatching { prefs(context).edit().putString(DEVICE, before).commit() }
        return false
    }

    /* Whether this process wrote the pair: from then on what the store says may not be what the disk has. */
    @Volatile internal var deviceWritten = false

    /* The pair as the disk has it, or null where that can't be told: the store doesn't open, holds none, or this process wrote one. */
    internal fun deviceOnDisk(context: Context): com.hushos.app.data.account.DeviceOnDisk? {
        val stored = runCatching { prefs(context).getString(DEVICE, null) }.getOrNull() ?: return null
        if (deviceWritten) return null
        // One that is neither shape (garbled, or a later version's) says nothing of any key.
        return lockedDeviceFromJson(stored)?.let { com.hushos.app.data.account.DeviceOnDisk(it.lock) }
            ?: openDevice(context)?.let { com.hushos.app.data.account.DeviceOnDisk(null) }
    }

    /* How long HushOS may be away before the app lock asks: a minute until this account's person chose. One that is there and can't be read never gives more time than was chosen. */
    fun lockAfter(context: Context): LockAfter {
        val stored = try { prefs(context).getString(LOCK_AFTER, null) } catch (_: Exception) { return LockAfter.AT_ONCE } ?: return LockAfter.ONE
        val chosen = runCatching { JSONObject(stored) }.getOrNull() ?: return LockAfter.AT_ONCE
        val whose = chosen.optString("userId").ifEmpty { return LockAfter.AT_ONCE }
        val here = read(context, SESSION)?.optString("userId")?.ifEmpty { null } ?: return LockAfter.AT_ONCE
        if (!whose.equals(here, ignoreCase = true)) return LockAfter.ONE
        return LockAfter.entries.firstOrNull { it.name == chosen.optString("after") } ?: LockAfter.AT_ONCE
    }

    /* False when the disk didn't take it: what was chosen before stands, for this process too. */
    fun writeLockAfter(context: Context, after: LockAfter): Boolean {
        val before = runCatching { prefs(context).getString(LOCK_AFTER, null) }.getOrElse { return false }
        val chosen = JSONObject().put("after", after.name).put("userId", read(context, SESSION)?.optString("userId")).toString()
        if (runCatching { prefs(context).edit().putString(LOCK_AFTER, chosen).commit() }.getOrDefault(false)) return true
        runCatching { prefs(context).edit().apply { if (before == null) remove(LOCK_AFTER) else putString(LOCK_AFTER, before) }.commit() }
        return false
    }

    fun deviceIdentity(context: Context): DeviceIdentity? = readAccount(context, DEVICE_IDENTITY)?.let {
        runCatching { DeviceIdentity(it.getString("userId"), it.getString("emailHash"), it.getString("deviceId"), base64urlDecode(it.getString("seed"))) }.getOrNull()
    }

    fun writeDeviceIdentity(context: Context, identity: DeviceIdentity) = write(
        context, DEVICE_IDENTITY,
        JSONObject().put("userId", identity.userId).put("emailHash", identity.emailHash).put("deviceId", identity.deviceId)
            .put("seed", base64urlEncode(identity.seed)),
    )

    fun clearDeviceIdentity(context: Context) {
        runCatching { prefs(context).edit().remove(DEVICE_IDENTITY).apply() }
    }

    /*
     * The session and the keys that open its account, in one write: a sign-out's first step. Whether it is on disk: false
     * when the disk refused it or the store can't be opened now, and what it holds may be read again at the next start.
     */
    fun clearAccount(context: Context): Boolean {
        com.hushos.app.data.vault.SavedHere.forget()
        val gone = runCatching { prefs(context).edit().remove(SESSION).remove(DEVICE).remove(DEVICE_IDENTITY).remove(PHOTO_LIST).remove(PHOTO_BACKUP).remove(PHOTO_WEEK).remove(LOCK_AFTER).commit() }.getOrDefault(false)
        AppLock.forget()
        FilesRoots.changed(context)
        return gone
    }

    /*
     * The key this phone's list of backed-up photos keeps their fingerprints under (PhotoList): random, made here the first
     * time, and gone with the account. Null unless `userId` is signed in: under the lock a wipe and a sign-in take, so none is
     * made after its account left, nor read by the next one. On disk before it is used: a list whose key was never written
     * would be read again whole. Throws `StoreUnread` where the one there is can't be read: a new one would forget which photos the
     * person left out.
     */
    fun photoListKey(context: Context, userId: String): ByteArray? = com.hushos.app.data.account.SessionGuard.storing {
        if (!sessionForSure(context)?.userId.equals(userId, ignoreCase = true)) return@storing null
        val held = try { prefs(context).getString(PHOTO_LIST, null) } catch (_: Exception) { throw StoreUnread() }
        if (held != null) runCatching { JSONObject(held) }.getOrNull()?.let { com.hushos.app.data.photos.PhotoList.key(it.optString("key")) }?.let { return@storing it }
        val made = randomBytes(32u)
        val written = runCatching { prefs(context).edit().putString(PHOTO_LIST, JSONObject().put("key", base64urlEncode(made)).toString()).commit() }.getOrDefault(false)
        if (written) made else null
    }

    /* Held while the choice of photo backup is written, and read. */
    private val CHOOSING = Any()
    /*
     * What `userId` chose for photo backup on this phone; null while it is off, or for an account that isn't signed in. Throws
     * `ChoiceUnread` where the store doesn't answer, or what is there can't be read: that is no word of the person's.
     */
    fun photoBackup(context: Context, userId: String): com.hushos.app.data.photos.BackupChoice? = try {
        synchronized(CHOOSING) { prefs(context).getString(PHOTO_BACKUP, null) }?.let(::JSONObject)?.takeIf { it.getString("userId").equals(userId, ignoreCase = true) }?.let(com.hushos.app.data.photos.BackupChoice::from)
    } catch (_: Exception) { throw com.hushos.app.data.photos.ChoiceUnread() }

    /*
     * Null turns it off. False when the disk didn't take it, the account left meanwhile, or the one before can't be read: every
     * folder would count as picked anew. What was chosen before stands then, and no pass ever sees the other: the store says what
     * it was told before the disk has it.
     */
    fun writePhotoBackup(context: Context, userId: String, choice: com.hushos.app.data.photos.BackupChoice?): Boolean = com.hushos.app.data.account.SessionGuard.storing {
        if (!readAccount(context, SESSION)?.optString("userId").equals(userId, ignoreCase = true)) return@storing false
        synchronized(CHOOSING) {
            val before = runCatching { prefs(context).getString(PHOTO_BACKUP, null) }.getOrElse { return@storing false }
            fun put(its: String?) = prefs(context).edit().apply { if (its == null) remove(PHOTO_BACKUP) else putString(PHOTO_BACKUP, its) }.commit()
            runCatching { put(choice?.after(photoBackup(context, userId))?.record()?.put("userId", userId)?.toString()) }.getOrDefault(false) || runCatching { put(before) }.let { false }
        }
    }

    /*
     * When `userId` is to hear that photo backup hasn't got to its end for a week (`PhotoBackup.wentThrough`). Null: not at all.
     * Throws `StoreUnread` where the store doesn't answer. What is there and makes no date never will: the next whole pass sets one.
     */
    fun photoWeek(context: Context, userId: String): Long? =
        try { prefs(context).getString(PHOTO_WEEK, null) } catch (_: Exception) { throw StoreUnread() }?.split(" ")?.takeIf { it[0].equals(userId, ignoreCase = true) }?.getOrNull(1)?.toLongOrNull()
    /* False when the disk didn't take it, and then what was there stands: the store says what it was told before the disk has it. */
    fun writePhotoWeek(context: Context, userId: String, at: Long?): Boolean {
        val before = try { prefs(context).getString(PHOTO_WEEK, null) } catch (_: Exception) { return false }
        fun put(its: String?) = prefs(context).edit().apply { if (its == null) remove(PHOTO_WEEK) else putString(PHOTO_WEEK, its) }.commit()
        val now = at?.let { "$userId $it" }
        return now == before || runCatching { put(now) }.getOrDefault(false) || runCatching { put(before) }.let { false }
    }

    /* What this phone keeps of photo backup outside the mirror. */
    fun clearPhotos(context: Context) {
        runCatching { prefs(context).edit().remove(PHOTO_LIST).remove(PHOTO_BACKUP).remove(PHOTO_WEEK).commit() }
        runCatching { com.hushos.app.data.photos.PickedFolder.release(context, but = emptyList()) }
    }

    /*
     * This phone's registration with the push relay (PushNotifications.Registration): the handle and the secret that
     * deletes it. Account data, beside the session under the same Keystore key; forgotten on every wipe.
     */
    fun pushRegistration(context: Context): JSONObject? = read(context, PUSH)

    /* Committed, not applied: a stop right after must still find the handle the server was about to be given. False when it wasn't written. */
    fun writePushRegistration(context: Context, registration: JSONObject): Boolean =
        runCatching { prefs(context).edit().putString(PUSH, registration.toString()).commit() }.getOrDefault(false)

    fun clearPushRegistration(context: Context) {
        runCatching { prefs(context).edit().remove(PUSH).commit() }
    }

    /*
     * Relay handles waiting to be deleted, with their secrets: not account data, so no wipe removes them; each goes once
     * its relay confirms (PushRegistrar.drain).
     */
    fun pushPending(context: Context): JSONArray? =
        runCatching { prefs(context).getString(PUSH_PENDING, null) }.getOrNull()?.let { runCatching { JSONArray(it) }.getOrNull() }

    fun writePushPending(context: Context, list: JSONArray?): Boolean = runCatching {
        prefs(context).edit().apply { if (list == null) remove(PUSH_PENDING) else putString(PUSH_PENDING, list.toString()) }.commit()
    }.getOrDefault(false)

    /*
     * What the server at `origin` said of `twoStepMethods`, as StepAdverts keeps it: `true` when it reads the field,
     * the time it was found not to (epoch milliseconds) when it does not, null when this phone never heard. Per
     * server, not per account, so it outlives a sign-out as the server's address does.
     */
    fun stepAdvert(context: Context, origin: String): Any? = read(context, STEP_ADVERTS)?.opt(origin)

    /* Read, changed and written under one lock: two servers' answers never overwrite each other. */
    fun writeStepAdvert(context: Context, origin: String, kept: Any) = synchronized(this) {
        runCatching { write(context, STEP_ADVERTS, (read(context, STEP_ADVERTS) ?: JSONObject()).put(origin, kept)) }
        Unit
    }

    /* Which servers stopped serving this app, each with the version it said it of (AppUpdate). */
    fun updatesOwed(context: Context): Map<String, String> =
        read(context, UPDATES_OWED)?.let { all -> all.keys().asSequence().associateWith { all.getString(it) } }.orEmpty()

    fun writeUpdatesOwed(context: Context, all: Map<String, String>) {
        runCatching { write(context, UPDATES_OWED, JSONObject(all)) }
    }

    fun origin(context: Context): String? = read(context, CONFIG)?.optString("origin")?.takeIf { it.isNotEmpty() }

    fun writeOrigin(context: Context, origin: String) = write(context, CONFIG, JSONObject().put("origin", origin))
}
