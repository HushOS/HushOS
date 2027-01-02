package com.hushos.app.data.account

import android.content.Context
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.asJson
import com.hushos.app.data.drive.busy
import com.hushos.app.data.drive.CLIENT_HEADER
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.busy
import com.hushos.app.data.drive.text
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.trust.CHAIN_FROM
import com.hushos.app.data.trust.Contact
import com.hushos.app.data.trust.ServedIdentity
import com.hushos.app.data.trust.settingsEnvelope
import com.hushos.core.AccountKeyEnvelope
import com.hushos.core.accountSeal
import com.hushos.core.accountUnlock
import com.hushos.core.deviceEmailHash
import com.hushos.core.deviceRemember
import com.hushos.core.deviceSessionSign
import com.hushos.core.deviceSigningCreate
import com.hushos.core.opaqueFinishRegistration
import com.hushos.core.opaqueStartRegistration
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.Normalizer
import java.util.UUID

data class SessionUser(val id: String, val name: String, val email: String, val credentialVersion: ULong) {
    companion object {
        fun from(json: JSONObject) = SessionUser(json.getString("id"), json.optString("name"), json.optString("email"), json.optLong("credentialVersion").toULong())
    }
}

/* `status` is the HTTP status when the server refused, 0 otherwise: 409 on settings means another device saved first. */
/* `silent`: no words of the server's, so from something in front of it. `code` and `data`: what its refusal says beside its words (`FilesWaiting`). */
open class AuthFailure(message: String, val status: Int = 0, val silent: Boolean = false, val code: String? = null, val data: JSONObject? = null) : Exception(message)

/* An answer other than 200 to the session check: not about the session (see sessionCheck), handled as being offline. */
class SessionUnavailable(val status: Int) : java.io.IOException("HushOS answered $status while checking the session.")

/* The account has no recovery words to show (no recovery key on the server): a definite answer, unlike a failure. */
class NoRecoveryKey : AuthFailure("This account has no recovery key.")

/* An account call that couldn't reach the server: offline, told apart by its type (Problems.offline), never by its words. */
/* `page`: something came, but no answer of the server's (a Wi-Fi sign-in). */
class AuthUnreachable(val page: Boolean = false) : AuthFailure(Auth.UNREACHABLE)

/* The password did not open what the server holds for the account: told apart by its type where that decides something (a reset's proof). */
class WrongPassword : AuthFailure(Auth.MISMATCH)

/* The session's device: which one, and whether it has described itself yet. */
data class SessionDevice(val id: String, val registered: Boolean) {
    companion object {
        fun from(json: JSONObject?): SessionDevice? = json?.optString("id")?.ifEmpty { null }?.let { SessionDevice(it, json.optBoolean("registered")) }
    }
}

/* What the server says about the stored session: whose it is and its device, gone, or gone because its device was removed. */
sealed class SessionCheck {
    data class SignedIn(val user: SessionUser, val device: SessionDevice?) : SessionCheck()
    data object Ended : SessionCheck()
    data object Removed : SessionCheck()

    companion object {
        fun from(body: JSONObject): SessionCheck {
            val user = body.optJSONObject("user")?.let(SessionUser::from)
            return when {
                user != null -> SignedIn(user, SessionDevice.from(body.optJSONObject("device")))
                body.optBoolean("removed") -> Removed
                else -> Ended
            }
        }
    }
}

/*
 * A time the server rounded down to the hour: when a device was last seen or added, when a method of two-step sign-in was
 * last used. Never an exact one, which this would move.
 */
object RoundedHour {
    /*
     * The latest moment it can mean, in milliseconds: the hour's end, or now. The hour is UTC's, so where the clocks are half
     * an hour off it (India) it can begin before midnight and hold a moment after it, and the day it is shown as is then never
     * one too early. Null for what is no time.
     */
    fun latest(iso: String, now: Long = System.currentTimeMillis()): Long? =
        runCatching { java.time.Instant.parse(iso).toEpochMilli() }.getOrNull()?.let { minOf(it + 3_599_999, now) }

    /* The same as it is written, for what words a day from the text. */
    fun latestText(iso: String?): String? = iso?.let { latest(it) }?.let { java.time.Instant.ofEpochMilli(it).toString() }
}

/* One of the account's devices, as the list shows it. Kind and name are null for a device that never described itself. */
data class AccountDevice(
    val id: String, val kind: String?, val name: String?, val approvedBy: String?,
    val createdAt: String, val lastSeenAt: String, val current: Boolean, val signedIn: Boolean,
) {
    /* When it was last seen, in milliseconds, for the day it is shown as. */
    fun seen(now: Long = System.currentTimeMillis()): Long? = RoundedHour.latest(lastSeenAt, now)

    /* What the list calls it: its name, else what it is, else an unknown device. */
    val label: String get() = name?.ifEmpty { null } ?: kindWords(kind) ?: "Unknown device"

    /* How it got in, in the words the web uses. */
    val approval: String? get() = when (approvedBy) {
        "enrolment" -> "Where you created your account"
        "password" -> "Signed in with your password"
        "existing" -> "Already signed in when HushOS began listing devices"
        "device" -> "Approved by another of your devices"
        "phrase" -> "Approved with your recovery phrase"
        "email-wait" -> "Approved after the email wait"
        "guardian" -> "Approved by a guardian"
        else -> null
    }

    companion object {
        /* What a device is, in the list's words; null for a kind this build does not know, or none. */
        fun kindWords(kind: String?): String? = when (kind) {
            "android" -> "Android phone"
            "ios" -> "iPhone"
            "web" -> "A web browser"
            else -> null
        }

        fun from(json: JSONObject): AccountDevice {
            fun JSONObject.text(key: String): String? = if (!has(key) || isNull(key)) null else optString(key).ifEmpty { null }
            return AccountDevice(
                json.getString("id"), json.text("kind"), json.text("name"), json.text("approvedBy"),
                json.getString("createdAt"), json.getString("lastSeenAt"), json.optBoolean("current"), json.optBoolean("signedIn"),
            )
        }
    }
}

/*
 * `/api/auth/storage`. While the account's own files draw from a family's pool
 * (docs/families-shared-pool.md 3.1) the figures are the pool's, counted part by
 * part in whole GiB so they give away no one member's usage (3.9), and `pool`
 * names the family; on the account's own allowance, or on a server older than
 * the pool or without billing, it is null or absent. A pool this build can't
 * read is no pool: the figures still show under today's words.
 *
 * `used` and `own` are what takes room: files and the Trash alone where the server says that earlier versions make it by
 * themselves (`versionsMakeRoom`, never that `filesBytes` is there), and else those too, as `usedBytes` counts.
 */
data class StorageAllowance(val quotaBytes: Long, val usedBytes: Long, val availableBytes: Long, val pool: StoragePool? = null,
                            /* While `pool` is set: what the account's own files take, exact, and may still take as a begin checks it. */
                            val ownUsedBytes: Long? = null, val ownFreeBytes: Long? = null,
                            /* Files and the Trash without earlier versions, here and of the account's own in a pool; null from a server that doesn't say. */
                            val filesBytes: Long? = null, val ownFilesBytes: Long? = null, val versionsMakeRoom: Boolean = false) {
    val used: Long get() = if (versionsMakeRoom) filesBytes ?: usedBytes else usedBytes
    /* What this account's own files take: in a pool, their part of it. */
    val own: Long get() = ownUsedBytes?.let { if (versionsMakeRoom) ownFilesBytes ?: it else it } ?: used

    /*
     * What an upload can still take, as the server checks it. Never quota less used: in a pool
     * the server leaves other members' uploads in flight out of `usedBytes` (they would give
     * away one member's activity) and takes them off `availableBytes` only.
     */
    val free: Long get() = availableBytes.coerceAtLeast(0L)

    companion object {
        fun from(json: JSONObject) = StorageAllowance(
            json.getString("quotaBytes").toLong(), json.getString("usedBytes").toLong(), json.getString("availableBytes").toLong(),
            json.optJSONObject("pool")?.let(StoragePool::from),
            json.optJSONObject("own")?.optString("usedBytes")?.toLongOrNull(),
            json.optJSONObject("own")?.optString("freeBytes")?.toLongOrNull(),
            json.optString("filesBytes").toLongOrNull(), json.optJSONObject("own")?.optString("filesBytes")?.toLongOrNull(),
            json.opt("versionsMakeRoom") == true,
        )
    }
}

/* The family whose pool the storage figures are: both fields strings, neither empty. */
data class StoragePool(val groupId: String, val name: String) {
    companion object {
        fun from(json: JSONObject): StoragePool? {
            // `opt` and a type check, never `optString`, which turns a number into its digits.
            val groupId = json.opt("groupId") as? String
            val name = json.opt("name") as? String
            return if (groupId.isNullOrEmpty() || name.isNullOrBlank()) null else StoragePool(groupId, name)
        }
    }
}

data class BillingSummary(
    val enabled: Boolean,
    val planName: String?,
    val periodEnd: String?,
    val cancelAtPeriodEnd: Boolean,
    /* The family whose plan the storage comes from while pooled; absent on older servers. */
    val family: BillingFamily? = null,
    /* Polar's status for the personal plan, and when it ended: `/api/billing` keeps answering with the last plan. */
    val status: String? = null,
    val endedAt: String? = null,
) {
    val standing: PlanStanding get() = if (planName == null) PlanStanding.ENDED else PlanStanding.of(status, endedAt)

    companion object {
        /* Throws for an answer that doesn't say whether plans are sold: taken for "no", it would be kept, and never asked again. */
        fun from(json: JSONObject): BillingSummary {
            val enabled = json.opt("enabled") as? Boolean ?: throw AuthFailure("Your plan didn’t load.")
            val subscription = json.optJSONObject("subscription")
            return BillingSummary(
                enabled, subscription?.optString("productName"), subscription?.optString("currentPeriodEnd"),
                subscription?.optBoolean("cancelAtPeriodEnd") ?: false, json.optJSONObject("family")?.let(BillingFamily::from),
                // `opt` and a type check: a JSON null is JSONObject.NULL, which `optString` turns into "null".
                subscription?.opt("status") as? String, subscription?.opt("endedAt") as? String,
            )
        }
    }
}

/*
 * What a personal plan's status means, as the web's `planStanding`
 * (packages/billing/src/protocol.ts). Only a live plan (active, trialing, or
 * past_due while Polar retries a renewal) gives its storage and is the plan
 * Account names. `unpaid` and `incomplete` (a payment that never went through)
 * and `paused` haven't ended, since a payment or a resume brings them back, but
 * give nothing: the person is on Free meanwhile. An ended plan, `canceled`,
 * `incomplete_expired`, or a status Polar adds later is Free. A server that
 * records an unpaid plan as ended lands on Free too, never on "Renews".
 */
enum class PlanStanding {
    LIVE, PAYMENT_FAILED, PAUSED, ENDED;

    companion object {
        fun of(status: String?, endedAt: String?): PlanStanding = when {
            endedAt != null -> ENDED
            status == "active" || status == "trialing" || status == "past_due" -> LIVE
            status == "unpaid" || status == "incomplete" -> PAYMENT_FAILED
            status == "paused" -> PAUSED
            else -> ENDED
        }
    }
}

/* A personal plan Polar still holds that gives nothing: its payment failed, or it is paused. */
data class LapsedPlan(
    /* "Pro", without an interval the product's name may end in ("Pro (monthly)"). */
    val name: String,
    val paused: Boolean,
) {
    /* The card's line: "Pro’s payment didn’t go through", "Pro is paused". */
    val line: String get() = if (paused) "$name is paused" else "$name’s payment didn’t go through"
    /* Whose room it is, for Plan and storage and Not enough room. */
    val room: String get() = "You have Free’s storage for now."

    companion object {
        private val interval = Regex("""\s*\((monthly|yearly|annual)\)\s*$""", RegexOption.IGNORE_CASE)
        fun of(productName: String, paused: Boolean) = LapsedPlan(productName.replace(interval, ""), paused)
    }
}

/* The family whose plan a pooled person's storage comes from: a name that isn't blank, as for a pool. */
data class BillingFamily(val name: String, val planName: String?) {
    companion object {
        fun from(json: JSONObject): BillingFamily? {
            val name = (json.opt("name") as? String)?.takeUnless { it.isBlank() } ?: return null
            return BillingFamily(name, (json.opt("planName") as? String)?.trim()?.ifEmpty { null })
        }
    }
}

/*
 * What Account says about the plan (docs/families-shared-pool.md 9). Read only,
 * as all billing on the phone is: no way to buy or change a plan here (Google
 * Play's payments policy, as Apple's 3.1.3(f) on iOS).
 *
 * While the storage figures are a family's pool, the plan is the family's: its
 * name from `/api/billing`'s `family` ("Family plan" until that answers) and the
 * line "Shared with <family>" (no possessive: "The Lindqvists’s" reads badly). A personal plan is never shown then, since the
 * person no longer draws from it (billing ends it, 5.1). Without a readable
 * `pool` it is the personal plan while it is live (PlanStanding), else Free,
 * with the lapsed plan's words when its payment failed or it is paused.
 */
data class PlanDisplay(
    /* The plan's name, the card's heading. */
    val name: String,
    /* "Shared with Lindqvist family" while pooled, else null. */
    val source: String?,
    /* The family's name while pooled, for labels that would otherwise read as the person's own. */
    val family: String?,
    /* The live personal plan's renewal or end date, shown only when not pooled. */
    val periodEnd: String?,
    val cancelAtPeriodEnd: Boolean,
    /* The live personal plan's renewal is past due: Polar is still retrying it. */
    val overdue: Boolean = false,
    /* The personal plan that gives nothing until it is paid for or resumed; null while pooled. */
    val lapsed: LapsedPlan? = null,
) {
    companion object {
        fun of(allowance: StorageAllowance?, billing: BillingSummary?): PlanDisplay {
            // The storage answer decides; the billing one only when storage didn't answer at all,
            // so a failed read never puts back a personal plan the person no longer draws from.
            val family = if (allowance != null) allowance.pool?.name else billing?.family?.name
            return if (family != null) {
                PlanDisplay(billing?.family?.planName ?: "Family plan", "Shared with $family", family, null, false)
            } else {
                val name = billing?.planName?.takeIf { it.isNotEmpty() }
                val standing = billing?.standing ?: PlanStanding.ENDED
                when {
                    billing == null || standing == PlanStanding.ENDED -> PlanDisplay("Free", null, null, null, false)
                    standing == PlanStanding.LIVE -> PlanDisplay(name ?: "Free", null, null, billing.periodEnd, billing.cancelAtPeriodEnd, overdue = billing.status == "past_due")
                    else -> PlanDisplay("Free", null, null, null, false, lapsed = LapsedPlan.of(name ?: "Your plan", standing == PlanStanding.PAUSED))
                }
            }
        }
    }
}

/*
 * OPAQUE sign-in against the HushOS API, entirely native: the Rust core runs
 * the client steps; the session cookie goes to the encrypted store; a device
 * bundle is made when there is none for this user and credential, so the
 * documents provider can open the account key afterwards.
 */
object Auth {
    /* The two sign-in failures a person can act on, in the words the board settles on. */
    const val MISMATCH = "That email and password don’t match. Check them and try again."
    const val UNREACHABLE = "Couldn’t reach HushOS. Check your connection and try again."
    /* Fixed words for a phrase the core refused: its own text (a type name, a detail) never reaches the screen. */
    fun phraseRefused(coreMessage: String?): String {
        val said = coreMessage?.substringAfter(": ").orEmpty()
        return if (said.isBlank() || said.startsWith("The recovery phrase does not match")) PHRASE_REFUSED else PHRASE_UNCHECKED
    }

    const val PHRASE_REFUSED = "These words didn’t work. Check they’re from your newest kit."
    const val PHRASE_UNCHECKED = "These words couldn’t be checked. Try again."

    private class Reply(val body: JSONObject, val cookie: String?, val enrollment: String? = null, val text: String = "")

    /* A reply as it arrived: the status, the body as text for the core to read, and the cookies if any came. */
    internal class RawReply(val status: Int, val text: String, val body: JSONObject, val cookie: String?, val enrollment: String?)

    /* Sends and returns whatever came back, any status; throws only when nothing did. */
    internal fun send(origin: String, path: String, body: JSONObject, cookie: String? = null): RawReply {
        val connection = URL(origin + path).openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/json")
        connection.setRequestProperty("Origin", origin)
        connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
        if (cookie != null) connection.setRequestProperty("Cookie", cookie)
        connection.connectTimeout = 30_000
        connection.readTimeout = 60_000
        val status: Int
        val text: String
        try {
            connection.outputStream.use { it.write(body.toString().toByteArray()) }
            status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            text = stream?.bufferedReader()?.use { it.readText() } ?: ""
        } catch (error: java.io.IOException) {
            throw AuthUnreachable()
        }
        val parsed = runCatching { JSONObject(text) }.getOrDefault(JSONObject())
        var token: String? = null
        var enrollment: String? = null
        for (header in connection.headerFields.filterKeys { it.equals("Set-Cookie", ignoreCase = true) }.values.flatten()) {
            val pair = header.split(";")[0].trim()
            if (pair.startsWith("hushos-session=") || pair.startsWith("__Host-hushos-session=")) token = pair.substringAfter("=").ifEmpty { null }
            if (pair.startsWith("hushos-enrollment=") || pair.startsWith("__Host-hushos-enrollment=")) enrollment = pair.substringAfter("=").ifEmpty { null }
        }
        return RawReply(status, text, parsed, token, enrollment)
    }

    private fun post(origin: String, path: String, body: JSONObject, cookie: String? = null): Reply {
        val reply = send(origin, path, body, cookie)
        // The server's own words also send Android 10 to the browser, and this app runs on none.
        if (reply.status == 426 && reply.body.optString("code") == "unsupported") throw AuthFailure(Problems.UPDATE, reply.status)
        if (reply.status !in 200..299) throw AuthFailure(Problems.signIn(reply.status, reply.body.optString("message")), code = reply.body.opt("code") as? String)
        return Reply(reply.body, reply.cookie, reply.enrollment, reply.text)
    }

    /*
     * Account recovery, as the web's /recover: the server emails a link; the link proves the
     * address (and leaves an enrollment token, kept here in memory only); the 24 words open
     * the account key; a new password registers again and seals it; a new phrase replaces the
     * old one, signed with the old phrase's key so the server knows the words were right.
     */
    fun requestRecoveryEmail(origin: String, email: String): String =
        post(origin, "/api/auth/recover/email", JSONObject().put("email", email)).body.optString("message")

    /* The email link's token: the address it was sent to, and the enrollment the next steps need. */
    data class RecoveryEnrollment(val email: String, val token: String)

    fun verifyRecoveryLink(origin: String, verifyToken: String): RecoveryEnrollment {
        val reply = post(origin, "/api/auth/register/verify", JSONObject().put("token", verifyToken))
        val enrollment = reply.body.optJSONObject("enrollment") ?: throw AuthFailure("This link didn’t work.")
        if (enrollment.optString("purpose") != "recover") throw AuthFailure("This link belongs to a different account flow. Request a new link.")
        return RecoveryEnrollment(enrollment.getString("email"), reply.enrollment ?: throw AuthFailure("This link didn’t work."))
    }

    /*
     * The account a recovery opened, and its new phrase with the recovery key for the kit file. `user` is
     * null when the sign-in after the reset didn't happen: the words are shown all the same, and the person
     * signs in after them. `certain` is false when nothing says the reset was made (its reply was lost and
     * so was the sign-in's): the words are shown, and said to be kept beside the old ones.
     */
    class Recovered(val userId: String, val email: String, val user: SessionUser?, val phrase: String, val recovery: JSONObject, val recoveryVersion: Long, val certain: Boolean)

    /*
     * Resets the password with the phrase, then signs in with the new one. Once `recover/finish` has been
     * sent and not refused the new phrase is returned whatever happens next (Reset): the old one may be
     * dead already, and the new one exists only here. `sent` runs then, before any session is stored, with
     * the account's id: the caller marks the words as waiting.
     */
    fun recover(context: Context, origin: String, enrollment: RecoveryEnrollment, phrase: String, password: String, sent: (String) -> Unit = {}): Recovered {
        val made = resetNow(origin, enrollment, phrase, password)
        // Refused: nothing changed, and nothing is tried with the new password. Otherwise the sign-in is tried
        // (twice at most). When the reset's own reply was lost, that sign-in is also what says whether it was made.
        var proved: Reset.Proved = Reset.Proved.Unknown
        if (made.sent !is Reset.Sent.Refused) {
            sent(made.userId)
            // Nothing after the reset's request may throw but an answered refusal: the new phrase may be the account's.
            proved = runCatching { Reset.prove { proveReset(context, origin, enrollment.email, made, SignInBy.Person, keepsSession = false) } }.getOrDefault(Reset.Proved.Unknown)
        }
        return when (val settled = Reset.settle(made.sent, proved)) {
            is Reset.Settled.Refused -> throw AuthFailure(Reset.refusal(settled.said, StepWords.NOT_RESET))
            is Reset.Settled.Show -> Recovered(made.userId, enrollment.email, settled.user, made.phrase, made.recovery, made.recovery.getLong("recoveryVersion"), settled.certain)
        }
    }

    /*
     * A change that replaces the recovery phrase (a reset, a rotation), once its last request has gone out: the new
     * phrase, what that request answered, and the two salts this change generated (the account envelope's and the
     * recovery key's), which a later reply carries only if the change was made. `memory`: what this phone remembers
     * once it is known to have been made (a rotation's new root). `password`: the one the account has after it, which
     * the sign-in that follows uses: a rotation's is what opened the account (TypedPassword), not always what was typed.
     */
    internal class ResetMade(val userId: String, val phrase: String, val recovery: JSONObject, val sent: Reset.Sent, val envelopeSalt: String, val recoverySalt: String,
        val password: String, val memory: com.hushos.core.DeviceMemory? = null)

    /* The reset itself, up to and including `recover/finish`, and what that answered. Anything before it that fails is thrown: nothing was changed. */
    internal fun resetNow(origin: String, enrollment: RecoveryEnrollment, phrase: String, password: String): ResetMade {
        val cookie = (if (origin.startsWith("https:")) "__Host-hushos-enrollment" else "hushos-enrollment") + "=" + enrollment.token
        val registration = opaqueStartRegistration(password)
        val challenge = post(origin, "/api/auth/recover/start", JSONObject().put("registrationRequest", registration.request), cookie).body
        val userId = challenge.getString("userId")
        val current = recoveryEnvelope(challenge.getJSONObject("recovery"))
        val credentialVersion = challenge.getLong("credentialVersion").toULong()
        // The phrase opens the account key (and is refused when it isn't this account's).
        val accountKey = try {
            com.hushos.core.recoveryOpen(userId, phrase, current)
        } catch (error: com.hushos.core.CoreException) {
            // The web's words for a phrase that isn't this account's (or is an older kit's). The core's own text is
            // for developers: it goes to the log, and anything else the core refused gets fixed words too.
            android.util.Log.w("HushOS", "recovery phrase refused", error)
            throw AuthFailure(phraseRefused(error.message))
        }
        val registered = opaqueFinishRegistration(password, registration.state, challenge.getString("registrationResponse"))
        val sealed = accountSeal(userId, registered.exportKey, accountKey, current.keyVersion, credentialVersion + 1uL)
        val next = com.hushos.core.recoveryCreate(userId, accountKey, current.recoveryVersion + 1uL, current.keyVersion)
        val attempt = challenge.getString("attemptToken")
        val signature = com.hushos.core.recoveryResetSign(userId, phrase, current, attempt, credentialVersion, registered.record, sealed, next.envelope)
        // Everything the caller needs is made before the request goes: nothing after it may throw.
        val kit = json(next.envelope)
        // From here the server may have taken the reset whatever comes back, or nothing does: never thrown, only read.
        val sent = try {
            val reply = send(origin, "/api/auth/recover/finish", JSONObject().put("userId", userId).put("attemptToken", attempt)
                .put("credentialVersion", credentialVersion.toLong()).put("registrationRecord", registered.record)
                .put("envelope", JSONObject().put("envelopeVersion", sealed.envelopeVersion.toInt()).put("keyVersion", sealed.keyVersion.toLong())
                    .put("credentialVersion", sealed.credentialVersion.toLong()).put("wrappingSalt", sealed.wrappingSalt)
                    .put("wrappingNonce", sealed.wrappingNonce).put("encryptedKey", sealed.encryptedKey))
                .put("recovery", kit).put("signature", signature), cookie)
            Reset.sent(reply.status, reply.body)
        } catch (error: Exception) {
            Reset.Sent.Unknown
        }
        return ResetMade(userId, next.phrase, kit, sent, sealed.wrappingSalt, next.envelope.wrappingSalt, password)
    }

    /*
     * One sign-in with the new password, and what it shows about the change. Signing in is not the evidence:
     * someone who reset to the password they already had signs in against the unchanged account, and a rotation
     * keeps the password. What the change made is: the session's envelope carries the wrapping salt this change
     * generated only if the change was made, and a second step names the recovery key with this change's salt
     * only then. Salts, not version numbers: "one more than before" is also what someone else's change makes.
     *
     * - Made: the session is opened; or the step (docs/two-step-design.md 4, 5) is answered with the phrase
     *   just made here, which the person has not seen yet, so someone with only their phrase is not asked
     *   for a method they may have lost. A step that does not pass still shows the change was made.
     * - Another salt, or the new password refused: the look's session is ended and never stored, and the step
     *   is not answered, so no wrong answer is counted. Not proof that nothing changed (Reset.settle).
     * - No reply carries a salt: unknown.
     *
     * A rotation's (`keepsSession`) is the app's own sign-in, by the session the rotation was asked under.
     */
    private fun proveReset(context: Context, origin: String, email: String, made: ResetMade, by: SignInBy, keepsSession: Boolean): Reset.Proved = SessionGuard.signingIn {
        proved(
            probe = {
                when (val met = passwordHalf(context, origin, email, made.password, by)) {
                    is Met.Step -> Probe.Step(met.pending)
                    is Met.Session -> Probe.Session(
                        met.reply.body.optJSONObject("envelope")?.optString("wrappingSalt")?.ifEmpty { null },
                        open = { openSession(context, origin, email, met.exportKey, met.reply, by) },
                        end = { met.reply.cookie?.let { endSession(origin, it) } },
                    )
                }
            },
            answer = { pending, proof -> answerStep(context, pending, proof, by) },
            envelopeSalt = made.envelopeSalt, recoverySalt = made.recoverySalt, freshPhrase = made.phrase, keepsSession = keepsSession,
        )
    }

    /* What the sign-in with the new password met: a session not yet stored (with the salt its envelope was sealed under), or the step. */
    internal sealed class Probe {
        class Session(val envelopeSalt: String?, val open: () -> SessionUser, val end: () -> Unit) : Probe()
        class Step(val pending: PendingSignIn) : Probe()
    }

    /* The rule above, over a sign-in and a step's answer the caller supplies, so every way it can end is tested. */
    /*
     * `keepsSession` (a rotation): a session on the account as it was is kept, not ended. The person was signed in
     * with this password a moment ago and still is; they stay in the app, and the words are shown with "keep both".
     * After a reset it is ended: whoever holds the emailed link and the phrase is not thereby signed in to an
     * account the reset did not change.
     */
    internal fun proved(probe: () -> Probe, answer: (PendingSignIn, com.hushos.core.StepProof) -> SessionUser, envelopeSalt: String, recoverySalt: String, freshPhrase: String,
        keepsSession: Boolean = false): Reset.Proved {
        val met = try {
            probe()
        } catch (error: WrongPassword) {
            return Reset.Proved.NotApplied
        } catch (error: Exception) {
            // No answer, a limit, or the session's own reply gone missing: nothing carries a salt.
            return Reset.Proved.Unknown
        }
        return when (met) {
            is Probe.Session -> when (met.envelopeSalt) {
                envelopeSalt -> runCatching { Reset.Proved.SignedIn(met.open()) }.getOrDefault(Reset.Proved.Applied)
                // Another envelope: the password signs in because it was the password already. The session was only asked
                // for to look: ended, never stored. With no salt in the reply at all, nothing is known.
                else -> when {
                    met.envelopeSalt != null && keepsSession -> runCatching<Reset.Proved> { Reset.Proved.Unconfirmed(met.open()) }.getOrElse { runCatching { met.end() }; Reset.Proved.NotApplied }
                    else -> { runCatching { met.end() }; if (met.envelopeSalt == null) Reset.Proved.Unknown else Reset.Proved.NotApplied }
                }
            }
            is Probe.Step -> {
                val challenge = met.pending.challenge
                val signing = challenge.phrase ?: return Reset.Proved.Unknown
                // Another recovery key than the one just made: the new phrase would be a wrong answer, and is not sent.
                if (signing.wrappingSalt != recoverySalt) return Reset.Proved.NotApplied
                if (com.hushos.core.StepMethod.PHRASE !in challenge.methods) return Reset.Proved.Applied
                runCatching {
                    Reset.Proved.SignedIn(answer(met.pending, com.hushos.core.StepProof.Phrase(com.hushos.core.twoStepPhraseSign(freshPhrase, signing.wrappingSalt, signing.userId, challenge.token))))
                }.getOrDefault(Reset.Proved.Applied)
            }
        }
    }

    /* Ends a session by its cookie's token alone, touching nothing this phone has stored. Best effort: it runs out by itself otherwise. */
    private fun endSession(origin: String, token: String) {
        val cookieName = if (origin.startsWith("https:")) "__Host-hushos-session" else "hushos-session"
        runCatching { send(origin, "/api/auth/logout", JSONObject(), "$cookieName=$token") }
    }

    /*
     * Sign-up, as the web's /register: the server emails a code and a link; either proves the address and
     * leaves an enrollment token (kept in memory only); the password registers with OPAQUE; every
     * key is made here by the core (account_create) and only sealed halves and public keys are
     * sent. The caller then signs in with the password, as the web does, and reads the phrase back.
     */
    /* Returns the code's handle, which the server wants back with the code; null when the email has a link only (codes paused, or an older server). */
    fun requestSignupEmail(origin: String, email: String): String? =
        // `app`: the link comes back as /register/complete?app=1, as iOS needs it (its apple-app-site-association claims only that).
        post(origin, "/api/auth/register/email", JSONObject().put("email", email).put("app", true).put("code", true)).body.optString("handle").ifEmpty { null }

    /* The emailed code, traded for the enrollment. A refusal the page acts on is thrown as `SignupCodeRefusal`. */
    fun verifySignupCode(origin: String, email: String, handle: String, code: String): SignupEnrollment {
        val reply = send(origin, "/api/auth/register/code", JSONObject().put("email", email).put("handle", handle).put("code", code))
        if (reply.status !in 200..299) {
            val said = reply.body.optString("message")
            throw SignupCodeRefusal.of(reply.status, reply.body.optString("code"), said) ?: AuthFailure(Problems.signIn(reply.status, said))
        }
        return signupEnrollment(origin, reply.body, reply.enrollment)
    }

    /* A verified sign-up, by code or by link: the address it confirmed and the token the next steps need. */
    /* `origin`: the server that issued it, the only one its token is ever sent to (a server changed since never sees it). */
    data class SignupEnrollment(val email: String, val token: String, val origin: String)

    fun verifySignupLink(origin: String, verifyToken: String): SignupEnrollment {
        val reply = post(origin, "/api/auth/register/verify", JSONObject().put("token", verifyToken))
        return signupEnrollment(origin, reply.body, reply.enrollment)
    }

    private fun signupEnrollment(origin: String, body: JSONObject, token: String?): SignupEnrollment {
        val enrollment = body.optJSONObject("enrollment") ?: throw AuthFailure(Problems.SERVER)
        if (enrollment.optString("purpose") != "register") throw AuthFailure("This link belongs to a different account flow. Request a new link.")
        return SignupEnrollment(enrollment.getString("email"), token ?: throw AuthFailure(Problems.SERVER), origin)
    }

    /*
     * Creates the account; returns its user id. The caller signs in next. The one thing stored is the RecoveryWords
     * marker, set before the account is sent: if the server makes it but its answer is lost, the words still come first
     * at the next sign-in, here or in a picker.
     *
     * It begins with version 3 keys where the server says it takes them (no answer is no). Where that one then refuses
     * them, it gets version 2 keys, once and without asking again: the account moves on when it is open.
     * Any other refusal is the caller's, and where the answer got lost nothing is sent again: the account may be there.
     */
    fun register(enrollment: SignupEnrollment, name: String, password: String): String {
        val larger = takesLargerKeys(enrollment.origin)
        return try {
            registerWith(enrollment, name, password, larger)
        } catch (refused: AuthFailure) {
            if (!larger || refused.code != "identity-version") throw refused
            registerWith(enrollment, name, password, identityV3 = false)
        }
    }

    private fun registerWith(enrollment: SignupEnrollment, name: String, password: String, identityV3: Boolean): String {
        val origin = enrollment.origin
        val cookie = (if (origin.startsWith("https:")) "__Host-hushos-enrollment" else "hushos-enrollment") + "=" + enrollment.token
        val registration = opaqueStartRegistration(password)
        val challenge = post(origin, "/api/auth/register/start", JSONObject().put("registrationRequest", registration.request), cookie).body
        val userId = challenge.optString("userId").ifEmpty { throw AuthFailure("Something went wrong. Try again in a moment.") }
        val registered = opaqueFinishRegistration(password, registration.state, challenge.getString("registrationResponse"))
        val made = com.hushos.core.accountCreate(userId, registered.exportKey, identityV3)
        val sealed = made.envelope
        RecoveryWords.begun(userId)
        post(origin, "/api/auth/register/finish", JSONObject().put("name", name).put("registrationRecord", registered.record)
            .put("envelope", JSONObject().put("envelopeVersion", sealed.envelopeVersion.toInt()).put("keyVersion", sealed.keyVersion.toLong())
                .put("credentialVersion", sealed.credentialVersion.toLong()).put("wrappingSalt", sealed.wrappingSalt)
                .put("wrappingNonce", sealed.wrappingNonce).put("encryptedKey", sealed.encryptedKey))
            .put("recovery", json(made.recovery)).put("identity", json(made.identity))
            .put("workspace", JSONObject().put("id", made.workspaceId).put("grant", json(made.grant))), cookie)
        return userId
    }

    /*
     * Signs in and returns who signed in, for a caller with no step screen (a new account's first
     * sign-in): an account that asks for a second step is told to sign in from the app's own screen.
     */
    fun signIn(context: Context, origin: String, email: String, password: String): SessionUser =
        when (val result = startSignIn(context, origin, email, password, SignInBy.Person)) {
            is SignIn.SignedIn -> result.user
            is SignIn.Step -> throw AuthFailure(StepWords.OPEN_APP)
        }

    /* Where a sign-in stands after the password: signed in, or stopped at the account's second step. */
    sealed class SignIn {
        data class SignedIn(val user: SessionUser) : SignIn()
        class Step(val pending: PendingSignIn) : SignIn()
    }

    /* Under SessionGuard: a removal wipe never runs while a sign-in stores its session, in any screen of the app. */
    fun startSignIn(context: Context, origin: String, email: String, password: String, by: SignInBy): SignIn =
        SessionGuard.signingIn { startSignInNow(context, origin, email, password, by) }

    /*
     * The password's half of a sign-in (docs/two-step-design.md 4). `twoStep: 1` says this build can
     * answer a second step; an account that has one gets no session, no cookie and no envelope here,
     * only the step, and what the password opened waits in `PendingSignIn` for the answer. The reply
     * is read whole by the core: one that is neither the session nor the step is a `LostReply`.
     */
    private fun startSignInNow(context: Context, origin: String, email: String, password: String, by: SignInBy): SignIn =
        when (val met = passwordHalf(context, origin, email, password, by)) {
            is Met.Session -> SignIn.SignedIn(openSession(context, origin, email, met.exportKey, met.reply, by))
            is Met.Step -> { by.require(context); SignIn.Step(met.pending) }
        }

    /* What the password's half met, with nothing stored yet: the session's reply (whole, with its cookie), or the step. */
    internal sealed class Met {
        class Session(val reply: RawReply, val exportKey: ByteArray) : Met()
        class Step(val pending: PendingSignIn) : Met()
    }

    private fun passwordHalf(context: Context, origin: String, email: String, password: String, by: SignInBy): Met {
        lateinit var heard: Reply
        val opened = TypedPassword.open(password, null, ::WrongPassword) { _, request ->
            by.require(context)
            heard = post(origin, "/api/auth/login/start", JSONObject().put("email", email).put("startLoginRequest", request))
            if (listOf("attemptToken", "loginResponse").any { heard.body.optString(it).isEmpty() }) throw AuthFailure("Something went wrong. Try again in a moment.")
            heard.body
        }
        return finishHalf(context, origin, email, heard.text, opened.attemptToken, opened.finish.request, opened.finish.exportKey, by)
    }

    /*
     * The finish itself. It ends the session this phone's device has at the server, so for the app's own sign-in the device key
     * is read first and `by` asked after, before each request: a session stored since is never the one it ends.
     */
    internal fun finishHalf(context: Context, origin: String, email: String, startText: String, attemptToken: String, request: String, exportKey: ByteArray, by: SignInBy): Met {
        // The device key's proof, only for the account it was made for: the same device comes back.
        DeviceRegistrations.settled(Shared.session(context))
        val identity = Shared.deviceIdentity(context)
        val device = deviceProof(identity, email, attemptToken)
        val passkeys = Passkeys.usable(origin)
        val reply = finishNamed(StepAdverts.stored(context), origin, startText, passkeys, { methods -> finishBody(attemptToken, request, device, methods) }) {
            by.require(context)
            send(origin, "/api/auth/login/finish", it)
        }
        return when (val read = signInReply(reply, StepWords.LOST_SIGN_IN)) {
            null -> Met.Session(reply, exportKey)
            else -> Met.Step(pending(origin, email, read, exportKey, passkeys, identity.takeIf { device != null }))
        }
    }

    /*
     * The step a sign-in stopped at, as this phone holds it. When it lists another device, the key this sign-in
     * would ask it with is settled now: the stored key whose proof just went (`proved`), or one made here, before
     * there is a session (StepDeviceKey). With no key to be had, another device is not offered.
     */
    internal fun pending(
        origin: String, email: String, challenge: com.hushos.core.StepChallenge, exportKey: ByteArray, passkeys: Boolean, proved: Shared.DeviceIdentity?,
        key: (Shared.DeviceIdentity?) -> StepDeviceKey? = StepDeviceKey::forSignIn,
    ): PendingSignIn {
        val deviceKey = if (com.hushos.core.StepMethod.DEVICE in challenge.methods) key(proved) else null
        return PendingSignIn(origin, email, challenge.offered(passkeys, device = deviceKey != null), exportKey, deviceKey = deviceKey)
    }

    /*
     * Sends `login/finish`, naming what this phone can answer beyond codes and the phrase
     * (`twoStepMethods`, docs/two-step-design.md 12) only to a server whose `login/start` reply
     * (`startText`) said it reads the field. What it said is remembered for `origin`: the session that
     * comes of this sign-in names methods at its changes too. A schema's refusal (a rolling update that
     * answers the two requests from different releases) looked at nothing, so the same request, with the
     * same attempt, goes once more without the field.
     */
    internal fun finishNamed(adverts: StepAdverts, origin: String, startText: String, passkeys: Boolean, body: (List<String>?) -> JSONObject, send: (JSONObject) -> RawReply): RawReply {
        val advertised = com.hushos.core.stepMethodsAdvertised(startText)
        adverts.write(origin, advertised)
        // Another device is always named: a phone the account knows asks with its device key, and one that has none yet makes it to ask with.
        return StepNames.atSignIn(advertised, { it.status }) { named -> send(body(if (named) com.hushos.core.stepMethodsNamed(passkeys, true) else null)) }
    }

    /*
     * A sign-in by a phone that holds the account's newest recovery phrase in memory (after its own rotation
     * or reset): a second step that names that phrase's recovery key is answered with it, so nobody is sent to
     * a step they would need those words for. A step that names another key is left for the person, and so is
     * one whose answer did not come back as a session.
     */
    fun signInHolding(context: Context, origin: String, email: String, password: String, phrase: String, recoverySalt: String, by: SignInBy): SignIn =
        holding(startSignIn(context, origin, email, password, by), phrase, recoverySalt, { by.require(context) }) { pending, proof -> answerStep(context, pending, proof, by) }

    /*
     * `recoverySalt`: the held recovery key's own wrapping salt. The step names it only when that key is the account's.
     * `require` is asked before a step is handed back (SignInBy.require): it would show over a session stored meanwhile.
     */
    internal fun holding(taken: SignIn, phrase: String, recoverySalt: String, require: () -> Unit, answer: (PendingSignIn, com.hushos.core.StepProof) -> SessionUser): SignIn {
        val pending = (taken as? SignIn.Step)?.pending ?: return taken
        val signing = pending.challenge.phrase
        if (signing == null || recoverySalt.isEmpty() || signing.wrappingSalt != recoverySalt || com.hushos.core.StepMethod.PHRASE !in pending.challenge.methods) {
            require()
            return taken
        }
        return runCatching {
            SignIn.SignedIn(answer(pending, com.hushos.core.StepProof.Phrase(com.hushos.core.twoStepPhraseSign(phrase, signing.wrappingSalt, signing.userId, pending.challenge.token))))
        }.getOrElse { require(); taken }
    }

    /* What `login/finish` is sent. `twoStep: 1` is what lets an account with the step sign in here: without it the server answers `update-required`. */
    /* `methods`: `twoStepMethods`, for a server that said it reads the field; null leaves it out. `twoStep` itself never changes: an older server's schema takes 1 and nothing else. */
    internal fun finishBody(attemptToken: String, finishRequest: String, device: JSONObject?, methods: List<String>? = null): JSONObject =
        JSONObject().put("attemptToken", attemptToken).put("finishLoginRequest", finishRequest).put("twoStep", 1)
            .apply { device?.let { put("device", it) } }
            .apply { methods?.let { put("twoStepMethods", JSONArray(it)) } }

    /*
     * What `login/finish` or `login/two-step` answered, as the core reads it: null for the session,
     * the step to answer, or a throw. A wrong password and the limiter's 429 are a sign-in's own
     * refusals, in the server's words as before; a step's refusal is a `StepRefused` with its code; a
     * reply that is not the server's answer is a `LostReply`, never a sign-in; so is the session's
     * body without its cookie.
     */
    internal fun signInReply(reply: RawReply, lost: String, answering: Boolean = false): com.hushos.core.StepChallenge? =
        when (val read = com.hushos.core.signInReplyRead(reply.status.toUShort(), reply.text)) {
            // The session is its body and its cookie: a whole body that lost the cookie on the way hands over nothing.
            is com.hushos.core.StepReply.Done -> if (reply.cookie == null) throw LostReply(lost) else null
            // Another step in place of the session is not what the step's own route answers.
            is com.hushos.core.StepReply.Step -> if (answering) throw LostReply(lost) else read.challenge
            is com.hushos.core.StepReply.Refused ->
                if (!answering && (read.refusal == com.hushos.core.StepRefusal.OTHER || read.refusal == com.hushos.core.StepRefusal.BUSY))
                    throw AuthFailure(Problems.signIn(reply.status, read.message), reply.status)
                else throw StepRefused(read.refusal, read.message, reply.status)
            is com.hushos.core.StepReply.Lost -> throw LostReply(lost)
        }

    /*
     * The step's answer: on a right one the server answers exactly what `login/finish` answers
     * without a step, and the envelope opens under what the password gave. A wrong answer, an ended
     * step and a lost reply are thrown; `StepOutcome` says what the screen does next.
     */
    fun answerStep(context: Context, pending: PendingSignIn, proof: com.hushos.core.StepProof, by: SignInBy): SessionUser = SessionGuard.signingIn {
        by.require(context)
        val reply = answerStepAt(pending.origin, pending.challenge.token, proof)
        openSession(context, pending.origin, pending.email, pending.exportKey, reply, by, made = pending.deviceKey?.made)
    }

    /* The request itself: the reply when it is the session's, a throw for anything else. */
    internal fun answerStepAt(origin: String, token: String, proof: com.hushos.core.StepProof): RawReply {
        val reply = send(origin, "/api/auth/login/two-step", StepAnswer(token, proof).json())
        signInReply(reply, StepWords.lostAnswer(proof), answering = true)
        return reply
    }

    /* The session's reply, whole (the core checked): the session and the device memory are stored, and the account returned. */
    /* `made`: the device key this sign-in made to ask another device with, which the phone then registers (`registerDevice`). */
    /* The person may have signed out while the server was answering the app's own sign-in (`by`): nothing of the account comes back to the phone then. */
    internal fun openSession(context: Context, origin: String, email: String, exportKey: ByteArray, finished: RawReply, by: SignInBy,
                             made: com.hushos.core.DeviceSigningKey? = null): SessionUser {
        val user = finished.body.optJSONObject("user")?.let(SessionUser::from) ?: throw AuthFailure("Signed in, but the session was not returned.")
        val envelopeJson = finished.body.optJSONObject("envelope") ?: throw AuthFailure("Signed in, but the session was not returned.")
        val token = finished.cookie ?: throw AuthFailure("Signed in, but the session was not returned.")
        lateinit var envelope: AccountKeyEnvelope
        lateinit var accountKey: ByteArray
        var another = false
        // Kept only when it opens to this very account key: one that doesn't would outlive every sign-in. Behind the app lock, or
        // another account's, it can't be asked.
        fun stands() = (try { Shared.device(context) } catch (_: Exception) { null })?.let {
            com.hushos.core.deviceStillOpens(it.deviceKey, it.bundle, user.id, envelope.keyVersion, envelope.credentialVersion, accountKey)
        } == true
        fun memory() = deviceRemember(user.id, accountKey, envelope.keyVersion, envelope.credentialVersion, UUID.randomUUID().toString())
        val person = by === SignInBy.Person
        // Of the lock this may be made in the place of, before there is a new drive to take for its.
        AppLock.letGo()
        val session = runCatching { SessionGuard.storing {
            by.require(context)
            // The last account's sign-out first, if something of it was left: until then nobody is signed in here (Shared.session).
            if (!finishSignOut(context, keepRecoveryFor = user.id)) throw AuthFailure(STILL_LEAVING)
            // Another account's data on this phone goes before this one's session exists, and that account's session goes
            // first, so nothing still at work for it (a rollback mark) writes after the wipe.
            val phone = AccountStore.of(context)
            if (!phone.isKnown()) throw AuthFailure(STILL_LEAVING)
            // Before anything is stored: an envelope this password doesn't open leaves no session for the next start.
            envelope = envelope(envelopeJson)
            accountKey = accountUnlock(user.id, exportKey, envelope)
            another = !phone.owner().equals(user.id, ignoreCase = true)
            if (another) Shared.clearSession(context)
            if (!phone.claim(user.id)) throw AuthFailure(STILL_LEAVING)
            // The app's own sign-in, after a change: its pair first. Refused, the session before stays, under which it is tried again (rotated).
            if (!person && !stands() && !Shared.writeDevice(context, memory())) throw AuthFailure(NOT_KEPT)
            Shared.writeOrigin(context, origin)
            Shared.Session(origin, token, user.id, user.email).also { Shared.writeSession(context, it) }
        } }.getOrElse { refused -> endUnkept(context, origin, token, finished); throw refused }
        // Made in the check's place, it turns the app lock off.
        if (person && !stands() && rememberDevice(context, session, memory(), signsIn = true) == false) {
            // Behind this account's lock what was there may still open. Else it doesn't: this would be a session with no drive.
            val dropped = SessionGuard.storing {
                ((another || !AppLock.isOn(context)) && Shared.session(context) == session).also { if (it) Shared.clearSession(context) }
            }
            if (dropped) endUnkept(context, origin, token, finished)
            throw AuthFailure(NOT_KEPT)
        }
        // A device the proof did not bring back describes itself and gets a key, while the drive opens. A key made for this
        // sign-in that could not be registered is dropped with the try: the next launch registers a fresh one.
        SessionDevice.from(finished.body.optJSONObject("device"))?.let { device ->
            DeviceRegistrations.begin(session) { registerDevice(context, device, user.id, user.email.ifEmpty { email }, made, session) }
        }
        return user
    }

    /* A new session this phone didn't keep ends, but for one that took over a device the stored session is on: ending it would remove that device. */
    private fun endUnkept(context: Context, origin: String, token: String, finished: RawReply) {
        val attached = finished.body.optJSONObject("device")?.optBoolean("attached") == true
        if (!(attached && Shared.session(context) != null)) endSession(origin, token)
    }

    /*
     * The device key's proof for `attemptToken`, when `identity` was made for the email being signed
     * in with; null otherwise, so a phone shared by two people never tells the server that one
     * person's device is signing in as the other.
     */
    internal fun deviceProof(identity: Shared.DeviceIdentity?, email: String, attemptToken: String): JSONObject? {
        if (identity == null || identity.emailHash != deviceEmailHash(email)) return null
        val signature = runCatching { deviceSessionSign(identity.seed, identity.userId, identity.deviceId, attemptToken) }.getOrNull() ?: return null
        return JSONObject().put("id", identity.deviceId).put("signature", signature)
    }

    /* Whether this device is a tablet, by its smallest screen width, as the device list words it. */
    fun isTablet(context: Context): Boolean = context.resources.configuration.smallestScreenWidthDp >= 600

    /* The name a new device record gets: maker and model ("Pixel 9", "Samsung SM-S931B"), see DeviceName. The person can rename it. */
    fun deviceName(context: Context): String = DeviceName.of(android.os.Build.MANUFACTURER, android.os.Build.MODEL, isTablet(context))

    /*
     * Registers the session's device with a key when it has not described itself yet, and keeps the
     * key. `made` is the key this phone made before it had a session, to ask another device with
     * (docs/two-step-design.md 12): that one is registered, so the key that was approved is the key
     * the phone has. Without one, a new key.
     */
    /* `session`: the one the answer naming `device` came under; the request goes under it, and nothing is kept once another replaced it. */
    fun registerDevice(context: Context, device: SessionDevice, userId: String, email: String, made: com.hushos.core.DeviceSigningKey? = null, session: Shared.Session? = null) =
        registerDevice(
            device, userId, email, made,
            register = { signingPublicKey ->
                call(context, "/api/auth/devices", JSONObject().put("kind", "android").put("name", deviceName(context)).put("signingPublicKey", signingPublicKey), `as` = session)
                    .getJSONObject("device").getString("id")
            },
            store = { SessionGuard.storing { if (session == null || stillSignedIn(Shared.session(context), session)) Shared.writeDeviceIdentity(context, it) } },
        )

    /* `register` sends the public key and answers the device's id; `store` keeps the identity. Nothing is kept unless the server took the key. */
    internal fun registerDevice(
        device: SessionDevice, userId: String, email: String, made: com.hushos.core.DeviceSigningKey?,
        register: (signingPublicKey: String) -> String, store: (Shared.DeviceIdentity) -> Unit,
    ) {
        if (device.registered) return
        val key = made ?: deviceSigningCreate()
        val id = register(com.hushos.core.base64urlEncode(key.publicKey))
        store(Shared.DeviceIdentity(userId, deviceEmailHash(email), id, key.seed))
    }

    internal const val DEVICES_UNREAD = "Your devices didn’t load."

    /*
     * The devices of `session`'s account, this one first, once it has said what it is: waited for and asked under that one
     * session, whichever is stored by then, and shown by its caller only while it is still in use. An answer without the
     * list is thrown: read as none, it would hide that turning two-step on removes the others.
     */
    fun devices(session: Shared.Session): List<AccountDevice> {
        DeviceRegistrations.settled(session)
        val list = callAt(session, "/api/auth/devices").optJSONArray("devices") ?: throw AuthFailure(DEVICES_UNREAD)
        return (0 until list.length()).map { AccountDevice.from(list.getJSONObject(it)) }
    }

    /* PUT, not PATCH: HttpURLConnection refuses PATCH. */
    fun renameDevice(context: Context, id: String, name: String): AccountDevice =
        AccountDevice.from(call(context, "/api/auth/devices/$id", JSONObject().put("name", name), "PUT").getJSONObject("device"))

    /*
     * One password re-check at a time on this phone. Each one is an OPAQUE exchange bound to the session,
     * then the change it authorises (a new password, a rotation, deleting the account, removing devices,
     * a change to the step). Turning the step on leaves one running behind the backup codes (the removal
     * of the other devices) while the person is free to start another: taken in turn, the second starts
     * only once the first has finished, under the session the first left. Fair, so they go in the order asked.
     */
    private val turnLock = java.util.concurrent.locks.ReentrantLock()
    private val turnMoved = turnLock.newCondition()
    /* Who asked, in order: the first holds the turn. */
    private val turns = ArrayDeque<Any>()
    /* How long a change waits for its turn before it gives up, with nothing sent. A test shortens it. */
    internal var turnWaitMillis = 60_000L
    private val holdsTurn = ThreadLocal<Boolean>()
    private val turnCancelled = ThreadLocal<(() -> Boolean)?>()

    /*
     * Runs `block` with `cancelled` asked while a password turn inside it waits. These calls block a
     * thread, so cancelling the coroutine that made one does not stop it: a caller whose screen or view
     * model has gone would otherwise make its change once the turn came round, with nobody to see what
     * it did. Asked here, it gives its place up and throws `CancellationException` instead.
     */
    fun <T> cancellable(cancelled: () -> Boolean, block: () -> T): T {
        val before = turnCancelled.get()
        turnCancelled.set(cancelled)
        try { return block() } finally { turnCancelled.set(before) }
    }

    internal fun <T> passwordTurn(block: () -> T): T {
        // Already this thread's turn (one change inside another): no second place in the line, which it would wait behind for ever.
        if (holdsTurn.get() == true) return block()
        val ticket = Any()
        val cancelled = turnCancelled.get()
        fun leave() { turnLock.lock(); try { turns.remove(ticket); turnMoved.signalAll() } finally { turnLock.unlock() } }
        turnLock.lock()
        try {
            turns.addLast(ticket)
            try {
                val giveUp = System.nanoTime() + turnWaitMillis * 1_000_000
                // Asked again at the head: cancelled while waiting, the change is not made late.
                while (turns.first() !== ticket || cancelled?.invoke() == true) {
                    if (cancelled?.invoke() == true) throw java.util.concurrent.CancellationException("Left before its turn came.")
                    // The one ahead is taking a minute (a server that answers slowly, more than once): said, not sat through.
                    if (System.nanoTime() > giveUp) throw AuthFailure(StepWords.TOO_LONG)
                    turnMoved.await(50, java.util.concurrent.TimeUnit.MILLISECONDS)
                }
            } catch (error: Throwable) {
                // Whatever ended the wait (cancelled, the thread interrupted, the probe itself failing): its place goes
                // with it. A ticket left at the head would hold the turn for ever, and every later change with it.
                turns.remove(ticket)
                turnMoved.signalAll()
                throw error
            }
        } finally {
            turnLock.unlock()
        }
        holdsTurn.set(true)
        try { return block() } finally { holdsTurn.set(false); leave() }
    }

    /*
     * Removing devices proves the password again (OPAQUE in the core, bound to this session), so a
     * session alone cannot sign the other devices out and have them clear what they kept.
     */
    private fun passwordProof(session: Shared.Session, password: String): JSONObject =
        TypedPassword.open(password, session, { AuthFailure("That password isn’t right. Check it and try again.") }) { _, request ->
            callAt(session, "/api/auth/devices/reauth", JSONObject().put("startLoginRequest", request))
        }.proof()

    /*
     * Returns when `password` is that of `session`'s account; a wrong one throws. Finished with the server, which counts an exchange
     * that never is as a wrong password and warns the account's owner. A server from before that route (404) is left as it was
     * then: the exchange has already proved the password on this phone. `proof`: as removeOtherDevicesAt.
     */
    internal fun checkPassword(session: Shared.Session, password: String, proof: (Shared.Session, String) -> JSONObject = ::passwordProof) {
        passwordTurn {
            val reply = requestAt(session, "/api/auth/recovery-key", proof(session, password), "POST")
            if (reply.status !in 200..299 && reply.status != 404) refused(reply, whole = false, lost = StepWords.LOST_CHANGE)
        }
    }

    /* Signs another device out at once; the server refuses this phone (sign out instead). */
    fun removeDevice(context: Context, id: String, password: String) {
        val session = sessionOf(context)
        passwordTurn { callAt(session, "/api/auth/devices/$id", passwordProof(session, password), "DELETE") }
    }

    /* `keep`: one other device left signed in, the one that approves for this one (Approve on another device): it is the method. */
    fun removeOtherDevices(context: Context, password: String, keep: String? = null): Int = removeOtherDevicesAt(sessionOf(context), password, keep)

    /*
     * Under the session named, in its turn: the whole exchange, so nothing of it goes out while another password change is under way.
     * `proof` is the password's (a test has no server to make one with).
     */
    internal fun removeOtherDevicesAt(session: Shared.Session, password: String, keep: String? = null, proof: (Shared.Session, String) -> JSONObject = ::passwordProof): Int =
        passwordTurn { callAt(session, "/api/auth/devices/others", proof(session, password).apply { keep?.let { put("keep", it.lowercase()) } }, "DELETE").optInt("removed") }

    /*
     * Whether a late "removed" answer about `ended` may still clear the phone: only while nobody has
     * signed in since (no session stored) and what the phone holds is still that account's. The check
     * runs in the background after sign-in is on screen; whoever signed in meanwhile keeps their data.
     */
    fun mayForgetRemoved(ended: Shared.Session, current: Shared.Session?, owner: String?): Boolean =
        current == null && owner != null && owner.equals(ended.userId, ignoreCase = true)

    /*
     * What the server says about `session` (the stored one by default); throws when HushOS is unreachable, and
     * SessionUnavailable on any answer but 200. The server answers every session, dead or removed included, with
     * 200, so anything else came from something in the way (an error on its side, a deploy, a proxy): callers keep
     * the stored session as if offline, as the web does.
     */
    fun sessionCheck(context: Context, session: Shared.Session? = Shared.session(context)): SessionCheck =
        session?.let { sessionCheckAt(it) } ?: SessionCheck.Ended

    internal fun sessionCheckAt(session: Shared.Session): SessionCheck {
        val asked = com.hushos.app.data.drive.ItemsSaid.now()
        val connection = URL(session.origin + "/api/auth/session").openConnection() as HttpURLConnection
        val cookieName = if (session.origin.startsWith("https:")) "__Host-hushos-session" else "hushos-session"
        connection.setRequestProperty("Cookie", "$cookieName=${session.token}")
        connection.setRequestProperty("Origin", session.origin)
        connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
        connection.connectTimeout = 20_000
        connection.readTimeout = 20_000
        val status = connection.responseCode
        // What else came than a 200 has nothing to read but a refusal of this version: a page in the way may never end.
        val text = com.hushos.app.data.drive.StandingNoes.of(session).answer(status, com.hushos.app.data.drive.Asked("/api/auth/session")) {
            when (status) {
                200 -> connection.inputStream.bufferedReader().use { it.readText() }
                426 -> try { connection.errorStream?.use { it.text(status, com.hushos.app.data.drive.DriveApi.CUT_BODY_MAX) { null } }.orEmpty() } catch (_: ApiError) { "" }
                else -> ""
            }
        }
        if (status != 200) throw SessionUnavailable(status)
        // This route answers a session that is over as well, in words of its own.
        return SessionCheck.from(JSONObject(text)).also { said ->
            com.hushos.app.data.drive.StandingNoes.of(session).let { if (said is SessionCheck.SignedIn) it.accepted(asked) else it.ended() }
        }
    }

    /* Who the stored session belongs to, null when it is gone; throws when HushOS is unreachable. */
    fun currentUser(context: Context): SessionUser? = (sessionCheck(context) as? SessionCheck.SignedIn)?.user

    private fun cookie(session: Shared.Session) =
        (if (session.origin.startsWith("https:")) "__Host-hushos-session" else "hushos-session") + "=" + session.token

    private fun sessionOf(context: Context): Shared.Session = Shared.session(context) ?: throw AuthFailure("Sign in first.")

    /* `as` names the session to send: a vault's own, so what it writes never goes out under another account's. */
    private fun call(context: Context, path: String, body: JSONObject? = null, method: String? = null, `as`: Shared.Session? = null, whole: Boolean = false, lost: String = StepWords.LOST_CHANGE): JSONObject =
        callAt(`as` ?: Shared.session(context) ?: throw AuthFailure("Sign in first."), path, body, method, whole, lost)

    /* A reply under a session, as it arrived. */
    internal class SessionReply(val status: Int, val text: String, val body: JSONObject)

    /*
     * An approval's request (ApprovalWire): the body as the core wrote it, under `session` when there is one (a
     * sign-in's has none), with the step token as `x-step-token` where a read carries it. Whatever came back, any
     * status; throws only when nothing did.
     */
    internal fun plain(origin: String, session: Shared.Session?, method: String, path: String, body: String?, stepToken: String?): ApprovalWire.Reply {
        val connection = URL(origin + path).openConnection() as HttpURLConnection
        connection.requestMethod = method
        if (session != null) connection.setRequestProperty("Cookie", cookie(session))
        connection.setRequestProperty("Origin", origin)
        connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
        if (stepToken != null) connection.setRequestProperty("x-step-token", stepToken)
        connection.connectTimeout = 30_000
        connection.readTimeout = 30_000
        try {
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toByteArray()) }
            }
            val status = connection.responseCode
            return ApprovalWire.Reply(status, bodyOf(session, connection, status, path))
        } catch (error: java.io.IOException) {
            throw AuthUnreachable()
        }
    }

    /* What came with `status`, under `session` where there is one: its refusals are heard there (StandingNoes). */
    private fun bodyOf(session: Shared.Session?, connection: HttpURLConnection, status: Int, path: String): String {
        fun text() = (if (status in 200..299) connection.inputStream else connection.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        if (session == null) return com.hushos.app.data.drive.bodyOf(status, ::text)
        return com.hushos.app.data.drive.StandingNoes.of(session).answer(status, com.hushos.app.data.drive.Asked(path, connection.requestMethod), ::text)
    }

    /* Sends under `session` and returns whatever came back, any status; throws only when nothing did. */
    internal fun requestAt(session: Shared.Session, path: String, body: JSONObject? = null, method: String? = null): SessionReply {
        val connection = URL(session.origin + path).openConnection() as HttpURLConnection
        connection.requestMethod = method ?: if (body == null) "GET" else "POST"
        connection.setRequestProperty("Cookie", cookie(session))
        connection.setRequestProperty("Origin", session.origin)
        connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
        connection.connectTimeout = 30_000
        connection.readTimeout = 60_000
        val status: Int
        val text: String
        try {
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            status = connection.responseCode
            text = bodyOf(session, connection, status, path)
        } catch (error: java.io.IOException) {
            throw AuthUnreachable()
        }
        return SessionReply(status, text, runCatching { JSONObject(text) }.getOrDefault(JSONObject()))
    }

    /*
     * `whole` is for a change that may carry a second step: its 200 must be the server's own JSON
     * object, or the reply is lost (`LostReply`) and nothing says whether the change went through; so
     * is a 5xx that does not name `step-unavailable`. A refusal that names one of the step's codes is
     * thrown as `StepRefused` from any route, in the server's words; a bare 429 stays the route's own.
     */
    internal fun callAt(session: Shared.Session, path: String, body: JSONObject? = null, method: String? = null, whole: Boolean = false, lost: String = StepWords.LOST_CHANGE): JSONObject {
        val reply = requestAt(session, path, body, method)
        if (reply.status !in 200..299) refused(reply, whole, lost)
        if (whole && com.hushos.core.stepChangeReplyRead(reply.status.toUShort(), reply.text) !is com.hushos.core.StepReply.Done) throw LostReply(lost)
        return reply.body
    }

    /* What a reply that is not a 2xx is thrown as, by the rule above (`callAt`): for a route whose 2xx its caller reads itself. */
    internal fun refused(reply: SessionReply, whole: Boolean, lost: String): Nothing {
        val read = com.hushos.core.stepChangeReplyRead(reply.status.toUShort(), reply.text)
        if (read is com.hushos.core.StepReply.Refused && stepNamed(read.refusal)) throw StepRefused(read.refusal, read.message, reply.status)
        // A server error without the step's code (a 503 from something in the way): the change may have gone through.
        if (whole && read is com.hushos.core.StepReply.Lost && reply.status >= 500) throw LostReply(lost)
        if (reply.status == 401) throw NotAuthenticated()
        throw AuthFailure(Problems.signIn(reply.status, reply.body.optString("message")), reply.status, silent = reply.body.opt("message") !is String,
            code = reply.body.opt("code") as? String, data = reply.body.optJSONObject("data"))
    }

    /* Thrown as the step's own refusal: when the server named one of its codes. The address's own 429 and anything else stay the route's error. */
    /*
     * A security change or a deletion the server says it made: `{ "success": true }`, as the web's
     * `readDone` reads it. Any other 200 says nothing either way, and is a lost reply.
     */
    internal fun done(reply: JSONObject, lost: String) {
        if (reply.opt("success") != true) throw LostReply(lost)
    }

    private fun stepNamed(refusal: com.hushos.core.StepRefusal): Boolean = when (refusal) {
        com.hushos.core.StepRefusal.BUSY, com.hushos.core.StepRefusal.OTHER -> false
        else -> true
    }

    /*
     * What a drive's own work asks of the account on its way: its keys, to sign and to open with. No answer, or a server that can't
     * for now, is said as the drive's calls say it, so whatever waits for those (a transfer's job, a kept folder, a key change)
     * waits for this too, by the same rule (`Resumable.retryable`). A refusal, a session that is over and a version no longer served
     * stay what they are.
     */
    private fun <T> onTheWay(ask: () -> T): T = try {
        ask()
    } catch (error: AuthUnreachable) {
        throw Unreachable(error.page)
    } catch (error: AuthFailure) {
        throw if (error.status == 408 || error.status == 429 || error.status >= 500) ApiError(error.status, error.message.orEmpty()).also { it.silent = busy(error.status) } else error
    }

    /* The identity envelope the server keeps for this account. A 200 without it (a Wi-Fi sign-in page's) isn't the server's answer. */
    fun identity(context: Context, `as`: Shared.Session? = null): com.hushos.core.IdentityEnvelope = onTheWay {
        identityEnvelope(call(context, "/api/auth/identity", `as` = `as`).optJSONObject("identity") ?: throw AuthUnreachable(page = true))
    }

    /* The account's earlier identities, oldest first, still sealed under the root: shares sealed to earlier keys open only with them. */
    fun identityHistory(context: Context, `as`: Shared.Session? = null): List<com.hushos.core.IdentityEnvelope> = onTheWay {
        val list = call(context, "/api/auth/identity/history", `as` = `as`).optJSONArray("identities") ?: throw AuthUnreachable(page = true)
        (0 until list.length()).map { identityEnvelope(list.getJSONObject(it)) }
    }

    /*
     * Stores the next identity, vouched for by the current one, and with the new one's consent from version 2 keys on; the
     * server keeps the current one in the history. `accountKeyVersion`: of the account key it is sealed under.
     */
    fun succeedIdentity(context: Context, succession: com.hushos.core.OwnSuccession, accountKeyVersion: ULong, `as`: Shared.Session? = null) {
        call(context, "/api/auth/identity/succession", JSONObject().put("identity", json(succession.identity)).put("signature", succession.signature)
            .put("accountKeyVersion", accountKeyVersion.toLong()).apply { succession.consent?.let { put("consent", it) } }, `as` = `as`)
    }

    /*
     * Moves a version 2 identity to version 3 (docs/identity-v3-design.md 2), with the link that names the new keys. What the
     * server answers isn't used: whoever sent it reads the identity again. `accountKeyVersion` as above.
     */
    fun upgradeIdentityToV3(context: Context, upgrade: com.hushos.core.IdentityUpgrade, accountKeyVersion: ULong, `as`: Shared.Session) {
        call(context, "/api/auth/identity/upgrade/v3", JSONObject().put("identity", json(upgrade.identity)).put("signature", upgrade.link.signature)
            .put("accountKeyVersion", accountKeyVersion.toLong()), `as` = `as`)
    }

    /* Whether the server takes version 3 keys now (docs/identity-v3-design.md 8). Asked without the session, so it says nothing of who asks; no answer in five seconds is no. */
    fun takesLargerKeys(origin: String): Boolean = runCatching {
        java.util.concurrent.CompletableFuture.supplyAsync {
            plain(origin, null, "GET", "/api/drive/capabilities", null, null).let { it.status == 200 && JSONObject(it.text).opt("identityV3") == true }
        }.get(largerKeysWait, java.util.concurrent.TimeUnit.MILLISECONDS)
    }.getOrDefault(false)
    /* Tests wait less. */
    internal var largerKeysWait = 5_000L

    /*
     * The upgrade of a version 1 identity to version 2 (the same X25519, Ed25519 and ML-KEM keys and key version, plus
     * ML-DSA and the keys statement); returns the identity the server stored. A 409 (`status`) means another device
     * upgraded first: read the identity again and open that one.
     */
    fun upgradeIdentity(context: Context, identity: com.hushos.core.IdentityEnvelope, `as`: Shared.Session? = null): com.hushos.core.IdentityEnvelope = onTheWay {
        identityEnvelope(call(context, "/api/auth/identity/upgrade", JSONObject().put("identity", json(identity)), `as` = `as`).getJSONObject("identity"))
    }

    /*
     * A contact's whole chain of links, in order, for the device to check link by link. Asked from the first version
     * whatever the pin holds, so the request does not say which version this device pinned. A 200 without the list (a Wi-Fi
     * sign-in page's) isn't the server's answer, and never means there are none.
     */
    fun succession(context: Context, userId: String, `as`: Shared.Session? = null): List<com.hushos.core.IdentityLink> = onTheWay {
        val links = call(context, "/api/auth/contacts/${java.net.URLEncoder.encode(userId, "UTF-8")}/succession?from=$CHAIN_FROM", `as` = `as`).optJSONArray("links") ?: throw AuthUnreachable(page = true)
        com.hushos.core.identityLinksRead(links.toString())
    }

    /* An identity envelope as served: version 1 (a KEM binding at most), or 2 and 3 (ML-DSA and the keys statement). */
    internal fun identityEnvelope(json: JSONObject): com.hushos.core.IdentityEnvelope {
        fun JSONObject.text(key: String): String? = if (!has(key) || isNull(key)) null else optString(key).ifEmpty { null }
        val kem = json.optJSONObject("kem")?.let { com.hushos.core.IdentityKem(it.getString("publicKey"), it.getString("seedNonce"), it.getString("encryptedSeed"), it.text("signature")) }
        val mlDsa = json.optJSONObject("mlDsa")?.let { com.hushos.core.IdentityMlDsa(it.getString("publicKey"), it.getString("seedNonce"), it.getString("encryptedSeed")) }
        return com.hushos.core.IdentityEnvelope(
            json.getInt("version").toUInt(), json.getLong("keyVersion").toULong(), json.getString("wrappingSalt"),
            json.getString("encryptionPublicKey"), json.getString("encryptionPrivateKeyNonce"), json.getString("encryptedEncryptionPrivateKey"),
            json.getString("signingPublicKey"), json.getString("signingSeedNonce"), json.getString("encryptedSigningSeed"), kem,
            mlDsa, json.text("keysSignature"),
        )
    }

    /*
     * The wire form the server's schema takes: version 2 and 3 with its ML-DSA half and keys signature and a KEM half without
     * a binding; version 1 (only ever rewrapped, in the history) with its KEM binding when it has one.
     */
    internal fun json(identity: com.hushos.core.IdentityEnvelope): JSONObject {
        val out = JSONObject()
            .put("version", identity.version.toInt()).put("keyVersion", identity.keyVersion.toLong()).put("wrappingSalt", identity.wrappingSalt)
            .put("encryptionPublicKey", identity.encryptionPublicKey).put("encryptionPrivateKeyNonce", identity.encryptionPrivateKeyNonce)
            .put("encryptedEncryptionPrivateKey", identity.encryptedEncryptionPrivateKey).put("signingPublicKey", identity.signingPublicKey)
            .put("signingSeedNonce", identity.signingSeedNonce).put("encryptedSigningSeed", identity.encryptedSigningSeed)
        val kem = identity.kem?.let { kem ->
            JSONObject().put("publicKey", kem.publicKey).put("seedNonce", kem.seedNonce).put("encryptedSeed", kem.encryptedSeed)
                .also { if (identity.version == 1u && kem.signature != null) it.put("signature", kem.signature) }
        }
        out.put("kem", kem ?: JSONObject.NULL)
        if (identity.version >= 2u) {
            identity.mlDsa?.let { out.put("mlDsa", JSONObject().put("publicKey", it.publicKey).put("seedNonce", it.seedNonce).put("encryptedSeed", it.encryptedSeed)) }
            identity.keysSignature?.let { out.put("keysSignature", it) }
        }
        return out
    }

    internal fun recoveryEnvelope(json: JSONObject) = com.hushos.core.RecoveryEnvelope(
        json.getInt("version").toUInt(), json.getLong("keyVersion").toULong(), json.getLong("recoveryVersion").toULong(),
        json.getString("wrappingSalt"), json.getString("wrappingNonce"), json.getString("encryptedKey"),
        json.getString("backupNonce"), json.getString("encryptedRecoveryKey"), json.getString("publicKey"),
    )

    internal fun json(recovery: com.hushos.core.RecoveryEnvelope): JSONObject = JSONObject()
        .put("version", recovery.version.toInt()).put("keyVersion", recovery.keyVersion.toLong()).put("recoveryVersion", recovery.recoveryVersion.toLong())
        .put("wrappingSalt", recovery.wrappingSalt).put("wrappingNonce", recovery.wrappingNonce).put("encryptedKey", recovery.encryptedKey)
        .put("backupNonce", recovery.backupNonce).put("encryptedRecoveryKey", recovery.encryptedRecoveryKey).put("publicKey", recovery.publicKey)

    private fun json(grant: com.hushos.core.WorkspaceGrant): JSONObject = JSONObject()
        .put("version", grant.version.toInt()).put("workspaceId", grant.workspaceId).put("keyVersion", grant.keyVersion.toLong())
        .put("workspaceKeyVersion", grant.workspaceKeyVersion.toLong()).put("wrappingSalt", grant.wrappingSalt)
        .put("wrappingNonce", grant.wrappingNonce).put("encryptedKey", grant.encryptedKey)

    /* A person by email, with their identity's public keys. The address goes in the body, never the URL a log keeps. */
    fun lookupContact(context: Context, email: String, `as`: Shared.Session? = null): Contact {
        val json = call(context, "/api/auth/contacts/lookup", JSONObject().put("email", email), `as` = `as`).optJSONObject("contact")
            ?: throw AuthFailure("No HushOS account uses that email.")
        return Contact(json.getString("userId"), json.optString("name"), json.optString("email", email), ServedIdentity.from(json))
    }

    /* The settings as stored, and the settings key wrapped under the root (null until a device stored one). */
    /*
     * `sequence`: the stored settings sequence, served even when `envelope` is null (0 for no row; above 0 for a
     * version 1 row, which is served as none). The next save names it as expectedVersion and seals at one above.
     */
    data class StoredSettings(val envelope: com.hushos.core.SettingsEnvelope?, val key: com.hushos.core.SettingsKeyEnvelope?, val sequence: ULong = envelope?.settingsVersion ?: 0uL)

    fun settings(context: Context, `as`: Shared.Session? = null): StoredSettings = call(context, "/api/auth/settings", `as` = `as`).let { body ->
        // An account without any says so. Nothing at all is a page of something in between (a Wi-Fi sign-in), never older settings.
        if (body.length() == 0) throw AuthUnreachable(page = true)
        val envelope = body.optJSONObject("settings")?.let(::settingsEnvelope)
        StoredSettings(envelope,
            body.optJSONObject("settingsKey")?.let { com.hushos.core.SettingsKeyEnvelope(it.getString("nonce"), it.getString("ciphertext")) },
            body.optLong("settingsVersion", -1L).takeIf { it >= 0 }?.toULong() ?: envelope?.settingsVersion ?: 0uL)
    }

    /* Stores the wrapped settings key once; a 409 means another device stored one first (read it and use that). */
    fun putSettingsKey(context: Context, envelope: com.hushos.core.SettingsKeyEnvelope, `as`: Shared.Session? = null) {
        call(context, "/api/auth/settings-key", json(envelope), "PUT", `as`)
    }

    /* Saves the envelope over `expectedVersion`, as its own envelope version; returns the version the server now holds. */
    fun putSettings(context: Context, expectedVersion: ULong, envelope: com.hushos.core.SettingsEnvelope, `as`: Shared.Session? = null): ULong =
        call(context, "/api/auth/settings", JSONObject().put("expectedVersion", expectedVersion.toLong()).put("version", envelope.version.toInt())
            .put("nonce", envelope.nonce).put("ciphertext", envelope.ciphertext), "PUT", `as`)
            .optLong("settingsVersion", envelope.settingsVersion.toLong()).toULong()

    private fun json(key: com.hushos.core.SettingsKeyEnvelope): JSONObject = JSONObject().put("nonce", key.nonce).put("ciphertext", key.ciphertext)

    /*
     * The new recovery phrase, with the recovery key as the server now holds it: what the kit file
     * carries. `user`: who the sign-in after the rotation signed in, or null when no session came of it
     * (the words are then shown from memory, and the sign-in follows them). `certain` is false when the
     * rotation's reply was lost and no later reply showed a version either way: the words are shown,
     * and kept beside the old ones. `password`: as it opened the account, which a long one typed may not
     * be; the sign-in that follows the words uses it.
     */
    class RotatedKeys(val phrase: String, val recovery: JSONObject, val recoveryVersion: Long, val certain: Boolean, val user: SessionUser?, val password: String)

    /*
     * Rotates the master key, as the web's "Rotate keys" does: a fresh account
     * key replaces the old one under the same password, the identity (and every
     * earlier one), the settings key and every workspace grant are sealed again
     * under it, and a new recovery phrase is
     * minted. The server ends every session, so this signs in again, with `email`.
     *
     * Once the last request has gone out the new phrase is returned whatever happens next: the old one
     * may be dead already, and for someone whose only second step is the phrase, losing the new one is
     * losing the account. Only a refusal the server answered withholds it (`StepWords.NOT_ROTATED`).
     * Whether the rotation was made is read as a reset's is (`proveReset`): the sign-in after it carries
     * this rotation's salts only if it was. That sign-in's step is answered with the new phrase, which
     * nobody has seen yet, so no one is sent to a step they would need those words for. When nothing shows
     * the rotation was made, the words are shown all the same, with "keep both until you have signed in".
     */
    // `session`: the one it was asked under, read by the caller before anything waits: one read later could be another
    // account's, signed in meanwhile, and rotating that one would be rotating the wrong account.
    fun rotateKeysKit(context: Context, session: Shared.Session, email: String, password: String, twoStep: StepAnswer? = null): RotatedKeys =
        passwordTurn { AppLock.changingPair(context) { rotateKeysFor(context, session, email, password, twoStep) } }

    private fun rotateKeysFor(context: Context, session: Shared.Session, email: String, password: String, twoStep: StepAnswer?): RotatedKeys {
        val by = SignInBy.change(session)
        by.require(context)
        // Asked again before the request that makes it: another account can sign in from a file picker while the challenge is out.
        val made = rotateKeysAt(session, password, twoStep) { by.require(context) }
        // From here nothing may throw but an answered refusal: the phrase is the account's, or may be.
        // (An answered refusal changed nothing: the session is still this one, and nothing is tried with the password.)
        val proved = if (made.sent is Reset.Sent.Refused) Reset.Proved.Unknown
            else runCatching { Reset.prove { proveReset(context, session.origin, email, made, by, keepsSession = true) } }.getOrDefault(Reset.Proved.Unknown)
        // Never over what the phone remembers of an account signed in since.
        return rotated(made, Reset.settle(made.sent, proved)) { rememberDevice(context, session, it) }
    }

    /* Said when the last account's session couldn't be cleared from this phone, so nobody else can sign in yet: iOS's words (SessionBusy). */
    internal const val STILL_LEAVING = "HushOS is still finishing. Try again in a moment."

    private const val NOT_KEPT = "This phone couldn’t save your sign-in. Free up some space, then try again."

    /* Whether the session stored now is still the one a change was asked under. */
    internal fun stillSignedIn(now: Shared.Session?, asked: Shared.Session) = now != null && now.userId == asked.userId && now.token == asked.token && now.origin == asked.origin

    /*
     * What a rotation hands back once it is settled. What this phone remembers follows the server: written
     * only once the rotation is known to have been made (signed in, the sign-in has written it already, from
     * the envelope it was handed). Best effort: a store that refuses the write costs an unlock later, never
     * the new phrase, which is returned whatever `remember` does.
     */
    internal fun rotated(made: ResetMade, settled: Reset.Settled, remember: (com.hushos.core.DeviceMemory) -> Unit): RotatedKeys = when (settled) {
        is Reset.Settled.Refused -> throw AuthFailure(Reset.refusal(settled.said, StepWords.NOT_ROTATED))
        is Reset.Settled.Show -> {
            if (settled.certain && settled.user == null) made.memory?.let { memory -> runCatching { remember(memory) } }
            RotatedKeys(made.phrase, made.recovery, made.recovery.optLong("recoveryVersion"), settled.certain, settled.user, made.password)
        }
    }

    /* The rotation itself, up to and including `security/finish`, under the session named and in its turn. A refusal is thrown: nothing changed. */
    internal fun rotateKeysAt(session: Shared.Session, password: String, twoStep: StepAnswer?, goes: () -> Unit = {}): ResetMade = passwordTurn { rotateKeysNow(session, password, twoStep, goes) }

    private fun rotateKeysNow(session: Shared.Session, typed: String, twoStep: StepAnswer?, goes: () -> Unit): ResetMade {
        // The password goes on under the new key as it opened the old one, so each try registers the one it proves.
        lateinit var registration: com.hushos.core.RegistrationStart
        val opened = TypedPassword.open(typed, session, { AuthFailure("The password is not right.") }) { password, request ->
            registration = opaqueStartRegistration(password)
            callAt(session, "/api/auth/security/start", JSONObject().put("action", "master-key")
                .put("startLoginRequest", request).put("registrationRequest", registration.request))
        }
        val (password, challenge, finish) = Triple(opened.password, opened.challenge, opened.finish)
        val userId = challenge.getString("userId")
        val old = envelope(challenge.getJSONObject("envelope"))
        val oldRoot = accountUnlock(userId, finish.exportKey, old)
        val newRoot = com.hushos.core.randomBytes(32u)
        val keyVersion = old.keyVersion + 1uL
        val registered = opaqueFinishRegistration(password, registration.state, challenge.getString("registrationResponse"))
        val sealed = accountSeal(userId, registered.exportKey, newRoot, keyVersion, old.credentialVersion + 1uL)
        val oldRecovery = recoveryEnvelope(challenge.getJSONObject("recovery"))
        val recovery = com.hushos.core.recoveryCreate(userId, newRoot, oldRecovery.recoveryVersion + 1uL, keyVersion)
        // The identity keeps its own version (it counts generations, not roots); every earlier one comes along, in order,
        // or shares sealed to it would die with the old root. The settings key too, when there is one.
        val identity = com.hushos.core.ownIdentityRewrap(userId, oldRoot, newRoot, identityEnvelope(challenge.getJSONObject("identity")))
        val history = JSONArray()
        challenge.optJSONArray("identityHistory")?.let { earlier ->
            for (index in 0 until earlier.length()) history.put(json(com.hushos.core.ownIdentityRewrap(userId, oldRoot, newRoot, identityEnvelope(earlier.getJSONObject(index)))))
        }
        val settingsKey = challenge.optJSONObject("settingsKey")?.let {
            com.hushos.core.settingsKeyRewrap(userId, oldRoot, newRoot, com.hushos.core.SettingsKeyEnvelope(it.getString("nonce"), it.getString("ciphertext")))
        }
        val workspaces = rewrapGrants(challenge.getJSONArray("workspaces"), userId, oldRoot, newRoot, keyVersion)
        // Everything the caller needs is made before the request goes: nothing after it may throw but a refusal.
        val kit = json(recovery.envelope)
        val memory = runCatching { deviceRemember(userId, newRoot, sealed.keyVersion, sealed.credentialVersion, UUID.randomUUID().toString()) }.getOrNull()
        val body = JSONObject().put("action", "master-key").put("attemptToken", challenge.getString("attemptToken"))
            .put("finishLoginRequest", finish.request).put("registrationRecord", registered.record)
            .put("envelope", JSONObject().put("envelopeVersion", sealed.envelopeVersion.toInt()).put("keyVersion", sealed.keyVersion.toLong())
                .put("credentialVersion", sealed.credentialVersion.toLong()).put("wrappingSalt", sealed.wrappingSalt)
                .put("wrappingNonce", sealed.wrappingNonce).put("encryptedKey", sealed.encryptedKey))
            .put("recovery", kit).put("identity", json(identity)).put("workspaces", workspaces)
            .put("identityHistory", history).apply { settingsKey?.let { put("settingsKey", json(it)) } }
            .apply { twoStep?.let { put("twoStep", it.json()) } }
        goes()
        // From here the new phrase may be the account's only one: a reply that never arrives must not cost it. Only an
        // answered refusal says nothing changed; anything else is kept for the caller to settle.
        val reply = try { requestAt(session, "/api/auth/security/finish", body) } catch (error: Exception) { null }
        return ResetMade(userId, recovery.phrase, kit, finishSent(reply), sealed.wrappingSalt, recovery.envelope.wrappingSalt, password, memory)
    }

    /*
     * What `security/finish` answered to a rotation. The step's own refusals and an ended session are thrown as
     * they always were (the server answered, and nothing changed): the form's step fields and the sign-in screen
     * word those. Any other 4xx in the server's words is an answered refusal too. Everything else, no reply at
     * all included, is unknown: the rotation may have been made.
     */
    internal fun finishSent(reply: SessionReply?): Reset.Sent {
        if (reply == null) return Reset.Sent.Unknown
        if (reply.status !in 200..299) {
            val read = com.hushos.core.stepChangeReplyRead(reply.status.toUShort(), reply.text)
            if (read is com.hushos.core.StepReply.Refused && stepNamed(read.refusal)) throw StepRefused(read.refusal, read.message, reply.status)
            // An ended session only when it is the server's own 401: one from something in the way (a page, an empty
            // body) says nothing, and the rotation may have been made, so its words are kept (unknown, below).
            if (reply.status == 401 && read !is com.hushos.core.StepReply.Lost) throw NotAuthenticated()
        }
        return Reset.sent(reply.status, reply.body) { it.opt("success") == true }
    }

    /*
     * Every grant a rotation's challenge serves, under the new root. A family folder's self-grant opens only as its
     * family's, so it is rewrapped as one: the server names the family (`groupId`), and a wrong or missing one makes
     * the core refuse, never guess.
     */
    internal fun rewrapGrants(grants: JSONArray, userId: String, oldRoot: ByteArray, newRoot: ByteArray, keyVersion: ULong): JSONArray {
        val out = JSONArray()
        for (index in 0 until grants.length()) {
            val g = grants.getJSONObject(index)
            val grant = com.hushos.core.WorkspaceGrant(g.getInt("version").toUInt(), g.getString("workspaceId"), g.getLong("keyVersion").toULong(),
                g.getLong("workspaceKeyVersion").toULong(), g.getString("wrappingSalt"), g.getString("wrappingNonce"), g.getString("encryptedKey"))
            val groupId = if (g.isNull("groupId")) null else g.getString("groupId")
            out.put(json(
                if (groupId != null) com.hushos.core.areaSelfGrantRewrap(userId, groupId, oldRoot, newRoot, grant, keyVersion)
                else com.hushos.core.workspaceGrantRewrap(userId, oldRoot, newRoot, grant, keyVersion),
            ))
        }
        return out
    }

    fun updateName(context: Context, name: String): SessionUser =
        call(context, "/api/auth/profile", JSONObject().put("name", name)).optJSONObject("user")?.let(SessionUser::from)
            ?: throw AuthFailure("HushOS returned no account.")

    /* The recovery key as the server keeps it (for the kit file) and whether its phrase was confirmed as saved. */
    fun recoveryBackup(context: Context): Pair<JSONObject, Boolean> = recoveryBackup(sessionOf(context))
    internal fun recoveryBackup(session: Shared.Session): Pair<JSONObject, Boolean> = callAt(session, "/api/auth/recovery-key").let {
        (it.optJSONObject("recovery") ?: throw NoRecoveryKey()) to it.optBoolean("confirmed")
    }

    /*
     * Marks the phrase as saved, as the web does after its check; the server refuses an older phrase's version. Under the
     * session of the account the words are of, never whichever is stored by now: that one's phrase, often of the same
     * version, would count as saved when nobody saved it.
     */
    fun confirmRecovery(session: Shared.Session, recoveryVersion: Long) {
        callAt(session, "/api/auth/recovery-key/confirm", JSONObject().put("recoveryVersion", recoveryVersion))
    }

    /* `as`: the session to ask as (a view model's own vault's), not whichever is stored by then. */
    fun storage(context: Context, `as`: Shared.Session? = null): StorageAllowance =
        StorageAllowance.from(call(context, "/api/auth/storage", `as` = `as`).getJSONObject("storage"))

    fun billing(context: Context, `as`: Shared.Session? = null): BillingSummary = BillingSummary.from(call(context, "/api/billing", `as` = `as`))

    /* The account's invite, or that this server doesn't know the page. Throws when it can't be asked or its answer isn't one. */
    fun invite(session: Shared.Session): InviteAnswer {
        val reply = requestAt(session, "/api/billing/referrals")
        InviteAnswer.read(reply.status, reply.body)?.let { return it }
        if (reply.status !in 200..299) refused(reply, whole = false, lost = StepWords.LOST_CHANGE)
        throw AuthFailure("Your invite didn’t load.")
    }

    /* A family's plan as this member may see it (FamilyPlan); `groupId` a lowercase UUID, checked by the caller. */
    fun familyBilling(context: Context, groupId: String, session: Shared.Session): JSONObject = call(context, "/api/billing/groups/$groupId", `as` = session)

    internal fun envelope(json: JSONObject) = AccountKeyEnvelope(
        json.getInt("envelopeVersion").toUInt(), json.getLong("keyVersion").toULong(), json.getLong("credentialVersion").toULong(),
        json.getString("wrappingSalt"), json.getString("wrappingNonce"), json.getString("encryptedKey"),
    )

    /*
     * The old password opens the account key; the new one seals it again one credential version up.
     * `twoStep` is the second step's answer, for an account that has it on: without one the server
     * refuses with `two-step` (`StepRefused`) and nothing changes. No replacement session is asked for
     * (`keepSession`): this phone signs in again, and is asked for the step.
     */
    fun changePassword(context: Context, session: Shared.Session, current: String, new: String, twoStep: StepAnswer? = null) {
        AppLock.changingPair(context) { rememberDevice(context, session, changePasswordAt(session, current, new, twoStep)) }
    }

    /* Under the session named, in its turn; returns what this phone remembers from now on. */
    internal fun changePasswordAt(session: Shared.Session, current: String, new: String, twoStep: StepAnswer?): com.hushos.core.DeviceMemory =
        passwordTurn { changePasswordNow(session, current, new, twoStep) }

    private fun changePasswordNow(session: Shared.Session, current: String, new: String, twoStep: StepAnswer?): com.hushos.core.DeviceMemory {
        val registration = opaqueStartRegistration(new)
        val opened = TypedPassword.open(current, session, { AuthFailure("The current password is not right.") }) { _, request ->
            callAt(session, "/api/auth/security/start", JSONObject().put("action", "password")
                .put("startLoginRequest", request).put("registrationRequest", registration.request))
        }
        // Against the one that opened the account, which may be the typed one cut: no change, so nothing is sent and no device signed out.
        if (Normalizer.normalize(new, Normalizer.Form.NFC) == Normalizer.normalize(opened.password, Normalizer.Form.NFC)) {
            throw AuthFailure("Choose a password you haven’t used here.")
        }
        val (challenge, finish) = opened.challenge to opened.finish
        val userId = challenge.getString("userId")
        val old = envelope(challenge.getJSONObject("envelope"))
        val accountKey = accountUnlock(userId, finish.exportKey, old)
        val registered = opaqueFinishRegistration(new, registration.state, challenge.getString("registrationResponse"))
        val sealed = accountSeal(userId, registered.exportKey, accountKey, old.keyVersion, old.credentialVersion + 1uL)
        callAt(session, "/api/auth/security/finish", JSONObject().put("action", "password").put("attemptToken", challenge.getString("attemptToken"))
            .put("finishLoginRequest", finish.request).put("registrationRecord", registered.record)
            .put("envelope", JSONObject().put("envelopeVersion", sealed.envelopeVersion.toInt()).put("keyVersion", sealed.keyVersion.toLong())
                .put("credentialVersion", sealed.credentialVersion.toLong()).put("wrappingSalt", sealed.wrappingSalt)
                .put("wrappingNonce", sealed.wrappingNonce).put("encryptedKey", sealed.encryptedKey))
            .apply { twoStep?.let { put("twoStep", it.json()) } }, whole = true, lost = StepWords.LOST_SAVED).let { done(it, StepWords.LOST_SAVED) }
        return deviceRemember(userId, accountKey, sealed.keyVersion, sealed.credentialVersion, UUID.randomUUID().toString())
    }

    /*
     * Proves the password once more, then the server removes the account; every local trace goes with it. `waiting`: what they were
     * told waits in the folders that go with it, sent through links; with more there the server refuses. `endLinks`: turn those
     * links off first, so that nothing more comes in; only once they were asked again.
     */
    fun deleteAccount(context: Context, password: String, twoStep: StepAnswer? = null, waiting: List<com.hushos.core.WaitingTold> = emptyList(), endLinks: Boolean = false) {
        val session = sessionOf(context)
        deleteAccountAt(session, password, twoStep, waiting, endLinks)
        // What is cleared is the deleted account's. A sign-in by someone else while this waited is left alone; but the
        // session may already be gone (the feed's poll can hear the server's 401 first), and then the deleted account's
        // key and files still go, when this phone's data is theirs (as a removal's are, mayForgetRemoved).
        SessionGuard.storing { if (stillHere(context, session)) clearAccount(context, session) }
    }

    /*
     * What a download of a deleted account wrote after its files were wiped and before its vault closed. Not once somebody signed
     * in since: what is in those folders is theirs by then.
     */
    fun wipeLateCopies(context: Context) = SessionGuard.storing {
        if (Shared.session(context) == null && AccountStore.of(context).owner() == null)
            for (folder in com.hushos.app.data.drive.DecryptedCopies.FOLDERS) java.io.File(context.cacheDir, folder).deleteRecursively()
    }

    /* Under the session named, in its turn: the server's part of deleting the account. */
    internal fun deleteAccountAt(session: Shared.Session, password: String, twoStep: StepAnswer?, waiting: List<com.hushos.core.WaitingTold> = emptyList(), endLinks: Boolean = false) = passwordTurn {
        val opened = TypedPassword.open(password, session, { AuthFailure("The password is not right.") }) { _, request ->
            callAt(session, "/api/auth/delete/start", JSONObject().put("startLoginRequest", request))
        }
        callAt(session, "/api/auth/delete/finish", opened.proof().put("waiting", waiting.asJson()).apply { if (endLinks) put("endLinks", true) }
            .apply { twoStep?.let { put("twoStep", it.json()) } }, whole = true, lost = StepWords.LOST_DELETED).let { done(it, StepWords.LOST_DELETED) }
    }

    /* How a sign-out ended on this phone, as iOS's `AccountWipe.Outcome`. */
    enum class SignedOut {
        /* The session, the keys and every file of the account went. */
        WIPED,
        /* The files went, but the session or a key could not be removed from disk: nobody is signed in all the same, and the next start tries again. */
        OWED,
        /* Someone else's session was stored first: nothing of theirs was touched. */
        REPLACED,
    }

    /*
     * The phone first, then the server, as on iPhone: the session, the keys and every file of the account are gone when this
     * returns, whatever the network does. The server is told behind it, once, by the token in memory alone, and its answer is
     * read by nobody. One it never reaches lists the device as signed in until the session runs out; nothing that could use
     * that session is left here. The relay that sends this phone's notices is told by the wipe, with a secret of its own.
     *
     * `shown`: the session of the account on screen; the stored one when it is that account's newer one. Someone else's
     * session stored meanwhile (a file picker's sign-in, which cleared this account before it) is left alone, and so is what
     * they queued: only the session shown ends.
     */
    fun signOut(context: Context, shown: Shared.Session?): SignedOut {
        val (leaving, outcome) = SessionGuard.storing {
            val stored = Shared.session(context)
            val leaving = if (shown == null || (stored != null && stored.origin == shown.origin && stored.userId.equals(shown.userId, ignoreCase = true))) stored else shown
            // With nobody signed in and nobody recorded, what is left is nobody else's; so is what a sign-out cut short left.
            val here = leaving == null || stillHere(context, leaving) || AccountStore.leaving(context) || (stored == null && AccountStore.of(context).run { isKnown() && owner() == null })
            leaving to when {
                !here -> SignedOut.REPLACED.also { leaving?.let { stopWork(context, it) } }
                clearAccount(context, leaving) -> SignedOut.WIPED
                else -> SignedOut.OWED
            }
        }
        if (leaving != null) Thread({ endSession(leaving.origin, leaving.token) }, "HushOSSignOut").start()
        return outcome
    }

    /*
     * A sign-out something of was left (the app stopped in it, the disk refused), finished: at every start of the process,
     * before a stored session opens, and before a sign-in (`keepRecoveryFor`'s) stores one. Whether nothing is left.
     */
    fun finishSignOut(context: Context, keepRecoveryFor: String? = null): Boolean =
        !AccountStore.leaving(context) || SessionGuard.storing { !AccountStore.leaving(context) || clearAccount(context, null, keepRecoveryFor) }

    /* Everything of the account; whether it all went. Signing out removes this device on the server; its key goes too, so the next sign-in is a new device. */
    private fun clearAccount(context: Context, session: Shared.Session?, keepRecoveryFor: String? = null): Boolean = SessionGuard.storing {
        AccountStore.of(context).leave(keepRecoveryFor) {
            // Behind the mark: this waits for WorkManager, up to five seconds, and the app may be stopped in them.
            session?.let { stopWork(context, it) }
            Shared.clearAccount(context)
        }
    }

    /* What `session`'s account queued stops, and only that: by its own tags. */
    private fun stopWork(context: Context, session: Shared.Session) {
        com.hushos.app.data.TransferQueue.cancelAccount(context, session)
        com.hushos.app.data.FamilyWalkWork.cancelSession(context, session)
    }

    /*
     * Whether what this phone holds is still `session`'s account's: that session is the stored one, or it ended and nobody
     * signed in since. Not while a sign-out is unfinished. Asked, and acted on, under SessionGuard.storing.
     */
    internal fun stillHere(context: Context, session: Shared.Session): Boolean {
        if (AccountStore.leaving(context)) return false
        val now = Shared.session(context)
        return if (now != null) stillSignedIn(now, session) else mayForgetRemoved(session, null, AccountStore.of(context).owner())
    }

    /* The key that opens `session`'s account here, after a server's answer: not kept if the person signed out while it was awaited. */
    internal fun rememberDevice(context: Context, session: Shared.Session, memory: com.hushos.core.DeviceMemory, signsIn: Boolean = false): Boolean? =
        SessionGuard.storing { if (stillHere(context, session)) Shared.writeDevice(context, memory, signsIn) else null }

    /*
     * The server says this phone was removed from the account: everything of the account on the phone
     * goes, as on sign-out, without asking the server for anything more. Housekeeping, not a guarantee.
     */
    fun forgetRemoved(context: Context, session: Shared.Session?) = clearAccount(context, session)
}
