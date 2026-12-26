package com.hushos.app.data.account

import android.app.KeyguardManager
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import com.hushos.core.LockedDevice
import com.hushos.core.base64urlEncode
import com.hushos.core.lockKeyFromAnswer
import com.hushos.core.lockQuestion
import com.hushos.core.randomBytes
import java.security.KeyStore
import java.util.UUID
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey

/* A lock key, by what is stored of it: which Keystore key, and the random value it is asked with. */
data class LockName(val id: String, val salt: String)

/* Of a stored item: what the check is asked for at an unlock. */
val LockedDevice.name: LockName get() = LockName(lock, salt.orEmpty())

/* Where the lock keys are, each by its id. */
interface LockKeys {
    /* Made before this process started: one made since may be on its way into the item that will name it. */
    fun ofEarlierRuns(): Set<String>
    fun delete(id: String)
}

/* What asking the phone for a lock key came to. */
sealed interface LockKeyRead {
    class Key(val bytes: ByteArray) : LockKeyRead
    /* Said no, too many tries, or the phone couldn't ask just now: asked again when the person wants to. */
    data object Refused : LockKeyRead
    /* The phone's screen lock was turned off since, which deletes the key for good, or it was lost: only a sign-in goes on. */
    data object Gone : LockKeyRead
}

/*
 * A lock key is derived from what the phone's Keystore answers, under a key that never leaves it and that works only right after a
 * check: a strong face or finger, or the phone's PIN, pattern or password. It is asked with a random value made anew each time the
 * lock is turned on (`lockQuestion`), kept in the item the key opens; the same question always gets the same answer, so one check
 * both makes the key and gives it back later. Because the PIN counts, new or removed fingers change nothing; turning the screen
 * lock off deletes the key.
 */
object LockKeystore : LockKeys {
    private const val STORE = "AndroidKeyStore"
    private const val PREFIX = "hushos-app-lock-"
    private const val ALGORITHM = "HmacSHA256"

    private val made: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    private fun store() = KeyStore.getInstance(STORE).apply { load(null) }

    /* Whether the phone has a screen lock to ask with. */
    fun canAsk(context: Context): Boolean = context.getSystemService(KeyguardManager::class.java)?.isDeviceSecure == true

    fun make(): LockName {
        val id = UUID.randomUUID().toString()
        made += id
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, STORE).run {
            init(KeyGenParameterSpec.Builder(PREFIX + id, KeyProperties.PURPOSE_SIGN)
                .setUserAuthenticationRequired(true)
                .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
                .setInvalidatedByBiometricEnrollment(false)
                .build())
            generateKey()
        }
        return LockName(id, base64urlEncode(randomBytes(32u)))
    }

    /*
     * The lock key `lock`, once `ask` has had the phone check whoever holds it: the system's prompt, which unlocks this one use of
     * the Keystore's key.
     */
    suspend fun read(lock: LockName, ask: suspend (Mac) -> ScreenLockAnswer): LockKeyRead {
        // An item that isn't this version's to read opens under no key of ours: only a sign-in goes on.
        val question = try { lockQuestion(lock.id, lock.salt) } catch (_: Exception) { return LockKeyRead.Gone }
        val mac = try {
            val key = store().getKey(PREFIX + lock.id, null) as? SecretKey ?: return LockKeyRead.Gone
            Mac.getInstance(ALGORITHM).apply { init(key) }
        } catch (_: KeyPermanentlyInvalidatedException) {
            return LockKeyRead.Gone
        } catch (_: java.security.GeneralSecurityException) {
            // The Keystore didn't answer: no word on the key.
            return LockKeyRead.Refused
        }
        if (ask(mac) != ScreenLockAnswer.PASSED) return LockKeyRead.Refused
        return try {
            val answer = mac.doFinal(question)
            try { LockKeyRead.Key(lockKeyFromAnswer(answer, lock.id, lock.salt)) } finally { answer.fill(0) }
        } catch (_: Exception) { LockKeyRead.Refused }
    }

    override fun ofEarlierRuns(): Set<String> =
        store().aliases().asSequence().filter { it.startsWith(PREFIX) }.map { it.removePrefix(PREFIX) }.toSet() - made
    override fun delete(id: String) = store().deleteEntry(PREFIX + id)
}
